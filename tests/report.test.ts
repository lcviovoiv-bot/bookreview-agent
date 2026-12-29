/**
 * tests/report.test.ts —— B4-02 报告层验收测试（node:test + node:assert）。
 *
 * 覆盖：
 *  - labels：§8B.5 单一映射表逐项；INTERNAL_ENUM_RE / findInternalEnums；禁语检测；
 *  - verdict：四档边界 + 置信三档边界（未修口径：open/stale 才未修；adopted/dismissed/edited 已处理）；
 *  - roadmap：A/B/C 三桶、BLOCKER+CRITICAL 100% 覆盖、S/M/L 工作量、章序排序；
 *  - authorNote：MINOR 及以上非空 100%、无内部术语、≤120 字；sanitizeAuthorNote；
 *  - renderReport：§1–§12 齐全、§0 前置段 + §7A 子节不编号为 13、
 *    正文（除 §12 内部小节）0 内部枚举、全文 0 禁语、作者问题清单 ≤15 且可追溯、
 *    条目 commentId 全部可解析回 doc.comments、确定性（sha256 两次相同）；
 *  - renderReportHtml：单文件、内联 CSS、0 外链（http/https/外链 script/link）、含目录锚点；
 *  - export：review_letter / author_list / author_report / errata CSV 行数；author_report 去 §12 内部账。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

import type { ReviewComment, ReviewDocument, Severity, Triage, VerdictConfidence, VerdictLevel } from '../src/contracts.ts'
import { SCHEMA_VERSION } from '../src/contracts.ts'
import { FORBIDDEN_ASSERTIONS, INTERNAL_TERMS } from '../src/config/constants.ts'
import type { ReportContext } from '../src/report/types.ts'
import {
  AUTHOR_ORIGIN_LABEL,
  AUTHOR_SEVERITY_LABEL,
  AUTHOR_TRIAGE_LABEL,
  EDITOR_ORIGIN_LABEL,
  EDITOR_SEVERITY_LABEL,
  EDITOR_TRIAGE_LABEL,
  INTERNAL_ENUM_RE,
  authorLabel,
  authorOrigin,
  authorTriage,
  editorLabel,
  editorOrigin,
  editorTriage,
  findForbiddenAssertions,
  findInternalEnums,
  hasForbiddenAssertion,
  hasInternalEnum,
} from '../src/report/labels.ts'
import { computeVerdict, renderVerdictBlock, unprocessedCounts, VERDICT_CONFIDENCES, VERDICT_LEVELS } from '../src/report/verdict.ts'
import { buildRoadmap, bucketOf, workloadOf } from '../src/report/roadmap.ts'
import { ensureAuthorNote, isAuthorNoteValid, sanitizeAuthorNote, containsInternalTerm, AUTHOR_NOTE_MAX } from '../src/report/author-note.ts'
import {
  AUTHOR_LIST_LIMIT,
  REPORT_SECTIONS,
  auditReportText,
  listReportSections,
  renderAuthorListMarkdown,
  renderAuthorReport,
  renderReport,
  selectAuthorList,
} from '../src/report/render-md.ts'
import { renderReportHtml, reportTableOfContents } from '../src/report/render-html.ts'
import {
  ERRATA_HEADER,
  exportReport,
  exportReportFile,
  exportReportFiles,
  exportFileName,
  errataComments,
  errataCsv,
  parseCsv,
  renderReviewLetter,
} from '../src/report/export.ts'

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex')

// ---------------------------------------------------------------- 构造夹具

let seq = 0

interface Mk {
  commentId?: string
  origin?: ReviewComment['origin']
  lane?: ReviewComment['lane']
  triage?: Triage
  severity?: Severity
  category?: string
  confidence?: ReviewComment['confidence']
  summary?: string
  bodyMarkdown?: string
  blockId?: string
  charStart?: number
  charEnd?: number
  exact?: string
  suggestedEdit?: ReviewComment['suggestedEdit']
  advice?: string | null
  actionPolicy?: ReviewComment['actionPolicy']
  confirmState?: ReviewComment['confirmState']
  editorState?: ReviewComment['editorState']
  authorNote?: string | null
  ruleTag?: string
  basis?: ReviewComment['basis']
  source?: ReviewComment['source']
}

function mk(partial: Mk = {}): ReviewComment {
  seq += 1
  const id = partial.commentId ?? `c-001-${String(seq).padStart(8, '0')}`
  const exact = partial.exact ?? '示例原文'
  return {
    commentId: id,
    origin: partial.origin ?? 'rule',
    lane: partial.lane ?? 'proofreading',
    triage: partial.triage ?? 'error',
    severity: partial.severity ?? 'MINOR',
    category: partial.category ?? 'typo',
    confidence: partial.confidence ?? 'certain',
    summary: partial.summary ?? '示例事项',
    bodyMarkdown: partial.bodyMarkdown ?? '示例正文说明。',
    location: {
      book: {
        chapterId: 'ch01',
        blockId: partial.blockId ?? 'ch01.b001',
        charStart: partial.charStart ?? 0,
        charEnd: partial.charEnd ?? exact.length,
        quoteSelector: { exact, prefix: '', suffix: '' },
      },
    },
    evidence: [{ claim: '示例依据', support: exact }],
    basis: partial.basis ?? {},
    suggestedEdit: partial.suggestedEdit === undefined ? { kind: 'replace', text: '更正文本' } : partial.suggestedEdit,
    advice: partial.advice ?? null,
    actionPolicy: partial.actionPolicy ?? 'auto',
    confirmState: partial.confirmState,
    editorState: partial.editorState ?? 'open',
    severityOverride: null,
    severityOverrideReason: null,
    authorNote: partial.authorNote === undefined ? null : partial.authorNote,
    relatedCommentIds: [],
    source: partial.source ?? { passes: 1, agreed: 1, channel: 'proof' },
    ruleTag: partial.ruleTag,
  }
}

function statsOf(comments: ReviewComment[]) {
  const byTriage = { error: 0, suspected: 0, hint: 0, risk: 0 } as Record<Triage, number>
  const bySeverity = { BLOCKER: 0, CRITICAL: 0, MAJOR: 0, MINOR: 0, SUGGESTION: 0 } as Record<Severity, number>
  const byPolicy = { auto: 0, confirm: 0, advice: 0, risk: 0 } as Record<'auto' | 'confirm' | 'advice' | 'risk', number>
  for (const c of comments) {
    byTriage[c.triage] += 1
    bySeverity[c.severity] += 1
    byPolicy[c.actionPolicy] += 1
  }
  return { total: comments.length, byTriage, bySeverity, byPolicy }
}

function mkDoc(comments: ReviewComment[]): ReviewDocument {
  return {
    schemaVersion: SCHEMA_VERSION,
    bookId: 'book-demo-0001',
    bookTitle: '示例书稿：面向编辑的审读测试稿',
    asOf: '2026-12-18',
    dataAsOf: '2026-12-10',
    staleAtReview: false,
    asOfStale: false,
    verdict: computeVerdict({ comments }),
    comments,
    stats: statsOf(comments),
  }
}

/**
 * 主夹具：含全部 triage / severity / origin / actionPolicy 组合。
 *  - rule auto（错别字 MINOR，带替换文本 → errata 行）
 *  - mechanical BLOCKER（算式错，带替换文本 → errata 行）
 *  - rule_k pending（知识库比对候选，triage suspected / MAJOR / confirm / pending）
 *  - 长尾候选（origin model，actionPolicy confirm，suspected / MINOR）
 *  - advice（C 类：hint / SUGGESTION，无替换文本、有 advice）
 *  - risk（actionPolicy risk / triage risk）
 *  - hint 行（ruleTag banned_word_legit_quote，origin rule_k，triage hint）
 *  - model error CRITICAL multi_pass（多路审校）
 *  - edited（人工改（未确认））
 *  - dismissed（已判不修改）
 *  - stale（锚点失效，算未处理）
 *  - 超过 15 条作者清单的额外条目（MINOR / SUGGESTION 若干）
 */
