import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  REVIEW_WINDOW_MS,
  attachSignoff,
  diffEntries,
  extractCandidates,
  importNewsEntries,
  sealEntries,
  signoffEntries,
} from '../tools/news-studio.ts'
import type { StudioEntry } from '../tools/news-studio.ts'
import { validateNews } from '../tools/build-news-pack.ts'

const now = '2026-12-21T08:00:00Z'

function entry(overrides: Partial<StudioEntry> = {}): StudioEntry {
  return {
    eventId: 'ev-1',
    date: '2026-12-21',
    category: '会议',
    exactText: '国务院常务会议研究部署相关工作。',
    effectiveFrom: '2026-12-21',
    sourceUrl: 'fixtures/news-sample.html',
    appointments: [{ person: '张三', org: '某部', title: '部长', validFrom: '2026-12-21', predecessor: null }],
    provenance: { source: 'fixtures/news-sample.html', kind: 'file' },
    ...overrides,
  } as StudioEntry
}

test('news-studio：导入合法条目 → 待核队列，双签字段可空', () => {
  const r = importNewsEntries([entry()], { source: 'fixtures/news-sample.html', kind: 'file', now })
  assert.equal(r.rejected.length, 0, JSON.stringify(r.rejected))
  assert.equal(r.queue.total, 1)
  assert.equal(r.queue.accepted, 1)
  assert.equal(r.queue.entries[0]!.eventId, 'ev-1')
  assert.equal(r.queue.entries[0]!.triage, 'risk')
  assert.equal(r.queue.entries[0]!.source, 'fixtures/news-sample.html')
  assert.equal(r.envelope.kind, 'news-studio/1')
})

test('news-studio：无 provenance 的条目拒绝入包（opts.source 不能顶替条目自身来源）', () => {
  const { provenance: _omit, sourceUrl: _url, ...noProv } = entry()
  const r = importNewsEntries([noProv], { source: 'clipboard://note', kind: 'clipboard', now })
  assert.equal(r.queue.accepted, 0)
  assert.equal(r.queue.rejected, 1)
  assert.equal(r.rejected[0]!.index, 0)
  assert.ok(r.rejected[0]!.reasons.some((x) => x.includes('provenance missing')))
  assert.equal(r.envelope.entries.length, 0)
})

test('news-studio：provenance 为非对象 / 空 source 也拒绝', () => {
  const bad1 = importNewsEntries({ ...entry(), provenance: 'oops' }, { source: 'x', now })
  assert.equal(bad1.queue.accepted, 0)
  assert.ok(bad1.rejected[0]!.reasons.some((x) => x.includes('provenance missing')))
  const bad2 = importNewsEntries({ ...entry(), provenance: { source: '   ', kind: 'file' } }, { source: 'x', now })
  assert.equal(bad2.queue.accepted, 0)
})

test('news-studio：换行文本导入生成多条待核，坏条目独立拒绝', () => {
  const good = JSON.stringify(entry())
  const bad = JSON.stringify({ ...entry({ eventId: 'ev-bad' }), provenance: undefined, sourceUrl: '' })
  const r = importNewsEntries(`${good}\n${bad}`, { source: 'clipboard://note', kind: 'clipboard', now })
  assert.equal(r.queue.total, 2)
  assert.equal(r.queue.accepted, 1)
  assert.equal(r.queue.rejected, 1)
  assert.equal(r.rejected[0]!.index, 1)
})

test('news-studio：Diff 正确给出 added / deleted / modified 与 Myers 逐字差异', () => {
  const oldItems = [entry({ eventId: 'ev-1', exactText: '国务院常务会议召开。' }), entry({ eventId: 'ev-old', exactText: '将被删除的旧条目。' })]
  const newItems = [entry({ eventId: 'ev-1', exactText: '国务院常务会议昨天召开。' }), entry({ eventId: 'ev-new', exactText: '新增的条目。' })]
  const report = diffEntries(oldItems, newItems, { generatedAt: now })
  assert.deepEqual(report.changes.map((c) => [c.eventId, c.change]), [['ev-1', 'modified'], ['ev-new', 'added'], ['ev-old', 'deleted']])
  const modified = report.changes.find((c) => c.eventId === 'ev-1')!
  assert.equal(modified.similarity < 1, true)
  assert.ok(modified.distance > 0)
  assert.ok(modified.ops.some((op) => op.kind === 'insert' || op.kind === 'delete'))
  assert.deepEqual(modified.firstDifference?.oldText, '')
  assert.deepEqual(modified.firstDifference?.newText, '昨天')
})

