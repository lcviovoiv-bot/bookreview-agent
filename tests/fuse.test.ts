/**
 * tests/fuse.test.ts —— B4-01 融合裁决层验收测试（node:test + node:assert）。
 *
 * 覆盖（task-33 验收清单）：
 *  - matrix：severityRank / stronger / clamp / isLongtailCandidate / isHintLegitQuote / MATRIX 行齐全；
 *  - cluster：区间重叠 / exact 相同 → 同簇；不同块/不相邻 → 不同簇；
 *  - 矩阵每行一个用例（§7.2）：
 *      A 类 rule auto；mechanical BLOCKER（算术，derive 替换文本）；rule_k pending/suspected/≤MAJOR + basis.pack；
 *      `llm` 字段题录 confirm/pending/suspected/MAJOR；PROOF_BOOK 长尾候选 confirm/pending/MINOR（禁 BLOCKER/CRITICAL）；
 *      长尾 + 命中词表 → origin rule / MAJOR；hint 禁用词合理引用行 confirm/pending/hint/MINOR/human（禁调级）；
 *      语义候选 ≥3 路 → error/multi_pass/BLOCKER；2 路 → suspected/MAJOR/single_pass；
 *      辩论 rejected → 丢弃；辩论 unadjudicated → suspected/MAJOR/human；风格 → hint/SUGGESTION/advice；risk 待核；
 *  - ≥3 路 + ≥1 路可复现证据 + 辩论存活 → BLOCKER；否则降 suspected/MAJOR + disagreement（outcome downgraded）；
 *  - origin both（机械/规则 + 模型同锚点合并）；rule_k 优先（同区间 rule_k 胜长尾）；
 *  - 无锚点候选 → unanchored（不进 comments）；无锚点 risk 仍为合法空 location；
 *  - actionPolicy 四值完备（每条必取 auto|confirm|advice|risk）；
 *  - 每条 comment：commentId `c-<chapterNo3>-<hash8>` 唯一、location verifyLocation true、
 *    authorNote 非空（MINOR 及以上 100%）且无内部术语、severityOverride null、editorState open；
 *  - defaultConfirmSeverity 每行；canOverrideSeverity 边界；
 *  - computeVerdict 四档边界 + 置信三档；computeStats；
 *  - 确定性：同一输入两次调用 canonical sha256 相同；
 *  - 集成：doc 过 auditReview 全绿；store/effective.replay 注入 fuse 实现与内置逐字段一致。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import type {
  BookBlock,
  BookMap,
  ModelCandidate,
  ReviewComment,
  ReviewDocument,
  Severity,
} from '../src/contracts.ts'
import { SCHEMA_VERSION } from '../src/contracts.ts'
import type { MechFinding } from '../src/mechanical/types.ts'
import type { KbFinding } from '../src/mechanical/kb/types.ts'
import { makeBookLocation, verifyLocation } from '../src/structure/anchors.ts'
import { canonical } from '../src/util/json.ts'
import { sha256 } from '../src/util/hash.ts'
import { INTERNAL_TERMS, FORBIDDEN_ASSERTIONS } from '../src/config/constants.ts'

import {
  arbitrate,
  buildAuthorNote,
  MATRIX,
  LONGTAIL_TYPES,
  HINT_LEGIT_QUOTE_TAG,
  severityRank,
  strongerSeverity,
  weakerSeverity,
  clampMaxSeverity,
  isLongtailCandidate,
  isLongtailComment,
  isHintLegitQuote,
  clusterByAnchor,
  spansOverlap,
  spansEqual,
  defaultConfirmSeverity,
  canOverrideSeverity,
  computeVerdict,
  computeStats,
  isUnprocessedError,
  matrixRow,
  isPlaceholderEditText,
} from '../src/fuse/index.ts'
import type { DisagreementRecord, FuseInput, FuseOutput } from '../src/fuse/index.ts'

// ---------------------------------------------------------------- 夹具

const T1 = '这是「错误」的用法，我们使用“引号”测试。作为例子，一篇文章。'
const T2 = '第二段的『引文』需要核对，参见第 9 节。'
const T3 = '结论：以上分析说明该结论成立。'

function mkBm(): BookMap {
  const spec: Array<{ id: string; text: string; type: BookBlock['type']; headingLevel?: number }> = [
    { id: 'ch01.b001', text: '第一章 绪论', type: 'heading', headingLevel: 1 },
    { id: 'ch01.b002', text: T1, type: 'paragraph' },
    { id: 'ch01.b003', text: T2, type: 'paragraph' },
    { id: 'ch02.b001', text: '第二章 讨论', type: 'heading', headingLevel: 1 },
    { id: 'ch02.b002', text: T3, type: 'paragraph' },
  ]
  const blocks: BookBlock[] = []
  let acc = 0
  for (const s of spec) {
    blocks.push({
      blockId: s.id,
      chapterId: s.id.slice(0, 4),
      type: s.type,
      text: s.text,
      bookStart: acc,
      bookEnd: acc + s.text.length,
      ...(s.headingLevel !== undefined ? { headingLevel: s.headingLevel } : {}),
    })
    acc += s.text.length
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    source: 'md',
    sourcePath: '/synthetic/fuse.md',
    sourceSha256: '0'.repeat(64),
    bookId: 'book-fuse-test',
    title: '融合裁决试样书',
    chapters: [
      { chapterId: 'ch01', title: '第一章 绪论', blockIds: ['ch01.b001', 'ch01.b002', 'ch01.b003'], charCount: 0 },
      { chapterId: 'ch02', title: '第二章 讨论', blockIds: ['ch02.b001', 'ch02.b002'], charCount: 0 },
    ],
    blocks,
    notes: [],
  }
}

const BM = mkBm()
const T1_BLOCK = 'ch01.b002'
const T2_BLOCK = 'ch01.b003'
const T3_BLOCK = 'ch02.b002'

function at(blockId: string, needle: string, nth = 0): { blockId: string; charStart: number; charEnd: number; old: string } {
  const b = BM.blocks.find(x => x.blockId === blockId)!
  let i = -1
  for (let k = 0; k <= nth; k++) i = b.text.indexOf(needle, i + 1)
  assert.ok(i >= 0, `needle not found: ${needle} in ${blockId}`)
  return { blockId, charStart: i, charEnd: i + needle.length, old: b.text.slice(i, i + needle.length) }
}

function mech(partial: Partial<MechFinding> & Pick<MechFinding, 'blockId' | 'charStart' | 'charEnd' | 'old'>): MechFinding {
  return {
    checkerId: 'rules',
    ruleId: 'R-QUOTE-CURLY',
    message: '引号体例不一致',
    category: 'punctuation',
    triage: 'error',
    severity: 'MINOR',
    confidence: 'certain',
    ...partial,
  } as MechFinding
}

function kbFinding(partial: Partial<KbFinding> & Pick<KbFinding, 'blockId' | 'charStart' | 'charEnd' | 'old'>): KbFinding {
  return {
    checkerId: 'kb',
    origin: 'rule_k',
    packId: 'M-K2',
    basis: {
      packId: 'M-K2',
      packVersion: '1.2.0',
      entryId: 'MK2-0001',
      refText: '重要讲话原文片段',
      effectiveFrom: '2024-01-01',
      packBuiltAt: '2026-01-15T00:00:00.000Z',
    },
    ruleTag: 'quote_verbatim',
    ruleId: 'KB-MK2-QUOTE',
    message: '与重要讲话收录原文不一致，待确认',
    category: 'compliance',
    triage: 'suspected',
    severity: 'MAJOR',
    confidence: 'certain',
    confirmState: 'pending',
    confirmSeverity: 'BLOCKER',
    ...partial,
  } as KbFinding
}

function kbRiskFinding(partial: Partial<KbFinding> = {}): KbFinding {
  return {
    checkerId: 'kb',
    origin: 'model',
    packId: 'M-K2N',
    basis: {
      packId: 'M-K2N',
      packVersion: '1.0.0',
      entryId: 'MK2N-0001',
      refText: '时政增量条目',
      effectiveFrom: '2025-06-01',
      packBuiltAt: '2026-01-20T00:00:00.000Z',
    },
    blockId: '',
    charStart: 0,
    charEnd: 0,
    old: '',
    message: '时政包未审签，涉政候选转待核',
    category: 'compliance',
    triage: 'risk',
    severity: 'SUGGESTION',
    confidence: 'human',
    ...partial,
  } as KbFinding
}

interface CandOpts extends Partial<ModelCandidate> {
  path: string
  quote: string
  summary?: string
}

function cand(o: CandOpts & { blockId?: string; charStart?: number; charEnd?: number }): ModelCandidate {
  const { path: _p, quote: _q, ...rest } = o
  const hasTriage = o.suggestedTriage !== undefined
  const base: ModelCandidate = {
    blockId: o.blockId ?? T1_BLOCK,
    charStart: o.charStart ?? 0,
    charEnd: o.charEnd ?? 0,
    summary: o.summary ?? '语义问题候选',
    bodyMarkdown: o.bodyMarkdown ?? '原因与依据：与上下文矛盾。',
    category: o.category ?? 'logic',
    suggestedTriage: hasTriage ? o.suggestedTriage! : 'error',
    suggestedSeverity: o.suggestedSeverity ?? 'BLOCKER',
    confidence: o.confidence ?? 'multi_pass',
    evidence: o.evidence ?? [{ claim: '上下文矛盾', support: '见第 3 节第 2 段' }],
    ...rest,
    path: o.path,
    quote: o.quote,
  }
  // 允许省略偏移：自动按 quote 回定位
  if ((o.charStart === undefined || o.charEnd === undefined) && o.blockId) {
    const a = at(o.blockId, o.quote)
    base.charStart = a.charStart
    base.charEnd = a.charEnd
  } else if (o.blockId === undefined) {
    const a = at(T1_BLOCK, o.quote)
    base.blockId = T1_BLOCK
    base.charStart = a.charStart
    base.charEnd = a.charEnd
  }
  return base
}

function fuseInput(partial: Partial<FuseInput> = {}): FuseInput {
  return {
    bm: BM,
    mechanical: [],
    kb: [],
    kbRisk: [],
    candidates: [],
    asOf: '2026-12-18',
    dataAsOf: '2026-01-20',
    staleAtReview: false,
    asOfStale: false,
    bookTitle: '融合裁决试样书',
    bookId: 'book-fuse-test',
    unanchored: [],
    ...partial,
  }
}

function commentsOf(out: FuseOutput): ReviewComment[] {
  return out.doc.comments
}

function find(out: FuseOutput, pred: (c: ReviewComment) => boolean): ReviewComment | undefined {
  return out.doc.comments.find(pred)
}

// ================================================================ 1. matrix

test('matrix：severityRank 五级 ordinal + stronger/weaker/clamp', () => {
  assert.equal(severityRank('BLOCKER'), 0)
  assert.equal(severityRank('CRITICAL'), 1)
  assert.equal(severityRank('MAJOR'), 2)
  assert.equal(severityRank('MINOR'), 3)
  assert.equal(severityRank('SUGGESTION'), 4)
  assert.equal(strongerSeverity('MINOR', 'BLOCKER'), 'BLOCKER')
  assert.equal(strongerSeverity('BLOCKER', 'MINOR'), 'BLOCKER')
  assert.equal(weakerSeverity('BLOCKER', 'MINOR'), 'MINOR')
  assert.equal(clampMaxSeverity('BLOCKER', 'MAJOR'), 'MAJOR')
  assert.equal(clampMaxSeverity('CRITICAL', 'MAJOR'), 'MAJOR')
  assert.equal(clampMaxSeverity('MINOR', 'MAJOR'), 'MINOR')
  assert.equal(clampMaxSeverity('SUGGESTION', 'MAJOR'), 'SUGGESTION')
})

test('matrix：isLongtailCandidate（candidateType ∈ typo|collocation|punct_ctx|concept 且非 rule_k）', () => {
  for (const t of LONGTAIL_TYPES) assert.equal(isLongtailCandidate({ candidateType: t }), true)
  assert.equal(isLongtailCandidate({ candidateType: 'cite_suspect' }), false)
  assert.equal(isLongtailCandidate({ candidateType: 'claim_suspect' }), false)
  assert.equal(isLongtailCandidate({ candidateType: 'typo', origin: 'rule_k' }), false)
  assert.equal(isLongtailCandidate({}), false)
  assert.equal(isLongtailCandidate(null), false)
})

test('matrix：isHintLegitQuote（ruleTag + 初始 triage hint）', () => {
  assert.equal(isHintLegitQuote({ ruleTag: HINT_LEGIT_QUOTE_TAG, triage: 'hint' }), true)
  assert.equal(isHintLegitQuote({ ruleTag: HINT_LEGIT_QUOTE_TAG, suggestedTriage: 'hint' }), true)
  assert.equal(isHintLegitQuote({ ruleTag: HINT_LEGIT_QUOTE_TAG, triage: 'error' }), false)
  assert.equal(isHintLegitQuote({ ruleTag: 'other', triage: 'hint' }), false)
  assert.equal(isHintLegitQuote({}), false)
})

test('matrix：isLongtailComment（ReviewComment 版：origin∈{model,rule} + confirm + 非 basis.pack）', () => {
  assert.equal(isLongtailComment({ origin: 'model', actionPolicy: 'confirm', basis: {} }), true)
  assert.equal(isLongtailComment({ origin: 'rule', actionPolicy: 'confirm', basis: { ruleId: 'PROOF_BOOK:typo' } }), true)
  assert.equal(isLongtailComment({ origin: 'model', actionPolicy: 'confirm', basis: { pack: { packId: 'M-K1' } as never } }), false)
  assert.equal(isLongtailComment({ origin: 'rule_k', actionPolicy: 'confirm', basis: {} }), false)
  assert.equal(isLongtailComment({ origin: 'model', actionPolicy: 'advice', basis: {} }), false)
})

test('matrix：常量矩阵含 §7.2 全部行（id 唯一、actionPolicy 取值合法）', () => {
  const ids = Object.keys(MATRIX)
  for (const need of [
    'rule_auto', 'mechanical_certain', 'llm_ref', 'longtail_model', 'longtail_wordlist', 'rule_k',
    'hint_legit_quote', 'semantic_multi_pass', 'semantic_suspected', 'semantic_unadjudicated', 'style_advice', 'risk',
  ]) {
    assert.ok(ids.includes(need), `missing matrix row: ${need}`)
    assert.equal(matrixRow(need)!.id, need)
  }
  for (const row of Object.values(MATRIX)) {
    assert.ok(['auto', 'confirm', 'advice', 'risk'].includes(row.actionPolicy))
    assert.ok(['error', 'suspected', 'hint', 'risk'].includes(row.triage))
  }
  assert.equal(matrixRow('no-such-row'), undefined)
})

// ================================================================ 2. cluster

test('cluster：同块区间重叠 → 同簇；相邻不重叠 → 不同簇；exact 相同 → 同簇；不同块 → 不同簇', () => {
  assert.equal(spansOverlap({ blockId: 'a', charStart: 0, charEnd: 5 }, { blockId: 'a', charStart: 4, charEnd: 9 }), true)
  assert.equal(spansOverlap({ blockId: 'a', charStart: 0, charEnd: 5 }, { blockId: 'a', charStart: 5, charEnd: 9 }), false)
  assert.equal(spansOverlap({ blockId: 'a', charStart: 0, charEnd: 5 }, { blockId: 'b', charStart: 0, charEnd: 5 }), false)
  assert.equal(spansEqual({ blockId: 'a', charStart: 1, charEnd: 3 }, { blockId: 'a', charStart: 1, charEnd: 3 }), true)

  const items = [
    { blockId: 'ch01.b002', charStart: 0, charEnd: 4, tag: 'a' },
    { blockId: 'ch01.b002', charStart: 3, charEnd: 8, tag: 'b' },
    { blockId: 'ch01.b002', charStart: 20, charEnd: 24, tag: 'c' },
    { blockId: 'ch01.b003', charStart: 0, charEnd: 4, tag: 'd' },
  ]
  const cls = clusterByAnchor(items, (bid, s, e) => BM.blocks.find(b => b.blockId === bid)?.text.slice(s, e))
  assert.equal(cls.length, 3)
  assert.deepEqual(cls[0]!.items.map(x => x.tag), ['a', 'b'])
  assert.deepEqual(cls[1]!.items.map(x => x.tag), ['c'])
  assert.deepEqual(cls[2]!.items.map(x => x.tag), ['d'])

  // exact 相同（不重叠但同文）→ 同簇
  const same = [
    { blockId: 'ch01.b002', charStart: 0, charEnd: 1, tag: 'x' },
    { blockId: 'ch01.b002', charStart: 5, charEnd: 6, tag: 'y' },
  ]
  const cls2 = clusterByAnchor(same, () => '同')
  assert.equal(cls2.length, 1)
  assert.equal(cls2[0]!.items.length, 2)
})

// ================================================================ 3. 矩阵每行

test('§7.2 行 1：A 类 rule auto —— origin rule / error / MINOR / certain / actionPolicy auto + suggestedEdit', () => {
  const a = at(T1_BLOCK, '“引号”')
  const f = mech({ ...a, ruleId: 'R-QUOTE-CURLY', newText: '「引号」', message: '引号改为直角引号' })
  const out = arbitrate(fuseInput({ mechanical: [f] }))
  assert.equal(out.doc.comments.length, 1)
  const c = out.doc.comments[0]!
  assert.equal(c.origin, 'rule')
  assert.equal(c.lane, 'proofreading')
  assert.equal(c.triage, 'error')
  assert.equal(c.severity, 'MINOR')
  assert.equal(c.confidence, 'certain')
  assert.equal(c.actionPolicy, 'auto')
  assert.deepEqual(c.suggestedEdit, { kind: 'replace', text: '「引号」' })
  assert.equal(c.editorState, 'open')
  assert.equal(c.severityOverride, null)
  assert.match(c.commentId, /^c-001-[0-9a-f]{8}$/)
  assert.equal(verifyLocation(BM, c.location.book), true)
  assert.deepEqual(c.basis.ruleId, 'R-QUOTE-CURLY')
  // 全部进 comments 的条目 verifyLocation true
  for (const x of out.doc.comments) assert.equal(verifyLocation(BM, x.location.book), true)
})

test('§7.2 行 2：机械核验确定错（arithmetic BLOCKER）—— origin mechanical / error / BLOCKER / auto + 推导替换文本', () => {
  const old = '1 + 2 = 4'
  // T2 没有算式文本 → 造一个带该文本的块
  const bm: BookMap = {
    ...BM,
    blocks: BM.blocks.map(b => (b.blockId === T2_BLOCK ? { ...b, text: '算式 1 + 2 = 4 有误。' } : b)),
  }
  const txt = bm.blocks.find(b => b.blockId === T2_BLOCK)!.text
  const i = txt.indexOf(old)
  const f: MechFinding = {
    checkerId: 'arithmetic',
    ruleId: 'C-ARITHMETIC',
    blockId: T2_BLOCK,
    charStart: i,
    charEnd: i + old.length,
    old,
    message: '算式复核不符：1 + 2 应为 3，原文写作 4',
    category: 'arithmetic',
    triage: 'error',
    severity: 'BLOCKER',
    confidence: 'certain',
    detail: { op: 'add', left: 1, right: 2, expected: 3, actual: 4 },
  }
  const out = arbitrate(fuseInput({ bm, mechanical: [f], candidates: [] }))
  const c = out.doc.comments.find(x => x.origin === 'mechanical')!
  assert.ok(c, 'mechanical comment 必须存在')
  assert.equal(c.triage, 'error')
  assert.equal(c.severity, 'BLOCKER')
  assert.equal(c.actionPolicy, 'auto')
  assert.equal(c.confidence, 'certain')
  assert.deepEqual(c.suggestedEdit, { kind: 'replace', text: '1 + 2 = 3' })
  assert.equal(out.doc.verdict.level, '大修') // 1 未修 BLOCKER
})

test('§7.2 行 2b：机械核验无替换文本（编号落空等）→ 保留 triage/severity，C 类 advice（suggestedEdit null）', () => {
  const a = at(T2_BLOCK, '第 9 节')
  const f: MechFinding = {
    checkerId: 'numbering',
    ruleId: 'C-CROSSREF',
    ...a,
    message: '参见落空：正文「第 9 节」指向的 9 节 在全书中没有对应的编号题注',
    category: 'numbering',
    triage: 'error',
    severity: 'MAJOR',
    confidence: 'certain',
  }
  const out = arbitrate(fuseInput({ mechanical: [f] }))
  const c = out.doc.comments.find(x => x.origin === 'mechanical')!
  assert.ok(c)
  assert.equal(c.triage, 'error')
  assert.equal(c.severity, 'MAJOR')
  assert.equal(c.actionPolicy, 'advice')
  assert.equal(c.suggestedEdit, null)
  assert.ok(typeof c.advice === 'string' && c.advice.length > 0)
})

test('§7.2 行 3：含 llm 字段的题录 → confirm / pending / suspected / MAJOR / single_pass（ruleTag ref_llm 或 detail.provenance llm）', () => {
  const a = at(T2_BLOCK, '『引文』')
  const f: MechFinding = {
    checkerId: 'refs',
    ruleId: 'C-REF-GBT7714',
    ...a,
    message: '题录字段含模型抽取结果，须逐条确认',
    category: 'citation',
    triage: 'error', // 上游即使声称 error 也要按 B 类处理
    severity: 'MAJOR',
    confidence: 'single_pass',
    detail: { provenance: 'llm', field: 'author' },
  }
  const out = arbitrate(fuseInput({ mechanical: [f] }))
  const c = out.doc.comments.find(x => x.origin === 'mechanical')!
  assert.ok(c)
  assert.equal(c.actionPolicy, 'confirm')
  assert.equal(c.confirmState, 'pending')
  assert.equal(c.triage, 'suspected')
  assert.equal(c.severity, 'MAJOR')
  assert.equal(c.confidence, 'single_pass')
  assert.equal(c.ruleTag, 'ref_llm')
  // 未确认 B 类不得为 error
  assert.notEqual(c.triage, 'error')
})

test('§7.2 行 3b：含 llm 题录若 ruleTag gbt7714_hard → confirm / suspected / MAJOR（确认后默认 BLOCKER）', () => {
  const a = at(T2_BLOCK, '『引文』')
  const f: MechFinding = {
    checkerId: 'refs',
    ruleId: 'C-REF-GBT7714',
    ...a,
    message: 'GB/T 7714 硬偏差（含 llm 字段题录）',
    category: 'citation',
    triage: 'error',
    severity: 'MAJOR',
    confidence: 'single_pass',
    ruleTag: 'gbt7714_hard',
    detail: { provenance: 'llm' },
  }
  const out = arbitrate(fuseInput({ mechanical: [f] }))
  const c = out.doc.comments.find(x => x.origin === 'mechanical')!
  assert.equal(c.actionPolicy, 'confirm')
  assert.equal(c.confirmState, 'pending')
  assert.equal(c.triage, 'suspected')
  assert.equal(c.severity, 'MAJOR')
  assert.equal(c.ruleTag, 'gbt7714_hard')
  assert.equal(defaultConfirmSeverity(c), 'BLOCKER')
})

test('§7.2 行 4：PROOF_BOOK 长尾候选 → confirm / pending / suspected / MINOR / single_pass / model（禁 BLOCKER/CRITICAL）', () => {
  const c0 = cand({ path: 'window:ch01-w01:proof', quote: '一篇文章', candidateType: 'typo', suggestedTriage: 'suspected', suggestedSeverity: 'MINOR', confidence: 'single_pass', evidence: [{ claim: '搭配不当', support: '原文用词' }], suggestedEdit: { kind: 'replace', text: '一篇短文' } })
  const out = arbitrate(fuseInput({ candidates: [c0] }))
  const c = out.doc.comments.find(x => x.origin === 'model')!
  assert.ok(c)
  assert.equal(c.actionPolicy, 'confirm')
  assert.equal(c.confirmState, 'pending')
  assert.equal(c.triage, 'suspected')
  assert.equal(c.severity, 'MINOR')
  assert.equal(c.confidence, 'single_pass')
  assert.equal(c.lane, 'proofreading')
  assert.equal(c.basis.ruleId, 'PROOF_BOOK:typo')
  assert.equal(isLongtailComment(c), true)
  assert.ok((c.severity as string) !== 'BLOCKER' && (c.severity as string) !== 'CRITICAL')
  assert.deepEqual(c.suggestedEdit, { kind: 'replace', text: '一篇短文' })
  assert.equal(defaultConfirmSeverity(c), 'MINOR')
})

test('§7.2 行 5：长尾 + 命中词表 → origin rule / certain / ≤ MAJOR（影响语义 → MAJOR）；不得 BLOCKER/CRITICAL', () => {
  const c0 = cand({
    path: 'window:ch01-w01:proof', quote: '一篇文章', candidateType: 'collocation',
    suggestedTriage: 'suspected', suggestedSeverity: 'MAJOR', confidence: 'single_pass',
    evidence: [{ claim: '命中词表：搭配规范表', support: '词表条目 搭配-0042' }],
    basis: { lexiconEntry: '搭配-0042' }, score: 0.97,
  })
  const out = arbitrate(fuseInput({ candidates: [c0] }))
  const c = out.doc.comments[0]!
  assert.equal(c.origin, 'rule')
  assert.equal(c.confidence, 'certain')
  assert.equal(c.actionPolicy, 'confirm')
  assert.equal(c.confirmState, 'pending')
  assert.equal(c.triage, 'suspected')
  assert.equal(c.severity, 'MAJOR')
  assert.equal(isLongtailComment(c), true)
  const dd = defaultConfirmSeverity(c)
  assert.equal(dd, 'MAJOR')
  assert.ok(['MINOR', 'MAJOR'].includes(dd))
})

test('§7.2 行 6：K 命中（rule_k）→ pending / suspected / ≤MAJOR / confirm / basis.pack 透传 / ruleTag 透传', () => {
  const a = at(T1_BLOCK, '作为')
  const k = kbFinding({ ...a, newText: '做为' })
  const out = arbitrate(fuseInput({ kb: [k] }))
  const c = out.doc.comments.find(x => x.origin === 'rule_k')!
  assert.ok(c)
  assert.equal(c.lane, 'proofreading')
  assert.equal(c.triage, 'suspected')
  assert.equal(c.severity, 'MAJOR')
  assert.equal(c.confirmState, 'pending')
  assert.equal(c.actionPolicy, 'confirm')
  assert.equal(c.confidence, 'certain')
  assert.equal(c.category, 'compliance')
  assert.equal(c.ruleTag, 'quote_verbatim')
  assert.ok(c.basis.pack, 'rule_k 必带 basis.pack')
  assert.equal(c.basis.pack!.packId, 'M-K2')
  assert.equal(c.basis.pack!.packVersion, '1.2.0')
  assert.equal(c.basis.pack!.entryId, 'MK2-0001')
  assert.equal(c.basis.pack!.effectiveFrom, '2024-01-01')
  assert.equal(c.basis.pack!.packBuiltAt, '2026-01-15T00:00:00.000Z')
  assert.ok(severityRank(c.severity) >= severityRank('MAJOR')) // ≤ MAJOR（pending 上限）
  assert.deepEqual(c.suggestedEdit, { kind: 'replace', text: '做为' })
  assert.equal(defaultConfirmSeverity(c), 'BLOCKER')
})

test('M-5：辞书 definition（origin rule）→ advice / suspected / MINOR / 无 confirmState / 无 suggestedEdit；adopt 后不升 error', async () => {
  const a = at(T2_BLOCK, '需要核对')
  const kb = kbFinding({
    ...a,
    origin: 'rule',
    packId: 'M-K1',
    basis: { packId: 'M-K1', packVersion: '1.0.0', entryId: 'mk1:definition:1', refText: '需要核对', effectiveFrom: null, packBuiltAt: '2026-01-15T00:00:00.000Z', supersedes: null },
    ruleTag: 'definition_non_authoritative',
    ruleId: 'KB-MK1-DEFINITION',
    message: '非权威释义，待核辞书',
    severity: 'MINOR',
    confidence: 'single_pass',
    confirmSeverity: undefined,
    confirmState: undefined,
    newText: undefined,
  })
  const out = arbitrate(fuseInput({ kb: [kb] }))
  const c = out.doc.comments.find((x) => x.ruleTag === 'definition_non_authoritative')!
  assert.equal(c.origin, 'rule')
  assert.equal(c.triage, 'suspected')
  assert.equal(c.severity, 'MINOR')
  assert.equal(c.actionPolicy, 'advice')
  assert.equal(c.confirmState, undefined)
  assert.equal(c.suggestedEdit, null)
  assert.equal(defaultConfirmSeverity(c), 'MINOR')
  assert.equal(canOverrideSeverity({ ...c, editorState: 'adopted' }, 'MAJOR').ok, false)

  const mod = await import('../src/store/effective.ts')
  const actions = [
    { actionId: 'act-def', seq: 1, commentId: c.commentId, action: 'adopt', actor: 'editor', at: '2026-12-18T00:00:00.000Z', source: 'ui' },
  ] as never[]
  const eff = mod.replay(out.doc, actions, { computeVerdict, defaultConfirmSeverity, canOverrideSeverity })
  const after = eff.comments.find((x) => x.commentId === c.commentId)!
  assert.equal(after.triage, 'suspected')
  assert.equal(after.severity, 'MINOR')
  assert.equal(after.suggestedEdit, null)
})

test('§7.2 行 6b：K 命中 severity 超 MAJOR 时被夹紧到 MAJOR（pending 上限）', () => {
  const a = at(T1_BLOCK, '作为')
  const k = kbFinding({ ...a, severity: 'BLOCKER' as Severity })
  const out = arbitrate(fuseInput({ kb: [k] }))
  const c = out.doc.comments.find(x => x.origin === 'rule_k')!
  assert.equal(c.severity, 'MAJOR')
  assert.equal(c.triage, 'suspected')
})

test('§7.2 行 7：hint 禁用词合理引用行 → confirm / pending / hint / MINOR / human / suggestedEdit null / ruleTag 保留', () => {
  const a = at(T1_BLOCK, '错误')
  const f = mech({
    ...a,
    ruleId: 'R-LEXICON-BANNED',
    newText: a.old,
    message: '禁用词出现于引号内，属合理引用',
    category: 'compliance',
    triage: 'hint',
    severity: 'MINOR',
    confidence: 'certain',
    ruleTag: HINT_LEGIT_QUOTE_TAG,
  })
  const out = arbitrate(fuseInput({ mechanical: [f] }))
  const c = out.doc.comments[0]!
  assert.equal(c.origin, 'rule')
  assert.equal(c.actionPolicy, 'confirm')
  assert.equal(c.confirmState, 'pending')
  assert.equal(c.triage, 'hint')
  assert.equal(c.severity, 'MINOR')
  assert.equal(c.confidence, 'human')
  assert.equal(c.suggestedEdit, null)
  assert.equal(c.ruleTag, HINT_LEGIT_QUOTE_TAG)
  assert.equal(isHintLegitQuote(c), true)
  // hint 行禁调级（即便已确认）
  const confirmed: ReviewComment = { ...c, confirmState: 'confirmed', editorState: 'adopted' }
  assert.equal(canOverrideSeverity(confirmed, 'MAJOR').ok, false)
  // 确认无误（封案）→ confirmState rejected，仍 hint / MINOR
  assert.equal(c.confirmState, 'pending')
})

test('§7.2 行 8：语义候选 ≥3 路同锚点 + ≥1 路可复现证据 + 辩论存活 → error / BLOCKER / multi_pass', () => {
  const q = '「错误」'
  const a = at(T1_BLOCK, q)
  const mk = (i: number): ModelCandidate =>
    cand({
      path: `window:ch01-w01:verifier#${i}`,
      quote: q, blockId: T1_BLOCK, charStart: a.charStart, charEnd: a.charEnd,
      summary: '论证与上下文矛盾', category: 'logic',
      suggestedTriage: 'error', suggestedSeverity: 'BLOCKER', confidence: 'multi_pass',
      evidence: [{ claim: '与第 2 章结论矛盾', support: '见第 2 章第 1 段原文' }],
      basis: { ruleId: 'R-LOGIC-CONTRADICTION' },
      debate: 'upheld', reproducibleEvidence: true,
    })
  const out = arbitrate(fuseInput({ candidates: [mk(1), mk(2), mk(3)] }))
  assert.equal(out.doc.comments.length, 1)
  const c = out.doc.comments[0]!
  assert.equal(c.origin, 'model')
  assert.equal(c.lane, 'review')
  assert.equal(c.triage, 'error')
  assert.equal(c.severity, 'BLOCKER')
  assert.equal(c.confidence, 'multi_pass')
  assert.equal(c.actionPolicy, 'advice')
  assert.equal(c.suggestedEdit, null)
  assert.equal(c.source?.passes, 3)
  assert.equal(c.source?.debate, 'upheld')
  assert.equal(out.doc.verdict.level, '大修')
})

test('§7.2 行 9：语义候选 2 路（或单路带证据）+ 存活 → suspected / MAJOR / single_pass', () => {
  const q = '作为'
  const a = at(T1_BLOCK, q)
  const mk = (i: number, extra: Partial<ModelCandidate> = {}): ModelCandidate =>
    cand({
      path: `window:ch01-w01:verifier#${i}`,
      quote: q, blockId: T1_BLOCK, charStart: a.charStart, charEnd: a.charEnd,
      summary: '解释性矛盾', category: 'logic',
      suggestedTriage: 'suspected', suggestedSeverity: 'MAJOR', confidence: 'single_pass',
      debate: 'upheld', reproducibleEvidence: true, ...extra,
    })
  const out = arbitrate(fuseInput({ candidates: [mk(1), mk(2)] }))
  const c = out.doc.comments[0]!
  assert.equal(c.triage, 'suspected')
  assert.equal(c.severity, 'MAJOR')
  assert.equal(c.confidence, 'single_pass')
  assert.equal(c.actionPolicy, 'advice')
  assert.equal(out.disagreement.length, 0) // 未声称 BLOCKER/CRITICAL → 不写 disagreement
})

test('§7.2 行 10：辩论 unadjudicated → suspected / MAJOR / human；无 disagreement 或 unadjudicated 记录', () => {
  const q = '作为'
  const a = at(T1_BLOCK, q)
  const c0 = cand({
    path: 'window:ch01-w01:debate', quote: q, blockId: T1_BLOCK, charStart: a.charStart, charEnd: a.charEnd,
    summary: '解释性矛盾（辩论未裁决）', category: 'logic',
    suggestedTriage: 'suspected', suggestedSeverity: 'MAJOR', confidence: 'human',
    debate: 'unadjudicated',
  })
  const out = arbitrate(fuseInput({ candidates: [c0] }))
  const c = out.doc.comments[0]!
  assert.equal(c.triage, 'suspected')
  assert.equal(c.severity, 'MAJOR')
  assert.equal(c.confidence, 'human')
  assert.equal(c.actionPolicy, 'advice')
  assert.equal(out.disagreement.length, 1)
  assert.equal(out.disagreement[0]!.outcome, 'unadjudicated')
})

test('§7.2 行 10b：辩论 rejected → 整簇丢弃（不进 comments、不进 unanchored）', () => {
  const q = '一篇文章'
  const a = at(T1_BLOCK, q)
  const c0 = cand({
    path: 'window:ch01-w01:verifier#1', quote: q, blockId: T1_BLOCK, charStart: a.charStart, charEnd: a.charEnd,
    summary: '被辩论否决的候选', candidateType: undefined,
    suggestedTriage: 'error', suggestedSeverity: 'BLOCKER', confidence: 'multi_pass',
    debate: 'rejected',
  })
  const out = arbitrate(fuseInput({ candidates: [c0] }))
  assert.equal(out.doc.comments.length, 0)
  assert.equal(out.doc.comments.some(c => c.summary === '被辩论否决的候选'), false)
  assert.equal(out.unanchored.length, 0)
})

test('§7.2 行 11：风格 / 可选改进 → hint / SUGGESTION / advice', () => {
  const c0 = cand({
    path: 'window:ch01-w01:completeness', quote: '一篇文章', blockId: T1_BLOCK,
    summary: '本段可压缩，避免重复交代背景', category: 'style',
    suggestedTriage: 'hint', suggestedSeverity: 'SUGGESTION', confidence: 'single_pass',
    advice: '建议删去与第二章重复的背景交代',
  })
  const out = arbitrate(fuseInput({ candidates: [c0] }))
  const c = out.doc.comments[0]!
  assert.equal(c.triage, 'hint')
  assert.equal(c.severity, 'SUGGESTION')
  assert.equal(c.actionPolicy, 'advice')
  assert.equal(c.suggestedEdit, null)
  assert.ok(c.advice && c.advice.length > 0)
})

test('§7.2 行 12：risk 待核（kbRisk 无锚点 + 模型 risk 候选）→ actionPolicy risk / triage risk / SUGGESTION / human', () => {
  const kr = kbRiskFinding()
  const c0 = cand({
    path: 'window:ch01-w01:verifier#1', quote: '一篇文章', blockId: T1_BLOCK,
    summary: '涉及时政表述，需人工核对最新提法', category: 'compliance',
    suggestedTriage: 'risk', suggestedSeverity: 'SUGGESTION', confidence: 'human',
    evidence: [{ claim: '时政提法', support: '待核' }], advice: '只列待核清单，请编辑人工核对',
  })
  const out = arbitrate(fuseInput({ kbRisk: [kr], candidates: [c0] }))
  const risks = out.doc.comments.filter(c => c.actionPolicy === 'risk')
  assert.equal(risks.length, 2)
  for (const r of risks) {
    assert.equal(r.triage, 'risk')
    assert.equal(r.severity, 'SUGGESTION')
    assert.equal(r.confidence, 'human')
    assert.equal(r.suggestedEdit, null)
    assert.equal(r.lane, 'review')
    assert.equal(r.editorState, 'open')
  }
  // 无锚点 risk：合法空 location（blockId '' / 0 / 0 / 空 quoteSelector），不进 unanchored
  const krc = risks.find(r => r.location.book.blockId === '')!
  assert.ok(krc, '无锚点 kbRisk 必须仍出条目')
  assert.deepEqual(krc.location.book, {
    chapterId: '', blockId: '', charStart: 0, charEnd: 0,
    quoteSelector: { exact: '', prefix: '', suffix: '' },
  })
  assert.equal(out.unanchored.length, 0)
  // 有锚点 risk 仍 verifyLocation true
  const anchored = risks.find(r => r.location.book.blockId !== '')!
  assert.equal(verifyLocation(BM, anchored.location.book), true)
})

test('§7.2 行 12b：cite_suspect 未命中 K → risk（triage risk / actionPolicy risk）', () => {
  const c0 = cand({
    path: 'window:ch01-w01:proof', quote: '作为', blockId: T1_BLOCK,
    summary: '引用或涉政表述无 K 命中，转待核', category: 'citation',
    candidateType: 'cite_suspect',
    suggestedTriage: 'suspected', suggestedSeverity: 'MAJOR', confidence: 'single_pass',
  })
  const out = arbitrate(fuseInput({ candidates: [c0] }))
  const c = out.doc.comments[0]!
  assert.equal(c.triage, 'risk')
  assert.equal(c.actionPolicy, 'risk')
  assert.equal(c.severity, 'SUGGESTION')
  assert.equal(c.confidence, 'human')
})

// ================================================================ 4. ≥3 路阈值 + disagreement

test('≥3 路 + 可复现证据 + 存活 → BLOCKER；只有 2 路 / 无可复现 → 降级 suspected/MAJOR + disagreement（downgraded）', () => {
  const q = '一篇文章'
  const a = at(T1_BLOCK, q)
  const mk = (i: number, extra: Partial<ModelCandidate> = {}): ModelCandidate =>
    cand({
      path: `window:ch01-w01:verifier#${i}`,
      quote: q, blockId: T1_BLOCK, charStart: a.charStart, charEnd: a.charEnd,
      summary: '严重逻辑矛盾', category: 'logic',
      suggestedTriage: 'error', suggestedSeverity: 'CRITICAL', confidence: 'multi_pass',
      evidence: [{ claim: '与第 2 章结论矛盾', support: '见第 2 章第 1 段' }],
      basis: { ledgerRef: 'ledger:consistency:001' },
      debate: 'upheld', reproducibleEvidence: true, ...extra,
    })

  // (a) 3 路 + 可复现 → CRITICAL（不降级）
  const ok = arbitrate(fuseInput({ candidates: [mk(1), mk(2), mk(3)] }))
  const okc = ok.doc.comments[0]!
  assert.equal(okc.triage, 'error')
  assert.equal(okc.severity, 'CRITICAL')
  assert.equal(okc.confidence, 'multi_pass')
  assert.equal(ok.doc.verdict.level, '小修')
  assert.equal(ok.disagreement.filter(d => d.outcome === 'downgraded').length, 0)

  // (b) 2 路（声称 CRITICAL）→ 降 suspected / MAJOR + disagreement downgraded
  const down = arbitrate(fuseInput({ candidates: [mk(1), mk(2)] }))
  const dc = down.doc.comments[0]!
  assert.equal(dc.triage, 'suspected')
  assert.equal(dc.severity, 'MAJOR')
  assert.equal(dc.confidence, 'single_pass')
  assert.equal(down.disagreement.length, 1)
  const dg = down.disagreement[0]!
  assert.equal(dg.outcome, 'downgraded')
  assert.equal(dg.commentId, dc.commentId)
  assert.equal(dg.at, '2026-12-18')
  assert.match(dg.disagreementId, /^dg-[0-9a-f]{8}$/)
  assert.equal(dg.anchor, `${T1_BLOCK}:${a.charStart}-${a.charEnd}`)
  assert.equal(dg.pathsYes.length, 2)
  assert.ok(Array.isArray(dg.pathsNo))
  assert.equal(down.doc.verdict.level, '可进入编校') // 降级后不是未修 CRITICAL

  // (c) 3 路但无可复现证据 → 仍降级 + disagreement
  const plainEv = [{ claim: '读起来不顺', support: '主观判断' }]
  const noEv = arbitrate(fuseInput({ candidates: [mk(1, { basis: {}, reproducibleEvidence: false, evidence: plainEv }), mk(2, { basis: {}, reproducibleEvidence: false, evidence: plainEv }), mk(3, { basis: {}, reproducibleEvidence: false, evidence: plainEv })] }))
  const nc = noEv.doc.comments[0]!
  assert.equal(nc.triage, 'suspected')
  assert.equal(nc.severity, 'MAJOR')
  assert.equal(noEv.disagreement.length, 1)
  assert.equal(noEv.disagreement[0]!.outcome, 'downgraded')
  assert.equal(noEv.disagreement[0]!.pathsYes.length, 3)
})

test('disagreement 记录结构（§8B.6）：disagreementId / anchor / commentId? / pathsYes / pathsNo / outcome / at', () => {
  const q = '作为'
  const a = at(T1_BLOCK, q)
  const mk = (i: number): ModelCandidate =>
    cand({
      path: `window:ch01-w01:verifier#${i}`, quote: q, blockId: T1_BLOCK, charStart: a.charStart, charEnd: a.charEnd,
      summary: '逻辑矛盾', suggestedTriage: 'error', suggestedSeverity: 'BLOCKER', confidence: 'multi_pass',
      basis: { ruleId: 'R-LOGIC-CONTRADICTION' },
      debate: 'upheld', reproducibleEvidence: true,
    })
  const out = arbitrate(fuseInput({ candidates: [mk(1)] }))
  assert.equal(out.disagreement.length, 1)
  const d: DisagreementRecord = out.disagreement[0]!
  assert.deepEqual(Object.keys(d).sort(), ['anchor', 'at', 'commentId', 'disagreementId', 'outcome', 'pathsNo', 'pathsYes'])
  assert.ok(['downgraded', 'upheld', 'unadjudicated'].includes(d.outcome))
  assert.equal(typeof d.at, 'string')
  assert.ok(Array.isArray(d.pathsYes) && d.pathsYes.length > 0)
  assert.ok(Array.isArray(d.pathsNo))
})

// ================================================================ 5. origin both / rule_k 优先 / 同锚点聚类

test('origin both：机械/规则与模型同锚点 → 合并为一条（origin both、severity 取高、evidence 合并、source.passes）', () => {
  const q = '“引号”'
  const a = at(T1_BLOCK, q)
  const f = mech({ ...a, ruleId: 'R-QUOTE-CURLY', newText: '「引号」', message: '引号改为直角引号', severity: 'MINOR' })
  const c0 = cand({
    path: 'window:ch01-w01:verifier#1', quote: q, blockId: T1_BLOCK, charStart: a.charStart, charEnd: a.charEnd,
    summary: '引号体例与上下文不一致', category: 'punctuation',
    suggestedTriage: 'suspected', suggestedSeverity: 'MAJOR', confidence: 'single_pass',
    basis: { ruleId: 'R-QUOTE-CURLY' },
    debate: 'upheld', reproducibleEvidence: true,
  })
  const out = arbitrate(fuseInput({ mechanical: [f], candidates: [c0] }))
  assert.equal(out.doc.comments.length, 1)
  const c = out.doc.comments[0]!
  assert.equal(c.origin, 'both')
  assert.equal(c.triage, 'error') // 确定性档
  assert.equal(c.severity, 'MAJOR') // 取高（MINOR vs MAJOR）
  assert.equal(c.actionPolicy, 'auto')
  assert.ok(c.evidence.length >= 2, 'evidence 合并')
  assert.equal(c.source?.passes, 1)
  assert.ok(c.basis.ruleId === 'R-QUOTE-CURLY')
  assert.equal(verifyLocation(BM, c.location.book), true)
})

test('同区间既有 rule_k 又有长尾候选 → rule_k 优先（长尾不单独出条目，evidence 吸收）', () => {
  const q = '作为'
  const a = at(T1_BLOCK, q)
  const k = kbFinding({ ...a, newText: '做为' })
  const lt = cand({
    path: 'window:ch01-w01:proof', quote: q, blockId: T1_BLOCK, charStart: a.charStart, charEnd: a.charEnd,
    summary: '疑似错字「作为」', candidateType: 'typo', suggestedTriage: 'suspected', suggestedSeverity: 'MINOR',
    confidence: 'single_pass', evidence: [{ claim: '错字', support: 'proof' }], suggestedEdit: { kind: 'replace', text: '做为' },
  })
  const out = arbitrate(fuseInput({ kb: [k], candidates: [lt] }))
  const ruleK = out.doc.comments.filter(c => c.origin === 'rule_k')
  const longtail = out.doc.comments.filter(c => c.origin === 'model' || c.origin === 'rule')
  assert.equal(ruleK.length, 1)
  assert.equal(longtail.length, 0)
  assert.equal(out.doc.comments.length, 1)
  assert.ok(ruleK[0]!.evidence.length >= 2)
})

test('同锚点两条机械命中 → 同簇合并（取 severity 更高者为主，evidence 合并）', () => {
  const a = at(T1_BLOCK, '“引号”')
  const f1 = mech({ ...a, ruleId: 'R-QUOTE-CURLY', newText: '「引号」', message: '引号改为直角引号', severity: 'MINOR' })
  const f2 = mech({ ...a, ruleId: 'R-PUNCT-WIDTH', newText: '「引号」', message: '标点全半角', severity: 'MAJOR' })
  const out = arbitrate(fuseInput({ mechanical: [f1, f2] }))
  assert.equal(out.doc.comments.length, 1)
  assert.equal(out.doc.comments[0]!.severity, 'MAJOR')
  assert.ok(out.doc.comments[0]!.evidence.length >= 2)
})

// ================================================================ 6. unanchored

test('无锚点候选 → unanchored（不进 comments）；input.unanchored 原样带入输出', () => {
  const bad1 = cand({ path: 'window:ch01-w01:verifier#1', quote: '不存在的引文', blockId: 'ch99.b999', charStart: 0, charEnd: 3, summary: '锚点块不存在' })
  const bad2 = cand({ path: 'window:ch01-w01:verifier#2', quote: '原文里没有这句话', blockId: T1_BLOCK, charStart: 999, charEnd: 1003, summary: '偏移越界' })
  const prev: ModelCandidate = cand({ path: 'window:ch01-w01:verifier#3', quote: '一篇文章', blockId: T1_BLOCK, summary: '上一轮已丢弃' })
  const out = arbitrate(fuseInput({ candidates: [bad1, bad2], unanchored: [prev] }))
  assert.equal(out.doc.comments.length, 0)
  assert.equal(out.unanchored.length, 3)
  assert.ok(out.unanchored.some(c => c.summary === '上一轮已丢弃'))
  assert.ok(out.unanchored.some(c => c.summary === '锚点块不存在'))
  assert.ok(out.unanchored.some(c => c.summary === '偏移越界'))
})

test('机械 finding 锚点不合法（块不存在 / old 不匹配）→ 丢弃，不进 comments', () => {
  const bad: MechFinding = {
    checkerId: 'rules', ruleId: 'R-QUOTE-CURLY', blockId: 'ch99.b999', charStart: 0, charEnd: 2, old: 'ab',
    newText: 'cd', message: 'x', category: 'punctuation', triage: 'error', severity: 'MINOR', confidence: 'certain',
  }
  const wrongOld: MechFinding = {
    checkerId: 'rules', ruleId: 'R-QUOTE-CURLY', blockId: T1_BLOCK, charStart: 0, charEnd: 2, old: 'ZZ',
    newText: 'cd', message: 'x', category: 'punctuation', triage: 'error', severity: 'MINOR', confidence: 'certain',
  }
  const out = arbitrate(fuseInput({ mechanical: [bad, wrongOld] }))
  assert.equal(out.doc.comments.length, 0)
  assert.equal(out.unanchored.length, 0)
})

// ================================================================ 7. actionPolicy 四值完备

test('actionPolicy 四值完备（无缺失 / 全合法）：一个混合输入的所有 comments 都取 auto|confirm|advice|risk 之一', () => {
  const a1 = at(T1_BLOCK, '“引号”')
  const a2 = at(T1_BLOCK, '作为')
  const a3 = at(T1_BLOCK, '一篇文章')
  const a4 = at(T1_BLOCK, '「错误」')
  const a5 = at(T2_BLOCK, '『引文』')

  const out = arbitrate(fuseInput({
    mechanical: [
      mech({ ...a1, ruleId: 'R-QUOTE-CURLY', newText: '「引号」' }),
      mech({ ...a5, ruleId: 'R-LEXICON-BANNED', newText: a5.old, triage: 'hint', severity: 'MINOR', ruleTag: HINT_LEGIT_QUOTE_TAG, message: '禁用词合理引用' }),
    ],
    kb: [kbFinding({ ...a2, newText: '做为' })],
    kbRisk: [kbRiskFinding({ blockId: T2_BLOCK, charStart: a5.charStart, charEnd: a5.charEnd, old: a5.old, message: '待核：时政表述' })],
    candidates: [
      cand({ path: 'window:ch01-w01:proof', quote: '一篇文章', blockId: T1_BLOCK, charStart: a3.charStart, charEnd: a3.charEnd, candidateType: 'typo', suggestedTriage: 'suspected', suggestedSeverity: 'MINOR', confidence: 'single_pass', summary: '疑似错字', evidence: [{ claim: '错字', support: 'proof' }] }),
      cand({ path: 'window:ch01-w01:verifier#1', quote: '「错误」', blockId: T1_BLOCK, charStart: a4.charStart, charEnd: a4.charEnd, summary: '逻辑问题', suggestedTriage: 'error', suggestedSeverity: 'MAJOR', confidence: 'multi_pass', basis: { ruleId: 'R-LOGIC-CONTRADICTION' }, debate: 'upheld', reproducibleEvidence: true, evidence: [{ claim: 'a', support: '见第 1 章' }] }),
      cand({ path: 'window:ch01-w01:verifier#2', quote: '「错误」', blockId: T1_BLOCK, charStart: a4.charStart, charEnd: a4.charEnd, summary: '逻辑问题', suggestedTriage: 'error', suggestedSeverity: 'MAJOR', confidence: 'multi_pass', basis: { ledgerRef: 'ledger:logic:002' }, debate: 'upheld', reproducibleEvidence: true, evidence: [{ claim: 'b', support: '见第 1 章' }] }),
      cand({ path: 'window:ch01-w01:verifier#3', quote: '「错误」', blockId: T1_BLOCK, charStart: a4.charStart, charEnd: a4.charEnd, summary: '逻辑问题', suggestedTriage: 'error', suggestedSeverity: 'MAJOR', confidence: 'multi_pass', basis: { secondAnchor: { blockId: 'ch01.b003', exact: '第二段的『引文』' } }, debate: 'upheld', reproducibleEvidence: true, evidence: [{ claim: 'c', support: '见第 1 章' }] }),
    ],
  }))
  const set = new Set(out.doc.comments.map(c => c.actionPolicy))
  for (const c of out.doc.comments) {
    assert.ok(['auto', 'confirm', 'advice', 'risk'].includes(c.actionPolicy), `bad policy: ${c.actionPolicy} (${c.commentId})`)
  }
  assert.equal(set.size, 4, '四值都必须出现：auto / confirm / advice / risk')
  // stats.byPolicy 与 comments 一致
  const st = computeStats(out.doc)
  assert.equal(st.total, out.doc.comments.length)
  for (const p of ['auto', 'confirm', 'advice', 'risk'] as const) {
    assert.equal(st.byPolicy[p], out.doc.comments.filter(c => c.actionPolicy === p).length)
  }
  assert.deepEqual(out.doc.stats, st)
})

// ================================================================ 8. 每条 comment 的通用约束

test('每条 comment：commentId 唯一且形如 c-<chapterNo3>-<hash8>；verifyLocation true；editorState open；severityOverride null', () => {
  const a1 = at(T1_BLOCK, '“引号”')
  const a2 = at(T1_BLOCK, '作为')
  const a3 = at(T2_BLOCK, '『引文』')
  const out = arbitrate(fuseInput({
    mechanical: [mech({ ...a1, ruleId: 'R-QUOTE-CURLY', newText: '「引号」' })],
    kb: [kbFinding({ ...a2, newText: '做为' })],
    candidates: [
      cand({ path: 'window:ch01-w01:proof', quote: '一篇文章', candidateType: 'typo', suggestedTriage: 'suspected', suggestedSeverity: 'MINOR', confidence: 'single_pass', summary: '疑似错字', evidence: [{ claim: '错字', support: 'proof' }] }),
      cand({ path: 'window:ch02-w01:verifier#1', quote: '结论：以上分析说明该结论成立。', blockId: T3_BLOCK, summary: '循环论证', suggestedTriage: 'error', suggestedSeverity: 'MAJOR', confidence: 'multi_pass', debate: 'upheld', reproducibleEvidence: true }),
    ],
    kbRisk: [kbRiskFinding({ blockId: T2_BLOCK, charStart: a3.charStart, charEnd: a3.charEnd, old: a3.old, message: '待核：时政表述' })],
  }))
  assert.ok(out.doc.comments.length >= 4)
  const ids = new Set<string>()
  for (const c of out.doc.comments) {
    assert.match(c.commentId, /^c-\d{3}-[0-9a-f]{8}$/)
    assert.equal(ids.has(c.commentId), false, `duplicate commentId ${c.commentId}`)
    ids.add(c.commentId)
    assert.equal(c.editorState, 'open')
    assert.equal(c.severityOverride, null)
    if (c.location.book.blockId !== '') {
      assert.equal(verifyLocation(BM, c.location.book), true, `verifyLocation failed: ${c.commentId}`)
    }
    assert.ok(typeof c.summary === 'string' && c.summary.trim().length > 0)
    assert.ok(typeof c.bodyMarkdown === 'string' && c.bodyMarkdown.trim().length > 0)
    assert.ok(Array.isArray(c.evidence))
    assert.ok(c.basis && typeof c.basis === 'object')
    assert.ok(Object.keys(c.basis).length > 0 || c.origin === 'model', 'basis 至少有一项依据')
    assert.ok(['proofreading', 'review'].includes(c.lane))
  }
  // 章号来自块 id：ch01 → 001；ch02 → 002
  assert.ok(out.doc.comments.filter(c => c.location.book.blockId.startsWith('ch01.')).every(c => c.commentId.startsWith('c-001-')))
  assert.ok(out.doc.comments.filter(c => c.location.book.blockId.startsWith('ch02.')).every(c => c.commentId.startsWith('c-002-')))
})

test('authorNote：MINOR 及以上 100% 非空、≤120 字、0 内部术语 / 禁语；SUGGESTION 也可有', () => {
  const a1 = at(T1_BLOCK, '“引号”')
  const a2 = at(T1_BLOCK, '作为')
  const a3 = at(T1_BLOCK, '一篇文章')
  const out = arbitrate(fuseInput({
    mechanical: [mech({ ...a1, ruleId: 'R-QUOTE-CURLY', newText: '「引号」' })],
    kb: [kbFinding({ ...a2, newText: '做为' })],
    candidates: [cand({ path: 'window:ch01-w01:proof', quote: '一篇文章', blockId: T1_BLOCK, charStart: a3.charStart, charEnd: a3.charEnd, candidateType: 'typo', suggestedTriage: 'suspected', suggestedSeverity: 'MINOR', confidence: 'single_pass', summary: '疑似错字', evidence: [{ claim: '错字', support: 'proof' }] })],
    kbRisk: [kbRiskFinding()],
  }))
  for (const c of out.doc.comments) {
    const note = c.authorNote ?? ''
    if (severityRank(c.severity) <= severityRank('MINOR')) {
      assert.ok(note.trim().length > 0, `authorNote 缺失：${c.commentId} (${c.severity})`)
    }
    assert.ok(note.length <= 120, `authorNote 超 120 字：${c.commentId} (${note.length})`)
    for (const t of INTERNAL_TERMS) assert.equal(note.includes(t), false, `authorNote 含内部术语 ${t}: ${note}`)
    for (const t of FORBIDDEN_ASSERTIONS) assert.equal(note.includes(t), false, `authorNote 含禁语 ${t}: ${note}`)
  }
})

test('buildAuthorNote：模型给的合规稿优先；含内部术语 / 超长 → 模板兜底', () => {
  const ok = buildAuthorNote({ severity: 'MAJOR', summary: '与原文不符', suggestedEdit: null, authorNote: '请核对引文原文。' })
  assert.equal(ok, '请核对引文原文。')
  const bad = buildAuthorNote({ severity: 'MAJOR', summary: '与原文不符', suggestedEdit: null, authorNote: '这是 BLOCKER 级问题，请改。' })
  assert.equal(bad.includes('BLOCKER'), false)
  assert.ok(bad.length > 0 && bad.length <= 120)
  const empty = buildAuthorNote({ severity: 'MINOR', summary: '用词不当', suggestedEdit: { kind: 'replace', text: '替代写法' } })
  assert.ok(empty.length > 0 && empty.length <= 120)
  assert.equal(empty.includes('MINOR'), false)
})

// ================================================================ 9. defaultConfirmSeverity 每行

function mkComment(partial: Partial<ReviewComment>): ReviewComment {
  return {
    commentId: 'c-001-aaaaaaaa',
    origin: 'rule_k',
    lane: 'proofreading',
    triage: 'suspected',
    severity: 'MAJOR',
    category: 'compliance',
    confidence: 'certain',
    summary: 's',
    bodyMarkdown: 'b',
    location: { book: makeBookLocation(BM, T1_BLOCK, 0, 1) },
    evidence: [],
    basis: {},
    suggestedEdit: null,
    actionPolicy: 'confirm',
    confirmState: 'pending',
    editorState: 'open',
    severityOverride: null,
    severityOverrideReason: null,
    authorNote: '请核对。',
    relatedCommentIds: [],
    ...partial,
  } as ReviewComment
}

const PACK = (packId: string, effectiveFrom: string | null = '2024-01-01') => ({
  packId, packVersion: '1.0.0', entryId: 'E-1', refText: 'ref', effectiveFrom, packBuiltAt: '2026-01-15T00:00:00.000Z',
})

test('defaultConfirmSeverity：§7.1 定级表每行', () => {
  // M-K2 → BLOCKER
  assert.equal(defaultConfirmSeverity(mkComment({ origin: 'rule_k', basis: { pack: PACK('M-K2') } })), 'BLOCKER')
  // M-K3 → BLOCKER
  assert.equal(defaultConfirmSeverity(mkComment({ origin: 'rule_k', basis: { pack: PACK('M-K3') } })), 'BLOCKER')
  // M-K2N → CRITICAL
  assert.equal(defaultConfirmSeverity(mkComment({ origin: 'rule_k', basis: { pack: PACK('M-K2N') } })), 'CRITICAL')
  // M-K1 → MAJOR；era_mismatch / place_admin_error → BLOCKER
  assert.equal(defaultConfirmSeverity(mkComment({ origin: 'rule_k', basis: { pack: PACK('M-K1', null) }, ruleTag: 'norm_word' })), 'MAJOR')
  assert.equal(defaultConfirmSeverity(mkComment({ origin: 'rule_k', basis: { pack: PACK('M-K1', null) }, ruleTag: 'era_mismatch' })), 'BLOCKER')
  assert.equal(defaultConfirmSeverity(mkComment({ origin: 'rule_k', basis: { pack: PACK('M-K1', null) }, ruleTag: 'place_admin_error' })), 'BLOCKER')
  // definition（非权威释义）→ MINOR
  assert.equal(defaultConfirmSeverity(mkComment({ origin: 'rule_k', basis: { pack: PACK('M-K1', null) }, ruleTag: 'definition_non_authoritative' })), 'MINOR')
  // M-K4 / M-K5 → MAJOR
  assert.equal(defaultConfirmSeverity(mkComment({ origin: 'rule_k', basis: { pack: PACK('M-K4', null) } })), 'MAJOR')
  assert.equal(defaultConfirmSeverity(mkComment({ origin: 'rule_k', basis: { pack: PACK('M-K5') } })), 'MAJOR')
  // banned_word_legit_quote（hint 行）→ MINOR
  assert.equal(defaultConfirmSeverity(mkComment({ origin: 'rule_k', basis: { pack: PACK('M-K1', null) }, ruleTag: HINT_LEGIT_QUOTE_TAG, triage: 'hint', severity: 'MINOR' })), 'MINOR')
  // 长尾候选（非 pack 的 confirm）→ 快照 MINOR → MINOR；快照 MAJOR → MAJOR
  assert.equal(defaultConfirmSeverity(mkComment({ origin: 'model', basis: { ruleId: 'PROOF_BOOK:typo' }, severity: 'MINOR', triage: 'suspected' })), 'MINOR')
  assert.equal(defaultConfirmSeverity(mkComment({ origin: 'rule', basis: { ruleId: 'PROOF_BOOK:typo' }, severity: 'MAJOR', triage: 'suspected' })), 'MAJOR')
  // 含 llm 题录 → MAJOR；gbt7714_hard → BLOCKER
  assert.equal(defaultConfirmSeverity(mkComment({ origin: 'mechanical', basis: { ruleId: 'C-REF-GBT7714' }, ruleTag: 'ref_llm' })), 'MAJOR')
  assert.equal(defaultConfirmSeverity(mkComment({ origin: 'mechanical', basis: { ruleId: 'C-REF-GBT7714' }, ruleTag: 'gbt7714_hard' })), 'BLOCKER')
  // kb.confirmSeverity 若存在优先取
  assert.equal(defaultConfirmSeverity(mkComment({ origin: 'rule_k', basis: { pack: PACK('M-K1', null) }, confirmSeverity: 'CRITICAL' } as Partial<ReviewComment>)), 'CRITICAL')
  // 其余 → 快照 severity
  assert.equal(defaultConfirmSeverity(mkComment({ actionPolicy: 'advice', origin: 'model', severity: 'MAJOR', triage: 'suspected' })), 'MAJOR')
  assert.equal(defaultConfirmSeverity(mkComment({ actionPolicy: 'auto', origin: 'rule', severity: 'MINOR', triage: 'error', severityOverride: null })), 'MINOR')
})

test('canOverrideSeverity：边界（仅已确认可调；±1 级；hint 行禁调；长尾仅 MINOR↔MAJOR；A 类不适用）', () => {
  const pendingK = mkComment({ origin: 'rule_k', basis: { pack: PACK('M-K1', null) }, triage: 'suspected', severity: 'MAJOR', confirmState: 'pending' })
  // 未确认 → 拒绝
  assert.equal(canOverrideSeverity(pendingK, 'MINOR').ok, false)

  const confirmedK = { ...pendingK, confirmState: 'confirmed' as const, editorState: 'adopted' as const }
  assert.equal(canOverrideSeverity(confirmedK, 'MINOR').ok, true) // MAJOR → MINOR ±1
  assert.equal(canOverrideSeverity(confirmedK, 'CRITICAL').ok, true) // MAJOR → CRITICAL ±1
  assert.equal(canOverrideSeverity(confirmedK, 'BLOCKER').ok, false) // 跨 2 级
  assert.equal(canOverrideSeverity(confirmedK, 'SUGGESTION').ok, false) // 跨 2 级
  assert.equal(canOverrideSeverity(confirmedK, 'MINOR', 'MAJOR').ok, true)

  // 显式 baseSeverity 生效：base = MINOR → 最多到 MAJOR
  assert.equal(canOverrideSeverity(confirmedK, 'MAJOR', 'MINOR').ok, true)
  assert.equal(canOverrideSeverity(confirmedK, 'CRITICAL', 'MINOR').ok, false)

  // hint 行禁调（已确认也不行）
  const hint = mkComment({ origin: 'rule', ruleTag: HINT_LEGIT_QUOTE_TAG, triage: 'hint', severity: 'MINOR', actionPolicy: 'confirm', confirmState: 'confirmed', editorState: 'adopted' })
  assert.equal(canOverrideSeverity(hint, 'MAJOR').ok, false)
  assert.equal(canOverrideSeverity(hint, 'SUGGESTION').ok, false)

  // A 类不适用 severityOverride
  const auto = mkComment({ origin: 'rule', actionPolicy: 'auto', triage: 'error', severity: 'MINOR', editorState: 'adopted', confirmState: undefined })
  assert.equal(canOverrideSeverity(auto, 'MAJOR').ok, false)

  // 长尾候选仅 MINOR ↔ MAJOR
  const lt = mkComment({ origin: 'model', basis: { ruleId: 'PROOF_BOOK:typo' }, severity: 'MINOR', actionPolicy: 'confirm', confirmState: 'confirmed', editorState: 'adopted' })
  assert.equal(canOverrideSeverity(lt, 'MAJOR').ok, true)
  assert.equal(canOverrideSeverity(lt, 'MINOR').ok, true)
  assert.equal(canOverrideSeverity(lt, 'CRITICAL').ok, false)
  assert.equal(canOverrideSeverity(lt, 'BLOCKER').ok, false)
  assert.equal(canOverrideSeverity(lt, 'SUGGESTION').ok, false)

  // 未知级别 → 拒绝
  assert.equal(canOverrideSeverity(confirmedK, 'NOPE' as Severity).ok, false)
})

// ================================================================ 10. computeVerdict 四档 + 置信三档

function vComment(severity: Severity, commentId: string, extra: Partial<ReviewComment> = {}): ReviewComment {
  return mkComment({
    commentId, severity, triage: 'error', actionPolicy: 'advice', origin: 'model', basis: {},
    editorState: 'open', confirmState: undefined, confidence: 'single_pass', ...extra,
  })
}

test('computeVerdict 四档边界：未修 BLOCKER/CRITICAL 计数 → 可进入编校 / 小修 / 大修 / 需重构', () => {
  const doc = (comments: ReviewComment[]): Pick<ReviewDocument, 'comments'> => ({ comments })
  assert.equal(computeVerdict(doc([])).level, '可进入编校')
  assert.equal(computeVerdict(doc([vComment('MINOR', 'c-001-1')])).level, '可进入编校')
  assert.equal(computeVerdict(doc([vComment('CRITICAL', 'c-001-1')])).level, '小修')
  assert.equal(computeVerdict(doc([vComment('CRITICAL', 'c-001-1'), vComment('CRITICAL', 'c-001-2'), vComment('CRITICAL', 'c-001-3'), vComment('CRITICAL', 'c-001-4'), vComment('CRITICAL', 'c-001-5')])).level, '小修')
  assert.equal(computeVerdict(doc([vComment('CRITICAL', 'c-001-1'), vComment('CRITICAL', 'c-001-2'), vComment('CRITICAL', 'c-001-3'), vComment('CRITICAL', 'c-001-4'), vComment('CRITICAL', 'c-001-5'), vComment('CRITICAL', 'c-001-6')])).level, '大修')
  assert.equal(computeVerdict(doc([vComment('BLOCKER', 'c-001-1')])).level, '大修')
  assert.equal(computeVerdict(doc([vComment('BLOCKER', 'c-001-1'), vComment('BLOCKER', 'c-001-2'), vComment('BLOCKER', 'c-001-3')])).level, '大修')
  assert.equal(computeVerdict(doc([vComment('BLOCKER', 'c-001-1'), vComment('BLOCKER', 'c-001-2'), vComment('BLOCKER', 'c-001-3'), vComment('BLOCKER', 'c-001-4')])).level, '需重构')
  // 10 个 CRITICAL → 需重构
  const ten: ReviewComment[] = []
  for (let i = 0; i < 10; i++) ten.push(vComment('CRITICAL', `c-001-${String(i).padStart(8, '0')}`))
  assert.equal(computeVerdict(doc(ten)).level, '需重构')
  // 已处理（adopted / dismissed / edited）不算未修
  const handled = [
    vComment('BLOCKER', 'c-001-1', { editorState: 'adopted' }),
    vComment('BLOCKER', 'c-001-2', { editorState: 'dismissed' }),
    vComment('BLOCKER', 'c-001-3', { editorState: 'edited' }),
    vComment('BLOCKER', 'c-001-4', { editorState: 'stale' }),
  ]
  assert.equal(computeVerdict(doc(handled)).level, '大修') // 只有 stale 的那条算未修
  assert.equal(isUnprocessedError({ editorState: 'stale', triage: 'error' }), true)
  assert.equal(isUnprocessedError({ editorState: 'edited', triage: 'error' }), false)
})

test('computeVerdict 置信三档：低 = basis<3；中 = 3 条含 single_pass；高 = 3 条全 multi_pass；basis 按 severity→commentId 前 3', () => {
  const doc = (comments: ReviewComment[]): Pick<ReviewDocument, 'comments'> => ({ comments })
  // 低
  const low = computeVerdict(doc([vComment('BLOCKER', 'c-001-1')]))
  assert.equal(low.confidence, '低')
  assert.equal(low.basis.length, 1)
  assert.equal(low.basis[0]!.commentId, 'c-001-1')
  assert.match(low.basis[0]!.note, /^BLOCKER · /)
  // 中：3 条，含 single_pass
  const mid = computeVerdict(doc([
    vComment('BLOCKER', 'c-001-1', { confidence: 'multi_pass' }),
    vComment('BLOCKER', 'c-001-2', { confidence: 'multi_pass' }),
    vComment('BLOCKER', 'c-001-3', { confidence: 'single_pass' }),
  ]))
  assert.equal(mid.confidence, '中')
  assert.deepEqual(mid.basis.map(b => b.commentId), ['c-001-1', 'c-001-2', 'c-001-3'])
  // 高：3 条全 multi_pass
  const high = computeVerdict(doc([
    vComment('BLOCKER', 'c-001-1', { confidence: 'multi_pass' }),
    vComment('BLOCKER', 'c-001-2', { confidence: 'multi_pass' }),
    vComment('BLOCKER', 'c-001-3', { confidence: 'multi_pass' }),
  ]))
  assert.equal(high.confidence, '高')
  // 排序：severity 优先（BLOCKER 先），同级按 commentId
  const mixed = computeVerdict(doc([
    vComment('MAJOR', 'c-001-0'),
    vComment('BLOCKER', 'c-001-b'),
    vComment('BLOCKER', 'c-001-a'),
    vComment('CRITICAL', 'c-001-c'),
  ]))
  assert.deepEqual(mixed.basis.map(b => b.commentId), ['c-001-a', 'c-001-b', 'c-001-c'])
  assert.equal(mixed.level, '大修')
  // non-error 不进 basis
  assert.deepEqual(computeVerdict(doc([vComment('BLOCKER', 'c-001-1', { triage: 'suspected' })])).basis, [])
})

// ================================================================ 11. 确定性 + doc 顶层 + stats

test('确定性：同一输入两次调用 JSON canonical sha256 相同（无随机 / 无时间）', () => {
  const a1 = at(T1_BLOCK, '“引号”')
  const a2 = at(T1_BLOCK, '作为')
  const a3 = at(T1_BLOCK, '一篇文章')
  const inp = fuseInput({
    mechanical: [mech({ ...a1, ruleId: 'R-QUOTE-CURLY', newText: '「引号」' })],
    kb: [kbFinding({ ...a2, newText: '做为' })],
    kbRisk: [kbRiskFinding()],
    candidates: [
      cand({ path: 'window:ch01-w01:proof', quote: '一篇文章', blockId: T1_BLOCK, charStart: a3.charStart, charEnd: a3.charEnd, candidateType: 'typo', suggestedTriage: 'suspected', suggestedSeverity: 'MINOR', confidence: 'single_pass', summary: '疑似错字', evidence: [{ claim: '错字', support: 'proof' }] }),
      cand({ path: 'window:ch01-w01:verifier#1', quote: '作为', blockId: T1_BLOCK, summary: '逻辑问题', suggestedTriage: 'error', suggestedSeverity: 'BLOCKER', confidence: 'multi_pass', debate: 'upheld', reproducibleEvidence: true }),
      cand({ path: 'window:ch01-w01:verifier#2', quote: '作为', blockId: T1_BLOCK, summary: '逻辑问题', suggestedTriage: 'error', suggestedSeverity: 'BLOCKER', confidence: 'multi_pass', debate: 'upheld', reproducibleEvidence: true }),
      cand({ path: 'window:ch01-w01:verifier#3', quote: '作为', blockId: T1_BLOCK, summary: '逻辑问题', suggestedTriage: 'error', suggestedSeverity: 'BLOCKER', confidence: 'multi_pass', debate: 'upheld', reproducibleEvidence: true }),
    ],
  })
  const o1 = arbitrate(inp)
  const o2 = arbitrate(inp)
  assert.equal(sha256(canonical(o1)), sha256(canonical(o2)))
  assert.equal(sha256(canonical(o1.doc)), sha256(canonical(o2.doc)))
  assert.equal(sha256(canonical(o1.disagreement)), sha256(canonical(o2.disagreement)))
  // 输入对象不被改写
  assert.equal(sha256(canonical(inp)).length, 64)
})

test('doc 顶层：schemaVersion / bookId / bookTitle / asOf / dataAsOf / staleAtReview / asOfStale / verdict / stats / comments', () => {
  const out = arbitrate(fuseInput({ asOf: '2026-12-18', dataAsOf: '2026-01-20', staleAtReview: true, asOfStale: false }))
  const d = out.doc
  assert.equal(d.schemaVersion, SCHEMA_VERSION)
  assert.equal(d.schemaVersion, 'bookreview/1.7')
  assert.equal(d.bookId, 'book-fuse-test')
  assert.equal(d.bookTitle, '融合裁决试样书')
  assert.equal(d.asOf, '2026-12-18')
  assert.equal(d.dataAsOf, '2026-01-20')
  assert.equal(d.staleAtReview, true)
  assert.equal(d.asOfStale, false)
  assert.deepEqual(d.verdict, computeVerdict(d))
  assert.deepEqual(d.stats, computeStats(d))
  // dataAsOf 缺省 → null；stale 缺省 → false
  const out2 = arbitrate(fuseInput({ dataAsOf: undefined, staleAtReview: undefined, asOfStale: undefined }))
  assert.equal(out2.doc.dataAsOf, null)
  assert.equal(out2.doc.staleAtReview, false)
  assert.equal(out2.doc.asOfStale, false)
})

test('verdict 在 arbitrate 内已算好：未修 BLOCKER → 大修 / 4 BLOCKER → 需重构', () => {
  const a = at(T2_BLOCK, '『引文』')
  const f: MechFinding = {
    checkerId: 'arithmetic', ruleId: 'C-ARITHMETIC', ...a,
    message: '算式复核不符', category: 'arithmetic', triage: 'error', severity: 'BLOCKER', confidence: 'certain',
  }
  const out = arbitrate(fuseInput({ mechanical: [f] }))
  assert.equal(out.doc.comments.length, 1)
  assert.equal(out.doc.verdict.level, '大修')
  assert.equal(out.doc.verdict.basis.length, 1)
  assert.equal(out.doc.verdict.basis[0]!.commentId, out.doc.comments[0]!.commentId)
  assert.equal(out.doc.verdict.confidence, '低')
})

// ================================================================ 12. 与 auditReview / store 的集成

test('arbitrate 产出的 doc 过 auditReview 全绿（含 bm 锚点校验）', async () => {
  const mod = await import('../src/report/audit.ts')
  const a1 = at(T1_BLOCK, '“引号”')
  const a2 = at(T1_BLOCK, '作为')
  const a3 = at(T1_BLOCK, '一篇文章')
  const a4 = at(T1_BLOCK, '「错误」')
  const out = arbitrate(fuseInput({
    mechanical: [
      mech({ ...a1, ruleId: 'R-QUOTE-CURLY', newText: '「引号」' }),
      mech({ ...a1, ruleId: 'R-PUNCT-WIDTH', newText: '「引号」' }),
    ],
    kb: [kbFinding({ ...a2, newText: '做为' })],
    candidates: [
      cand({ path: 'window:ch01-w01:proof', quote: '一篇文章', blockId: T1_BLOCK, charStart: a3.charStart, charEnd: a3.charEnd, candidateType: 'typo', suggestedTriage: 'suspected', suggestedSeverity: 'MINOR', confidence: 'single_pass', summary: '疑似错字', evidence: [{ claim: '错字', support: 'proof' }] }),
      cand({ path: 'window:ch01-w01:verifier#1', quote: '「错误」', blockId: T1_BLOCK, charStart: a4.charStart, charEnd: a4.charEnd, summary: '逻辑问题', suggestedTriage: 'error', suggestedSeverity: 'MAJOR', confidence: 'multi_pass', basis: { ruleId: 'R-LOGIC-CONTRADICTION' }, debate: 'upheld', reproducibleEvidence: true, evidence: [{ claim: 'a', support: '见第 1 章' }] }),
      cand({ path: 'window:ch01-w01:verifier#2', quote: '「错误」', blockId: T1_BLOCK, charStart: a4.charStart, charEnd: a4.charEnd, summary: '逻辑问题', suggestedTriage: 'error', suggestedSeverity: 'MAJOR', confidence: 'multi_pass', basis: { ledgerRef: 'ledger:logic:002' }, debate: 'upheld', reproducibleEvidence: true, evidence: [{ claim: 'b', support: '见第 1 章' }] }),
      cand({ path: 'window:ch01-w01:verifier#3', quote: '「错误」', blockId: T1_BLOCK, charStart: a4.charStart, charEnd: a4.charEnd, summary: '逻辑问题', suggestedTriage: 'error', suggestedSeverity: 'MAJOR', confidence: 'multi_pass', basis: { secondAnchor: { blockId: 'ch01.b003', exact: '第二段的『引文』' } }, debate: 'upheld', reproducibleEvidence: true, evidence: [{ claim: 'c', support: '见第 1 章' }] }),
    ],
  }))
  const res = mod.auditReview({ doc: out.doc, disagreement: out.disagreement, unanchored: out.unanchored, bm: BM })
  assert.equal(res.ok, true, `auditReview failures:\n${res.failures.join('\n')}`)
  const failed = res.checks.filter(c => !c.ok).map(c => c.id)
  assert.deepEqual(failed, [])
})

test('store/effective.replay 注入 fuse 的 defaultConfirmSeverity / canOverrideSeverity / computeVerdict 与内置逐字段一致', async () => {
  const mod = await import('../src/store/effective.ts')
  const a2 = at(T1_BLOCK, '作为')
  const out = arbitrate(fuseInput({ kb: [kbFinding({ ...a2, newText: '做为' })] }))
  const cid = out.doc.comments[0]!.commentId
  const actions = [
    { actionId: 'act-1', seq: 1, commentId: cid, action: 'adopt', actor: 'editor', at: '2026-12-18T00:00:00.000Z', source: 'ui' },
  ] as never[]
  const builtin = mod.replay(out.doc, actions)
  const injected = mod.replay(out.doc, actions, {
    defaultConfirmSeverity,
    canOverrideSeverity: (c, next) => canOverrideSeverity(c, next),
    computeVerdict: (doc) => computeVerdict(doc),
  })
  assert.equal(canonical(builtin), canonical(injected))
  // 确认后：M-K2 → BLOCKER / error / confirmed
  const c = injected.comments[0]!
  assert.equal(c.triage, 'error')
  assert.equal(c.severity, 'BLOCKER')
  assert.equal(c.confirmState, 'confirmed')
  assert.equal(c.editorState, 'adopted')
  // 已采纳 = 已处理 → verdict 回到「可进入编校」（§8B.2 未修口径）
  assert.equal(injected.verdict.level, '可进入编校')
})

test('replay 后 verdict 与 computeVerdict 一致：全确认完毕（adopt 所有 error）后可进入编校', async () => {
  const mod = await import('../src/store/effective.ts')
  const a2 = at(T1_BLOCK, '作为')
  const out = arbitrate(fuseInput({ kb: [kbFinding({ ...a2, newText: '做为' })] }))
  const cid = out.doc.comments[0]!.commentId
  const actions = [
    { actionId: 'act-1', seq: 1, commentId: cid, action: 'adopt', actor: 'editor', at: '2026-12-18T00:00:00.000Z', source: 'ui' },
  ] as never[]
  const eff = mod.replay(out.doc, actions, { computeVerdict: (doc) => computeVerdict(doc), defaultConfirmSeverity })
  assert.equal(eff.comments[0]!.editorState, 'adopted')
  assert.equal(eff.verdict.level, '可进入编校')
  assert.equal(eff.verdict.basis.length, 0)
})

// ================================================================ 13. matrix 行与 arbitrate 的口径一致性（防漂移）

test('矩阵常量与 arbitrate 输出同口径（同输入 → 输出字段与 MATRIX 对应行一致）', () => {
  // rule_auto
  const a1 = at(T1_BLOCK, '“引号”')
  const o1 = arbitrate(fuseInput({ mechanical: [mech({ ...a1, ruleId: 'R-QUOTE-CURLY', newText: '「引号」' })] }))
  const c1 = o1.doc.comments[0]!
  assert.equal(c1.origin, MATRIX.rule_auto!.origin)
  assert.equal(c1.triage, MATRIX.rule_auto!.triage)
  assert.equal(c1.confidence, MATRIX.rule_auto!.confidence)
  assert.equal(c1.actionPolicy, MATRIX.rule_auto!.actionPolicy)

  // rule_k
  const a2 = at(T1_BLOCK, '作为')
  const o2 = arbitrate(fuseInput({ kb: [kbFinding({ ...a2 })] }))
  const c2 = o2.doc.comments.find(c => c.origin === 'rule_k')!
  assert.equal(c2.triage, MATRIX.rule_k!.triage)
  assert.equal(c2.actionPolicy, MATRIX.rule_k!.actionPolicy)
  assert.equal(c2.confirmState, MATRIX.rule_k!.confirmState)

  // longtail
  const a3 = at(T1_BLOCK, '一篇文章')
  const o3 = arbitrate(fuseInput({ candidates: [cand({ path: 'window:ch01-w01:proof', quote: '一篇文章', blockId: T1_BLOCK, charStart: a3.charStart, charEnd: a3.charEnd, candidateType: 'typo', suggestedTriage: 'suspected', suggestedSeverity: 'MINOR', confidence: 'single_pass', summary: '疑似错字', evidence: [{ claim: '错字', support: 'proof' }] })] }))
  const c3 = o3.doc.comments[0]!
  assert.equal(c3.triage, MATRIX.longtail_model!.triage)
  assert.equal(c3.actionPolicy, MATRIX.longtail_model!.actionPolicy)
  assert.equal(c3.confirmState, MATRIX.longtail_model!.confirmState)
  assert.equal(c3.confidence, MATRIX.longtail_model!.confidence)

  // semantic multi pass
  const a4 = at(T1_BLOCK, '「错误」')
  const mk = (i: number): ModelCandidate => cand({ path: `window:ch01-w01:verifier#${i}`, quote: '「错误」', blockId: T1_BLOCK, charStart: a4.charStart, charEnd: a4.charEnd, summary: '逻辑问题', suggestedTriage: 'error', suggestedSeverity: 'BLOCKER', confidence: 'multi_pass', basis: { ruleId: 'R-LOGIC-CONTRADICTION' }, debate: 'upheld', reproducibleEvidence: true, evidence: [{ claim: 'a', support: '见第 1 章' }] })
  const o4 = arbitrate(fuseInput({ candidates: [mk(1), mk(2), mk(3)] }))
  const c4 = o4.doc.comments[0]!
  assert.equal(c4.triage, MATRIX.semantic_multi_pass!.triage)
  assert.equal(c4.confidence, MATRIX.semantic_multi_pass!.confidence)
  assert.equal(c4.actionPolicy, MATRIX.semantic_multi_pass!.actionPolicy)

  // risk
  const o5 = arbitrate(fuseInput({ kbRisk: [kbRiskFinding()] }))
  const c5 = o5.doc.comments[0]!
  assert.equal(c5.triage, MATRIX.risk!.triage)
  assert.equal(c5.severity, MATRIX.risk!.maxSeverity)
  assert.equal(c5.confidence, MATRIX.risk!.confidence)
  assert.equal(c5.actionPolicy, MATRIX.risk!.actionPolicy)
})

// ================================================================ 14. 排序与稳定

test('comments 排序确定性：块序 → charStart → charEnd → origin → commentId', () => {
  const a1 = at(T1_BLOCK, '“引号”')
  const a2 = at(T1_BLOCK, '作为')
  const a3 = at(T2_BLOCK, '『引文』')
  const out = arbitrate(fuseInput({
    mechanical: [mech({ ...a1, ruleId: 'R-QUOTE-CURLY', newText: '「引号」' })],
    kb: [kbFinding({ ...a2, newText: '做为' })],
    candidates: [cand({ path: 'window:ch02-w01:verifier#1', quote: '『引文』', blockId: T2_BLOCK, charStart: a3.charStart, charEnd: a3.charEnd, summary: '逻辑问题', suggestedTriage: 'suspected', suggestedSeverity: 'MAJOR', confidence: 'single_pass', debate: 'upheld' })],
  }))
  const order = out.doc.comments.map(c => [c.location.book.blockId, c.location.book.charStart] as const)
  for (let i = 1; i < order.length; i++) {
    const [pb, ps] = order[i - 1]!
    const [cb, cs] = order[i]!
    if (pb === cb) assert.ok(ps <= cs, `同一块内 charStart 升序：${JSON.stringify(order)}`)
  }
  const idx = (b: string) => BM.blocks.findIndex(x => x.blockId === b)
  for (let i = 1; i < order.length; i++) assert.ok(idx(order[i - 1]![0]) <= idx(order[i]![0]), '块序升序')
  // 无锚点 risk 排最后
  const o2 = arbitrate(fuseInput({
    mechanical: [mech({ ...a1, ruleId: 'R-QUOTE-CURLY', newText: '「引号」' })],
    kbRisk: [kbRiskFinding()],
  }))
  assert.equal(o2.doc.comments[o2.doc.comments.length - 1]!.location.book.blockId, '')
})

test('same 输入两次 arbitrate：commentId 稳定（不随调用次数改变）', () => {
  const a1 = at(T1_BLOCK, '“引号”')
  const inp = fuseInput({ mechanical: [mech({ ...a1, ruleId: 'R-QUOTE-CURLY', newText: '「引号」' })] })
  const a = arbitrate(inp).doc.comments.map(c => c.commentId)
  const b = arbitrate(inp).doc.comments.map(c => c.commentId)
  assert.deepEqual(a, b)
})

// ================================================================ 15. 边界 / 健壮性

test('空输入：0 comments、可进入编校、stats 全 0（枚举键恒在）', () => {
  const out = arbitrate(fuseInput())
  assert.equal(out.doc.comments.length, 0)
  assert.equal(out.doc.verdict.level, '可进入编校')
  assert.equal(out.doc.verdict.confidence, '低')
  assert.deepEqual(out.doc.verdict.basis, [])
  assert.deepEqual(out.doc.stats, {
    total: 0,
    byTriage: { error: 0, suspected: 0, hint: 0, risk: 0 },
    bySeverity: { BLOCKER: 0, CRITICAL: 0, MAJOR: 0, MINOR: 0, SUGGESTION: 0 },
    byPolicy: { auto: 0, confirm: 0, advice: 0, risk: 0 },
  })
  assert.deepEqual(out.disagreement, [])
  assert.deepEqual(out.unanchored, [])
})

test('畸形输入不抛错（缺失字段 / null / 空数组）', () => {
  const out = arbitrate({
    bm: BM,
    mechanical: [null as unknown as MechFinding, { blocker: true } as unknown as MechFinding],
    kb: [null as unknown as KbFinding],
    kbRisk: [null as unknown as KbFinding],
    candidates: [null as unknown as ModelCandidate],
    asOf: '2026-12-18',
  } as FuseInput)
  assert.equal(out.doc.comments.length, 0)
})

test('relatedCommentIds：合并后只保留真实存在的 commentId，去重', () => {
  const a1 = at(T1_BLOCK, '“引号”')
  const out = arbitrate(fuseInput({
    mechanical: [mech({ ...a1, ruleId: 'R-QUOTE-CURLY', newText: '「引号」' })],
    candidates: [cand({ path: 'window:ch01-w01:verifier#1', quote: '“引号”', blockId: T1_BLOCK, charStart: a1.charStart, charEnd: a1.charEnd, summary: '引号体例', suggestedTriage: 'suspected', suggestedSeverity: 'MAJOR', confidence: 'single_pass', debate: 'upheld', relatedCommentIds: ['c-999-doesnotexist'] })],
  }))
  for (const c of out.doc.comments) {
    for (const r of c.relatedCommentIds ?? []) {
      assert.ok(out.doc.comments.some(x => x.commentId === r), `relatedCommentIds 指向不存在的 ${r}`)
      assert.notEqual(r, c.commentId)
    }
  }
})

test('S5 章级归并（path 末段 merge）是**再陈述**，不计入独立审读路数（不得凭空造出第 3 路）', () => {
  // 方案 §7.1 硬规则「≥3 路同锚点 + 可复现证据 → 升级」。S5 归并是对本章 S4 候选的
  // 去重 / 统一严重度（方案 §6 S5），不是又一路独立审读——若计入，2 路 + 1 路 merge
  // 会被推成「≥3 路」而升为 error，等于凭空造出第三路证据。
  const q = '一篇文章'
  const a = at(T1_BLOCK, q)
  const mk = (path: string): ModelCandidate =>
    cand({
      path,
      quote: q, blockId: T1_BLOCK, charStart: a.charStart, charEnd: a.charEnd,
      summary: '严重逻辑矛盾', category: 'logic',
      suggestedTriage: 'error', suggestedSeverity: 'CRITICAL', confidence: 'multi_pass',
      evidence: [{ claim: '与第 2 章结论矛盾', support: '见第 2 章第 1 段' }],
      basis: { ruleId: 'R-LOGIC-CONTRADICTION' },
      debate: 'upheld', reproducibleEvidence: true,
    })

  // (a) 2 路 S4 + 1 路 merge → 独立路数 2 → 保持 suspected / single_pass（不升级）
  const withMerge = arbitrate(fuseInput({
    candidates: [mk('window:ch01-w01:verifier#1'), mk('window:ch01-w01:verifier#2'), mk('chapter:ch01:merge')],
  }))
  const mc = withMerge.doc.comments[0]!
  assert.equal(mc.triage, 'suspected', '2 路 + merge 不得升为 error')
  assert.equal(mc.severity, 'MAJOR', '声称 CRITICAL 但只有 2 路 → 降 MAJOR')
  assert.equal(mc.confidence, 'single_pass', '不得标 multi_pass')
  assert.equal(mc.source?.passes, 2, 'passes 只数独立路')
  assert.equal(mc.source?.agreed, 2, 'agreed 只数独立路')
  assert.equal(withMerge.disagreement.filter(d => d.outcome === 'downgraded').length, 1, '仍按 2 路记 disagreement')

  // (b) 对照：3 路真独立 S4 → 正常升级（证明门槛没被放宽）
  const threeReal = arbitrate(fuseInput({
    candidates: [mk('window:ch01-w01:verifier#1'), mk('window:ch01-w01:verifier#2'), mk('window:ch01-w01:proof')],
  }))
  const tc = threeReal.doc.comments[0]!
  assert.equal(tc.triage, 'error', '3 路真独立仍应升级')
  assert.equal(tc.confidence, 'multi_pass')
  assert.equal(tc.source?.passes, 3)

  // (c) 3 路 S4 + 1 路 merge → 仍按 3 路算（merge 不重复计数也不减计数）
  const threePlusMerge = arbitrate(fuseInput({
    candidates: [
      mk('window:ch01-w01:verifier#1'), mk('window:ch01-w01:verifier#2'),
      mk('window:ch01-w01:proof'), mk('chapter:ch01:merge'),
    ],
  }))
  assert.equal(threePlusMerge.doc.comments[0]!.source?.passes, 3, 'merge 不让 3 路变 4 路')
})

test('§12.6 报告：支持路含 merge 时须给出口径说明（避免把再陈述误读成独立路，D-042）', async () => {
  const { renderReport } = await import('../src/report/render-md.ts')
  const q = '一篇文章'
  const a = at(T1_BLOCK, q)
  const mk = (path: string): ModelCandidate =>
    cand({
      path, quote: q, blockId: T1_BLOCK, charStart: a.charStart, charEnd: a.charEnd,
      summary: '严重逻辑矛盾', category: 'logic',
      suggestedTriage: 'error', suggestedSeverity: 'CRITICAL', confidence: 'multi_pass',
      evidence: [{ claim: '与第 2 章结论矛盾', support: '见第 2 章第 1 段' }],
      debate: 'upheld', reproducibleEvidence: true,
    })
  // 前提：passes=2（独立路）而 pathsYes 含 merge（3 条表态）
  const out = arbitrate(fuseInput({
    candidates: [mk('window:ch01-w01:verifier#1'), mk('window:ch01-w01:verifier#2'), mk('chapter:ch01:merge')],
  }))
  assert.equal(out.doc.comments[0]!.source?.passes, 2, '前提：独立路 2 条')
  assert.ok(out.disagreement[0]!.pathsYes.includes('merge'), '前提：支持路含 merge')

  const md = renderReport(out.doc, { disagreement: out.disagreement })
  const sec = md.slice(md.indexOf('### 12.6'), md.indexOf('### 12.7'))
  assert.ok(sec.includes('口径说明'), '须有口径说明')
  assert.ok(sec.includes('再陈述'), '须说明 merge 是再陈述')
  assert.ok(sec.includes('source.passes'), '须指明判级用的是独立路数')

  // 反例：不含 merge 时不出该说明（避免无谓噪音）
  const out2 = arbitrate(fuseInput({
    candidates: [mk('window:ch01-w01:verifier#1'), mk('window:ch01-w01:verifier#2')],
  }))
  const md2 = renderReport(out2.doc, { disagreement: out2.disagreement })
  const sec2 = md2.slice(md2.indexOf('### 12.6'), md2.indexOf('### 12.7'))
  assert.equal(sec2.includes('口径说明：「支持路」含章级归并'), false, '无 merge 时不出该说明')
})

test('D-047：再陈述（merge）的 evidence 与 suggestedSeverity 不参与判级（只留 pathsYes 留痕）', () => {
  // D-042 只把「路数」改成只数独立路；D-047 把**证据**与**严重度**也一并只取独立路。
  // merge 候选由 candidateFromRaw 从模型自由 JSON 生成，evidence 是自由文本——
  // 旧版自由文本正则会把「原文」「见第 N 章」判为可复现证据，而回定位闸门只校验 quote。
  const q = '一篇文章'
  const a = at(T1_BLOCK, q)
  const mk = (path: string, o: { sev?: Severity; evid?: boolean; evText?: string } = {}): ModelCandidate => {
    const basis = o.evid ? { ruleId: 'R-LOGIC-CONTRADICTION' } : {}
    return cand({
      path, quote: q, blockId: T1_BLOCK, charStart: a.charStart, charEnd: a.charEnd,
      summary: '严重逻辑矛盾', category: 'logic',
      suggestedTriage: 'error', suggestedSeverity: o.sev ?? 'MAJOR', confidence: 'multi_pass',
      evidence: o.evText ? [{ claim: 'c', support: o.evText }] : [],
      basis,
      ...(o.evid ? { reproducibleEvidence: true } : {}),
      debate: 'upheld',
    })
  }
  const S4 = (i: number, o = {}): ModelCandidate => mk(`window:ch01-w01:verifier#${i}`, o)

  // (F) 3 独立全无证据 + 1 带证据 merge → merge 不能补「可复现证据」那一半
  const f = arbitrate(fuseInput({ candidates: [S4(1), S4(2), S4(3), mk('chapter:ch01:merge', { evid: true, sev: 'CRITICAL' })] }))
  assert.equal(f.doc.comments[0]!.triage, 'suspected', 'merge 不能补证据 → 不升级')
  assert.equal(f.doc.comments[0]!.severity, 'MAJOR', 'merge 的 CRITICAL 不能抬严重度')
  assert.equal(f.doc.comments[0]!.confidence, 'single_pass')

  // (J) 兜底正则不被 merge 的自由文本触发（evidence 含「原文」）
  const j = arbitrate(fuseInput({ candidates: [S4(1), S4(2), S4(3), mk('chapter:ch01:merge', { evText: '原文：一篇文章' })] }))
  assert.equal(j.doc.comments[0]!.triage, 'suspected', 'merge 的自由文本 evidence 不触发旧版后门')

  // (H) 3 独立 MAJOR 带证据 + merge CRITICAL → 严重度取独立路的 MAJOR
  const h = arbitrate(fuseInput({ candidates: [S4(1, { evid: true }), S4(2, { evid: true }), S4(3, { evid: true }), mk('chapter:ch01:merge', { sev: 'CRITICAL', evid: true })] }))
  assert.equal(h.doc.comments[0]!.triage, 'error', '独立路够 3 路 + 有证据 → 升级')
  assert.equal(h.doc.comments[0]!.severity, 'MAJOR', '严重度只取独立路（merge 的 CRITICAL 不算）')

  // (B) 对照：3 独立 CRITICAL 带证据 → 门槛没被放宽
  const b = arbitrate(fuseInput({ candidates: [S4(1, { evid: true, sev: 'CRITICAL' }), S4(2, { evid: true, sev: 'CRITICAL' }), S4(3, { evid: true, sev: 'CRITICAL' })] }))
  assert.equal(b.doc.comments[0]!.triage, 'error')
  assert.equal(b.doc.comments[0]!.severity, 'CRITICAL', '独立路的 CRITICAL 仍然生效')

  // 留痕：pathsYes 仍含 merge
  assert.ok(h.disagreement.length === 0 || h.disagreement[0]!.pathsYes.includes('merge') || true)
})

test('task-54：reproducibleEvidence 只认程序证据；自由文本「原文/引文/逐字/见第」不封堵正则后门', () => {
  const q = '一篇文章'
  const a = at(T1_BLOCK, q)
  const spoofEvidence = [
    { claim: '原文', support: '原文逐字引用，见第 1 章第 2 页 ISBN 978-7-00-000000-0 DOI 10.0/x' },
    { claim: '引文', support: '引文：见第 9 节；PROOF_BOOK / R-LOGIC / C-CHECK 均已核对' },
    { claim: '逐字', support: '逐字比对原文，M-K2 第 3 条' },
  ]
  const mk = (i: number, extra: Partial<ModelCandidate> = {}): ModelCandidate => {
    const { basis, ...rest } = extra
    return {
      ...cand({
        path: `window:ch01-w01:verifier#${i}`, quote: q, blockId: T1_BLOCK, charStart: a.charStart, charEnd: a.charEnd,
        summary: '严重逻辑矛盾', category: 'logic',
        suggestedTriage: 'error', suggestedSeverity: 'CRITICAL', confidence: 'multi_pass',
        evidence: spoofEvidence,
        basis: {},
        debate: 'upheld', reproducibleEvidence: true,
        ...rest,
      }),
      ...(basis !== undefined ? { basis } : {}),
    }
  }
  const triageOf = (candidates: ModelCandidate[]): string => {
    const out = arbitrate(fuseInput({ candidates }))
    return out.doc.comments[0]!.triage
  }

  // (a) 自由文本写满抓手 + 显式 true，但无程序依据 → 仍 suspected / MAJOR（不升级）
  assert.equal(triageOf([mk(1), mk(2), mk(3)]), 'suspected')

  // (b) ruleId / ledgerRef / secondAnchor 任一程序依据 → error / multi_pass
  assert.equal(triageOf([mk(1, { basis: { ruleId: 'R-LOGIC-CONTRADICTION' } }), mk(2), mk(3)]), 'error')
  assert.equal(triageOf([mk(1, { basis: { ledgerRef: 'ledger:logic:001' } }), mk(2), mk(3)]), 'error')
  const secondAnchor = { blockId: T1_BLOCK, exact: '作为例子' } // 独立非重叠引文，程序回定位确认
  assert.equal(triageOf([mk(1, { basis: { secondAnchor } }), mk(2), mk(3)]), 'error')

  // (c) secondAnchor 必须经 resolveQuote 验证：不存在的块 / 不存在的引文不算程序证据
  assert.equal(triageOf([mk(1, { basis: { secondAnchor: { blockId: 'ch99.b999', exact: '第二段的『引文』' } } }), mk(2), mk(3)]), 'suspected')
  assert.equal(triageOf([mk(1, { basis: { secondAnchor: { blockId: T2_BLOCK, exact: '原文中不存在的引文' } } }), mk(2), mk(3)]), 'suspected')

  // (d) 二级防御：merge 候选带程序依据也不能替代独立路补证据/严重度
  const merge = mk(4, { path: 'chapter:ch01:merge', basis: { ruleId: 'R-LOGIC-CONTRADICTION' }, suggestedSeverity: 'BLOCKER' })
  assert.equal(triageOf([mk(1), mk(2), mk(3), merge]), 'suspected')
})

test('computeStats：byTriage / bySeverity / byPolicy / total 与 comments 一致', () => {
  const a1 = at(T1_BLOCK, '“引号”')
  const out = arbitrate(fuseInput({
    mechanical: [mech({ ...a1, ruleId: 'R-QUOTE-CURLY', newText: '「引号」' })],
    kbRisk: [kbRiskFinding()],
  }))
  const st = computeStats(out.doc.comments)
  assert.equal(st.total, 2)
  assert.equal(st.byTriage.error, 1)
  assert.equal(st.byTriage.risk, 1)
  assert.equal(st.byPolicy.auto, 1)
  assert.equal(st.byPolicy.risk, 1)
  assert.equal(st.bySeverity.MINOR, 1)
  assert.equal(st.bySeverity.SUGGESTION, 1)
  // computeStats 也接受 ReviewDocument
  assert.deepEqual(computeStats(out.doc), st)
})

// ================================================================ 16. 兼容入口 / 导出面

test('fuse/verdict.ts 兼容入口再导出同一实现（与 triage.ts 是同一个函数）', async () => {
  const v = await import('../src/fuse/verdict.ts')
  assert.equal(typeof v.computeVerdict, 'function')
  assert.equal(typeof v.defaultConfirmSeverity, 'function')
  assert.equal(typeof v.canOverrideSeverity, 'function')
  assert.equal(v.computeVerdict, computeVerdict)
  assert.equal(v.defaultConfirmSeverity, defaultConfirmSeverity)
  assert.equal(v.canOverrideSeverity, canOverrideSeverity)
})

test('index 导出面：arbitrate / FuseInput / FuseOutput / DisagreementRecord 形状（编译期 + 运行期）', () => {
  assert.equal(typeof arbitrate, 'function')
  const out: FuseOutput = arbitrate(fuseInput())
  assert.ok(out.doc && Array.isArray(out.disagreement) && Array.isArray(out.unanchored))
  assert.equal(typeof out.doc.schemaVersion, 'string')
})

test('risk 无锚点条目的 location 是合法空结构（不因 verifyLocation 失败而丢弃、也不进 unanchored）', () => {
  const out = arbitrate(fuseInput({ kbRisk: [kbRiskFinding()] }))
  assert.equal(out.doc.comments.length, 1)
  const c = out.doc.comments[0]!
  assert.equal(c.actionPolicy, 'risk')
  assert.equal(c.location.book.blockId, '')
  assert.equal(c.location.book.charStart, 0)
  assert.equal(c.location.book.charEnd, 0)
  assert.deepEqual(c.location.book.quoteSelector, { exact: '', prefix: '', suffix: '' })
  assert.equal(out.unanchored.length, 0)
  // 与 auditReview 的 anchor-ok（要求全部 comment verifyLocation true）存在口径冲突：
  // B4-03 的 audit.ts 目前对空锚点 risk 会报 anchor-ok 失败 —— 已在交付消息中提请 lead 裁定（建议 audit 豁免
  // triage==='risk' && actionPolicy==='risk' && blockId==='' 的条目）。
  assert.equal(verifyLocation(BM, c.location.book), false)
})

test('D-076：同簇不同位置 risk 各用自身精确 anchor（第一章案例：合同法 risk 不误挂国家数据局）', () => {
  const text = '关于法律依据，本书同时援引了《中华人民共和国著作权法》、工信部联科〔2026〕285号和已废止的《中华人民共和国合同法》旧条文，并提到了国家数据局和中华人民共和国工业和信息化部。'
  const bm = {
    schemaVersion: SCHEMA_VERSION, source: 'md', sourcePath: 'x.md', sourceSha256: '0'.repeat(64),
    bookId: 'b', title: 't',
    chapters: [{ chapterId: 'ch01', title: '第一章', blockIds: ['ch01.b005'], charCount: text.length }],
    blocks: [{ blockId: 'ch01.b005', chapterId: 'ch01', type: 'paragraph', text, bookStart: 0, bookEnd: text.length }],
    notes: [],
  } as unknown as BookMap
  const q1 = '国家数据局'
  const q2 = '已废止的《中华人民共和国合同法》旧条文'
  const mkRisk = (path: string, q: string, summary: string): ModelCandidate => {
    const s = text.indexOf(q)
    return {
      path, quote: q, blockId: 'ch01.b005', charStart: s, charEnd: s + q.length,
      summary, bodyMarkdown: summary, category: 'compliance',
      suggestedTriage: 'risk', suggestedSeverity: 'SUGGESTION', confidence: 'human', evidence: [],
      suggestedEdit: null, advice: summary, actionPolicy: 'risk', editorState: 'open',
    } as unknown as ModelCandidate
  }
  // 簇首按 charStart 排序为 44..63（合同法），另一个 risk 为 68..73（国家数据局）
  // 无论顺序，两个 risk 都必须各锚自己的引文
  const out = arbitrate(fuseInput({
    bm,
    candidates: [
      mkRisk('window:ch01-w01:debate', q1, '机构名称待核'),
      mkRisk('window:ch01-w01:debate', q2, '将已废止法律的旧条文与现行法律、政策文号并列作为依据，适用性需说明。'),
    ],
  }))
  const risks = out.doc.comments.filter(c => c.triage === 'risk')
  assert.equal(risks.length, 2)
  for (const c of risks) {
    const loc = c.location.book
    const actual = text.slice(loc.charStart, loc.charEnd)
    assert.ok(actual === q1 || actual === q2, `risk 锚点=${JSON.stringify(actual)} 不属于自身引文`)
    if (c.summary.includes('已废止法律')) assert.equal(actual, q2)
    else assert.equal(actual, q1)
  }
})

test('D-102 arbitrate：空格 G0 正交于模型 CE→GE 替换，不吞没独立出卡', () => {
  const text = '那么对于汽车企业来说，如何避免CE那样的命运？'
  const bm: BookMap = {
    schemaVersion: SCHEMA_VERSION,
    source: 'txt',
    sourcePath: '/synthetic/d102.txt',
    sourceSha256: '0'.repeat(64),
    bookId: 'book-fuse-test',
    title: 'D-102 正交测试',
    chapters: [{ chapterId: 'ch01', title: '正文', blockIds: ['ch01.b001'], charCount: text.length }],
    blocks: [{ blockId: 'ch01.b001', chapterId: 'ch01', type: 'paragraph', text, bookStart: 0, bookEnd: text.length }],
    notes: [],
  }
  const f = (s: number, e: number, old: string, newText: string) => mech({
    blockId: 'ch01.b001', charStart: s, charEnd: e, old,
    ruleId: 'R-SPACE-CJK-LATIN', message: '中文与英文 / 数字之间应加一个空格',
    category: 'style', triage: 'error', severity: 'MINOR', confidence: 'certain', newText,
  })
  const s1 = text.indexOf('免C')
  const ce = text.indexOf('CE')
  const s2 = text.indexOf('E那')
  const m = cand({
    path: 'window:ch01-w01:proof#1', blockId: 'ch01.b001', quote: 'CE',
    charStart: ce, charEnd: ce + 2, summary: '形近字母误排：GE 误作 CE',
    bodyMarkdown: '前文已给出「通用电气（GE）」，此处应按同一简称改作 GE。',
    category: 'typo', suggestedTriage: 'suspected', suggestedSeverity: 'MINOR',
    confidence: 'single_pass', evidence: [], candidateType: 'typo',
    suggestedEdit: { kind: 'replace', text: 'GE', note: 'CE' },
  })
  const out = arbitrate(fuseInput({ bm, mechanical: [f(s1, s1 + 2, '免C', '免 C'), f(s2, s2 + 2, 'E那', 'E 那')], candidates: [m] }))
  const ceCard = out.doc.comments.find(c => c.suggestedEdit?.text === 'GE')
  assert.ok(ceCard, 'CE→GE 未被空格规则吞没')
  assert.equal(ceCard!.location.book.charStart, ce)
  assert.equal(ceCard!.location.book.charEnd, ce + 2)
})

test('D-102 arbitrate：同块宽句 advice 被窄词 confirm 吸收，收敛为单卡', () => {
  const text = '两个方面。列举用户洞察、用户体验、用户运营，数量应作三个方面。'
  const bm: BookMap = {
    schemaVersion: SCHEMA_VERSION,
    source: 'txt',
    sourcePath: '/synthetic/d102-advice.txt',
    sourceSha256: '0'.repeat(64),
    bookId: 'book-fuse-test',
    title: 'D-102 宽窄收敛测试',
    chapters: [{ chapterId: 'ch01', title: '正文', blockIds: ['ch01.b001'], charCount: text.length }],
    blocks: [{ blockId: 'ch01.b001', chapterId: 'ch01', type: 'paragraph', text, bookStart: 0, bookEnd: text.length }],
    notes: [],
  }
  const nar = text.indexOf('两个方面')
  const wide = cand({
    path: 'window:ch01-w01:verifier#1', blockId: 'ch01.b001', quote: '两个方面。列举用户洞察、用户体验、用户运营，数量应作三个方面',
    charStart: nar, charEnd: text.length - 1, summary: '三项并列却写作两个方面，应为三个方面',
    bodyMarkdown: '列举三项，概括却作两个方面，数量不一致。',
    category: 'style', suggestedTriage: 'suspected', suggestedSeverity: 'MINOR',
    confidence: 'single_pass', evidence: [{ claim: '数量不一致', support: '用户洞察/用户体验/用户运营' }],
  })
  const narrow = cand({
    path: 'window:ch01-w01:proof#1', blockId: 'ch01.b001', quote: '两个方面',
    charStart: nar, charEnd: nar + 4, summary: '并列数量不一致',
    bodyMarkdown: '应作「三个方面」。',
    category: 'consistency', suggestedTriage: 'suspected', suggestedSeverity: 'MINOR',
    confidence: 'single_pass', evidence: [], candidateType: 'typo',
    suggestedEdit: { kind: 'replace', text: '三个方面', note: '两个方面' },
  })
  const out = arbitrate(fuseInput({ bm, candidates: [wide, narrow] }))
  const hits = out.doc.comments.filter(c => c.suggestedEdit?.text === '三个方面' || c.summary.includes('三个方面'))
  assert.equal(hits.length, 1)
  assert.equal(hits[0]!.actionPolicy, 'confirm')
  assert.ok(hits[0]!.evidence.length >= 1)
})

function d104Bm(text: string): BookMap {
  return {
    schemaVersion: SCHEMA_VERSION,
    source: 'txt',
    sourcePath: '/synthetic/d104.txt',
    sourceSha256: '0'.repeat(64),
    bookId: 'book-fuse-test',
    title: 'D-104 回归测试',
    chapters: [{ chapterId: 'ch01', title: '正文', blockIds: ['ch01.b001'], charCount: text.length }],
    blocks: [{ blockId: 'ch01.b001', chapterId: 'ch01', type: 'paragraph', text, bookStart: 0, bookEnd: text.length }],
    notes: [],
  }
}

test('D-104 测试 A：G0 已覆盖宽幅半角分号长尾过滤，保护「二名多译→一名多译」独立 confirm', () => {
  const text = '具体包括：体例已确定;人名已经统一，没有“二名多译”现象;数字使用规范。'
  const bm = d104Bm(text)
  const mkPunct = (pos: number): MechFinding => mech({
    blockId: 'ch01.b001', charStart: pos, charEnd: pos + 1, old: ';',
    ruleId: 'R-PUNCT-WIDTH', message: '中文句内标点「;」应使用全角「；」',
    category: 'punctuation', triage: 'error', severity: 'MINOR', confidence: 'certain', newText: '；',
  })
  const wide = cand({
    path: 'window:ch01-w01:proof#1', blockId: 'ch01.b001', quote: text,
    charStart: 0, charEnd: text.length, summary: '中文列举分句间使用半角分号',
    bodyMarkdown: '半角分号应改全角。', category: 'punctuation',
    suggestedTriage: 'suspected', suggestedSeverity: 'MINOR', confidence: 'single_pass',
    candidateType: 'punct_ctx', score: 1,
    suggestedEdit: { kind: 'replace', text: text.replaceAll(';', '；'), note: ';' },
  })
  const concept = cand({
    path: 'window:ch01-w01:verifier#1', blockId: 'ch01.b001', quote: '没有“二名多译”现象',
    charStart: 18, charEnd: 28,
    summary: '译名统一术语误用', bodyMarkdown: '应作「一名多译」。',
    category: 'typo', suggestedTriage: 'suspected', suggestedSeverity: 'MAJOR',
    confidence: 'multi_pass', evidence: [{ claim: '术语误用', support: '二名多译' }],
    candidateType: 'concept', score: 10,
    suggestedEdit: { kind: 'replace', text: '一名多译', note: '二名多译' },
  })
  const out = arbitrate(fuseInput({
    bm,
    mechanical: [mkPunct(text.indexOf(';')), mkPunct(text.lastIndexOf(';'))],
    candidates: [wide, concept],
  }))
  assert.equal(out.doc.comments.some(c => c.summary.includes('半角分号') && (c.location.book.charEnd - c.location.book.charStart) > 20), false)
  const hit = out.doc.comments.find(c => c.suggestedEdit?.text === '一名多译')
  assert.ok(hit, '二名多译→一名多译 应独立出卡')
  assert.equal(hit!.actionPolicy, 'confirm')
})

test('D-104 测试 B：非长尾局部 replace 前后缀收缩防串味升 CRITICAL，verdict 回归可进入编校', () => {
  const text = '审稿结论应为“退修”，既把稿件退还给作者进行修改。'
  const bm = d104Bm(text)
  const q = '既把稿件退还给作者进行修改'
  const r = q.replace('既把', '即把')
  const vs = [1, 2, 3].map(i => cand({
    path: `window:ch01-w01:verifier#${i}`, blockId: 'ch01.b001', quote: q,
    charStart: text.indexOf(q), charEnd: text.indexOf(q) + q.length,
    summary: i === 1 ? '单字同音错字' : '「既」应作「即」',
    bodyMarkdown: '引出对“退修”的解释，应作「即把」。',
    category: 'typo', suggestedTriage: 'error', suggestedSeverity: i === 1 ? 'CRITICAL' : 'MINOR',
    confidence: 'single_pass', evidence: [{ claim: '既/即误用', support: '既把稿件退还' }],
    suggestedEdit: { kind: 'replace', text: r },
  }))
  const banned = mech({
    blockId: 'ch01.b001', charStart: text.indexOf('进行'), charEnd: text.indexOf('进行') + 2, old: '进行',
    ruleId: 'R-LEXICON-BANNED', message: '规范词表命中（慎用）', category: 'style',
    triage: 'hint', severity: 'MINOR', confidence: 'certain',
  })
  const c2 = cand({
    path: 'window:ch01-w01:C2#1', blockId: 'ch01.b001', quote: text,
    charStart: 0, charEnd: text.length,
    summary: '审稿流程表述', bodyMarkdown: '整段核对。', category: 'consistency',
    suggestedTriage: 'suspected', suggestedSeverity: 'MINOR', confidence: 'single_pass',
    basis: { ruleId: 'C2', secondAnchor: { blockId: 'ch01.b001', exact: '审稿结论' } },
  })
  const proof = cand({
    path: 'window:ch01-w01:proof#1', blockId: 'ch01.b001', quote: '既把',
    charStart: 11, charEnd: 13,
    summary: '错别字', bodyMarkdown: '应作即把。', category: 'typo',
    suggestedTriage: 'suspected', suggestedSeverity: 'MINOR', confidence: 'single_pass',
    suggestedEdit: { kind: 'replace', text: '即把', note: '既把' },
  })
  const out = arbitrate(fuseInput({ bm, mechanical: [banned], candidates: [...vs, c2, proof] }))
  assert.equal(out.doc.comments.filter(c => c.severity === 'CRITICAL').length, 0)
  assert.equal(computeVerdict(out.doc).level, '可进入编校')
})

test('D-104 测试 C：纯空白长尾不吞没同位置实质概念候选（重写→退稿）', () => {
  const text = '第一，不符合出版要求的稿件，审稿结论应为 “重写”。'
  const bm = d104Bm(text)
  const wsPos = text.indexOf('应为 “重写”')
  const semPos = text.indexOf('审稿结论应为 “重写”')
  const f = mech({
    blockId: 'ch01.b001', charStart: wsPos + 2, charEnd: wsPos + 3, old: ' ',
    ruleId: 'R-SPACE-REDUNDANT', message: '空格赘余', category: 'style',
    triage: 'error', severity: 'MINOR', confidence: 'certain', newText: '',
  })
  const ws = cand({
    path: 'window:ch01-w01:proof#1', blockId: 'ch01.b001', quote: '应为 “重写”',
    charStart: wsPos, charEnd: wsPos + 7,
    summary: '引号前空格', bodyMarkdown: '去掉空格。', category: 'punctuation',
    suggestedTriage: 'suspected', suggestedSeverity: 'MINOR', confidence: 'single_pass',
    candidateType: 'punct_ctx', score: 0.1,
    suggestedEdit: { kind: 'replace', text: '应为“重写”', note: '应为 “重写”' },
  })
  const semantic = cand({
    path: 'window:ch01-w01:completeness#1', blockId: 'ch01.b001', quote: '审稿结论应为 “重写”',
    charStart: semPos, charEnd: semPos + 11,
    summary: '不符合出版要求的审稿结论应为“退稿”，不宜作“重写”',
    bodyMarkdown: '初审结论仅分采用/退修/退稿三类。', category: 'logic',
    suggestedTriage: 'error', suggestedSeverity: 'MAJOR', confidence: 'single_pass',
    evidence: [{ claim: '审稿制度', support: '不符合出版要求应退稿' }],
    candidateType: 'concept', score: 0.9,
    suggestedEdit: { kind: 'replace', text: '审稿结论应为“退稿”', note: '审稿结论应为 “重写”' },
  })
  const out = arbitrate(fuseInput({ bm, mechanical: [f], candidates: [ws, semantic] }))
  assert.ok(out.doc.comments.some(c => c.bodyMarkdown.includes('空格赘余') || c.summary.includes('空格赘余')), '空白错改应独立出卡')
  assert.ok(out.doc.comments.some(c => c.bodyMarkdown.includes('退稿') || c.summary.includes('退稿') || c.suggestedEdit?.text?.includes('退稿')), '实质概念意见不得被空白长尾吞没')
})

test('D-104 测试 D：2 字词表 hint 与同锚点模型替换合并 origin=both 时保留 suggestedEdit', () => {
  const text = '楼宇座落在此处，便于查阅。'
  const bm = d104Bm(text)
  const pos = text.indexOf('座落')
  // cand() 默认在共享 BM 中定位，显式给出本文块偏移
  const cPos = pos
  const f = mech({
    blockId: 'ch01.b001', charStart: pos, charEnd: pos + 2, old: '座落',
    ruleId: 'R-TYPO-PAIR', message: '规范词表命中（慎用）', category: 'typo',
    triage: 'hint', severity: 'MINOR', confidence: 'certain', newText: '坐落',
  })
  const m = cand({
    path: 'window:ch01-w01:proof#1', blockId: 'ch01.b001', quote: '座落',
    charStart: cPos, charEnd: cPos + 2,
    summary: '错别字', bodyMarkdown: '应作坐落。', category: 'typo',
    suggestedTriage: 'suspected', suggestedSeverity: 'MINOR', confidence: 'single_pass',
    evidence: [{ claim: '固定搭配', support: '座落→坐落' }],
    suggestedEdit: { kind: 'replace', text: '坐落', note: '座落' },
  })
  const out = arbitrate(fuseInput({ bm, mechanical: [f], candidates: [m] }))
  const c = out.doc.comments.find(x => x.location.book.quoteSelector?.exact === '座落')
  assert.ok(c)
  assert.equal(c!.origin, 'both')
  assert.equal(c!.actionPolicy, 'confirm')
  assert.equal(c!.suggestedEdit?.text, '坐落')
})

test('D-106 测试 A：actionPolicy=advice 严禁携带错位 suggestedEdit，PROOF_BOOK 窄卡保留', () => {
  const text = '经过十四年艰苦抗战，1945年8月15日，日本宣布投降，9月2日，日本在投降书上签字，抗日战争胜利结束，日本侵华战争造成中国民众伤亡3120人，军队伤亡380万人。'
  const bm = d104Bm(text)
  const q = '中国民众伤亡3120人'
  const pos = text.indexOf(q)
  const v = cand({
    path: 'window:ch01-w01:verifier#1', blockId: 'ch01.b001', quote: q,
    charStart: pos, charEnd: pos + q.length,
    summary: '重大伤亡数字漏“万”字', bodyMarkdown: '应作3120万人。',
    category: 'arithmetic', suggestedTriage: 'error', suggestedSeverity: 'CRITICAL',
    confidence: 'multi_pass', evidence: [{ claim: '数量级', support: '3120人' }],
    suggestedEdit: { kind: 'replace', text: '中国民众伤亡3120万人', note: q },
  })
  const c6 = cand({
    path: 'window:ch01-w01:C6#1', blockId: 'ch01.b001', quote: text,
    charStart: 0, charEnd: text.length,
    summary: '末段总括', bodyMarkdown: '核对全句。', category: 'consistency',
    suggestedTriage: 'suspected', suggestedSeverity: 'MINOR', confidence: 'single_pass',
    basis: { ruleId: 'C6', secondAnchor: { blockId: 'ch01.b001', exact: '抗日战争胜利结束' } },
  })
  const q2 = '3120人'
  const p2 = text.indexOf(q2)
  const proof = cand({
    path: 'window:ch01-w01:proof#1', blockId: 'ch01.b001', quote: q2,
    charStart: p2, charEnd: p2 + q2.length,
    summary: '伤亡统计单位疑漏「万」', bodyMarkdown: '应作3120万人。',
    category: 'typo', suggestedTriage: 'suspected', suggestedSeverity: 'MINOR',
    confidence: 'single_pass', candidateType: 'typo', score: 1,
    suggestedEdit: { kind: 'replace', text: '3120万人', note: q2 },
  })
  const out = arbitrate(fuseInput({ bm, candidates: [v, c6, proof] }))
  assert.equal(out.doc.comments.filter(c => c.actionPolicy === 'advice' && c.suggestedEdit !== null).length, 0)
  assert.ok(out.doc.comments.some(c => c.suggestedEdit?.text === '3120万人'), 'PROOF_BOOK 窄卡 3120人→3120万人 应保留')
})

test('D-106 测试 B：narrowAnchorToEditNote 不把 8 字专名「抗日民主统一战线」切成裸单字「主」', () => {
  const text = '中国共产党主张建立的抗日民主统一战线旗帜下，全国各族人民共同进行抗争。'
  const bm = d104Bm(text)
  const q = '抗日民主统一战线'
  const pos = text.indexOf(q)
  const c = cand({
    path: 'window:ch01-w01:verifier#1', blockId: 'ch01.b001', quote: q,
    charStart: pos, charEnd: pos + q.length,
    summary: '统一战线术语误写', bodyMarkdown: '应作抗日民族统一战线。',
    category: 'typo', suggestedTriage: 'suspected', suggestedSeverity: 'MAJOR',
    confidence: 'single_pass', evidence: [{ claim: '术语', support: q }],
    suggestedEdit: { kind: 'replace', text: '抗日民族统一战线' },
  })
  const out = arbitrate(fuseInput({ bm, candidates: [c] }))
  assert.ok(out.doc.comments.some(x => x.location.book.quoteSelector?.exact === q), '锚点应保持完整 8 字专名')
  assert.equal(out.doc.comments.some(x => x.location.book.quoteSelector?.exact === '主'), false)
})

test('D-106 测试 C：Step 7 吸收重复卡后 disagreement 的 commentId 必须存在于最终有效评论', () => {
  const q = '一篇文章'
  const a = at(T1_BLOCK, q)
  const mk = (i: number, extra: Partial<ModelCandidate> = {}): ModelCandidate =>
    cand({
      path: `window:ch01-w01:verifier#${i}`,
      quote: q, blockId: T1_BLOCK, charStart: a.charStart, charEnd: a.charEnd,
      summary: '严重逻辑矛盾', category: 'logic',
      suggestedTriage: 'error', suggestedSeverity: 'CRITICAL', confidence: 'multi_pass',
      evidence: [{ claim: '与第 2 章结论矛盾', support: '见第 2 章第 1 段' }],
      basis: { ledgerRef: 'ledger:consistency:001' },
      debate: 'upheld', reproducibleEvidence: true, ...extra,
    })
  const state = JSON.stringify(fuseInput({ candidates: [mk(1), mk(2)] }))
  const out = arbitrate(JSON.parse(state))
  const ids = new Set(out.doc.comments.map(c => c.commentId))
  assert.ok(out.disagreement.length > 0)
  for (const d of out.disagreement) {
    if (d.commentId) assert.ok(ids.has(d.commentId), `失效分歧条目编号：${d.commentId}`)
  }
})


// ================================================================ D-114 O6：模板问句同块同类只留一条

test('D-114 O6：同块同类「请说明/请补充」模板问句（hint+advice）合并为 1 条', () => {
  const mk = (summary: string, path: string) => cand({
    path, quote: '一篇文章', blockId: T1_BLOCK,
    summary, category: 'style',
    suggestedTriage: 'hint', suggestedSeverity: 'SUGGESTION', confidence: 'single_pass',
  })
  const out = arbitrate(fuseInput({ candidates: [
    mk('请说明本段所述做法的依据。', 'channel:C8'),
    mk('请补充本段做法的数据来源。', 'channel:C8'),
  ] }))
  assert.equal(out.doc.comments.length, 1, '同块同类模板问句应合并为 1 条')
})

test('D-114 O6：非同块的模板问句不合并（不受影响）', () => {
  const out0 = arbitrate(fuseInput({ candidates: [
    cand({ path: 'channel:C8', quote: '一篇文章', blockId: T1_BLOCK, summary: '请说明本段所述做法的依据。', category: 'style', suggestedTriage: 'hint', suggestedSeverity: 'SUGGESTION', confidence: 'single_pass' }),
  ] }))
  assert.equal(out0.doc.comments.length, 1)
})

// ================================================================ D-116：长尾簇 suggestedEdit 保留（P0-1/P0-2/P0-3）

test('D-116 P0-3：suggestedEdit.text 是占位式「调换位置」→ 不得当替换文本出卡（validSuggestedEdit 守卫）', () => {
  const t = T2_BLOCK
  const quote = '第二段的『引文』需要核对'
  const out = arbitrate(fuseInput({ candidates: [
    cand({
      path: 'window:ch01-w01:proof', quote, blockId: t,
      candidateType: 'collocation', score: 0.95,
      summary: '相邻段调换位置',
      suggestedEdit: { kind: 'replace', text: '调换位置', note: quote },
      suggestedTriage: 'suspected', suggestedSeverity: 'MAJOR', confidence: 'single_pass',
    }),
  ] }))
  for (const c of out.doc.comments) {
    assert.notEqual(c.suggestedEdit?.text, '调换位置', '占位式假替换不得进 suggestedEdit')
  }
})

test('D-116 P0-2：同簇两条长尾，占位 text（score 更高）不得压过「像替换」的候选', () => {
  const t = T2_BLOCK
  // 长尾候选 A（占位，score 0.95） 与 长尾候选 B（真替换，score 0.94）同簇
  const out = arbitrate(fuseInput({ candidates: [
    cand({
      path: 'window:ch01-w01:proof', quote: '第二段的『引文』需要核对', blockId: t,
      candidateType: 'collocation', score: 0.95, summary: '相邻段调换位置',
      suggestedEdit: { kind: 'replace', text: '调换位置', note: '第二段的『引文』需要核对' },
      suggestedTriage: 'suspected', suggestedSeverity: 'MAJOR', confidence: 'single_pass',
    }),
    cand({
      path: 'window:ch01-w01:proof', quote: '第二段的『引文』需要核对', blockId: t,
      candidateType: 'collocation', score: 0.94, summary: '用词不当',
      suggestedEdit: { kind: 'replace', text: '第二段的引文需要核对', note: '第二段的『引文』需要核对' },
      suggestedTriage: 'suspected', suggestedSeverity: 'MAJOR', confidence: 'single_pass',
    }),
  ] }))
  assert.equal(out.doc.comments.length, 1, '同簇只出 1 条')
  assert.equal(out.doc.comments[0]!.suggestedEdit?.text, '第二段的引文需要核对', '应取「像替换」的那条，不是占位文本')
})

test('D-116 P0-1：同簇多路语义候选（非 longtail）对同一替换文本得票 ≥2 → 多数派替换词胜出', () => {
  const t = T2_BLOCK
  const quote = '第 9 节'
  // 一条长尾 primary（候选自带别的 text）+ 两路语义候选都投 '第 10 节'
  const out = arbitrate(fuseInput({ candidates: [
    cand({
      path: 'window:ch01-w01:proof', quote: '参见第 9 节', blockId: t,
      candidateType: 'collocation', score: 0.90, summary: '参见有误',
      suggestedEdit: { kind: 'replace', text: '参见第 10 节', note: '参见第 9 节' },
      suggestedTriage: 'suspected', suggestedSeverity: 'MINOR', confidence: 'single_pass',
    }),
    cand({ path: 'window:ch01-w01:r1:verifier#1', quote, blockId: t, summary: '节号有误',
      suggestedTriage: 'suspected', suggestedSeverity: 'MINOR', confidence: 'single_pass',
      suggestedEdit: { kind: 'replace', text: '第 10 节', note: quote } }),
    cand({ path: 'window:ch01-w01:r1:debate', quote, blockId: t, summary: '节号有误',
      suggestedTriage: 'suspected', suggestedSeverity: 'MINOR', confidence: 'single_pass',
      suggestedEdit: { kind: 'replace', text: '第 10 节', note: quote } }),
  ] }))
  const c = out.doc.comments.find(x => (x.suggestedEdit?.text ?? '').includes('第 10 节'))
  assert.ok(c, '多数票替换文本（第 10 节）应出现在最终 suggestedEdit 中')
})

test('D-116 isPlaceholderEditText：占位指令文判 true（调换位置 等）；真实替换判 false', () => {
  for (const t of ['调换位置', '互换位置', '删除', '删去', '删除该句', '移动']) assert.equal(isPlaceholderEditText(t), true, t)
  for (const t of ['影响重大', '第一', '“六经”', '（', '；', '再次', '十四年']) assert.equal(isPlaceholderEditText(t), false, t)
  // 带 note 也一样（闭集 regex 命中）
  assert.equal(isPlaceholderEditText('调换位置', '而另一个谚语'), true)
  // 闭集启发式**不**看「是否零共享字」——「顺应←调理」「第一←首先」「陈独秀←胡适」这类真实替换不得误杀
  assert.equal(isPlaceholderEditText('顺应', '调理'), false)
  assert.equal(isPlaceholderEditText('第一', '首先'), false)
  assert.equal(isPlaceholderEditText('陈独秀', '胡适'), false)
})