function buildMainDoc(): ReviewDocument {
  const comments: ReviewComment[] = []
  // 1) A 类 rule auto
  comments.push(mk({
    commentId: 'c-001-aaaa0001', origin: 'rule', lane: 'proofreading', triage: 'error', severity: 'MINOR',
    category: 'typo', confidence: 'certain', summary: '「做为」应为「作为」', blockId: 'ch01.b001',
    charStart: 2, charEnd: 4, exact: '做为', suggestedEdit: { kind: 'replace', text: '作为' },
    actionPolicy: 'auto', editorState: 'open', authorNote: '',
  }))
  // 2) mechanical BLOCKER（算式）
  comments.push(mk({
    commentId: 'c-001-bbbb0002', origin: 'mechanical', lane: 'proofreading', triage: 'error', severity: 'BLOCKER',
    category: 'arithmetic', confidence: 'certain', summary: '算式「12 + 30 = 45」有误', blockId: 'ch02.b004',
    charStart: 0, charEnd: 13, exact: '12 + 30 = 45', suggestedEdit: { kind: 'replace', text: '12 + 30 = 42' },
    actionPolicy: 'auto', editorState: 'open', authorNote: '',
  }))
  // 3) rule_k pending（知识库比对）
  comments.push(mk({
    commentId: 'c-003-cccc0003', origin: 'rule_k', lane: 'review', triage: 'suspected', severity: 'MAJOR',
    category: 'compliance', confidence: 'certain', summary: '法规名称与收录文号不一致，待确认', blockId: 'ch03.b002',
    charStart: 0, charEnd: 12, exact: '《示例法规》第十条', suggestedEdit: { kind: 'replace', text: '《示例法规》（2024 年修订）第十条' },
    actionPolicy: 'confirm', confirmState: 'pending', editorState: 'open', authorNote: '',
    basis: { pack: { packId: 'M-K3', packVersion: '2026.12', entryId: 'law-001', refText: '示例法规 第十条', effectiveFrom: '2026-01-01', packBuiltAt: '2026-12-01', supersedes: null } },
    source: { passes: 1, agreed: 1, channel: 'C7' },
  }))
  // 4) 长尾候选（PROOF_BOOK → confirm / pending）
  comments.push(mk({
    commentId: 'c-004-dddd0004', origin: 'model', lane: 'proofreading', triage: 'suspected', severity: 'MINOR',
    category: 'typo', confidence: 'single_pass', summary: '疑似搭配不当：提高…力度', blockId: 'ch04.b001',
    charStart: 3, charEnd: 7, exact: '提高力度', suggestedEdit: { kind: 'replace', text: '加大力度' },
    actionPolicy: 'confirm', confirmState: 'pending', editorState: 'open', authorNote: null,
    source: { passes: 1, agreed: 1, channel: 'proof' },
  }))
  // 5) advice（C 类）
  comments.push(mk({
    commentId: 'c-005-eeee0005', origin: 'model', lane: 'review', triage: 'hint', severity: 'SUGGESTION',
    category: 'style', confidence: 'single_pass', summary: '本段可压缩，避免重复交代背景', blockId: 'ch05.b003',
    charStart: 0, charEnd: 8, exact: '如前所述背景', suggestedEdit: null, advice: '建议删去与第二章重复的背景交代',
    actionPolicy: 'advice', editorState: 'open', authorNote: null,
    source: { passes: 1, agreed: 1, channel: 'C1' },
  }))
  // 6) risk 待核
  comments.push(mk({
    commentId: 'c-006-ffff0006', origin: 'model', lane: 'review', triage: 'risk', severity: 'SUGGESTION',
    category: 'compliance', confidence: 'human', summary: '涉及时政表述，需人工核对最新提法', blockId: 'ch06.b001',
    charStart: 0, charEnd: 10, exact: '有关时政表述片段', suggestedEdit: null, advice: '只列待核清单，请编辑人工核对',
    actionPolicy: 'risk', editorState: 'open', authorNote: null,
    source: { passes: 0, agreed: 0, channel: 'C6' },
  }))
  // 7) hint 行（禁用词合理引用）
  comments.push(mk({
    commentId: 'c-007-0000a007', origin: 'rule_k', lane: 'proofreading', triage: 'hint', severity: 'MINOR',
    category: 'compliance', confidence: 'certain', summary: '禁用词出现于引号内，属合理引用', blockId: 'ch07.b002',
    charStart: 2, charEnd: 6, exact: '合理引用', suggestedEdit: null, actionPolicy: 'confirm', confirmState: 'pending',
    editorState: 'open', ruleTag: 'banned_word_legit_quote', authorNote: '',
    basis: { pack: { packId: 'M-K1', packVersion: '2026.12', entryId: 'word-001', refText: '禁用词示例', effectiveFrom: null, packBuiltAt: '2026-12-01' } },
  }))
  // 8) model error CRITICAL multi_pass（多路审校）
  comments.push(mk({
    commentId: 'c-008-0000b008', origin: 'model', lane: 'review', triage: 'error', severity: 'CRITICAL',
    category: 'logic', confidence: 'multi_pass', summary: '第三章核心论据与第五章结论相互矛盾', blockId: 'ch03.b009',
    charStart: 0, charEnd: 10, exact: '核心论据与结论', suggestedEdit: null, advice: '请统一两章的数据口径与结论表述',
    actionPolicy: 'advice', editorState: 'open', authorNote: '',
    source: { passes: 3, agreed: 3, channel: 'C3' },
  }))
  // 9) edited（人工改（未确认））— 已处理
  comments.push(mk({
    commentId: 'c-009-0000c009', origin: 'rule', lane: 'proofreading', triage: 'error', severity: 'CRITICAL',
    category: 'punctuation', confidence: 'certain', summary: '直引号应改中文弯引号', blockId: 'ch09.b001',
    charStart: 0, charEnd: 2, exact: '"好"', suggestedEdit: { kind: 'replace', text: '“好”' },
    actionPolicy: 'auto', editorState: 'edited', authorNote: '',
  }))
  // 10) dismissed（已判不修改）— 已处理
  comments.push(mk({
    commentId: 'c-010-0000d010', origin: 'model', lane: 'review', triage: 'error', severity: 'BLOCKER',
    category: 'structure', confidence: 'multi_pass', summary: '建议重排第二章顺序（编辑判不修改）', blockId: 'ch02.b001',
    charStart: 0, charEnd: 4, exact: '第二章顺序', suggestedEdit: null, advice: '可考虑重排',
    actionPolicy: 'advice', editorState: 'dismissed', authorNote: '',
  }))
  // 11) stale（锚点失效 → 算未处理）
  comments.push(mk({
    commentId: 'c-011-0000e011', origin: 'rule', lane: 'proofreading', triage: 'error', severity: 'CRITICAL',
    category: 'numbering', confidence: 'certain', summary: '图号跳号：图 1-1 之后应为图 1-2', blockId: 'ch04.b005',
    charStart: 0, charEnd: 5, exact: '图 1-3', suggestedEdit: { kind: 'replace', text: '图 1-2' },
    actionPolicy: 'auto', editorState: 'stale', authorNote: '',
  }))
  // 12) summary 带禁语 + 内部枚举（测试清洗路径）
  comments.push(mk({
    commentId: 'c-012-0000f012', origin: 'model', lane: 'review', triage: 'suspected', severity: 'MAJOR',
    category: 'evidence', confidence: 'single_pass',
    summary: 'MAJOR 级：该数据已核实为伪造，原文不存在出处', blockId: 'ch06.b004',
    charStart: 0, charEnd: 6, exact: '数据出处缺失', suggestedEdit: null, advice: '请补充数据来源或给出出处',
    actionPolicy: 'advice', editorState: 'open', authorNote: null,
    source: { passes: 1, agreed: 1, channel: 'C6' },
  }))
  // 13..30) 若干 MINOR / SUGGESTION（使作者问题清单超过 15 条）
  for (let i = 0; i < 20; i += 1) {
    const ch = String((i % 5) + 1).padStart(2, '0')
    comments.push(mk({
      commentId: `c-0${13 + i}-x${String(i).padStart(6, '0')}`,
      origin: i % 2 === 0 ? 'rule' : 'model',
      lane: i % 2 === 0 ? 'proofreading' : 'review',
      triage: i % 3 === 0 ? 'hint' : 'error',
      severity: i % 2 === 0 ? 'MINOR' : 'SUGGESTION',
      category: i % 2 === 0 ? 'style' : 'style',
      confidence: i % 2 === 0 ? 'certain' : 'single_pass',
      summary: `体例提示第 ${i + 1} 条`,
      blockId: `ch${ch}.b${String(i + 1).padStart(3, '0')}`,
      charStart: 0, charEnd: 2, exact: '体例',
      suggestedEdit: i % 2 === 0 ? { kind: 'replace', text: '体例（改）' } : null,
      advice: i % 2 === 0 ? null : '建议统一体例写法',
      actionPolicy: i % 2 === 0 ? 'auto' : 'advice',
      editorState: 'open',
      authorNote: null,
    }))
  }
  return mkDoc(comments)
}

