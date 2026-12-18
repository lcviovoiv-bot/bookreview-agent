/**
 * tests/checkers.test.ts —— B2-02 机械检查器 + runMechanical 汇总验收测试（node:test + node:assert）。
 *
 * 覆盖（docs/WBS.md B2-02 验收）：
 *  - numbering：编号连续性（章 / 节 / 图 / 表 / 式 跳号、重复、首号不为 1）与参见落空（见表 2-3 / 如图 1-2 /
 *    见 3.2 节 / 见第 3 章）各有正例与反例；finding 不变量（old === slice、confidence certain、ruleId）；
 *  - arithmetic：5 个模式正例与反例（算对不报；近似表述不报；BLOCKER / error / category arithmetic）；
 *  - duplicate：13 字 shingle 精确重复 ≥50 字 → suspected / MINOR（primary 后出现处 + secondAnchor）；
 *    <50 字不报；SimHash 近似重复用 <200 字块验证不报（负例）；
 *  - refs：题录解析（[M]/[J]/[D]/[EB/OL]，provenance 'regex'）；引用编号越界、条目未引用、重复题录、
 *    轻量 GB/T 7714 偏差（hint/suspected，绝无 BLOCKER）、自引集中度（hint + ruleTag self_citation_concentration）；
 *    引用配对反例（正文 [1] 对应文献表 [1] 不报）；CitationAudit 字段；
 *  - crosschapter：ledger 跨章数字矛盾（error / MAJOR / consistency / basisRef ledger:<claimId> / secondAnchor）；
 *    一致不报；空 ledger 不报、不抛；
 *  - runMechanical：返回 { findings, citationAudit, coverage, errors }；R-* 规则转 MechFinding（R-LEXICON-BANNED
 *    hint + ruleTag banned_word_legit_quote；R-TYPO-PAIR error / MINOR）；excluded 块跳过；coverage 100%；
 *    单检查器抛错 → errors 记录且其它检查器仍运行；确定性（两次运行 JSON 逐字节相同）。
 * 全部使用内联 BookMap 字面量，不依赖 fixtures。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import type { BookBlock, BookMap } from '../src/contracts.ts'
import type { MechFinding, RefEntry } from '../src/mechanical/types.ts'
import { SCHEMA_VERSION } from '../src/contracts.ts'
import {
  checkNumbering,
  checkCrossrefs,
  checkNumberingAll,
  parseCaption,
  parseChapterNumber,
} from '../src/mechanical/checkers/numbering.ts'
import { checkArithmetic } from '../src/mechanical/checkers/arithmetic.ts'
import { checkDuplicate, simhash64, hamming64 } from '../src/mechanical/checkers/duplicate.ts'
import { runRefsAudit, parseRefEntry, parseReferences } from '../src/mechanical/checkers/refs.ts'
import { checkCrossChapter } from '../src/mechanical/checkers/crosschapter.ts'
import { runMechanicalCoverage, coverageComplete } from '../src/mechanical/coverage-mech.ts'
import { runMechanical, finalizeFindings } from '../src/mechanical/index.ts'
import type { LedgerStore } from '../src/structure/ledger.ts'

// ------------------------------------------------------------ 合成 BookMap 字面量

type BlockSpec = {
  text: string
  type?: BookBlock['type']
  headingLevel?: number
  excluded?: BookBlock['excluded']
}

/** 用块规格数组造 BookMap（1 章，blockId = ch01.bNNN）。 */
function mkBook(specs: BlockSpec[], chapterTitle = '第一章 绪论'): BookMap {
  const blocks: BookBlock[] = specs.map((s, i) => ({
    blockId: `ch01.b${String(i + 1).padStart(3, '0')}`,
    chapterId: 'ch01',
    type: s.type ?? 'paragraph',
    text: s.text,
    bookStart: 0,
    bookEnd: s.text.length,
    ...(s.headingLevel !== undefined ? { headingLevel: s.headingLevel } : {}),
    ...(s.excluded !== undefined ? { excluded: s.excluded } : {}),
  }))
  return {
    schemaVersion: SCHEMA_VERSION,
    source: 'md',
    sourcePath: '/synthetic/book.md',
    sourceSha256: '0'.repeat(64),
    bookId: 'synthetic-book',
    title: '合成样书',
    chapters: [{ chapterId: 'ch01', title: chapterTitle, blockIds: blocks.map((b) => b.blockId), charCount: blocks.reduce((n, b) => n + b.text.length, 0) }],
    blocks,
    notes: [],
  }
}

/** 多章 BookMap：chapters = [{ title, blocks: [{text,type,headingLevel,...}] }]，blockId = chNN.bNNN。 */
function mkMultiBook(chapters: { title: string; blocks: BlockSpec[] }[]): BookMap {
  const blocks: BookBlock[] = []
  const chs = chapters.map((c, ci) => {
    const chapterId = `ch${String(ci + 1).padStart(2, '0')}`
    const ids: string[] = []
    for (let bi = 0; bi < c.blocks.length; bi++) {
      const s = c.blocks[bi]!
      const blockId = `${chapterId}.b${String(bi + 1).padStart(3, '0')}`
      blocks.push({
        blockId,
        chapterId,
        type: s.type ?? 'paragraph',
        text: s.text,
        bookStart: 0,
        bookEnd: s.text.length,
        ...(s.headingLevel !== undefined ? { headingLevel: s.headingLevel } : {}),
        ...(s.excluded !== undefined ? { excluded: s.excluded } : {}),
      })
      ids.push(blockId)
    }
    return { chapterId, title: c.title, blockIds: ids, charCount: c.blocks.reduce((n, b) => n + b.text.length, 0) }
  })
  return {
    schemaVersion: SCHEMA_VERSION,
    source: 'md',
    sourcePath: '/synthetic/book.md',
    sourceSha256: '0'.repeat(64),
    bookId: 'synthetic-book',
    title: '合成样书',
    chapters: chs,
    blocks,
    notes: [],
  }
}

function blockOf(bm: BookMap, id: string): BookBlock {
  const b = bm.blocks.find((x) => x.blockId === id)
  assert.ok(b, `missing block ${id}`)
  return b
}

/** 断言所有 finding 的不变量（old === slice、区间合法、confidence certain）。 */
function assertFindingInvariants(bm: BookMap, findings: MechFinding[]): void {
  for (const f of findings) {
    const b = blockOf(bm, f.blockId)
    assert.ok(Number.isInteger(f.charStart) && Number.isInteger(f.charEnd), 'offsets integer')
    assert.ok(f.charStart >= 0 && f.charEnd <= b.text.length && f.charEnd > f.charStart, `range ${f.charStart}-${f.charEnd} in block of ${b.text.length}`)
    assert.equal(f.old, b.text.slice(f.charStart, f.charEnd), `old === slice for ${f.checkerId}/${f.ruleId}`)
    assert.equal(f.confidence, 'certain')
    assert.ok(f.message.length > 0)
    assert.ok(f.category.length > 0)
  }
}

// ------------------------------------------------------------ numbering：编号连续性

test('numbering: 图/表/式 跳号 → C-NUMBERING（severity MAJOR、triage error、confidence certain）', () => {
  const bm = mkBook([
    { text: '图 1-1 总体框架', type: 'figure_caption' },
    { text: '图 1-3 另一张图', type: 'figure_caption' },
  ])
  const out = checkNumbering(bm)
  assert.equal(out.length, 1)
  const f = out[0]!
  assert.equal(f.checkerId, 'numbering')
  assert.equal(f.ruleId, 'C-NUMBERING')
  assert.equal(f.category, 'numbering')
  assert.equal(f.triage, 'error')
  assert.equal(f.severity, 'MAJOR')
  assert.equal(f.blockId, 'ch01.b002')
  assert.equal(f.old, '图 1-3')
  assert.ok(f.message.includes('图 1-2'))
  assertFindingInvariants(bm, out)
})