test('news-studio：Diff 相同条目不产出变更；阈值与 myersDiff 同口径', () => {
  const same = diffEntries([entry()], [entry()], { generatedAt: now })
  assert.deepEqual(same.changes, [])
  const near = diffEntries([entry({ exactText: '国务院常务会议召开。' })], [entry({ exactText: '国务院常务会议昨天召开。' })], { generatedAt: now, threshold: 0.95 })
  assert.equal(near.changes[0]!.firstDifference !== null, true)
  assert.equal(near.changes[0]!.similarity >= 0.78, true)
})

test('news-studio：沙箱抽取纯本地正则命中涉政 / 法规 / 讲话，候选全部 triage=risk', () => {
  const html = '<html><body><p>国务院常务会议研究了相关工作。</p><p>《中华人民共和国数据安全法》规定：第七条 任何组织不得非法收集。</p><script>alert(1)</script></body></html>'
  const r = extractCandidates(html, { source: 'fixtures/news-sample.html', kind: 'file', effectiveFrom: '2026-12-21' })
  assert.ok(r.candidates.length >= 2, JSON.stringify(r.candidates))
  assert.ok(r.candidates.some((c) => c.type === 'politics'))
  assert.ok(r.candidates.some((c) => c.type === 'regulation'))
  for (const c of r.candidates) {
    assert.equal(c.triage, 'risk')
    assert.ok(html.includes(c.text), `candidate text must be exact original substring: ${c.text}`)
    assert.equal(c.effectiveFrom, '2026-12-21')
    assert.equal(c.sourceOffset >= 0, true)
  }
  assert.equal(r.candidates.some((c) => c.text.includes('alert')), false)
})

test('news-studio：沙箱抽取连续两次同输入同输出（确定性）', () => {
  const text = '全国人民代表大会通过了新的法律。'
  const a = extractCandidates(text, { source: 'clipboard', kind: 'clipboard' })
  const b = extractCandidates(text, { source: 'clipboard', kind: 'clipboard' })
  assert.deepEqual(a, b)
  assert.ok(a.candidates.length >= 1)
})

test('news-studio：60 秒双签通过并产出可审计记录', () => {
  const r = signoffEntries([{ eventId: 'ev-1', enteredBy: '录入员A', reviewedBy: '复核员B', enteredAt: '2026-12-21T08:00:00Z', reviewedAt: '2026-12-21T08:00:42Z' }], { now })
  assert.equal(r.records.length, 1)
  assert.equal(r.records[0]!.accepted, true, JSON.stringify(r.records[0]!.reasons))
  assert.equal(r.records[0]!.durationMs, 42000)
  assert.equal(r.records[0]!.withinWindow, true)
  assert.equal(r.rejected.length, 0)
  const seald = sealEntries([entry()], r)
  assert.equal(seald.ok, true, JSON.stringify(seald.errors))
  assert.equal(seald.entries[0]!.enteredBy, '录入员A')
  assert.equal(seald.entries[0]!.reviewedBy, '复核员B')
  assert.equal(seald.entries[0]!.reviewedAt, '2026-12-21T08:00:42Z')
  assert.equal(validateNews(seald.entries).ok, true)
  assert.equal(seald.signoff?.signedOffBy, '录入员A')
  assert.equal(seald.signoff?.countersignedBy, '复核员B')
})

test('news-studio：同人双签被拒，且不能 seal 入包', () => {
  const r = signoffEntries([{ eventId: 'ev-1', enteredBy: '同一人', reviewedBy: '同一人', enteredAt: '2026-12-21T08:00:00Z', reviewedAt: '2026-12-21T08:00:20Z' }], { now })
  assert.equal(r.records[0]!.accepted, false)
  assert.ok(r.records[0]!.reasons.some((x) => x.includes('同人')))
  assert.equal(r.rejected.length, 1)
  const seald = sealEntries([entry()], r)
  assert.equal(seald.ok, false)
  assert.equal(seald.entries.length, 0)
  assert.equal(attachSignoff([entry()], r)[0]!.signed, undefined)
})

