/**
 * tests/pdf-annotate.test.ts —— v2.0 Phase 3 / R2-03 PDF 坐标高亮基础设施验收（node:test + node:assert）。
 *
 * 覆盖：
 *  - extractPdfBboxes：Td / Tm / T* 文本矩阵 → /MediaBox 归一化 bbox；多页页序；/Rotate 旋转；
 *  - 页 → 内容流映射（一页多流）+ 缺失 MediaBox 的默认值；
 *  - annotatePdfReview：blockId ↔ bbox 对齐（fixtures/pdf-bbox.sample.pdf 的 4 块全部命中），
 *    每条 comment（按 work / book blockId）都能映射到 bbox；重复文本块按序消费；
 *  - buildPdfBboxSidecar 确定性（两次调用逐字节相同）；无文本 / 未知 blockId → missing，不抛；
 *  - 非 PDF → BrError(PDF_INVALID)，与 parsePdf 同口径。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { BookBlock, BookMap, ReviewComment } from '../src/contracts.ts'
import { canonical } from '../src/util/json.ts'
import { BrError } from '../src/util/errors.ts'
import { parsePdf } from '../src/doc/pdf.ts'
import {
  annotatePdfReview,
  buildPdfBboxSidecar,
  extractPdfBboxes,
  extractTextLinesFromContentStream,
  alignBlockBboxes,
} from '../src/doc/pdf-annotate.ts'
import type { PdfBbox, PdfBboxSidecar, PdfPageGeometry } from '../src/doc/pdf-annotate.ts'

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const FIXTURE = join(ROOT, 'fixtures', 'pdf-bbox.sample.pdf')

/** 手工造一份最小 PDF：每页一个内容流（未压缩），MediaBox 可指定、可带 /Rotate。 */
function makePdf(pages: { content: string; mediaBox?: string; rotate?: number }[]): Buffer {
  const parts: string[] = ['%PDF-1.4\n']
  const kids = pages.map((_, i) => `${3 + i} 0 R`).join(' ')
  parts.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n')
  parts.push(`2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>\nendobj\n`)
  const firstStream = 3 + pages.length
  pages.forEach((pg, i) => {
    const rot = pg.rotate !== undefined ? ` /Rotate ${pg.rotate}` : ''
    parts.push(`${3 + i} 0 obj\n<< /Type /Page /Parent 2 0 R /Contents ${firstStream + i} 0 R /MediaBox [${pg.mediaBox ?? '0 0 612 792'}]${rot} >>\nendobj\n`)
  })
  pages.forEach((pg, i) => {
    parts.push(`${firstStream + i} 0 obj\n<< /Length ${Buffer.byteLength(pg.content, 'latin1')} >>\nstream\n${pg.content}\nendstream\nendobj\n`)
  })
  parts.push('trailer\n<< /Root 1 0 R >>\n%%EOF\n')
  return Buffer.from(parts.join(''), 'latin1')
}

function mkBm(source: string, blocks: { type: BookBlock['type']; text: string }[]): BookMap {
  const bs: BookBlock[] = blocks.map((b, i) => ({
    blockId: `ch01.b${String(i + 1).padStart(3, '0')}`,
    chapterId: 'ch01',
    type: b.type,
    text: b.text,
    bookStart: 0,
    bookEnd: b.text.length,
  }))
  return {
    schemaVersion: '1.0',
    source: source as BookMap['source'],
    sourcePath: 'fixtures/pdf-bbox.sample.pdf',
    sourceSha256: 'fixture-sha',
    bookId: 'pdf-bbox-fixture',
    title: 'PDF 坐标夹具',
    chapters: [{ chapterId: 'ch01', title: 'ch01', blockIds: bs.map(b => b.blockId), charCount: 0 }],
    blocks: bs,
    notes: [],
  }
}

function mkComment(commentId: string, blockId: string, extra: Partial<ReviewComment> = {}): ReviewComment {
  return {
    commentId,
    location: { book: { chapterId: 'ch01', blockId, charStart: 0, charEnd: 2, quoteSelector: { exact: '做为', prefix: '', suffix: '' } } },
    ...extra,
  } as unknown as ReviewComment
}

function assertBbox(bbox: PdfBbox): void {
  assert.ok(Number.isInteger(bbox.page) && bbox.page >= 1, `page 应为正整数：${bbox.page}`)
  for (const k of ['x', 'y', 'w', 'h'] as const) {
    assert.ok(Number.isFinite(bbox[k]) && bbox[k] >= 0 && bbox[k] <= 1, `${k}=${bbox[k]} 应在 0..1`)
  }
  assert.ok(bbox.x + bbox.w <= 1.0001, `x+w 越界：${JSON.stringify(bbox)}`)
  assert.ok(bbox.y + bbox.h <= 1.0001, `y+h 越界：${JSON.stringify(bbox)}`)
  assert.ok(bbox.w > 0 && bbox.h > 0, `宽高应非零：${JSON.stringify(bbox)}`)
}

