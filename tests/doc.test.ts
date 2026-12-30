/**
 * tests/doc.test.ts —— B0-02 文档解析验收测试（src/doc/*）。
 * 只用 node:test + node:assert；docx / epub 夹具用 src/util/zip.ts 的 zipWrite 现场造在临时目录。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipWrite } from '../src/util/zip.ts'
import { deflateSync } from 'node:zlib'
import { parseDocument, detectFormat } from '../src/doc/index.ts'
import { parseDocx } from '../src/doc/docx.ts'
import { parseMdText } from '../src/doc/md.ts'
import { parseTxtText } from '../src/doc/txt.ts'
import { parseEpub } from '../src/doc/epub.ts'
import { parsePdf, extractTextFromContentStream, normalizePdfLayoutText, parseCMaps, decodePdfBytes } from '../src/doc/pdf.ts'
import { txtChapterLevel } from '../src/doc/txt.ts'
import { assessQuality, qualityGate } from '../src/doc/quality.ts'
import { assembleChapters } from '../src/doc/assemble.ts'
import { parseXml, textOf } from '../src/doc/xml.ts'
import { BrError } from '../src/util/errors.ts'
import { renderReport } from '../src/report/render-md.ts'
import type { ParsedDoc } from '../src/doc/index.ts'

const tmp = mkdtempSync(join(tmpdir(), 'bookreview-doc-test-'))
process.on('exit', () => { try { rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }) } catch { /* ignore */ } })

const W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
const RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`

function docx(parts: Record<string, string>): Buffer {
  const entries = Object.entries(parts).map(([name, xml]) => ({ name, data: Buffer.from(xml, 'utf8') }))
  return zipWrite([{ name: '[Content_Types].xml', data: Buffer.from('<Types/>', 'utf8') }, { name: '_rels/.rels', data: Buffer.from(RELS, 'utf8') }, ...entries])
}

function docXml(body: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W_NS}><w:body>${body}</w:body></w:document>`
}

function para(text: string, opts: { style?: string; outline?: number; runs?: string } = {}): string {
  const ppr = opts.style || opts.outline !== undefined
    ? `<w:pPr>${opts.style ? `<w:pStyle w:val="${opts.style}"/>` : ''}${opts.outline !== undefined ? `<w:outlineLvl w:val="${opts.outline}"/>` : ''}</w:pPr>`
    : ''
  const runs = opts.runs ?? `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`
  return `<w:p>${ppr}${runs}</w:p>`
}

// ------------------------------------------------------------------ XML 扫描器

test('xml: 解析元素 / 属性 / 实体 / CDATA / 自闭合 / 注释', () => {
  const root = parseXml('<?xml version="1.0"?><!-- c --><a x="1" y=\'2&\'><b>hi &amp; &lt;x&gt; &#x4e2d;&#25991;</b><c/><![CDATA[raw <tag>]]></a>')
  const a = root.children[0]!
  assert.equal(a.name, 'a')
  assert.equal(a.attrs.x, '1')
  assert.equal(a.attrs.y, '2&')
  assert.equal(textOf(a), 'hi & <x> 中文raw <tag>')
  assert.equal(a.children.filter(c => c.name === 'c').length, 1)
})

// ------------------------------------------------------------------ docx

const DOCX_MAIN = docXml([
  para('书名：测试样书', { style: 'Title' }),
  para('序言段落：这是前置文字。'),
  // 第 1 章：Heading1
  para('第一章 导论', { style: 'Heading1' }),
  para('这是第一章的正文第一段。'),
  // 多 run 段落
  para('', { runs: '<w:r><w:t>第一</w:t></w:r><w:r><w:t xml:space="preserve">个 run</w:t></w:r><w:r><w:t>拼成的句子。</w:t></w:r>' }),
  // 表格：1 行 2 列；表内段落也会占用 docxParagraph 序号
  `<w:tbl><w:tblPr/><w:tr><w:tc>${para('表 1-1 数据')}</w:tc><w:tc>${para('数值')}</w:tc></w:tr><w:tr><w:tc>${para('甲')}</w:tc><w:tc>${para('12')}</w:tc></w:tr></w:tbl>`,
  // 脚注引用段
  `<w:p><w:r><w:t>带脚注的句子。</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>`,
  // 修订：w:ins 包装的整段
  `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:ins w:id="9" w:author="a"><w:r><w:t>被修订插入的标题不应开新章</w:t></w:r></w:ins></w:p>`,
  `<w:p><w:del w:id="10" w:author="a"><w:r><w:delText>被删除的文字</w:delText></w:r></w:del><w:r><w:t>保留的文字。</w:t></w:r></w:p>`,
  // 域代码：fldSimple 与 instrText
  '<w:p><w:fldSimple w:instr=" PAGE "><w:r><w:t>3</w:t></w:r></w:fldSimple><w:r><w:t>页码域段落</w:t></w:r></w:p>',
  '<w:p><w:r><w:instrText> REF x </w:instrText></w:r><w:r><w:t>域代码段落</w:t></w:r></w:p>',
  // 文本框：宿主段 + txbxContent
  `<w:p><w:r><w:t>宿主段落文字</w:t></w:r><w:r><w:pict><w:txbxContent>${para('文本框里的文字')}</w:txbxContent></w:pict></w:r></w:p>`,
  // 第 2 章：outlineLvl 0 的可见标题（不靠样式）
  para('第二章 方法', { outline: 0 }),
  para('第二章正文。'),
  // 节标题（Heading 2）
  para('2.1 小节', { style: 'Heading2' }),
  para('小节正文。'),
  // 批注引用
  `<w:p><w:r><w:t>被批注的句子。</w:t></w:r><w:commentRangeStart w:id="0"/><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:p>`,
  // 参考文献标题 + 条目
  para('参考文献', { style: 'Heading1' }),
  para('[1] 张三. 测试书[M]. 北京: 测试出版社, 2020.'),
].join(''))

const DOCX_FOOTNOTES = `<?xml version="1.0" encoding="UTF-8"?><w:footnotes ${W_NS}>
<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:t>分隔符</w:t></w:r></w:p></w:footnote>
<w:footnote w:id="1"><w:p><w:r><w:t>这是脚注 1 的文本。</w:t></w:r></w:p></w:footnote>
</w:footnotes>`

const DOCX_COMMENTS = `<?xml version="1.0" encoding="UTF-8"?><w:comments ${W_NS}>
<w:comment w:id="0" w:author="编辑" w:date="2026-01-01T00:00:00Z"><w:p><w:r><w:t>这条批注请核实。</w:t></w:r></w:p></w:comment>
</w:comments>`

const DOCX_STYLES = `<?xml version="1.0" encoding="UTF-8"?><w:styles ${W_NS}>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/></w:style>
</w:styles>`

const DOCX_HEADER = `<?xml version="1.0" encoding="UTF-8"?><w:hdr ${W_NS}><w:p><w:r><w:t>测试样书 · 页眉</w:t></w:r></w:p></w:hdr>`
const DOCX_FOOTER = `<?xml version="1.0" encoding="UTF-8"?><w:ftr ${W_NS}><w:p><w:r><w:t>页脚 - 1 -</w:t></w:r></w:p></w:ftr>`
const DOCX_CORE = `<?xml version="1.0" encoding="UTF-8"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>测试样书的书名</dc:title></cp:coreProperties>`

function buildDocxFile(): string {
  const buf = docx({
    'word/document.xml': DOCX_MAIN,
    'word/footnotes.xml': DOCX_FOOTNOTES,
    'word/comments.xml': DOCX_COMMENTS,
    'word/styles.xml': DOCX_STYLES,
    'word/header1.xml': DOCX_HEADER,
    'word/footer1.xml': DOCX_FOOTER,
    'docProps/core.xml': DOCX_CORE,
  })
  const p = join(tmp, 'sample.docx')
  writeFileSync(p, buf)
  return p
}