function ctxOf(doc: ReviewDocument): ReportContext {
  return {
    quality: {
      garbledRate: 0.001, scannedRatio: 0, emptyBlocks: 1, fontDamage: false, acceptable: true,
      warnings: ['有 1 个空块'],
    },
    coverage: {
      blocks: [],
      uncovered: [],
      insufficient: ['ch05.b099'],
      excluded: [{ blockId: 'ch01.b010', reason: 'quote' }],
      coveredByTarget: 4,
      passesPerWindow: 4,
      summary: {
        totalBlocks: 120, excludedBlocks: 4, evaluatedBlocks: 116, coveredBlocks: 115,
        uncoveredBlocks: 0, insufficientBlocks: 1, coveredRatio: 115 / 116,
      },
    },
    mechanical: { scannedBlocks: 116, totalBlocks: 116, scannedRatio: 1, errors: [] },
    citationAudit: {
      entries: [
        { id: 1, raw: '张三. 示例著作[M]. 北京: 示例出版社, 2020.', authors: ['张三'], title: '示例著作', docType: 'M', place: '北京', publisher: '示例出版社', year: '2020', provenance: 'regex' },
        { id: 2, raw: '李四. 示例论文[J]. 示例学报, 2021(3): 1-10.', authors: ['李四'], title: '示例论文', docType: 'J', journal: '示例学报', year: '2021', provenance: 'regex' },
      ],
      citedIds: [1, 2],
      missingRefs: [],
      uncited: [],
      duplicates: [],
      selfCitationRatio: 0.5,
      selfCitationFlag: true,
    },
    disagreement: [
      { disagreementId: 'dg-001', anchor: 'ch03.b009', commentId: 'c-008-0000b008', pathsYes: ['verifier#1'], pathsNo: ['verifier#2'], outcome: 'downgraded', at: '2026-12-18T00:00:00Z' },
    ],
    dataAsOf: '2026-12-10',
    packVersions: [
      { packId: 'M-K1', version: '2026.12', builtAt: '2026-12-01', signedOff: true },
      { packId: 'M-K3', version: '2026.12', builtAt: '2026-12-01', signedOff: true },
    ],
    chainGaps: 2,
    claimsNotExtracted: 1,
    unanchored: 3,
    chapterCards: {
      ch01: { chapterId: 'ch01', title: '绪论', summary: '绪论摘要', keyClaims: ['主旨一'] },
      ch02: { chapterId: 'ch02', title: '文献综述', summary: '综述摘要', keyClaims: ['主旨二'] },
    },
    bookCard: { title: '示例书稿', thesis: '以示例说明报告层口径', summary: '一本用于测试的合成书稿。' },
    manuscript: { chapterCount: 12, blockCount: 116, charCount: 45210, genre: '学术专著' },
  }
}