// ---------------------------------------------------------------- 坐标数学

test('Td / Tm / T* 文本矩阵 → 归一化 bbox（含 y 轴翻转）', () => {
  const content = 'BT /F1 12 Tf 72 700 Td (Hello) Tj ET\nBT /F1 12 Tf 1 0 0 1 72 600 Tm (World) Tj ET\nBT /F1 12 Tf 0 -14 Td (Next line) Tj ET'
  const page: PdfPageGeometry = { page: 1, mediaBox: [0, 0, 612, 792], rotate: 0, width: 612, height: 792, objNum: 3, contents: [4], contentsInline: false }
  const lines = extractTextLinesFromContentStream(content, [], page, 4)
  assert.deepEqual(lines.map(l => l.text), ['Hello', 'World', 'Next line'])
  // 第 1 行：x0 = 72/612，基线 y = 700 → 顶部 y = 1 − 700/792（向下）
  for (const l of lines) assertBbox(l.bbox)
  assert.equal(lines[0]!.bbox.page, 1)
  assert.equal(lines[0]!.bbox.x, 0.1176)
  assert.ok(lines[0]!.bbox.y < 0.25, `顶部行 y 应靠近页顶：${lines[0]!.bbox.y}`)
  assert.ok(lines[1]!.bbox.y > lines[0]!.bbox.y, 'y 越小越靠页顶')
  // T* 依赖 TL（缺省 0 → 同一基线，不改变高度）；行高 ≈ 字号 / 页高
  assert.ok(Math.abs(lines[0]!.bbox.h - 12 / 792) < 0.004, `行高应≈字号/页高：${lines[0]!.bbox.h}`)
})

test('多页：两页各自内容流 → page 1 / 2，bbox 互不串页', () => {
  const pdf = makePdf([
    { content: 'BT /F1 12 Tf 72 700 Td (Page one) Tj ET' },
    { content: 'BT /F1 12 Tf 72 700 Td (Page two) Tj ET' },
  ])
  const r = extractPdfBboxes(pdf)
  assert.equal(r.pages.length, 2)
  assert.deepEqual(r.lines.map(l => [l.page, l.text]), [[1, 'Page one'], [2, 'Page two']])
  assert.equal(r.lines[0]!.bbox.page, 1)
  assert.equal(r.lines[1]!.bbox.page, 2)
  assertBbox(r.lines[1]!.bbox)
})

test('/Rotate 90：x/y 互换；旋转后的页面宽高交换', () => {
  const pdf = makePdf([{ content: 'BT /F1 12 Tf 72 700 Td (Rotated) Tj ET', rotate: 90 }])
  const r = extractPdfBboxes(pdf)
  assert.equal(r.pages[0]!.rotate, 90)
  assert.equal(r.pages[0]!.width, 792)
  assert.equal(r.pages[0]!.height, 612)
  const b = r.lines[0]!.bbox
  assertBbox(b)
  // 未旋转：u≈72/612=0.1176，v=1−700/792≈0.1162（顶部基准）；旋转 90 后 (u,v) → (v, 1−u)
  // → 框 x≈0.1162、y≈1−0.1176≈0.882（近页底）
  assert.ok(Math.abs(b.x - 0.1162) < 0.01, `旋转后 x≈v：${b.x}`)
  assert.ok(b.y > 0.8, `旋转后 y≈1−u：${b.y}`)
})

test('一页多流（/Contents [a b]）：同页两条流的行按页序拼接', () => {
  const a = 'BT /F1 12 Tf 72 700 Td (First stream) Tj ET'
  const b = 'BT /F1 12 Tf 72 680 Td (Second stream) Tj ET'
  const parts: string[] = ['%PDF-1.4\n']
  parts.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n')
  parts.push('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n')
  parts.push('3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents [4 0 R 5 0 R] /MediaBox [0 0 612 792] >>\nendobj\n')
  parts.push(`4 0 obj\n<< /Length ${a.length} >>\nstream\n${a}\nendstream\nendobj\n`)
  parts.push(`5 0 obj\n<< /Length ${b.length} >>\nstream\n${b}\nendstream\nendobj\n`)
  parts.push('trailer\n<< /Root 1 0 R >>\n%%EOF\n')
  const r = extractPdfBboxes(Buffer.from(parts.join(''), 'latin1'))
  assert.equal(r.pages.length, 1)
  assert.deepEqual(r.lines.map(l => l.text), ['First stream', 'Second stream'])
  assert.equal(r.lines[0]!.bbox.page, 1)
  assert.equal(r.lines[1]!.bbox.page, 1)
  assert.ok(r.lines[1]!.bbox.y > r.lines[0]!.bbox.y, '第二流行更靠下')
})

