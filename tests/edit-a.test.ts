/**
 * tests/edit-a.test.ts —— B5 导出通道验收（src/edit/docx-track.ts / errata.ts / fidelity.ts）。
 * 只用 node:test + node:assert；.docx / .xlsx 用 src/util/zip.ts 的 zipWrite 现场造在临时目录。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipRead, zipWrite } from '../src/util/zip.ts'
import { BrError } from '../src/util/errors.ts'
import { exportTrackedDocx, docxTextStats } from '../src/edit/docx-track.ts'
import { writeErrataXlsx, writeErrataCsv, ERRATA_HEADER, errataRowsFromChanges, csvField } from '../src/edit/errata.ts'
import { checkFidelity, fidelityFromDocx } from '../src/edit/fidelity.ts'
import type { ChangeRecord } from '../src/edit/types.ts'
import type { BookMap } from '../src/contracts.ts'

const tmp = mkdtempSync(join(tmpdir(), 'bookreview-edit-a-'))
process.on('exit', () => { try { rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }) } catch { /* ignore */ } })

const W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'

const DOCUMENT = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document ${W_NS}><w:body>
<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第一章 导论</w:t></w:r></w:p>
<w:p><w:r><w:t>他做为一名编辑。</w:t></w:r></w:p>
<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>跨run的</w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>替换</w:t></w:r><w:r><w:t>测试文本&amp;结尾。</w:t></w:r></w:p>
<w:tbl><w:tr><w:tc><w:p><w:r><w:t>表格里的文字</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
<w:p><w:r><w:t>宿主段落</w:t></w:r><w:r><w:pict><v:shape><v:textbox><w:txbxContent><w:p><w:r><w:t>文本框内容</w:t></w:r></w:p></w:txbxContent></v:textbox></w:shape></w:pict></w:r></w:p>
</w:body></w:document>`

const RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`