test('numbering: 连续编号（正例）→ 0 命中；不同章前缀分组独立', () => {
  const bm = mkMultiBook([
    { title: '第一章', blocks: [{ text: '第一章 绪论', type: 'heading', headingLevel: 1 }, { text: '图 1-1 甲', type: 'figure_caption' }, { text: '图 1-2 乙', type: 'figure_caption' }] },
    { title: '第二章', blocks: [{ text: '第二章 方法', type: 'heading', headingLevel: 1 }, { text: '图 2-1 丙', type: 'figure_caption' }, { text: '图 2-2 丁', type: 'figure_caption' }] },
  ])
  assert.deepEqual(checkNumbering(bm), [])
})

test('numbering: 重复编号与首号不为 1 → 报；表编号同理', () => {
  const bm = mkBook([
    { text: '表 2-2 首个表却编号 2-2', type: 'figure_caption' },
    { text: '表 2-2 重复编号', type: 'figure_caption' },
  ])
  const out = checkNumbering(bm)
  assert.equal(out.length, 2)
  assert.ok(out[0]!.message.includes('未从 1 起'))
  assert.ok(out[1]!.message.includes('重复'))
  assertFindingInvariants(bm, out)
})

test('numbering: 章编号跳号（第一章→第三章）与节编号跳号（一、→三、）', () => {
  const bm = mkMultiBook([
    { title: '第一章', blocks: [{ text: '第一章 绪论', type: 'heading', headingLevel: 1 }, { text: '一、背景', type: 'heading', headingLevel: 2 }, { text: '正文。' }] },
    { title: '第三章', blocks: [{ text: '第三章 方法', type: 'heading', headingLevel: 1 }, { text: '二、方法', type: 'heading', headingLevel: 2 }, { text: '正文。' }, { text: '四、结果', type: 'heading', headingLevel: 2 }] },
  ])
  const out = checkNumbering(bm)
  const chapterHit = out.find((f) => (f.detail?.kind as string) === 'chapter')
  assert.ok(chapterHit, 'chapter skip reported')
  assert.equal(chapterHit!.old, '第三章 方法')
  assert.ok(chapterHit!.message.includes('缺少第 2 章') || chapterHit!.message.includes('跳号'))
  const secHits = out.filter((f) => (f.detail?.kind as string) === 'section')
  assert.equal(secHits.length, 2) // 第二章章首「二、」不是 1；「四、」跳号
  assert.ok(secHits.some((f) => f.old === '四、'))
  assertFindingInvariants(bm, out)
})

test('numbering: parseChapterNumber / parseCaption 基础解析', () => {
  assert.equal(parseChapterNumber('第三章 方法'), 3)
  assert.equal(parseChapterNumber('第 12 章'), 12)
  assert.equal(parseChapterNumber('Chapter 4: Methods'), 4)
  assert.equal(parseChapterNumber('引言'), null)
  const cap = parseCaption({ text: '图 1-2 总体框架', type: 'figure_caption' })
  assert.deepEqual({ kind: cap?.kind, prefix: cap?.prefix, seq: cap?.seq, token: cap?.token }, { kind: 'figure', prefix: 1, seq: 2, token: '图 1-2' })
  assert.equal(parseCaption({ text: '正文里说图 1-2 所示。这里还有句子。', type: 'paragraph' }), null)
})

// ------------------------------------------------------------ numbering：参见落空

test('numbering: 参见落空（如表 2-3 / 如图 1-2 / 见 3.2 节 / 见第 3 章）→ C-CROSSREF；存在的编号不报', () => {
  const bm = mkMultiBook([
    {
      title: '第一章',
      blocks: [
        { text: '第一章 绪论', type: 'heading', headingLevel: 1 },
        { text: '3.2 小节标题', type: 'heading', headingLevel: 2 },
        { text: '如表 1-1 所示，数据可靠。' },
        { text: '详见表 9-9，另见图 1-2。' },
        { text: '参见 3.2 节，另见 4.9 节，另见第 2 章，又见第 7 章。' },
      ],
    },
    { title: '第二章', blocks: [{ text: '第二章 方法', type: 'heading', headingLevel: 1 }] },
  ])
  // 全书没有任何图 / 表题注 → 图、表类参见不判（防误报，见下一个断言）；节号与有编号的章号参见照判
  const out = checkCrossrefs(bm)
  const hits = out.filter((f) => f.ruleId === 'C-CROSSREF')
  assert.equal(hits.length, 2, JSON.stringify(hits.map((h) => h.old)))
  assert.deepEqual(hits.map((h) => h.old), ['见 4.9 节', '见第 7 章'])
  assert.ok(hits.every((f) => f.triage === 'error' && f.severity === 'MAJOR'))
  assertFindingInvariants(bm, out)

  // 一旦全书存在题注组（此处加一个表题注），表中没有的 9-9 就应报「参见落空」
  const bm2 = mkMultiBook([
    { title: '第一章', blocks: [{ text: '第一章 绪论', type: 'heading', headingLevel: 1 }, { text: '表 1-1 数据表', type: 'figure_caption' }, { text: '详见表 9-9。' }] },
  ])
  const hits2 = checkCrossrefs(bm2)
  assert.equal(hits2.length, 1)
  assert.equal(hits2[0]!.old, '详见表 9-9')
})

test('numbering: 存在目标时不报（正例）——见表 1-1 / 如图 1-2 / 见 1.2 节', () => {
  const bm = mkBook([
    { text: '第一章 绪论', type: 'heading', headingLevel: 1 },
    { text: '1.2 研究现状', type: 'heading', headingLevel: 2 },
    { text: '表 1-1 数据表', type: 'figure_caption' },
    { text: '图 1-2 框架图', type: 'figure_caption' },
    { text: '见表 1-1 与如图 1-2，并见 1.2 节。' },
  ])
  const out = checkCrossrefs(bm)
  assert.deepEqual(out, [])
})

test('numbering: 题注本身 / 表格块 / 引用块不参与参见扫描', () => {
  const bm = mkBook([
    { text: '图 1-1 示意', type: 'figure_caption' },
    { text: '见图 9-9 的引文', type: 'quote', excluded: 'quote' },
  ])
  assert.deepEqual(checkCrossrefs(bm), [])
})

// ------------------------------------------------------------ arithmetic

test('arithmetic: 汉字算子句 / 符号算式 / 「之和」/ 百分数 — 算错报 BLOCKER，算对不报', () => {
  const bm = mkBook([
    { text: '3 加 5 等于 9，此处有误。' },
    { text: '2 × 3 = 6，这是对的。' },
    { text: '12 除以 4 等于 4，此处有误。' },
    { text: '4 与 5 之和为 10。' },
    { text: '10 的 20% 是 3。' },
    { text: '7 加 8 等于 15。' },
  ])
  const out = checkArithmetic(bm)
  assert.equal(out.length, 4, JSON.stringify(out.map((f) => f.old)))
  for (const f of out) {
    assert.equal(f.checkerId, 'arithmetic')
    assert.equal(f.ruleId, 'C-ARITHMETIC')
    assert.equal(f.category, 'arithmetic')
    assert.equal(f.severity, 'BLOCKER')
    assert.equal(f.triage, 'error')
  }
  assert.deepEqual(out.map((f) => f.old), ['3 加 5 等于 9', '12 除以 4 等于 4', '4 与 5 之和为 10', '10 的 20% 是 3'])
  assertFindingInvariants(bm, out)
})