test('news-studio：超过 60 秒窗口被拒，恰好 60 秒通过；早于录入被拒', () => {
  const over = signoffEntries([{ eventId: 'ev-1', enteredBy: 'A', reviewedBy: 'B', enteredAt: '2026-12-21T08:00:00Z', reviewedAt: '2026-12-21T08:01:01Z' }], { now })
  assert.equal(over.records[0]!.accepted, false)
  assert.ok(over.records[0]!.reasons.some((x) => x.includes('window')))
  const exact = signoffEntries([{ eventId: 'ev-1', enteredBy: 'A', reviewedBy: 'B', enteredAt: '2026-12-21T08:00:00Z', reviewedAt: '2026-12-21T08:01:00Z' }], { now })
  assert.equal(exact.records[0]!.accepted, true)
  assert.equal(exact.records[0]!.durationMs, REVIEW_WINDOW_MS)
  const back = signoffEntries([{ eventId: 'ev-1', enteredBy: 'A', reviewedBy: 'B', enteredAt: '2026-12-21T08:00:10Z', reviewedAt: '2026-12-21T08:00:00Z' }], { now })
  assert.equal(back.records[0]!.accepted, false)
})

test('news-studio：CLI 导入→双签→seal 端到端可跑并产出 JSON', () => {
  const dir = mkdtempSync(join(tmpdir(), 'news-studio-cli-'))
  try {
    const input = join(dir, 'input.json')
    const news = join(dir, 'news.json')
    const out = join(dir, 'out')
    writeFileSync(input, JSON.stringify([entry()]))
    const importOut = execFileSync('node', ['tools/news-studio.ts', 'import', '--from', input, '--source', 'fixtures/news-sample.html', '--out', news, '--now', now], { encoding: 'utf8' })
    const imported = JSON.parse(importOut)
    assert.equal(imported.queue.accepted, 1)
    const sealed = join(dir, 'sealed.json')
    const signOut = execFileSync('node', ['tools/news-studio.ts', 'sign', '--from', news, '--entered-by', '录入员A', '--reviewed-by', '复核员B', '--entered-at', '2026-12-21T08:00:00Z', '--reviewed-at', '2026-12-21T08:00:42Z', '--now', now, '--sealed-out', sealed], { encoding: 'utf8' })
    const signed = JSON.parse(signOut)
    assert.equal(signed.seal.ok, true, JSON.stringify(signed))
    const payload = JSON.parse(readFileSync(sealed, 'utf8'))
    assert.equal(Array.isArray(payload), true)
    assert.equal(validateNews(payload).ok, true)
    assert.equal(payload[0].enteredBy, '录入员A')
    void out
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('news-studio：CLI 对同人双签/无 provenance 返回非零退出码', () => {
  const dir = mkdtempSync(join(tmpdir(), 'news-studio-cli-bad-'))
  try {
    const noProvInput = join(dir, 'no-prov.json')
    writeFileSync(noProvInput, JSON.stringify([{ ...entry(), provenance: undefined, sourceUrl: '' }]))
    let importCode = 0
    try { execFileSync('node', ['tools/news-studio.ts', 'import', '--from', noProvInput, '--source', 'x', '--now', now], { encoding: 'utf8' }) } catch (e) { importCode = (e as { status?: number }).status ?? 1 }
    assert.equal(importCode, 1)
    const okInput = join(dir, 'ok.json')
    const news = join(dir, 'news.json')
    writeFileSync(okInput, JSON.stringify([entry()]))
    execFileSync('node', ['tools/news-studio.ts', 'import', '--from', okInput, '--source', 'fixtures/news-sample.html', '--out', news, '--now', now], { encoding: 'utf8' })
    let signCode = 0
    try {
      execFileSync('node', ['tools/news-studio.ts', 'sign', '--from', news, '--entered-by', '同一人', '--reviewed-by', '同一人', '--entered-at', '2026-12-21T08:00:00Z', '--reviewed-at', '2026-12-21T08:00:20Z', '--now', now], { encoding: 'utf8' })
    } catch (e) { signCode = (e as { status?: number }).status ?? 1 }
    assert.equal(signCode, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})
