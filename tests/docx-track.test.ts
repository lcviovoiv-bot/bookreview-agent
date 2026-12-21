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
process.on('exit', () => { try { rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ } })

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
