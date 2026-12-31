/**
 * tests/exhaustive-audit.test.ts —— v2.2 穷尽审计 7 条新检查 + 旧 21 条保留（v2.2 §6.2 / §8.1 / §8.3）。
 *
 * 覆盖：
 *  - auditReview 在 exhaustive 输入下时追加 7 条 exhaustive-* 检查，旧 21 条仍保留（不替换、不放宽）；
 *  - 旧模式（未传 exhaustive）行为完全不变（无 exhaustive-* 检查）；
 *  - 逐条破坏 → 对应 check.ok=false（no-hitcap / coverage / windows / channels / candidates /
 *    unknowns / truncated）；
 *  - 缺输入（exhaustive=null、缺 CLI 审计文件）由 CLI 测试覆盖（见 tests/exhaustive-cli.test.ts）：
 *     exit 7；审计失败 → review exit 3。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import type { ReviewDocument } from '../src/contracts.ts'
import { auditReview } from '../src/report/audit.ts'
import type { AuditResult, ExhaustiveAuditInput } from '../src/report/audit.ts'
import { computeStats } from '../src/store/effective.ts'
import { computeVerdict } from '../src/report/verdict.ts'

// ---------------------------------------------------------------- 夹具

function baseDoc(): ReviewDocument {
  const d = {
    schemaVersion: 'bookreview/1.7',
    bookId: 'exhaustive-audit-test',
    asOf: '2026-12-18',
    comments: [],
  } as unknown as ReviewDocument
  d.stats = computeStats(d.comments)
  d.verdict = computeVerdict(d)
  return d
}

function round(r: number): ExhaustiveAuditInput['coverage'][number] {
  return {
    round: r,
    blocks: 12,
    blocksWithCoverage: 12,
    blocksWithPass4: 12,
    windows: 12,
    windowsFinished: 12,
    channelsFinished: 9,
    unfinishedChannels: [],
    unfinishedWindows: [],
  }
}

/** 合法的 exhaustive 审计输入（7 条全过）。 */
function validEx(): ExhaustiveAuditInput {
  return {
    mode: 'exhaustive',
    rounds: 2,
    roundsDone: [1, 2],
    calls: { hardCap: null, hitCap: false, used: 137 },
    coverage: [round(1), round(2)],
    context: { contextWindow: 32000, anyOverflow: false, chunks: 1 },
    candidates: { raw: 100, kept: 100, rejected: 0, merged: 0, unanchored: 0, unknown: 0 },
    dispositionsTotal: 100,
    unknowns: [{ disclosed: 0 }],
    truncations: [],
    files: { exhaustive: true },
  }
}

const EX_IDS = [
  'exhaustive-no-hitcap',
  'exhaustive-coverage',
  'exhaustive-all-channels-finished',
  'exhaustive-all-windows-finished',
  'exhaustive-candidates-retained',
  'exhaustive-unknowns-disclosed',
  'exhaustive-no-silent-truncation',
] as const

function checks(ex: unknown): AuditResult {
  return auditReview({ doc: baseDoc(), reportMd: 'x', exhaustive: ex as ExhaustiveAuditInput })
}

function idOf(r: AuditResult, id: string): { ok: boolean; detail?: string } {
  const c = r.checks.find((x) => x.id === id)
  assert.ok(c, `审计结果缺 check ${id}（实际：${r.checks.map((x) => x.id).join(', ')}）`)
  return c
}

/** 只改 7 条 exhaustive 检查中的哪几条失败。 */
function exFailures(r: AuditResult): string[] {
  return r.checks.filter((c) => c.id.startsWith('exhaustive-') && !c.ok).map((c) => c.id)
}

// ---------------------------------------------------------------- 1) 7 条齐全且全过

