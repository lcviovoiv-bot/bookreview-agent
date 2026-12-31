/**
 * tests/audit.test.ts —— B4-03 终检与独立重放验收测试（node:test + node:assert）。
 *
 * 覆盖：
 *  - auditReview：合格产物（renderReport 生成的 reportMd + store.replay 生成的 effective）→ ok:true；
 *    逐项破坏 → 对应 check FAIL（报告缺节 / 未确认 rule_k 却 triage error / actionPolicy 缺失 /
 *    报告含禁语 / authorNote 缺失 / 有未修 BLOCKER 却 verdict「可进入编校」/ basis.pack 缺 effectiveFrom /
 *    正文内部枚举 / 报告出现未知 commentId / 报告漏条目 / 披露缺项 / 锚点失败 / 覆盖率不足）；
 *  - auditFix：合格改稿产物 → ok:true；逐项破坏 → 对应 check FAIL（未确认却进 changes / human 被标 confirmed /
 *    skipped 与 unconfirmed-list.md 不一致 / skipped 混入 changes / 确认后定级不符 / 长尾越级 / override 越两级 /
 *    hint 行调级）；
 *  - eval/replay-check：replayIndependently 与 store.replay 逐字段一致（含 undo / batch_adopt / offsetsAfter=null /
 *    override / seen / mark_needs_fix）；checkOutDir 对磁盘产物 ok:true 且 sha256 相同；
 *    篡改 effective → mismatch 被检出；effective 缺失 / review 缺失 → ok:false + reason；
 *    actions 为空（含文件缺失）→ effective ≡ snapshot 弱比较；actions 截断 / 坏行 → 告警 + 按已合法行重放；
 *    CLI（node eval/replay-check.ts <outDir>）exit 0 / 1。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import type {
  BookMap,
  EffectiveDocument,
  ReviewComment,
  ReviewDocument,
  Severity,
} from '../src/contracts.ts'
import { SCHEMA_VERSION } from '../src/contracts.ts'
import { computeStats, replay } from '../src/store/effective.ts'
import type { ActionRecordWithBatch } from '../src/store/effective.ts'
import { renderReport } from '../src/report/render-md.ts'
import type { ReportContext } from '../src/report/types.ts'
import { auditFix, auditReview } from '../src/report/audit.ts'
import type { AuditCheck, AuditResult } from '../src/report/audit.ts'
import { checkOutDir, replayIndependently } from '../eval/replay-check.ts'
import { canonical } from '../src/util/json.ts'
import { sha256 } from '../src/util/hash.ts'

// ================================================================ 夹具

const ID = {
  a: 'c-001-aaaa0001',
  mech: 'c-002-bbbb0002',
  kb3: 'c-003-cccc0003',
  hint: 'c-004-dddd0004',
  lt: 'c-005-eeee0005',
  risk: 'c-006-ffff0006',
  advice: 'c-007-0000a007',
  kb2: 'c-008-0000b008',
} as const

function loc(blockId: string, exact: string, charStart = 0): ReviewComment['location'] {
  const chapterId = blockId.split('.')[0] as string
  return { book: { chapterId, blockId, charStart, charEnd: charStart + exact.length, quoteSelector: { exact, prefix: '', suffix: '' } } }
}

function mk(over: Partial<ReviewComment> & { commentId: string }): ReviewComment {
  return {
    origin: 'rule',
    lane: 'proofreading',
    triage: 'error',
    severity: 'MINOR',
    category: 'typo',
    confidence: 'certain',
    summary: '示例事项',
    bodyMarkdown: '示例正文。',
    location: loc('ch01.b001', '示例原文'),
    evidence: [],
    basis: {},
    suggestedEdit: null,
    advice: null,
    actionPolicy: 'auto',
    editorState: 'open',
    severityOverride: null,
    severityOverrideReason: null,
    authorNote: '请核对相关表述。',
    relatedCommentIds: [],
    source: { passes: 1, agreed: 1, channel: 'proof' },
    ...over,
  }
}

const PACK = (packId: string, effectiveFrom: string | null) => ({
  packId,
  packVersion: '2026.12',
  entryId: `${packId}-e001`,
  refText: '参考原文',
  effectiveFrom,
  packBuiltAt: '2026-12-01',
  supersedes: null,
})

/** 基线 8 条：A 类 / 机械 BLOCKER / M-K3 / M-K1 hint 行 / 长尾候选 / risk / C 类 advice / M-K2 未确认。 */
function baselineComments(): ReviewComment[] {
  return [
    mk({
      commentId: ID.a, origin: 'rule', lane: 'proofreading', triage: 'error', severity: 'MINOR', category: 'typo',
      confidence: 'certain', summary: '「做为」应为「作为」', location: loc('ch01.b001', '做为', 2),
      suggestedEdit: { kind: 'replace', text: '作为' }, basis: { ruleId: 'R-TYPO-PAIR' }, actionPolicy: 'auto',
      authorNote: '建议将「做为」改为「作为」。',
    }),
    mk({
      commentId: ID.mech, origin: 'mechanical', lane: 'proofreading', triage: 'error', severity: 'BLOCKER',
      category: 'arithmetic', confidence: 'certain', summary: '算式「12 + 30 = 45」有误',
      location: loc('ch02.b004', '12 + 30 = 45'), suggestedEdit: { kind: 'replace', text: '12 + 30 = 42' },
      basis: { ruleId: 'C-ARITH' }, actionPolicy: 'auto', authorNote: '请复核算式结果。',
    }),
    mk({
      commentId: ID.kb3, origin: 'rule_k', lane: 'review', triage: 'suspected', severity: 'MAJOR',
      category: 'compliance', confidence: 'certain', summary: '法规名称与收录文号不一致，待确认',
      location: loc('ch03.b002', '《示例法规》第十条'), suggestedEdit: { kind: 'replace', text: '《示例法规》（2024 年修订）第十条' },
      basis: { pack: PACK('M-K3', '2026-01-01') }, actionPolicy: 'confirm', confirmState: 'pending',
      authorNote: '请核对法规名称与文号。', source: { passes: 1, agreed: 1, channel: 'C7' },
    }),
    mk({
      commentId: ID.hint, origin: 'rule_k', lane: 'proofreading', triage: 'hint', severity: 'MINOR',
      category: 'compliance', confidence: 'human', summary: '禁用词出现于引号内，属合理引用',
      location: loc('ch07.b002', '合理引用', 2),
      basis: { pack: PACK('M-K1', null) }, actionPolicy: 'confirm', confirmState: 'pending',
      ruleTag: 'banned_word_legit_quote', authorNote: '该词属合理引用。', suggestedEdit: null, advice: null,
    }),
    mk({
      commentId: ID.lt, origin: 'model', lane: 'proofreading', triage: 'suspected', severity: 'MINOR',
      category: 'typo', confidence: 'single_pass', summary: '疑似搭配不当：提高…力度',
      location: loc('ch04.b001', '提高力度', 3), suggestedEdit: { kind: 'replace', text: '加大力度' },
      basis: { ruleId: 'PROOF_BOOK:typo' }, actionPolicy: 'confirm', confirmState: 'pending',
      authorNote: '建议改为「加大力度」。', source: { passes: 1, agreed: 1, channel: 'proof' },
    }),
    mk({
      commentId: ID.risk, origin: 'model', lane: 'review', triage: 'risk', severity: 'SUGGESTION',
      category: 'compliance', confidence: 'human', summary: '涉及时政表述，需人工核对最新提法',
      location: loc('ch06.b001', '有关时政表述片段'), advice: '只列待核清单，请编辑人工核对',
      basis: {}, actionPolicy: 'risk', confirmState: undefined, authorNote: null,
      source: { passes: 0, agreed: 0, channel: 'C6' },
    }),
    mk({
      commentId: ID.advice, origin: 'model', lane: 'review', triage: 'hint', severity: 'SUGGESTION',
      category: 'style', confidence: 'single_pass', summary: '本段可压缩，避免重复交代背景',
      location: loc('ch05.b003', '如前所述背景'), advice: '建议删去与第二章重复的背景交代',
      basis: {}, actionPolicy: 'advice', confirmState: undefined, authorNote: null,
      source: { passes: 1, agreed: 1, channel: 'C1' },
    }),
    mk({
      commentId: ID.kb2, origin: 'rule_k', lane: 'review', triage: 'suspected', severity: 'MAJOR',
      category: 'compliance', confidence: 'certain', summary: '重要讲话引文与收录原文不一致，待确认',
      location: loc('ch08.b001', '讲话引文示例'), suggestedEdit: { kind: 'replace', text: '讲话引文（校正）示例' },
      basis: { pack: PACK('M-K2', '2026-01-01') }, actionPolicy: 'confirm', confirmState: 'pending',
      authorNote: '请核对重要讲话引文原文。', source: { passes: 1, agreed: 1, channel: 'C7' },
    }),
  ]
}