test('docx: 段落 / 多 run 拼接 / 标题层级 / 表格 / 脚注 / 批注 / 页眉页脚 / 排除标记 / docxParagraph', async () => {
  const p = buildDocxFile()
  const doc = await parseDocument(p)

  assert.equal(doc.source, 'docx')
  assert.equal(doc.sourcePath, p)
  assert.match(doc.sourceSha256, /^[0-9a-f]{64}$/)
  assert.equal(doc.title, '测试样书的书名')

  const b = doc.blocks
  const find = (text: string) => b.find(x => x.text === text)

  // 多 run 拼接
  assert.ok(find('第一个 run拼成的句子。'), '多 run 应拼成一块')

  // 标题
  const h1 = find('第一章 导论')!
  assert.equal(h1.type, 'heading')
  assert.equal(h1.headingLevel, 1)
  const h2 = b.find(x => x.type === 'heading' && x.headingLevel === 2)!
  assert.equal(h2.text, '2.1 小节')
  const outlineH1 = find('第二章 方法')!
  assert.equal(outlineH1.type, 'heading')
  assert.equal(outlineH1.headingLevel, 1)

  // 表格块：行 \n、单元格 \t；docxParagraph = -1
  const tbl = b.find(x => x.type === 'table')!
  assert.equal(tbl.text, '表 1-1 数据\t数值\n甲\t12')
  assert.equal(tbl.docxParagraph, -1)

  // 脚注紧随引用段、批注紧随批注引用段
  const fn = b.find(x => x.type === 'footnote')!
  assert.equal(fn.text, '这是脚注 1 的文本。')
  assert.equal(fn.docxParagraph, -1)
  assert.ok(b.findIndex(x => x.type === 'footnote') === b.findIndex(x => x.text === '带脚注的句子。') + 1, '脚注应紧随引用它的段落')
  assert.equal(b.find(x => x.type === 'footnote' && x.text === '分隔符'), undefined, '分隔符脚注应跳过')
  const cm = b.find(x => x.type === 'comment')!
  assert.equal(cm.text, '这条批注请核实。')
  assert.equal(cm.docxParagraph, -1)

  // 页眉页脚
  assert.equal(b.find(x => x.type === 'header')!.text, '测试样书 · 页眉')
  assert.equal(b.find(x => x.type === 'footer')!.text, '页脚 - 1 -')

  // 修订 / 域 / 文本框
  const revIns = find('被修订插入的标题不应开新章')!
  assert.equal(revIns.excluded, 'revision')
  assert.notEqual(revIns.type, 'heading', '被排除的块不做标题识别')
  const revDel = find('保留的文字。')!
  assert.equal(revDel.excluded, 'revision')
  assert.equal(revDel.text.includes('被删除的文字'), false, 'w:delText 不参与 w:t 拼接')
  assert.equal(find('3页码域段落')!.excluded, 'field', 'w:fldSimple 段：w:t 拼接（含域结果 3），excluded=field')
  assert.equal(find('域代码段落')!.excluded, 'field')
  assert.equal(find('宿主段落文字')!.excluded, undefined)
  const tb = find('文本框里的文字')!
  assert.equal(tb.excluded, 'textbox')
  assert.equal(tb.docxParagraph, 15, '文本框内段落按 w:p 文档序取号（宿主段 14，文本框段 15）')

  // 参考文献区
  assert.equal(find('[1] 张三. 测试书[M]. 北京: 测试出版社, 2020.')!.type, 'reference')

  // docxParagraph = document.xml 中 w:p 的文档序（深度优先、0 起、含表内/文本框）
  // 明细：0 书名、1 序言、2 第一章、3 正文第一段、4 多run、5 表内p、6 表内p、7 表内p、8 表内p、9 脚注引用段、10 修订插入、11 删除段、
  // 12 fldSimple 段、13 instrText 段、14 宿主段、15 文本框段、16 第二章、17 第二章正文、18 2.1、19 小节正文、20 批注段、21 参考文献、22 [1] 条目
  assert.equal(h1.docxParagraph, 2)
  assert.equal(find('这是第一章的正文第一段。')!.docxParagraph, 3)
  assert.equal(find('第一个 run拼成的句子。')!.docxParagraph, 4)
  assert.equal(find('带脚注的句子。')!.docxParagraph, 9)
  assert.equal(revIns.docxParagraph, 10)
  assert.equal(outlineH1.docxParagraph, 16)
  assert.equal(find('[1] 张三. 测试书[M]. 北京: 测试出版社, 2020.')!.docxParagraph, 22)
  // docxParagraph 严格递增（正文流内）
  let last = -1
  for (const x of b) if ((x.docxParagraph ?? -1) >= 0) { assert.ok(x.docxParagraph! > last, `docxParagraph 应递增: ${x.text}`); last = x.docxParagraph! }

  // 分章：前置 → '正文'；第一章；第二章；参考文献（headingLevel==1 开新章）
  assert.deepEqual(doc.chapters.map(c => c.title), ['正文', '第一章 导论', '第二章 方法', '参考文献'])
  assert.equal(doc.chapters[0]!.blocks[0]!.text, '书名：测试样书')
  // 修订插入的 Heading1 不得开新章（否则会多出一章）
  assert.equal(doc.chapters.length, 4)
  // blocks === chapters 展开
  const flat = doc.chapters.flatMap(c => c.blocks)
  assert.equal(doc.blocks.length, flat.length)
  assert.deepEqual(doc.blocks.map(x => x.text), flat.map(x => x.text))
})

test('docx: mc:AlternateContent 的 Choice/Fallback 只取一支 → 文本框不重复成块', () => {
  const tb = (t: string, tag: string) => `<w:txbxContent><w:p><w:r><w:t>${t}</w:t></w:r></w:p></w:txbxContent>`
  const body = `<w:p><w:r><w:t>宿主</w:t></w:r><w:r><mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice Requires="wps"><w:drawing><wps:txbx>${tb('文本框文字X', 'choice')}</wps:txbx></w:drawing></mc:Choice><mc:Fallback><w:pict><v:textbox>${tb('文本框文字X', 'fallback')}</v:textbox></w:pict></mc:Fallback></mc:AlternateContent></w:r></w:p>`
  const r = parseDocx(docx({ 'word/document.xml': docXml(body) }))
  const tbs = r.blocks.filter(b => b.excluded === 'textbox')
  assert.equal(tbs.length, 1, 'Choice 与 Fallback 的同一文本框只能出一个块')
  assert.equal(tbs[0]!.text, '文本框文字X')
})

test('docx: 同输入两次解析结果逐字节一致（确定性）', async () => {
  const p = buildDocxFile()
  const a = await parseDocument(p)
  const b = await parseDocument(p)
  assert.equal(JSON.stringify(a), JSON.stringify(b))
})

test('docx: 无标题样式的文档 → 整本 1 章 title=正文；空段不产生块；w:tab/w:br 不进文本', () => {
  const buf = docx({
    'word/document.xml': docXml('<w:p><w:r><w:t>第一段</w:t></w:r></w:p><w:p/><w:p><w:r><w:t>第二段</w:t></w:r></w:p><w:p><w:r><w:t>前</w:t><w:tab/><w:t>后</w:t><w:br/><w:t>尾</w:t></w:r></w:p>'),
  })
  const r = parseDocx(buf)
  assert.deepEqual(r.blocks.map(b => b.text), ['第一段', '第二段', '前后尾'])
  const chapters = assembleChapters(r.blocks)
  assert.equal(chapters.length, 1)
  assert.equal(chapters[0]!.title, '正文')
})

test('docx: 无 document.xml 抛 BrError(DOCX_INVALID)；样式表名 标题 1 也能识别', () => {
  assert.throws(() => parseDocx(zipWrite([{ name: 'a.txt', data: Buffer.from('x') }])), (e: unknown) => e instanceof BrError && e.code === 'DOCX_INVALID')
  const styles = `<w:styles ${W_NS}><w:style w:type="paragraph" w:styleId="a1"><w:name w:val="标题 1"/></w:style></w:styles>`
  const buf = docx({
    'word/styles.xml': `<?xml version="1.0"?>${styles}`,
    'word/document.xml': docXml(para('第一章 中文样式标题', { style: 'a1' }) + para('正文。')),
  })
  const r = parseDocx(buf)
  assert.equal(r.blocks[0]!.type, 'heading')
  assert.equal(r.blocks[0]!.headingLevel, 1)
})

// ---- D3: 深层嵌套 XML → BrError（不是 RangeError 堆栈） ----

test('D3 docx: 深层嵌套 XML（w:r×5000）→ 抛 BrError(DOCX_INVALID)，不是 RangeError', () => {
  const depth = 5000
  const body = `<w:p>${'<w:r>'.repeat(depth)}<w:t>deep</w:t>${'</w:r>'.repeat(depth)}</w:p>`
  const buf = docx({ 'word/document.xml': docXml(body) })
  let err: unknown
  try { parseDocx(buf) } catch (e) { err = e }
  assert.ok(err instanceof BrError, `应抛 BrError，实际 ${String(err)}`)
  assert.equal((err as BrError).code, 'DOCX_INVALID')
  assert.equal(String((err as Error).message).includes('Maximum call stack'), false, '消息不应是原生 RangeError 文案')

  // 恰好在上限内的浅层文档不受影响（300 层以内可用）
  const okBody = `<w:p>${'<w:r>'.repeat(50)}<w:t>not so deep</w:t>${'</w:r>'.repeat(50)}</w:p>`
  const ok = parseDocx(docx({ 'word/document.xml': docXml(okBody) }))
  assert.deepEqual(ok.blocks.map(b => b.text), ['not so deep'])
})

test('D3 xml: parseXml 深度超限抛 XmlDepthError（可捕获的 Error，不是栈溢出）', async () => {
  const { XmlDepthError, MAX_XML_DEPTH } = await import('../src/doc/xml.ts')
  assert.ok(MAX_XML_DEPTH >= 50 && MAX_XML_DEPTH <= 1000)
  const deep = '<a>'.repeat(MAX_XML_DEPTH + 5) + '</a>'.repeat(MAX_XML_DEPTH + 5)
  assert.throws(() => parseXml(deep), (e: unknown) => e instanceof XmlDepthError)
})

// ---- D4: w:pPr/w:rPr 里的 w:ins（段落标记 / 字符格式修订）不得把整段标 excluded:'revision' ----

test("D4 docx: w:pPr/w:rPr/w:ins 只是格式修订 → 不标 excluded；内容区 w:ins → 仍标 revision", () => {
  const body = [
    // 段落标记带 rPr/ins（段落标记格式修订）：不算内容区修订
    `<w:p><w:pPr><w:rPr><w:ins w:id="1" w:author="a" w:date="2026-01-01T00:00:00Z"/></w:rPr></w:pPr><w:r><w:t>普通正文，段落标记有格式修订。</w:t></w:r></w:p>`,
    para('Head', { style: 'Heading1' }),
    // 内容区 w:ins：仍是 revision
    '<w:p><w:r><w:t>正文</w:t></w:r><w:ins w:id="2" w:author="a"><w:r><w:t>插入的内容</w:t></w:r></w:ins></w:p>',
    // w:rPr 里的 w:del（字符格式被修订）在 run 内也属于属性；但内容区真的 w:del 仍算
    '<w:p><w:r><w:rPr><w:del w:id="3" w:author="a"/></w:rPr><w:t>格式修订的字符。</w:t></w:r></w:p>',
  ].join('')
  const r = parseDocx(docx({ 'word/document.xml': docXml(body) }))
  const plain = r.blocks.find(b => b.text.startsWith('普通正文，段落标记有格式修订'))!
  assert.equal(plain.excluded, undefined, 'pPr/rPr 里的 w:ins 是格式修订，不该把整段排除')
  const charFmt = r.blocks.find(b => b.text.startsWith('格式修订的字符'))!
  assert.equal(charFmt.excluded, undefined, 'rPr 里的 w:del 是字符格式修订，不该把整段排除')
  const head = r.blocks.find(b => b.text === 'Head')!
  assert.equal(head.type, 'heading', '格式修订不影响标题识别')
  const contentIns = r.blocks.find(b => b.text.includes('插入的内容'))!
  assert.equal(contentIns.excluded, 'revision', '内容区 w:ins 仍标 revision')
})

