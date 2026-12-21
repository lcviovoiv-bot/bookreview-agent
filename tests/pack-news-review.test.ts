/**
 * tests/pack-news-review.test.ts —— M-3 录入/复核双人治理反向测试。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { validateNews, newsToOrigins } from '../tools/build-news-pack.ts'
import type { NewsItem } from '../tools/build-news-pack.ts'

function item(overrides: Partial<NewsItem> = {}): NewsItem {
  return {
    eventId: 'ev-1',
    date: '2026-01-15',
    category: '人事',
    entityRefs: ['某大学'],
    exactText: '某大学召开会议。',
    effectiveFrom: '2026-01-15',
    sourceUrl: 'https://example.invalid/news/1',
    appointments: [{ person: '王明', org: '某大学', title: '校长', validFrom: '2026-01-15', predecessor: null }],
    enteredBy: '录入员A',
    reviewedBy: '复核员B',
    reviewedAt: '2026-01-16',
    ...overrides,
  }
}

test('M-3：合法双人复核通过，origins 写全四字段', () => {
  const r = validateNews([item()])
  assert.equal(r.ok, true, JSON.stringify(r.errors))
  const o = newsToOrigins(r.items)[0]!
  assert.equal(o.enteredBy, '录入员A')
  assert.equal(o.reviewedBy, '复核员B')
  assert.equal(o.reviewedAt, '2026-01-16')
  assert.equal(o.sourceUrl, 'https://example.invalid/news/1')
})

test('M-3：缺 enteredBy / reviewedBy / reviewedAt → error（拒打包）', () => {
  for (const patch of [{ enteredBy: '' }, { reviewedBy: '' }, { reviewedAt: '' }]) {
    const r = validateNews([item(patch)])
    assert.equal(r.ok, false, JSON.stringify(patch))
    assert.ok(r.errors.some((e) => /enteredBy|reviewedBy|reviewedAt/.test(e)), JSON.stringify(r.errors))
  }
})

test('M-3：录入人 == 复核人 → error', () => {
  const r = validateNews([item({ enteredBy: '同一人', reviewedBy: '同一人' })])
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('enteredBy == reviewedBy')), JSON.stringify(r.errors))
})

test('M-3：复核早于录入日期 → error', () => {
  const r = validateNews([item({ reviewedAt: '2026-01-14' })])
  assert.equal(r.ok, false)
  assert.ok(r.errors.some((e) => e.includes('reviewedAt') && e.includes('< date')), JSON.stringify(r.errors))
})
