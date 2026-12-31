/**
 * tests/exhaustive-probe.test.ts —— EX-03 未知探针（编辑视角：「还欠什么」）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { countExhaustiveUnknowns, deriveExhaustiveUnknowns } from '../src/agents/exhaustive-probe.ts'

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