// ---------------------------------------------------------------- labels

test('labels：§8B.5 单一映射表逐项（severity / triage / origin，编辑语 + 作者版）', () => {
  assert.equal(editorLabel('BLOCKER'), '必须改 · 阻断')
  assert.equal(editorLabel('CRITICAL'), '必须改 · 重大')
  assert.equal(editorLabel('MAJOR'), '应改')
  assert.equal(editorLabel('MINOR'), '建议改')
  assert.equal(editorLabel('SUGGESTION'), '可选优化')
  assert.equal(authorLabel('BLOCKER'), '必须修改（影响出版）')
  assert.equal(authorLabel('CRITICAL'), '必须修改')
  assert.equal(authorLabel('MAJOR'), '建议修改')
  assert.equal(authorLabel('MINOR'), '可改可不改')
  assert.equal(authorLabel('SUGGESTION'), '可选优化')

  assert.equal(editorTriage('error'), '错误')
  assert.equal(editorTriage('suspected'), '疑似')
  assert.equal(editorTriage('hint'), '提示')
  assert.equal(editorTriage('risk'), '待核（仅列待核清单）')
  assert.equal(authorTriage('error'), '错误')
  assert.equal(authorTriage('suspected'), '疑似（请核对）')
  assert.equal(authorTriage('hint'), '提示')
  assert.equal(authorTriage('risk'), '待核（请核对）')

  assert.equal(editorOrigin('rule'), '确定性检查')
  assert.equal(editorOrigin('mechanical'), '确定性检查')
  assert.equal(editorOrigin('model'), '智能审校')
  assert.equal(editorOrigin('rule_k'), '知识库比对')
  assert.equal(editorOrigin('both'), '交叉确认')
  assert.equal(authorOrigin('rule'), '体例检查')
  assert.equal(authorOrigin('mechanical'), '体例检查')
  assert.equal(authorOrigin('model'), '内容审校')
  assert.equal(authorOrigin('rule_k'), '参考资料比对')
  assert.equal(authorOrigin('both'), '复核确认')

  // 映射表内不得含内部枚举英文（标签自身干净）
  for (const tbl of [EDITOR_SEVERITY_LABEL, AUTHOR_SEVERITY_LABEL, EDITOR_TRIAGE_LABEL, AUTHOR_TRIAGE_LABEL, EDITOR_ORIGIN_LABEL, AUTHOR_ORIGIN_LABEL]) {
    for (const v of Object.values(tbl)) assert.equal(hasInternalEnum(v), false, `标签不应含内部枚举：${v}`)
  }
})

test('labels：INTERNAL_ENUM_RE / findInternalEnums / 禁语检测', () => {
  assert.equal(INTERNAL_ENUM_RE.test('BLOCKER'), true)
  assert.equal(INTERNAL_ENUM_RE.test('rule_k'), true)
  assert.equal(INTERNAL_ENUM_RE.test('PROOF_BOOK'), true)
  assert.equal(INTERNAL_ENUM_RE.test('M-K2N'), true)
  assert.equal(INTERNAL_ENUM_RE.test('PARSE_REF'), true)
  assert.equal(INTERNAL_ENUM_RE.test('FORMAT_SPEC'), true)
  assert.equal(INTERNAL_ENUM_RE.test('正常中文，无枚举'), false)

  const hits = findInternalEnums('这是 BLOCKER 与 rule_k 混排，以及 M-K2 与 M-K2N。')
  assert.deepEqual(hits.map(h => h.token), ['BLOCKER', 'rule_k', 'M-K2', 'M-K2N'])
  assert.deepEqual(findInternalEnums('干净文本'), [])
  assert.equal(hasInternalEnum(''), false)

  assert.equal(findForbiddenAssertions('已核实无误').length, 1)
  assert.equal(hasForbiddenAssertion('该数据不存在'), true)
  assert.equal(hasForbiddenAssertion('该数据未找到'), false)
  for (const w of FORBIDDEN_ASSERTIONS) assert.equal(hasForbiddenAssertion(`测试${w}测试`), true)
})

// ---------------------------------------------------------------- verdict

test('verdict：四档边界（未修 = open/stale 且 triage=error）', () => {
  const b = (n: number): ReviewComment[] => Array.from({ length: n }, (_, i) =>
    mk({ commentId: `c-100-${String(i).padStart(8, '0')}`, triage: 'error', severity: 'BLOCKER', confidence: 'multi_pass', editorState: 'open' }))
  const c = (n: number): ReviewComment[] => Array.from({ length: n }, (_, i) =>
    mk({ commentId: `c-200-${String(i).padStart(8, '0')}`, triage: 'error', severity: 'CRITICAL', confidence: 'multi_pass', editorState: 'open' }))
  const lvl = (cs: ReviewComment[]): VerdictLevel => computeVerdict({ comments: cs }).level

  assert.equal(lvl([]), '可进入编校')
  assert.equal(lvl(c(0)), '可进入编校')
  assert.equal(lvl(c(1)), '小修')
  assert.equal(lvl(c(5)), '小修')
  assert.equal(lvl(c(6)), '大修')
  assert.equal(lvl(c(9)), '大修')
  assert.equal(lvl(c(10)), '需重构')
  assert.equal(lvl(b(1)), '大修')
  assert.equal(lvl(b(3)), '大修')
  assert.equal(lvl(b(4)), '需重构')
  // 组合：BLOCKER 1 + CRITICAL 10 → 需重构；BLOCKER 0 + CRITICAL 5 → 小修
  assert.equal(lvl([...b(1), ...c(10)]), '需重构')
  assert.equal(lvl([...b(0), ...c(5)]), '小修')

  // 「未修」口径：adopted / dismissed / edited 已处理；stale 未处理
  const handled = [
    mk({ commentId: 'c-301-00000001', triage: 'error', severity: 'BLOCKER', editorState: 'adopted' }),
    mk({ commentId: 'c-301-00000002', triage: 'error', severity: 'BLOCKER', editorState: 'dismissed' }),
    mk({ commentId: 'c-301-00000003', triage: 'error', severity: 'BLOCKER', editorState: 'edited' }),
    mk({ commentId: 'c-301-00000004', triage: 'error', severity: 'BLOCKER', editorState: 'adopted' }),
  ]
  assert.equal(computeVerdict({ comments: handled }).level, '可进入编校')
  // stale 算未处理
  const stale = [mk({ commentId: 'c-302-00000001', triage: 'error', severity: 'BLOCKER', editorState: 'stale' })]
  assert.equal(computeVerdict({ comments: stale }).level, '大修')
  // triage 非 error 不计入
  const nonError = [mk({ commentId: 'c-303-00000001', triage: 'suspected', severity: 'BLOCKER', editorState: 'open' })]
  assert.equal(computeVerdict({ comments: nonError }).level, '可进入编校')
  // 手改全部 BLOCKER 后不再「需重构」（v1.7 修 P1-14 回归）
  const allEdited = b(6).map(x => ({ ...x, editorState: 'edited' as const }))
  assert.equal(computeVerdict({ comments: allEdited }).level, '可进入编校')
})

