/**
 * tests/viewer-pdf.test.ts —— v2.0 Phase 3 / R2-03 工作台「原版 PDF 校样」叠加层验收。
 *
 * 覆盖：
 *  - pdfOverlayHtml / pdfSection：每页一个 .pdfpage 占位画布 + 绝对定位 .pdfbox（left/top/width/height % = bbox）；
 *    框数 == 能映射到 bbox 的 comment 数；未命中条目披露；无 sidecar → 只出提示不出框；
 *  - 视图切换：有 sidecar 默认显示 #pdfview 并隐藏 #textview；无 sidecar 反之（纯文本流不变）；
 *  - 跳锚 100% 命中：fixtures/pdf-bbox.sample.pdf + bookmap + 每条 comment 都有 pdfbox（data-cid 与右栏卡片 data-cid 一致）；
 *  - 零外联：单文件 HTML 无 <link> / 无 http(s) URL / 无 src= / 无 PDF.js / 脚本仍可被 new Function 解析；
 *  - 确定性：同一 state 两次渲染逐字节相同；
 *  - 与 sidecar 的其它使用方无关（不依赖 server.ts 的接线；server 由 lead 接入 /api/pdf-bbox.json）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { BookBlock, BookMap, EffectiveDocument, ReviewComment } from '../src/contracts.ts'
import { parsePdf } from '../src/doc/pdf.ts'
import { annotatePdfReview } from '../src/doc/pdf-annotate.ts'
import type { PdfBboxSidecar } from '../src/doc/pdf-annotate.ts'
import { renderWorkspaceHtml, pdfOverlayHtml, pdfSection } from '../src/viewer/render.ts'
import type { ViewerState } from '../src/viewer/render.ts'
import type { ViewerState as BaseViewerState } from '../src/viewer/state.ts'
import { VIEWER_SCRIPT, PDF_OVERLAY_CSS, VIEWER_STYLE } from '../src/viewer/app.ts'

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const FIXTURE = join(ROOT, 'fixtures', 'pdf-bbox.sample.pdf')

// ---------------------------------------------------------------- 夹具

const PDF = readFileSync(FIXTURE)
const PARSED = parsePdf(PDF)

function mkBookmap(): BookMap {
  const blocks: BookBlock[] = PARSED.blocks.map((b, i) => ({
    blockId: `ch01.b${String(i + 1).padStart(3, '0')}`,
    chapterId: 'ch01',
    type: b.type,
    text: b.text,
    bookStart: 0,
    bookEnd: b.text.length,
    ...(b.headingLevel !== undefined ? { headingLevel: b.headingLevel } : {}),
  }))
  return {
    schemaVersion: '1.0',
    source: 'pdf',
    sourcePath: 'fixtures/pdf-bbox.sample.pdf',
    sourceSha256: 'pdf-fixture-sha',
    bookId: 'pdf-bbox-fixture',
    title: 'PDF 坐标夹具',
    chapters: [{ chapterId: 'ch01', title: 'Chapter 1 Introduction', blockIds: blocks.map(b => b.blockId), charCount: 0 }],
    blocks,
    notes: [],
  }
}

function mkComment(commentId: string, blockId: string, over: Partial<ReviewComment> = {}): ReviewComment {
  return {
    commentId,
    origin: 'rule',
    lane: 'proofreading',
    triage: 'error',
    severity: 'MAJOR',
    category: 'typo',
    confidence: 'certain',
    summary: `摘要 ${commentId}`,
    bodyMarkdown: '原因正文',
    location: { book: { chapterId: 'ch01', blockId, charStart: 0, charEnd: 2, quoteSelector: { exact: '做为', prefix: '', suffix: '' } } },
    evidence: [{ claim: '词表命中', support: '做为→作为' }],
    basis: { ruleId: 'R-TYPO' },
    suggestedEdit: { kind: 'replace', text: '作为' },
    actionPolicy: 'auto',
    editorState: 'open',
    ...over,
  } as ReviewComment
}

/** 4 条 comment 覆盖 4 块：含一条已采纳 / 一条 risk / 一条 work 偏移。 */
function mkComments(): ReviewComment[] {
  return [
    mkComment('c-1', 'ch01.b002'), // 第 1 页正文
    mkComment('c-2', 'ch01.b004', { triage: 'risk', actionPolicy: 'risk', suggestedEdit: null }), // 第 2 页正文
    mkComment('c-3', 'ch01.b001', { editorState: 'adopted' }), // 第 1 页标题
    mkComment('c-4', 'ch01.b003', { location: { book: { chapterId: 'ch01', blockId: 'ch01.b003', charStart: 0, charEnd: 2, quoteSelector: { exact: '', prefix: '', suffix: '' } }, work: { blockId: 'ch01.b004', charStart: 0, charEnd: 2 } } }),
  ]
}