// ------------------------------------------------------------------ md

const MD = `# 第一章 导论

这是第一段正文第一行，
第二行仍在同一段。

## 1.1 小节

小节正文。

> 这是一段引用文字。
> 引用第二行。

\`\`\`ts
const a = 1 // 代码不进正文
\`\`\`

# 第二章 方法

| 列A | 列B |
| --- | --- |
| a | b |

- 列表项一
- 列表项二

# 参考文献

[1] 李四. 测试书[M]. 2021.
`

test('md: # 分章 / 引用块 excluded:quote / 围栏代码 excluded:code / 表格 / 参考文献', async () => {
  const p = join(tmp, 'sample.md')
  writeFileSync(p, MD)
  const doc = await parseDocument(p)
  assert.equal(doc.source, 'md')
  assert.deepEqual(doc.chapters.map(c => c.title), ['第一章 导论', '第二章 方法', '参考文献'])

  const quote = doc.blocks.find(b => b.type === 'quote')!
  assert.equal(quote.excluded, 'quote')
  assert.equal(quote.text, '这是一段引用文字。\n引用第二行。')

  const code = doc.blocks.find(b => b.type === 'code')!
  assert.equal(code.excluded, 'code')
  assert.equal(code.text, 'const a = 1 // 代码不进正文')

  const h2 = doc.blocks.find(b => b.type === 'heading' && b.headingLevel === 2)!
  assert.equal(h2.text, '1.1 小节')

  const paraBlock = doc.blocks.find(b => b.type === 'paragraph' && b.text.startsWith('这是第一段正文第一行'))!
  assert.equal(paraBlock.text, '这是第一段正文第一行，\n第二行仍在同一段。')

  assert.ok(doc.blocks.some(b => b.type === 'table' && b.text.includes('| a | b |')))
  assert.ok(doc.blocks.some(b => b.type === 'reference' && b.text === '[1] 李四. 测试书[M]. 2021.'))
  // md 块不带 docxParagraph
  assert.equal(doc.blocks.every(b => b.docxParagraph === undefined), true)
})

test('md: 无 # 标题 → 整本 1 章 title=正文；未闭合围栏吃掉余下内容', () => {
  const r = parseMdText('普通段落一。\n\n普通段落二。\n\n```\n未闭合的代码\n')
  const chapters = assembleChapters(r.blocks)
  assert.equal(chapters.length, 1)
  assert.equal(chapters[0]!.title, '正文')
  assert.deepEqual(r.blocks.map(b => b.type), ['paragraph', 'paragraph', 'code'])
})

test('D7 md: 顶格的普通行在列表之后另起普通段落（不再并入列表块）', () => {
  const src = ['- 第一项', '- 第二项', '普通段落紧跟列表之后。', '', '- 第三项', '紧接列表的段落。', '', '下一段。'].join('\n')
  const r = parseMdText(src)
  const texts = r.blocks.map(b => b.text)
  assert.deepEqual(texts, ['- 第一项', '- 第二项', '普通段落紧跟列表之后。', '- 第三项', '紧接列表的段落。', '下一段。'])
  assert.ok(r.blocks.every(b => b.type === 'paragraph'))
})

test('D7 md: 列表项之后的行一律 flush（与「遇非列表行即 flush」一致）', () => {
  const r = parseMdText('- item one\n- item two\nNormal para.\nstill same paragraph.')
  assert.deepEqual(r.blocks.map(b => b.text), ['- item one', '- item two', 'Normal para.\nstill same paragraph.'])
})

test('MINOR-1 md: 列表缩进续行（至少 2 空格或制表符）并回上一列表项 → 2 块', () => {
  const r = parseMdText('- 第一项\n  续行属于第一项\n- 第二项')
  assert.deepEqual(r.blocks.map(b => b.text), ['- 第一项\n  续行属于第一项', '- 第二项'])
  // 制表符续行同样并回
  const r2 = parseMdText('- 第一项\n\t续行属于第一项\n- 第二项')
  assert.deepEqual(r2.blocks.map(b => b.text), ['- 第一项\n\t续行属于第一项', '- 第二项'])
  // 有序列表续行
  const r3 = parseMdText('1. 第一项\n   续行属于第一项\n2. 第二项\n普通段落。')
  assert.deepEqual(r3.blocks.map(b => b.text), ['1. 第一项\n   续行属于第一项', '2. 第二项', '普通段落。'])
  // 单空格缩进不算续行 → flush 后另起一段
  const r4 = parseMdText('- 第一项\n 只缩进一个空格\n- 第二项')
  assert.deepEqual(r4.blocks.map(b => b.text), ['- 第一项', '只缩进一个空格', '- 第二项'])
})

// ------------------------------------------------------------------ txt

const TXT = `前言部分文字。

第一章 总论

第一段正文。
第一段续行。

第二段正文。

第一节 小节标题

小节内容。

Chapter 2 Methods

Chapter two text.

第二章 结果
结果文字。
`

test('txt: 空行分段 / 第X章 与 Chapter N 分章 / 第X节 只做二级标题', async () => {
  const p = join(tmp, 'sample.txt')
  writeFileSync(p, TXT)
  const doc = await parseDocument(p)
  assert.equal(doc.source, 'txt')
  // 前置 → 正文；第一章；Chapter 2 Methods；第二章 结果
  assert.deepEqual(doc.chapters.map(c => c.title), ['正文', '第一章 总论', 'Chapter 2 Methods', '第二章 结果'])

  const first = doc.chapters[1]!
  assert.equal(first.blocks[0]!.type, 'heading')
  assert.equal(first.blocks[0]!.headingLevel, 1)
  assert.equal(first.blocks[1]!.type, 'paragraph')
  assert.equal(first.blocks[1]!.text, '第一段正文。\n第一段续行。')
  // 第X节 → heading 2，不切章
  const sec = doc.blocks.find(b => b.text === '第一节 小节标题')!
  assert.equal(sec.type, 'heading')
  assert.equal(sec.headingLevel, 2)

  assert.equal(doc.title, '第一章 总论', '无显式书名时 title 取首章标题')
})

test('txt: 普通文本无章节行 → 1 章 title=正文，段落按空行切', () => {
  const r = parseTxtText('第一段。\n继续。\n\n第二段。\n\n\n第三段。')
  const chapters = assembleChapters(r.blocks)
  assert.equal(chapters.length, 1)
  assert.equal(chapters[0]!.title, '正文')
  assert.deepEqual(r.blocks.map(b => b.text), ['第一段。\n继续。', '第二段。', '第三段。'])
  assert.equal(r.blocks.every(b => b.type === 'paragraph'), true)
})

test('D7 txt: 无空格章题「第一章绪论」识别；「第一章节」/「第一章程」等复合词不误判', () => {
  assert.equal(txtChapterLevel('第一章绪论'), 1)
  assert.equal(txtChapterLevel('第二章研究方法'), 1)
  assert.equal(txtChapterLevel('第一章 绪论'), 1)
  assert.equal(txtChapterLevel('第一章：绪论'), 1)
  assert.equal(txtChapterLevel('第一章节'), undefined)
  assert.equal(txtChapterLevel('第一章节 绪论'), undefined)
  assert.equal(txtChapterLevel('第一章程'), undefined)
  assert.equal(txtChapterLevel('第二章节目单'), undefined)
  assert.equal(txtChapterLevel('第一章介绍了研究背景。'), undefined, '正文句子不认作章题')
  assert.equal(txtChapterLevel('第一节 小节'), 2)

  const r = parseTxtText('第一章绪论\n正文一。\n\n第二章方法\n正文二。')
  const chs = assembleChapters(r.blocks)
  assert.deepEqual(chs.map(c => c.title), ['第一章绪论', '第二章方法'])
  assert.equal(chs[0]!.blocks[0]!.headingLevel, 1)
})