test('verdict：置信三档（高 = 3 条依据且均 multi_pass；中 = 3 条含 single_pass；低 = <3 条）', () => {
  const make = (conf: ReviewComment['confidence'], n: number): ReviewComment[] =>
    Array.from({ length: n }, (_, i) => mk({ commentId: `c-400-${String(i).padStart(8, '0')}`, triage: 'error', severity: 'CRITICAL', confidence: conf, editorState: 'open' }))

  const high = computeVerdict({ comments: make('multi_pass', 3) })
  assert.equal(high.confidence, '高')
  assert.equal(high.basis.length, 3)

  const mid = computeVerdict({ comments: [...make('multi_pass', 2), ...make('single_pass', 1)] })
  assert.equal(mid.confidence, '中')

  const low = computeVerdict({ comments: make('multi_pass', 2) })
  assert.equal(low.confidence, '低')
  assert.equal(low.basis.length, 2)

  const none = computeVerdict({ comments: [] })
  assert.equal(none.confidence, '低')
  assert.equal(none.basis.length, 0)

  assert.deepEqual(VERDICT_LEVELS, ['需重构', '大修', '小修', '可进入编校'])
  assert.deepEqual(VERDICT_CONFIDENCES, ['高', '中', '低'])
})

test('verdict：basis 按 severity 排序前 3，带 commentId + 一句话；不足 3 条标「依据不足」', () => {
  const comments = [
    mk({ commentId: 'c-501-00000001', triage: 'error', severity: 'MAJOR', editorState: 'open' }),
    mk({ commentId: 'c-501-00000002', triage: 'error', severity: 'BLOCKER', editorState: 'open' }),
    mk({ commentId: 'c-501-00000003', triage: 'error', severity: 'CRITICAL', editorState: 'open' }),
    mk({ commentId: 'c-501-00000004', triage: 'error', severity: 'BLOCKER', editorState: 'open' }),
  ]
  const v = computeVerdict({ comments })
  assert.equal(v.basis.length, 3)
  assert.equal(v.basis[0].commentId, 'c-501-00000002')
  assert.equal(v.basis[1].commentId, 'c-501-00000004')
  assert.equal(v.basis[2].commentId, 'c-501-00000003')
  assert.ok(v.basis.every(b => b.commentId.length > 0 && b.note.length > 0))

  const block = renderVerdictBlock({ comments: comments.slice(0, 2), verdict: v })
  assert.ok(block.markdown.startsWith('## §0 编辑判定'))
  assert.ok(block.markdown.includes('依据不足'))
  assert.equal(block.basisCount, 2)
  assert.equal(block.basisInsufficient, true)
  assert.ok(block.markdown.includes('c-501-00000002'))

  const counts = unprocessedCounts({ comments })
  assert.equal(counts.blockers, 2)
  assert.equal(counts.criticals, 1)
})

// ---------------------------------------------------------------- roadmap

test('roadmap：A/B/C 三桶 + BLOCKER+CRITICAL 100% + S/M/L + 章序', () => {
  const doc = buildMainDoc()
  const rm = buildRoadmap(doc, { chapterTitles: { ch01: '绪论' } })
  // 桶归属
  for (const it of rm.buckets.A) assert.equal(it.severity, 'BLOCKER')
  for (const it of rm.buckets.B) assert.ok(it.severity === 'CRITICAL' || it.severity === 'MAJOR')
  for (const it of rm.buckets.C) assert.ok(it.severity === 'MINOR' || it.severity === 'SUGGESTION' || it.triage === 'hint')

  // BLOCKER + CRITICAL 100% 进路线图
  const mustIds = doc.comments.filter(x => x.triage !== 'risk' && (x.severity === 'BLOCKER' || x.severity === 'CRITICAL')).map(x => x.commentId)
  const inRoute = new Set([...rm.buckets.A, ...rm.buckets.B, ...rm.buckets.C].map(x => x.commentId))
  for (const id of mustIds) assert.ok(inRoute.has(id), `必须进路线图：${id}`)
  assert.equal(rm.criticalCoverage.required, mustIds.length)
  assert.equal(rm.criticalCoverage.included, mustIds.length)

  // risk 不进路线图
  const risk = doc.comments.find(x => x.triage === 'risk')!
  assert.equal(inRoute.has(risk.commentId), false)
  assert.equal(bucketOf(risk), null)

  // 每项带 commentId / 位置 / 编辑语 / 工作量
  for (const it of [...rm.buckets.A, ...rm.buckets.B, ...rm.buckets.C]) {
    assert.ok(it.commentId.length > 0)
    assert.ok(it.location.includes('第'))
    assert.ok(['S', 'M', 'L'].includes(it.workload))
    assert.ok(it.severityLabel.length > 0 && !/BLOCKER|CRITICAL|MAJOR|MINOR|SUGGESTION/.test(it.severityLabel))
  }

  // 章序：A 桶里章号非降
  const chNo = (bid: string): number => Number(/:(\d+)/.exec(bid)?.[1] ?? 0)
  const aCh = rm.buckets.A.map(i => Number(/ch(\d+)/.exec(i.blockId)?.[1] ?? 0))
  assert.deepEqual(aCh, aCh.slice().sort((x, y) => x - y))
  // 工作量：structure/coherence → L
  assert.equal(workloadOf({ category: 'structure', advice: null, suggestedEdit: null, summary: '' }, 1), 'L')
  assert.equal(workloadOf({ category: 'coherence', advice: null, suggestedEdit: null, summary: '' }, 1), 'L')
  assert.equal(workloadOf({ category: 'typo', advice: null, suggestedEdit: null, summary: '' }, 1), 'S')
  assert.equal(workloadOf({ category: 'typo', advice: null, suggestedEdit: null, summary: '' }, 3), 'M')
  assert.equal(workloadOf({ category: 'typo', advice: null, suggestedEdit: null, summary: '' }, 6), 'L')
  assert.equal(workloadOf({ category: 'typo', advice: '需补写一段', suggestedEdit: null, summary: '' }, 1), 'L')

  // markdown 含三桶标题与 commentId
  assert.ok(rm.markdown.includes('A 阻断'))
  assert.ok(rm.markdown.includes('B 必改'))
  assert.ok(rm.markdown.includes('C 建议'))
  assert.ok(rm.markdown.includes(mustIds[0]))
})