test('缺 /MediaBox → 默认 US Letter；非 PDF 头 → BrError(PDF_INVALID)；加密 → 空表不抛', () => {
  const noBox = makePdf([{ content: 'BT /F1 12 Tf 72 700 Td (No box) Tj ET', mediaBox: '0 0 612 792' }])
  // 去掉 MediaBox 键后仍能算出默认几何
  const patched = Buffer.from(noBox.toString('latin1').replace(' /MediaBox [0 0 612 792]', ''), 'latin1')
  const r = extractPdfBboxes(patched)
  assert.deepEqual(r.pages[0]!.mediaBox, [0, 0, 612, 792])
  assert.equal(r.pages[0]!.width, 612)

  assert.throws(() => extractPdfBboxes(Buffer.from('not a pdf', 'latin1')), (e: unknown) => e instanceof BrError && e.code === 'PDF_INVALID')
  // 加密文档：/Encrypt 一般出现在 trailer 里（这里放在流对象之后）
  const enc = Buffer.concat([noBox, Buffer.from('99 0 obj\n<< /Filter /Standard >>\nendobj\ntrailer\n<< /Root 1 0 R /Encrypt 99 0 R >>\n%%EOF\n', 'latin1')])
  const re = extractPdfBboxes(enc)
  assert.deepEqual(re.lines, [])
  assert.ok(re.notes.some(n => n.includes('加密')))
})

// ---------------------------------------------------------------- 夹具端到端

test('fixtures/pdf-bbox.sample.pdf：4 块全部命中 bbox，每条 comment 都能映射（含 work 优先）', () => {
  const pdf = readFileSync(FIXTURE)
  const parsed = parsePdf(pdf)
  assert.deepEqual(parsed.blocks.map(b => [b.type, b.text]), [
    ['heading', 'Chapter 1 Introduction'],
    ['paragraph', '这是第一章的正文，含做为错字。'],
    ['heading', 'Chapter 2 Methods'],
    ['paragraph', '这是第二章的正文。'],
  ])
  const bm = mkBm('pdf', parsed.blocks.map(b => ({ type: b.type, text: b.text })))
  const comments = [
    mkComment('c-1', 'ch01.b002'), // 第 1 页正文（错字「做为」）
    mkComment('c-2', 'ch01.b004'), // 第 2 页正文
    mkComment('c-3', 'ch01.b001'), // 第 1 页标题
    // work 偏移优先于 book 偏移
    mkComment('c-4', 'ch01.b003', {
      location: {
        book: { chapterId: 'ch01', blockId: 'ch01.b003', charStart: 0, charEnd: 2, quoteSelector: { exact: '', prefix: '', suffix: '' } },
        work: { blockId: 'ch01.b004', charStart: 0, charEnd: 2 },
      },
    }),
  ]
  const side = annotatePdfReview({ pdf, bookmap: bm, comments, bookId: 'pdf-bbox-fixture' })
  assert.equal(side.schemaVersion, 'bookreview/pdf-bbox/1.0')
  assert.equal(side.bookId, 'pdf-bbox-fixture')
  assert.equal(side.sourceSha256, 'fixture-sha')
  assert.equal(side.pages.length, 2)
  assert.deepEqual(Object.keys(side.blocks).sort(), ['ch01.b001', 'ch01.b002', 'ch01.b003', 'ch01.b004'])
  for (const id of Object.keys(side.blocks)) assertBbox(side.blocks[id]!)
  // 第 1 页（块 1/2）；第 2 页（块 3/4）
  assert.equal(side.blocks['ch01.b001']!.page, 1)
  assert.equal(side.blocks['ch01.b002']!.page, 1)
  assert.equal(side.blocks['ch01.b003']!.page, 2)
  assert.equal(side.blocks['ch01.b004']!.page, 2)
  assert.ok(side.blocks['ch01.b002']!.y > side.blocks['ch01.b001']!.y, '正文在标题下方')
  // 每条 comment 都有 bbox（跳锚 100% 命中）
  assert.deepEqual(side.missing, [])
  for (const c of comments) {
    const e = side.comments[c.commentId]
    assert.ok(e, `comment ${c.commentId} 应有 bbox`)
    assert.equal(e.commentId, c.commentId)
    assert.equal(e.source, 'block')
    assertBbox(e)
  }
  assert.equal(side.comments['c-1']!.page, 1)
  assert.equal(side.comments['c-2']!.page, 2)
  // work 优先：c-4 的 work.blockId = ch01.b004 → 第 2 页
  assert.equal(side.comments['c-4']!.page, 2)
  assert.deepEqual(side.comments['c-4']!, { ...side.blocks['ch01.b004']!, source: 'block', commentId: 'c-4' })
})