function mkSidecar(comments = mkComments(), bm = mkBookmap()): PdfBboxSidecar {
  return annotatePdfReview({ pdf: PDF, bookmap: bm, comments })
}

function mkState(sidecar: PdfBboxSidecar | null, comments = mkComments()): ViewerState {
  const bm = mkBookmap()
  const effective = {
    schemaVersion: 'bookreview/1.7', bookId: bm.bookId, bookTitle: bm.title, asOf: '2026-01-01', dataAsOf: null,
    staleAtReview: false, asOfStale: false, verdict: { level: '小修', confidence: '低', basis: [] },
    comments, stats: { total: comments.length, byTriage: {}, bySeverity: {}, byPolicy: {} },
    effectiveOf: 'sha', appliedActions: 0, seen: {},
  } as unknown as EffectiveDocument
  return { bm, effective, actions: [], bookTitle: bm.title, bookId: bm.bookId, pdfBbox: sidecar }
}

// ---------------------------------------------------------------- 断言

test('renderWorkspaceHtml：有 sidecar → 默认 #pdfview 可见 / #textview 隐藏；每页 .pdfpage + 每条 comment .pdfbox', () => {
  const side = mkSidecar()
  const comments = mkComments()
  const html = renderWorkspaceHtml(mkState(side, comments))
  // 视图切换：默认原版校样（有坐标表），纯文本流隐藏
  assert.match(html, /<div id="pdfview">/)
  assert.match(html, /<div id="textview" hidden>/)
  assert.equal((html.match(/class="pdfpage"/g) ?? []).length, 2, '2 页 → 2 个页画布')
  assert.equal((html.match(/class="pdfbox /g) ?? []).length, 4, '4 条 comment → 4 个框')
  // 视图切换按钮
  assert.ok(html.includes('data-pdfview="raw"') && html.includes('data-pdfview="text"'))
  assert.ok(html.includes('原版 PDF 校样') && html.includes('纯文本流'))
  // 每页有「原版页面图片」导出链接占位（同源 /api/pdf-page?page=N）
  assert.equal((html.match(/class="pdflink" href="\/api\/pdf-page\?page=\d+"/g) ?? []).length, 2)
})

test('跳锚 100% 命中：每条有 bbox 的 comment 都在页视图里有一个 .pdfbox，data-cid 与右栏卡片一致', () => {
  const side = mkSidecar()
  const comments = mkComments()
  const html = renderWorkspaceHtml(mkState(side, comments))
  assert.deepEqual(side.missing, [], '夹具应全部命中')
  for (const c of comments) {
    assert.ok(side.comments[c.commentId], `${c.commentId} 应有 bbox`)
    assert.ok(html.includes(`class="pdfbox st-`) && html.includes(`data-cid="${c.commentId}"`), `${c.commentId} 应有 pdfbox`)
    assert.ok(html.includes(`id="card-c-${c.commentId}"`), `${c.commentId} 应有右栏卡片`)
  }
  // 框的位置 = bbox 的百分比（取 c-1：第 1 页正文）
  const b = side.comments['c-1']!
  const pct = (v: number) => `${(v * 100).toFixed(3)}%`
  const want = `left:${pct(b.x)};top:${pct(b.y)};width:${pct(b.w)};height:${pct(b.h)}`
  assert.ok(html.includes(want), `应从 bbox 生成 CSS 定位：${want}`)
  // 页码分组：c-1 → data-page="1"；c-2 → data-page="2"
  assert.ok(new RegExp(`class="pdfbox st-[a-z-]+" data-cid="c-1" data-page="1"`).test(html))
  assert.ok(new RegExp(`class="pdfbox st-[a-z-]+" data-cid="c-2" data-page="2"`).test(html))
})

test('状态 class 与左栏 mark 同源：adopted → st-adopted；risk → st-risk；open → st-open', () => {
  const html = renderWorkspaceHtml(mkState(mkSidecar()))
  assert.match(html, /class="pdfbox st-adopted" data-cid="c-3"/)
  assert.match(html, /class="pdfbox st-risk" data-cid="c-2"/)
  assert.match(html, /class="pdfbox st-open" data-cid="c-1"/)
})

test('无 sidecar → 只出提示、无 .pdfbox、默认纯文本流（不破坏旧工作台）', () => {
  const html = renderWorkspaceHtml(mkState(null))
  assert.match(html, /<div id="pdfview" hidden>/)
  assert.match(html, /<div id="textview">/)
  assert.equal((html.match(/class="pdfbox /g) ?? []).length, 0)
  assert.ok(html.includes('暂无原版 PDF 校样视图'), '应披露无原版 PDF 校样视图')
  // 既有标记照常
  assert.ok(html.includes('<mark '))
  // 未载入时也一样
  const empty = renderWorkspaceHtml({ bm: { chapters: [], blocks: [] }, effective: { comments: [] }, actions: [], bookTitle: '', bookId: '', loaded: false } as unknown as BaseViewerState)
  assert.match(empty, /<div id="pdfview" hidden>/)
})

test('未命中披露：sidecar.missing 的个数写进 viewtabs note；未命中 comment 无 pdfbox 但右栏卡片仍在', () => {
  const comments = mkComments()
  const side = mkSidecar(comments)
  side.missing = ['c-x']
  const html = renderWorkspaceHtml(mkState(side, comments))
  assert.ok(html.includes('未命中 1 条'))
  assert.equal((html.match(/class="pdfbox /g) ?? []).length, 4)
})

test('零外联：单文件 HTML 无 <link> / 无 http(s) URL / 无 src= / 无 PDF.js；脚本可解析；样式只用 token', () => {
  const html = renderWorkspaceHtml(mkState(mkSidecar()))
  assert.ok(!/<link\b/i.test(html), '不应有 <link>')
  assert.ok(!/https?:\/\//.test(html), '不应有外部 URL')
  assert.ok(!/\bsrc\s*=/.test(html), '不应有 src=')
  assert.ok(!/pdf\.js|pdfjs/i.test(html), '不嵌入 PDF.js')
  assert.ok(!/cdn/i.test(html), '无 CDN')
  assert.equal((html.match(/<script\b/g) ?? []).length, 2, '仍只有 cua-data + 内联脚本两个 script 标签')
  // 脚本含新交互函数且语法可解析
  assert.ok(VIEWER_SCRIPT.includes('function focusPdf'))
  assert.ok(VIEWER_SCRIPT.includes('function pdfShow'))
  new Function(VIEWER_SCRIPT)
  // 叠加层 CSS 在页面里；无硬编码颜色（ci-assert no-hardcoded-colors 会再扫一遍）
  assert.ok(html.includes('pdfbox'))
  assert.ok(PDF_OVERLAY_CSS.includes('var(--mark-open)'))
  assert.ok(!/#[0-9a-fA-F]{3,6}\b/.test(PDF_OVERLAY_CSS), '叠加层 CSS 不得硬编码 #hex')
  assert.ok(!/rgba?\(/.test(PDF_OVERLAY_CSS), '叠加层 CSS 不得硬编码 rgb()')
  assert.ok(VIEWER_STYLE.includes('--accent'))
})

test('页面容器宽高比来自 sidecar.pages 的 MediaBox（旋转后宽高）；未知 → 612/792', () => {
  const side = mkSidecar()
  const html = renderWorkspaceHtml(mkState(side))
  assert.ok(html.includes('aspect-ratio:612/792'))
  const rotated: PdfBboxSidecar = { ...side, pages: side.pages.map(p => ({ ...p, width: 792, height: 612, rotate: 90 })) }
  const h2 = renderWorkspaceHtml(mkState(rotated))
  assert.ok(h2.includes('aspect-ratio:792/612'))
  const none: PdfBboxSidecar = { ...side, pages: [] }
  const h3 = renderWorkspaceHtml(mkState(none))
  assert.ok(h3.includes('aspect-ratio:612/792'), '无页几何 → 默认 US Letter')
})

test('pdfOverlayHtml / pdfSection：纯函数、确定性（两次逐字节相同）；空 state 不抛', () => {
  const st = mkState(mkSidecar())
  assert.equal(pdfOverlayHtml(st), pdfOverlayHtml(st))
  assert.equal(renderWorkspaceHtml(st), renderWorkspaceHtml(mkState(mkSidecar())))
  const sec = pdfSection(st)
  assert.equal(sec.enabled, true)
  assert.equal(sec.boxes, 4)
  const none = pdfSection(mkState(null))
  assert.equal(none.enabled, false)
  assert.equal(none.boxes, 0)
  // 畸形 state：无 effective / comments 缺键 → 不抛
  const broken = { bm: { chapters: [], blocks: [] }, effective: {}, actions: [], loaded: true, pdfBbox: { schemaVersion: 'bookreview/pdf-bbox/1.0', bookId: 'b', sourceSha256: null, pages: [], blocks: {}, comments: {}, missing: [], notes: [] } } as unknown as ViewerState
  assert.doesNotThrow(() => renderWorkspaceHtml(broken))
  assert.equal(pdfSection(broken).boxes, 0)
})

test('XSS：commentId / 摘要里的脚本载荷被转义（pdfbox 的 data-cid 走 esc）', () => {
  const bm = mkBookmap()
  const evil = mkComment('c-x" onmouseover="alert(1)', 'ch01.b002')
  const side = annotatePdfReview({ pdf: PDF, bookmap: bm, comments: [evil] })
  const html = renderWorkspaceHtml(mkState(side, [evil]))
  assert.ok(!html.includes('onmouseover="alert(1)"'), '属性里的引号应被转义')
  assert.equal((html.match(/<script\b/g) ?? []).length, 2)
})