function snapshotOf(comments: ReviewComment[]): ReviewDocument {
  return {
    schemaVersion: SCHEMA_VERSION,
    bookId: 'book-audit-0001',
    bookTitle: '终检测试样书',
    asOf: '2026-12-18',
    dataAsOf: '2026-12-10',
    staleAtReview: false,
    asOfStale: false,
    verdict: { level: '可进入编校', confidence: '低', basis: [] },
    comments,
    stats: computeStats(comments),
  }
}

function act(seq: number, p: Record<string, unknown>): ActionRecordWithBatch {
  return {
    actionId: `act-${seq}-${String(seq).padStart(8, '0')}`,
    seq,
    actor: 'editor',
    at: '2026-12-18T00:00:00.000Z',
    source: 'ui',
    ...p,
  } as unknown as ActionRecordWithBatch
}

/** 基线动作：batch_adopt（A 类）/ 确认 M-K3 / 调级 / 确认长尾 / 调级 / hint 行改判 / 手改 C 类 / seen risk。 */
function baselineActions(): ActionRecordWithBatch[] {
  return [
    act(1, { action: 'batch_adopt', commentIds: [ID.a], batchId: 'b-001', source: 'cli' }),
    act(2, { action: 'adopt', commentId: ID.kb3 }),
    act(3, { action: 'override_severity', commentId: ID.kb3, severityOverride: 'CRITICAL', reason: '误引条款，降一级' }),
    act(4, { action: 'adopt', commentId: ID.lt }),
    act(5, { action: 'override_severity', commentId: ID.lt, severityOverride: 'MAJOR', reason: '影响语义，升一级' }),
    act(6, { action: 'mark_needs_fix', commentId: ID.hint }),
    act(7, {
      action: 'edit', commentId: ID.advice,
      before: { blockId: 'ch05.b003', charStart: 0, charEnd: 8, text: '如前所述背景交代' },
      after: { blockId: 'ch05.b003', charStart: 0, charEnd: 6, text: '如前所述背景' },
      offsetsAfter: { [ID.advice]: { blockId: 'ch05.b003', charStart: 0, charEnd: 6 } },
    }),
    act(8, { action: 'seen', commentId: ID.risk }),
  ]
}

function ctxOf(): ReportContext {
  return {
    coverage: {
      blocks: [], uncovered: [], insufficient: [], excluded: [], coveredByTarget: 4, passesPerWindow: 4,
      summary: { totalBlocks: 10, excludedBlocks: 0, evaluatedBlocks: 10, coveredBlocks: 10, uncoveredBlocks: 0, insufficientBlocks: 0, coveredRatio: 1 },
    },
    mechanical: { scannedBlocks: 10, totalBlocks: 10, scannedRatio: 1, errors: [] },
    disagreement: [],
    packVersions: [
      { packId: 'M-K1', version: '2026.12', builtAt: '2026-12-01', signedOff: true },
      { packId: 'M-K2', version: '2026.12', builtAt: '2026-12-01', signedOff: true },
      { packId: 'M-K3', version: '2026.12', builtAt: '2026-12-01', signedOff: true },
    ],
    chainGaps: 1,
    claimsNotExtracted: 2,
    unanchored: 2,
  }
}

function baseline(): { snap: ReviewDocument; eff: EffectiveDocument; md: string; ctx: ReportContext } {
  const snap = snapshotOf(baselineComments())
  const eff = replay(snap, baselineActions())
  const ctx = ctxOf()
  const md = renderReport(eff, ctx)
  return { snap, eff, md, ctx }
}