test('exhaustive 审计：7 条新检查齐全、合法输入全过；旧 21 条全部保留 + D-116 新 1 条（共 29 条）', () => {
  const withEx = checks(validEx())
  const withoutEx = auditReview({ doc: baseDoc(), reportMd: 'x' })
  assert.equal(withoutEx.checks.length, 22, '旧模式 reportMd 输入下为 22 条（旧 21 + D-116 的 suggestedEdit-not-placeholder）')
  assert.equal(withoutEx.checks.some((c) => c.id.startsWith('exhaustive-')), false, '旧模式不得出现 exhaustive-* 检查')
  assert.equal(withEx.checks.length, 29, '旧 21 + D-116 1 + exhaustive 7 = 29')
  const ids = withEx.checks.map((c) => c.id)
  assert.deepEqual(ids.filter((id) => id.startsWith('exhaustive-')), [...EX_IDS], 'exhaustive-* 7 条 id 固定')
  for (const old of withoutEx.checks.map((c) => c.id)) {
    assert.ok(ids.includes(old), `旧检查 ${old} 必须保留`)
  }
  // 合法数据下 7 条全过（整体 ok 不受旧 21 中测试用的占位 report 影响）
  assert.deepEqual(exFailures(withEx), [], `合法 exhaustive 输入不应有 7 条失败：${withEx.failures.join(' | ')}`)
  for (const id of EX_IDS) assert.equal(idOf(withEx, id).ok, true, id)
})

// ---------------------------------------------------------------- 2) no-hitcap

test('exhaustive-no-hitcap：hardCap 非 null 或 hitCap=true 都 FAIL', () => {
  const hitCap = { ...validEx(), calls: { ...validEx().calls, hitCap: true } }
  assert.equal(idOf(checks(hitCap), 'exhaustive-no-hitcap').ok, false)
  assert.deepEqual(exFailures(checks(hitCap)), ['exhaustive-no-hitcap'])

  const capped = { ...validEx(), calls: { ...validEx().calls, hardCap: 492 } }
  assert.equal(idOf(checks(capped), 'exhaustive-no-hitcap').ok, false)
  assert.deepEqual(exFailures(checks(capped)), ['exhaustive-no-hitcap'])

  // 只有 cap 0 也不接受（null 是唯一合法值）
  const zero = { ...validEx(), calls: { ...validEx().calls, hardCap: 0 } }
  assert.equal(idOf(checks(zero), 'exhaustive-no-hitcap').ok, false)
})

// ---------------------------------------------------------------- 3) coverage

test('exhaustive-coverage：rounds≠2 / 缺第 2 轮 / 某轮缺块通过 / 缺 pass4 全 FAIL', () => {
  // rounds 不得为 1
  const one = { ...validEx(), rounds: 1 }
  assert.equal(idOf(checks(one), 'exhaustive-coverage').ok, false)

  // roundsDone 缺第 2 轮
  const done1 = { ...validEx(), roundsDone: [1] }
  assert.equal(idOf(checks(done1), 'exhaustive-coverage').ok, false)

  // 缺一轮 coverage
  const one2 = { ...validEx(), coverage: [round(1)] }
  assert.equal(idOf(checks(one2), 'exhaustive-coverage').ok, false)

  // 第 2 轮某块无窗口覆盖（blocksWithCoverage < blocks）
  const covBad = { ...validEx(), coverage: [round(1), { ...round(2), blocksWithCoverage: 11 }] }
  assert.equal(idOf(checks(covBad), 'exhaustive-coverage').ok, false)
  assert.deepEqual(exFailures(checks(covBad)), ['exhaustive-coverage'])

  // 第 2 轮某块无 4 路（blocksWithPass4 < blocks）
  const passBad = { ...validEx(), coverage: [round(1), { ...round(2), blocksWithPass4: 11 }] }
  assert.equal(idOf(checks(passBad), 'exhaustive-coverage').ok, false)
  assert.deepEqual(exFailures(checks(passBad)), ['exhaustive-coverage'])

  // 不引用 coveredBy>=2 的旧口径：合法 round 1 只 1 窗、blocksWithPass4=blocks 也必须通过
  // （由 blocksWithCoverage/blocksWithPass4 口径判定，而非 windows>=2）
  const oneWindowEach = {
    ...validEx(),
    coverage: [
      { ...round(1), windows: 12, windowsFinished: 12 },
      { ...round(2), windows: 12, windowsFinished: 12 },
    ],
  }
  assert.equal(idOf(checks(oneWindowEach), 'exhaustive-coverage').ok, true)
})

