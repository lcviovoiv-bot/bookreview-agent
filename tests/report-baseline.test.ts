/**
 * tests/report-baseline.test.ts —— M-2 替代版降级披露 + m-4 数据新鲜度口径。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectBaselineDisclosure, baselineDisclosureRows } from '../src/report/baseline-disclosure.ts'
import { renderReport } from '../src/report/render-md.ts'
import { checkDataFreshness } from '../src/mechanical/kb/index.ts'
import type { ReviewDocument } from '../src/contracts.ts'

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value), 'utf8')
}

function emptyDoc(): ReviewDocument {
  return {
    schemaVersion: 'bookreview/review/1',
    bookId: 'b1',
    bookTitle: '测试',
    asOf: '2026-01-20',
    dataAsOf: null,
    staleAtReview: false,
    asOfStale: false,
    verdict: { level: '可进入编校', confidence: '低', basis: [] },
    comments: [],
    stats: { total: 0, byTriage: { error: 0, suspected: 0, hint: 0, risk: 0 }, bySeverity: { BLOCKER: 0, CRITICAL: 0, MAJOR: 0, MINOR: 0, SUGGESTION: 0 }, byPolicy: { auto: 0, confirm: 0, advice: 0, risk: 0 } },
  }
}

test('M-2：从 out / packs 产物读取披露字段；缺字段输出「未提供（非 mock 包）」', () => {
  const root = mkdtempSync(join(tmpdir(), 'br-baseline-'))
  const out = join(root, 'out'); const packs = join(root, 'packs')
  mkdirSync(out, { recursive: true })
  mkdirSync(join(packs, 'installed'), { recursive: true })
  writeJson(join(out, 'audit.json'), { asOf: '2026-01-20', calls: { retryCalls: 3, rerunCalls: 1 } })
  writeJson(join(out, 'runtime.json'), { contextBudget: { totalChars: 19600, cuts: [{ chars: 120 }] } })
  writeJson(join(out, 'kb-findings.json'), {
    dataAsOf: '2026-01-01',
    stats: { asOf: '2026-01-20', effectiveNow: '2026-02-01', dataAsOf: '2026-01-01', entriesAfterAsOf: 7, packs: [{ packId: 'M-K1', version: '1.0.0', builtAt: '2026-01-01T00:00:00.000Z', entries: 5 }] },
  })
  writeJson(join(packs, 'installed', 'index.json'), { installed: { 'M-K1': { packId: 'M-K1', version: '1.0.0', builtAt: '2026-01-01T00:00:00.000Z', signedOff: true, sha256: 'abc', file: 'M-K1-1.0.0.bpkg', installedAt: '2026-01-01T00:00:00.000Z' } } })
  const d = collectBaselineDisclosure(out, packs)
  assert.equal(d.asOf, '2026-01-20')
  assert.equal(d.dataAsOf, '2026-01-01')
  assert.equal(d.dataAsOfAgeDays, 31)
  assert.equal(d.dataAsOfWarn, true)
  assert.equal(d.dataAsOfStale, true)
  assert.equal(d.retryCalls, 3)
  assert.equal(d.rerunCalls, 1)
  assert.equal(d.contextCuts, 1)
  assert.equal(d.contextCutChars, 120)
  assert.equal(d.entriesAfterAsOf, 7)
  assert.equal(d.k2PendingText, '未提供（非 mock 包）')
  const rows = Object.fromEntries(baselineDisclosureRows(d))
  assert.equal(rows['上下文裁剪'], '预算 19600 字符；裁剪 1 次 / 120 字符')

  const md = renderReport(emptyDoc(), { baselineDisclosure: d })
  assert.ok(md.includes('### 1.2 替代版知识基线披露'))
  assert.ok(md.includes('### 12.7 替代版基线覆盖缺口与采购建议'))
  assert.ok(md.includes('>14 天'))
  assert.ok(md.includes('未提供（非 mock 包）'))
  assert.ok(!md.includes('知识包：未提供'))

  const empty = collectBaselineDisclosure(join(root, 'missing'), join(root, 'missing-packs'))
  assert.equal(empty.k2PendingText, '未提供（非 mock 包）')
  assert.equal(empty.available, false)
})

test('m-4：checkDataFreshness 用 effectiveNow 判断；>7 告警、>14 stale、asOf>90 复核提示', () => {
  const ok = checkDataFreshness('2026-01-15', '2026-01-20', '2026-01-20')
  assert.equal(ok.warn, false)
  assert.equal(ok.stale, false)
  assert.equal(ok.daysSinceDataAsOf, 5)
  const warn = checkDataFreshness('2026-01-01', '2026-01-20', '2026-01-10')
  assert.equal(warn.warn, true)
  assert.equal(warn.stale, false)
  const stale = checkDataFreshness('2025-12-01', '2026-01-20', '2026-01-20')
  assert.equal(stale.stale, true)
  assert.equal(stale.warn, true)
  assert.equal(stale.daysSinceAsOf, 0)
  assert.throws(() => checkDataFreshness('2026-01-15', '2026-01-20', ''), /effectiveNow must be a valid YYYY-MM-DD/)
})