test('arithmetic: 近似表述（约 / 大约 / 余）不判；排除块不扫', () => {
  const bm = mkBook([
    { text: '3 加 5 大约等于 9。' },
    { text: '2 × 3 = 7', excluded: 'quote' },
    { text: '3 + 5 = 8' },
  ])
  assert.deepEqual(checkArithmetic(bm), [])
})

test('arithmetic: 「共计 N 项」与逐项列举数不符 → BLOCKER；相符不报', () => {
  const bad = mkBook([{ text: '主要有以下三项：\n一、规范；\n二、培训；\n三、共享；\n四、评估。\n共计 3 项。' }])
  const hits = checkArithmetic(bad)
  assert.equal(hits.length, 1)
  assert.ok(hits[0]!.old.includes('共计 3 项'))
  assert.equal(hits[0]!.severity, 'BLOCKER')
  const ok = mkBook([{ text: '主要有以下三项：\n一、规范；\n二、培训；\n三、共享。\n共计 3 项。' }])
  assert.deepEqual(checkArithmetic(ok), [])
})

// ------------------------------------------------------------ duplicate

test('duplicate: 跨段完全相同 ≥50 字 → suspected / MINOR，primary 在后出现处 + secondAnchor 指先出现处', () => {
  const shared = '地方文献的数字化整理需要统一著录规范，并在分类标引与主题标引之间建立稳定的联系，才能持续推进相关工作。这一段文字长度明显超过五十个字。'
  assert.ok(shared.length >= 50, `shared length ${shared.length}`)
  const bm = mkBook([
    { text: '前面的铺垫文字。' + shared + '结尾。' },
    { text: '另一段的开头。' + shared + '收束。' },
  ])
  const out = checkDuplicate(bm)
  assert.equal(out.length, 1)
  const f = out[0]!
  assert.equal(f.checkerId, 'duplicate')
  assert.equal(f.ruleId, 'C-DUPLICATE')
  assert.equal(f.category, 'duplicate')
  assert.equal(f.triage, 'suspected')
  assert.equal(f.severity, 'MINOR')
  assert.equal(f.blockId, 'ch01.b002') // 后出现处
  assert.equal(f.secondAnchor?.blockId, 'ch01.b001')
  assert.ok(f.old.length >= shared.length && f.old.includes(shared), `old=${f.old}`)
  assert.equal(f.secondAnchor?.exact, f.old) // 两处原文完全相同
  assert.deepEqual(f.secondAnchor, { blockId: 'ch01.b001', exact: f.old })
  assertFindingInvariants(bm, out)
})

test('duplicate: 相同片段 <50 字不报；单块内部重复不报', () => {
  const short = '这是一段只有三十来个字的重复片段，不够五十字阈值。'
  assert.ok(short.length < 50)
  const bm = mkBook([
    { text: '甲。' + short + '乙。' },
    { text: '丙。' + short + '丁。' },
    { text: short + short + short + short },
  ])
  const out = checkDuplicate(bm)
  // 第 3 块内部重复不算跨段；第 1/2 块的公共片段 <50 → 0 命中
  assert.equal(out.filter((f) => f.detail?.kind === 'exact').length, 0)
})

test('duplicate: SimHash 近似重复（句子顺序打乱、无 ≥50 字完全相同）→ suspected，detail.kind=simhash', () => {
  const sentences: string[] = []
  for (let i = 0; i < 20; i++) sentences.push('第' + i + '句讲述地方文献数字化整理的具体做法与经验')
  const a = sentences.join('，') + '。'
  const b = [...sentences].reverse().join('，') + '。'
  assert.ok(a.length >= 200, `len ${a.length}`)
  // 无 50 字以上的连续完全相同片段
  assert.equal(checkDuplicate(mkBook([{ text: a }, { text: b }])).filter((f) => f.detail?.kind === 'exact').length, 0)
  const out = checkDuplicate(mkBook([{ text: a }, { text: b }]))
  const sim = out.filter((f) => f.detail?.kind === 'simhash')
  assert.equal(sim.length, 1)
  assert.equal(sim[0]!.blockId, 'ch01.b002')
  assert.equal(sim[0]!.triage, 'suspected')
  assert.equal(sim[0]!.severity, 'MINOR')
  assert.equal(sim[0]!.secondAnchor?.blockId, 'ch01.b001')
  assert.equal(sim[0]!.old, b)
})

test('duplicate: 不同文本不误报；SimHash 工具函数确定性', () => {
  const a = '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥，这是一段没有重复的正文内容，用于检验查重器不会误报。' + '补充说明。'
  const b = '完全不同的另一段正文，讲述的是别的主题与别的观点，与上文没有任何五十字以上的雷同之处，因此不应被查重。'
  const bm = mkBook([{ text: a }, { text: b }])
  assert.deepEqual(checkDuplicate(bm), [])
  const sh = (s: string) => {
    const arr: string[] = []
    for (let i = 0; i + 13 <= s.length; i++) arr.push(s.slice(i, i + 13))
    return arr
  }
  const h1 = simhash64(sh(a + a))
  const h2 = simhash64(sh(a + a))
  assert.equal(h1, h2)
  assert.equal(hamming64(h1, h2), 0)
  assert.equal(typeof h1, 'bigint')
})

// ------------------------------------------------------------ refs

test('refs: parseRefEntry 解析 [M]/[J]/[D]/[EB/OL] 题录 → provenance 全 regex', () => {
  const m = parseRefEntry('[1] 陈思远. 地方文献资源建设研究[M]. 北京: 国家图书馆出版社, 2021.')
  assert.equal(m.id, 1)
  assert.deepEqual(m.authors, ['陈思远'])
  assert.equal(m.title, '地方文献资源建设研究')
  assert.equal(m.docType, 'M')
  assert.equal(m.place, '北京')
  assert.equal(m.publisher, '国家图书馆出版社')
  assert.equal(m.year, '2021')
  assert.equal(m.provenance, 'regex')

  const j = parseRefEntry('[2] 林若谷. 地方文献的类型体系与史料价值[J]. 图书情报工作, 2022, 66(3): 45-53.')
  assert.equal(j.docType, 'J')
  assert.equal(j.journal, '图书情报工作')
  assert.equal(j.year, '2022')
  assert.equal(j.volume, '66')
  assert.equal(j.issue, '3')
  assert.equal(j.pages, '45-53')
  assert.equal(j.provenance, 'regex')

  const d = parseRefEntry('[5] 赵一鸣. 地方文献知识图谱构建方法研究[D]. 武汉: 武汉大学, 2024.')
  assert.equal(d.docType, 'D')
  assert.equal(d.publisher, '武汉大学')
  assert.equal(d.year, '2024')

  const eb = parseRefEntry('[9] 中华古籍保护网. 地方文献目录[EB/OL]. (2024-05-01)[2024-06-01]. https://example.org/list.')
  assert.equal(eb.docType, 'EB/OL')
  assert.ok(eb.url?.startsWith('https://example.org/'), `url=${eb.url}`)
  // 所有字段来源均为 regex
  for (const v of Object.values(eb.fieldsProvenance ?? {})) assert.equal(v, 'regex')
})

