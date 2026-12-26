/**
 * tests/docx-track.test.ts —— [P0-3][炸弹7] OMML 公式隔离与复杂域嵌套栈保护。
 * 只用 node:test + node:assert；.docx 用 src/util/zip.ts 现场生成在临时目录。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipRead, zipWrite } from '../src/util/zip.ts'
import { exportTrackedDocx, docxTextStats } from '../src/edit/docx-track.ts'

const require = createRequire(import.meta.url)
const tmp = mkdtempSync(join(tmpdir(), 'bookreview-docx-track-'))
process.on('exit', () => { try { rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }) } catch { /* ignore */ } })

const W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
const M_NS = 'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"'
let seq = 0
function outPath(): string { return join(tmp, `out-${seq++}.docx`) }

function makeDocx(path: string, bodyXml: string): void {
  writeFileSync(path, zipWrite([
    { name: '[Content_Types].xml', data: Buffer.from('<?xml version="1.0"?><Types/>', 'utf8'), method: 'deflate' as const },
    { name: 'word/document.xml', data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W_NS} ${M_NS}><w:body>${bodyXml}</w:body></w:document>`, 'utf8'), method: 'deflate' as const },
  ]))
}

function docXmlOf(path: string): string {
  const part = zipRead(readFileSync(path)).find(e => e.name === 'word/document.xml')
  assert.ok(part)
  return part.data.toString('utf8')
}

/** Node 内置解析器：文档必须良构，且符号与结束标签必须严格配对。 */
function assertWellFormed(xml: string): void {
  const { parseXml } = require('../src/doc/xml.ts') as typeof import('../src/doc/xml.ts')
  assert.doesNotThrow(() => parseXml(xml), 'document.xml 必须能被 XML 解析器解析')
  const stack: string[] = []
  const tagRe = /<\/?([A-Za-z_][\w.-]*:)?([A-Za-z_][\w.-]*)(?:\s[^<>]*?)?(\/?)>/g
  let m: RegExpExecArray | null
  while ((m = tagRe.exec(xml)) !== null) {
    const raw = m[0]
    if (raw.startsWith('<?') || raw.startsWith('<!')) continue
    const name = `${m[1] ?? ''}${m[2]}`
    if (raw.startsWith('</')) {
      assert.equal(stack.pop(), name, `结束标签 ${name} 不匹配`)
    } else if (m[3] !== '/') {
      stack.push(name)
    }
  }
  assert.deepEqual(stack, [], '不允许未闭合标签')
}

/** 断言 m:oMath 子树内不存在 w:r / w:t / w:ins / w:del（公式必须原样保留）。 */
function assertOmathUntouched(xml: string): void {
  const re = /<m:oMath(?:\s[^>]*)?>[\s\S]*?<\/m:oMath>/g
  let m: RegExpExecArray | null
  let count = 0
  while ((m = re.exec(xml)) !== null) {
    count++
    assert.equal(/<w:(?:r|t|ins|del)(?:\s|>)/.test(m[0]), false, '公式内不得混入 Word 文本 run / 修订标记')
    assert.equal(/<\/w:r>/.test(m[0]), false, '公式内不得出现畸形 w:r 交叉闭合')
  }
  assert.ok(count > 0, '至少需要有一个 m:oMath 子树')
}

test('炸弹7：含 OMML 公式段落的任何改动整段跳过，公式内无畸形 w:r 交叉嵌套，XML 可解析', () => {
  // 段 0 是普通段；段 1 同时含普通 w:t、「公式内 m:t」、普通 w:t —— 段落文本口径会拼出
  // "前缀公式内容后缀"，若按普通 run 切分就会把 <m:r> 与 w:r 交叉嵌套。
  const body =
    '<w:p><w:r><w:t>普通段落错字。</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t>前缀</w:t></w:r>' +
    '<m:oMathPara><m:oMath><m:r><m:rPr><m:sty m:val="p"/></m:rPr><m:t>公式内容</m:t></m:r></m:oMath></m:oMathPara>' +
    '<w:r><w:t>后缀</w:t></w:r></w:p>'
  const src = join(tmp, 'omml.docx')
  makeDocx(src, body)
  const out = outPath()
  const r = exportTrackedDocx({
    sourcePath: src, outPath: out,
    changes: [
      { commentId: 'ok', blockId: 'b0', charStart: 4, charEnd: 6, old: '错字', new: '字错', docxParagraph: 0 },
      // 改动落在公式内 m:t 对应的段落文本区间（前缀=2，公式内容=4）
      { commentId: 'bomb7', blockId: 'b1', charStart: 2, charEnd: 6, old: '公式内容', new: '公式內容', docxParagraph: 1 },
      // 同一公式段落的普通 w:t 也必须跳过（整段隔离，绝不进入公式所在 w:p）
      { commentId: 'bomb7-prefix', blockId: 'b1', charStart: 0, charEnd: 2, old: '前缀', new: '前辍', docxParagraph: 1 },
    ],
  })
  assert.equal(r.ok, true, `公式段应作为未处理区跳过，而不是失败：${r.problems.join('; ')}`)
  assert.deepEqual(r.appliedIndexes, [0], '账本只记普通段落的改动')
  assert.equal(r.unprocessed?.length, 2, '公式段两条改动都进未处理区')
  assert.match(r.unprocessed![0]!.reason, /OMML/)
  assert.match(r.unprocessed![1]!.reason, /OMML/)
  assert.deepEqual(r.problems, [])

  const doc = docXmlOf(out)
  assert.equal(doc.includes('公式內容'), false, '公式内容没有被改写')
  assert.equal(doc.includes('前辍'), false, '公式段普通文字也没有被改写')
  assertOmathUntouched(doc)
  assertWellFormed(doc)
  assert.ok(!/<m:oMath[\s\S]*?<w:ins/.test(doc), '公式内不得出现 w:ins')

  // docxTextStats 与写回口径一致：m:t 不计入普通正文字符。
  const stats = docxTextStats(doc)
  assert.equal(stats.paragraphs, 2)
  assert.equal(stats.chars, '普通段落错字。'.length + '前缀'.length + '后缀'.length)
})

test('炸弹7：m:oMathPara + display 公式内的 m:t 不可被当作 w:t 切分', () => {
  const body = '<w:p><m:oMath><m:r><m:t>x=1</m:t></m:r></m:oMath><m:oMathPara><m:oMath><m:r><m:t>y=2</m:t></m:r></m:oMath></m:oMathPara><w:r><w:t>尾</w:t></w:r></w:p>'
  const src = join(tmp, 'omml-display.docx')
  makeDocx(src, body)
  const out = outPath()
  const r = exportTrackedDocx({
    sourcePath: src, outPath: out,
    changes: [{ commentId: 'c', blockId: 'b', charStart: 0, charEnd: 3, old: 'x=1', new: 'x=2', docxParagraph: 0 }],
  })
  assert.equal(r.ok, true, r.problems.join('; '))
  assert.equal(r.applied, 0)
  assert.match(r.unprocessed![0]!.reason, /OMML/)
  const doc = docXmlOf(out)
  assert.equal(doc, docXmlOf(src), '公式段写回后逐字节不变')
  assertOmathUntouched(doc)
  assertWellFormed(doc)
})

test('fldChar 嵌套栈：begin…end 内的文本跳过，begin 前普通文字仍可改', () => {
  const body =
    '<w:p><w:r><w:t>错字前</w:t></w:r>' +
    '<w:r><w:fldChar w:fldCharType="begin"/></w:r>' +
    '<w:r><w:instrText> PAGE </w:instrText></w:r>' +
    '<w:r><w:fldChar w:fldCharType="separate"/></w:r>' +
    '<w:r><w:t>域结果</w:t></w:r>' +
    '<w:r><w:fldChar w:fldCharType="end"/></w:r>' +
    '<w:r><w:t>错字后</w:t></w:r></w:p>'
  const src = join(tmp, 'fldchar.docx')
  makeDocx(src, body)
  const out = outPath()
  const r = exportTrackedDocx({
    sourcePath: src, outPath: out,
    changes: [
      { commentId: 'before', blockId: 'b', charStart: 0, charEnd: 2, old: '错字', new: '错词', docxParagraph: 0 },
      { commentId: 'inside', blockId: 'b', charStart: 3, charEnd: 6, old: '域结果', new: '域结果2', docxParagraph: 0 },
    ],
  })
  assert.equal(r.ok, true, r.problems.join('; '))
  assert.deepEqual(r.appliedIndexes, [0])
  assert.equal(r.unprocessed?.length, 1)
  assert.match(r.unprocessed![0]!.reason, /fldChar/)
  const doc = docXmlOf(out)
  assert.match(doc, /<w:delText xml:space="preserve">错字<\/w:delText>/)
  assert.equal(doc.includes('域结果2'), false)
  assert.equal(countOf(doc, '<w:fldChar '), 3, 'fldChar 三件套原样保留')
  assertWellFormed(doc)
})

test('fldChar 嵌套栈：嵌套域深度归零后，end 后的普通文字可改', () => {
  const body =
    '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:t>外域</w:t></w:r>' +
    '<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:t>内域</w:t></w:r>' +
    '<w:r><w:fldChar w:fldCharType="end"/></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>' +
    '<w:r><w:t>普通结尾</w:t></w:r></w:p>'
  const src = join(tmp, 'fldchar-nested.docx')
  makeDocx(src, body)
  const out = outPath()
  const r = exportTrackedDocx({
    sourcePath: src, outPath: out,
    changes: [{ commentId: 'c', blockId: 'b', charStart: 4, charEnd: 8, old: '普通结尾', new: '普通结尾2', docxParagraph: 0 }],
  })
  assert.equal(r.ok, true, r.problems.join('; '))
  assert.deepEqual(r.appliedIndexes, [0])
  assert.match(docXmlOf(out), /<w:delText xml:space="preserve">普通结尾<\/w:delText>/)
  assertWellFormed(docXmlOf(out))
})

test('fldChar 未闭合 begin：从 begin 到段尾一律保护，不产出嵌套修订', () => {
  const body = '<w:p><w:r><w:t>可见</w:t></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:t>未闭合域文本</w:t></w:r></w:p>'
  const src = join(tmp, 'fldchar-open.docx')
  makeDocx(src, body)
  const out = outPath()
  const r = exportTrackedDocx({
    sourcePath: src, outPath: out,
    changes: [
      { commentId: 'ok', blockId: 'b', charStart: 0, charEnd: 2, old: '可见', new: '可见2', docxParagraph: 0 },
      { commentId: 'skip', blockId: 'b', charStart: 2, charEnd: 8, old: '未闭合域文本', new: '未闭合域文字', docxParagraph: 0 },
    ],
  })
  assert.equal(r.ok, true, r.problems.join('; '))
  assert.deepEqual(r.appliedIndexes, [0])
  assert.match(r.unprocessed![0]!.reason, /fldChar/)
  assertWellFormed(docXmlOf(out))
})

function countOf(hay: string, needle: string): number {
  let c = 0
  let i = hay.indexOf(needle)
  while (i >= 0) { c++; i = hay.indexOf(needle, i + needle.length) }
  return c
}

// ==================================================================== v2.0 §3.4：多部件 DocxLocator + 原生批注写回

import { existsSync } from 'node:fs'
import { buildDocxIndex, locateInPart, formatLocator, parseLocator, locatorKey } from '../src/edit/docx-locator.ts'

const FIXTURE = join(import.meta.dirname, '..', 'fixtures', 'docx-multipart.docx')

test('DocxLocator：覆盖 document / footnotes / endnotes / header / footer 多部件，带 part+para+cellRef+noteId 坐标', () => {
  assert.ok(existsSync(FIXTURE), '夹具 fixtures/docx-multipart.docx 必须存在')
  const idx = buildDocxIndex(FIXTURE)
  for (const p of ['word/document.xml', 'word/footnotes.xml', 'word/endnotes.xml', 'word/header1.xml', 'word/footer1.xml']) {
    assert.ok(idx.partUris.includes(p), `部件 ${p} 应被索引`)
  }
  const byText = (needle: string) => idx.paragraphs.find(p => p.text.includes(needle))

  const tbl = byText('表头单元格错字')
  assert.ok(tbl, '表格单元格段应可定位')
  assert.equal(tbl!.partUri, 'word/document.xml')
  assert.equal(tbl!.kind, 'table-cell')
  assert.equal(tbl!.cellRef, 'R1C1', '表格首行首列 → R1C1')
  assert.equal(byText('表格内容二')!.cellRef, 'R2C2')

  const fn = byText('脚注里的错字')
  assert.ok(fn, '脚注段应可定位')
  assert.equal(fn!.partUri, 'word/footnotes.xml')
  assert.equal(fn!.noteId, '1')
  assert.equal(fn!.kind, 'footnote')

  const en = byText('尾注里的错字')
  assert.equal(en!.partUri, 'word/endnotes.xml')
  assert.equal(en!.noteId, '1')

  const hd = byText('页眉里的错字')
  assert.equal(hd!.partUri, 'word/header1.xml')
  assert.equal(hd!.kind, 'header')
  const ft = byText('页脚里的错字')
  assert.equal(ft!.partUri, 'word/footer1.xml')
  assert.equal(ft!.kind, 'footer')

  // OMML 整段保护：含公式段落的段落文本计入了公式之外的普通 w:t（"公式段落前缀"），且被标 protected
  const omath = byText('公式段落前缀')
  assert.ok(omath, '公式段应可定位')
  assert.equal(omath!.protected, true)
  assert.match(omath!.protectedReason ?? '', /OMML/)

  // 坐标可序列化往返：formatLocator / parseLocator / locatorKey
  const s = formatLocator(tbl!)
  assert.equal(s, 'word/document.xml:p3:R1C1')
  const round = parseLocator(s)!
  assert.deepEqual(round, { partUri: 'word/document.xml', paraIndexInPart: 3, cellRef: 'R1C1' })
  assert.equal(locatorKey(round), locatorKey(tbl!))

  // 稳定性：两次索引逐字段相同
  const idx2 = buildDocxIndex(FIXTURE)
  assert.deepEqual(idx2.paragraphs.map(p => locatorKey(p)), idx.paragraphs.map(p => locatorKey(p)))
})

test('多部件写回：表格单元格 / 脚注 / 尾注 / 页眉 / 页脚 的 A 类替换均精确写回，OMML 段仍整段跳过', () => {
  const idx = buildDocxIndex(FIXTURE)
  const find = (needle: string) => idx.paragraphs.find(p => p.text.includes(needle))!
  const loc = (needle: string) => { const p = find(needle); return { partUri: p.partUri, paraIndexInPart: p.paraIndexInPart, ...(p.cellRef ? { cellRef: p.cellRef } : {}), ...(p.noteId !== undefined ? { noteId: p.noteId } : {}) } }

  const out = outPath()
  const r = exportTrackedDocx({
    sourcePath: FIXTURE, outPath: out,
    changes: [
      { commentId: 'tbl', blockId: 'b-tbl', charStart: 0, charEnd: 2, old: '表头', new: '表头2', locator: loc('表头单元格错字') },
      { commentId: 'fn', blockId: 'b-fn', charStart: 4, charEnd: 6, old: '错字', new: '正字', locator: loc('脚注里的错字') },
      { commentId: 'en', blockId: 'b-en', charStart: 4, charEnd: 6, old: '错字', new: '正字', locator: loc('尾注里的错字') },
      { commentId: 'hd', blockId: 'b-hd', charStart: 4, charEnd: 6, old: '错字', new: '正字', locator: loc('页眉里的错字') },
      { commentId: 'ft', blockId: 'b-ft', charStart: 4, charEnd: 6, old: '错字', new: '正字', locator: loc('页脚里的错字') },
      // 公式段：整段跳过（未处理区），不写
      { commentId: 'om', blockId: 'b-om', charStart: 0, charEnd: 4, old: '公式段落', new: '公式段落2', locator: loc('公式段落前缀') },
    ],
  })
  assert.equal(r.ok, true, r.problems.join('; '))
  assert.deepEqual(r.appliedIndexes, [0, 1, 2, 3, 4], '前 5 条写入；公式段进未处理区')
  assert.equal(r.unprocessed?.length, 1)
  assert.match(r.unprocessed![0]!.reason, /OMML/)
  assert.equal(r.applied, 5)
  assert.ok((r.touchedParts ?? []).map(t => t.partUri).sort().join(',') === ['word/document.xml', 'word/endnotes.xml', 'word/footnotes.xml', 'word/footer1.xml', 'word/header1.xml'].sort().join(','))

  const parts = new Map(zipRead(readFileSync(out)).map(e => [e.name, e.data.toString('utf8')]))
  assert.match(parts.get('word/document.xml')!, /<w:ins [^>]*><w:r><w:t xml:space="preserve">表头2<\/w:t><\/w:r><\/w:ins>/)
  assert.match(parts.get('word/footnotes.xml')!, /<w:ins [^>]*><w:r><w:t xml:space="preserve">正字<\/w:t>/)
  assert.match(parts.get('word/endnotes.xml')!, /<w:delText xml:space="preserve">错字<\/w:delText>/)
  assert.match(parts.get('word/header1.xml')!, /<w:ins /)
  assert.match(parts.get('word/footer1.xml')!, /<w:ins /)
  // OMML 公式子树未被改写
  assertOmathUntouched(parts.get('word/document.xml')!)
  for (const [name, xml] of parts) {
    if (!name.endsWith('.xml')) continue
    if (/document|footnotes|endnotes|header|footer/.test(name)) assertWellFormed(xml)
  }
  // 原稿未被覆盖（outPath ≠ sourcePath）
  assert.notEqual(out, FIXTURE)
})

test('跨 Run 域保护：一个逻辑词被拆到多个 w:r（含 rPr 不同）时替换不破坏 run 边界与 rPr', () => {
  const body = '<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>跨</w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>Run</w:t></w:r><w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t>分段</w:t></w:r><w:r><w:t>，保留。</w:t></w:r></w:p>'
  const src = join(tmp, 'crossrun.docx')
  makeDocx(src, body)
  const out = outPath()
  // "跨Run分段" 占 char 0..7
  const r = exportTrackedDocx({
    sourcePath: src, outPath: out,
    changes: [{ commentId: 'x', blockId: 'b', charStart: 0, charEnd: 6, old: '跨Run分段', new: '跨Run分段词', docxParagraph: 0 }],
  })
  assert.equal(r.ok, true, r.problems.join('; '))
  assert.deepEqual(r.appliedIndexes, [0])
  const doc = docXmlOf(out)
  assertWellFormed(doc)
  // 被改区是一个 w:del（内含原有各 run 的 delText，保留各自 rPr）+ 一个 w:ins（rPr 取首个被改 run）
  assert.equal(countOf(doc, '<w:del '), 1)
  assert.equal(countOf(doc, '<w:ins '), 1)
  assert.match(doc, /<w:delText xml:space="preserve">跨<\/w:delText>/)
  assert.match(doc, /<w:delText xml:space="preserve">Run<\/w:delText>/)
  assert.match(doc, /<w:delText xml:space="preserve">分段<\/w:delText>/)
  // 原 run 的 rPr 仍在（b 在该 del 的 run 的 rPr 中）
  assert.match(doc, /<w:rPr><w:b\/><\/w:rPr><w:delText[^>]*>跨<\/w:delText>/)
  // 剩余内容" ，保留。" 仍保留（未被吞掉）
  assert.match(doc, /<w:t[^>]*>，保留。<\/w:t>/)
})

test('原生 word/comments.xml：多 w:author（初审/复审/终审）+ commentRangeStart/End/Reference + 部件引用正确', () => {
  const idx = buildDocxIndex(FIXTURE)
  const find = (needle: string) => idx.paragraphs.find(p => p.text.includes(needle))!
  const p = find('第一段正文')
  const out = outPath()
  const r = exportTrackedDocx({
    sourcePath: FIXTURE, outPath: out,
    changes: [],
    comments: [
      { id: 'cm-1', author: '初审', text: '初审：核对引文出处。', date: '2026-01-02T00:00:00Z', anchor: { partUri: p.partUri, paraIndexInPart: p.paraIndexInPart, charStart: 0, charEnd: 4 } },
      { id: 'cm-2', author: '复审', text: '复审：此处需补注释。', date: '2026-01-03T00:00:00Z', anchor: { partUri: p.partUri, paraIndexInPart: p.paraIndexInPart, charStart: 4, charEnd: 8 } },
      { id: 'cm-3', author: '终审', text: '终审：同意复审意见。', date: '2026-01-04T00:00:00Z', anchor: { partUri: p.partUri, paraIndexInPart: p.paraIndexInPart, charStart: 0, charEnd: 8 } },
    ],
  })
  assert.equal(r.ok, true, r.problems.join('; '))
  assert.equal(r.comments?.written, 3)
  assert.deepEqual(r.comments?.byAuthor, { 初审: 1, 复审: 1, 终审: 1 })
  assert.equal(r.comments?.anchored, 3)

  const zip = zipRead(readFileSync(out))
  const names = zip.map(e => e.name)
  assert.ok(names.includes('word/comments.xml'), '必须新建 word/comments.xml')
  const cm = zip.find(e => e.name === 'word/comments.xml')!.data.toString('utf8')
  assertWellFormed(cm)
  assert.equal(countOf(cm, '<w:comment '), 3)
  for (const a of ['初审', '复审', '终审']) assert.ok(cm.includes(`w:author="${a}"`), `w:author=${a}`)
  assert.ok(cm.includes('初审：核对引文出处。'))
  // w:id 互不重复
  const ids = [...cm.matchAll(/<w:comment\b[^>]*w:id="(\d+)"/g)].map(m => m[1])
  assert.equal(new Set(ids).size, 3)

  const doc = zip.find(e => e.name === 'word/document.xml')!.data.toString('utf8')
  assertWellFormed(doc)
  assert.equal(countOf(doc, '<w:commentRangeStart '), 3)
  assert.equal(countOf(doc, '<w:commentRangeEnd '), 3)
  assert.equal(countOf(doc, '<w:commentReference '), 3)
  // 每个 commentReference 的 id 都在 comments.xml 里有对应 w:comment
  for (const m of doc.matchAll(/<w:commentReference w:id="(\d+)"\/>/g)) assert.ok(ids.includes(m[1]!), `ref id ${m[1]} 应有对应 comment`)

  // [Content_Types].xml 与 rels 引用正确
  const ct = zip.find(e => e.name === '[Content_Types].xml')!.data.toString('utf8')
  assert.ok(ct.includes('/word/comments.xml'))
  assert.ok(ct.includes('wordprocessingml.comments+xml'))
  const rels = zip.find(e => e.name === 'word/_rels/document.xml.rels')!.data.toString('utf8')
  assert.ok(rels.includes('relationships/comments'))
  assert.ok(/Target="comments\.xml"/.test(rels))
  assertWellFormed(rels)
  assertWellFormed(ct)
})

test('单文件合成导出：同一份 docx 同时含修订痕迹（w:ins/w:del）+ 页边批注（comments.xml）', () => {
  const idx = buildDocxIndex(FIXTURE)
  const find = (needle: string) => idx.paragraphs.find(p => p.text.includes(needle))!
  const p = find('第一段正文')
  const fn = find('脚注里的错字')
  const out = outPath()
  const r = exportTrackedDocx({
    sourcePath: FIXTURE, outPath: out,
    changes: [
      { commentId: 'fix', blockId: 'b1', charStart: 7, charEnd: 9, old: '错别', new: '错别2', locator: { partUri: p.partUri, paraIndexInPart: p.paraIndexInPart } },
      { commentId: 'fix2', blockId: 'b2', charStart: 4, charEnd: 6, old: '错字', new: '正字', locator: { partUri: fn.partUri, paraIndexInPart: fn.paraIndexInPart } },
    ],
    comments: [
      { id: 'risk-1', author: '终审', text: 'risk 待核：此处表述需核对。', anchor: { partUri: p.partUri, paraIndexInPart: p.paraIndexInPart, charStart: 0, charEnd: 4 } },
    ],
  })
  assert.equal(r.ok, true, r.problems.join('; '))
  assert.equal(r.applied, 2)
  assert.equal(r.comments?.written, 1)
  const zip = zipRead(readFileSync(out))
  const doc = zip.find(e => e.name === 'word/document.xml')!.data.toString('utf8')
  assert.equal(countOf(doc, '<w:ins ') >= 1, true)
  assert.equal(countOf(doc, '<w:del ') >= 1, true)
  assert.equal(countOf(doc, '<w:commentRangeStart '), 1)
  assert.ok(zip.some(e => e.name === 'word/comments.xml'))
  // 同一 docx 内，写回后仍整体 XML 良构
  for (const n of ['word/document.xml', 'word/footnotes.xml', 'word/comments.xml']) {
    assertWellFormed(zip.find(e => e.name === n)!.data.toString('utf8'))
  }
})

test('locateInPart：段落索引与 docx-track 的 w:p 文档序同口径（含分隔符注段）', () => {
  const xml = '<?xml version="1.0"?><w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:footnote w:type="separator" w:id="0"><w:p><w:r><w:t>sep</w:t></w:r></w:p></w:footnote>' +
    '<w:footnote w:id="1"><w:p><w:r><w:t>脚注文本</w:t></w:r></w:p></w:footnote></w:footnotes>'
  const ps = locateInPart('word/footnotes.xml', xml)
  assert.equal(ps.length, 1, '分隔符注的 w:p 不产生定位条目，但占段序')
  assert.equal(ps[0]!.paraIndexInPart, 1)
  assert.equal(ps[0]!.noteId, '1')
  assert.equal(ps[0]!.text, '脚注文本')
})

test('parseDocxLocators：把 parseDocx 的 -1 块（表格/脚注/尾注/页眉/页脚）桥接为多部件坐标', async () => {
  // dynamic import：避免与 doc.test.ts 的加载顺序产生副作用
  const { parseDocx, parseDocxLocators } = await import('../src/doc/docx.ts')
  const buf = readFileSync(FIXTURE)
  const parsed = parseDocx(buf)
  const locs = parseDocxLocators(buf)
  assert.equal(locs.length, parsed.blocks.length)
  const tblIdx = parsed.blocks.findIndex(b => b.type === 'table')
  assert.ok(tblIdx >= 0)
  assert.equal(locs[tblIdx]!.partUri, 'word/document.xml')
  assert.equal(locs[tblIdx]!.cellRef, 'R1C1')

  const noteBlocks = parsed.blocks.map((b, i) => ({ b, loc: locs[i] })).filter(x => x.b.type === 'footnote')
  assert.equal(noteBlocks.length, 2, '脚注 + 尾注各一块（parseDocx 均为 type=footnote）')
  assert.ok(noteBlocks.some(x => x.loc?.partUri === 'word/footnotes.xml'))
  assert.ok(noteBlocks.some(x => x.loc?.partUri === 'word/endnotes.xml'))
  assert.equal(noteBlocks.find(x => x.loc?.partUri === 'word/endnotes.xml')!.b.text.includes('尾注'), true)

  const hd = parsed.blocks.findIndex(b => b.type === 'header')
  const ft = parsed.blocks.findIndex(b => b.type === 'footer')
  assert.equal(locs[hd]!.partUri, 'word/header1.xml')
  assert.equal(locs[ft]!.partUri, 'word/footer1.xml')
})

test('reviewCommentsToDocxComments：review.json 批注 → 原生 OOXML 批注输入（三审多 w:author 映射）', async () => {
  const { reviewCommentsToDocxComments } = await import('../src/edit/docx-track.ts')
  const idx = buildDocxIndex(FIXTURE)
  const p = idx.paragraphs.find(x => x.text.includes('第一段正文'))!
  const loc = { partUri: p.partUri, paraIndexInPart: p.paraIndexInPart }
  const review = {
    comments: [
      { commentId: 'cm-1', origin: 'model', lane: 'proofreading', triage: 'error', severity: 'MAJOR', category: 'typo', confidence: 'certain', summary: '错别字', bodyMarkdown: '「错别」应为「错别2」', location: { book: { chapterId: 'ch01', blockId: 'ch01.b002', charStart: 7, charEnd: 9, quoteSelector: { exact: '错别', prefix: '', suffix: '' } } }, evidence: [], basis: {}, suggestedEdit: { kind: 'replace', text: '错别2' }, actionPolicy: 'auto' },
      { commentId: 'cm-2', origin: 'rule', lane: 'proofreading', triage: 'suspected', severity: 'MINOR', category: 'format', confidence: 'certain', summary: '体例统一', bodyMarkdown: '', location: { book: { chapterId: 'ch01', blockId: 'ch01.b002', charStart: 0, charEnd: 4, quoteSelector: { exact: '第一段正', prefix: '', suffix: '' } } }, evidence: [], basis: { ruleId: 'F-QUOTE-CURLY' }, suggestedEdit: null, advice: '统一弯引号', actionPolicy: 'advice' },
      { commentId: 'cm-3', origin: 'model', lane: 'review', triage: 'risk', severity: 'CRITICAL', category: 'affair', confidence: 'certain', summary: '涉政待核', bodyMarkdown: '', location: { book: { chapterId: 'ch01', blockId: 'ch01.b002', charStart: 0, charEnd: 4, quoteSelector: { exact: '第一段正', prefix: '', suffix: '' } } }, evidence: [], basis: {}, suggestedEdit: null, advice: null, actionPolicy: 'risk' },
    ],
    // 其余字段不参与本测试
  } as unknown as import('../src/contracts.ts').ReviewDocument

  const inputs = reviewCommentsToDocxComments(review, { blockLocator: () => loc })
  assert.equal(inputs.length, 3)
  assert.equal(inputs[0]!.author, '审校·自动编校')
  assert.equal(inputs[1]!.author, '全书体例统一')
  assert.equal(inputs[2]!.author, '审校·合规核准')
  assert.deepEqual(inputs[0]!.anchor, { partUri: loc.partUri, paraIndexInPart: loc.paraIndexInPart, charStart: 7, charEnd: 9 })
  assert.match(inputs[0]!.text, /错别字/)

  // 端到端：转换后的批注可直接喂给 exportTrackedDocx
  const out = outPath()
  const r = exportTrackedDocx({ sourcePath: FIXTURE, outPath: out, changes: [], comments: inputs })
  assert.equal(r.ok, true, r.problems.join('; '))
  assert.equal(r.comments?.written, 3)
  assert.deepEqual(r.comments?.byAuthor, { '审校·自动编校': 1, '全书体例统一': 1, '审校·合规核准': 1 })
})

test('保真自检（python-docx / lxml）：多部件写回 + 原生批注产物 XML 良构、部件引用正确、可被 python-docx 打开', (t) => {
  // 依赖本机 python3 + python-docx + lxml（AGENTS.md §3 已核实本机具备）；缺失则跳过而不是误报。
  const { spawnSync } = require('node:child_process') as typeof import('node:child_process')
  const probe = spawnSync('python3', ['-c', 'import docx, lxml; print("ok")'], { encoding: 'utf8' })
  if (probe.status !== 0) { t.skip('python3 + python-docx/lxml 不可用'); return }

  const idx = buildDocxIndex(FIXTURE)
  const find = (s: string) => idx.paragraphs.find(p => p.text.includes(s))!
  const loc = (s: string) => { const p = find(s); return { partUri: p.partUri, paraIndexInPart: p.paraIndexInPart } }
  const out = outPath()
  const r = exportTrackedDocx({
    sourcePath: FIXTURE, outPath: out,
    changes: [
      { commentId: 'a', blockId: 'b1', charStart: 7, charEnd: 9, old: '错别', new: '错别2', locator: loc('第一段正文') },
      { commentId: 'b', blockId: 'b2', charStart: 0, charEnd: 2, old: '表头', new: '表头2', locator: { ...loc('表头单元格错字'), cellRef: 'R1C1' } },
      { commentId: 'c', blockId: 'b3', charStart: 4, charEnd: 6, old: '错字', new: '正字', locator: loc('脚注里的错字') },
      { commentId: 'd', blockId: 'b4', charStart: 4, charEnd: 6, old: '错字', new: '正字', locator: loc('尾注里的错字') },
      { commentId: 'e', blockId: 'b5', charStart: 4, charEnd: 6, old: '错字', new: '正字', locator: loc('页眉里的错字') },
      { commentId: 'f', blockId: 'b6', charStart: 4, charEnd: 6, old: '错字', new: '正字', locator: loc('页脚里的错字') },
    ],
    comments: [
      { id: 'cm1', author: '初审', text: '初审意见', anchor: { ...loc('第一段正文'), charStart: 0, charEnd: 4 } },
      { id: 'cm2', author: '复审', text: '复审意见', anchor: { ...loc('脚注里的错字'), charStart: 0, charEnd: 2 } },
      { id: 'cm3', author: '终审', text: '终审意见', anchor: { ...loc('页眉里的错字'), charStart: 0, charEnd: 2 } },
    ],
  })
  assert.equal(r.ok, true, r.problems.join('; '))

  const script = [
    'import sys, zipfile, posixpath',
    'from lxml import etree',
    'import docx',
    'p = sys.argv[1]',
    'z = zipfile.ZipFile(p); names = z.namelist()',
    'for n in names:',
    '    if n.endswith(".xml") or n.endswith(".rels"): etree.fromstring(z.read(n))',
    'd = docx.Document(p)',
    'ct = etree.fromstring(z.read("[Content_Types].xml"))',
    'ns = {"ct": "http://schemas.openxmlformats.org/package/2006/content-types"}',
    'for o in ct.findall("ct:Override", ns): assert o.get("PartName").lstrip("/") in names, o.get("PartName")',
    'assert "word/comments.xml" in names',
    'for n in names:',
    '    if n.endswith(".rels"):',
    '        r = etree.fromstring(z.read(n)); base = n.replace("_rels/", "").replace(".rels", ""); d0 = posixpath.dirname(base)',
    '        for rel in r:',
    '            tgt = rel.get("Target")',
    '            if tgt.startswith("http"): continue',
    '            tp = tgt.lstrip("/") if tgt.startswith("/") else posixpath.normpath(posixpath.join(d0, tgt))',
    '            assert tp in names, (n, tgt, tp)',
    'W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"',
    'cm = etree.fromstring(z.read("word/comments.xml"))',
    'cids = {c.get(W+"id") for c in cm.iter(W+"comment")}',
    'assert len(cids) == 3 and len({c.get(W+"author") for c in cm.iter(W+"comment")}) == 3',
    'doc = etree.fromstring(z.read("word/document.xml"))',
    'for eid in [e.get(W+"id") for e in doc.iter(W+"commentRangeStart")]: assert eid in cids',
    'assert len(d.paragraphs) > 0 and len(d.tables) == 1',
    'print("OK", len(d.paragraphs), len(d.tables))',
  ].join('\n')
  const res = spawnSync('python3', ['-c', script, out], { encoding: 'utf8' })
  assert.equal(res.status, 0, `python 保真校验失败：${res.stderr}\n${res.stdout}`)
  assert.match(res.stdout, /^OK /)
})

test('fidelityFromDocx 多部件口径：含脚注/尾注/页眉/页脚改动时 delta 与 changes 一致', async () => {
  const { fidelityFromDocx } = await import('../src/edit/fidelity.ts')
  const idx = buildDocxIndex(FIXTURE)
  const find = (s: string) => idx.paragraphs.find(p => p.text.includes(s))!
  const loc = (s: string) => { const p = find(s); return { partUri: p.partUri, paraIndexInPart: p.paraIndexInPart } }
  const out = outPath()
  const r = exportTrackedDocx({
    sourcePath: FIXTURE, outPath: out,
    changes: [
      { commentId: 'c1', blockId: 'b1', charStart: 4, charEnd: 6, old: '错字', new: '正字', locator: loc('脚注里的错字') },
      { commentId: 'c2', blockId: 'b2', charStart: 4, charEnd: 6, old: '错字', new: '正字', locator: loc('页眉里的错字') },
    ],
  })
  assert.equal(r.ok, true, r.problems.join('; '))
  const changes = [
    { commentId: 'c1', channel: 'auto', mode: 'tracked', policy: 'auto', blockId: 'b1', charStart: 4, charEnd: 6, old: '错字', new: '正字', basis: '', source: 'rule', appliedAt: '2026-01-01T00:00:00Z', changeId: 'k1' },
    { commentId: 'c2', channel: 'auto', mode: 'tracked', policy: 'auto', blockId: 'b2', charStart: 4, charEnd: 6, old: '错字', new: '正字', basis: '', source: 'rule', appliedAt: '2026-01-01T00:00:00Z', changeId: 'k2' },
  ] as unknown as import('../src/edit/types.ts').ChangeRecord[]
  const f = fidelityFromDocx(FIXTURE, out, changes, [])
  assert.equal(f.ok, true, f.problems.join('; '))
  assert.equal(f.delta, 0)
})

test('exportFromActions 端到端：表格单元格 A 类改动通过 DocxLocator 精确写回 R2C1', async () => {
  const { parseDocx } = await import('../src/doc/docx.ts')
  const { exportFromActions } = await import('../src/edit/export-from-actions.ts')
  const { SCHEMA_VERSION } = await import('../src/contracts.ts')
  const { zipRead } = await import('../src/util/zip.ts')
  const { readFileSync, mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const parsed = parseDocx(readFileSync(FIXTURE))
  const tblIdx = parsed.blocks.findIndex(b => b.type === 'table')
  assert.ok(tblIdx >= 0)
  const tableBlock = parsed.blocks[tblIdx]!
  const target = '表格内容错字一' // R2C1
  const cs = tableBlock.text.indexOf(target)
  assert.ok(cs >= 0, `table block text=${tableBlock.text}`)
  const blockId = 'tbl-1'
  const bm = {
    schemaVersion: SCHEMA_VERSION,
    source: 'docx', sourcePath: FIXTURE, sourceSha256: 'x', bookId: 'bk', title: 't',
    chapters: [{ chapterId: 'ch01', title: 'c', blockIds: parsed.blocks.map((_, i) => `b${i}`), charCount: tableBlock.text.length }],
    blocks: parsed.blocks.map((b, i) => ({
      blockId: i === tblIdx ? blockId : `b${i}`, chapterId: 'ch01', type: b.type, text: b.text,
      bookStart: 0, bookEnd: b.text.length, docxParagraph: b.docxParagraph ?? -1,
    })),
    notes: [],
  }
  const old = '错字'
  const start = cs + target.indexOf(old)
  const c = {
    commentId: 'cm-tbl', origin: 'rule', lane: 'proofreading', triage: 'error', severity: 'MAJOR', category: '规范词', confidence: 'certain',
    summary: '表格错字', bodyMarkdown: '', location: { book: { chapterId: 'ch01', blockId, charStart: start, charEnd: start + old.length, quoteSelector: { exact: old, prefix: '', suffix: '' } } },
    evidence: [], basis: { ruleId: 'R' }, suggestedEdit: { kind: 'replace', text: '正字' }, actionPolicy: 'auto', editorState: 'open',
  }
  const effective = { schemaVersion: SCHEMA_VERSION, bookId: 'bk', bookTitle: 't', asOf: '2026-01-01', dataAsOf: null, staleAtReview: false, asOfStale: false,
    verdict: { level: '可进入编校', confidence: '低', basis: [] }, comments: [c], stats: { total: 1, byTriage: { error: 1, suspected: 0, hint: 0, risk: 0 }, bySeverity: { BLOCKER: 0, CRITICAL: 0, MAJOR: 1, MINOR: 0, SUGGESTION: 0 }, byPolicy: { auto: 1, confirm: 0, advice: 0, risk: 0 } }, effectiveOf: 'snapshot', appliedActions: 0 }
  const outDir = mkdtempSync(join(tmpdir(), 'br-p2-e2e-'))
  const res = await exportFromActions({ effective: effective as any, actions: [], bm: bm as any, sourcePath: FIXTURE, outDir, mode: 'tracked' })
  assert.equal(res.ok, true, res.problems.join('; '))
  assert.equal(res.applied, 1, `applied=${res.applied} problems=${res.problems.join('; ')}`)
  const outDocx = res.outputFiles.find(f => f.endsWith('.docx'))!
  const docXml = zipRead(readFileSync(outDocx)).find(e => e.name === 'word/document.xml')!.data.toString('utf8')
  const cellXml = docXml.slice(docXml.indexOf('表格内容'), docXml.indexOf('表格内容二'))
  assert.match(cellXml, /表格内容/)
  assert.match(cellXml, /<w:delText[^>]*>错字<\/w:delText>/)
  assert.match(cellXml, /<w:t[^>]*>正字<\/w:t>/)
  assert.match(cellXml, /一<\/w:t>/)
  assert.match(docXml, /<w:ins\b/)
  assert.match(docXml, /<w:del\b/)
})

test('D-074：exportFromActions 多段落单元格 + 段首/段尾空格 → 精确写回第二段', async () => {
  const { parseDocx } = await import('../src/doc/docx.ts')
  const { exportFromActions } = await import('../src/edit/export-from-actions.ts')
  const { SCHEMA_VERSION } = await import('../src/contracts.ts')
  const { readFileSync, mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const src = join(tmp, `multi-para-${seq++}.docx`)
  // 单元格内含两个 w:p，均有段首/段尾空格；改动落在第二段「做为」
  const body = `<w:tbl><w:tr><w:tc>`
    + `<w:p><w:r><w:t xml:space="preserve"> 甲段 </w:t></w:r></w:p>`
    + `<w:p><w:r><w:t xml:space="preserve"> 乙段做为 </w:t></w:r></w:p>`
    + `</w:tc></w:tr></w:tbl>`
  makeDocx(src, body)
  const parsed = parseDocx(readFileSync(src))
  const tblIdx = parsed.blocks.findIndex(b => b.type === 'table')
  assert.ok(tblIdx >= 0)
  const tableBlock = parsed.blocks[tblIdx]!
  assert.equal(tableBlock.text, '甲段 乙段做为')
  const blockId = 'tbl-multi'
  const start = tableBlock.text.indexOf('做为')
  assert.ok(start >= 0)
  const c = {
    commentId: 'cm-multi', origin: 'rule', lane: 'proofreading', triage: 'error', severity: 'MAJOR',
    category: '规范词', confidence: 'certain', summary: '多段落单元格错词', bodyMarkdown: '',
    location: { book: { chapterId: 'ch01', blockId, charStart: start, charEnd: start + 2, quoteSelector: { exact: '做为', prefix: '', suffix: '' } } },
    evidence: [], basis: { ruleId: 'R' }, suggestedEdit: { kind: 'replace', text: '作为' },
    actionPolicy: 'auto', editorState: 'open',
  }
  const effective = {
    schemaVersion: SCHEMA_VERSION, bookId: 'bk', bookTitle: 't', asOf: '2026-01-01', dataAsOf: null,
    staleAtReview: false, asOfStale: false, verdict: { level: '可进入编校', confidence: '低', basis: [] },
    comments: [c],
    stats: { total: 1, byTriage: { error: 1, suspected: 0, hint: 0, risk: 0 }, bySeverity: { BLOCKER: 0, CRITICAL: 0, MAJOR: 1, MINOR: 0, SUGGESTION: 0 }, byPolicy: { auto: 1, confirm: 0, advice: 0, risk: 0 } },
    effectiveOf: 'snapshot', appliedActions: 0,
  }
  const bm = {
    schemaVersion: SCHEMA_VERSION, source: 'docx', sourcePath: src, sourceSha256: 'x', bookId: 'bk', title: 't',
    chapters: [{ chapterId: 'ch01', title: 'c', blockIds: parsed.blocks.map((_, i) => `b${i}`), charCount: tableBlock.text.length }],
    blocks: parsed.blocks.map((b, i) => ({
      blockId: i === tblIdx ? blockId : `b${i}`, chapterId: 'ch01', type: b.type, text: b.text,
      bookStart: 0, bookEnd: b.text.length, docxParagraph: b.docxParagraph ?? -1,
    })),
    notes: [],
  }
  const outDir = mkdtempSync(join(tmpdir(), 'br-d074-cell-'))
  const res = await exportFromActions({ effective: effective as any, actions: [], bm: bm as any, sourcePath: src, outDir, mode: 'tracked' })
  assert.equal(res.ok, true, res.problems.join('; '))
  assert.equal(res.applied, 1, `applied=${res.applied} problems=${res.problems.join('; ')}`)
  const outDocx = res.outputFiles.find(f => f.endsWith('.docx'))!
  const docXml = docXmlOf(outDocx)
  assertWellFormed(docXml)
  // 写回必须落在第二段（乙段做为 → 乙段作为），第一段「 甲段 」保持原样
  assert.match(docXml, /<w:t xml:space="preserve"> 甲段 <\/w:t>/)
  assert.match(docXml, /<w:delText[^>]*>做为<\/w:delText>/)
  assert.match(docXml, /<w:t[^>]*>作为<\/w:t>/)
  assert.match(docXml, /<w:ins\b/)
  assert.match(docXml, /<w:del\b/)
})
