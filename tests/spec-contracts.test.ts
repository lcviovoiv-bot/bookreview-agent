/**
 * tests/spec-contracts.test.ts —— v2.0 §3.5 / §3.6 Spec-as-Code 契约自测。
 *
 * 覆盖：
 *  - Phase 0：RequiredDisclosures 强必填 + 产物契约（out-layout）；
 *  - Phase 2（task-64）：五注册表（call-budget / decision-matrix / etype-registry / pack-baselines /
 *    workflow-fsm）与现有实现的交叉校验、13 项 etype 必中样本、waivers 账本到期判定。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { emptyDisclosures, isRequiredDisclosures, NOT_PROVIDED } from '../src/spec/disclosures.spec.ts'
import { ARTIFACT_CONTRACTS, contractedKeys } from '../src/spec/out-layout.spec.ts'
import { OutLayout } from '../src/store/run-dir.ts'
import {
  BASE_CALLS, RETRY_CAP, HARD_CAP, WINDOW_BUDGET_TOTAL, UNCOUNTED_LEDGERS, CALL_BUDGET_ROWS,
  baseCallsFor, checkCallBudgetConsistency,
} from '../src/spec/call-budget.spec.ts'
import { CALL_BUDGET, FORMAT } from '../src/config/constants.ts'
import {
  DECISION_MATRIX, DECISION_MATRIX_ROWS, lookupMatrix, matrixRowById, diffAgainstImplementation,
} from '../src/spec/decision-matrix.spec.ts'
import type { ImplMatrixRow } from '../src/spec/decision-matrix.spec.ts'
import { MATRIX } from '../src/fuse/matrix.ts'
import {
  ETYPE_REGISTRY, ETYPE_TOTAL, ETYPE_EXPECTED_GAPS, runEtypeSamples, checkEtypeRegistry,
  checkCoverageParity, registryCoverage,
} from '../src/spec/etype-registry.spec.ts'
import { ETYPE_MAP, coverage } from '../src/mechanical/etype-map.ts'
import {
  PACK_BASELINES, PACK_BASELINE_TOTALS, PACK_PROFILES, checkPackBaselines, assertPackBaselines,
  assertProdProfile, packProfileWarning, checkPackBaselinesSpec, profileOf,
} from '../src/spec/pack-baselines.spec.ts'
import type { PackEntry, PackManifest } from '../src/pack/types.ts'
import {
  WORKFLOW_STAGES, STAGE_TRANSITIONS, canEnterStage, initialState, validateRecheckRequest,
  checkWorkflowSpec, FORMAT_DEFAULT_ENABLED,
} from '../src/spec/workflow-fsm.spec.ts'
import {
  loadWaiverLedger, checkWaivers, isExpired, WAIVERS_FILE, WAIVER_SCHEMA,
} from '../src/spec/waivers.spec.ts'

/** 取拒绝原因码（拒绝判定必须先 ok=false，再读 code；通过则返回 null）。 */
function rejectCode(r: { ok: true } | { ok: false; code: string }): string | null {
  return r.ok ? null : r.code
}

test('RequiredDisclosures：空披露对象满足强必填守卫且所有缺失字段为显式哨兵', () => {
  const d = emptyDisclosures()
  assert.equal(isRequiredDisclosures(d), true)
  assert.equal(d.degraded, true)
  assert.equal(d.baseline.available, false)
  assert.equal(d.baseline.dataAsOf, NOT_PROVIDED)
  assert.equal(d.baseline.contextBudgetText, NOT_PROVIDED)
  assert.equal(d.asOf, NOT_PROVIDED)
  assert.ok(!JSON.stringify(d).includes('已核实') && !JSON.stringify(d).includes('伪造') && !JSON.stringify(d).includes('不存在'))
})

test('isRequiredDisclosures：拒绝残缺对象', () => {
  assert.equal(isRequiredDisclosures({}), false)
  assert.equal(isRequiredDisclosures({ baseline: {} }), false)
  assert.equal(isRequiredDisclosures(null), false)
})

test('ARTIFACT_CONTRACTS：登记的键都存在于 OutLayout 且无重复', () => {
  const keys = contractedKeys()
  assert.ok(keys.length > 0)
  assert.equal(new Set(keys).size, keys.length, '无重复键')
  for (const k of keys) assert.ok(k in OutLayout, `${k} 必须在 OutLayout 中`)
})