function reviewInput(eff: EffectiveDocument, md: string, ctx: ReportContext) {
  return {
    doc: eff,
    reportMd: md,
    coverage: ctx.coverage ?? undefined,
    mechanical: ctx.mechanical ?? undefined,
    unfinishedChannels: [] as string[],
    unconfirmedLongtail: eff.unconfirmedLongtail ?? 0,
  }
}

function checkOf(r: AuditResult, id: string): AuditCheck {
  const c = r.checks.find(x => x.id === id)
  assert.ok(c, `应存在 check：${id}（实际：${r.checks.map(x => x.id).join(', ')}）`)
  return c as AuditCheck
}

function assertCheckFails(r: AuditResult, id: string): void {
  assert.equal(r.ok, false, '整体应 FAIL')
  const c = checkOf(r, id)
  assert.equal(c.ok, false, `check ${id} 应 FAIL（detail=${c.detail ?? ''}）`)
  assert.ok(r.failures.some(f => f.startsWith(id)), `failures 应列出 ${id}`)
}

function bmFromComments(comments: readonly ReviewComment[]): BookMap {
  const byBlock = new Map<string, { chapterId: string; text: string }>()
  for (const c of comments) {
    const b = c.location.book
    if (byBlock.has(b.blockId)) continue
    const text = '·'.repeat(b.charStart) + b.quoteSelector.exact + '·'.repeat(4)
    byBlock.set(b.blockId, { chapterId: b.chapterId, text })
  }
  const blocks = [...byBlock.entries()].map(([blockId, v]) => ({
    blockId, chapterId: v.chapterId, type: 'paragraph' as const, text: v.text,
    bookStart: 0, bookEnd: v.text.length,
  }))
  const chapIds = [...new Set(blocks.map(b => b.chapterId))]
  return {
    schemaVersion: SCHEMA_VERSION, source: 'txt', sourcePath: 'x.txt', sourceSha256: '0'.repeat(64),
    bookId: 'book-audit-0001', title: '终检测试样书',
    chapters: chapIds.map(chapterId => ({
      chapterId, title: chapterId, blockIds: blocks.filter(b => b.chapterId === chapterId).map(b => b.blockId),
      charCount: blocks.filter(b => b.chapterId === chapterId).reduce((n, b) => n + b.text.length, 0),
    })),
    blocks, notes: [],
  }
}

// ================================================================ auditReview

test('auditReview：合格产物（renderReport + store.replay）→ ok:true，全部 check 通过', () => {
  const { eff, md, ctx } = baseline()
  const r = auditReview(reviewInput(eff, md, ctx))
  assert.equal(r.ok, true, `应通过：${r.failures.join(' | ')}`)
  assert.deepEqual(r.failures, [])
  for (const c of r.checks) assert.equal(c.ok, true, `check ${c.id} 不应失败：${c.detail ?? ''}`)
  // 覆盖 §9.3 要求的检查项
  for (const id of [
    'commentid-unique', 'action-policy-complete', 'confirm-pending-not-error', 'author-note', 'rule-k-basis',
    'anchor-ok', 'verdict-hard-rule', 'verdict-consistent', 'stats-consistent',
    'report-commentids-known', 'report-all-comments-present', 'report-sections', 'report-forbidden-assertions',
    'report-internal-enums', 'disclosure-waitlist', 'disclosure-unanchored', 'disclosure-unfinished',
    'disclosure-unconfirmed-longtail', 'disclosure-rejected', 'disclosure-coverage', 'disclosure-degrade',
    'mechanical-coverage', 'coverage-ratio',
  ]) {
    assert.ok(r.checks.some(c => c.id === id), `缺 check：${id}`)
  }
  assert.equal(typeof r.summary.checks, 'number')
  assert.ok(r.summary.passed >= 20)
  // 位置参数简写形式：auditReview(doc, artifacts)
  const r2 = auditReview(eff, { reportMd: md, coverage: ctx.coverage ?? undefined, mechanical: ctx.mechanical ?? undefined })
  assert.equal(r2.ok, true, `简写形式应通过：${r2.failures.join(' | ')}`)
})