// ---------------------------------------------------------------- 4) windows / channels

test('exhaustive-all-windows-finished：任一轮 windowsFinished≠windows → FAIL', () => {
  const r = checks({ ...validEx(), coverage: [round(1), { ...round(2), windowsFinished: 11 }] })
  assert.equal(idOf(r, 'exhaustive-all-windows-finished').ok, false)
  assert.deepEqual(exFailures(r), ['exhaustive-all-windows-finished'])
})

test('exhaustive-all-channels-finished：每轮 channelsFinished=9 且 unfinishedChannels=[]；否则 FAIL', () => {
  const short = checks({ ...validEx(), coverage: [round(1), { ...round(2), channelsFinished: 8 }] })
  assert.equal(idOf(short, 'exhaustive-all-channels-finished').ok, false)
  assert.deepEqual(exFailures(short), ['exhaustive-all-channels-finished'])

  const unfinished = checks({ ...validEx(), coverage: [round(1), { ...round(2), unfinishedChannels: ['C7'] }] })
  assert.equal(idOf(unfinished, 'exhaustive-all-channels-finished').ok, false, '有未完成通道则不算全部完成')

  const extra = checks({ ...validEx(), coverage: [round(1), { ...round(2), channelsFinished: 10 }] })
  assert.equal(idOf(extra, 'exhaustive-all-channels-finished').ok, false, 'channelsFinished 必须恰为 9')
})

// ---------------------------------------------------------------- 5) candidates-retained

test('exhaustive-candidates-retained：raw=dispositions 且 raw=kept+rejected+merged+unanchored+unknown', () => {
  // 对平的反例：mixed 各科目相加 = raw=100
  const mixed = {
    ...validEx(),
    candidates: { raw: 100, kept: 60, rejected: 20, merged: 5, unanchored: 10, unknown: 5 },
    dispositionsTotal: 100,
    unknowns: [{ disclosed: 5, scope: 'ch01-w01', round: 1 }],
  }
  assert.equal(idOf(checks(mixed), 'exhaustive-candidates-retained').ok, true, '对账应通过')

  // 和不平
  const sumBad = { ...validEx(), candidates: { raw: 100, kept: 101, rejected: 0, merged: 0, unanchored: 0, unknown: 0 } }
  assert.equal(idOf(checks(sumBad), 'exhaustive-candidates-retained').ok, false)

  // dispositionsTotal ≠ raw
  const dispBad = { ...validEx(), dispositionsTotal: 99 }
  assert.equal(idOf(checks(dispBad), 'exhaustive-candidates-retained').ok, false)

  // raw 少一条
  const rawBad = { ...validEx(), candidates: { raw: 99, kept: 99, rejected: 0, merged: 0, unanchored: 0, unknown: 0 } }
  assert.equal(idOf(checks(rawBad), 'exhaustive-candidates-retained').ok, false)

  // 每轮保留：rounds 细分存在时 raw 必须≥ 各轮之和？（结构约束：若提供了不完整 rounds 则剖分对不上）
  const r2Bad = { ...validEx(), rounds: 2, candidates: { ...validEx().candidates, rounds: [{ round: 1, raw: 50 }, { round: 2, raw: 49 }] } }
  assert.equal(idOf(checks(r2Bad), 'exhaustive-candidates-retained').ok, false, '逐轮 raw 合计 99 ≠ 100')
})

// ---------------------------------------------------------------- 6) unknowns