test('ARTIFACT_CONTRACTS：每个契约都有 producer/consumer', () => {
  for (const c of ARTIFACT_CONTRACTS) {
    assert.ok(c.producer.length > 0, `${c.key} 缺 producer`)
    assert.ok(c.consumer.length > 0, `${c.key} 缺 consumer`)
    assert.ok(c.meaning.length > 0, `${c.key} 缺 meaning`)
  }
})

// ================================================================ call-budget 注册表

test('call-budget：基准复算 328 / 重试 164 / 硬上限 492，与 constants.ts 一致', () => {
  assert.equal(BASE_CALLS, 328)
  assert.equal(RETRY_CAP, 164)
  assert.equal(HARD_CAP, 492)
  assert.equal(BASE_CALLS, CALL_BUDGET.base)
  assert.equal(RETRY_CAP, CALL_BUDGET.retryCap)
  assert.equal(HARD_CAP, CALL_BUDGET.hardCap)
  // 12 章 / 40 窗 → 328；样本书（12 章 / 12 窗）→ 132
  assert.equal(baseCallsFor(12, 40), 328)
  assert.equal(baseCallsFor(12, 12), 132)
  assert.equal(HARD_CAP, BASE_CALLS + RETRY_CAP)
})

test('call-budget：parseRefCalls / formatCalls 另计，不计入 328/492', () => {
  const ids = UNCOUNTED_LEDGERS.map((l) => l.id)
  assert.deepEqual(ids, ['parseRefCalls', 'formatCalls'])
  assert.equal(UNCOUNTED_LEDGERS.find((l) => l.id === 'formatCalls')!.limit, FORMAT.formatCallLimit)
  assert.equal(FORMAT.formatCallLimit, 10)
  assert.equal(CALL_BUDGET_ROWS.find((r) => r.id === 's3_parse_ref')!.counted, false)
  // 计入行的和 = 基准
  assert.equal(CALL_BUDGET_ROWS.filter((r) => r.counted).reduce((s, r) => s + r.count(12, 40), 0), 328)
})

test('call-budget：单窗预算合计 19,600，裁剪顺序 时政→他章→窗口', () => {
  assert.equal(WINDOW_BUDGET_TOTAL, 19600)
  const r = checkCallBudgetConsistency()
  assert.equal(r.ok, true, r.reasons.join('；'))
})

// ================================================================ decision-matrix 注册表

test('decision-matrix：21 行、id 唯一、与 fuse/matrix.ts 逐字段一致', () => {
  assert.equal(DECISION_MATRIX.length, DECISION_MATRIX_ROWS)
  assert.equal(DECISION_MATRIX.length, 21)
  assert.equal(new Set(DECISION_MATRIX.map((r) => r.id)).size, 21)
  const d = diffAgainstImplementation()
  assert.equal(d.ok, true, d.diffs.join('；'))
  // 实现侧 13 行全部被注册表承载（无孤儿行）
  assert.equal(Object.keys(MATRIX).length, 13)
})