test('auditReview：删 report 中 §8 标题 → report-sections FAIL', () => {
  const { eff, md, ctx } = baseline()
  const broken = md.replace(/^## §8 .*$/m, '')
  const r = auditReview(reviewInput(eff, broken, ctx))
  assertCheckFails(r, 'report-sections')
  assert.ok(checkOf(r, 'report-sections').detail?.includes('§8'))
})

test('auditReview：未确认 rule_k 却 triage error → confirm-pending-not-error FAIL', () => {
  const { eff, md, ctx } = baseline()
  const e2 = structuredClone(eff)
  const c = e2.comments.find(x => x.commentId === ID.kb2)!
  c.triage = 'error'
  const r = auditReview(reviewInput(e2, md, ctx))
  assertCheckFails(r, 'confirm-pending-not-error')
  assert.ok(checkOf(r, 'confirm-pending-not-error').detail?.includes(ID.kb2))
})

test('auditReview：删除 actionPolicy → action-policy-complete FAIL', () => {
  const { eff, md, ctx } = baseline()
  const e2 = structuredClone(eff)
  const c = e2.comments.find(x => x.commentId === ID.kb2) as unknown as Record<string, unknown>
  delete c.actionPolicy
  const r = auditReview(reviewInput(e2, md, ctx))
  assertCheckFails(r, 'action-policy-complete')
  assert.ok(checkOf(r, 'action-policy-complete').detail?.includes(ID.kb2))
})

test('auditReview：reportMd 塞入「已核实」→ report-forbidden-assertions FAIL', () => {
  const { eff, md, ctx } = baseline()
  const r = auditReview(reviewInput(eff, md + '\n经比对，该数据已核实。\n', ctx))
  assertCheckFails(r, 'report-forbidden-assertions')
  assert.ok(checkOf(r, 'report-forbidden-assertions').detail?.includes('已核实'))
})

test('auditReview：去掉 authorNote → author-note FAIL', () => {
  const { eff, md, ctx } = baseline()
  const e2 = structuredClone(eff)
  e2.comments.find(x => x.commentId === ID.a)!.authorNote = ''
  const r = auditReview(reviewInput(e2, md, ctx))
  assertCheckFails(r, 'author-note')
  assert.ok(checkOf(r, 'author-note').detail?.includes(ID.a))
})

test('auditReview：有未修 BLOCKER 却 verdict「可进入编校」→ verdict-hard-rule FAIL（且 verdict-consistent FAIL）', () => {
  const { eff, md, ctx } = baseline()
  // 确认基线确有未修 BLOCKER（机械 BLOCKER 仍 open/error）
  const unprocessed = eff.comments.filter(c => (c.editorState === 'open' || c.editorState === 'stale') && c.triage === 'error' && c.severity === 'BLOCKER')
  assert.equal(unprocessed.length, 1)
  const e2 = structuredClone(eff)
  e2.verdict = { level: '可进入编校', confidence: '低', basis: [] }
  const r = auditReview(reviewInput(e2, md, ctx))
  assertCheckFails(r, 'verdict-hard-rule')
  assertCheckFails(r, 'verdict-consistent')
})

test('auditReview：basis.pack 缺 effectiveFrom（M-K3）→ rule-k-basis FAIL；M-K1 的 effectiveFrom 非 null 也 FAIL', () => {
  const { eff, md, ctx } = baseline()
  const e1 = structuredClone(eff)
  ;(e1.comments.find(x => x.commentId === ID.kb3)!.basis.pack as { effectiveFrom: string | null }).effectiveFrom = null
  assertCheckFails(auditReview(reviewInput(e1, md, ctx)), 'rule-k-basis')

  const e2 = structuredClone(eff)
  ;(e2.comments.find(x => x.commentId === ID.hint)!.basis.pack as { effectiveFrom: string | null }).effectiveFrom = '2026-01-01'
  assertCheckFails(auditReview(reviewInput(e2, md, ctx)), 'rule-k-basis')

  // rule_k 完全缺 basis.pack
  const e3 = structuredClone(eff)
  e3.comments.find(x => x.commentId === ID.kb2)!.basis = {}
  assertCheckFails(auditReview(reviewInput(e3, md, ctx)), 'rule-k-basis')
})

test('auditReview：正文塞入内部枚举 → report-internal-enums FAIL（§12.8 内部小节之后允许）', () => {
  const { eff, md, ctx } = baseline()
  const r = auditReview(reviewInput(eff, md.replace('## §2 ', 'BLOCKER 测试\n\n## §2 '), ctx))
  assertCheckFails(r, 'report-internal-enums')
  // 内部小节之后的枚举不算正文
  const ok = auditReview(reviewInput(eff, md + '\n（内部）BLOCKER\n', ctx))
  assert.equal(checkOf(ok, 'report-internal-enums').ok, true)
})

test('auditReview：报告出现有效视图之外 commentId / 漏掉条目 → 对应 FAIL', () => {
  const { eff, md, ctx } = baseline()
  assertCheckFails(auditReview(reviewInput(eff, md + '\n见 `c-999-zzzz9999`。\n', ctx)), 'report-commentids-known')
  const noHint = md.split('`' + ID.hint + '`').join('（略）')
  assertCheckFails(auditReview(reviewInput(eff, noHint, ctx)), 'report-all-comments-present')
})

test('auditReview：披露缺项 → disclosure-* FAIL', () => {
  const { eff, md, ctx } = baseline()
  const noWait = md.split('待核清单').join('待核项')
  assertCheckFails(auditReview(reviewInput(eff, noWait, ctx)), 'disclosure-waitlist')
  const noUnanchored = md.split('未锚定').join('未定位')
  assertCheckFails(auditReview(reviewInput(eff, noUnanchored, ctx)), 'disclosure-unanchored')
  const noLongtail = md.split('未确认候选').join('未确认项')
  assertCheckFails(auditReview(reviewInput(eff, noLongtail, ctx)), 'disclosure-unconfirmed-longtail')
  assertCheckFails(auditReview(reviewInput(eff, md.split('未完成').join('部分'), ctx)), 'disclosure-unfinished')
  // 未完成通道逐项披露：传了一个报告里不可能出现的通道名 → 视为未披露
  assertCheckFails(auditReview({ ...reviewInput(eff, md, ctx), unfinishedChannels: ['C-UNFINISHED-X'] }), 'disclosure-unfinished')
})

test('auditReview：锚点失败（无 bm 结构自检；有 bm 用 verifyLocation）→ anchor-ok FAIL', () => {
  const { eff, md, ctx } = baseline()
  // 结构自检：exact 为空
  const e1 = structuredClone(eff)
  e1.comments.find(x => x.commentId === ID.a)!.location.book.quoteSelector.exact = ''
  assertCheckFails(auditReview(reviewInput(e1, md, ctx)), 'anchor-ok')
  // 结构自检：charEnd <= charStart
  const e2 = structuredClone(eff)
  e2.comments.find(x => x.commentId === ID.a)!.location.book.charEnd = 2
  assertCheckFails(auditReview(reviewInput(e2, md, ctx)), 'anchor-ok')

  // 有 bm：基线通过
  const bm = bmFromComments(eff.comments)
  const ok = auditReview({ ...reviewInput(eff, md, ctx), bm })
  assert.equal(checkOf(ok, 'anchor-ok').ok, true, checkOf(ok, 'anchor-ok').detail)
  // 篡改一处 exact（与 block.text.slice 不等）→ fail
  const e3 = structuredClone(eff)
  e3.comments.find(x => x.commentId === ID.a)!.location.book.quoteSelector.exact = '作为'
  const r3 = auditReview({ ...reviewInput(e3, md, ctx), bm })
  assertCheckFails(r3, 'anchor-ok')
})

test('auditReview：机械层未 100% 扫描 / 覆盖率 <99% → FAIL；未传 optional 输入 → warnings 而非失败', () => {
  const { eff, md, ctx } = baseline()
  const r1 = auditReview({ ...reviewInput(eff, md, ctx), mechanical: { scannedBlocks: 9, totalBlocks: 10, scannedRatio: 0.9, errors: [] } })
  assertCheckFails(r1, 'mechanical-coverage')
  const cov = structuredClone(ctx.coverage!)
  cov.summary.coveredRatio = 0.95
  const r2 = auditReview({ ...reviewInput(eff, md, ctx), coverage: cov })
  assertCheckFails(r2, 'coverage-ratio')

  // 未传 reportMd → 跳过报告检查并写 warning，不失败
  const r3 = auditReview({ doc: eff })
  assert.equal(r3.ok, true, `未传 reportMd 应不失败：${r3.failures.join(' | ')}`)
  assert.ok(r3.warnings.some(w => w.includes('reportMd')))
  assert.equal(r3.checks.some(c => c.id === 'report-sections'), false)
})

test('auditReview：HTML 禁语检查（传 reportHtml 时）', () => {
  const { eff, md, ctx } = baseline()
  const r = auditReview({ ...reviewInput(eff, md, ctx), reportHtml: '<html><body>该数据已核实</body></html>' })
  assertCheckFails(r, 'report-html-forbidden')
})

// ================================================================ auditFix

function fixInput(eff: EffectiveDocument) {
  const changes = [
    { changeId: 'chg-001', commentId: ID.kb3, channel: 'confirm', policy: 'confirm', source: 'rule', ruleId: 'R-KB', old: '《示例法规》第十条', new: '《示例法规》（2024 年修订）第十条' },
    { changeId: 'chg-002', commentId: ID.lt, channel: 'confirm', policy: 'confirm', source: 'model', old: '提高力度', new: '加大力度' },
    { changeId: 'chg-003', commentId: ID.a, channel: 'auto', policy: 'auto', source: 'rule', ruleId: 'R-TYPO-PAIR', old: '做为', new: '作为' },
    { changeId: 'chg-004', commentId: ID.advice, channel: 'human', policy: 'manual', source: 'human', old: '如前所述背景交代', new: '如前所述背景' },
  ]
  const skipped = [{ commentId: ID.kb2, reason: 'unconfirmed', at: '2026-12-18T00:00:00.000Z' }]
  const unconfirmedListMd = [
    '# 未确认清单（unconfirmed-list）',
    '',
    '| commentId | 原因 | 是否手改 |',
    '| --- | --- | --- |',
    `| ${ID.kb2} | unconfirmed | 否 |`,
    '',
  ].join('\n')
  return { effective: eff, changes, skipped, unconfirmedListMd }
}

test('auditFix：合格改稿产物 → ok:true，全部 check 通过', () => {
  const { eff } = baseline()
  const r = auditFix(fixInput(eff))
  assert.equal(r.ok, true, `应通过：${r.failures.join(' | ')}`)
  for (const c of r.checks) assert.equal(c.ok, true, `check ${c.id} 不应失败：${c.detail ?? ''}`)
  for (const id of [
    'commentid-unique', 'confirmed-b-grading', 'severity-override-legal', 'longtail-no-blocker',
    'unconfirmed-not-error', 'changes-comment-known', 'changes-channel-confirm-state',
    'changes-human-not-confirmed', 'skipped-records', 'skipped-md-consistency', 'fidelity-excludes-skipped',
  ]) {
    assert.ok(r.checks.some(c => c.id === id), `缺 check：${id}`)
  }
  assert.equal(r.summary.confirmed, 3)
  assert.equal(r.summary.changes, 4)
  assert.equal(r.summary.skipped, 1)
  // 位置参数简写
  const r2 = auditFix(eff, { changes: fixInput(eff).changes, skipped: fixInput(eff).skipped, unconfirmedListMd: fixInput(eff).unconfirmedListMd })
  assert.equal(r2.ok, true)
})

test('auditFix：未确认 B 类出现在 changes（channel confirm）→ changes-channel-confirm-state FAIL；未确认却 triage error → unconfirmed-not-error FAIL', () => {
  const { eff } = baseline()
  const inp = fixInput(eff)
  const r1 = auditFix({ ...inp, changes: [...inp.changes, { changeId: 'chg-x', commentId: ID.kb2, channel: 'confirm', source: 'rule' }] })
  assertCheckFails(r1, 'changes-channel-confirm-state')
  assert.ok(checkOf(r1, 'changes-channel-confirm-state').detail?.includes(ID.kb2))

  const e2 = structuredClone(eff)
  e2.comments.find(x => x.commentId === ID.kb2)!.triage = 'error'
  assertCheckFails(auditFix({ ...inp, effective: e2 }), 'unconfirmed-not-error')
})

test('auditFix：human 记录被改成 confirmed → changes-human-not-confirmed FAIL', () => {
  const { eff } = baseline()
  const inp = fixInput(eff)
  const changes = inp.changes.map(c => (c.changeId === 'chg-004' ? { ...c, confirmState: 'confirmed', channel: 'confirm' } : c))
  assertCheckFails(auditFix({ ...inp, changes }), 'changes-human-not-confirmed')
})

test('auditFix：skipped 与 unconfirmed-list.md 不一致 / skipped 混入 changes → 对应 FAIL', () => {
  const { eff } = baseline()
  const inp = fixInput(eff)
  assertCheckFails(auditFix({ ...inp, unconfirmedListMd: '# 未确认清单\n（空）\n' }), 'skipped-md-consistency')
  assertCheckFails(auditFix({ ...inp, changes: [...inp.changes, { changeId: 'chg-y', commentId: ID.kb2, channel: 'confirm', source: 'rule' }] }), 'fidelity-excludes-skipped')
  // skipped 记录缺 reason
  assertCheckFails(auditFix({ ...inp, skipped: [{ commentId: ID.kb2 }] }), 'skipped-records')
})

test('auditFix：确认后定级不符 / 长尾越级 / 无理由 override → 对应 FAIL', () => {
  const { eff } = baseline()
  const inp = fixInput(eff)

  // M-K3 确认后应为 BLOCKER（无 override）；这里把 override 抹掉但 severity 留 MAJOR → 不符
  const e1 = structuredClone(eff)
  const c3 = e1.comments.find(x => x.commentId === ID.kb3)!
  c3.severityOverride = null
  c3.severityOverrideReason = null
  c3.severity = 'MAJOR'
  const r1 = auditFix({ ...inp, effective: e1 })
  assertCheckFails(r1, 'confirmed-b-grading')
  assert.ok(checkOf(r1, 'confirmed-b-grading').detail?.includes(ID.kb3))

  // 确认后 B 类 triage 不是 error
  const e2 = structuredClone(eff)
  e2.comments.find(x => x.commentId === ID.kb3)!.triage = 'suspected'
  assertCheckFails(auditFix({ ...inp, effective: e2 }), 'confirmed-b-grading')

  // 长尾候选升 BLOCKER
  const e3 = structuredClone(eff)
  const lt = e3.comments.find(x => x.commentId === ID.lt)!
  lt.severity = 'BLOCKER'
  lt.severityOverride = 'BLOCKER'
  assertCheckFails(auditFix({ ...inp, effective: e3 }), 'longtail-no-blocker')

  // override 越两级（M-K3 BLOCKER → MAJOR 是 2 级）
  const e4 = structuredClone(eff)
  const c4 = e4.comments.find(x => x.commentId === ID.kb3)!
  c4.severityOverride = 'MAJOR'
  c4.severity = 'MAJOR'
  assertCheckFails(auditFix({ ...inp, effective: e4 }), 'severity-override-legal')

  // override 缺 reason
  const e5 = structuredClone(eff)
  const c5 = e5.comments.find(x => x.commentId === ID.kb3)!
  c5.severityOverrideReason = null
  assertCheckFails(auditFix({ ...inp, effective: e5 }), 'severity-override-legal')

  // hint 合理引用行被调级（mark_needs_fix 后为 confirmed / error / MINOR）
  const e6 = structuredClone(eff)
  const h = e6.comments.find(x => x.commentId === ID.hint)!
  h.severityOverride = 'MAJOR'
  h.severity = 'MAJOR'
  h.severityOverrideReason = '手工调级'
  assertCheckFails(auditFix({ ...inp, effective: e6 }), 'confirmed-b-grading')
  assertCheckFails(auditFix({ ...inp, effective: e6 }), 'severity-override-legal')
})

test('auditFix：changes 引用未知 commentId → changes-comment-known FAIL；human 记录被标 confirmedBy → FAIL', () => {
  const { eff } = baseline()
  const inp = fixInput(eff)
  const r = auditFix({ ...inp, changes: [...inp.changes, { changeId: 'chg-z', commentId: 'c-999-zzzz9999', channel: 'confirm', source: 'rule' }] })
  assertCheckFails(r, 'changes-comment-known')
  const changes = inp.changes.map(c => (c.changeId === 'chg-004' ? { ...c, confirmedBy: 'editor' } : c))
  assertCheckFails(auditFix({ ...inp, changes }), 'changes-human-not-confirmed')
})

test('auditFix：未传 changes / skipped → 跳过相关 check 并写 warning，不误判失败', () => {
  const { eff } = baseline()
  const r = auditFix({ effective: eff })
  assert.equal(r.ok, true, `应通过：${r.failures.join(' | ')}`)
  assert.ok(r.warnings.some(w => w.includes('changes')))
  assert.ok(r.warnings.some(w => w.includes('skipped')))
})

// ================================================================ eval/replay-check

function writeOutDir(dir: string, snap: unknown, actions: unknown[], effective: unknown): void {
  writeFileSync(join(dir, 'review.json'), JSON.stringify(snap, null, 2) + '\n', 'utf8')
  writeFileSync(join(dir, 'actions.jsonl'), actions.map(a => JSON.stringify(a)).join('\n') + (actions.length ? '\n' : ''), 'utf8')
  writeFileSync(join(dir, 'review.effective.json'), JSON.stringify(effective, null, 2) + '\n', 'utf8')
}

function tmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

/** 复杂动作集：含 undo（单条 + 整批）、batch_adopt、edit + offsetsAfter=null（stale 仅未处理）、override、seen、mark_needs_fix。 */
function complexActions(): ActionRecordWithBatch[] {
  return [
    act(1, { action: 'adopt', commentId: ID.kb3 }),
    act(2, { action: 'override_severity', commentId: ID.kb3, severityOverride: 'CRITICAL', reason: '降一级' }),
    act(3, { action: 'adopt', commentId: ID.lt }),
    act(4, { action: 'batch_adopt', commentIds: [ID.a], batchId: 'b-100', source: 'cli' }),
    act(5, {
      action: 'edit', commentId: ID.advice,
      before: { blockId: 'ch05.b003', charStart: 0, charEnd: 8, text: '如前所述背景交代' },
      after: { blockId: 'ch05.b003', charStart: 0, charEnd: 6, text: '如前所述背景' },
      offsetsAfter: {
        [ID.advice]: { blockId: 'ch05.b003', charStart: 0, charEnd: 6 },
        [ID.mech]: null, // 未处理 → stale
        [ID.a]: null,    // 已处理（adopted）→ 保持 adopted
      },
    }),
    act(6, { action: 'seen', commentId: ID.risk }),
    act(7, { action: 'mark_needs_fix', commentId: ID.hint }),
    act(8, { action: 'undo', targetActionId: 'act-2-00000002' }),
    act(9, { action: 'undo', targetActionId: 'act-4-00000004' }),
  ]
}

test('replay-check：replayIndependently 与 store.replay 逐字段一致（复杂动作集）', () => {
  const snap = snapshotOf(baselineComments())
  const actions = complexActions()
  const viaStore = replay(snap, actions)
  const viaIndep = replayIndependently(snap, actions)

  assert.equal(canonical(viaIndep), canonical(viaStore), '独立重放应与 store.replay 逐字段一致')
  assert.equal(sha256(canonical(viaIndep)!), sha256(canonical(viaStore)!))

  // 语义抽查（确认这套动作真的触发了边界）
  const byId = new Map(viaIndep.comments.map(c => [c.commentId, c]))
  assert.equal(byId.get(ID.kb3)!.confirmState, 'confirmed')
  assert.equal(byId.get(ID.kb3)!.severity, 'BLOCKER') // override 被 undo 撤销 → 回定级表值
  assert.equal(byId.get(ID.kb3)!.editorState, 'adopted')
  assert.equal(byId.get(ID.a)!.editorState, 'stale') // batch_adopt 整批被 undo → 回 open，再被 offsetsAfter=null 置 stale
  assert.equal(byId.get(ID.kb3)!.location.work!.blockId, 'ch03.b002') // 未被 null 命中 → 保持原 work
  assert.equal(byId.get(ID.mech)!.editorState, 'stale') // null 仅作用于未处理条目
  assert.equal(byId.get(ID.advice)!.editorState, 'edited')
  assert.equal(byId.get(ID.hint)!.triage, 'error')
  assert.equal(byId.get(ID.hint)!.confirmState, 'confirmed')
  assert.equal(byId.get(ID.hint)!.severity, 'MINOR')
  assert.equal(viaIndep.seen?.[ID.risk], true)
  assert.equal(viaIndep.appliedActions, 5) // 9 条 − 2 条 undo 本身 − 2 条被撤销的目标 = 5
  assert.equal(viaIndep.effectiveOf, sha256(canonical(snap)!))
  // 入参不被修改
  assert.equal(JSON.stringify(snap), JSON.stringify(snapshotOf(baselineComments())))
})

test('replay-check：磁盘产物（review.json + actions.jsonl + review.effective.json）→ checkOutDir ok:true 且 sha256 一致', () => {
  const dir = tmpDir('br-replay-')
  try {
    const snap = snapshotOf(baselineComments())
    const actions = complexActions()
    const eff = replay(snap, actions)
    writeOutDir(dir, snap, actions, eff)
    const r = checkOutDir(dir)
    assert.equal(r.ok, true, `应通过：${r.mismatches.join(' | ')}；${r.reason ?? ''}`)
    assert.equal(r.mode, 'full')
    assert.equal(r.sha256Match, true)
    assert.deepEqual(r.mismatches, [])
    assert.ok(r.comparedFields > 50, `comparedFields=${r.comparedFields}`)
    assert.equal(r.actions, actions.length)
    assert.equal(r.replayedSha256, r.effectiveSha256)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('replay-check：篡改磁盘 effective → mismatch 被检出（字段级 + sha256）', () => {
  const dir = tmpDir('br-replay-')
  try {
    const snap = snapshotOf(baselineComments())
    const actions = baselineActions()
    const eff = replay(snap, actions)

    // 1) 把一条已确认条目的 severity 改掉（独立重放不认这种「手改」）
    const tampered = structuredClone(eff)
    tampered.comments.find(c => c.commentId === ID.kb3)!.severity = 'MAJOR'
    writeOutDir(dir, snap, actions, tampered)
    const r1 = checkOutDir(dir)
    assert.equal(r1.ok, false)
    assert.equal(r1.sha256Match, false)
    assert.ok(r1.mismatches.length > 0)
    assert.ok(r1.mismatches.some(m => m.includes('comments[') && m.includes('severity')), r1.mismatches.join('\n'))

    // 2) effective 的 verdict 被手改
    const tampered2 = structuredClone(eff)
    tampered2.verdict = { level: '可进入编校', confidence: '低', basis: [] }
    writeOutDir(dir, snap, actions, tampered2)
    const r2 = checkOutDir(dir)
    assert.equal(r2.ok, false)
    assert.ok(r2.mismatches.some(m => m.startsWith('verdict')), r2.mismatches.join('\n'))

    // 3) 把 pending 条目在磁盘 effective 上伪造成 confirmed / error（独立重放按动作只给 suspected / MAJOR）
    const tampered3 = structuredClone(eff)
    const kb2 = tampered3.comments.find(c => c.commentId === ID.kb2)!
    kb2.confirmState = 'confirmed'
    kb2.triage = 'error'
    kb2.severity = 'BLOCKER'
    writeOutDir(dir, snap, actions, tampered3)
    const r3 = checkOutDir(dir)
    assert.equal(r3.ok, false)
    assert.ok(r3.mismatches.length >= 3)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('replay-check：effective 缺失 / review 缺失 / 目录不存在 → ok:false + reason', () => {
  const dir = tmpDir('br-replay-')
  try {
    const snap = snapshotOf(baselineComments())
    writeFileSync(join(dir, 'review.json'), JSON.stringify(snap), 'utf8')
    const r1 = checkOutDir(dir)
    assert.equal(r1.ok, false)
    assert.ok(r1.reason?.includes('review.effective.json'))

    writeFileSync(join(dir, 'review.effective.json'), JSON.stringify(replay(snap, [])), 'utf8')
    rmSync(join(dir, 'review.json'))
    const r2 = checkOutDir(dir)
    assert.equal(r2.ok, false)
    assert.ok(r2.reason?.includes('review.json'))

    const r3 = checkOutDir(join(dir, 'nope'))
    assert.equal(r3.ok, false)
    assert.ok(typeof r3.reason === 'string' && r3.reason.length > 0)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('replay-check：actions 为空（空文件 / 文件缺失）→ effective ≡ snapshot 弱比较', () => {
  const dir = tmpDir('br-replay-')
  try {
    const snap = snapshotOf(baselineComments())
    const eff = replay(snap, [])
    // 空 actions.jsonl
    writeOutDir(dir, snap, [], eff)
    const r1 = checkOutDir(dir)
    assert.equal(r1.mode, 'empty-actions')
    assert.equal(r1.ok, true, `应通过：${r1.mismatches.join(' | ')}；${r1.reason ?? ''}`)
    assert.equal(r1.actions, 0)
    assert.equal(r1.sha256Match, true)

    // actions.jsonl 缺失 → 同样按空处理
    rmSync(join(dir, 'actions.jsonl'))
    const r2 = checkOutDir(dir)
    assert.equal(r2.mode, 'empty-actions')
    assert.equal(r2.ok, true)

    // 弱比较：effective 缺 location.work → mismatch
    const bad = structuredClone(eff)
    for (const c of bad.comments) delete (c.location as { work?: unknown }).work
    writeFileSync(join(dir, 'review.effective.json'), JSON.stringify(bad), 'utf8')
    const r3 = checkOutDir(dir)
    assert.equal(r3.ok, false)
    assert.ok(r3.mismatches.some(m => m.includes('location.work')))

    // appliedActions 非 0 → mismatch
    const bad2 = structuredClone(eff)
    bad2.appliedActions = 3
    writeFileSync(join(dir, 'review.effective.json'), JSON.stringify(bad2), 'utf8')
    const r4 = checkOutDir(dir)
    assert.equal(r4.ok, false)
    assert.ok(r4.mismatches.some(m => m.includes('appliedActions')))
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('replay-check：actions.jsonl 末行截断 → 告警 + 按已合法行重放；未知动作行同样按损坏截断', () => {
  const dir = tmpDir('br-replay-')
  try {
    const snap = snapshotOf(baselineComments())
    const actions = baselineActions()
    const first3 = actions.slice(0, 3)
    const eff = replay(snap, first3)
    writeFileSync(join(dir, 'review.json'), JSON.stringify(snap), 'utf8')
    writeFileSync(join(dir, 'review.effective.json'), JSON.stringify(eff), 'utf8')
    // 前 3 行合法 + 第 4 行截断的 JSON 片段
    const text = first3.map(a => JSON.stringify(a)).join('\n') + '\n{"actionId":"act-4-00000004","seq":4,"action":"edit","comm'
    writeFileSync(join(dir, 'actions.jsonl'), text, 'utf8')
    const r = checkOutDir(dir)
    assert.equal(r.ok, true, `按前 3 条重放应一致：${r.mismatches.join(' | ')}；${r.reason ?? ''}`)
    assert.equal(r.actions, 3)
    assert.equal(r.droppedActionLines, 1)
    assert.ok(r.warnings.some(w => w.includes('截断') || w.includes('损坏')))
    assert.equal(r.mode, 'full')

    // 未知 action（合法 JSON 但不认识的 action kind）→ 同样按损坏截断
    const text2 = first3.map(a => JSON.stringify(a)).join('\n') + '\n' + JSON.stringify({ actionId: 'x', seq: 4, action: 'bogus' })
    writeFileSync(join(dir, 'actions.jsonl'), text2, 'utf8')
    const r2 = checkOutDir(dir)
    assert.equal(r2.actions, 3)
    assert.equal(r2.droppedActionLines, 1)
    assert.equal(r2.ok, true)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('replay-check：seq 缺号 / 重复 → 独立重放报错（checkOutDir ok:false + reason）', () => {
  const snap = snapshotOf(baselineComments())
  const actions = baselineActions()
  const gap = actions.map((a, i) => (i === 1 ? { ...a, seq: 5 } : a))
  assert.throws(() => replayIndependently(snap, gap), /SEQ_GAP/)
  const dup = actions.map((a, i) => (i === 1 ? { ...a, seq: 1 } : a))
  assert.throws(() => replayIndependently(snap, dup), /SEQ_DUP/)

  const dir = tmpDir('br-replay-')
  try {
    writeFileSync(join(dir, 'review.json'), JSON.stringify(snap), 'utf8')
    writeFileSync(join(dir, 'review.effective.json'), JSON.stringify(replay(snap, actions)), 'utf8')
    writeFileSync(join(dir, 'actions.jsonl'), gap.map(a => JSON.stringify(a)).join('\n') + '\n', 'utf8')
    const r = checkOutDir(dir)
    assert.equal(r.ok, false)
    assert.ok(r.reason?.includes('独立重放失败'))
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('replay-check CLI：node eval/replay-check.ts <outDir> → exit 0（一致）/ exit 1（不一致），stdout 为 JSON', () => {
  const script = fileURLToPath(new URL('../eval/replay-check.ts', import.meta.url))
  const dir = tmpDir('br-replay-')
  try {
    const snap = snapshotOf(baselineComments())
    const actions = baselineActions()
    const eff = replay(snap, actions)
    writeOutDir(dir, snap, actions, eff)

    const ok = spawnSync(process.execPath, [script, dir], { encoding: 'utf8' })
    assert.equal(ok.status, 0, `stderr=${ok.stderr}`)
    const report = JSON.parse(ok.stdout) as { ok: boolean; comparedFields: number; mismatches: string[]; sha256Match: boolean }
    assert.equal(report.ok, true)
    assert.equal(report.sha256Match, true)
    assert.ok(report.comparedFields > 0)
    assert.deepEqual(report.mismatches, [])

    // 篡改后 exit 1
    const tampered = structuredClone(eff)
    tampered.comments[0]!.editorState = 'dismissed'
    writeFileSync(join(dir, 'review.effective.json'), JSON.stringify(tampered), 'utf8')
    const bad = spawnSync(process.execPath, [script, dir], { encoding: 'utf8' })
    assert.equal(bad.status, 1, `stderr=${bad.stderr}`)
    const report2 = JSON.parse(bad.stdout) as { ok: boolean; mismatches: string[] }
    assert.equal(report2.ok, false)
    assert.ok(report2.mismatches.length > 0)

    // 无参数 → exit 1 + 用法
    const noArg = spawnSync(process.execPath, [script], { encoding: 'utf8' })
    assert.equal(noArg.status, 1)
    assert.ok(noArg.stdout.includes('用法'))
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('auditFix：human change 与 skipped 同 commentId 共存属设计行为，不触发 fidelity-excludes-skipped（rev-docedit #4）', () => {
  const { eff } = baseline()
  const inp = fixInput(eff)
  const humanChange = { changeId: 'chg-human-1', commentId: ID.kb2, channel: 'human', source: 'handEdited' }
  const r = auditFix({ ...inp, changes: [...inp.changes, humanChange] })
  assert.equal(r.checks.find(c => c.id === 'fidelity-excludes-skipped')?.ok, true,
    `human 通道应豁免：${r.checks.find(c => c.id === 'fidelity-excludes-skipped')?.detail ?? ''}`)
  assert.equal(r.ok, true, `应通过：${r.failures.join(' | ')}`)
  // 非 human 通道同 id 仍必须 FAIL
  const bad = auditFix({ ...inp, changes: [...inp.changes, { changeId: 'chg-confirm-x', commentId: ID.kb2, channel: 'confirm', source: 'rule' }] })
  assert.equal(bad.checks.find(c => c.id === 'fidelity-excludes-skipped')?.ok, false)
})


// ================================================================ D-116 P0-3：占位式假替换检查

test('auditReview：suggestedEdit.text 为占位式「调换位置」→ suggestedEdit-not-placeholder FAIL', () => {
  const { eff, md, ctx } = baseline()
  const e2 = structuredClone(eff)
  const c = e2.comments.find(x => x.suggestedEdit != null)!
  c.suggestedEdit = { kind: 'replace', text: '调换位置', note: c.suggestedEdit!.note ?? '' }
  const r = auditReview(reviewInput(e2, md, ctx))
  assertCheckFails(r, 'suggestedEdit-not-placeholder')
  assert.ok(checkOf(r, 'suggestedEdit-not-placeholder').detail?.includes(c.commentId))
})

test('auditReview：正常替换文本不受 suggestedEdit-not-placeholder 影响（baseline 通过）', () => {
  const { eff, md, ctx } = baseline()
  const r = auditReview(reviewInput(eff, md, ctx))
  assert.equal(checkOf(r, 'suggestedEdit-not-placeholder').ok, true)
})