function makeDocx(path: string): void {
  const parts: [string, string][] = [
    ['[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`],
    ['_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`],
    ['word/document.xml', DOCUMENT],
    ['word/_rels/document.xml.rels', RELS],
    ['word/styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles ${W_NS}><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>`],
  ]
  writeFileSync(path, zipWrite(parts.map(([name, data]) => ({ name, data: Buffer.from(data, 'utf8'), method: 'deflate' as const }))))
}

/** 用给定段落文本造一个最小 docx（每段一个 run）。 */
function makeDocxWith(path: string, paragraphs: string[]): void {
  const body = paragraphs.map((t) => `<w:p><w:r><w:t xml:space="preserve">${t}</w:t></w:r></w:p>`).join('')
  const doc = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document ${W_NS}><w:body>${body}</w:body></w:document>`
  const parts: [string, string][] = [
    ['[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`],
    ['_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`],
    ['word/document.xml', doc],
    ['word/_rels/document.xml.rels', RELS],
  ]
  writeFileSync(path, zipWrite(parts.map(([name, data]) => ({ name, data: Buffer.from(data, 'utf8'), method: 'deflate' as const }))))
}

/** 给定 w:body 内部 XML，造一个最小 docx（只含 document.xml + 关系 + 内容类型）。 */
function makeDocxWithBody(path: string, bodyXml: string): void {
  const parts: [string, string][] = [
    ['[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`],
    ['_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`],
    ['word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document ${W_NS}><w:body>${bodyXml}</w:body></w:document>`],
    ['word/_rels/document.xml.rels', RELS],
  ]
  writeFileSync(path, zipWrite(parts.map(([name, data]) => ({ name, data: Buffer.from(data, 'utf8'), method: 'deflate' as const }))))
}

const src = join(tmp, 'source.docx')
makeDocx(src)
const srcSha = createHash('sha256').update(readFileSync(src)).digest('hex')
let seq = 0
function outPath(): string { return join(tmp, `out-${seq++}.docx`) }

function docXmlOf(path: string): string {
  const part = zipRead(readFileSync(path)).find(e => e.name === 'word/document.xml')
  assert.ok(part)
  return part.data.toString('utf8')
}
function count(hay: string, needle: string): number { return hay.split(needle).length - 1 }

// 段索引：0 标题 / 1 单 run / 2 三 run / 3 表内 / 4 宿主（带文本框）/ 5 文本框内
test('单 run 内替换：1 del + 1 ins，w:p 数不变，原稿不动', () => {
  const out = outPath()
  const r = exportTrackedDocx({ sourcePath: src, outPath: out, changes: [{ commentId: 'c1', blockId: 'b1', charStart: 1, charEnd: 3, old: '做为', new: '作为', docxParagraph: 1 }] })
  assert.equal(r.ok, true, r.problems.join('; '))
  assert.equal(r.applied, 1)
  const doc = docXmlOf(out)
  assert.equal(count(doc, '<w:ins '), 1)
  assert.equal(count(doc, '<w:del '), 1)
  assert.equal(count(doc, '<w:p>') + count(doc, '<w:p '), count(DOCUMENT, '<w:p>') + count(DOCUMENT, '<w:p '))
  assert.match(doc, /<w:del w:id="\d+" w:author="审校·自动编校" w:date="[^"]+"><w:r><w:delText xml:space="preserve">做为<\/w:delText><\/w:r><\/w:del>/)
  assert.match(doc, /<w:ins w:id="\d+" w:author="审校·自动编校" w:date="[^"]+"><w:r><w:t xml:space="preserve">作为<\/w:t><\/w:r><\/w:ins>/)
  assert.match(doc, /<w:r><w:t xml:space="preserve">他<\/w:t><\/w:r><w:del/)
  assert.match(doc, /<\/w:ins><w:r><w:t xml:space="preserve">一名编辑。<\/w:t><\/w:r>/)
  // 其余成员原样
  const names = zipRead(readFileSync(out)).map(e => e.name).sort()
  assert.deepEqual(names, ['[Content_Types].xml', '_rels/.rels', 'word/_rels/document.xml.rels', 'word/document.xml', 'word/styles.xml'])
  assert.equal(createHash('sha256').update(readFileSync(src)).digest('hex'), srcSha)
})

test('跨 run 替换：前段 / del / ins / 后段，rPr 原样保留，实体解码', () => {
  const out = outPath()
  // 段 2 文本 = "跨run的替换测试文本&结尾。"
  const r = exportTrackedDocx({ sourcePath: src, outPath: out, changes: [{ blockId: 'b2', charStart: 1, charEnd: 6, old: 'run的替', new: '跑通&"引号"<标>', docxParagraph: 2 }] })
  assert.equal(r.ok, true, r.problems.join('; '))
  assert.equal(r.applied, 1)
  const doc = docXmlOf(out)
  assert.equal(count(doc, '<w:ins '), 1)
  assert.equal(count(doc, '<w:del '), 1)
  assert.match(doc, /<w:r><w:rPr><w:b\/><\/w:rPr><w:t xml:space="preserve">跨<\/w:t><\/w:r>/)
  assert.match(doc, /<w:del [^>]*><w:r><w:rPr><w:b\/><\/w:rPr><w:delText xml:space="preserve">run的<\/w:delText><\/w:r><w:r><w:rPr><w:i\/><\/w:rPr><w:delText xml:space="preserve">替<\/w:delText><\/w:r><\/w:del>/)
  assert.match(doc, /<w:ins [^>]*><w:r><w:rPr><w:b\/><\/w:rPr><w:t xml:space="preserve">跑通&amp;&quot;引号&quot;&lt;标&gt;<\/w:t><\/w:r><\/w:ins>/)
  assert.match(doc, /<\/w:ins><w:r><w:rPr><w:i\/><\/w:rPr><w:t xml:space="preserve">换<\/w:t><\/w:r>/)
  // 后段 run 里的实体仍按原样保留，且解析后文本正确
  assert.match(doc, /<w:t>测试文本&amp;结尾。<\/w:t>/)
  const delText = [...doc.matchAll(/<w:delText[^>]*>([^<]*)<\/w:delText>/g)].map(m => m[1]).join('')
  assert.equal(delText, 'run的替')
})

test('同段同一 run 多条改动：全部应用（多趟切分），appliedIndexes 与成稿 ins/del 数一致', () => {
  const out = outPath()
  // 段 1 = '他做为一名编辑。'（单 run）：两处改动落在同一 run
  const r = exportTrackedDocx({
    sourcePath: src, outPath: out,
    changes: [
      { commentId: 'c1', blockId: 'b1', charStart: 1, charEnd: 3, old: '做为', new: '作为', docxParagraph: 1 },
      { commentId: 'c2', blockId: 'b1', charStart: 3, charEnd: 5, old: '一名', new: '一位', docxParagraph: 1 },
    ],
  })
  assert.equal(r.ok, true, r.problems.join('; '))
  assert.equal(r.applied, 2)
  assert.deepEqual(r.appliedIndexes, [0, 1], '账本必须按 appliedIndexes 逐条记')
  const doc = docXmlOf(out)
  assert.equal(count(doc, '<w:ins '), 2)
  assert.equal(count(doc, '<w:del '), 2)
  const delText = [...doc.matchAll(/<w:delText[^>]*>([^<]*)<\/w:delText>/g)].map(m => m[1]).join('|')
  assert.equal(delText, '做为|一名', '两条 del 各自保留原文')
  // 段 1 改后的可见文本（w:t 拼接；本段两处改动都已生效）
  const p1 = /<w:p><w:r><w:t[^>]*>他<\/w:t><\/w:r>[\s\S]*?<\/w:p>/.exec(doc)?.[0] ?? ''
  const texts = [...p1.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map(m => m[1]).join('')
  assert.equal(texts, '他作为一位编辑。')
  assert.equal(createHash('sha256').update(readFileSync(src)).digest('hex'), srcSha)
})

test('跨 run 多条改动（同一段）：一趟内即可全部应用，appliedIndexes 升序', () => {
  const out = outPath()
  // 段 2 = '跨run的替换测试文本&结尾。'（3 个 run）：改 run1 与 run3
  const r = exportTrackedDocx({
    sourcePath: src, outPath: out,
    changes: [
      { commentId: 'c1', blockId: 'b2', charStart: 0, charEnd: 1, old: '跨', new: '越', docxParagraph: 2 },
      { commentId: 'c2', blockId: 'b2', charStart: 7, charEnd: 9, old: '测试', new: '实测', docxParagraph: 2 },
    ],
  })
  assert.equal(r.ok, true, r.problems.join('; '))
  assert.equal(r.applied, 2)
  assert.deepEqual(r.appliedIndexes, [0, 1])
  const doc = docXmlOf(out)
  assert.equal(count(doc, '<w:ins '), 2)
  assert.equal(count(doc, '<w:del '), 2)
  assert.equal(createHash('sha256').update(readFileSync(src)).digest('hex'), srcSha)
})

test('真正无法应用的条目：不进 appliedIndexes，账本不得记它', () => {
  const out = outPath()
  const r = exportTrackedDocx({
    sourcePath: src, outPath: out,
    changes: [
      { commentId: 'ok', blockId: 'b1', charStart: 1, charEnd: 3, old: '做为', new: '作为', docxParagraph: 1 },
      { commentId: 'bad', blockId: 'b1', charStart: 1, charEnd: 3, old: '他做', new: '她做', docxParagraph: 1 },   // 与前一条重叠
      { commentId: 'nope', blockId: 'b-nope', charStart: 0, charEnd: 1, old: '他', new: '她' },                        // 无法定位
    ],
  })
  assert.equal(r.ok, false)
  assert.equal(r.applied, 1)
  assert.deepEqual(r.appliedIndexes, [0], '只记实际写入的那条')
  const doc = docXmlOf(out)
  assert.equal(count(doc, '<w:ins '), 1)
  assert.equal(count(doc, '<w:del '), 1)
})

test('同段同 run 超多条改动（40 条）：全部应用，不被趟数上限截断（rev-b5fd 缺陷 2）', () => {
  const src40 = join(tmp, 'many.docx')
  makeDocxWith(src40, ['x'.repeat(40)])
  const out = outPath()
  const changes = Array.from({ length: 40 }, (_, i) => ({ commentId: `c${i}`, blockId: 'b1', charStart: i, charEnd: i + 1, old: 'x', new: 'y', docxParagraph: 0 }))
  const r = exportTrackedDocx({ sourcePath: src40, outPath: out, changes })
  assert.equal(r.ok, true, r.problems.join('; '))
  assert.equal(r.applied, 40)
  assert.equal(r.appliedIndexes?.length, 40)
  const doc = docXmlOf(out)
  assert.equal(count(doc, '<w:ins '), 40)
  assert.equal(count(doc, '<w:del '), 40)
  assert.equal(count(doc, '<w:p>') + count(doc, '<w:p '), 1)
})

test('同 run「纯插入 + 替换」：不抛 EDIT_INTERNAL，两条都应用（rev-b5fd 缺陷 3）', () => {
  const srcIns = join(tmp, 'ins.docx')
  makeDocxWith(srcIns, ['ABCDE'])
  const out = outPath()
  const r = exportTrackedDocx({
    sourcePath: srcIns, outPath: out,
    changes: [
      { commentId: 'ins', blockId: 'b1', charStart: 2, charEnd: 2, old: '', new: '-', docxParagraph: 0 },
      { commentId: 'rep', blockId: 'b1', charStart: 3, charEnd: 4, old: 'D', new: 'd', docxParagraph: 0 },
    ],
  })
  assert.equal(r.ok, true, r.problems.join('; '))
  assert.equal(r.applied, 2)
  assert.deepEqual(r.appliedIndexes, [0, 1])
  const doc = docXmlOf(out)
  assert.equal(count(doc, '<w:ins '), 2)
  assert.equal(count(doc, '<w:del '), 1, '纯插入无 del')
  const texts = [...doc.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map(m => m[1]).join('')
  assert.equal(texts, 'AB-CdE')
})

test('改动区间劈开代理对：跳过并记 problem，产物无 U+FFFD（rev-b5fd 缺陷 4）', () => {
  const srcPair = join(tmp, 'pair.docx')
  makeDocxWith(srcPair, ['A\u{1F600}B'])   // 😀 是代理对
  const out = outPath()
  const r = exportTrackedDocx({
    sourcePath: srcPair, outPath: out,
    changes: [
      { commentId: 'bad', blockId: 'b1', charStart: 1, charEnd: 2, old: '\uD83D', new: 'X', docxParagraph: 0 },   // 落在高低代理之间
      { commentId: 'good', blockId: 'b1', charStart: 3, charEnd: 4, old: 'B', new: 'b', docxParagraph: 0 },
    ],
  })
  assert.equal(r.ok, false, '有一条被跳过 → ok:false')
  assert.equal(r.applied, 1)
  assert.deepEqual(r.appliedIndexes, [1], '账本只记实际写入的那条')
  assert.match(r.problems.join('; '), /代理对/)
  const doc = docXmlOf(out)
  const texts = [...doc.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map(m => m[1]).join('')
  assert.equal(texts.includes('\uFFFD'), false, '不得出现替换字符')
  assert.equal(texts, 'A\u{1F600}b')
})

test('未处理区：落在已有修订区 / 域代码的改动默认跳过并列入 unprocessed，不产出嵌套 w:ins / w:del（§8 写回约束）', () => {
  // 段 0：前半普通 run + 后半在 w:ins 里（他人修订）
  const srcRev = join(tmp, 'rev.docx')
  makeDocxWithBody(srcRev, '<w:p><w:r><w:t>他说"甲"。</w:t></w:r><w:ins w:id="1" w:author="x" w:date="2026-01-01T00:00:00Z"><w:r><w:t>已修订"乙"。</w:t></w:r></w:ins></w:p>')

  const out = outPath()
  const r = exportTrackedDocx({
    sourcePath: srcRev, outPath: out,
    changes: [
      { commentId: 'ok', blockId: 'b1', charStart: 2, charEnd: 3, old: '"', new: '“', docxParagraph: 0 },      // 普通 run → 应用
      { commentId: 'skip', blockId: 'b1', charStart: 9, charEnd: 10, old: '"', new: '“', docxParagraph: 0 },    // w:ins 内 → 跳过
    ],
  })
  assert.equal(r.ok, true, '未处理区不算失败')
  assert.equal(r.applied, 1)
  assert.deepEqual(r.appliedIndexes, [0], '账本只记写入的那条')
  assert.deepEqual(r.unprocessed, [{ index: 1, blockId: 'b1', reason: '已有修订区 / 域代码容器（w:ins / w:del / w:moveFrom / w:moveTo）' }])
  const doc = docXmlOf(out)
  assert.equal(count(doc, '<w:ins '), 2, '原稿 1 个 w:ins + 本次 1 个（无嵌套）')
  assert.equal(count(doc, '<w:del '), 1)
  assert.equal(count(doc, '<w:ins w:id="1"'), 1, '他人修订原样保留')
  assert.match(doc, /<w:ins w:id="1" w:author="x"[^>]*><w:r><w:t>已修订"乙"。<\/w:t><\/w:r><\/w:ins>/, '他人修订原样保留、文本未被改写')
})

test('未处理区：域代码（w:fldSimple）内的文本不改', () => {
  const srcFld = join(tmp, 'fld.docx')
  makeDocxWithBody(srcFld, '<w:p><w:r><w:t>日期：</w:t></w:r><w:fldSimple w:instr="DATE"><w:r><w:t>2026.12.18</w:t></w:r></w:fldSimple></w:p>')

  const out = outPath()
  const r = exportTrackedDocx({ sourcePath: srcFld, outPath: out, changes: [{ commentId: 'c1', blockId: 'b1', charStart: 3, charEnd: 13, old: '2026.12.18', new: '2026年12月18日', docxParagraph: 0 }] })
  assert.equal(r.ok, true)
  assert.equal(r.applied, 0)
  assert.deepEqual(r.appliedIndexes, [])
  assert.equal(r.unprocessed?.length, 1)
  assert.match(r.unprocessed![0]!.reason, /fldSimple/)
  assert.equal(docXmlOf(out), docXmlOf(srcFld), '产物逐字节不变')
})

test('new 为空串（纯删）：只有 del，没有 ins', () => {
  const out = outPath()
  const r = exportTrackedDocx({ sourcePath: src, outPath: out, changes: [{ blockId: 'b2', charStart: 5, charEnd: 7, old: '替换', new: '', docxParagraph: 2 }] })
  assert.equal(r.ok, true, r.problems.join('; '))
  const doc = docXmlOf(out)
  assert.equal(count(doc, '<w:ins '), 0)
  assert.equal(count(doc, '<w:del '), 1)
  assert.match(doc, /<w:delText xml:space="preserve">替换<\/w:delText>/)
  const st = docxTextStats(doc)
  assert.equal(st.paragraphs, docxTextStats(DOCUMENT).paragraphs)
  assert.equal(st.chars, docxTextStats(DOCUMENT).chars - 2)
})

test('old 不匹配 → problem 且不改；无法定位 → problem', () => {
  const out = outPath()
  const r = exportTrackedDocx({
    sourcePath: src, outPath: out,
    changes: [
      { commentId: 'x', blockId: 'b1', charStart: 1, charEnd: 3, old: '作为', new: '做为', docxParagraph: 1 },
      { commentId: 'y', blockId: 'b-nope', charStart: 0, charEnd: 1, old: '他', new: '她' },
    ],
  })
  assert.equal(r.ok, false)
  assert.equal(r.applied, 0)
  assert.equal(r.problems.length, 2)
  assert.equal(docXmlOf(out), DOCUMENT)
  assert.equal(createHash('sha256').update(readFileSync(src)).digest('hex'), srcSha)
})

test('BookMap 兜底定位（表内段落）与文本框跳过', () => {
  const out = outPath()
  const bm = { blocks: [{ blockId: 'blk-tbl', docxParagraph: 3 }] } as unknown as BookMap
  const r = exportTrackedDocx({ sourcePath: src, outPath: out, changes: [{ blockId: 'blk-tbl', charStart: 0, charEnd: 2, old: '表格', new: '图表' }], bm })
  assert.equal(r.ok, true, r.problems.join('; '))
  const doc = docXmlOf(out)
  assert.match(doc, /<w:delText xml:space="preserve">表格<\/w:delText>/)
  // 宿主段落的文本不含文本框里的字
  const host = exportTrackedDocx({ sourcePath: src, outPath: outPath(), changes: [{ blockId: 'b4', charStart: 0, charEnd: 2, old: '宿主', new: '主人', docxParagraph: 4 }] })
  assert.equal(host.ok, true, host.problems.join('; '))
})

test('outPath === sourcePath → BrError(EDIT_OVERWRITE)，原稿 sha256 不变', () => {
  assert.throws(
    () => exportTrackedDocx({ sourcePath: src, outPath: src, changes: [{ blockId: 'b1', charStart: 1, charEnd: 3, old: '做为', new: '作为', docxParagraph: 1 }] }),
    (e: unknown) => e instanceof BrError && e.code === 'EDIT_OVERWRITE',
  )
  assert.equal(createHash('sha256').update(readFileSync(src)).digest('hex'), srcSha)
})

// ------------------------------------------------------------------ errata

const rows = [
  { 位置: '第一章 [1,3)', 原文: '做为', 建议: '作为', 依据: 'R-001 词表', 级别: 'MINOR' },
  { 位置: '第二章 [0,5)', 原文: '含,逗号"引号"', 建议: '多行\n文本', 依据: 'R-002', 级别: 'MAJOR' },
]

test('errata xlsx：zipRead 可解，sheet1 含表头与数据行', () => {
  const p = join(tmp, 'errata.xlsx')
  writeErrataXlsx(p, rows)
  const entries = zipRead(readFileSync(p))
  assert.deepEqual(entries.map(e => e.name).sort(), ['[Content_Types].xml', '_rels/.rels', 'xl/_rels/workbook.xml.rels', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml'])
  const sheet = entries.find(e => e.name === 'xl/worksheets/sheet1.xml')!.data.toString('utf8')
  for (const h of ERRATA_HEADER) assert.ok(sheet.includes(`<t xml:space="preserve">${h}</t>`), h)
  assert.ok(sheet.includes('<c r="A2" t="inlineStr">'))
  assert.ok(sheet.includes('<c r="E3" t="inlineStr">'))
  assert.ok(sheet.includes('含,逗号&quot;引号&quot;'))
  assert.ok(sheet.includes('多行\n文本'))
  assert.ok(/<row r="3">/.test(sheet))
})

test('errata CSV：BOM + \\n + 转义', () => {
  const p = join(tmp, 'errata.csv')
  writeErrataCsv(p, rows)
  const text = readFileSync(p, 'utf8')
  assert.ok(text.startsWith('\uFEFF'))
  assert.ok(!text.includes('\r'))
  // 第二行字段含逗号 / 引号 / 换行：整行按 CSV 解析后还原
  const body = text.slice(1)
  assert.ok(body.startsWith('位置,原文,建议,依据,级别\n'))
  const second = body.split('\n"第二章')[1]!
  assert.equal('"第二章' + second, '"第二章 [0,5)","含,逗号""引号""","多行\n文本",R-002,MAJOR\n')
  assert.equal(csvField('a"b'), '"a""b"')
  assert.equal(csvField(' 前导空格'), '" 前导空格"')
  assert.equal(csvField('plain'), 'plain')
})

test('errataRowsFromChanges：默认位置 / 自定义 locOf / 级别', () => {
  const c: ChangeRecord = { changeId: 'ch1', commentId: 'c1', channel: 'auto', mode: 'errata', policy: 'auto', blockId: 'b1', charStart: 1, charEnd: 3, old: '做为', new: '作为', basis: 'R-001', source: 'rule', appliedAt: '2026-01-01T00:00:00Z' }
  assert.deepEqual(errataRowsFromChanges([c])[0], { 位置: 'b1 [1,3)', 原文: '做为', 建议: '作为', 依据: 'R-001', 级别: 'MINOR' })
  assert.equal(errataRowsFromChanges([c], { locOf: x => `P${x.blockId}` })[0]!.位置, 'Pb1')
  assert.equal(errataRowsFromChanges([{ ...c, severity: 'MAJOR' }])[0]!.级别, 'MAJOR')
})

// ------------------------------------------------------------------ fidelity

function ch(old: string, neu: string, commentId = 'c1'): ChangeRecord {
  return { changeId: 'ch-' + commentId, commentId, channel: 'auto', mode: 'tracked', policy: 'auto', blockId: 'b1', charStart: 0, charEnd: old.length, old, new: neu, basis: 'R', source: 'rule', appliedAt: '2026-01-01T00:00:00Z' }
}

test('fidelity 正例：delta == changedDelta，skipped 不计', () => {
  const r = checkFidelity({ paragraphs: 5, chars: 100 }, { paragraphs: 5, chars: 98 }, [ch('做为', '作为'), ch('多余', '')], [{ commentId: 's1' }])
  assert.equal(r.ok, true, r.problems.join('; '))
  assert.equal(r.delta, -2)
  assert.equal(r.changedDelta, -2)
})

test('fidelity 反例：段落数不等 / delta 不符 / skipped 混入 changes', () => {
  const a = checkFidelity({ paragraphs: 5, chars: 100 }, { paragraphs: 4, chars: 100 }, [], [])
  assert.equal(a.ok, false)
  assert.equal(a.problems.length, 1)
  const b = checkFidelity({ paragraphs: 5, chars: 100 }, { paragraphs: 5, chars: 90 }, [ch('做为', '作为')], [])
  assert.equal(b.ok, false)
  assert.equal(b.delta, -10)
  assert.equal(b.changedDelta, 0)
  const c = checkFidelity({ paragraphs: 5, chars: 100 }, { paragraphs: 5, chars: 100 }, [ch('做为', '作为', 'dup')], [{ commentId: 'dup' }, { commentId: 'other' }])
  assert.equal(c.ok, false)
  assert.match(c.problems.join('; '), /dup/)
})

test('fidelityFromDocx：真实导出文件 delta 与 changes 一致', () => {
  const out = outPath()
  const changes = [ch('做为', '作为'), ch('替换', '更换')]
  const r = exportTrackedDocx({
    sourcePath: src, outPath: out,
    changes: [
      { commentId: 'c1', blockId: 'b1', charStart: 1, charEnd: 3, old: '做为', new: '作为', docxParagraph: 1 },
      { commentId: 'c2', blockId: 'b2', charStart: 5, charEnd: 7, old: '替换', new: '更换', docxParagraph: 2 },
    ],
  })
  assert.equal(r.ok, true, r.problems.join('; '))
  const f = fidelityFromDocx(src, out, changes, [{ commentId: 'sk', reason: 'unconfirmed', at: '2026-01-01T00:00:00Z' }])
  assert.equal(f.ok, true, f.problems.join('; '))
  assert.equal(f.delta, 0)
  assert.equal(f.changedDelta, 0)
  const g = fidelityFromDocx(src, out, [ch('做为', '作为'), ch('替换', '更')], [])
  assert.equal(g.ok, false)
  assert.equal(g.delta, 0)
  assert.equal(g.changedDelta, -1)
})

test('未处理区：文本框宿主段也进 unprocessed（方案 §8「文本框默认跳过并列入未处理区」）', () => {
  // 文本框内容另成块（docx.ts 的 excluded:'textbox'），宿主 w:p 自身无 w:t → 段落文本为空。
  // 此前只记 problems、不进 unprocessed，调用方无法把它与「真正的失败」区分开。
  const dir = mkdtempSync(join(tmpdir(), 'br-tb-'))
  try {
    const body =
      '<w:p><w:r><w:t xml:space="preserve">普通段落里的错字。</w:t></w:r></w:p>' +
      '<w:p><w:r><w:drawing><w:txbxContent><w:p><w:r><w:t xml:space="preserve">文本框里的错字。</w:t></w:r></w:p></w:txbxContent></w:drawing></w:r></w:p>'
    const doc = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document ${W_NS}><w:body>${body}</w:body></w:document>`
    const src = join(dir, 'in.docx')
    writeFileSync(src, zipWrite([
      { name: 'word/document.xml', data: Buffer.from(doc, 'utf8'), method: 'deflate' as const },
      { name: '[Content_Types].xml', data: Buffer.from('<?xml version="1.0"?><Types/>', 'utf8'), method: 'deflate' as const },
    ]))
    const out = join(dir, 'out.docx')
    const r = exportTrackedDocx({
      sourcePath: src, outPath: out,
      changes: [
        { commentId: 'c0', blockId: 'b0', docxParagraph: 0, charStart: 6, charEnd: 8, old: '错字', new: '错词' },
        { commentId: 'c1', blockId: 'b1', docxParagraph: 1, charStart: 5, charEnd: 7, old: '错字', new: '错词' },
      ],
    })
    assert.equal(r.applied, 1, '只改普通段落')
    assert.equal(r.problems.length, 0, `文本框宿主段不算「失败」：${r.problems.join('; ')}`)
    const un = r.unprocessed ?? []
    assert.equal(un.length, 1, '文本框宿主段须进 unprocessed')
    assert.equal(un[0]!.index, 1)
    assert.match(un[0]!.reason, /文本框/)
    assert.deepEqual(r.appliedIndexes, [0], '账本只记真正写入的')
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('未处理区：文本框**内层段落**（w:txbxContent 里的 w:p）也跳过并列入（D-047）', () => {
  // 内层段有自己的 w:t，「宿主段文本为空」这条判据（D-046）挡不住它。
  // 实测（修复前）：docxParagraph 指向内层段时 applied=1、成稿 txbxContent 内出现 <w:ins。
  const dir = mkdtempSync(join(tmpdir(), 'br-tb-inner-'))
  try {
    const body =
      '<w:p><w:r><w:t xml:space="preserve">普通段落里的错字。</w:t></w:r></w:p>' +
      '<w:p><w:r><w:drawing><w:txbxContent><w:p><w:r><w:t xml:space="preserve">文本框里的错字。</w:t></w:r></w:p></w:txbxContent></w:drawing></w:r></w:p>'
    const doc = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document ${W_NS}><w:body>${body}</w:body></w:document>`
    const src = join(dir, 'in.docx')
    writeFileSync(src, zipWrite([
      { name: 'word/document.xml', data: Buffer.from(doc, 'utf8'), method: 'deflate' as const },
      { name: '[Content_Types].xml', data: Buffer.from('<?xml version="1.0"?><Types/>', 'utf8'), method: 'deflate' as const },
    ]))
    const out = join(dir, 'out.docx')
    // 段落序（深度优先）：0=普通段，1=宿主段（空），2=文本框内层段（有 w:t）
    const r = exportTrackedDocx({
      sourcePath: src, outPath: out,
      changes: [
        { commentId: 'c0', blockId: 'b0', docxParagraph: 0, charStart: 6, charEnd: 8, old: '错字', new: '错词' },
        { commentId: 'c1', blockId: 'b1', docxParagraph: 2, charStart: 5, charEnd: 7, old: '错字', new: '错词' },
      ],
    })
    assert.equal(r.applied, 1, '只改普通段落')
    assert.equal(r.problems.length, 0, `不应记 problems：${r.problems.join('; ')}`)
    const un = r.unprocessed ?? []
    assert.equal(un.length, 1, '内层段须进 unprocessed')
    assert.match(un[0]!.reason, /txbxContent/)
    assert.deepEqual(r.appliedIndexes, [0])
    const xml = (zipRead(readFileSync(out)).find((e: { name: string }) => e.name === 'word/document.xml')!.data as Buffer).toString('utf8')
    assert.equal(/<w:txbxContent[\s\S]{0,300}?<w:ins/.test(xml), false, '成稿的 txbxContent 内不得出现 w:ins')
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('未处理区：段落含他人删除修订（w:del 内的 w:delText）时 old 匹配不上 → 归 unprocessed 而非 problems（D-047）', () => {
  // delText 不进段落文本，落在被删区间上的改动 old 永远匹配不上。
  // 修复前走 problems（ok:false），会让一份含他人删除修订的原稿整批导出失败。
  const dir = mkdtempSync(join(tmpdir(), 'br-del-'))
  try {
    const body =
      '<w:p><w:r><w:t xml:space="preserve">普通段落里的错字。</w:t></w:r></w:p>' +
      '<w:p><w:r><w:t xml:space="preserve">这段前半保留，</w:t></w:r>' +
      '<w:del w:id="1" w:author="x"><w:r><w:delText xml:space="preserve">被删掉的错字。</w:delText></w:r></w:del>' +
      '<w:r><w:t xml:space="preserve">后半保留。</w:t></w:r></w:p>'
    const doc = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document ${W_NS}><w:body>${body}</w:body></w:document>`
    const src = join(dir, 'in.docx')
    writeFileSync(src, zipWrite([
      { name: 'word/document.xml', data: Buffer.from(doc, 'utf8'), method: 'deflate' as const },
      { name: '[Content_Types].xml', data: Buffer.from('<?xml version="1.0"?><Types/>', 'utf8'), method: 'deflate' as const },
    ]))
    const r = exportTrackedDocx({
      sourcePath: src, outPath: join(dir, 'out.docx'),
      changes: [
        { commentId: 'c0', blockId: 'b0', docxParagraph: 0, charStart: 6, charEnd: 8, old: '错字', new: '错词' },
        { commentId: 'c1', blockId: 'b1', docxParagraph: 1, charStart: 4, charEnd: 6, old: '错字', new: '错词' },
      ],
    })
    assert.equal(r.applied, 1)
    assert.equal(r.ok, true, `含他人删除修订的原稿不应让整批 ok:false：${r.problems.join('; ')}`)
    assert.equal(r.problems.length, 0)
    const un = r.unprocessed ?? []
    assert.equal(un.length, 1, 'delText 区间须进 unprocessed')
    assert.match(un[0]!.reason, /delText/)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})