test('decision-matrix：硬口径不变量（confirm→pending / rule_k ≤MAJOR / risk 不进结论）', () => {
  for (const r of DECISION_MATRIX) {
    if (r.actionPolicy === 'confirm') assert.equal(r.confirmState, 'pending', `${r.id} confirm 行必须 pending`)
    if (r.origin === 'rule_k') assert.ok(['MAJOR', 'MINOR', 'SUGGESTION'].includes(r.maxSeverity), `${r.id} rule_k 上限 ≤MAJOR`)
    if (r.triage === 'risk') assert.equal(r.maxSeverity, 'SUGGESTION', `${r.id} risk 行不得进结论`)
    if (r.confirmAfter) assert.ok(['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'SUGGESTION'].includes(r.confirmAfter))
  }
  // 长尾候选确认后一律不得 BLOCKER / CRITICAL
  for (const id of ['longtail_model', 'longtail_wordlist']) {
    assert.ok(['MINOR', 'MAJOR'].includes(matrixRowById(id)!.confirmAfter!))
  }
})

test('decision-matrix：lookupMatrix(origin, triage) 命中唯一行；hint 行精确命中', () => {
  assert.equal(lookupMatrix('rule', 'error')!.id, 'rule_auto')
  assert.equal(lookupMatrix('mechanical', 'suspected')!.id, 'llm_ref')
  assert.equal(lookupMatrix('model', 'risk')!.id, 'cite_suspect_no_k')
  assert.equal(lookupMatrix('rule_k', 'hint', true)!.id, 'hint_legit_quote')
  assert.equal(lookupMatrix('mechanical', 'hint'), undefined)
  assert.equal(matrixRowById('no-such-row'), undefined)
})

test('decision-matrix：注册表 / 实现被削（rule_k 上限改 BLOCKER、缺行、多孤儿行）→ 比对报差异', () => {
  const impl = MATRIX as unknown as Record<string, ImplMatrixRow>

  // 1) 实现被削：rule_k 上限改 BLOCKER
  const tamperedImpl = { ...impl, rule_k: { ...impl.rule_k!, maxSeverity: 'BLOCKER' as const } }
  const d1 = diffAgainstImplementation(DECISION_MATRIX, tamperedImpl)
  assert.equal(d1.ok, false)
  assert.ok(d1.diffs.some((x) => x.includes('rule_k')), d1.diffs.join('；'))

  // 2) 实现漏行
  const { rule_auto, ...missingImpl } = impl
  void rule_auto
  const d2 = diffAgainstImplementation(DECISION_MATRIX, missingImpl)
  assert.equal(d2.ok, false)
  assert.ok(d2.diffs.some((x) => x.includes('实现缺矩阵行 rule_auto')), d2.diffs.join('；'))

  // 3) 实现多出注册表未承载的孤儿行
  const orphanImpl = { ...impl, shadow_row: { ...impl.rule_auto!, id: 'shadow_row' } }
  const d3 = diffAgainstImplementation(DECISION_MATRIX, orphanImpl)
  assert.equal(d3.ok, false)
  assert.ok(d3.diffs.some((x) => x.includes('孤儿行')), d3.diffs.join('；'))

  // 4) 注册表被削：rule_k 行上限改 BLOCKER（不变量 + 与实现比对双双报错）
  const tamperedReg = DECISION_MATRIX.map((r) => (r.id === 'cite_suspect_k_hit' ? { ...r, maxSeverity: 'BLOCKER' as const } : r))
  const d4 = diffAgainstImplementation(tamperedReg, impl)
  assert.equal(d4.ok, false)
  assert.ok(d4.diffs.some((x) => x.includes('pending 上限不得高于 MAJOR')), d4.diffs.join('；'))

  // 5) 注册表行数被削
  const d5 = diffAgainstImplementation(DECISION_MATRIX.slice(0, 20), impl)
  assert.equal(d5.ok, false)
  assert.ok(d5.diffs.some((x) => x.includes('应为 21 行')), d5.diffs.join('；'))

  // 真实注册表 + 真实实现仍一致
  assert.equal(diffAgainstImplementation().ok, true)
})

// ================================================================ etype-registry 注册表

test('etype-registry：13 项注册表与 etype-map.ts 逐项一致，覆盖 11/13', () => {
  assert.equal(ETYPE_REGISTRY.length, ETYPE_TOTAL)
  assert.deepEqual(ETYPE_REGISTRY.map((e) => e.no), Array.from({ length: 13 }, (_, i) => i + 1))
  for (const reg of ETYPE_REGISTRY) {
    const impl = ETYPE_MAP.find((e) => e.no === reg.no)!
    assert.equal(reg.name, impl.name)
    assert.equal(reg.covered, impl.covered)
    assert.equal(reg.implementation, impl.implementation)
    assert.equal(reg.location, impl.location)
  }
  const c = registryCoverage()
  assert.equal(c.covered, 11)
  assert.equal(c.total, 13)
  assert.deepEqual(c.gaps, [...ETYPE_EXPECTED_GAPS])
  assert.deepEqual(c, coverage())
  const p = checkCoverageParity()
  assert.equal(p.ok, true, p.reasons.join('；'))
})

test('etype-registry：13 项必中样本真实执行全中（罗马数字项在内）', () => {
  const results = runEtypeSamples()
  const failed = results.filter((r) => !r.ok)
  assert.deepEqual(failed, [], failed.map((f) => `第${f.no}项/${f.sampleId}: ${f.detail}`).join('；'))
  // 每个 covered 项至少 1 条命中样本
  for (const e of ETYPE_REGISTRY) {
    if (!e.covered) continue
    assert.ok(e.samples.some((s) => s.kind !== 'rule-clean' && s.kind !== 'no-deterministic-hit'), `第 ${e.no} 项缺命中样本`)
  }
  // 罗马数字项（第 3 项）绑定的样本确实在跑
  assert.ok(results.some((r) => r.no === 3 && r.sampleId === 'roman-hit' && r.ok))
  const chk = checkEtypeRegistry()
  assert.equal(chk.ok, true, chk.reasons.join('；'))
})

// ================================================================ pack-baselines 注册表

function mkEntries(kind: string, n: number, meta: Record<string, unknown> = {}): PackEntry[] {
  return Array.from({ length: n }, (_, i) => ({
    entryId: `${kind}:${i}`, packId: 'M-K3', kind, meta,
  })) as PackEntry[]
}

test('pack-baselines：D-054 底线数字自洽（M-K1 60,019 / M-K2 3,150 / M-K3 28,387）', () => {
  const r = checkPackBaselinesSpec()
  assert.equal(r.ok, true, r.reasons.join('；'))
  assert.equal(PACK_BASELINE_TOTALS['M-K1'], 60_019)
  assert.equal(PACK_BASELINE_TOTALS['M-K2'], 3_150)
  assert.equal(PACK_BASELINE_TOTALS['M-K3'], 28_387)
  assert.deepEqual([...PACK_PROFILES], ['dev-mock', 'prod-baseline'])
})

test('pack-baselines：prod-baseline 不达底线 → 拒打包；dev-mock 放行但留警示', () => {
  const bad = checkPackBaselines('M-K1', [], 'prod-baseline')
  assert.equal(bad.ok, false)
  assert.ok(bad.gaps.some((g) => g.includes('M-K1/place')))

  const mock = checkPackBaselines('M-K1', [], 'dev-mock')
  assert.equal(mock.ok, true)
  assert.ok(mock.gaps.length > 0)

  const manifest = { packId: 'M-K1', profile: 'dev-mock' } as unknown as PackManifest
  const a = assertPackBaselines(manifest, [])
  assert.equal(a.ok, true)
  assert.equal(a.profile, 'dev-mock')
  assert.ok(a.warnings.some((w) => w.includes('dev-mock')))

  const prodManifest = { packId: 'M-K1', profile: 'prod-baseline' } as unknown as PackManifest
  const b = assertPackBaselines(prodManifest, [])
  assert.equal(b.ok, false)

  const illegal = assertPackBaselines({ packId: 'M-K1', profile: 'prod' } as unknown as PackManifest, [])
  assert.equal(illegal.ok, false)
  assert.ok(illegal.gaps[0]!.includes('profile 非法'))
})

test('pack-baselines：M-K3 现行有效口径（status=现行有效 才计数）', () => {
  const valid = mkEntries('law', 28_387, { status: '现行有效' })
  assert.equal(checkPackBaselines('M-K3', valid, 'prod-baseline').ok, true)
  const repealed = valid.map((e) => ({ ...e, meta: { status: '已废止' } })) as PackEntry[]
  assert.equal(checkPackBaselines('M-K3', repealed, 'prod-baseline').ok, false)
})

test('pack-baselines：运行期检出 dev-mock → 红框警示；--prod 硬阻断', () => {
  const mock = { packId: 'M-K2', profile: 'dev-mock' } as unknown as PackManifest
  const prod = { packId: 'M-K3', profile: 'prod-baseline' } as unknown as PackManifest
  const warn = packProfileWarning([mock, prod])
  assert.ok(warn && warn.includes('dev-mock') && warn.includes('M-K2'))
  assert.equal(packProfileWarning([prod]), null)

  assert.equal(assertProdProfile([mock]).ok, false)
  assert.equal(assertProdProfile([prod]).ok, true)

  // 缺省 profile = dev-mock（安全默认）
  assert.equal(profileOf({} as PackManifest), 'dev-mock')
  assert.equal(profileOf(null), 'dev-mock')
})

// ================================================================ workflow-fsm 注册表

test('workflow-fsm：6 阶段直线流程 + format 必须在 fix 之后（硬门）', () => {
  assert.deepEqual([...WORKFLOW_STAGES], ['upload', 'review', 'fix', 'format', 'export', 'recheck'])
  assert.equal(STAGE_TRANSITIONS.length, 6)
  assert.equal(FORMAT_DEFAULT_ENABLED, false)
  const r = checkWorkflowSpec()
  assert.equal(r.ok, true, r.reasons.join('；'))
})

test('workflow-fsm：format 硬门（fixDone=false → FORMAT_BEFORE_FIX；未开启 → 默认关闭）', () => {
  const s0 = initialState('book', '2026-01-01T00:00:00.000Z')
  const early = canEnterStage(s0, 'format', { formatEnabled: true })
  assert.equal(early.ok, false)
  assert.equal(rejectCode(early), 'FORMAT_BEFORE_FIX')

  const sFix = { ...s0, currentStage: 'fix' as const, completed: ['upload', 'review', 'fix'] as never, fixDone: true }
  const disabled = canEnterStage(sFix, 'format')
  assert.equal(disabled.ok, false)
  assert.equal(rejectCode(disabled), 'WORKFLOW_FORMAT_DISABLED')
  assert.equal(canEnterStage(sFix, 'format', { formatEnabled: true }).ok, true)

  assert.equal(rejectCode(canEnterStage(s0, 'nope' as never)), 'WORKFLOW_STAGE_UNKNOWN')
})

test('workflow-fsm：recheck 必须在 export 之后且可重复；增量复核须填理由', () => {
  const s0 = initialState('book', '2026-01-01T00:00:00.000Z')
  const sFix = { ...s0, currentStage: 'fix' as const, completed: ['upload', 'review', 'fix'] as never, fixDone: true }
  assert.equal(canEnterStage(sFix, 'recheck').ok, false)

  const sExport = { ...sFix, currentStage: 'export' as const, completed: ['upload', 'review', 'fix', 'export'] as never }
  assert.equal(canEnterStage(sExport, 'recheck').ok, true)
  assert.equal(STAGE_TRANSITIONS.find((t) => t.to === 'recheck')!.repeatable, true)

  assert.equal(rejectCode(validateRecheckRequest({ scope: 'all', mode: 'incremental' })), 'RECHECK_REASON_REQUIRED')
  assert.equal(validateRecheckRequest({ scope: 'all', mode: 'incremental', reason: '作者仅改第二章' }).ok, true)
  assert.equal(rejectCode(validateRecheckRequest({ scope: 'chapters', mode: 'full' })), 'RECHECK_SCOPE_INVALID')
})

// ================================================================ waivers 账本

test('waivers：账本结构合法且无到期豁免', () => {
  const ledger = loadWaiverLedger()
  assert.equal(ledger.schema, WAIVER_SCHEMA)
  assert.ok(WAIVERS_FILE.replace(/\\/g, '/').endsWith('spec/waivers.json'))
  assert.ok(ledger.waivers.length > 0)
  for (const w of ledger.waivers) {
    assert.match(w.decision, /^D-\d{3}$/)
    assert.ok(w.reason.length > 0 && w.expiresAt.length > 0 && w.blocksWhenExpired.length > 0)
  }
  const r = checkWaivers(ledger)
  assert.equal(r.ok, true, r.reasons.join('；'))
  assert.deepEqual(r.expired, [])
})

test('waivers：里程碑推进后到期豁免自动失效并阻断门禁', () => {
  const ledger = loadWaiverLedger()
  const w = ledger.waivers[0]!
  // 把当前里程碑推到该豁免的失效里程碑之后 → 判已到期
  const advanced = { ...ledger, currentMilestone: 'v2.1-STEM' }
  assert.equal(isExpired(advanced, w), true)
  const r = checkWaivers(advanced)
  assert.equal(r.ok, false)
  assert.ok(r.expired.includes(w.id))
  assert.ok(r.reasons.some((x) => x.includes('到期')))

  // 未登记的里程碑按已到期处理（保守：宁可阻断）
  const unknown = { ...ledger, milestones: ledger.milestones.filter((m) => m.id !== w.expiresAt) }
  assert.equal(isExpired(unknown, w), true)
  assert.equal(checkWaivers(unknown).ok, false)
})
