/**
 * tests/spec-contracts.test.ts —— v2.0 §3.5 Spec-as-Code 契约自测（Phase 0）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { emptyDisclosures, isRequiredDisclosures, NOT_PROVIDED } from '../src/spec/disclosures.spec.ts'
import { ARTIFACT_CONTRACTS, contractedKeys } from '../src/spec/out-layout.spec.ts'
import { OutLayout } from '../src/store/run-dir.ts'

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