test('refs: 引用编号越界（error / MAJOR）+ 条目未引用（hint）+ CitationAudit', () => {
  const bm = mkBook([
    { text: '正文引用[1]，又引用[2]，还引了[5]。' },
    { text: '[1] 张三. 题名一[M]. 北京: 出版社, 2020.', type: 'reference' },
    { text: '[2] 李四. 题名二[J]. 期刊, 2021, 3(2): 1-10.', type: 'reference' },
    { text: '[3] 王五. 题名三[M]. 上海: 出版社, 2019.', type: 'reference' },
  ])
  const { findings, audit } = runRefsAudit(bm)
  const oob = findings.filter((f) => f.ruleId === 'C-REF-CITE' && f.triage === 'error')
  assert.equal(oob.length, 1)
  assert.equal(oob[0]!.old, '[5]')
  assert.equal(oob[0]!.severity, 'MAJOR')
  assert.deepEqual(oob[0]!.detail?.missingIds, [5])
  const unc = findings.filter((f) => f.ruleId === 'C-REF-UNCITED')
  assert.equal(unc.length, 1)
  assert.equal(unc[0]!.old, '[3] 王五. 题名三[M]. 上海: 出版社, 2019.')
  assert.equal(unc[0]!.triage, 'hint')
  assert.deepEqual(audit.citedIds, [1, 2])
  assert.deepEqual(audit.missingRefs, [5])
  assert.deepEqual(audit.uncited, [3])
  assert.equal(audit.entries.length, 3)
  assertFindingInvariants(bm, findings)
})

test('refs: 引用配对反例——正文 [1]/[2] 都有对应条目 → 0 命中；未引用的不报缺失', () => {
  const bm = mkBook([
    { text: '正文引用[1]与[2]。' },
    { text: '[1] 张三. 题名一[M]. 北京: 出版社, 2020.', type: 'reference' },
    { text: '[2] 李四. 题名二[M]. 上海: 出版社, 2021.', type: 'reference' },
  ])
  const { findings, audit } = runRefsAudit(bm)
  assert.deepEqual(findings, [])
  assert.deepEqual(audit.missingRefs, [])
  assert.deepEqual(audit.uncited, [])
})

test('refs: 重复题录 → suspected / MINOR；轻量 GB/T 7714 偏差只给 hint/suspected，绝无 BLOCKER', () => {
  const bm = mkBook([
    { text: '正文引用[1]与[2]与[3]。' },
    { text: '[1] 张三. 题名一[M]. 北京: 出版社, 2020.', type: 'reference' },
    { text: '[2] 张三. 题名一[M]. 北京: 出版社, 2020.', type: 'reference' },
    { text: '[3] 李四 题名二 北京 出版社 2021', type: 'reference' },
  ])
  const { findings, audit } = runRefsAudit(bm)
  const dup = findings.filter((f) => f.ruleId === 'C-REF-DUP')
  assert.equal(dup.length, 1)
  assert.equal(dup[0]!.triage, 'suspected')
  assert.equal(dup[0]!.severity, 'MINOR')
  assert.equal(dup[0]!.blockId, 'ch01.b003')
  assert.equal(dup[0]!.secondAnchor?.blockId, 'ch01.b002')
  assert.equal(audit.duplicates.length, 1)
  const fmt = findings.filter((f) => f.ruleId === 'C-REF-FORMAT')
  assert.equal(fmt.length, 1)
  assert.equal(fmt[0]!.blockId, 'ch01.b004')
  assert.ok(fmt[0]!.triage === 'hint' || fmt[0]!.triage === 'suspected')
  assert.equal(fmt[0]!.severity, 'MINOR')
  assert.ok(fmt[0]!.message.includes('[M]') || fmt[0]!.message.includes('作者'))
  for (const f of findings) assert.notEqual(f.severity, 'BLOCKER')
  assertFindingInvariants(bm, findings)
})

test('refs: 自引集中度——同一第一作者 ≥40% 且 ≥2 条 → hint + ruleTag self_citation_concentration；<40% 不报', () => {
  // 5 条题录中 2 条同一第一作者 = 40% → 报
  const refs5 = [
    { text: '正文引用[1][2][3][4][5]。' },
    { text: '[1] 张三. 甲[M]. 北京: 出版社, 2020.', type: 'reference' },
    { text: '[2] 张三. 乙[M]. 北京: 出版社, 2021.', type: 'reference' },
    { text: '[3] 李四. 丙[M]. 北京: 出版社, 2020.', type: 'reference' },
    { text: '[4] 王五. 丁[M]. 北京: 出版社, 2020.', type: 'reference' },
    { text: '[5] 赵六. 戊[M]. 北京: 出版社, 2020.', type: 'reference' },
  ] as BlockSpec[]
  const bm5 = mkBook(refs5)
  const r5 = runRefsAudit(bm5)
  const self = r5.findings.filter((f) => f.ruleTag === 'self_citation_concentration')
  assert.equal(self.length, 1)
  assert.equal(self[0]!.triage, 'hint')
  assert.equal(self[0]!.severity, 'MINOR')
  assert.equal(r5.audit.selfCitationFlag, true)
  assert.ok(Math.abs(r5.audit.selfCitationRatio - 0.4) < 1e-9)

  // 5 条题录、第一作者全不同 → 最高占比 20% → 不报
  const bm1 = mkBook([
    { text: '正文引用[1][2][3][4][5]。' },
    { text: '[1] 张三. 甲[M]. 北京: 出版社, 2020.', type: 'reference' },
    { text: '[2] 李四. 乙[M]. 北京: 出版社, 2021.', type: 'reference' },
    { text: '[3] 王五. 丙[M]. 北京: 出版社, 2020.', type: 'reference' },
    { text: '[4] 赵六. 丁[M]. 北京: 出版社, 2020.', type: 'reference' },
    { text: '[5] 钱七. 戊[M]. 北京: 出版社, 2020.', type: 'reference' },
  ])
  const r1 = runRefsAudit(bm1)
  assert.equal(r1.findings.filter((f) => f.ruleTag === 'self_citation_concentration').length, 0)
  assert.equal(r1.audit.selfCitationFlag, false)

  // 给定本书作者名（张三）：bm5 中张三 2/5 = 40% → flag
  const rAuth = runRefsAudit(bm5, { authorNames: ['张三'] })
  assert.equal(rAuth.audit.selfCitationFlag, true)
  assert.equal(rAuth.findings.filter((f) => f.ruleTag === 'self_citation_concentration').length, 1)
})

test('refs: parseReferences 识别 reference 块；无 reference 块时回退识别题录样段落', () => {
  const bm = mkBook([{ text: '[1] 张三. 题名一[M]. 北京: 出版社, 2020.', type: 'reference' }])
  const anchors = parseReferences(bm)
  assert.equal(anchors.length, 1)
  assert.equal(anchors[0]!.blockId, 'ch01.b001')
  assert.equal(anchors[0]!.entry.id, 1)
  const bmFallback = mkBook([{ text: '[1] 张三. 题名一[M]. 北京: 出版社, 2020.' }])
  assert.equal(parseReferences(bmFallback).length, 1)
  // 调用方传入 refs（PARSE_REF 产物）时优先用传入
  const passed: RefEntry[] = [{ id: 1, raw: '张三. 题名一[M]. 北京: 出版社, 2020.', authors: ['张三'], title: '题名一', year: '2020', provenance: 'llm' }]
  const r = runRefsAudit(mkBook([{ text: '正文引用[1]。' }]), { refs: passed })
  assert.equal(r.audit.entries.length, 1)
  assert.deepEqual(r.audit.citedIds, [1])
})