test('exhaustive-unknowns-disclosed：unknown=0 也须显式记录；unknown>0 每条须 scope+round', () => {
  // unknown=0 但 unknowns 显式 → 通过
  assert.equal(idOf(checks(validEx()), 'exhaustive-unknowns-disclosed').ok, true)

  // unknown>0 且每条 scope/round 齐全 → 通过
  const withUnknowns = {
    ...validEx(),
    candidates: { raw: 100, kept: 95, rejected: 0, merged: 0, unanchored: 0, unknown: 5 },
    unknowns: [{ disclosed: 5, scope: 'ch01-w01', round: 1 }, { disclosed: 3, scope: 'ch02-w01', round: 2 }],
  }
  assert.equal(idOf(checks(withUnknowns), 'exhaustive-unknowns-disclosed').ok, true)

  // unknown>0 但缺 scope/round → FAIL
  const missingSpan = {
    ...validEx(),
    candidates: { raw: 100, kept: 95, rejected: 0, merged: 0, unanchored: 0, unknown: 5 },
    unknowns: [{ disclosed: 5 }],
  }
  assert.equal(idOf(checks(missingSpan), 'exhaustive-unknowns-disclosed').ok, false)

  // unknown>0 但 unknowns 为空 → FAIL
  const noList = {
    ...validEx(),
    candidates: { raw: 100, kept: 95, rejected: 0, merged: 0, unanchored: 0, unknown: 5 },
    unknowns: [],
  }
  assert.equal(idOf(checks(noList), 'exhaustive-unknowns-disclosed').ok, false)

  // unknown=0 但 unknowns 为空（缺明确记录）→ FAIL
  const emptyList = { ...validEx(), unknowns: [] }
  assert.equal(idOf(checks(emptyList), 'exhaustive-unknowns-disclosed').ok, false)
})

// ---------------------------------------------------------------- 7) no-silent-truncation

test('exhaustive-no-silent-truncation：anyOverflow=true FAIL；截断记录须有全量文件', () => {
  const overflow = { ...validEx(), context: { contextWindow: 16, chunks: 100, anyOverflow: true } }
  assert.equal(idOf(checks(overflow), 'exhaustive-no-silent-truncation').ok, false)
  assert.deepEqual(exFailures(checks(overflow)), ['exhaustive-no-silent-truncation'])

  // 展示截断但缺全量文件 → FAIL
  const withTrunc = {
    ...validEx(),
    truncations: [{ where: 'report', fullFile: 'exhaustive/full.txt', fullFileExists: false }],
  }
  assert.equal(idOf(checks(withTrunc), 'exhaustive-no-silent-truncation').ok, false)

  // 展示截断且全量文件存在 → OK
  const withTruncOk = {
    ...validEx(),
    truncations: [{ where: 'report', fullFile: 'exhaustive/full.txt', fullFileExists: true }],
  }
  assert.equal(idOf(checks(withTruncOk), 'exhaustive-no-silent-truncation').ok, true)
})

// ---------------------------------------------------------------- 8) 缺输入

test('exhaustive 审计：exhaustive=null 视为旧模式，不追加 7 条；不抛错', () => {
  const r = auditReview({ doc: baseDoc(), reportMd: 'x', exhaustive: null })
  assert.equal(r.checks.length, 22)
  assert.equal(r.checks.some((c) => c.id.startsWith('exhaustive-')), false)
})

test('exhaustive 审计：7 条失败互不破坏原 21 条（同时破坏多项 → 7 项分别报出）', () => {
  const bad: ExhaustiveAuditInput = {
    mode: 'exhaustive',
    rounds: 2,
    roundsDone: [1],
    calls: { hardCap: 492, hitCap: true, used: 10 },
    coverage: [round(1), { ...round(2), blocksWithCoverage: 11, blocksWithPass4: 11, windowsFinished: 11, channelsFinished: 8 }],
    context: { contextWindow: 10000, anyOverflow: true, chunks: 5 },
    candidates: { raw: 100, kept: 10, rejected: 0, merged: 0, unanchored: 0, unknown: 0 },
    dispositionsTotal: 99,
    unknowns: [],
    truncations: [{ where: 'report', fullFile: 'x', fullFileExists: false }],
    files: { exhaustive: true },
  }
  const r = checks(bad)
  assert.deepEqual(exFailures(r), [...EX_IDS])
  assert.equal(r.checks.length, 29)
  assert.equal(r.ok, false)
})
