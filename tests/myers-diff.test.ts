/**
 * tests/myers-diff.test.ts —— Myers 字符级 Diff 验收（v2.0 §3.3）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { myersDiff, isNearMatch } from '../src/mechanical/myers-diff.ts'

test('Myers：完全相同 → 无差异、距离 0、相似度 1', () => {
  const r = myersDiff('中华人民共和国著作权法', '中华人民共和国著作权法')
  assert.equal(r.firstDifference, null)
  assert.equal(r.distance, 0)
  assert.equal(r.similarity, 1)
  assert.equal(r.nearMatch, false)
  assert.ok(r.ops.every((op) => op.kind === 'equal'))
})

test('Myers：1 字差异 → 返回正确位置与上下文（替换场景）', () => {
  const a = '坚持把立德树人作为根本任务'
  const b = '坚持把立德树人为根本任务'
  const r = myersDiff(a, b, { context: 3 })
  assert.equal(r.distance, 1)
  assert.equal(r.firstDifference?.charStart, 7)
  assert.equal(r.firstDifference?.charEnd, 8)
  assert.equal(r.firstDifference?.oldText, '作')
  assert.equal(r.firstDifference?.newText, '')
  assert.equal(r.firstDifference?.before, '德树人')
  assert.equal(r.firstDifference?.after, '为根本')
  assert.ok(r.nearMatch)
})

test('Myers：1 字替换 → delete + insert，位置精确', () => {
  const r = myersDiff('中华人民共和国著作权法', '中华人民共和国著作权典', { context: 1 })
  assert.equal(r.distance, 2)
  assert.equal(r.firstDifference?.charStart, 10)
  assert.equal(r.firstDifference?.charEnd, 10)
  assert.equal(r.firstDifference?.oldText, '')
  assert.equal(r.firstDifference?.newText, '典')
  assert.equal(r.firstDifference?.before, '权')
  assert.equal(r.firstDifference?.after, '法')
})

test('Myers：纯插入 → 位置在原串插入点，oldText 为空', () => {
  const r = myersDiff('甲乙', '甲X乙')
  assert.equal(r.distance, 1)
  assert.equal(r.firstDifference?.charStart, 1)
  assert.equal(r.firstDifference?.charEnd, 1)
  assert.equal(r.firstDifference?.oldText, '')
  assert.equal(r.firstDifference?.newText, 'X')
})

test('Myers：空串边界与确定性', () => {
  const empty = myersDiff('', '')
  assert.equal(empty.similarity, 1)
  assert.equal(empty.firstDifference, null)
  const ins = myersDiff('', '甲')
  assert.equal(ins.distance, 1)
  assert.equal(ins.firstDifference?.charStart, 0)
  assert.equal(ins.firstDifference?.charEnd, 0)
  assert.deepEqual(myersDiff('甲乙丙丁戊', '甲乙丙戊'), myersDiff('甲乙丙丁戊', '甲乙丙戊'))
})

test('Myers：相似度阈值 0.78 闸门（v2.0 §3.3）', () => {
  assert.equal(isNearMatch('甲乙丙丁戊', '甲乙丙戊'), true)
  assert.equal(isNearMatch('甲乙', '丙丁'), false)
  assert.equal(isNearMatch('甲乙', '甲乙'), false)
  assert.equal(isNearMatch('甲乙丙丁戊', '甲乙丙戊', 0.9), false)
})