// ------------------------------------------------------------ crosschapter

function mkLedger(): LedgerStore {
  return {
    terms: [
      {
        claimId: 'led-abc12345',
        kind: 'mechanical',
        stage: 'S2',
        text: '文献总数',
        normalized: '文献总数',
        blockId: 'ch01.b001',
        charStart: 4,
        charEnd: 7,
        occurrences: [{ blockId: 'ch02.b001', charStart: 4, charEnd: 7 }],
      },
    ],
    claims: [],
    crossRefs: [],
  }
}

test('crosschapter: ledger 跨章数字矛盾 → error / MAJOR / consistency / basisRef ledger:<claimId> / secondAnchor', () => {
  const bm = mkMultiBook([
    { title: '第一章', blocks: [{ text: '本书共 128 册。' }] },
    { title: '第二章', blocks: [{ text: '本书共 138 册。' }] },
  ])
  const out = checkCrossChapter(bm, mkLedger())
  assert.equal(out.length, 1)
  const f = out[0]!
  assert.equal(f.checkerId, 'crosschapter')
  assert.equal(f.ruleId, 'C-CROSSCHAPTER')
  assert.equal(f.category, 'consistency')
  assert.equal(f.triage, 'error')
  assert.equal(f.severity, 'MAJOR')
  assert.equal(f.confidence, 'certain')
  assert.equal(f.blockId, 'ch02.b001') // 后出现处（b）
  assert.equal(f.old, '138')
  assert.deepEqual(f.secondAnchor, { blockId: 'ch01.b001', exact: '128' })
  assert.equal(f.basisRef, 'ledger:led-abc12345')
  assertFindingInvariants(bm, out)
  // 调用方可定 severity
  const crit = checkCrossChapter(bm, mkLedger(), { severity: 'CRITICAL' })
  assert.equal(crit[0]!.severity, 'CRITICAL')
})

test('crosschapter: 取值一致不报；ledger 为空 / 未传不报不抛', () => {
  const bm = mkMultiBook([
    { title: '第一章', blocks: [{ text: '本书共 128 册。' }] },
    { title: '第二章', blocks: [{ text: '本书共 128 册。' }] },
  ])
  assert.deepEqual(checkCrossChapter(bm, mkLedger()), [])
  assert.deepEqual(checkCrossChapter(bm, undefined), [])
  assert.deepEqual(checkCrossChapter(bm, { terms: [], claims: [], crossRefs: [] }), [])
  assert.deepEqual(checkCrossChapter(bm, null), [])
})

// ------------------------------------------------------------ coverage-mech

test('coverage-mech: scannedBlocks / totalBlocks / scannedRatio / errors；100% 块扫描', () => {
  const bm = mkBook([{ text: '甲。' }, { text: '乙。' }, { text: '丙。', excluded: 'quote' }])
  const cov = runMechanicalCoverage(bm, [], [])
  assert.deepEqual(cov, { scannedBlocks: 3, totalBlocks: 3, scannedRatio: 1, errors: [], failedCheckers: [] })
  assert.equal(coverageComplete(cov), true)
  const partial = runMechanicalCoverage(bm, [], [{ checkerId: 'refs', message: 'boom' }], ['ch01.b001', 'ch01.b002'])
  assert.equal(partial.scannedBlocks, 2)
  assert.equal(partial.totalBlocks, 3)
  assert.ok(Math.abs(partial.scannedRatio - 2 / 3) < 1e-12)
  assert.deepEqual(partial.errors, [{ checkerId: 'refs', message: 'boom' }])
  assert.deepEqual(partial.failedCheckers, ['refs'])
  assert.equal(coverageComplete(partial), false)
  // M6：即使 scannedBlocks == totalBlocks，只要有检查器抛错（errors 非空）→ 不算覆盖完成
  const withError = runMechanicalCoverage(bm, [], [{ checkerId: 'numbering', message: 'x' }])
  assert.equal(withError.scannedBlocks, 3)
  assert.deepEqual(withError.failedCheckers, ['numbering'])
  assert.equal(coverageComplete(withError), false)
  const empty = runMechanicalCoverage(mkBook([]), [], [])
  assert.equal(empty.totalBlocks, 0)
  assert.equal(empty.scannedRatio, 1)
  assert.equal(coverageComplete(empty), true)
})

// ------------------------------------------------------------ runMechanical

test('runMechanical: 返回 MechResult 四字段；R-* 规则转 MechFinding（triage/severity/ruleTag）', () => {
  const bm = mkBook([
    { text: '他做为代表在会上发言。', type: 'paragraph' },
    { text: '这一做法广为人知。', type: 'paragraph' },
    { text: '引文里的做为不算', type: 'quote', excluded: 'quote' },
  ])
  const r = runMechanical(bm)
  assert.deepEqual(Object.keys(r).sort(), ['citationAudit', 'coverage', 'errors', 'findings'])
  const typo = r.findings.find((f) => f.ruleId === 'R-TYPO-PAIR')
  assert.ok(typo, 'typo finding present')
  assert.equal(typo!.checkerId, 'rules')
  assert.equal(typo!.blockId, 'ch01.b001')
  assert.equal(typo!.old, '做为')
  assert.equal(typo!.triage, 'error')
  assert.equal(typo!.severity, 'MINOR')
  assert.equal(typo!.newText, '作为')
  assert.equal(typo!.confidence, 'certain')
  // excluded 块不扫（引文里的「做为」不报）
  assert.equal(r.findings.some((f) => f.blockId === 'ch01.b003'), false)
  assert.deepEqual(r.errors, [])
  assert.equal(r.coverage.scannedBlocks, 3)
  assert.equal(r.coverage.totalBlocks, 3)
  assert.equal(r.coverage.scannedRatio, 1)
  assertFindingInvariants(bm, r.findings)
})

test('runMechanical: R-LEXICON-BANNED → triage hint + ruleTag banned_word_legit_quote（只提示）', () => {
  const bm = mkBook([{ text: '这项工作需要进行深入研究。' }])
  const r = runMechanical(bm)
  const banned = r.findings.find((f) => f.ruleId === 'R-LEXICON-BANNED')
  assert.ok(banned, 'banned word finding present')
  assert.equal(banned!.triage, 'hint')
  assert.equal(banned!.severity, 'MINOR')
  assert.equal(banned!.ruleTag, 'banned_word_legit_quote')
})

