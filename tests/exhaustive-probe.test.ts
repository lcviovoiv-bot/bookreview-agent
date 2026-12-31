/**
 * tests/exhaustive-probe.test.ts —— EX-03 未知探针（编辑视角：「还欠什么」）+ EX-06 语义反问。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  countExhaustiveUnknowns,
  deriveExhaustiveUnknowns,
  normalizeSemanticProbe,
  PROBE_QUESTIONS,
} from '../src/agents/exhaustive-probe.ts'
import { renderPromptSegments } from '../src/agents/prompts.ts'

test('无未完成/未覆盖 → 一条 disclosed:0 的显式记录（合格 unknown=0）', () => {
  const recs = deriveExhaustiveUnknowns({ unfinishedWindows: [], unfinishedChannels: [] })
  assert.equal(recs.length, 1)
  assert.equal(recs[0].disclosed, 0)
  assert.equal(recs[0].scope, 'full')
  assert.equal(countExhaustiveUnknowns(recs), 0)
})

test('未完成窗口/通道 → 逐条 unknown，scope/round 正确', () => {
  const recs = deriveExhaustiveUnknowns({
    unfinishedWindows: ['ch01-w01:r1', 'ch02-w03:r2'],
    unfinishedChannels: ['C5:r1'],
  })
  assert.equal(countExhaustiveUnknowns(recs), 3)
  assert.ok(recs.some((r) => r.kind === 'unfinished_window' && r.scope === 'ch01-w01' && r.round === 1))
  assert.ok(recs.some((r) => r.kind === 'unfinished_channel' && r.scope === 'C5' && r.round === 1))
  assert.ok(recs.every((r) => r.disclosed === 1 && r.detail.includes('未覆盖不等于无问题')))
})

test('覆盖不足块 → 每块一条 unknown；超过 blockLimit 时聚合剩余 + 计数正确', () => {
  const coverage = { insufficient: ['ch01.b001', 'ch01.b002', 'ch02.b001'] } as never
  const recs = deriveExhaustiveUnknowns({ unfinishedWindows: [], unfinishedChannels: [], coverage, blockLimit: 2 })
  assert.equal(countExhaustiveUnknowns(recs), 3)
  assert.equal(recs.filter((r) => r.kind === 'block_coverage').length, 2 + 1) // 2 条逐块 + 1 条聚合
  const agg = recs.find((r) => r.scope === 'blocks:overflow')
  assert.ok(agg && agg.disclosed === 1)
})

test('probe prompt：TASK: PROBE、6 条反问（D-114 增 q6 篇法）与 confirmed_no_issue/unknowns 输出契约齐全', () => {
  assert.equal(PROBE_QUESTIONS.length, 6)
  const seg = renderPromptSegments('probe', { context: '本窗正文：', scope: 'ch01-w01', round: 1 })
  assert.ok(seg.full.startsWith('TASK: PROBE'))
  for (const q of PROBE_QUESTIONS) assert.ok(seg.full.includes(q), `probe prompt 缺少反问：${q}`)
  assert.ok(seg.full.includes('confirmed_no_issue'))
  assert.ok(seg.full.includes('unknowns'))
  assert.ok(seg.full.includes('reason'))
  assert.ok(seg.full.includes('已核实'))
  assert.ok(seg.full.includes('```json'))
})

test('normalizeSemanticProbe：confirmed_no_issue 必须带 reason；unknown 非空时强制 false', () => {
  // 合格 confirmed：0 条 unknown
  const good = normalizeSemanticProbe(
    { questions: PROBE_QUESTIONS.map((_, i) => ({ id: `q${i + 1}`, answer: '确认' })), confirmed_no_issue: true, reason: '已逐句复核', unknowns: [] },
    'ch01-w01', 1,
  )
  assert.equal(good.ok, true)
  assert.equal(good.confirmed_no_issue, true)
  assert.equal(good.unknowns.length, 0)
  assert.equal(countExhaustiveUnknowns(good.unknowns), 0)

  // confirmed=true 但无 reason → 不能当无问题
  const noReason = normalizeSemanticProbe({ confirmed_no_issue: true, reason: '', unknowns: [] }, 'ch01-w01', 2)
  assert.equal(noReason.confirmed_no_issue, false)
  assert.equal(countExhaustiveUnknowns(noReason.unknowns), 1)
  assert.ok(noReason.unknowns[0]!.detail.includes('reason'))

  // confirmed=false 但 unknowns 为空 → 至少一条 unknown
  const missing = normalizeSemanticProbe({ confirmed_no_issue: false, reason: '有疑问', unknowns: [] }, 'ch01-w01', 1)
  assert.equal(missing.confirmed_no_issue, false)
  assert.equal(countExhaustiveUnknowns(missing.unknowns), 1)
  assert.ok(missing.unknowns[0]!.detail.includes('有疑问'))

  // unknowns 非空：逐条补 scope/round/question，且 confirmed 强制 false
  const many = normalizeSemanticProbe(
    {
      confirmed_no_issue: true,
      reason: 'ok',
      unknowns: [{ question: 'q2', reason: '隐性遗漏证据不足' }, { scope: 'ch02-w01', round: 2, question: 'q5', detail: '不确定' }],
    },
    'ch01-w01', 1,
  )
  assert.equal(many.confirmed_no_issue, false)
  assert.equal(many.unknowns.length, 2)
  assert.equal(many.unknowns[0]!.scope, 'ch01-w01')
  assert.equal(many.unknowns[0]!.round, 1)
  assert.equal(many.unknowns[0]!.question, 'q2')
  assert.equal(many.unknowns[1]!.scope, 'ch02-w01')
  assert.equal(many.unknowns[1]!.round, 2)
  assert.equal(many.unknowns[1]!.question, 'q5')
  assert.ok(many.unknowns.every((u) => u.kind === 'semantic_probe' && u.disclosed === 1))
})

test('normalizeSemanticProbe：非对象 / 非数组 unknowns 都显式降级，不把异常当无问题', () => {
  const bad = normalizeSemanticProbe('not-an-object', 'ch01-w01', 1)
  assert.equal(bad.ok, false)
  assert.equal(bad.confirmed_no_issue, false)
  assert.equal(countExhaustiveUnknowns(bad.unknowns), 1)

  const malformed = normalizeSemanticProbe({ confirmed_no_issue: true, reason: 'ok', unknowns: 'oops' }, 'ch01-w01', 1)
  assert.equal(malformed.confirmed_no_issue, false)
  assert.equal(countExhaustiveUnknowns(malformed.unknowns), 1)
})
