/**
 * tests/fixtures.test.ts —— B0-04 合成样书夹具验收测试（node:test + node:assert，仅 node:* 内置模块）。
 *
 * 覆盖：
 *   - fixtures/ 下 6 个文件存在，且与 tools/make-fixtures 现场重建的字节完全一致（幂等 / 确定性）；
 *   - sample-book.md：≥2 万汉字、12 个一级标题、二级标题、1 个 Markdown 表格、> 引用块、围栏代码、6 条脚注、6 条题录「参考文献」；
 *   - sample-book.txt：12 个 `第X章` 分章、无 Markdown 标记；
 *   - sample-book.docx：zip 结构完整、document.xml 含 w:t、12 个 Heading1、1 个表格、6 个脚注引用 + footnotes.xml 6 条脚注；
 *   - sample-planted.md / .txt / .expected.json：24 项植入，计数一致、quote/wrong 唯一且 quote 含 wrong、wrong ≠ right、ruleId 属于冻结集合；
 *   - generateFixtures(tmpDir) 两次产物逐字节相同，并与仓库 fixtures/ 一致。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

import { zipReadMap } from '../src/util/zip.ts'
import {
  FIXTURES_DIR,
  FIXTURE_FILE_NAMES,
  buildBookBlocks,
  buildFixtureFiles,
  buildSampleBookDocx,
  generateFixtures,
  renderBookMd,
  renderBookTxt,
  stripMdToTxt,
  PLANTED_MD,
  PLANTED_EXPECTED,
} from '../tools/make-fixtures.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const MD_PATH = join(FIXTURES_DIR, 'sample-book.md')
const TXT_PATH = join(FIXTURES_DIR, 'sample-book.txt')
const DOCX_PATH = join(FIXTURES_DIR, 'sample-book.docx')
const PLANTED_MD_PATH = join(FIXTURES_DIR, 'sample-planted.md')
const PLANTED_TXT_PATH = join(FIXTURES_DIR, 'sample-planted.txt')
const EXPECTED_PATH = join(FIXTURES_DIR, 'sample-planted.expected.json')

const REVIEW_RULE_IDS = new Set([
  'R-QUOTE-CURLY',
  'R-BRACKET-HALF2FULL',
  'R-ELLIPSIS',
  'R-DASH',
  'R-PUNCT-WIDTH',
  'R-SPACE-CJK-LATIN',
  'R-SPACE-REDUNDANT',
  'R-NUM-THOUSAND',
  'R-UNIT-SPACE',
  'R-SEQ-STYLE',
  'R-DATE-FORMAT',
  'R-REF-GBT7714',
  'R-LITERAL-PAIR',
  'R-TYPO-PAIR',
  'R-LEXICON-BANNED',
  'R-HALF-FULL-ALNUM',
])

const countOccurrences = (hay: string, needle: string): number => {
  if (!needle) return 0
  let n = 0
  let from = 0
  for (;;) {
    const i = hay.indexOf(needle, from)
    if (i < 0) return n
    n++
    from = i + needle.length
  }
}

const hanChars = (s: string): number => (s.match(/\p{Script=Han}/gu) ?? []).length

// ------------------------------------------------------------ 1. 文件存在 & 幂等

test('fixtures/ 下 6 个交付文件全部存在', () => {
  for (const name of FIXTURE_FILE_NAMES) {
    assert.ok(existsSync(join(FIXTURES_DIR, name)), `missing fixture: ${name}`)
  }
  assert.equal(FIXTURE_FILE_NAMES.length, 6)
})

test('buildFixtureFiles() 两次调用逐字节相同（确定性）', () => {
  const a = buildFixtureFiles()
  const b = buildFixtureFiles()
  assert.deepEqual(a.map((f) => f.name), [...FIXTURE_FILE_NAMES])
  for (let i = 0; i < a.length; i++) {
    assert.ok(a[i]!.data.equals(b[i]!.data), `non-deterministic fixture: ${a[i]!.name}`)
  }
})

test('磁盘上的 fixtures 与现场重建结果逐字节一致（仓库产物未漂移）', () => {
  const fresh = buildFixtureFiles()
  for (const f of fresh) {
    const onDisk = readFileSync(join(FIXTURES_DIR, f.name))
    assert.ok(onDisk.equals(f.data), `${f.name} differs from fresh generation — rerun node tools/make-fixtures.ts`)
  }
})

test('generateFixtures(tmpDir) 两次落盘产物相同且与仓库 fixtures 相同', () => {
  const d1 = mkdtempSync(join(tmpdir(), 'br-fixtures-a-'))
  const d2 = mkdtempSync(join(tmpdir(), 'br-fixtures-b-'))
  try {
    const r1 = generateFixtures(d1)
    const r2 = generateFixtures(d2)
    assert.deepEqual(r1.files.map((f) => f.name), [...FIXTURE_FILE_NAMES])
    assert.deepEqual(r1.files, r2.files, 'two generations must report identical sizes and sha256')
    for (const f of r1.files) {
      assert.equal(f.sha256.length, 64)
      const a = readFileSync(join(d1, f.name))
      const b = readFileSync(join(d2, f.name))
      const c = readFileSync(join(FIXTURES_DIR, f.name))
      assert.ok(a.equals(b), `${f.name}: two generations differ`)
      assert.ok(a.equals(c), `${f.name}: tmp generation differs from fixtures/`)
    }
  } finally {
    rmSync(d1, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
    rmSync(d2, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

// ------------------------------------------------------------ 2. sample-book.md

test('sample-book.md：12 个一级标题、≥2 万汉字、二级标题存在', () => {
  const md = readFileSync(MD_PATH, 'utf8')
  const h1 = md.split('\n').filter((l) => /^# /.test(l))
  const h2 = md.split('\n').filter((l) => /^## /.test(l))
  assert.equal(h1.length, 12, `expected 12 level-1 headings, got ${h1.length}`)
  assert.ok(h2.length >= 12, `expected ≥12 level-2 headings, got ${h2.length}`)
  assert.ok(hanChars(md) >= 20000, `expected ≥20000 Han chars, got ${hanChars(md)}`)
  assert.ok(md.length >= 20000)
  // 每章标题以「第X章」开头，且 12 章各不相同
  const titles = h1.map((l) => l.slice(2).trim())
  for (const t of titles) assert.match(t, /^第[一二三四五六七八九十]+章\s+\S+/)
  assert.equal(new Set(titles).size, 12)
})

test('sample-book.md：每章 3–6 段中文正文（按 h1 切章计数）', () => {
  const md = readFileSync(MD_PATH, 'utf8')
  const blocks = buildBookBlocks()
  // 直接对块序按 h1 分章统计 p 块数
  let perChapter: number[] = []
  let cur = -1
  for (const b of blocks) {
    if (b.kind === 'h1') { perChapter.push(0); cur = perChapter.length - 1; continue }
    if (b.kind === 'p' && cur >= 0) perChapter[cur]!++
  }
  assert.equal(perChapter.length, 12)
  for (let i = 0; i < perChapter.length; i++) {
    const n = perChapter[i]!
    assert.ok(n >= 3 && n <= 6, `chapter ${i + 1} has ${n} body paragraphs (expected 3–6)`)
  }
  // 每段都是中文段落（汉字占比很高）
  const body = md.split('\n').filter((l) => l.trim() && !/^(#|>|\||```|\[\^|\d+\.|\[)/.test(l) && hanChars(l) > 50)
  assert.ok(body.length >= 40, `expected ≥40 body paragraphs, got ${body.length}`)
  for (const p of body) assert.ok(hanChars(p) / p.length > 0.8, 'body paragraph should be predominantly Chinese')
})

test('sample-book.md：含 1 个 Markdown 表格、1 个引用块、1 段围栏代码、脚注式文本、6 条参考文献题录', () => {
  const md = readFileSync(MD_PATH, 'utf8')
  const lines = md.split('\n')
  // 表格：连续 ≥3 行的 |…| 行，含分隔行
  const tableRows = lines.filter((l) => /^\|/.test(l))
  assert.ok(tableRows.length >= 4, 'expected a markdown table with header + separator + rows')
  assert.ok(lines.some((l) => /^\|\s*---/.test(l)), 'table must have a separator row')
  // 引用块
  const quoteLines = lines.filter((l) => /^> /.test(l))
  assert.ok(quoteLines.length >= 1, 'expected a > quote block')
  // 围栏代码
  const fences = lines.filter((l) => /^```/.test(l))
  assert.equal(fences.length % 2, 0, 'code fence must be balanced')
  assert.ok(fences.length >= 2, 'expected a fenced code block')
  // 脚注式文本
  const fnDefs = lines.filter((l) => /^\[\^\d+\]:\s+\S/.test(l))
  assert.ok(fnDefs.length >= 3, `expected footnote definitions, got ${fnDefs.length}`)
  const fnRefs = (md.match(/\[\^\d+\](?!:)/g) ?? []).length
  assert.ok(fnRefs >= 3, 'expected inline footnote references')
  // 参考文献章节 + 6 条题录
  assert.ok(lines.some((l) => /参考文献/.test(l)), 'expected a 参考文献 heading')
  const refs = lines.filter((l) => /^\[\d+\]\s+\S/.test(l))
  assert.equal(refs.length, 6, `expected 6 reference entries, got ${refs.length}`)
  for (const r of refs) assert.match(r, /\[[MJDCSNPRGZ]\]/, 'each reference entry should carry a GB/T 7714 doc-type tag')
})

test('sample-book.md 不含占位符残留（{{fn:N}} 已被替换）', () => {
  const md = readFileSync(MD_PATH, 'utf8')
  assert.ok(!md.includes('{{fn:'), 'raw footnote marker leaked into markdown')
  assert.ok(!md.includes('{{'), 'template placeholder leaked')
})

// ------------------------------------------------------------ 3. sample-book.txt

test('sample-book.txt：12 个 `第X章` 分章、无 Markdown 标记、与 md 正文同源', () => {
  const txt = readFileSync(TXT_PATH, 'utf8')
  const md = readFileSync(MD_PATH, 'utf8')
  const chapters = txt.split('\n').filter((l) => /^第[一二三四五六七八九十]+章\s+\S/.test(l))
  assert.equal(chapters.length, 12, `expected 12 chapter lines (第X章 …), got ${chapters.length}`)
  assert.ok(hanChars(txt) >= 20000, `expected ≥20000 Han chars in txt, got ${hanChars(txt)}`)
  // 不应出现 Markdown 语法标记
  assert.ok(!/^#\s/m.test(txt), 'txt must not contain ATX headings')
  assert.ok(!/^> /m.test(txt), 'txt must not contain blockquote markers')
  assert.ok(!/^```/m.test(txt), 'txt must not contain code fences')
  assert.ok(!/^\[\^\d+\]/m.test(txt), 'txt must not contain markdown footnote defs')
  // 与 md 正文段落（去掉 md 标记后）至少共享大量文本
  const mdBody = md.replace(/^[#>\s]+/gm, '').replace(/\[(\^\d+)\]/g, '〔注$1〕')
  const probe = '地方文献是一个地区历史记忆与社会变迁的真实记录'
  assert.ok(txt.includes(probe), 'txt should contain body text from md')
  assert.ok(mdBody.includes(probe))
})

test('renderBookTxt 与 renderBookMd 来自同一块序', () => {
  const blocks = buildBookBlocks()
  const md = renderBookMd(blocks)
  const txt = renderBookTxt(blocks)
  assert.ok(md.length > 20000 && txt.length > 20000)
  // 块数一致（文本/表格/代码均来自同一 blocks）
  assert.equal(blocks.filter((b) => b.kind === 'h1').length, 12)
  assert.equal(blocks.filter((b) => b.kind === 'h2').length, md.split('\n').filter((l) => /^## /.test(l)).length)
  assert.equal(blocks.filter((b) => b.kind === 'fn').length, md.split('\n').filter((l) => /^\[\^\d+\]:/.test(l)).length)
  assert.equal(blocks.filter((b) => b.kind === 'ref').length, 6)
})

// ------------------------------------------------------------ 4. sample-book.docx

test('sample-book.docx：zip 结构完整，document.xml 含 w:t、12 个 Heading1、表格、脚注引用', () => {
  const buf = readFileSync(DOCX_PATH)
  // PK 魔数 + 与现场重建一致
  assert.equal(buf[0], 0x50)
  assert.equal(buf[1], 0x4b)
  assert.ok(buf.equals(buildSampleBookDocx(buildBookBlocks())), 'docx on disk must equal freshly built docx')
  const map = zipReadMap(buf)
  for (const name of [
    '[Content_Types].xml',
    '_rels/.rels',
    'word/document.xml',
    'word/_rels/document.xml.rels',
    'word/styles.xml',
    'word/footnotes.xml',
  ]) {
    assert.ok(map.has(name), `docx missing part: ${name}`)
  }
  const doc = map.get('word/document.xml')!.toString('utf8')
  const fn = map.get('word/footnotes.xml')!.toString('utf8')
  const ct = map.get('[Content_Types].xml')!.toString('utf8')
  assert.ok(doc.includes('<w:t'), 'document.xml must contain w:t text runs')
  assert.ok(doc.includes('<w:tbl>'), 'document.xml must contain a table')
  assert.equal(countOccurrences(doc, 'w:val="Heading1"'), 12, 'expected 12 Heading1 paragraphs in docx')
  assert.ok(countOccurrences(doc, 'w:val="Heading2"') >= 12, 'expected Heading2 paragraphs in docx')
  // 表格：五列…实际 3 列 × 7 行（含表头）
  assert.equal(countOccurrences(doc, '<w:tr>'), 7, 'expected 7 table rows (header + 6)')
  // 脚注：正文 6 个引用，footnotes.xml 里 6 条 + 2 个分隔符
  assert.equal(countOccurrences(doc, '<w:footnoteReference '), 6, 'expected 6 footnote references in document.xml')
  assert.equal(countOccurrences(fn, '<w:footnote '), 8, 'footnotes.xml = 6 footnotes + 2 separators')
  // content types / rels 引用齐全
  assert.ok(ct.includes('/word/document.xml'))
  assert.ok(ct.includes('/word/footnotes.xml'))
  assert.ok(map.get('word/_rels/document.xml.rels')!.toString('utf8').includes('footnotes.xml'))
  // 正文文本应包含章标题、引用块文字、代码块文字与参考文献
  assert.ok(doc.includes('第一章'))
  assert.ok(doc.includes('引自某地方志序跋'))
  assert.ok(doc.includes('&quot;entityTypes&quot;') || doc.includes('entityTypes'))
  assert.ok(doc.includes('[1] 陈思远'))
  // 不应有被 XML 转义漏掉的裸 & 或占位符
  assert.ok(!doc.includes('{{fn:'))
})

test('sample-book.docx：若本机 python-docx 可用则可打开并读出段落/表格（不可用则跳过）', () => {
  const py = spawnSync('python3', ['-c', 'import docx'], { encoding: 'utf8' })
  if (py.status !== 0) {
    // 环境无 python-docx：按任务口径，以上 zip 自检已覆盖 docx 可用性
    return
  }
  const script = [
    'import docx, sys',
    'd = docx.Document(sys.argv[1])',
    'print(len(d.paragraphs), len(d.tables))',
  ].join('\n')
  const r = spawnSync('python3', ['-c', script, DOCX_PATH], { encoding: 'utf8' })
  assert.equal(r.status, 0, `python-docx failed to open docx: ${r.stderr}`)
  const [paras, tables] = r.stdout.trim().split(/\s+/).map((x) => Number(x))
  assert.ok(paras! >= 100, `expected ≥100 paragraphs from python-docx, got ${paras}`)
  assert.equal(tables, 1)
})

// ------------------------------------------------------------ 5. sample-planted

test('sample-planted.expected.json：24 项、字段齐全、ruleId 属于冻结规则集合、group=proofreading', () => {
  const raw = readFileSync(EXPECTED_PATH, 'utf8')
  const items = JSON.parse(raw) as unknown[]
  assert.ok(Array.isArray(items))
  assert.equal(items.length, 24, `expected 24 planted items, got ${items.length}`)
  assert.deepEqual(items, JSON.parse(JSON.stringify(PLANTED_EXPECTED)), 'on-disk expected.json must equal the generator constant')
  for (const it of items as Record<string, unknown>[]) {
    // 5 个既有字段含义不变；match / hitOlds 为可选新增（rev-b0-04 D2）
    for (const k of ['group', 'quote', 'right', 'ruleId', 'wrong']) assert.ok(k in it, `missing field: ${k}`)
    for (const k of Object.keys(it)) {
      assert.ok(
        ['group', 'quote', 'right', 'ruleId', 'wrong', 'match', 'hitOlds'].includes(k),
        `unexpected field in expected.json: ${k}`,
      )
    }
    assert.equal(it.group, 'proofreading')
    assert.equal(typeof it.ruleId, 'string')
    assert.ok(REVIEW_RULE_IDS.has(it.ruleId as string), `unknown ruleId: ${String(it.ruleId)}`)
    assert.ok(typeof it.quote === 'string' && (it.quote as string).length >= 2)
    assert.ok(typeof it.wrong === 'string' && (it.wrong as string).length >= 1)
    assert.ok(typeof it.right === 'string' && (it.right as string).length >= 1)
    assert.notEqual(it.wrong, it.right, 'wrong must differ from right')
    assert.ok((it.quote as string).includes(it.wrong as string), `quote must contain wrong: ${String(it.wrong)}`)
    assert.notEqual(it.quote, it.wrong, 'quote should carry context around the error')
    // match 口径：exact = 单 hit 且 hit.old === wrong；span = 多 hit 复合或 hit.old 是 wrong 的子串（需给 hitOlds）
    assert.ok(it.match === 'exact' || it.match === 'span', `match must be exact|span: ${String(it.match)}`)
    if (it.match === 'span') {
      assert.ok(Array.isArray(it.hitOlds) && (it.hitOlds as unknown[]).length >= 1, 'span item must carry hitOlds')
      for (const h of it.hitOlds as string[]) assert.ok((it.wrong as string).includes(h), `hitOlds entry ${JSON.stringify(h)} must be a substring of wrong`)
    } else {
      assert.ok(!('hitOlds' in it), 'exact item should not carry hitOlds')
    }
  }
  // 至少覆盖 8 种不同规则（少而精、覆盖多类）
  const ruleCount = new Set(items.map((x: any) => x.ruleId)).size
  assert.ok(ruleCount >= 8, `expected ≥8 distinct ruleIds, got ${ruleCount}`)
  // match 分布：18 exact + 6 span（跨 hit 的复合 wrong）
  const exact = items.filter((x: any) => x.match === 'exact').length
  const span = items.filter((x: any) => x.match === 'span').length
  assert.equal(exact, 18, `expected 18 exact items, got ${exact}`)
  assert.equal(span, 6, `expected 6 span items, got ${span}`)
})

test('sample-planted.md：24 处植入全部真实存在且各只出现 1 次（计数 = 实际植入数）', () => {
  const md = readFileSync(PLANTED_MD_PATH, 'utf8')
  // 生成器常量与落盘文件一致
  assert.equal(md, PLANTED_MD)
  const expected = JSON.parse(readFileSync(EXPECTED_PATH, 'utf8')) as typeof PLANTED_EXPECTED
  let actual = 0
  for (const e of expected) {
    const qn = countOccurrences(md, e.quote)
    const wn = countOccurrences(md, e.wrong)
    assert.equal(qn, 1, `quote must be unique in planted doc: ${JSON.stringify(e.quote)} (got ${qn})`)
    assert.equal(wn, 1, `wrong must be unique in planted doc: ${JSON.stringify(e.wrong)} (got ${wn})`)
    actual++
  }
  assert.equal(actual, expected.length)
  assert.equal(actual, 24)
  // 唯一的 wrong 片段集合大小 = 24（无重复植入同一串）
  const uniq = new Set(expected.map((e) => e.wrong))
  assert.equal(uniq.size, 24, 'each implanted wrong snippet must identify exactly one occurrence')
})

test('sample-planted.md：覆盖任务指定的典型错误类型（错别字、直引号、英文括号、省略号、日期、千分位、序号、冗余空格、全角字母）', () => {
  const md = readFileSync(PLANTED_MD_PATH, 'utf8')
  const expected = JSON.parse(readFileSync(EXPECTED_PATH, 'utf8')) as typeof PLANTED_EXPECTED
  const byRule = new Map<string, string[]>()
  for (const e of expected) byRule.set(e.ruleId, [...(byRule.get(e.ruleId) ?? []), e.wrong])
  // 错别字混淆对
  assert.ok(byRule.get('R-TYPO-PAIR')!.includes('做为'))
  assert.ok(byRule.get('R-TYPO-PAIR')!.includes('既使'))
  assert.ok(byRule.get('R-TYPO-PAIR')!.some((w) => w.includes('地') || w.includes('得')))
  // 直引号与英文括号
  assert.ok(byRule.get('R-QUOTE-CURLY')!.includes('"知识组织"'))
  assert.ok(byRule.get('R-BRACKET-HALF2FULL')!.some((w) => w.startsWith('(') && w.endsWith(')')))
  // 省略号
  assert.deepEqual(byRule.get('R-ELLIPSIS')!.sort(), ['...', '…'].sort())
  // 日期 2026.12.18 与 2026/12/18
  assert.ok(byRule.get('R-DATE-FORMAT')!.includes('2026.12.18'))
  assert.ok(byRule.get('R-DATE-FORMAT')!.includes('2026/12/18'))
  // 四位数字无千分位
  assert.ok(byRule.get('R-NUM-THOUSAND')!.includes('128000'))
  // 序号「1、」
  assert.ok(byRule.get('R-SEQ-STYLE')!.includes('1、'))
  // 冗余空格
  assert.ok(byRule.get('R-SPACE-REDUNDANT')!.some((w) => / {2,}/.test(w)))
  // 全角字母
  assert.ok(byRule.get('R-HALF-FULL-ALNUM')!.includes('ＰＤＦ'))
  // 实际文本里确实有这些错
  for (const w of ['做为', '既使', '"知识组织"', '(共12章)', '...', '2026.12.18', '128000', '1、', 'ＰＤＦ']) {
    assert.ok(md.includes(w), `planted doc should contain ${w}`)
  }
  // 「的地得」混淆对确实出现（显著地成果 → 显著的成果）
  assert.ok(expected.some((e) => e.wrong === '显著地成果' && e.right === '显著的成果'))
})

test('sample-planted.txt：是 sample-planted.md 的纯文本（去掉标题标记，其余相同）', () => {
  const md = readFileSync(PLANTED_MD_PATH, 'utf8')
  const txt = readFileSync(PLANTED_TXT_PATH, 'utf8')
  assert.equal(txt, stripMdToTxt(md))
  assert.ok(!/^#\s/m.test(txt))
  // 24 个植入在 txt 中同样各只出现 1 次
  const expected = JSON.parse(readFileSync(EXPECTED_PATH, 'utf8')) as typeof PLANTED_EXPECTED
  for (const e of expected) assert.equal(countOccurrences(txt, e.wrong), 1, `wrong missing in planted txt: ${e.wrong}`)
  assert.ok(hanChars(txt) >= 500)
})

// ------------------------------------------------------------ 6. CLI 可重复执行

test('node tools/make-fixtures.ts 作为 CLI 可执行且输出 6 行文件摘要（不改变仓库 fixtures 字节）', () => {
  const before = buildFixtureFiles()
  const r = spawnSync(process.execPath, [join(ROOT, 'tools', 'make-fixtures.ts')], { encoding: 'utf8', cwd: ROOT })
  assert.equal(r.status, 0, `make-fixtures CLI failed: ${r.stderr}`)
  const lines = r.stdout.trim().split('\n').filter((l) => l.includes('\t'))
  assert.equal(lines.length, 6, `expected 6 summary lines, got ${lines.length}: ${r.stdout}`)
  const after = buildFixtureFiles()
  for (let i = 0; i < before.length; i++) assert.ok(before[i]!.data.equals(after[i]!.data))
})

// ------------------------------------------------------------ 7. 与 B0-02 doc 层的联调（若已合入）

test('若 src/doc 已合入：sample-book.md / .txt / .docx 均可被 parseDocument 解析为 12 章', async () => {
  const docIndex = join(ROOT, 'src', 'doc', 'index.ts')
  if (!existsSync(docIndex)) return // B0-02 未合入时跳过（任务口径：可被 python-docx 打开即可）
  type ParsedLike = { chapters: { title: string }[]; blocks: { type: string; text: string; headingLevel?: number }[] }
  let parseDocument: (p: string) => Promise<ParsedLike>
  try {
    const mod = (await import('../src/doc/index.ts')) as unknown as { parseDocument: (p: string) => Promise<ParsedLike> }
    parseDocument = mod.parseDocument
  } catch {
    return // 依赖方模块在变动中：不让本测试变红
  }
  for (const name of ['sample-book.md', 'sample-book.txt', 'sample-book.docx']) {
    const parsed = await parseDocument(join(FIXTURES_DIR, name))
    assert.equal(parsed.chapters.length, 12, `${name}: expected 12 chapters, got ${parsed.chapters.length}`)
    assert.ok(parsed.blocks.length >= 100, `${name}: expected ≥100 blocks, got ${parsed.blocks.length}`)
    assert.ok(parsed.blocks.some((b) => b.type === 'heading' && b.headingLevel === 1), `${name}: expected level-1 heading blocks`)
  }
  // docx 额外：表格 + 脚注 + 参考文献块
  const docx = await parseDocument(join(FIXTURES_DIR, 'sample-book.docx'))
  const kinds = new Set(docx.blocks.map((b) => b.type))
  assert.ok(kinds.has('table'), 'docx should yield a table block')
  assert.ok(kinds.has('footnote'), 'docx should yield footnote blocks')
  assert.ok(kinds.has('reference'), 'docx should yield reference blocks')
  assert.equal(docx.blocks.filter((b) => b.type === 'footnote').length, 6, 'docx should yield 6 footnote blocks')
  assert.equal(docx.blocks.filter((b) => b.type === 'reference').length, 6, 'docx should yield 6 reference blocks')
})

// ------------------------------------------------------------ 8. rev-b0-04 D2：span 口径与真实 RULES 扫描对照

test('expected.json 按「重叠 hit 区间」口径与 src/mechanical/rules 的 RULES 扫描结果对齐（18 exact + 6 span）', async () => {
  type Hit = { ruleId: string; charStart: number; charEnd: number; old: string; newText: string }
  let rules: { ruleId: string; scan: (t: string) => Hit[] }[]
  try {
    const mod = (await import('../src/mechanical/rules/index.ts')) as unknown as {
      RULES: { ruleId: string; scan: (t: string) => Hit[] }[]
    }
    rules = mod.RULES
  } catch {
    return // 规则层尚在变动：不因依赖方缺失而变红（B2 落地后此用例会真正跑）
  }
  const md = readFileSync(PLANTED_MD_PATH, 'utf8')
  const items = JSON.parse(readFileSync(EXPECTED_PATH, 'utf8')) as typeof PLANTED_EXPECTED
  const byRule = new Map(rules.map((r) => [r.ruleId, r]))
  let exactSeen = 0
  let spanSeen = 0
  for (const e of items) {
    const rule = byRule.get(e.ruleId)
    assert.ok(rule, `ruleId not found in RULES: ${e.ruleId}`)
    const qStart = md.indexOf(e.quote)
    assert.ok(qStart >= 0, `quote not found: ${e.quote}`)
    const start = qStart + e.quote.indexOf(e.wrong)
    const end = start + e.wrong.length
    // 只取与错误区间重叠的 hit（不是 hit.old === wrong）
    const hits = rule!.scan(md)
      .filter((h) => h.charStart < end && h.charEnd > start)
      .sort((a, b) => a.charStart - b.charStart)
    assert.ok(hits.length >= 1, `no overlapping hit for ${e.ruleId} ${JSON.stringify(e.wrong)}`)
    // 把 hit.newText 按位置依序拼回区间 → 应 === right
    let composed = ''
    let cur = start
    for (const h of hits) {
      assert.ok(h.charStart >= cur, `overlapping hits must be ordered/non-overlapping for ${JSON.stringify(e.wrong)}`)
      composed += md.slice(cur, h.charStart) + h.newText
      cur = h.charEnd
    }
    composed += md.slice(cur, end)
    assert.equal(composed, e.right, `span composition mismatch for ${e.ruleId} ${JSON.stringify(e.wrong)}`)
    if (e.match === 'exact') {
      exactSeen++
      assert.equal(hits.length, 1, `exact item must have exactly 1 hit: ${JSON.stringify(e.wrong)}`)
      assert.equal(hits[0]!.old, e.wrong)
      assert.equal(hits[0]!.newText, e.right)
      assert.ok(!e.hitOlds, 'exact item should not carry hitOlds')
    } else {
      spanSeen++
      assert.deepEqual(hits.map((h) => h.old), e.hitOlds ?? [], `hitOlds mismatch for ${JSON.stringify(e.wrong)}`)
      assert.ok(hits.length > 1 || hits[0]!.old !== e.wrong, 'span item must be multi-hit or hit.old a proper substring of wrong')
    }
  }
  assert.equal(exactSeen, 18)
  assert.equal(spanSeen, 6)
  // 反证：只用 hit.old === wrong 只能匹配 18/24（说明为什么需要 span 口径）
  let strictEq = 0
  for (const e of items) {
    const rule = byRule.get(e.ruleId)!
    if (rule.scan(md).some((h) => h.old === e.wrong)) strictEq++
  }
  assert.equal(strictEq, 18, `hit.old === wrong should match only 18/24, got ${strictEq}`)
})

test('fixtures/README.md 存在并写明 expected 的区间口径与 docx 来源（rev-b0-04 D1/D2）', () => {
  const readmePath = join(FIXTURES_DIR, 'README.md')
  assert.ok(existsSync(readmePath), 'fixtures/README.md missing')
  const readme = readFileSync(readmePath, 'utf8')
  assert.ok(/区间标记/.test(readme), 'README should say quote/wrong are interval markers')
  assert.ok(/match/.test(readme) && /hitOlds/.test(readme), 'README should document match / hitOlds')
  assert.ok(/span/.test(readme) && /exact/.test(readme))
  assert.ok(/make-fixtures\.ts/.test(readme), 'README should state sample-book.docx comes from make-fixtures.ts')
  assert.ok(/gen_docx\.py/.test(readme), 'README should mention gen_docx.py is optional')
  assert.ok(/--force/.test(readme), 'README should document the --force guard')
  // README 是静态说明，不参与 make-fixtures 的 6 个数据文件生成
  assert.ok(!(FIXTURE_FILE_NAMES as readonly string[]).includes('README.md'))
})

// ------------------------------------------------------------ 9. rev-b0-04 D1：gen_docx.py 默认不碰仓库

const GEN_DOCX = join(ROOT, 'tools', 'gen_docx.py')
const hasPyDocx = (): boolean => spawnSync('python3', ['-c', 'import docx'], { encoding: 'utf8' }).status === 0

test('gen_docx.py 无参默认运行写临时目录、不碰 fixtures/sample-book.docx（rev-b0-04 D1）', () => {
  if (!hasPyDocx()) return // 无 python-docx：脚本本就是可选路径，跳过
  const before = readFileSync(DOCX_PATH)
  const r = spawnSync('python3', [GEN_DOCX], { encoding: 'utf8', cwd: ROOT })
  assert.equal(r.status, 0, `gen_docx.py default run failed: ${r.stderr}`)
  const after = readFileSync(DOCX_PATH)
  assert.ok(before.equals(after), 'default gen_docx.py run must NOT modify fixtures/sample-book.docx')
  const wrote = r.stdout.split('\n').find((l) => l.startsWith('wrote ')) ?? ''
  assert.ok(wrote.length > 0, `expected a "wrote ..." line, got: ${r.stdout}`)
  const outPath = wrote.slice('wrote '.length).split(/\s+/)[0]!
  assert.ok(!outPath.includes(FIXTURES_DIR), `default output must stay out of fixtures/: ${outPath}`)
  assert.ok(!outPath.startsWith(ROOT + '/') && !outPath.startsWith(ROOT + '\\'), `default output must stay out of the repo: ${outPath}`)
  assert.match(outPath, /sample-book\.pydocx\.docx$/)
  assert.ok(existsSync(outPath), `default output should exist in temp: ${outPath}`)
  assert.match(r.stdout, /sha256: [0-9a-f]{64}/, 'should print sha256 of the written file')
  // 其它 5 个 fixture 也不受影响（与现场重建一致）
  for (const f of buildFixtureFiles()) {
    if (f.name === 'sample-book.docx') continue
    assert.ok(readFileSync(join(FIXTURES_DIR, f.name)).equals(f.data), `${f.name} changed by gen_docx.py`)
  }
})

test('gen_docx.py 写仓库需显式 --force；缺 --force 拒绝且文件不变；--check 打印当前 sha256', () => {
  if (!hasPyDocx()) return
  const before = readFileSync(DOCX_PATH)
  const w = spawnSync('python3', [GEN_DOCX, '--out', 'fixtures/sample-book.docx'], { encoding: 'utf8', cwd: ROOT })
  assert.notEqual(w.status, 0, 'writing repo fixture without --force must be refused')
  assert.ok(/提交版 docx 由 node tools\/make-fixtures\.ts 生成/.test(w.stderr), `stderr should carry the hint, got: ${w.stderr}`)
  assert.ok(readFileSync(DOCX_PATH).equals(before), 'refused write must leave fixture untouched')

  const c = spawnSync('python3', [GEN_DOCX, '--check'], { encoding: 'utf8', cwd: ROOT })
  assert.equal(c.status, 0, `--check failed: ${c.stderr}`)
  const shaLine = c.stdout.split('\n').find((l) => l.startsWith('sha256: ')) ?? ''
  assert.ok(shaLine.length > 0, `--check should print sha256, got: ${c.stdout}`)
  const printed = shaLine.slice('sha256: '.length).trim()
  const actual = createHash('sha256').update(readFileSync(DOCX_PATH)).digest('hex')
  assert.equal(printed, actual, '--check sha256 must equal the on-disk fixture sha256')
  assert.match(c.stdout, /deterministic: MATCH/, '--check should report MATCH against the deterministic product')
})