test('runMechanical: 汇总多检查器结果（numbering + arithmetic + duplicate + refs + crosschapter + rules）', () => {
  const shared = '这是一段长度超过五十个字并且会重复出现的文字，用来检验查重器在 runMechanical 汇总时能够产出 C-DUPLICATE 这条 finding。'
  const bm = mkMultiBook([
    { title: '第一章', blocks: [{ text: '第一章 绪论', type: 'heading', headingLevel: 1 }, { text: '图 1-1 框架', type: 'figure_caption' }, { text: '3 加 5 等于 9。' }, { text: '本书共 128 册。' }] },
    { title: '第二章', blocks: [{ text: '第二章 方法', type: 'heading', headingLevel: 1 }, { text: '图 1-3 跳号图', type: 'figure_caption' }, { text: '表 2-1 数据表', type: 'figure_caption' }, { text: '如表 9-9 所示。' }, { text: shared + '一。' }, { text: shared + '二。' }, { text: '本书共 138 册。' }] },
  ])
  const ledgerSummary: LedgerStore = {
    terms: [
      {
        claimId: 'led-sum0001',
        kind: 'mechanical',
        stage: 'S2',
        text: '文献总数',
        normalized: '文献总数',
        blockId: 'ch01.b004',
        charStart: 4,
        charEnd: 7,
        occurrences: [{ blockId: 'ch02.b007', charStart: 4, charEnd: 7 }],
      },
    ],
    claims: [],
    crossRefs: [],
  }
  const r = runMechanical(bm, { ledger: ledgerSummary })
  assert.equal(r.findings.filter((f) => f.ruleId === 'C-CROSSCHAPTER').length, 1)
  assert.equal(r.findings.find((f) => f.ruleId === 'C-CROSSCHAPTER')!.basisRef, 'ledger:led-sum0001')
  const ids = new Set(r.findings.map((f) => f.checkerId))
  assert.ok(ids.has('numbering'))
  assert.ok(ids.has('arithmetic'))
  assert.ok(ids.has('duplicate'))
  assert.ok(ids.has('crosschapter'))
  assert.ok(r.findings.some((f) => f.ruleId === 'C-NUMBERING'))
  assert.ok(r.findings.some((f) => f.ruleId === 'C-CROSSREF'))
  assert.ok(r.findings.some((f) => f.ruleId === 'C-ARITHMETIC' && f.severity === 'BLOCKER'))
  assert.ok(r.findings.some((f) => f.ruleId === 'C-DUPLICATE' && f.triage === 'suspected'))
  assert.ok(r.findings.some((f) => f.ruleId === 'C-CROSSCHAPTER'))
  assert.deepEqual(r.errors, [])
  assert.equal(r.coverage.scannedBlocks, bm.blocks.length)
  assert.equal(r.coverage.totalBlocks, bm.blocks.length)
  assertFindingInvariants(bm, r.findings)
})

test('runMechanical: 单检查器抛错 → errors 记录且其它检查器仍运行；coverage 记 failedCheckers 且 coverageComplete=false', () => {
  const bm = mkBook([{ text: '3 加 5 等于 9。' }, { text: '他做为代表。' }])
  const r = runMechanical(bm, {
    overrides: {
      numbering: () => {
        throw new Error('boom-numbering')
      },
    },
  })
  assert.equal(r.errors.length, 1)
  assert.equal(r.errors[0]!.checkerId, 'numbering')
  assert.ok(r.errors[0]!.message.includes('boom-numbering'))
  // 其它检查器照常工作：arithmetic 命中、rules 命中
  assert.ok(r.findings.some((f) => f.ruleId === 'C-ARITHMETIC' && f.severity === 'BLOCKER'))
  assert.ok(r.findings.some((f) => f.ruleId === 'R-TYPO-PAIR'))
  assert.equal(r.coverage.scannedBlocks, r.coverage.totalBlocks)
  assert.equal(r.coverage.errors.length, 1)
  // M6：failedCheckers 记下抛错的检查器；有失败就不算覆盖完成（本次运行标「未完成」）
  assert.deepEqual((r.coverage as { failedCheckers?: string[] }).failedCheckers, ['numbering'])
  assert.equal(coverageComplete(r.coverage), false)
  // 无错误时 failedCheckers 为空、coverageComplete 为 true
  const okRun = runMechanical(bm)
  assert.deepEqual((okRun.coverage as { failedCheckers?: string[] }).failedCheckers, [])
  assert.equal(coverageComplete(okRun.coverage), true)
  // refs 抛错 → citationAudit 兜底为空、errors 记录，其余照常
  const r2 = runMechanical(bm, {
    overrides: {
      refs: () => {
        throw new Error('boom-refs')
      },
    },
  })
  assert.equal(r2.errors.length, 1)
  assert.equal(r2.errors[0]!.checkerId, 'refs')
  assert.deepEqual(r2.citationAudit, { entries: [], citedIds: [], missingRefs: [], uncited: [], duplicates: [], selfCitationRatio: 0, selfCitationFlag: false })
  assert.ok(r2.findings.some((f) => f.ruleId === 'C-ARITHMETIC'))
  assert.deepEqual((r2.coverage as { failedCheckers?: string[] }).failedCheckers, ['refs'])
  assert.equal(coverageComplete(r2.coverage), false)
})

test('runMechanical: 确定性——同输入两次运行 JSON 逐字节相同', () => {
  const bm = mkBook([
    { text: '他做为代表，3 加 5 等于 9，见图 9-9。' },
    { text: '图 1-1 框架', type: 'figure_caption' },
    { text: '[1] 张三. 题名一[M]. 北京: 出版社, 2020.', type: 'reference' },
  ])
  const a = JSON.stringify(runMechanical(bm, { ledger: mkLedger() }))
  const b = JSON.stringify(runMechanical(bm, { ledger: mkLedger() }))
  assert.equal(a, b)
})

test('runMechanical: 空书（0 块）→ 空 findings、coverage ratio 1、无 errors', () => {
  const bm = mkBook([])
  const r = runMechanical(bm)
  assert.deepEqual(r.findings, [])
  assert.equal(r.coverage.totalBlocks, 0)
  assert.equal(r.coverage.scannedBlocks, 0)
  assert.equal(r.coverage.scannedRatio, 1)
  assert.deepEqual(r.errors, [])
  assert.deepEqual(r.citationAudit, { entries: [], citedIds: [], missingRefs: [], uncited: [], duplicates: [], selfCitationRatio: 0, selfCitationFlag: false })
})

test('finalizeFindings: 去重 + 排序（块序 → charStart）；过滤 old 与 slice 不一致的脏 finding', () => {
  const bm = mkBook([{ text: '甲乙丙丁戊。' }, { text: '己庚辛壬癸。' }])
  const mk = (over: Partial<MechFinding>): MechFinding => ({
    checkerId: 'rules',
    ruleId: 'R-TYPO-PAIR',
    blockId: 'ch01.b002',
    charStart: 0,
    charEnd: 2,
    old: '己庚',
    message: 'm',
    category: 'typo',
    severity: 'MINOR',
    triage: 'error',
    confidence: 'certain',
    ...over,
  })
  const out = finalizeFindings(bm, [
    mk({ blockId: 'ch01.b002', charStart: 0, charEnd: 2, old: '己庚' }),
    mk({ blockId: 'ch01.b001', charStart: 2, charEnd: 4, old: '丙丁' }),
    mk({ blockId: 'ch01.b001', charStart: 2, charEnd: 4, old: '丙丁' }), // 重复 → 去重
    mk({ blockId: 'ch01.b001', charStart: 0, charEnd: 2, old: '错字' }), // old !== slice → 丢
  ])
  assert.equal(out.length, 2)
  assert.equal(out[0]!.blockId, 'ch01.b001')
  assert.equal(out[0]!.charStart, 2)
  assert.equal(out[1]!.blockId, 'ch01.b002')
})

test('checkNumberingAll: 返回 C-NUMBERING 与 C-CROSSREF 两类 finding（合并入口）', () => {
  const bm = mkBook([
    { text: '图 1-1 甲', type: 'figure_caption' },
    { text: '图 1-3 丙', type: 'figure_caption' },
    { text: '见图 1-9。' },
  ])
  const out = checkNumberingAll(bm)
  assert.ok(out.some((f) => f.ruleId === 'C-NUMBERING'))
  assert.ok(out.some((f) => f.ruleId === 'C-CROSSREF'))
})

