/**
 * tests/verifier-lens.test.ts —— v2.0 Phase 1：Prefix-First 三段式 + 四路正交透镜 + 有界并发 + 空辩论短路。
 * 全部用本地 fake LlmClient，不连外网。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMockDsapi } from '../tools/mock-dsapi.ts'
import { parseDocument } from '../src/doc/index.ts'
import { buildBookmap } from '../src/structure/bookmap.ts'
import { sliceWindows } from '../src/agents/windows.ts'
import {
  mapBounded, lensesUnanimous, runWindowReview, VERIFIER_LENSES,
} from '../src/agents/verifier.ts'
import {
  renderPrompt, renderPromptSegments, splitPromptSegments, VERIFIER_LENS_TASKS, GLOBAL_CONSTITUTION,
} from '../src/agents/prompts.ts'

const DOC_PATH = fileURLToPath(new URL('../fixtures/sample-book.md', import.meta.url))
const doc = await parseDocument(DOC_PATH)
const bm = buildBookmap(doc)
const win = sliceWindows(bm)[0]!
const Q1 = '地方文献是一个地区历史记忆与社会变迁的真实记录'

function tempOut(tag: string): string { return mkdtempSync(join(tmpdir(), `br-p1-${tag}-`)) }

test('Prefix-First：renderPrompt 首行 TASK 不变；三段拆分可还原整串', () => {
  const full = renderPrompt('verifier', { pass: 1, passes: 4, context: '【窗口正文】\nX' })
  assert.ok(full.startsWith('TASK: VERIFIER\n'), '首行 TASK 契约不变')
  const seg = renderPromptSegments('verifier', { pass: 1, passes: 4, context: '【窗口正文】\nX' })
  // system = 全书静态总宪章常量；TASK: 契约行在 task 段首（mock-dsapi 逐消息行锚定扫描仍认）
  assert.equal(seg.system, GLOBAL_CONSTITUTION)
  assert.ok(seg.task.startsWith('TASK: VERIFIER\n'), 'TASK 契约行仍在动态段首行')
  assert.ok(seg.shared.includes('【窗口正文】'), '窗口上下文进 shared 段')
  assert.equal(seg.full, full, 'full 与 renderPrompt 返回值逐字节相同')
  assert.equal(splitPromptSegments(full).full, full, '纯函数回退拆分不改动整串')

  // 模板的每一行都落进 shared 或 task（不丢字、不改语义）
  const linesOf = (...xs: string[]): string => xs.filter((x) => x !== '').flatMap((x) => x.split('\n')).sort().join('\n')
  assert.equal(linesOf(seg.shared, seg.task), full.split('\n').sort().join('\n'))

  // system 逐字节恒定 + shared 逐字节一致（KV-Cache 命中前提）；只有 task 段随路号 / 窗口变
  const seg2 = renderPromptSegments('verifier', { pass: 3, passes: 4, context: '【窗口正文】\nY' })
  assert.equal(seg.system, seg2.system)
  assert.notEqual(seg.shared, seg2.shared, '上下文只改 shared')
  assert.notEqual(seg.task, seg2.task, '路号只改 task')
  assert.equal(seg2.full, renderPrompt('verifier', { pass: 3, passes: 4, context: '【窗口正文】\nY' }))
  // system 与任务键无关：跨任务恒定
  assert.equal(seg.system, renderPromptSegments('debate', { context: 'X', candidates: '[]' }).system)
  assert.equal(seg.system, renderPromptSegments('C5', { bookContext: 'X', direction: '正序', citationAudit: 'Y' }).system)
})

test('四路透镜模板：事实/逻辑/规范/反例正交，首行 TASK 保持 VERIFIER', () => {
  assert.deepEqual([...VERIFIER_LENS_TASKS], [...VERIFIER_LENSES])
  const texts = VERIFIER_LENS_TASKS.map((t) => renderPrompt(t as never, { pass: 1, passes: 4, context: 'C' }))
  for (const t of texts) {
    assert.ok(t.startsWith('TASK: VERIFIER\n'))
    assert.ok(t.includes('只输出 JSON'))
  }
  for (const kw of ['事实一致', '逻辑自洽', '表述规范', '反例搜寻']) {
    assert.equal(texts.filter((t) => t.includes(kw)).length, 1, `${kw} 只属于一路`)
  }
  // 互不可见：每路只有自身透镜名，不含其它三路名
  const all = ['事实一致', '逻辑自洽', '表述规范', '反例搜寻']
  texts.forEach((t, i) => {
    for (let j = 0; j < all.length; j++) {
      if (i !== j) assert.ok(!t.includes(all[j]!), `第 ${i + 1} 路不得包含 ${all[j]}`)
    }
  })
})

test('mapBounded：有界并发（不超过上限）且保序', async () => {
  let active = 0
  let peak = 0
  const order: number[] = []
  const out = await mapBounded([1, 2, 3, 4, 5], 2, async (n) => {
    active++
    peak = Math.max(peak, active)
    await new Promise((r) => setTimeout(r, 2))
    order.push(n)
    active--
    return n * 10
  })
  assert.deepEqual(out, [10, 20, 30, 40, 50])
  assert.ok(peak <= 2, `峰值并发 ${peak} 不得超过 2`)
})

test('lensesUnanimous：四路结论一致/全空为 true，任一分歧为 false', () => {
  const c = (q: string, severity: string) => ({ blockId: 'b', quote: q, category: 'logic', suggestedTriage: 'suspected', suggestedSeverity: severity }) as any
  assert.equal(lensesUnanimous([[c('q', 'MAJOR')], [c('q', 'MAJOR')], [c('q', 'MAJOR')], [c('q', 'MAJOR')]]), true)
  assert.equal(lensesUnanimous([[], [], [], []]), true)
  assert.equal(lensesUnanimous([[c('q', 'MAJOR')], [c('q', 'MINOR')], [], []]), false)
})

test('runWindowReview：四路透镜 + 有界并发 + DEBATE 池不变；一致时短路 DEBATE', async () => {
  const mock = await startMockDsapi({
    port: 0, quiet: true,
    scenario: { candidates: [{ ...verifierCandidateLite(Q1), task: 'VERIFIER' }] },
  })
  try {
    const outDir = tempOut('lens')
    const baseUrl = mock.baseUrl
    const { LlmClient } = await import('../src/llm/index.ts')
    const llm = new LlmClient({ baseUrl, model: 'mock', maxRetries: 0 })

    // (a) 默认：仍是 4 VERIFIER + 1 DEBATE + 1 COMPLETENESS（调用账不变）
    const r1 = await runWindowReview(llm, bm, win, {}, { lenses: false, concurrency: 2 })
    assert.equal(r1.calls, 6)
    assert.deepEqual({ ...mock.stats.byTask }, { VERIFIER: 4, DEBATE: 1, COMPLETENESS: 1 })
    assert.deepEqual(r1.lensesUsed, ['verifier', 'verifier', 'verifier', 'verifier'])

    // (b) 四路透镜 + 一致性短路：四路同候选 → 跳过 DEBATE（-1 调用）
    // mock.stats 是累计值，记录第二次调用前的基线差分
    const beforeStats = { ...mock.stats.byTask }
    const r2 = await runWindowReview(llm, bm, win, {}, { lenses: true, concurrency: 2, skipDebateOnUnanimous: true })
    assert.equal(r2.calls, 5, '4 VERIFIER + 1 COMPLETENESS，DEBATE 短路')
    assert.equal(r2.debateSkipped, true)
    assert.equal(r2.debateSkipReason, 'unanimous')
    assert.ok(r2.warnings.some((w) => w.includes('确定性跳过')))
    assert.deepEqual(r2.lensesUsed, [...VERIFIER_LENSES])
    assert.equal((mock.stats.byTask.DEBATE ?? 0) - (beforeStats.DEBATE ?? 0), 0, '短路不应发 DEBATE 请求')
    assert.equal((mock.stats.byTask.VERIFIER ?? 0) - (beforeStats.VERIFIER ?? 0), 4)
    assert.equal((mock.stats.byTask.COMPLETENESS ?? 0) - (beforeStats.COMPLETENESS ?? 0), 1)
    assert.ok(r2.candidates.some((c) => c.path.endsWith(':verifier#1')))
    assert.ok(r2.candidates.some((c) => c.path.endsWith(':debate')), '短路仍确定性生成 debate 合并代表')
    rmSync(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  } finally {
    await mock.close()
  }
})

test('runWindowReview：分歧存在时不短路，DEBATE 仍执行（池不变）', async () => {
  // 用 fake LlmClient：四路返回不同 summary → 有分歧
  const perPass = [
    '事实路', '逻辑路', '规范路', '反例路',
  ]
  let vi = 0
  const llm = {
    authFailed: false,
    chatJson: async (messages: { role: string; content: string }[]) => {
      // 三段式（§3.2.1）：TASK: 契约行在 task 段（最后一条 user），按拼接全文分派
      const text = messages.map((m) => m.content).join('\n')
      if (text.includes('TASK: VERIFIER')) {
        const i = vi++
        // 反例路给出不同 triage → lensesUnanimous 判为有分歧
        return { value: { candidates: [{ blockId: 'ch01.b003', quote: Q1, summary: perPass[i]!, category: 'logic', suggestedTriage: i === 3 ? 'hint' : 'suspected', suggestedSeverity: 'MAJOR' }] }, result: { content: '', calls: 1, continued: 0 } }
      }
      if (text.startsWith('TASK: DEBATE')) return { value: { verdicts: [{ index: 0, quote: Q1, verdict: 'upheld', reason: 'ok' }] }, result: { content: '', calls: 1, continued: 0 } }
      return { value: { candidates: [] }, result: { content: '', calls: 1, continued: 0 } }
    },
    chatJsonForRole: async (messages: { role: string; content: string }[], o: { role?: string; temperature?: number }) => {
      void o
      return (llm as any).chatJson(messages)
    },
  } as any
  const r = await runWindowReview(llm, bm, win, {}, { lenses: true, skipDebateOnUnanimous: true })
  assert.equal(r.debateSkipped, false)
  assert.equal(r.calls, 6)
  assert.ok(r.candidates.some((c) => c.path.endsWith(':debate')))
})

function verifierCandidateLite(quote: string): Record<string, unknown> {
  return {
    quote,
    blockId: 'ch01.b003',
    summary: '候选摘要',
    bodyMarkdown: '原因与依据',
    category: 'logic',
    suggestedTriage: 'suspected',
    suggestedSeverity: 'MAJOR',
    confidence: 0.8,
    evidence: [{ claim: '依据', support: '原文' }],
  }
}

// ---------------------------------------------------------------- Prefix-First 接线（task-66）

test('Prefix-First 接线：同窗 7 次调用 shared 段逐字节一致；mock-dsapi 仍按 TASK 正确分派', async () => {
  const mock = await startMockDsapi({
    port: 0, quiet: true,
    scenario: { candidates: [{ ...verifierCandidateLite(Q1), task: '*' }] },
  })
  try {
    const { LlmClient } = await import('../src/llm/index.ts')
    const llm = new LlmClient({ baseUrl: mock.baseUrl, model: 'mock', maxRetries: 0 })
    const r = await runWindowReview(llm, bm, win, {}, { includeProof: true })
    assert.equal(r.calls, 7, '4 VERIFIER + DEBATE + COMPLETENESS + PROOF')

    // mock-dsapi 仍按 ^TASK: 行锚定分派（多消息拼接后首行契约不变）
    assert.deepEqual(
      { ...mock.stats.byTask },
      { VERIFIER: 4, DEBATE: 1, COMPLETENESS: 1, PROOF: 1 },
      '三段式不破坏 TASK 分派',
    )
    // 每条请求的 messageCount > 1（确实是多消息）且首条是 system、首行 TASK:
    assert.ok(mock.log.every((e) => (e.messageCount ?? 0) >= 2), '每次调用都是多消息（三段式）')

    // KV-Cache 前提：同窗 7 次调用的「system + shared」前缀逐字节一致
    const pc = llm.prefixCache
    assert.equal(pc.calls, 7)
    assert.equal(pc.sharedCalls, 7)
    assert.equal(pc.distinctPrefixes, 1, '同窗 7 次调用前缀逐字节一致（1 个不同前缀）')
    assert.ok(pc.reuseRatio >= 0.8, `KV-Cache 命中率 ${pc.reuseRatio} 应 ≥ 80%（Phase 1 验收线）`)
    assert.ok(pc.reusablePrefixBytes >= pc.uniquePrefixBytes * 5, '绝大多数前缀字节可复用')
  } finally {
    await mock.close()
  }
})

test('Prefix-First 接线：三段式下 mock 候选按 quote 命中仍成立（不回退）', async () => {
  const mock = await startMockDsapi({
    port: 0, quiet: true,
    scenario: { candidates: [{ ...verifierCandidateLite(Q1), task: 'VERIFIER' }] },
  })
  try {
    const { LlmClient } = await import('../src/llm/index.ts')
    const llm = new LlmClient({ baseUrl: mock.baseUrl, model: 'mock', maxRetries: 0 })
    const r = await runWindowReview(llm, bm, win, {}, { lenses: false, concurrency: 2 })
    assert.equal(r.calls, 6)
    assert.ok(r.candidates.length >= 1, 'quote 命中仍在拼接后的全文里成立')
    assert.ok(r.candidates.some((c) => c.quote === Q1))
  } finally {
    await mock.close()
  }
})