// ---------------------------------------------------------------- authorNote

test('authorNote：ensureAuthorNote 非空 100%、≤120 字、无内部术语；sanitizeAuthorNote 清洗', () => {
  const doc = buildMainDoc()
  for (const c of doc.comments) {
    if (c.severity === 'SUGGESTION') continue // SUGGESTION 不强制
    const note = ensureAuthorNote(c)
    assert.ok(note.length > 0, `authorNote 非空：${c.commentId}`)
    assert.ok(note.length <= AUTHOR_NOTE_MAX, `authorNote ≤120：${c.commentId} 长度 ${note.length}`)
    assert.equal(containsInternalTerm(note), false, `authorNote 无内部术语：${c.commentId} → ${note}`)
    for (const w of FORBIDDEN_ASSERTIONS) assert.equal(note.includes(w), false, `authorNote 无禁语：${c.commentId}`)
  }
  // 已有合规 authorNote 保留
  const withNote = mk({ severity: 'MAJOR', authorNote: '建议核对本章数据来源，并在脚注中补充出处。' })
  assert.equal(ensureAuthorNote(withNote), '建议核对本章数据来源，并在脚注中补充出处。')
  // 含内部术语 → 清洗 / 重构
  const dirty = mk({ severity: 'MAJOR', authorNote: 'BLOCKER 级问题，rule_k 命中，请核对' })
  const cleaned = ensureAuthorNote(dirty)
  assert.equal(containsInternalTerm(cleaned), false)
  assert.ok(cleaned.length > 0)
  // sanitizeAuthorNote 限长
  const long = sanitizeAuthorNote('啊'.repeat(300))
  assert.ok(long.length <= AUTHOR_NOTE_MAX)
  assert.equal(containsInternalTerm(sanitizeAuthorNote('PROOF_BOOK 命中 M-K2 条目')), false)
  // isAuthorNoteValid
  assert.equal(isAuthorNoteValid({ authorNote: ensureAuthorNote(dirty) }), true)
  assert.equal(isAuthorNoteValid({ authorNote: '' }), false)
  assert.equal(isAuthorNoteValid({ authorNote: 'BLOCKER 命中' }), false)
})

// ---------------------------------------------------------------- renderReport 主验收