// ============================================================ 复验回归（rev-b2-02 FAIL 缺陷 D1/D2/M1–M7 + 性能）

test('D1: 三级数字标题（1.1.1 / 1.1.2）按「同父」分组检查，互相不判重复；「见 1.1.1 节」不判落空', () => {
  const bm = mkBook([
    { text: '第一章 绪论', type: 'heading', headingLevel: 1 },
    { text: '1.1 研究背景', type: 'heading', headingLevel: 2 },
    { text: '1.1.1 国内研究现状', type: 'heading', headingLevel: 3 },
    { text: '1.1.2 国外研究现状', type: 'heading', headingLevel: 3 },
    { text: '1.2 研究意义', type: 'heading', headingLevel: 2 },
    { text: '1.2.1 主要内容', type: 'heading', headingLevel: 3 },
    { text: '1.3 研究方法', type: 'heading', headingLevel: 2 },
    { text: '如 1.1.1 节所述，另见 1.1.2 节与 1.2.1 节。' },
  ])
  assert.deepEqual(checkNumbering(bm), []) // 0 条误报
  assert.deepEqual(checkCrossrefs(bm), []) // 1.1.1 节 是存在的目标
})

test('D1 正例: 三级号跳号（1.1.1 → 1.1.3）报 C-NUMBERING；不同父的三级号（1.1.1 后 1.2.1）不互比', () => {
  const bm = mkBook([
    { text: '第一章 绪论', type: 'heading', headingLevel: 1 },
    { text: '1.1 研究背景', type: 'heading', headingLevel: 2 },
    { text: '1.1.1 国内研究现状', type: 'heading', headingLevel: 3 },
    { text: '1.1.3 国外研究现状', type: 'heading', headingLevel: 3 },
  ])
  const out = checkNumbering(bm)
  assert.equal(out.length, 1)
  assert.equal(out[0]!.old, '1.1.3')
  assert.equal(out[0]!.detail?.depth, 3)
  assert.equal(out[0]!.detail?.parent, '1.1')
  assert.ok(out[0]!.message.includes('1.1.2'))
  assertFindingInvariants(bm, out)

  // 1.2.1 在 1.1.1 / 1.1.2 之后出现：不同父 → 各自从 1 起，不报
  const ok = mkBook([
    { text: '第一章 绪论', type: 'heading', headingLevel: 1 },
    { text: '1.1 研究背景', type: 'heading', headingLevel: 2 },
    { text: '1.1.1 国内研究现状', type: 'heading', headingLevel: 3 },
    { text: '1.1.2 国外研究现状', type: 'heading', headingLevel: 3 },
    { text: '1.2 研究意义', type: 'heading', headingLevel: 2 },
    { text: '1.2.1 主要内容', type: 'heading', headingLevel: 3 },
  ])
  assert.deepEqual(checkNumbering(ok), [])
})

test('D1 正例: 「见 1.1.2 节」指向不存在的三级节号 → C-CROSSREF；「见 1.1.1 节」不报', () => {
  const bm = mkBook([
    { text: '第一章 绪论', type: 'heading', headingLevel: 1 },
    { text: '1.1 研究背景', type: 'heading', headingLevel: 2 },
    { text: '1.1.1 国内研究现状', type: 'heading', headingLevel: 3 },
    { text: '见 1.1.2 节，又见 1.1.1 节。' },
  ])
  const out = checkCrossrefs(bm)
  assert.equal(out.length, 1)
  assert.equal(out[0]!.old, '见 1.1.2 节')
  assert.ok(out[0]!.message.includes('1.1.2 节'))
})

test('D2: 「共计 3 项，一、…二、…三、…」（逗号列举）不误报；5 条 4 列举才报；量词不一致（12 章 vs 四部分）不报', () => {
  const ok3 = mkBook([{ text: '本次评估共计 3 项，一、查全率；二、查准率；三、响应时间。' }])
  assert.deepEqual(checkArithmetic(ok3), [])

  const ok5 = mkBook([{ text: '本规定共计 5 条：一、总则；二、术语；三、格式；四、引用；五、附则。' }])
  assert.deepEqual(checkArithmetic(ok5), [])

  const unitMismatch = mkBook([{ text: '全书共计 12 章，分为四部分：一、总论；二、理论；三、技术；四、展望。' }])
  assert.deepEqual(checkArithmetic(unitMismatch), [])

  const bad = mkBook([{ text: '本规定共计 5 条，一、总则；二、术语；三、格式；四、附则。' }])
  const hits = checkArithmetic(bad)
  assert.equal(hits.length, 1)
  assert.equal(hits[0]!.severity, 'BLOCKER')
  assert.ok(hits[0]!.old.includes('共计 5 条'))
  assert.ok(hits[0]!.message.includes('4 项'))

  // 顿号 / 括号列举也认首项
  const paren = mkBook([{ text: '评估共计 3 项（一、查全率；二、查准率；三、响应时间）。' }])
  assert.deepEqual(checkArithmetic(paren), [])
  const dunhao = mkBook([{ text: '评估共计 3 项：一、查全率、二、查准率、三、响应时间。' }])
  assert.deepEqual(checkArithmetic(dunhao), [])
  // 不连号 / 只数到 2 的句子不判
  const notSeq = mkBook([{ text: '评估共计 3 项，一、甲；三、乙。' }])
  assert.deepEqual(checkArithmetic(notSeq), [])
})

test('M1: 短正文段「图 1-2 给出了三种类型的划分标准」不被当题注；「图 1-2 标题」/figure_caption 仍是题注', () => {
  assert.equal(parseCaption({ text: '图 1-2 给出了三种类型的划分标准', type: 'paragraph' }), null)
  assert.equal(parseCaption({ text: '表 1-2 给出了三种类型的划分标准', type: 'paragraph' }), null)
  assert.equal(parseCaption({ text: '图 1-2 显示了各章的分布情况', type: 'paragraph' }), null)
  const cap = parseCaption({ text: '图 1-2 三种类型的划分标准', type: 'paragraph' })
  assert.equal(cap?.token, '图 1-2')
  assert.equal(parseCaption({ text: '图 1-2：三种类型的划分标准', type: 'paragraph' })?.token, '图 1-2')
  // figure_caption 块（解析器已判定是题注）即使尾随谓语也认
  assert.equal(parseCaption({ text: '图 1-2 给出了三种类型的划分标准', type: 'figure_caption' })?.token, '图 1-2')
})

test('M2: 「见」无词边界不算参见（常见图 1-9 / 所见 图 1-9 / 据我们所见图 1-9）；真正的「见图 1-9」照报', () => {
  const bm = mkBook([
    { text: '图 1-1 示意', type: 'figure_caption' },
    { text: '这种写法常见图 1-9 的样式，所见 图 1-9 并不相同，据我们所见图 1-9 也未必一致。' },
  ])
  assert.deepEqual(checkCrossrefs(bm), [])
  const bm2 = mkBook([
    { text: '图 1-1 示意', type: 'figure_caption' },
    { text: '请见图 1-9 与（见图 1-8）。' },
  ])
  const hits = checkCrossrefs(bm2)
  assert.deepEqual(hits.map((f) => f.old), ['见图 1-9', '见图 1-8'])
})