test('buildPdfBboxSidecar 确定性：两次调用 canonical 逐字节相同（键序稳定）', () => {
  const pdf = readFileSync(FIXTURE)
  const parsed = parsePdf(pdf)
  const bm = mkBm('pdf', parsed.blocks.map(b => ({ type: b.type, text: b.text })))
  const comments = [mkComment('c-1', 'ch01.b002'), mkComment('c-2', 'ch01.b004')]
  const a = annotatePdfReview({ pdf, bookmap: bm, comments })
  const b = annotatePdfReview({ pdf, bookmap: bm, comments })
  assert.equal(canonical(a), canonical(b))
  assert.equal(JSON.stringify(a), JSON.stringify(b))
})

test('重复文本块按序消费：两个同文本块 → 拿到各自（不同）bbox；未知 blockId → missing 不抛', () => {
  const pdf = makePdf([
    { content: 'BT /F1 12 Tf 72 700 Td (Same text) Tj ET\nBT /F1 12 Tf 1 0 0 1 72 660 Tm (Same text) Tj ET' },
  ])
  const bm = mkBm('pdf', [{ type: 'paragraph', text: 'Same text' }, { type: 'paragraph', text: 'Same text' }])
  const annot = extractPdfBboxes(pdf)
  const blocks = alignBlockBboxes(bm, annot)
  assert.ok(blocks['ch01.b001'] && blocks['ch01.b002'])
  assert.ok(blocks['ch01.b002']!.y > blocks['ch01.b001']!.y, '第二个同文本块取第二行')
  // 未对齐的块（文本不在 PDF 文本层里）不落键
  const bm2 = mkBm('pdf', [{ type: 'paragraph', text: 'No such text here' }])
  assert.deepEqual(alignBlockBboxes(bm2, annot), {})

  const comments = [mkComment('c-ok', 'ch01.b001'), mkComment('c-miss', 'ch01.b999')]
  const side = annotatePdfReview({ pdf, bookmap: bm, comments })
  assert.deepEqual(side.missing, ['c-miss'])
  assert.ok(side.comments['c-ok'])
  assert.equal(side.comments['c-miss'], undefined)
})

test('无文本层（扫描件）→ blocks 空、comments 空、missing 列出全部 commentId、不抛', () => {
  const pdf = makePdf([{ content: '0 0 m 100 100 l S' }])
  const bm = mkBm('pdf', [{ type: 'paragraph', text: 'anything' }])
  const comments = [mkComment('c-1', 'ch01.b001'), mkComment('c-2', 'ch01.b001')]
  const side = buildPdfBboxSidecar({ bookId: 'b', bookmap: bm, comments, annotate: extractPdfBboxes(pdf) })
  assert.deepEqual(side.blocks, {})
  assert.deepEqual(side.comments, {})
  assert.deepEqual(side.missing, ['c-1', 'c-2'])
  assert.equal(side.pages.length, 1)
})

test('压缩流（FlateDecode）夹具的坐标可解出（真实 PDF 常见形态）', () => {
  const content = 'BT /F1 12 Tf 72 700 Td (Compressed text) Tj ET'
  const data = deflateSync(Buffer.from(content, 'latin1'))
  const parts: Buffer[] = []
  parts.push(Buffer.from('%PDF-1.4\n', 'latin1'))
  parts.push(Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'))
  parts.push(Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'))
  parts.push(Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R /MediaBox [0 0 612 792] >>\nendobj\n', 'latin1'))
  parts.push(Buffer.concat([Buffer.from(`4 0 obj\n<< /Filter /FlateDecode /Length ${data.length} >>\nstream\n`, 'latin1'), data, Buffer.from('\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1')]))
  const r = extractPdfBboxes(Buffer.concat(parts))
  assert.deepEqual(r.lines.map(l => l.text), ['Compressed text'])
  assertBbox(r.lines[0]!.bbox)
  const side: PdfBboxSidecar = buildPdfBboxSidecar({
    bookId: 'b', bookmap: mkBm('pdf', [{ type: 'paragraph', text: 'Compressed text' }]),
    comments: [mkComment('c-z', 'ch01.b001')], annotate: r,
  })
  assert.equal(side.comments['c-z']!.page, 1)
})

test('cmap 2 字节码文本（Chapter 中文行）坐标对齐', () => {
  const pdf = readFileSync(FIXTURE)
  const r = extractPdfBboxes(pdf)
  const cjk = r.lines.find(l => l.text.includes('做为'))!
  assert.ok(cjk, '应解析出中文正文行')
  assert.equal(cjk.page, 1)
  assertBbox(cjk.bbox)
  assert.ok(cjk.bbox.w > 0.1, `中文行宽度应明显（${cjk.bbox.w}）`)
})