test('renderReport：§0 + §1–§12 共 12 节齐全；§7A 是 §7 加挂子节（不编号为 13）', () => {
  const doc = buildMainDoc()
  const md = renderReport(doc, ctxOf(doc))
  assert.ok(md.startsWith('# 图书审读报告'), '以报告标题开头')
  assert.ok(md.includes('## §0 编辑判定'), '§0 前置段存在')
  for (let n = 1; n <= 12; n += 1) {
    assert.ok(new RegExp(`^## §${n} `, 'm').test(md), `缺 §${n}`)
  }
  assert.deepEqual(listReportSections().map(s => s.no), ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12'])
  assert.equal(REPORT_SECTIONS.length, 12)
  assert.equal(/^## §13 /m.test(md), false, '不得出现 §13')
  assert.ok(md.includes('### §7A 合规与知识核校'), '§7A 加挂在 §7/§8 之间')
  // §7A 的位置应在 §7 之前
  assert.ok(md.indexOf('### §7A') < md.indexOf('## §7 '))
  assert.ok(md.indexOf('## §7 ') < md.indexOf('## §8 '))
  // §0 在 §1 之前（前置段）
  assert.ok(md.indexOf('## §0 编辑判定') < md.indexOf('## §1 '))
  // 章节顺序 1..12 严格递增
  let last = -1
  for (let n = 1; n <= 12; n += 1) {
    const i = md.search(new RegExp(`^## §${n} `, 'm'))
    assert.ok(i > last, `§${n} 顺序错位`)
    last = i
  }
})

test('renderReport：正文（§12 内部小节除外）0 内部枚举；全文 0 禁语；附录内部小节可含', () => {
  const doc = buildMainDoc()
  const md = renderReport(doc, ctxOf(doc))
  const audit = auditReportText(md)
  // 全文 0 禁语
  assert.deepEqual(audit.forbidden, [], '全文不得出现「已核实/伪造/不存在」')
  // 正文 = 除 §12「内部」小节之外的全部内容
  const internalAt = md.indexOf('### 12.9 内部审计字段（内部）')
  assert.ok(internalAt > 0, '§12 应有「内部」小节')
  const body = md.slice(0, internalAt)
  assert.deepEqual(findInternalEnums(body), [], '正文 0 内部枚举')
  // 内部枚举若出现，只能在 §12 内部小节之后
  for (const h of audit.internalEnums) assert.ok(h.index > internalAt, `内部枚举 ${h.token} 出现在正文（index=${h.index}）`)
  // 内部小节应有「内部」字样
  assert.ok(md.slice(internalAt).includes('内部'))
  // 作者版全文 0 内部枚举（含 §0）
  const authorMd = renderAuthorReport(doc, ctxOf(doc))
  assert.deepEqual(findInternalEnums(authorMd), [], '作者版 0 内部枚举')
  assert.deepEqual(findForbiddenAssertions(authorMd), [], '作者版 0 禁语')
})

test('renderReport：全部条目 commentId 可解析回 doc.comments（含 §0 依据 / §10 / §11）', () => {
  const doc = buildMainDoc()
  const valid = new Set(doc.comments.map(c => c.commentId))
  const md = renderReport(doc, ctxOf(doc))
  // 取所有 `c-...` 形式的锚点（反引号包裹）
  const ids = Array.from(md.matchAll(/`(c-[0-9a-zA-Z-]+)`/g)).map(m => m[1])
  assert.ok(ids.length > 10, '报告应含大量 commentId 引用')
  for (const id of ids) assert.ok(valid.has(id), `报告里出现未知 commentId：${id}`)
  // 作者清单每条可追溯
  const sel = selectAuthorList(doc, ctxOf(doc))
  assert.ok(sel.items.length <= AUTHOR_LIST_LIMIT)
  assert.equal(sel.items.length, AUTHOR_LIST_LIMIT)
  assert.equal(sel.truncated, sel.total - sel.items.length)
  for (const it of sel.items) assert.ok(valid.has(it.commentId))
  // §10 的「另有 n 条见完整报告」附注
  assert.ok(md.includes('另有') && md.includes('条见完整报告'))
})

test('renderReport：§10 作者问题清单 ≤15 条编号、可追溯 commentId + 原文位置', () => {
  const doc = buildMainDoc()
  const md = renderReport(doc, ctxOf(doc))
  const sec10 = md.slice(md.indexOf('## §10 '), md.indexOf('## §11 '))
  const numbered = sec10.split('\n').filter(l => /^\d+\. \*\*/.test(l))
  assert.ok(numbered.length > 0 && numbered.length <= 15, `§10 编号条目应 ≤15，实际 ${numbered.length}`)
  // 按 severity 高→章序：第一条应是 BLOCKER/CRITICAL 级别
  assert.ok(/必须修改（影响出版）|必须修改/.test(numbered[0]), `第一条应为最高级别：${numbered[0]}`)
  assert.ok(/c-\w+/.test(numbered[0]))
  // 清单 markdown 独立导出同样 ≤15
  const listMd = renderAuthorListMarkdown(doc, ctxOf(doc))
  assert.equal((listMd.match(/^\d+\. \*\*/gm) ?? []).length, 15)
})

test('renderReport：确定性（两次渲染 sha256 相同）', () => {
  const doc = buildMainDoc()
  const ctx = ctxOf(doc)
  const a = renderReport(doc, ctx)
  const b = renderReport(buildMainDoc2(), ctx)
  // buildMainDoc2 同形状同 id（不依赖全局计数器）
  assert.equal(sha256(a), sha256(renderReport(doc, ctx)))
  assert.equal(sha256(a), sha256(b))
  // html 确定性
  assert.equal(sha256(renderReportHtml(a)), sha256(renderReportHtml(b)))
})

function buildMainDoc2(): ReviewDocument {
  const saved = seq
  seq = 0
  const d = buildMainDoc()
  seq = saved
  return d
}

test('renderReport：§1–§9 内容覆盖（Q0 质检 / 引文审计 / etype 11/13 / 待核 / 长尾 / 覆盖账本）', () => {
  const doc = buildMainDoc()
  const ctx = ctxOf(doc)
  const md = renderReport(doc, ctx)

  // §1 书稿画像 + Q0
  assert.ok(md.includes('乱码率'))
  assert.ok(md.includes('质检结论'))
  assert.ok(md.includes('待核清单：'))
  // §2 优劣势
  assert.ok(md.includes('优势（Strengths）') || md.includes('### 优势'))
  assert.ok(md.includes('不足（Weaknesses）') || md.includes('### 不足'))
  // §3/§4/§8 通道条目
  assert.ok(md.includes('§3 结构、章节与论证链（C1）'))
  assert.ok(md.includes('§4 跨章一致性与连贯性（C2）'))
  assert.ok(md.includes('§8 图表、公式与数据（C9）'))
  // §7 引文审计：字段完整率 / 自引集中度
  assert.ok(md.includes('自引集中度'))
  assert.ok(md.includes('50.0%'))
  assert.ok(md.includes('题录字段完整率'))
  // §9 etype 11/13
  assert.ok(md.includes('11 / 13'))
  assert.ok(md.includes('译文检查'))
  // §12 附录：覆盖账本 / 未充分评审 / 机械覆盖 / 未锚定 / 被否决 / 待核 / 长尾 / 包版本 / disagreement
  const sec12 = md.slice(md.indexOf('## §12 '))
  for (const kw of ['12.1 覆盖账本', '未充分评审区块', 'ch05.b099', '编校层覆盖（机械层）', '未锚定候选', '被否决', '待核清单', '未确认候选（长尾）', '知识包版本与日期', 'disagreement 摘要', '任职链缺口', '职务声明未抽取']) {
    assert.ok(sec12.includes(kw), `§12 应含「${kw}」`)
  }
  // 长尾数 = context unconfirmedLongtail（兜底按 confirm+pending 计）
  assert.ok(sec12.includes('未确认候选（长尾）'))
  // disagreement 摘要带降级条数
  assert.ok(sec12.includes('dg-001'))
  // §7A 含知识库比对 / 规则包条目
  const sec7a = md.slice(md.indexOf('### §7A'), md.indexOf('## §7 '))
  assert.ok(sec7a.includes('c-003-cccc0003'))
  assert.ok(sec7a.includes('法规包'))
})

// ---------------------------------------------------------------- html

test('renderReportHtml：单文件、内联 CSS、0 外链、含目录锚点', () => {
  const doc = buildMainDoc()
  const md = renderReport(doc, ctxOf(doc))
  const html = renderReportHtml(md)
  assert.ok(html.startsWith('<!DOCTYPE html>'))
  assert.ok(html.includes('<style>'))
  assert.ok(html.includes('</style>'))
  // 无外链资源：不得有 <script src> / <link> / @import / url(http…)
  assert.equal(/<script[^>]*src=/i.test(html), false)
  assert.equal(/<link[^>]*href=/i.test(html), false)
  assert.equal(/@import/i.test(html), false)
  assert.equal(/url\(\s*['"]?https?:/i.test(html), false)
  // 文本外无 http(s) 外链：检查的属性位置（href/src）
  const hrefs = Array.from(html.matchAll(/(?:href|src)\s*=\s*"([^"]*)"/g)).map(m => m[1])
  for (const h of hrefs) assert.ok(h.startsWith('#'), `只允许页内锚点 href，发现：${h}`)
  // 目录锚点：每个 h2 有 id 且 TOC 有链接
  const tocEntries = reportTableOfContents(md)
  assert.ok(tocEntries.length >= 12)
  for (const t of tocEntries) {
    assert.ok(html.includes(`id="${t.id}"`), `缺锚点 ${t.id}`)
    assert.ok(html.includes(`href="#${t.id}"`), `TOC 缺链接 ${t.id}`)
  }
  assert.ok(html.includes('id="sec-0"'))
  assert.ok(html.includes('id="sec-1"'))
  assert.ok(html.includes('id="sec-12"'))
  assert.ok(html.includes('id="sec-7a"'))
  // 表格被渲染成 <table>
  assert.ok(html.includes('<table>'))
  assert.ok(html.includes('<th>'))
  // 传 doc 也可以
  const html2 = renderReportHtml(doc, ctxOf(doc))
  assert.equal(sha256(html2), sha256(renderReportHtml(md)))
  // 转义：摘要里的 < > & 不会成为标签
  const evil = mkDoc([mk({ commentId: 'c-999-00000001', summary: '含 <script>alert(1)</script> 与 a&b' })])
  const evilHtml = renderReportHtml(renderReport(evil, {}))
  assert.equal(evilHtml.includes('<script>alert(1)</script>'), false)
  assert.ok(evilHtml.includes('&lt;script&gt;'))
})

// ---------------------------------------------------------------- export

test('export：errata CSV 行数 = 带替换文本的编校层条目数，列齐全', () => {
  const doc = buildMainDoc()
  const ctx = ctxOf(doc)
  const csv = exportReport(doc, 'errata', ctx) as string
  const rows = parseCsv(csv)
  assert.deepEqual(rows[0], [...ERRATA_HEADER])
  const expected = errataComments(doc)
  assert.equal(rows.length - 1, expected.length, `errata 行数应=${expected.length}`)
  assert.ok(expected.length >= 3)
  for (const r of rows.slice(1)) {
    assert.equal(r.length, 5)
    assert.ok(r[0].includes('第') && r[0].includes('块'))
    assert.ok(r[4].length > 0)
    assert.equal(/BLOCKER|CRITICAL|MAJOR|MINOR|SUGGESTION|rule_k/.test(r.join(',')), false, 'errata 不得含英文枚举')
  }
  // errata 里不得含 risk / advice 无替换文本条目
  const idsInCsv = csv
  assert.equal(idsInCsv.includes('c-006-ffff0006'), false)
  assert.equal(idsInCsv.includes('c-005-eeee0005'), false)
  // 行序：章序
  // 直接调 errataCsv 同 sha
  assert.equal(sha256(csv), sha256(errataCsv(doc, ctx)))
})

test('export：review_letter / author_list / author_report 0 内部枚举；author_report 去 §12 内部账', () => {
  const doc = buildMainDoc()
  const ctx = ctxOf(doc)

  const letter = exportReport(doc, 'review_letter', ctx) as string
  assert.ok(letter.includes('审读结论'))
  assert.ok(letter.includes('编辑判定：'))
  assert.deepEqual(findInternalEnums(letter), [], 'review_letter 0 内部枚举')
  assert.deepEqual(findForbiddenAssertions(letter), [])
  // 编辑语（editorLabel）出现
  assert.ok(letter.includes('必须改 · 阻断'))

  const authorList = exportReport(doc, 'author_list', ctx) as string
  assert.deepEqual(findInternalEnums(authorList), [], 'author_list 0 内部枚举')
  assert.deepEqual(findForbiddenAssertions(authorList), [])
  assert.equal((authorList.match(/^\d+\. \*\*/gm) ?? []).length, 15)
  assert.ok(authorList.includes('可改可不改') || authorList.includes('必须修改'))

  const authorReport = exportReport(doc, 'author_report', ctx) as string
  assert.deepEqual(findInternalEnums(authorReport), [], 'author_report 0 内部枚举')
  assert.deepEqual(findForbiddenAssertions(authorReport), [])
  // 作者版：§12 仍编号但去内部账（12.9 内部审计字段不出现）
  assert.equal(/^## §12 /m.test(authorReport), true, '作者版仍保留 §12 对外披露部分')
  assert.equal(authorReport.includes('内部审计字段'), false, '作者版不得有 §12 内部审计字段')
  assert.equal(authorReport.includes('comments.bySeverity'), false)
  // 作者版用作者版编辑语
  assert.ok(authorReport.includes('必须修改（影响出版）'))
  assert.equal(authorReport.includes('必须改 · 阻断'), false, '作者版不用编辑语')
  // 作者版仍有 12 节（§1–§12 编号不变）
  for (let n = 1; n <= 12; n += 1) assert.ok(new RegExp(`^## §${n} `, 'm').test(authorReport), `作者版缺 §${n}`)

  // 4 种导出文件名 + 批量
  assert.deepEqual(exportReportFiles(doc, undefined, ctx).map(f => f.name), ['review-letter.md', 'author-list.md', 'author-report.md', 'errata.csv'])
  for (const f of ['review_letter', 'author_list', 'author_report', 'errata'] as const) {
    const file = exportReportFile(doc, f, ctx)
    assert.equal(file.name, exportFileName(f))
    assert.equal(file.content, exportReport(doc, f, ctx))
  }
})

test('export：review_letter 与 renderReviewLetter 一致；作者版报告与 renderAuthorReport 一致', () => {
  const doc = buildMainDoc()
  const ctx = ctxOf(doc)
  assert.equal(exportReport(doc, 'review_letter', ctx), renderReviewLetter(doc, ctx))
  assert.equal(exportReport(doc, 'author_report', ctx), renderAuthorReport(doc, ctx))
})

test('D-084：§8.1 汇总 C-FORMAT-* 公式排版纠偏条目，且 §8 不重复 §9 条目', () => {
  const doc = buildMainDoc()
  const formula = mk({
    commentId: 'c-001-formula',
    category: 'format',
    summary: '科学计数法负指数上标排版破损，应统一为上标',
    basis: { ruleId: 'C-FORMAT-SCI' },
    exact: '10⁻¹4',
  })
  const out = {
    ...doc,
    comments: [...doc.comments, formula],
  }
  const md = renderReport(out, ctxOf(out))
  const sec8 = md.slice(md.indexOf('## §8 '), md.indexOf('## §9 '))
  assert.ok(sec8.includes('### 8.1 公式排版纠偏（确定性建议）'))
  assert.ok(sec8.includes('共 1 条'))
  assert.equal(sec8.split('`c-001-formula`').length - 1, 1, '§8 只列一次')
  assert.ok(sec8.includes('### 8.2 图表与数据类条目'))
  const sec9 = md.slice(md.indexOf('## §9 '), md.indexOf('## §10 '))
  assert.ok(sec9.includes('其他编校项') || sec9.includes('公式排版'), '§9 编校层汇总包含「其他编校项」或「公式排版」')
  assert.equal(/C-FORMAT-SCI/.test(sec8), false, '报告 §8 正文不得出现英文内部规则枚举')
  assert.equal(renderReport(out, ctxOf(out)), md, '确定性渲染')
})