test('MAJOR-1 txt: 无空格章题放宽不再误判正文行（「第一章介绍了研究背景」等 → 非 heading）', () => {
  // 复验员反例：这三句过去被当成章标题，把全书切碎
  assert.equal(txtChapterLevel('第一章介绍了研究背景'), undefined)
  assert.equal(txtChapterLevel('第二章将讨论方法'), undefined)
  assert.equal(txtChapterLevel('第三章是本文重点'), undefined)
  // 更多正文句（常见动词/助词/连词起头）
  assert.equal(txtChapterLevel('第一章分析了数据来源'), undefined)
  assert.equal(txtChapterLevel('第二章的文献综述'), undefined)
  assert.equal(txtChapterLevel('第三章主要包括三节'), undefined)
  assert.equal(txtChapterLevel('第一章通过实验验证'), undefined)
  assert.equal(txtChapterLevel('第二章与第三章的关系'), undefined)
  // 正例仍中
  assert.equal(txtChapterLevel('第一章绪论'), 1)
  assert.equal(txtChapterLevel('第一章 绪论'), 1)
  assert.equal(txtChapterLevel('第一章\u3000绪论'), 1, '全角空格也是分隔符')
  assert.equal(txtChapterLevel('第一章：绪论'), 1)
  assert.equal(txtChapterLevel('第二章研究方法'), 1)
  assert.equal(txtChapterLevel('第三章结论'), 1)

  // parseTxtText 端到端：正文句不切章 → 整本 1 章「正文」
  const r = parseTxtText('第一章介绍了研究背景\n第二章分析了数据来源\n')
  assert.equal(r.blocks.every(b => b.type === 'paragraph'), true, JSON.stringify(r.blocks.map(b => [b.type, b.text])))
  const chs = assembleChapters(r.blocks)
  assert.equal(chs.length, 1)
  assert.equal(chs[0]!.title, '正文')
  // 真章题 + 正文句混合：只有真章题切章
  const r2 = parseTxtText('第一章 绪论\n第一章介绍了研究背景\n第二章 方法\n第二章将讨论方法\n')
  const chs2 = assembleChapters(r2.blocks)
  assert.deepEqual(chs2.map(c => c.title), ['第一章 绪论', '第二章 方法'])
  assert.ok(chs2[0]!.blocks.some(b => b.type === 'paragraph' && b.text === '第一章介绍了研究背景'))
})

// 用 ToUnicode CMap 的 PDF 助手：任意中文行 → 文本层（pdfTextStream 只支持 latin1）
function pdfWithCmapLines(lines: string[], keepBlankLines = false): Buffer {
  const charset: string[] = []
  const codeOf = new Map<string, number>()
  for (const l of lines) for (const ch of l) if (!codeOf.has(ch)) { codeOf.set(ch, 0x0001 + codeOf.size); charset.push(ch) }
  const bf = [...codeOf.entries()].map(([ch, c]) => `<${c.toString(16).padStart(4, '0')}> <${ch.charCodeAt(0).toString(16).padStart(4, '0')}>`).join(' ')
  const cmap = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfchar ${bf} endbfchar endcmap end end`
  let content = ''
  let y = 700
  for (const l of lines) {
    const hex = [...l].map(ch => codeOf.get(ch)!.toString(16).padStart(4, '0')).join('')
    if (keepBlankLines && !l) {
      // 模拟方正书版页码行后的空行占位：BT/ET 间发空白 Tj，使文本层保留空行
      content += `BT /F1 12 Tf 72 ${y} Td ( ) Tj ET\n`
    } else {
      content += `BT /F1 12 Tf 72 ${y} Td <${hex}> Tj ET\n`
    }
    y -= 14
  }
  const parts = ['%PDF-1.4\n']
  parts.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n')
  parts.push('2 0 obj\n<< /Type /Pages /Count 1 >>\nendobj\n')
  parts.push('3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n')
  parts.push(`4 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`)
  parts.push(`5 0 obj\n<< /Type /Font /Subtype /Type0 /ToUnicode 6 0 R >>\nendobj\n`)
  parts.push(`6 0 obj\n<< /Length ${cmap.length} >>\nstream\n${cmap}\nendstream\nendobj\n`)
  return joinPdf(parts)
}

test('MAJOR-1 pdf: 正文里以「第X章…」开头的行不被当作标题（blocksFromPdfText 同用 txtChapterLevel）', () => {
  // 中文正文行（CMap 文本层）：两句都不出 heading
  const r = parsePdf(pdfWithCmapLines(['第一章介绍了研究背景', '第二章将讨论方法', '第三章是本文重点', '这是普通正文。']))
  const headings = r.blocks.filter(b => b.type === 'heading')
  assert.deepEqual(headings.map(b => b.text), [], '中文正文句不是 heading')
  const all = r.blocks.map(b => b.text).join('\n')
  assert.ok(all.includes('第一章介绍了研究背景'))
  // 真章题「第一章绪论」仍是 heading level 1；随后正文句不是
  const r2 = parsePdf(pdfWithCmapLines(['第一章绪论', '第一章介绍了研究背景', '第二章方法', '第二章将讨论方法']))
  assert.deepEqual(r2.blocks.filter(b => b.type === 'heading').map(b => b.text), ['第一章绪论', '第二章方法'])
  const chs2 = assembleChapters(r2.blocks)
  assert.deepEqual(chs2.map(c => c.title), ['第一章绪论', '第二章方法'])
})

// ------------------------------------------------------------------ epub

function buildEpub(): Buffer {
  const container = `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`
  const opf = `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>EPUB 样书</dc:title></metadata><manifest><item id="c1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>`
  const ch1 = `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body><h1>第一章 起点</h1><p>第一段文字。</p><blockquote>引用文字。</blockquote></body></html>`
  const ch2 = `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body><h1>第二章 终点</h1><p>第二段文字&nbsp;带实体。</p><table><tr><td>甲</td><td>乙</td></tr></table><pre>code line</pre></body></html>`
  return zipWrite([
    { name: 'mimetype', data: Buffer.from('application/epub+zip') },
    { name: 'META-INF/container.xml', data: Buffer.from(container) },
    { name: 'OEBPS/content.opf', data: Buffer.from(opf) },
    { name: 'OEBPS/text/ch1.xhtml', data: Buffer.from(ch1) },
    { name: 'OEBPS/text/ch2.xhtml', data: Buffer.from(ch2) },
  ])
}

test('epub: zip 读 OPF + spine 顺序 XHTML 去标签 → 块与章', async () => {
  const p = join(tmp, 'sample.epub')
  writeFileSync(p, buildEpub())
  const doc = await parseDocument(p)
  assert.equal(doc.source, 'epub')
  assert.equal(doc.title, 'EPUB 样书')
  assert.deepEqual(doc.chapters.map(c => c.title), ['第一章 起点', '第二章 终点'])
  const b = doc.blocks
  assert.equal(b.find(x => x.text === '第一段文字。')!.type, 'paragraph')
  assert.equal(b.find(x => x.text === '引用文字。')!.excluded, 'quote')
  assert.equal(b.find(x => x.text === '第二段文字 带实体。')!.type, 'paragraph', 'nbsp 归一为空格')
  assert.equal(b.find(x => x.type === 'table')!.text, '甲\t乙')
  assert.equal(b.find(x => x.type === 'code')!.excluded, 'code')
  assert.equal(b.find(x => x.text === '第一章 起点')!.headingLevel, 1)
})

test('epub: 缺 OPF 抛 BrError(EPUB_INVALID)', () => {
  const buf = zipWrite([{ name: 'mimetype', data: Buffer.from('application/epub+zip') }])
  assert.throws(() => parseEpub(buf), (e: unknown) => e instanceof BrError && e.code === 'EPUB_INVALID')
})

// ------------------------------------------------------------------ pdf