test('M3: 近似词只在紧贴数字时跳过整句——「3 加 5 等于 9，多数读者会认同」照报；「约 3」「10 余」「不足 5」不报', () => {
  const bad = mkBook([{ text: '3 加 5 等于 9，多数读者会认同。' }])
  const hits = checkArithmetic(bad)
  assert.equal(hits.length, 1)
  assert.equal(hits[0]!.old, '3 加 5 等于 9')
  assert.equal(hits[0]!.severity, 'BLOCKER')

  for (const text of ['约有 3 加 5 等于 9 的说法。', '10 余 3 加 5 等于 9。', '不足 5 加 3 等于 9。', '3 加 5 等于 9 左右。', '将近 3 加 5 等于 9。']) {
    assert.deepEqual(checkArithmetic(mkBook([{ text }])), [], text)
  }
})

test('M4: 符号算式排除年份区间 / ISBN / 「第 N-M」编号语境；正常减法照报', () => {
  for (const text of ['2019-2020 = 2 年间的情况。', 'ISBN 978-7-101 = 1 的条目。', '第 12-15 = 3 页。']) {
    assert.deepEqual(checkArithmetic(mkBook([{ text }])), [], text)
  }
  const bad = mkBook([{ text: '9 - 3 = 5，算错了。' }])
  const hits = checkArithmetic(bad)
  assert.equal(hits.length, 1)
  assert.equal(hits[0]!.old, '9 - 3 = 5')
  assert.deepEqual(checkArithmetic(mkBook([{ text: '10 - 3 = 7 是对的。' }])), [])
  assert.deepEqual(checkArithmetic(mkBook([{ text: '2 × 3 = 6。' }])), [])
})

test('M5: duplicate 同一后出现块的多对命中聚合去重（同区间只留一条，取最早 a）；secondAnchor.exact === old', () => {
  const shared = '地方文献的数字化整理需要统一著录规范，并在分类标引与主题标引之间建立稳定的联系，才能持续推进相关工作。这一段文字长度明显超过五十个字。'
  assert.ok(shared.length >= 50)
  const bm = mkBook([
    { text: '甲段：' + shared },
    { text: '乙段：' + shared },
    { text: '丙段：' + shared },
  ])
  const out = checkDuplicate(bm)
  const exact = out.filter((f) => f.detail?.kind === 'exact')
  // b=ch01.b002 与 a=ch01.b001 一对；b=ch01.b003 对 a=b001/b002 两对同区间 → 只留一条（取最早 a=ch01.b001）
  assert.equal(exact.length, 2, JSON.stringify(exact.map((f) => [f.blockId, f.secondAnchor?.blockId])))
  for (const f of exact) {
    assert.equal(f.secondAnchor?.exact, f.old) // bm 原文 slice，空白归一差异不再导致不等
    assert.equal(f.secondAnchor?.blockId, 'ch01.b001')
  }
  assert.deepEqual(exact.map((f) => f.blockId), ['ch01.b002', 'ch01.b003'])
})

test('M5: 空白差异场景 secondAnchor.exact 取 bm 原文 slice（空白归一后匹配，exact 仍是原文）', () => {
  const a = '甲'.repeat(5) + '地方文献的数字化整理需要统一著录规范并在分类标引与主题标引之间建立稳定的联系才能持续推进相关工作这一段文字长度明显超过五十个字' + '乙'.repeat(5)
  const b = '丙'.repeat(5) + '地方文献的数字化整理需要统一著录规范 并在分类标引与主题标引之间建立稳定的联系 才能持续推进相关工作这一段文字长度明显超过五十个字' + '丁'.repeat(5)
  const bm = mkBook([{ text: a }, { text: b }])
  const out = checkDuplicate(bm).filter((f) => f.detail?.kind === 'exact')
  assert.equal(out.length, 1)
  const f = out[0]!
  assert.equal(f.blockId, 'ch01.b002')
  const sb = blockOf(bm, f.secondAnchor!.blockId)
  assert.equal(f.secondAnchor!.exact, sb.text.slice(f.detail!.firstCharStart as number, f.detail!.firstCharEnd as number)) // 原文 slice
  assert.equal(f.old, b.slice(f.charStart, f.charEnd))
  assert.notEqual(f.secondAnchor!.exact, f.old) // 原文空白不同 → 两者可不同，但都合法
  assert.equal(f.detail?.rawEquals, false)
})

test('M7: 数学区间 [1,2] 不当引用越界；正文引用 [3] 照报', () => {
  const bm = mkBook([
    { text: '取值区间 [1,2] 内，x ∈ [1,2]，另有矩阵 [[1,2],[3,4]]。正文引用[1]与[3]。' },
    { text: '[1] 张三. 题名一[M]. 北京: 出版社, 2020.', type: 'reference' },
  ])
  const { findings, audit } = runRefsAudit(bm)
  const oob = findings.filter((f) => f.ruleId === 'C-REF-CITE' && f.triage === 'error')
  assert.equal(oob.length, 1)
  assert.equal(oob[0]!.old, '[3]')
  assert.deepEqual(audit.missingRefs, [3])
  assert.deepEqual(audit.citedIds, [1])
})

test('性能: 30 万字全书 duplicate < 2s（倒排索引只比较共享 shingle 的候选块对）', () => {
  const para: string[] = []
  let len = 0
  const tpl = '讲述地方文献数字化整理的具体做法与经验总结，涉及著录规范、分类标引、主题词表、元数据方案与长期保存等内容，需要结合本地实际加以把握。'
  for (let i = 0; len < 300000; i++) {
    // 每段在模板里每 14 字插一个随 i 变化的汉字 → 各段互不相同（避免「整本近似同一段」的病理语料），模拟正常书稿
    let t = '第' + i + '段'
    for (let k = 0; k < tpl.length; k++) {
      t += tpl[k]!
      if (k % 14 === 13) t += String.fromCharCode(0x4e00 + ((i * 37 + k) % 5000))
    }
    para.push(t)
    len += t.length
  }
  // 插入一处 40+ 字的跨段完全相同片段（在两处出现）
  const shared = '这段文字会原样出现在两处，用来检验倒排索引仍然能在三十万字的全书里找到跨段完全相同的重复片段并给出正确结果。'
  assert.ok(shared.length >= 50, `shared len ${shared.length}`)
  para[10] = para[10]! + shared
  para[2500] = shared + para[2500]!
  const blocks: BookBlock[] = para.map((t, i) => ({
    blockId: 'ch01.b' + String(i + 1).padStart(4, '0'),
    chapterId: 'ch01',
    type: 'paragraph',
    text: t,
    bookStart: 0,
    bookEnd: t.length,
  }))
  const bm: BookMap = {
    schemaVersion: SCHEMA_VERSION, source: 'md', sourcePath: '/synthetic/big.md', sourceSha256: '0'.repeat(64),
    bookId: 'big', title: '大会本', chapters: [{ chapterId: 'ch01', title: '第一章', blockIds: blocks.map((b) => b.blockId), charCount: len }],
    blocks, notes: [],
  }
  const t0 = performance.now()
  const out = checkDuplicate(bm)
  const dt = performance.now() - t0
  assert.ok(dt < 2000, `duplicate on 300k chars took ${dt.toFixed(0)}ms (target <2000ms)`)
  const exact = out.filter((f) => f.detail?.kind === 'exact')
  assert.equal(exact.length, 1) // 只有共享片段这一处（后出现块 = 索引 2500 的块），不产生病理性的海量命中
  assert.equal(exact[0]!.old, shared)
  assert.equal(exact[0]!.blockId, blocks[2500]!.blockId)
  assert.equal(exact[0]!.secondAnchor?.blockId, blocks[10]!.blockId)
})
