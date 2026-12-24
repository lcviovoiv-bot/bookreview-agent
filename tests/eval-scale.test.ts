/**
 * tests/eval-scale.test.ts —— 30 万字规模实测（eval/scale.ts）的自测（task-75）。
 *
 * 覆盖：
 *   · 生成器确定性：两次生成逐字节相同（无随机 / 无时间）
 *   · 规模口径：字数 ≥ 300000；章数 = 12（方案 §3 基准的章数）；切片窗口数 W > 0 且为 40
 *   · 调用账公式：3N + 7W + 12 在 30 万字上 == 328（与方案 §3 基准一致）
 *   · 解析式 rounds 模型：并发度 6 的批次数上界，> 0 且 < calls
 *   · 重复 Prefill 可复用字节（reusablePrefixUnits）的最小样例
 *   · 统计包装：wrapCountingLlm 不改变调用语义，calls/rounds 正确计数
 *   · runScale：analytic（不跑 LLM）与 run（mock 端点 arm B，约 2s，非真 LLM）都能跑完并出数字
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  ASSUMED_CONCURRENCY,
  CALL_FORMULA_CONST,
  SCALE_CHAPTERS,
  SCALE_MIN_CHARS,
  callsFormula,
  generateScaleBook,
  reusablePrefixUnits,
  roundsModel,
  runScale,
  wrapCountingLlm,
} from '../eval/scale.ts'
import { parseDocument } from '../src/doc/index.ts'
import { buildBookmap } from '../src/structure/bookmap.ts'
import { sliceWindows } from '../src/agents/windows.ts'
import { runMechanical } from '../src/mechanical/index.ts'

function tempDir(tag: string): string {
  return mkdtempSync(join(tmpdir(), `br-scale-${tag}-`))
}

test('scale：生成器确定性（两次生成逐字节相同，sha256 相同）', () => {
  const a = generateScaleBook()
  const b = generateScaleBook()
  assert.equal(a.text, b.text)
  assert.equal(a.sha256, b.sha256)
  assert.equal(a.chars, b.chars)
  assert.equal(a.chapters, b.chapters)
  assert.equal(a.sha256.length, 64)
})

test('scale：字数 ≥ 300000、章数 = 12', () => {
  const g = generateScaleBook()
  assert.ok(g.chars >= SCALE_MIN_CHARS, `字数 ${g.chars} < ${SCALE_MIN_CHARS}`)
  assert.equal(g.chapters, SCALE_CHAPTERS)
  assert.equal(SCALE_CHAPTERS, 12)
  // 一级标题（# 第X章）恰好 12 个
  const h1 = g.text.split('\n').filter((l) => l.startsWith('# ')).length
  assert.equal(h1, 12)
})

test('scale：生成的书稿解析后 W > 0、章数一致、块级字数 ≥ 300000', async () => {
  const dir = tempDir('parse')
  try {
    const g = generateScaleBook()
    const docPath = join(dir, 'book.md')
    writeFileSync(docPath, g.text, 'utf8')
    const doc = await parseDocument(docPath)
    const bm = buildBookmap(doc, { bookId: 'test' })
    const wins = sliceWindows(bm)
    assert.equal(bm.chapters.length, 12)
    assert.ok(wins.length > 0, '切片窗口数应 > 0')
    assert.equal(wins.length, 40, '30 万字 / 12 章 应切出 40 窗（方案 §3 基准）')
    const chars = bm.blocks.reduce((n, b) => n + b.text.length, 0)
    assert.ok(chars >= SCALE_MIN_CHARS, `块级字数 ${chars} < ${SCALE_MIN_CHARS}`)
    // 每窗 charCount 与 text 长度自洽
    for (const w of wins) assert.equal(w.charCount, w.text.length)
    // 切片确定性：同 bm 两次结果一致
    assert.deepEqual(sliceWindows(bm), wins)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('scale：调用账公式 3N + 7W + 12 在 30 万字上 == 328（方案 §3 基准）', () => {
  assert.equal(CALL_FORMULA_CONST, 12)
  assert.equal(callsFormula(12, 40), 328)
  assert.equal(callsFormula(1, 3), 3 + 21 + 12)
  // 与样书同口径复算
  assert.equal(callsFormula(SCALE_CHAPTERS, 40), 328)
})

test('scale：解析式 rounds 模型（并发度 6 的批次数上界）自洽', () => {
  const N = 12
  const W = 40
  const r = roundsModel(N, W)
  // 3·ceil(12/6) + ceil(40/6) + 2 = 6 + 7 + 2 = 15
  assert.equal(r, 3 * 2 + 7 + 2)
  assert.equal(r, 15)
  assert.ok(r > 0 && r < callsFormula(N, W))
  assert.equal(ASSUMED_CONCURRENCY, 6)
  // 并发度越小 → 轮次不降；并发度 ≥ 项数 → 每阶段 1 轮
  assert.ok(roundsModel(N, W, 1) >= roundsModel(N, W, 6))
  assert.equal(roundsModel(N, W, 1000), 3 * 1 + 1 + 2)
})

test('scale：样书带真实探针 → 机械层有命中（不是空跑）', async () => {
  const dir = tempDir('probes')
  try {
    const g = generateScaleBook()
    const docPath = join(dir, 'book.md')
    writeFileSync(docPath, g.text, 'utf8')
    const doc = await parseDocument(docPath)
    const bm = buildBookmap(doc, { bookId: 'test' })
    const mech = runMechanical(bm)
    const ids = new Set(mech.findings.map((f) => f.ruleId))
    assert.ok(mech.findings.length > 0, '应命中探针')
    for (const want of ['R-TYPO-PAIR', 'R-SPACE-REDUNDANT', 'R-SPACE-CJK-LATIN', 'R-NUM-THOUSAND']) {
      assert.ok(ids.has(want), `缺探针命中：${want}`)
    }
    assert.ok(mech.findings.length <= 40, `探针命中不应爆炸：${mech.findings.length}`)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('scale：reusablePrefixUnits 最小样例（公共前缀）', () => {
  assert.equal(reusablePrefixUnits(['abc', 'abd']), 2)
  assert.equal(reusablePrefixUnits(['abc']), 0)
  assert.equal(reusablePrefixUnits([]), 0)
  assert.equal(reusablePrefixUnits(['abc', 'abc']), 3)
  // 与顺序有关的前缀复用：第三个 prompt 复用最长的是第二个
  assert.equal(reusablePrefixUnits(['x', 'aaab', 'aaac']), 0 + 0 + 3)
})

test('scale：wrapCountingLlm 统计 calls / rounds / maxInflight（inflight===0 → rounds+1）', async () => {
  // 一个极简 inner：只给 wrap 需要的三个方法（统计包装不看其它成员）
  const inner = {
    stats: { calls: 0, retries: 0, reruns: 0, failed: 0 },
    chatJson: async () => ({ value: {}, result: { content: '{}', calls: 1 } }),
    chat: async () => ({ value: {}, result: { content: '', calls: 1 } }),
    chatJsonForRole: async () => ({ value: {}, result: { content: '{}', calls: 1 } }),
  } as unknown as Parameters<typeof wrapCountingLlm>[0]
  const { llm, state } = wrapCountingLlm(inner)
  const m = [{ role: 'user' as const, content: 'hi' }]
  await llm.chatJson(m)
  assert.equal(state.calls, 1)
  assert.equal(state.rounds, 1)
  assert.equal(state.maxInflight, 1)
  // 并发 3 个 → 共用一轮（inflight 不为 0）
  await Promise.all([llm.chatJson(m), llm.chat(m), llm.chatJsonForRole(m)])
  assert.equal(state.calls, 4)
  assert.equal(state.rounds, 2)
  assert.equal(state.maxInflight, 3)
  assert.equal(state.prompts.length, 4)
  assert.equal(state.inflight, 0)
  // 透传 stats 字段
  assert.equal(llm.stats.calls, 0)
})

test('scale：runScale(analytic, 不抽样) 不跑 LLM，出 328 / 12 章 / 40 窗', async () => {
  const dir = tempDir('analytic')
  try {
    const r = await runScale({ outDir: dir, mode: 'analytic', sampleChapters: 0 })
    assert.equal(r.mode, 'analytic')
    assert.equal(r.source, 'analytic')
    assert.equal(r.chapters, 12)
    assert.equal(r.windows, 40)
    assert.ok(r.chars >= SCALE_MIN_CHARS)
    assert.equal(r.calls, 328)
    assert.equal(r.callsFormula, 328)
    assert.equal(r.rounds, roundsModel(12, 40))
    assert.ok(r.roundReduction >= 0.75)
    assert.equal(r.analytic?.sample, null)
    // 样书写到 outDir，且可复现同一 sha256
    assert.equal(r.docSha256, generateScaleBook().sha256)
    assert.equal(readFileSync(r.doc, 'utf8'), generateScaleBook().text)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('scale：runScale(run, mock arm B) 实测 calls == 328、rounds < calls、压降 ≥75%', async () => {
  const dir = tempDir('run')
  try {
    const r = await runScale({ outDir: dir, mode: 'run' })
    assert.equal(r.mode, 'run')
    assert.equal(r.source, 'measured')
    assert.equal(r.chapters, 12)
    assert.equal(r.windows, 40)
    assert.equal(r.calls, 328, 'arm B 实测调用数 == 3N + 7W + 12')
    assert.equal(r.callsMatchFormula, true)
    assert.ok(r.rounds > 0 && r.rounds < r.calls, `rounds=${r.rounds} calls=${r.calls}`)
    assert.ok(r.roundReduction >= 0.75, `压降 ${r.roundReduction}`)
    assert.ok(r.maxInflight >= 2, `maxInflight=${r.maxInflight}`)
    assert.ok(r.prefillBaselineBytes > 0)
    assert.ok(r.reusablePrefixBytes > 0 && r.reusablePrefixBytes < r.prefillBaselineBytes)
    assert.equal(r.ok, true)
    // 报告落盘
    const saved = JSON.parse(readFileSync(join(dir, 'scale-report.json'), 'utf8')) as { calls: number; chapters: number }
    assert.equal(saved.calls, 328)
    assert.equal(saved.chapters, 12)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})