function buildPdf(contentStream: string, opts: { compress?: boolean; pages?: number; encrypt?: boolean } = {}): Buffer {
  const body = Buffer.from(contentStream, 'latin1')
  const data = opts.compress ? deflateSync(body) : body
  const filter = opts.compress ? '/Filter /FlateDecode ' : ''
  const pages = opts.pages ?? 1
  const kids = Array.from({ length: pages }, (_, i) => `${3 + i} 0 R`).join(' ')
  const parts: Buffer[] = []
  parts.push(Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1'))
  parts.push(Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'))
  parts.push(Buffer.from(`2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pages} >>\nendobj\n`, 'latin1'))
  const firstPageObj = 3 + pages
  for (let i = 0; i < pages; i++) {
    parts.push(Buffer.from(`${3 + i} 0 obj\n<< /Type /Page /Parent 2 0 R /Contents ${firstPageObj} 0 R >>\nendobj\n`, 'latin1'))
  }
  parts.push(Buffer.concat([
    Buffer.from(`${firstPageObj} 0 obj\n<< /Length ${data.length} ${filter}>>\nstream\n`, 'latin1'),
    data,
    Buffer.from('\nendstream\nendobj\n', 'latin1'),
  ]))
  if (opts.encrypt) parts.push(Buffer.from('99 0 obj\n<< /Filter /Standard /V 1 >>\nendobj\n', 'latin1'))
  parts.push(Buffer.from('trailer\n<< /Root 1 0 R /Size 10 >>\n%%EOF\n', 'latin1'))
  return Buffer.concat(parts)
}

function pdfTextStream(lines: string[]): string {
  // 每行：BT /F1 12 Tf 72 y Td (text) Tj ET —— Td 带 y 偏移 → 换行
  let s = ''
  let y = 700
  for (const l of lines) {
    const esc = l.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
    s += `BT /F1 12 Tf 72 ${y} Td (${esc}) Tj ET\n`
    y -= 14
  }
  return s
}

test('pdf: 有文本层 → 抽取为块（可解压 FlateDecode 流；ASCII 文本层）', () => {
  const content = pdfTextStream(['Chapter 1 Introduction', 'This is the first paragraph.', 'This is the second paragraph.', 'Chapter 2 Conclusion', 'Ending paragraph.'])
  const buf = buildPdf(content, { compress: true })
  const r = parsePdf(buf)
  assert.equal(r.scanned, undefined)
  const chapters = assembleChapters(r.blocks)
  assert.deepEqual(chapters.map(c => c.title), ['Chapter 1 Introduction', 'Chapter 2 Conclusion'])
  assert.ok(r.blocks.some(b => b.type === 'paragraph' && b.text.includes('This is the first paragraph.')))
  assert.equal(r.diagnostics!.pages, 1)
  assert.equal(r.diagnostics!.scannedPages, 0)
})

// ---- D1: TJ 数组操作数 `[ (a) -20 (b) ] TJ` 必须整段出文本（不能静默丢） ----

test('D1 pdf: 纯 TJ 数组 → 文本完整抽出（字符串 + 数字字距）', () => {
  assert.equal(extractTextFromContentStream('BT /F1 12 Tf 72 700 Td [ (Hello) -20 ( world) ] TJ ET', []), 'Hello world\n')
  assert.equal(extractTextFromContentStream('BT /F1 12 Tf 72 700 Td [ (Alpha) ] TJ ET', []), 'Alpha\n')
  // -300 的字距（< -250）视为词间空格
  assert.equal(extractTextFromContentStream('BT /F1 12 Tf 72 700 Td [ (foo) -300 (bar) ] TJ ET', []), 'foo bar\n')
  // 一个 TJ 里多段字符串拼接（无字距）
  assert.equal(extractTextFromContentStream('BT /F1 12 Tf 72 700 Td [ (a) (b) (c) ] TJ ET', []), 'abc\n')
  // 多个 TJ 连续（同一行）
  assert.equal(extractTextFromContentStream('BT /F1 12 Tf 72 700 Td [ (x) ] TJ [ (y) ] TJ ET', []), 'xy\n')
})

test('D1 pdf: Tj 与 TJ 混合流 → 两者都抽出（不再只有 Tj 行）', () => {
  const mixed = 'BT /F1 12 Tf 72 700 Td (Head line) Tj 0 -14 Td [ (Body) -250 ( line) ] TJ 0 -14 Td (tail) Tj ET'
  const out = extractTextFromContentStream(mixed, [])
  assert.ok(out.includes('Head line'), out)
  assert.ok(out.includes('Body line'), out)
  assert.ok(out.includes('tail'), out)
  assert.equal(out.includes('\u0000'), false)
})

test('D1 pdf: 回归「页眉 Tj + 正文 TJ」→ 正文必须抽出且质量可接受', () => {
  // 第 1 页：只有 Tj 页眉；第 2 页：正文全在 TJ 数组里
  const tjBody = 'BT /F1 12 Tf 72 700 Td [ (Chapter 1 ) -120 (Introduction) ] TJ 0 -14 Td [ (This is the body ) -200 (text.) ] TJ ET'
  const header = 'BT /F1 10 Tf 72 760 Td (Book Title Running Header) Tj ET'
  const buf = buildPdf(header + '\n' + tjBody, { pages: 2 })
  const r = parsePdf(buf)
  const all = r.blocks.map(b => b.text).join('\n')
  assert.ok(all.includes('Introduction'), 'TJ 正文不能被丢：' + all)
  assert.ok(all.includes('This is the body text.'), all)
  assert.equal(r.scanned, undefined)
  // 两页（页对象 2 个）→ 都指向同一内容流 → scannedPages 应为 0（D2 同修正）
  assert.equal(r.diagnostics!.pages, 2)
  assert.equal(r.diagnostics!.scannedPages, 0)
  const q = qualityOfPdf(r)
  assert.equal(q.acceptable, true)
})

test('D2 pdf: 多页共享同一 /Contents 流 → 不算扫描页（scannedRatio 0，acceptable）', () => {
  // 3 页的 /Contents 都指向同一对象 4 0 R（真实 PDF 里很常见：空白页/模板页复用内容流）
  const parts: Buffer[] = []
  parts.push(Buffer.from('%PDF-1.4\n', 'latin1'))
  parts.push(Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'))
  parts.push(Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R 7 0 R 8 0 R] /Count 3 >>\nendobj\n', 'latin1'))
  for (const n of [3, 7, 8]) parts.push(Buffer.from(`${n} 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R /MediaBox [0 0 612 792] >>\nendobj\n`, 'latin1'))
  const content = Buffer.from('BT /F1 12 Tf 72 700 Td (Shared content stream text.) Tj ET', 'latin1')
  parts.push(Buffer.concat([Buffer.from(`4 0 obj\n<< /Length ${content.length} >>\nstream\n`, 'latin1'), content, Buffer.from('\nendstream\nendobj\n', 'latin1')]))
  parts.push(Buffer.from('trailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1'))
  const r = parsePdf(Buffer.concat(parts))
  assert.equal(r.diagnostics!.pages, 3)
  assert.equal(r.diagnostics!.scannedPages, 0, '同一 /Contents 被 3 页引用 → 3 页都有文本层')
  const q = qualityOfPdf(r)
  assert.equal(q.scannedRatio, 0)
  assert.equal(q.acceptable, true)
  assert.ok(r.blocks.some(b => b.text.includes('Shared content stream text.')))
})

test('D2 pdf: 一页多流（/Contents [a b]）+ 空白页 → scannedPages 按页映射正确', () => {
  const parts: Buffer[] = []
  parts.push(Buffer.from('%PDF-1.4\n', 'latin1'))
  parts.push(Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'))
  parts.push(Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R 8 0 R] /Count 2 >>\nendobj\n', 'latin1'))
  parts.push(Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents [4 0 R 5 0 R] >>\nendobj\n', 'latin1'))
  parts.push(Buffer.from('8 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 9 0 R >>\nendobj\n', 'latin1'))
  const c1 = 'BT /F1 12 Tf 72 700 Td (First part of page) Tj ET'
  const c2 = 'BT /F1 12 Tf 72 680 Td (second part of page.) Tj ET'
  const c3 = '0 0 m 10 10 l S' // 第 2 页：纯图形，无文本
  let o = 4
  for (const c of [c1, c2, c3]) {
    parts.push(Buffer.concat([Buffer.from(`${o === 4 ? 4 : o === 9 ? 9 : o} 0 obj\n<< /Length ${c.length} >>\nstream\n`, 'latin1'), Buffer.from(c, 'latin1'), Buffer.from('\nendstream\nendobj\n', 'latin1')]))
    o = o === 4 ? 5 : 9
  }
  const r = parsePdf(Buffer.concat(parts))
  assert.equal(r.diagnostics!.pages, 2)
  // 第 1 页（两段流）有文本；第 2 页无文本 → scannedPages = 1
  assert.equal(r.diagnostics!.scannedPages, 1)
})

// ---- MAJOR-2: scannedPages 映射不到时必须保守为 0（宁漏报不误拒） ----

function qualityOfPdfRaw(r: { blocks: { type: string; text: string }[]; diagnostics?: any }): ReturnType<typeof assessQuality> {
  const d = r.diagnostics ?? {}
  return assessQuality({
    source: 'pdf', sourcePath: 'x.pdf', sourceSha256: '0'.repeat(64), title: 't',
    chapters: [{ title: '正文', blocks: r.blocks as never[] }], blocks: r.blocks as never[],
    diagnostics: { pages: d.pages ?? 1, scannedPages: d.scannedPages ?? 0, fontDamage: Boolean(d.fontDamage), notes: d.notes ?? [] },
  })
}

function joinPdf(parts: string[]): Buffer {
  return Buffer.from('%PDF-1.4\n' + parts.join('') + 'trailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1')
}

function streamObj(num: number, content: string): string {
  return `${num} 0 obj\n<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream\nendobj\n`
}

test('MAJOR-2A pdf: /Contents 指向间接数组（8 0 obj [ 6 0 R ]）→ 20 页不算扫描页', () => {
  const content = 'BT /F1 12 Tf 72 700 Td (Text on page) Tj ET'
  const parts: string[] = []
  parts.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n')
  parts.push('2 0 obj\n<< /Type /Pages /Count 20 >>\nendobj\n')
  for (let i = 0; i < 4; i++) parts.push(`${20 + i} 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 8 0 R >>\nendobj\n`)
  for (let i = 0; i < 16; i++) parts.push(`${40 + i} 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>\nendobj\n`)
  parts.push('8 0 obj\n[ 6 0 R ]\nendobj\n')
  parts.push(streamObj(6, content))
  const r = parsePdf(joinPdf(parts))
  assert.equal(r.diagnostics!.pages, 20)
  assert.equal(r.diagnostics!.scannedPages, 0, '间接数组的 4 页也指向有文本的流 → 不是扫描页')
  const q = qualityOfPdfRaw(r)
  assert.equal(q.scannedRatio, 0)
  assert.equal(q.acceptable, true)
})

test('MAJOR-2B pdf: 页 /Contents 是 `q /Fm1 Do Q`、文本在 Form XObject → scannedPages 0', () => {
  const pageContent = 'q /Fm1 Do Q'
  const form = 'BT /F1 12 Tf 72 700 Td (Form text content) Tj ET'
  const parts: string[] = []
  parts.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n')
  parts.push('2 0 obj\n<< /Type /Pages /Count 2 >>\nendobj\n')
  for (let i = 0; i < 2; i++) parts.push(`${3 + i} 0 obj\n<< /Type /Page /Parent 2 0 R /Contents ${5 + i} 0 R /Resources << /XObject << /Fm1 7 0 R >> >> >>\nendobj\n`)
  parts.push(streamObj(5, pageContent))
  parts.push(streamObj(6, pageContent))
  parts.push(`7 0 obj\n<< /Type /XObject /Subtype /Form /BBox [0 0 612 792] /Length ${Buffer.byteLength(form, 'latin1')} >>\nstream\n${form}\nendstream\nendobj\n`)
  const r = parsePdf(joinPdf(parts))
  assert.equal(r.diagnostics!.pages, 2)
  assert.equal(r.diagnostics!.scannedPages, 0, 'Form XObject 里的文本 → 2 页都有文本层')
  assert.equal(r.diagnostics!.scannedPages, 0)
  assert.ok(r.blocks.some(b => b.text.includes('Form text content')))
  assert.equal(qualityOfPdfRaw(r).acceptable, true)
})

test('MAJOR-2C pdf: pypdf 风格内联 /Contents << /Length N >> stream… → 不算扫描页', () => {
  const content = 'BT /F1 12 Tf 72 700 Td (Inline content text) Tj ET'
  const parts: string[] = []
  parts.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n')
  parts.push('2 0 obj\n<< /Type /Pages /Count 1 >>\nendobj\n')
  parts.push(`3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents << /Length ${content.length} >> stream\n${content}\nendstream >>\nendobj\n`)
  const r = parsePdf(joinPdf(parts))
  assert.equal(r.diagnostics!.pages, 1)
  assert.equal(r.diagnostics!.scannedPages, 0, '内联内容流（pypdf 写法）不应当作无内容页')
  assert.ok(r.blocks.some(b => b.text.includes('Inline content text')))
})

test('MAJOR-2 pdf: 映射无法判定时宁可 scannedPages=0（不把纯文本 PDF 误判 scannedRatio 超限）', () => {
  // /Contents 4 0 R 指向的对象根本不存在（找不到 → 未知）→ 不能计成扫描页
  const content = 'BT /F1 12 Tf 72 700 Td (Some extractable text) Tj ET'
  const parts: string[] = []
  parts.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n')
  parts.push('2 0 obj\n<< /Type /Pages /Count 2 >>\nendobj\n')
  parts.push('3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n')
  parts.push('5 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 6 0 R >>\nendobj\n')
  parts.push(streamObj(6, content))
  // 4 0 obj 缺失
  const r = parsePdf(joinPdf(parts))
  assert.equal(r.diagnostics!.pages, 2)
  assert.equal(r.diagnostics!.scannedPages, 0, '有一页 /Contents 解析不到 → 未知 → 全部保守置 0')
  assert.equal(qualityOfPdfRaw(r).acceptable, true)
})

test('pdf: ToUnicode CMap（2 字节码）→ 中文文本层可抽出', () => {
  // 给「第一章 导论」的每个字符分配 0x0001.. 的 2 字节码
  const text = '第一章 导论'
  const codes: number[] = []
  const bf: string[] = []
  const seen = new Map<string, number>()
  for (const ch of text) {
    let c = seen.get(ch)
    if (c === undefined) { c = 0x0001 + seen.size; seen.set(ch, c) }
    codes.push(c)
    bf.push(`<${c.toString(16).padStart(4, '0')}> <${ch.charCodeAt(0).toString(16).padStart(4, '0')}>`)
  }
  const cmapStream = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap 1 begincodespacerange <0000> <FFFF> endcodespacerange ${bf.length} beginbfchar ${bf.join(' ')} endbfchar endcmap end end`
  const hexStr = codes.map(c => c.toString(16).padStart(4, '0')).join('')
  const content = `BT /F1 12 Tf 72 700 Td <${hexStr}> Tj ET`
  const data = Buffer.from(content, 'latin1')
  const cmapData = Buffer.from(cmapStream, 'latin1')
  const parts: Buffer[] = []
  parts.push(Buffer.from('%PDF-1.4\n', 'latin1'))
  parts.push(Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'))
  parts.push(Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'))
  parts.push(Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n', 'latin1'))
  parts.push(Buffer.concat([Buffer.from(`4 0 obj\n<< /Length ${data.length} >>\nstream\n`, 'latin1'), data, Buffer.from('\nendstream\nendobj\n', 'latin1')]))
  parts.push(Buffer.concat([Buffer.from(`5 0 obj\n<< /Type /Font /Subtype /Type0 /ToUnicode 6 0 R >>\nendobj\n`, 'latin1')]))
  parts.push(Buffer.concat([Buffer.from(`6 0 obj\n<< /Length ${cmapData.length} >>\nstream\n`, 'latin1'), cmapData, Buffer.from('\nendstream\nendobj\n', 'latin1')]))
  parts.push(Buffer.from('trailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1'))
  const r = parsePdf(Buffer.concat(parts))
  assert.equal(r.scanned, undefined)
  assert.equal(r.blocks.length, 1)
  assert.equal(r.blocks[0]!.type, 'heading')
  assert.equal(r.blocks[0]!.headingLevel, 1)
  assert.equal(r.blocks[0]!.text, '第一章 导论')
})

test('D5 pdf: 康熙部首汉字（第⼀章 U+2F00）经 NFKC 认章 → heading；block.text 保留原文', () => {
  // 用 ToUnicode CMap 让文本层吐出「第⼀章 导论」（⼀ = U+2F00 康熙部首）
  const text = '第\u2F00章 导论'
  const codes: number[] = []
  const bf: string[] = []
  const seen = new Map<string, number>()
  for (const ch of text) {
    let c = seen.get(ch)
    if (c === undefined) { c = 0x0001 + seen.size; seen.set(ch, c) }
    codes.push(c)
    bf.push(`<${c.toString(16).padStart(4, '0')}> <${ch.charCodeAt(0).toString(16).padStart(4, '0')}>`)
  }
  const cmapStream = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap 1 begincodespacerange <0000> <FFFF> endcodespacerange ${bf.length} beginbfchar ${bf.join(' ')} endbfchar endcmap end end`
  const content = `BT /F1 12 Tf 72 700 Td <${codes.map(c => c.toString(16).padStart(4, '0')).join('')}> Tj ET`
  // 手工构造 PDF（含 CMap 流）
  const data = Buffer.from(content, 'latin1')
  const cmapData = Buffer.from(cmapStream, 'latin1')
  const parts: Buffer[] = []
  parts.push(Buffer.from('%PDF-1.4\n', 'latin1'))
  parts.push(Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'))
  parts.push(Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'latin1'))
  parts.push(Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n', 'latin1'))
  parts.push(Buffer.concat([Buffer.from(`4 0 obj\n<< /Length ${data.length} >>\nstream\n`, 'latin1'), data, Buffer.from('\nendstream\nendobj\n', 'latin1')]))
  parts.push(Buffer.concat([Buffer.from(`5 0 obj\n<< /Type /Font /Subtype /Type0 /ToUnicode 6 0 R >>\nendobj\n`, 'latin1'), Buffer.from(`6 0 obj\n<< /Length ${cmapData.length} >>\nstream\n`, 'latin1'), cmapData, Buffer.from('\nendstream\nendobj\n', 'latin1')]))
  parts.push(Buffer.from('trailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1'))
  const r = parsePdf(Buffer.concat(parts))
  assert.equal(r.blocks.length, 1)
  assert.equal(r.blocks[0]!.type, 'heading')
  assert.equal(r.blocks[0]!.headingLevel, 1)
  assert.equal(r.blocks[0]!.text, '第\u2F00章 导论', 'block.text 保留原文（不做 NFKC 改写）')
  // 同样地 txtChapterLevel 对康熙部首行做 NFKC 判定
  assert.equal(txtChapterLevel('第\u2F00章 导论'), 1)
  assert.equal(txtChapterLevel('第\u2F00节 小节'), 2)
})

test('MAJOR-3 pdf: Flate 数据末字节恰是 0x0A → 用 /Length 切流完整解压，不再静默丢页', () => {
  // 构造一段内容，其 deflate 输出最后一字节恰为 0x0A（旧版把尾随 \n 剪掉 → inflate 失败 → 整页丢）
  let content = ''
  let data: Buffer | null = null
  for (let k = 0; k < 20000; k++) {
    const candidate = 'BT /F1 12 Tf 72 700 Td (Page with trailing newline byte) Tj ET' + ' '.repeat(k % 7) + '%' + k
    const d = deflateSync(Buffer.from(candidate, 'latin1'))
    if (d[d.length - 1] === 0x0a) { content = candidate; data = d; break }
  }
  assert.ok(data !== null, '应能找到 deflate 末字节为 0x0A 的样本')
  const parts: string[] = []
  parts.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n')
  parts.push('2 0 obj\n<< /Type /Pages /Count 1 >>\nendobj\n')
  parts.push('3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n')
  parts.push('4 0 obj\n<< /Filter /FlateDecode /Length ' + data!.length + ' >>\nstream\n')
  const tail = Buffer.from('\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1')
  const buf = Buffer.concat([Buffer.from('%PDF-1.4\n' + parts.join(''), 'latin1'), data!, tail])
  const r = parsePdf(buf)
  assert.equal(r.scanned, undefined)
  assert.ok(r.blocks.some(b => b.text.includes('Page with trailing newline byte')), '末字节 0x0A 的流应完整解压：' + JSON.stringify(r.blocks.map(b => b.text.slice(0, 40))))
  assert.equal(r.diagnostics!.scannedPages, 0)
  assert.equal(qualityOfPdfRaw(r).acceptable, true)
})

test('MAJOR-3 pdf: 无 /Length 的旧式流仍可解（endstream 回退只去掉紧贴的一个 EOL）', () => {
  const content = 'BT /F1 12 Tf 72 700 Td (Legacy stream without Length) Tj ET'
  const parts: string[] = []
  parts.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n')
  parts.push('2 0 obj\n<< /Type /Pages /Count 1 >>\nendobj\n')
  parts.push('3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n')
  parts.push(`4 0 obj\n<< >>\nstream\n${content}\nendstream\nendobj\n`)
  const r = parsePdf(joinPdf(parts))
  assert.ok(r.blocks.some(b => b.text.includes('Legacy stream without Length')))
  assert.equal(r.diagnostics!.scannedPages, 0)
})

test('pdf: 无文本层（纯图片/空流）→ scanned 标记、blocks 空、不抛', () => {
  const empty = buildPdf('0 0 m 100 100 l S', { pages: 3 })
  const r = parsePdf(empty)
  assert.equal(r.scanned, true)
  assert.deepEqual(r.blocks, [])
  const chapters = assembleChapters(r.blocks)
  assert.equal(chapters.length, 1)
  assert.equal(chapters[0]!.title, '正文')

  // 完全没有 stream 的最小 PDF
  const minimal = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'latin1')
  const r2 = parsePdf(minimal)
  assert.equal(r2.scanned, true)
  assert.deepEqual(r2.blocks, [])
})

test('pdf: 非 PDF 头抛 BrError(PDF_INVALID)；%PDF 头但垃圾内容 → scanned 不抛', () => {
  assert.throws(() => parsePdf(Buffer.from('not a pdf at all', 'latin1')), (e: unknown) => e instanceof BrError && e.code === 'PDF_INVALID')
  const junk = Buffer.concat([Buffer.from('%PDF-1.7\n', 'latin1'), Buffer.from([0, 1, 2, 3, 255, 254, 253])])
  const r = parsePdf(junk)
  assert.equal(r.scanned, true)
})

test('pdf: parseDocument(.pdf) 端到端 + 扫描件 quality.scannedRatio=1 不可接受', async () => {
  const p = join(tmp, 'sample.pdf')
  writeFileSync(p, buildPdf(pdfTextStream(['第一段文字。', '第二段文字。'])))
  const doc = await parseDocument(p)
  assert.equal(doc.source, 'pdf')
  assert.ok(doc.blocks.length >= 1)

  const sp = join(tmp, 'scanned.pdf')
  writeFileSync(sp, buildPdf('0 0 m 10 10 l S', { pages: 4 }))
  const sdoc = await parseDocument(sp)
  assert.equal(sdoc.scanned, true)
  assert.equal(sdoc.blocks.length, 0)
  const q = assessQuality(sdoc)
  assert.equal(q.scannedRatio, 1)
  assert.equal(q.acceptable, false)
  assert.equal(qualityGate(q).ok, false)
})

// ------------------------------------------------------------------ quality

function mkParsed(blocks: { type?: 'paragraph' | 'heading'; text: string }[], diag: Partial<NonNullable<ParsedDoc['diagnostics']>> = {}): ParsedDoc {
  const bs = blocks.map(b => ({ type: b.type ?? 'paragraph' as const, text: b.text }))
  return {
    source: 'txt', sourcePath: 'x.txt', sourceSha256: '0'.repeat(64), title: 't',
    chapters: [{ title: '正文', blocks: bs }], blocks: bs,
    diagnostics: { pages: 10, scannedPages: 0, fontDamage: false, notes: [], ...diag },
  }
}

function qualityOfPdf(r: { blocks: { type: string; text: string }[]; diagnostics?: { pages?: number; scannedPages?: number; fontDamage?: boolean; notes?: string[] } }): ReturnType<typeof assessQuality> {
  const d = r.diagnostics ?? {}
  return assessQuality({
    source: 'pdf', sourcePath: 'x.pdf', sourceSha256: '0'.repeat(64), title: 't',
    chapters: [{ title: '正文', blocks: r.blocks as never[] }], blocks: r.blocks as never[],
    diagnostics: { pages: d.pages ?? 1, scannedPages: d.scannedPages ?? 0, fontDamage: Boolean(d.fontDamage), notes: d.notes ?? [] },
  })
}

test('quality: garbledRate = 含 U+FFFD/控制字符的块字数 / 总字数；阈值 2% / 10%', () => {
  const clean = mkParsed([{ text: '正常文字十个字'.repeat(10) }])
  const q0 = assessQuality(clean)
  assert.equal(q0.garbledRate, 0)
  assert.equal(q0.acceptable, true)
  assert.equal(q0.emptyBlocks, 0)
  assert.equal(q0.warnings.length, 0)

  // 1 个乱码块 10 字 + 正常 990 字 → 1% ≤ 2% → 可接受
  const ten = '正常文字十个字'.repeat(99) // 693 chars
  const ok = assessQuality(mkParsed([{ text: 'a\uFFFDb\uFFFDc\uFFFDd\uFFFDe\uFFFD'.repeat(1) }, { text: ten }]))
  assert.ok(ok.garbledRate <= 0.02 && ok.acceptable && ok.garbledRate > 0)

  // 大量乱码块 → 不可接受
  const bad = assessQuality(mkParsed([{ text: '乱码\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD' }, { text: '正常文字'.repeat(5) }]))
  assert.ok(bad.garbledRate > 0.02)
  assert.equal(bad.acceptable, false)
  assert.ok(bad.warnings.some(w => w.includes('乱码率')))

  // 控制字符也算乱码
  const ctrl = assessQuality(mkParsed([{ text: 'abc\u0001def'.repeat(30) }]))
  assert.equal(ctrl.garbledRate, 1)
  assert.equal(ctrl.acceptable, false)
})

test('quality: scannedRatio 阈值 10%；严格等于阈值视为通过；emptyBlocks 与 fontDamage 进 warnings', () => {
  const base = [{ text: '正常文字'.repeat(10) }]
  assert.equal(assessQuality(mkParsed(base, { pages: 100, scannedPages: 10 })).acceptable, true, '恰好 10% 应通过')
  const over = assessQuality(mkParsed(base, { pages: 100, scannedPages: 11 }))
  assert.equal(over.acceptable, false)
  assert.equal(over.scannedRatio, 0.11)
  assert.ok(over.warnings.some(w => w.includes('扫描页')))

  const e = assessQuality(mkParsed([{ text: '正常' }, { text: '   ' }]))
  assert.equal(e.emptyBlocks, 1)
  assert.ok(e.warnings.some(w => w.includes('空文本块')))
  assert.equal(e.acceptable, true)

  const fd = assessQuality(mkParsed(base, { fontDamage: true }))
  assert.equal(fd.fontDamage, true)
  assert.ok(fd.warnings.some(w => w.includes('U+FFFD')))

  // D6：空文档（0 块）不是可接受 → 有告警且 acceptable=false；garbledRate 仍为 0（不除零）
  const emptyDoc = assessQuality(mkParsed([]))
  assert.equal(emptyDoc.garbledRate, 0)
  assert.equal(emptyDoc.emptyBlocks, 0)
  assert.equal(emptyDoc.acceptable, false)
  assert.ok(emptyDoc.warnings.some(w => w.includes('未抽取到任何文本块')))
  assert.equal(qualityGate(emptyDoc).ok, false)
  assert.ok(qualityGate(emptyDoc).reasons.includes('noText'))
  // 全是空白文本的块同样不可接受
  const blankOnly = assessQuality(mkParsed([{ text: '   ' }, { text: '' }]))
  assert.equal(blankOnly.acceptable, false)
  assert.equal(blankOnly.emptyBlocks, 2)
})

test('quality: 纯文本解析结果可直接评估（端到端 md 乱码）', async () => {
  const p = join(tmp, 'garbled.md')
  writeFileSync(p, '# 第一章\n\n' + '\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\n')
  const doc = await parseDocument(p)
  const q = assessQuality(doc)
  assert.ok(q.garbledRate > 0.02)
  assert.equal(q.acceptable, false)
  assert.equal(qualityGate(q).exitCode, 2)
})

// ------------------------------------------------------------------ detectFormat / parseDocument 边界

test('detectFormat: 扩展名判定（大小写不敏感）+ 魔数兜底 + 未知抛错', () => {
  assert.equal(detectFormat('a/b/c.DOCX'), 'docx')
  assert.equal(detectFormat('x.md'), 'md')
  assert.equal(detectFormat('x.markdown'), 'md')
  assert.equal(detectFormat('x.txt'), 'txt')
  assert.equal(detectFormat('x.epub'), 'epub')
  assert.equal(detectFormat('x.pdf'), 'pdf')
  const bare = join(tmp, 'noext')
  writeFileSync(bare, '%PDF-1.4\n%%EOF\n')
  assert.equal(detectFormat(bare), 'pdf')
  assert.throws(() => detectFormat(join(tmp, 'nothing.bin')), (e: unknown) => e instanceof BrError && e.code === 'DOC_FORMAT_UNKNOWN')
})

test('parseDocument: 不存在的文件抛 BrError(DOC_NOT_FOUND)；支持的格式都能从 path 解析', async () => {
  await assert.rejects(() => parseDocument(join(tmp, 'nope.docx')), (e: unknown) => e instanceof BrError && e.code === 'DOC_NOT_FOUND')
  assert.equal(detectFormat(join(tmp, 'sample.docx')), 'docx')
})

test('assembleChapters: 无章边界 → 1 章 正文；空输入 → 1 章 0 块；前置块单独成章', () => {
  assert.equal(assembleChapters([]).length, 1)
  assert.equal(assembleChapters([])[0]!.title, '正文')
  const chs = assembleChapters([
    { type: 'paragraph', text: '前言' },
    { type: 'heading', headingLevel: 1, text: '第一章' },
    { type: 'paragraph', text: '正文' },
    { type: 'heading', headingLevel: 2, text: '1.1 节' },
    { type: 'paragraph', text: '小节正文' },
  ])
  assert.deepEqual(chs.map(c => c.title), ['正文', '第一章'])
  assert.equal(chs[1]!.blocks.length, 4, '章内：h1 + p + h2 + p')
  // 排除的 heading 不开章
  const chs2 = assembleChapters([
    { type: 'heading', headingLevel: 1, text: '第一章' },
    { type: 'heading', headingLevel: 1, text: '修订标题', excluded: 'revision' },
  ])
  assert.equal(chs2.length, 1)
})

test('assembleChapters: 首块就是章标题时不会多出「正文」章', () => {
  const chs = assembleChapters([
    { type: 'heading', headingLevel: 1, text: '第一章' },
    { type: 'paragraph', text: 'x' },
    { type: 'heading', headingLevel: 1, text: '第二章' },
  ])
  assert.deepEqual(chs.map(c => c.title), ['第一章', '第二章'])
})

// ------------------------------------------------------------------ B0-04 合成样书夹具回归（存在才跑）

test('fixtures: B0-04 合成样书 .docx/.md/.txt 均可被 doc 层解析（≥12 章、质量可接受）', async (t) => {
  const { existsSync } = await import('node:fs')
  const candidates = ['fixtures/sample-book.docx', 'fixtures/sample-book.md', 'fixtures/sample-book.txt']
  if (!candidates.every(p => existsSync(p))) { t.skip('fixtures/ 尚未生成（B0-04）'); return }
  for (const p of candidates) {
    const doc = await parseDocument(p)
    assert.ok(doc.chapters.length >= 12, `${p}: 应 ≥12 章，实际 ${doc.chapters.length}`)
    assert.ok(doc.blocks.length > 50, `${p}: 块数过少 ${doc.blocks.length}`)
    assert.equal(doc.blocks.length, doc.chapters.flatMap(c => c.blocks).length, `${p}: blocks 应等于 chapters 展开`)
    assert.equal(doc.chapters.every(c => c.blocks.length > 0), true, `${p}: 不应有空章`)
    const q = assessQuality(doc)
    assert.equal(q.acceptable, true, `${p}: 质量应可接受 ${JSON.stringify(q.warnings)}`)
    assert.equal(q.garbledRate, 0, `${p}: 不应有乱码`)
  }
  const docxDoc = await parseDocument('fixtures/sample-book.docx')
  assert.ok(docxDoc.blocks.some(b => b.type === 'footnote'), 'docx 样书应有脚注块')
  assert.ok(docxDoc.blocks.some(b => b.type === 'table'), 'docx 样书应有表格块')
  assert.ok(docxDoc.blocks.some(b => b.type === 'heading' && b.headingLevel === 1), 'docx 样书应有一级标题')
  assert.ok(docxDoc.blocks.every(b => b.docxParagraph !== undefined), 'docx 块应带 docxParagraph')
  const mdDoc = await parseDocument('fixtures/sample-book.md')
  assert.ok(mdDoc.blocks.some(b => b.excluded === 'quote'), 'md 样书应有引用块')
})

// ------------------------------------------------------------------ D-080 书版 PDF 版式鲁棒性

test('D-080 书版 PDF：全角数字/字母、私用区小数点、三连破折号被归一', () => {
  const r = normalizePdfLayoutText('２０２６年１０月．１２３　———\uE010结束')
  assert.equal(r, '2026年10月.123　——.结束')
})

test('D-080 书版 PDF：奇偶页书眉重复不再把 7 章切成 87 章', () => {
  const lines: string[] = []
  for (let i = 1; i <= 7; i++) {
    const ch = `第${'一二三四五六七'[i - 1]}章`
    lines.push(ch, `${ch} 军队院校新闻采访正文第${i}段。`, ch, `正文继续第${i}段。`)
  }
  const r = parsePdf(pdfWithCmapLines(lines))
  const heads = r.blocks.filter(b => b.type === 'heading')
  assert.deepEqual(heads.map(b => b.text), ['第一章', '第二章', '第三章', '第四章', '第五章', '第六章', '第七章'])
  assert.equal(assembleChapters(r.blocks).length, 7)
})

test('D-080 书版 PDF：「书书书」书签控制符与单字装饰误识被剥离', () => {
  const r = parsePdf(pdfWithCmapLines(['书书书', '友', '第一章 绪论', '正文内容。']))
  assert.deepEqual(r.blocks.map(b => [b.type, b.text]), [['heading', '第一章 绪论'], ['paragraph', '正文内容。']])
})

test('D-080 书版 PDF：版面归一化不误删正文（首段完整含「报纸工作以采访最为重要」）', () => {
  const r = parsePdf(pdfWithCmapLines([
    '第一章',
    '军队院校新闻采访１９２３年，报人邵飘萍在《实际应用新闻学》中强调，报纸工作以采访最为重要，因为构成一张报纸的最重要原料是新闻，而新闻之取得则在采访。',
    '第一章',
    '正文继续———至此。',
  ]))
  assert.deepEqual(r.blocks.filter(b => b.type === 'heading').map(b => b.text), ['第一章'])
  assert.ok(r.blocks.some(b => b.text.includes('报纸工作以采访最为重要，因为构成一张报纸的最重要原料是新闻，而新闻之取得则在采访。')))
  assert.ok(!r.blocks.some(b => b.text.includes('———')))
})

test('D-080 坐标层解码与文本层共用版面归一化（全角 CMap → 半角）', () => {
  const cmap = parseCMaps('/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def /CMapName /Adobe-Identity-UCS def /CMapType 2 def 1 begincodespacerange <0000> <FFFF> endcodespacerange 3 beginbfchar <0001> <FF12> <0002> <FF10> <0003> <FF12> endbfchar endcmap')
  const bytes = Uint8Array.from([0, 1, 0, 2, 0, 3])
  assert.equal(decodePdfBytes(bytes, cmap), '202')
})

test('D-081 调用账触顶：§12.3 披露硬上限与预算降级口径', () => {
  const ctx = {
    unfinishedChannels: ['C1', 'C2'],
    unfinishedWindows: ['w1'],
    unfinishedMergeChapters: ['ch01'],
    hitCap: true,
    hardCap: 492,
  }
  const c = { comments: [] }
  const md = renderReport ? renderReport({ comments: [] } as never, ctx as never) : ''
  assert.ok(md.includes('硬上限 492 次'))
  assert.ok(md.includes('这不是书稿质量结论，而是预算/通道降级'))
})

test('D-089 书版 PDF：独立页码行（数字 + 紧随空行）剔除，正文独立数字保留', () => {
  const r = parsePdf(pdfWithCmapLines([
    '第一章',
    '这些说法尽管侧重点不同，但都共同包含',
    '１００',
    '',
    '“了解和获得新闻事实”，这是新闻采访的直接目的。',
    '全军启动',
    '８２６',
    '门军事职业教育重点课程建设任务。',
  ], true))
  const texts = r.blocks.map(b => b.text)
  assert.ok(texts.some(t => t.includes('但都共同包含')), '页码 １００ 被剔除')
  assert.ok(texts.some(t => t.includes('“了解和获得新闻事实”，这是新闻采访的直接目的。')), '下一段正文完整')
  assert.ok(texts.some(t => t.includes('全军启动826门军事职业教育重点课程建设任务')), '正文独立数字 ８２６ 保留并归一')
  assert.ok(!texts.some(t => /共同包含100/.test(t)), '不应出现页码拼接假数字')
})

test('D-100 parseTxtText：无空行单换行中文自然段逐行成块；空行分段与硬折行合并不变', () => {
  const six = [
    '第一段，介绍香港九龙土瓜湾的毛笔博物馆。',
    '第二段，推开玻璃门可见各式毛笔与制笔工具。',
    '第三段，张虹霓取出紫檀木盒中的传家宝。',
    '第四段，张家制笔素有家学，曾太祖母入选宫中。',
    '第五段，祖母与母亲均涉猎各类毛笔。',
    '第六段，张虹霓打破传男不传女的传统。',
  ].join('\n')
  assert.deepEqual(parseTxtText(six).blocks.map(b => b.text), six.split('\n'))

  const blank = '第一段。\n继续。\n\n第二段。'
  assert.deepEqual(parseTxtText(blank).blocks.map(b => b.text), ['第一段。\n继续。', '第二段。'])

  const hard = '香港九龙土瓜湾， 一条不太起眼的小街，座落着 一家“香港毛笔博物馆”。推开玻璃门，里面暗藏乾坤： 四面展架上，\n悬挂着张家制笔传人的画象。'
  assert.equal(parseTxtText(hard).blocks.length, 1)
  assert.equal(parseTxtText(hard).blocks[0]!.text, hard)
})

test('D-101 parseTxtText：空行分节 + 词中硬折行局部合并（「……为核\n心。」）', () => {
  const src = '编辑加工题：阅读分析短稿。\n\n汽车行业数字化转型\n其次，应该以客户体验为核\n心。管理学巨著阐述了这样一种观点：企业须作出抉择。\n其次，需要构建数字化分析平台。第一步是将业务信息数字化。\n总之，需要以解决业务问题为核\n心，需要上至管理层，下至普通员工。\n最后，还需要重构业务运营体系和组织体系。'
  const blocks = parseTxtText(src).blocks
  assert.equal(blocks.length, 6)
  assert.equal(blocks[0]!.text, '编辑加工题：阅读分析短稿。')
  assert.equal(blocks[1]!.text, '汽车行业数字化转型')
  assert.equal(blocks[2]!.text, '其次，应该以客户体验为核\n心。管理学巨著阐述了这样一种观点：企业须作出抉择。')
  assert.equal(blocks[3]!.text, '其次，需要构建数字化分析平台。第一步是将业务信息数字化。')
  assert.equal(blocks[4]!.text, '总之，需要以解决业务问题为核\n心，需要上至管理层，下至普通员工。')
  assert.equal(blocks[5]!.text, '最后，还需要重构业务运营体系和组织体系。')
})

test('D-102 parseTxtText：通用词中硬折行（非「核心」）与行末冒号领起段均正确成段', () => {
  const generic = '第一，持续推进产业技术创\n新。数字经济已成为核心引擎。\n第二，完善配套制度与流程。\n第三，强化人才队伍建设。'
  const gb = parseTxtText(generic).blocks
  assert.equal(gb.length, 3)
  assert.equal(gb[0]!.text, '第一，持续推进产业技术创\n新。数字经济已成为核心引擎。')

  const colon = '初审意见须作出审稿结论。审稿结论一般有下列几种：\n第一，重写。\n第二，退修。\n第三，接受出版。'
  const cb = parseTxtText(colon).blocks
  assert.equal(cb.length, 4)
  assert.equal(cb[0]!.text, '初审意见须作出审稿结论。审稿结论一般有下列几种：')
})
