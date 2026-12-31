/**
 * tests/exhaustive.test.ts —— v2.2 exhaustive 引擎验收（EX-04）。
 *
 * 覆盖（plan §8.1 / §8.3）：
 *  - 1000+ 候选：raw 与 dispositions 全量一致、无截断、每行带取证明细；
 *  - callBudgetHardCap=1 在 exhaustive 下被忽略：调用不受 1 次硬上限限制、hitCap=false；
 *  - 两轮：检查点独立 key（S4/window/<id>/r1|r2、S6/channel/<C>/r1|r2）；第二轮 prompt 不含第一轮候选；
 *  - --resume：第二轮重跑语义不串轮、第二轮已完成不重跑；
 *  - 上下文分块：小 contextWindow → 至少 2 chunk、每块至少 1 chunk、无丢块、anyOverflow=false；
 *    20 万字确定性块覆盖 + contextWindow 缺省 32000；
 *  - C1/C2 正逆两方向都保留（direction 不丢）。
 *
 * 用可控 LLM 替身（不经 HTTP、无需真实 dsapi），合成小书；不依赖外部网络。
 * 运行：node --test tests/exhaustive.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildBookmap } from '../src/structure/bookmap.ts'
import type { ParsedDocLike, RawBlockLike } from '../src/structure/bookmap.ts'
import type { BookMap } from '../src/contracts.ts'
import type { ChatMessage } from '../src/llm/types.ts'
import type { LlmClient } from '../src/llm/index.ts'
import { runReviewFromBookMap } from '../src/agents/run-review.ts'
import { sliceWindows } from '../src/agents/windows.ts'
import { computeChunks } from '../src/agents/exhaustive-chunks.ts'
import { PROBE_QUESTIONS } from '../src/agents/exhaustive-probe.ts'
import { runChannelDetailed } from '../src/agents/channels/index.ts'
import { CHANNEL_TASKS } from '../src/agents/prompts.ts'
import type { ChannelContext } from '../src/agents/channels/index.ts'
import { createLedger } from '../src/structure/ledger.ts'

// ------------------------------------------------------------------ 夹具 / 工具

/** 合成 BookMap（不依赖真实世界）；每章 1 窗。 */
function mkBook(chapters: { title: string; blocks: { text: string; tag?: string }[] }[]): BookMap {
  const chaptersRaw = chapters.map((c, ci) => {
    const blocks: RawBlockLike[] = []
    blocks.push({ type: 'heading', text: c.title, headingLevel: 1 } as RawBlockLike)
    c.blocks.forEach((b, bi) => {
      const text = RawBlockText(c.title, ci, bi, b)
      blocks.push({ type: 'paragraph', text } as RawBlockLike)
    })
    return { title: c.title, blocks }
  })
  const parsed = {
    source: 'md',
    sourcePath: '/fake/exhaustive-book.md',
    sourceSha256: 'a'.repeat(64),
    title: '穷尽测试书',
    chapters: chaptersRaw,
    blocks: chaptersRaw.flatMap((c) => c.blocks),
  } as unknown as ParsedDocLike
  return buildBookmap(parsed, { bookId: 'exhaustivebook' })
}

function RawBlockText(_title: string, ci: number, bi: number, b: { text: string; tag?: string }): string {
  return b.tag ? `${b.tag}${b.text}` : b.text
}

function tinyBook(): { bm: BookMap; q1: string; q2: string } {
  const bm = mkBook([
    {
      title: '第一章 导论',
      blocks: [
        { text: '地方文献整理是地方社会的记忆工程，具有重要的学术价值。', tag: '正文' },
        { text: '第二段讨论地方文献的数字化方法及其现实意义。' },
      ],
    },
    {
      title: '第二章 方法',
      blocks: [
        { text: '研究方法包括文献检索、田野调查与比较分析三种路径。' },
        { text: '研究结论应当建立在扎实的文献基础之上。' },
      ],
    },
  ])
  // 取整段文本作为可回定位的逐字引文（真实引文来自 block）
  const q1 = bm.blocks[1]!.text
  const q2 = bm.blocks[3]!.text
  return { bm, q1, q2 }
}

function candOut(quote: string, blockId: string | undefined, summary: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    quote,
    ...(blockId ? { blockId } : {}),
    summary,
    bodyMarkdown: `依据：${summary}`,
    category: 'logic',
    suggestedTriage: 'suspected',
    suggestedSeverity: 'MAJOR',
    confidence: 0.8,
    evidence: [{ claim: '依据', support: quote }],
    ...extra,
  }
}

interface Call { task: string; role?: string; prompt: string; mode: 'json' | 'role' }

interface FakeLlm {
  llm: LlmClient
  calls: Call[]
  stats: { calls: number; retries: number; reruns: number; failed: number }
}

interface FakeHooks {
  verifier?: (prompt: string, index: number) => Record<string, unknown>[]
  channel?: (prompt: string, index: number, channel: string) => Record<string, unknown>[]
  debate?: (prompt: string, index: number) => Record<string, unknown>[]
  completeness?: (prompt: string, index: number) => Record<string, unknown>[]
  proof?: (prompt: string, index: number) => Record<string, unknown>[]
  probe?: (prompt: string, index: number) => Record<string, unknown>
}

function taskOf(prompt: string): string {
  const m = /^TASK:\s*(\S+)/m.exec(prompt)
  return m ? m[1]! : 'UNKNOWN'
}

/** 可控 LLM 替身：记录每次调用（含 prompt），按 TASK 返回回答。 */
function fakeLlm(hooks: FakeHooks = {}): FakeLlm {
  const calls: Call[] = []
  const stats = { calls: 0, retries: 0, reruns: 0, failed: 0 }

  function answer(task: string, prompt: string, index: number): unknown {
    if (task === 'VERIFIER') return { candidates: hooks.verifier ? hooks.verifier(prompt, index) : [] }
    if (task === 'DEBATE') {
      if (hooks.debate) return { verdicts: hooks.debate(prompt, index) }
      const idxs = new Set<number>()
      for (const m of prompt.matchAll(/"index":(\d+)/g)) idxs.add(Number(m[1]))
      return { verdicts: [...idxs].map((i) => ({ index: i, verdict: 'upheld', reason: 'mock' })) }
    }
    if (task === 'COMPLETENESS') return { candidates: hooks.completeness ? hooks.completeness(prompt, index) : [] }
    if (task === 'PROOF') return { candidates: hooks.proof ? hooks.proof(prompt, index) : [], claim_suspect: [] }
    if (task === 'PROBE') {
      if (hooks.probe) return hooks.probe(prompt, index)
      return {
        questions: PROBE_QUESTIONS.map((question, i) => ({ id: `q${i + 1}`, answer: `mock：确认无问题（${i + 1}）` })),
        confirmed_no_issue: true,
        reason: 'mock：5 问都确认无问题',
        unknowns: [],
      }
    }
    if (task === 'CHANNEL') {
      const ch = /channel:\s*(C\d)/.exec(prompt)?.[1] ?? 'C?'
      return { candidates: hooks.channel ? hooks.channel(prompt, index, ch) : [] }
    }
    if (task === 'CHAPTER_CARD') return { chapterId: '', title: '', summary: '', keyClaims: [], structure: [], notes: '' }
    if (task === 'BOOK_CARD') return { title: '', genre: '', thesis: '', summary: '', structure: [], keyTerms: [] }
    if (task === 'LEDGER') return { terms: [], claims: [], crossRefs: [] }
    if (task === 'MERGE') return { candidates: [], chapterComment: '', rejected: [] }
    if (task === 'PARSE_REF') return { author: '', title: '', year: '', journal: '', pages: '', type: '', provenance: 'mock' }
    return {}
  }

  const record = (mode: 'json' | 'role', messages: ChatMessage[], role?: string): { value: unknown; result: unknown } => {
    const prompt = messages.map((m) => m.content ?? '').join('\n')
    const task = taskOf(prompt)
    const index = calls.length
    calls.push({ task, mode, prompt, ...(role ? { role } : {}) })
    stats.calls += 1
    return { value: answer(task, prompt, index), result: { content: '', calls: 1, continued: 0 } }
  }

  const obj = {
    stats,
    authFailed: false,
    async chatJson(messages: ChatMessage[], _mode?: unknown): Promise<{ value: unknown; result: unknown }> {
      return record('json', messages)
    },
    async chatJsonForRole(messages: ChatMessage[], o?: { role?: string }): Promise<{ value: unknown; result: unknown }> {
      return record('role', messages, o?.role)
    },
  }
  return { llm: obj as unknown as LlmClient, calls, stats }
}

function tmpOut(tag: string): string {
  return mkdtempSync(join(tmpdir(), `br-ex-${tag}-`))
}

function jsonlRows(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return []
  const s = readFileSync(path, 'utf8')
  return s.split('\n').filter((l) => l.trim().length > 0).map((l) => JSON.parse(l) as Record<string, unknown>)
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
}

/** 读 checkpoint 目录内所有记录的 key（含校验 sha256 的只取记录里的 key 字段）。 */
function checkpointKeys(outDir: string): string[] {
  const dir = join(outDir, 'checkpoint')
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => readJson(join(dir, f)) as { key?: unknown }).map((x) => String(x.key ?? '')).sort()
}

// ── 预置的小书（2 章 × 2 窗）
const T0 = tinyBook()

/** 需要分块的书：8 章 × 2 段 × 400 字（约 6,400 字）—— 小窗 1024 下必然多 chunk。 */
function chunkBook(): BookMap {
  const tag = '字'.repeat(400)
  return mkBook(
    Array.from({ length: 8 }, (_, ci) => ({
      title: `第${ci + 1}章 主题`,
      blocks: Array.from({ length: 2 }, (_, bi) => ({ text: `${ci + 1}-${bi + 1}:${tag}` })),
    })),
  )
}

// ================================================================ 1) 上下文分块（chunk）

test('computeChunks：小 contextWindow → ≥2 chunks；每个 blockId 至少 1 chunk；块无丢；确定性', () => {
  const bm = chunkBook()
  const plan = computeChunks(bm, { contextWindow: 1024 })
  assert.ok(plan.chunks.length >= 2, `小 contextWindow 应至少 2 个 chunk（实际 ${plan.chunks.length}）`)
  assert.equal(plan.anyOverflow, false, '正常切块不应 overflow')
  const all = new Set(bm.blocks.map((b) => b.blockId))
  const inChunks = new Set<string>()
  for (const c of plan.chunks) for (const id of c.blockIds) inChunks.add(id)
  for (const id of all) assert.ok(inChunks.has(id), `块 ${id} 必须至少一个 chunk`)
  assert.deepEqual([...inChunks].sort(), [...all].sort(), 'chunks 并集 == 全部 blockId')
  // 确定性
  assert.deepEqual(computeChunks(bm, { contextWindow: 1024 }), plan)
})

test('computeChunks：20 万字全书 → 确定性分块覆盖全部 blockIds；每块至少 1 chunk；contextWindow 缺省 32000', () => {
  // 构造 > 20 万字符的确定书：10 章 × 5 段 × 4200 字 ≈ 210,000 字
  const tag = '甲'.repeat(4200)
  const chapters = Array.from({ length: 10 }, (_, ci) => ({
    title: `第${ci + 1}章 主题`,
    blocks: Array.from({ length: 5 }, (_, bi) => ({ text: `${ci + 1}-${bi + 1}:${tag}` })),
  }))
  const bm = mkBook(chapters)
  const totalChars = bm.blocks.reduce((n, b) => n + (b.text?.length ?? 0), 0)
  assert.ok(totalChars >= 200_000, `应 ≥20 万字（实际 ${totalChars}）`)
  // 缺省 contextWindow → 32768 级（32000 保守回退），需要分块
  const dflt = computeChunks(bm)
  assert.equal(dflt.contextWindow, 32000, 'contextWindow 缺省必须按 32,000 保守回退（不按 256k）')
  assert.ok(dflt.chunks.length >= 2, `20 万字在 32k 上下文下应分块（实际 ${dflt.chunks.length}）`)
  assert.equal(dflt.anyOverflow, false)
  const all = new Set(bm.blocks.map((b) => b.blockId))
  const inChunks = new Set<string>()
  for (const c of dflt.chunks) for (const id of c.blockIds) inChunks.add(id)
  assert.deepEqual([...inChunks].sort(), [...all].sort(), '20 万字：每块至少一个 chunk、不丢块')
  // 每轮都能用同一份块集合（两轮都覆盖）；块集合确定性
  for (const round of [1, 2]) {
    const perRound = computeChunks(bm, { contextWindow: 32000 })
    assert.deepEqual(perRound.chunks.map((c) => c.chunkId), dflt.chunks.map((c) => c.chunkId), `round ${round} chunk 恒等`)
  }
  // 小窗口再次分块：仍无丢块
  const small = computeChunks(bm, { contextWindow: 4096 })
  assert.ok(small.chunks.length > dflt.chunks.length)
  assert.equal(small.anyOverflow, false)
  const small2 = new Set(small.chunks.flatMap((c) => c.blockIds))
  assert.deepEqual([...small2].sort(), [...all].sort())
})

// ================================================================ 2) C1/C2 正逆方向都保留（direction 不丢）

test('C1/C2 exhaustive 通道：同一锚点正序与逆序两方向都保留（direction 不丢）', async () => {
  const { bm, q1 } = T0
  const f = fakeLlm({
    channel: () => [candOut(q1, bm.blocks[1]!.blockId, '正逆同一候选')],
  })
  const ctx: ChannelContext = {
    bookCard: { title: '穷尽测试书' },
    chapterCards: {},
    ledger: createLedger(),
    citationAudit: { entries: [], citedIds: [], missingRefs: [], uncited: [], duplicates: [], selfCitationRatio: 0, selfCitationFlag: false },
    mechanicalFindings: [],
  }
  for (const ch of ['C1', 'C2'] as const) {
    const r = await runChannelDetailed(ch, f.llm, bm, ctx, { exhaustive: true, contextWindow: 32000 })
    const dirs = r.candidates.map((c) => c.direction)
    assert.ok(dirs.includes('正序'), `${ch} 应保留正序候选（实际 directions=${dirs.join(',')}）`)
    assert.ok(dirs.includes('逆序'), `${ch} 应保留逆序候选（实际 directions=${dirs.join(',')}）`)
    // 同一锚点两个方向都保留（不因 seen 合并丢失）
    assert.equal(r.candidates.length, 2, `${ch} 同锚点正逆应保留 2 条`)
    assert.equal(r.failed, false)
    assert.equal(r.calls, 2, `${ch} 在单 chunk 下正/逆各 1 次 = 2`)
  }
})

// ================================================================ 3) 两轮 / 预算 / resume 全链路

test('exhaustive runReview 2 轮：callBudgetHardCap=1 被忽略、两轮独立检查点、rounds=2、产物/预算对账', async () => {
  const outDir = tmpOut('rounds')
  const { bm } = T0
  const windows = sliceWindows(bm)
  const W = windows.length
  const N = bm.chapters.length
  const f = fakeLlm({
    verifier: (prompt) => {
      // 只在第一轮第一路 verifier 给候选；新候选带唯一标记，验证第二轮 prompt 不含它
      if (/第 1 路/.test(prompt) && !/第二轮/.test(prompt)) {
        return [candOutcome(bm, 'R1_ONLY_MARKER_', '已核实')]
      }
      return []
    },
  })
  try {
    const r = await runReviewFromBookMap(bm, {
      outDir,
      llm: f.llm,
      baseUrl: 'http://127.0.0.1:1',
      model: 'mock',
      asOf: '2026-12-18',
      exhaustive: true,
      callBudgetHardCap: 1,
    })

    // ---- callBudgetHardCap=1 被 exhaustive 忽略：实际调用远超 1、hardCap=null、hitCap=false
    assert.ok(f.calls.length > 1, `实际调用应调用 >1 次（实际 ${f.calls.length}）`)
    assert.equal(r.calls.hardCap, null)
    assert.equal(r.calls.hitCap, false)
    assert.equal(r.calls.budgetMode, 'unbounded')
    assert.equal(r.calls.exhaustive, true)
    assert.equal(f.calls.length, r.calls.baseCalls, 'baseCalls 与真实调用数一致')
    assert.equal(r.exhaustive?.rounds, 2)
    assert.equal(r.exhaustive?.chunks, 1)

    // 两轮 ×（S4 7W + S6 11 + 语义探针 W）+ S2 2N+1 + S5 N
    const expectCalls = 2 * (7 * W + 11 + W) + (2 * N + 1) + N
    assert.equal(f.calls.length, expectCalls, `两轮总数应为 ${expectCalls}（实际 ${f.calls.length}）`)
    assert.equal(r.calls.baseCalls, expectCalls)
    assert.equal(r.warnings.some((w) => w.includes('触顶')), false, 'exhaustive 不得出现触顶告警')
    assert.equal(r.unfinishedWindows?.length ?? 0, 0, '窗口全部未完成')
    assert.equal(r.unfinishedChannels?.length ?? 0, 0, '通道全部未完成')
    assert.equal(r.unfinishedMergeChapters?.length ?? 0, 0)

    // ---- checkpoint 检查点两轮独立 key
    const keys = checkpointKeys(outDir)
    for (const win of windows) {
      assert.ok(keys.includes(`S4/window/${win.windowId}/r1`), `缺 r1 检查点 S4/window/${win.windowId}/r1；实际：${keys.filter((k) => k.includes('S4')).join(', ')}`)
      assert.ok(keys.includes(`S4/window/${win.windowId}/r2`), `缺 r2 检查点 S4/window/${win.windowId}/r2`)
    }
    for (const round of [1, 2]) {
      for (const ch of CHANNEL_TASKS) {
        assert.ok(keys.includes(`S6/channel/${ch}/r${round}`), `缺 S6/channel/${ch}/r${round}`)
      }
    }

    // ---- 第二轮 prompt 不含第一轮候选 id/摘要；只依赖轮次标记
    const round2Prompts = f.calls.filter((c) => c.prompt.includes('第二轮'))
    // 第二轮 VERIFIER 4 + DEBATE 1 + COMPLETENESS 1 = 6/窗；S6 第二轮 11 个通道 prompt 也带轮次标记
    assert.ok(round2Prompts.length >= 6 * W + 11, `第二轮 prompt 应含 VERIFIER/DEBATE/COMPLETENESS × 窗 + S6 通道（实际 ${round2Prompts.length}）`)
    for (const c of round2Prompts) assert.ok(!c.prompt.includes('R1_ONLY_MARKER_'), `第二轮 prompt 不应含第一轮候选标记：task=${c.task}`)
    // 第一轮 prompt 有候选标记（证明候选确实产生），第二轮 verifier 也照常运行
    assert.ok(f.calls.some((c) => c.task === 'DEBATE' && !c.prompt.includes('第二轮') && c.prompt.includes('R1_ONLY_MARKER_')), '第一轮 DEBATE 应带第一轮候选')
    const r2Rounds = round2Prompts.filter((c) => c.task === 'VERIFIER').length
    assert.equal(r2Rounds, 4 * W, '第二轮每窗 4 路 VERIFIER 都跑')

    // ---- review.json.run / runtime.json / audit.json / exhaustive-stats.json 对齐
    const review = readJson(join(outDir, 'review.json'))
    assert.deepEqual(review.run, { mode: 'exhaustive', budget: { mode: 'unbounded', hardCap: null, billing: 'llm-requests' }, rounds: 2 })
    // §5：review.json 只加 run 与 exhaustive 摘要（raw 明细留在 JSONL）；摘要与返回值同形
    assert.deepEqual(review.exhaustive, r.exhaustive, 'review.json.exhaustive 应与 RunReviewResult.exhaustive 同形')
    assert.equal((review.exhaustive as Record<string, unknown>).rounds, 2)
    assert.equal((review.exhaustive as Record<string, unknown>).chunks, 1)
    const eff = readJson(join(outDir, 'review.effective.json'))
    assert.deepEqual(eff.exhaustive, r.exhaustive, 'review.effective.json 同样带 exhaustive 摘要')
    const rt = readJson(join(outDir, 'runtime.json'))
    assert.equal(rt.exhaustive, true)
    assert.equal(rt.rounds, 2)
    assert.equal(rt.contextWindow, 32000)
    assert.deepEqual(rt.callBudget, { mode: 'unbounded', hardCap: null, hitCap: false })
    const audit = readJson(join(outDir, 'audit.json'))
    assert.equal(audit.exhaustive, true)
    assert.equal(audit.rounds, 2)
    assert.equal((audit.calls as Record<string, unknown>).hardCap, null)
    assert.equal((audit.calls as Record<string, unknown>).hitCap, false)
    assert.equal((audit.calls as Record<string, unknown>).budgetMode, 'unbounded')

    const stats = readJson(join(outDir, 'exhaustive', 'exhaustive-stats.json'))
    const statsRoot = readJson(join(outDir, 'exhaustive-stats.json'))
    assert.deepEqual(stats, statsRoot, 'exhaustive-stats.json 根目录与 exhaustive/ 副本一致')
    assert.equal(stats.schema, 'bookreview/exhaustive/1')
    assert.equal(stats.mode, 'exhaustive')
    assert.equal(stats.rounds, 2)
    assert.deepEqual(stats.roundsDone, [1, 2])
    const coverage = stats.coverage as { perRound: Array<Record<string, number>> }
    assert.equal(coverage.perRound.length, 2)
    for (const p of coverage.perRound) {
      assert.equal(p.blocks, p.blocksWithCoverage, `r${p.round} blocksWithCoverage === blocks`)
      assert.equal(p.blocks, p.blocksWithPass4, `r${p.round} blocksWithPass4 === blocks`)
      assert.equal(p.windows, W)
      assert.equal(p.windowsFinished, p.windows)
      assert.equal(p.channelsFinished, 9)
    }
    const ctxStats = stats.context as { contextWindow: number; chunks: number; anyOverflow: boolean }
    assert.equal(ctxStats.contextWindow, 32000)
    assert.equal(ctxStats.anyOverflow, false)
    assert.ok(ctxStats.chunks >= 1)
    // 候选账：raw 行数 = dispositions 行数；raw = kept + rejected + merged + unanchored + unknown
    const raw = jsonlRows(join(outDir, 'exhaustive', 'candidates.raw.jsonl'))
    const disp = jsonlRows(join(outDir, 'exhaustive', 'candidates.dispositions.jsonl'))
    assert.equal(raw.length, disp.length, 'raw 行 dispositions 行数必须一致')
    const cand = stats.candidate as { total: number; kept: number; rejected: number; merged: number; unanchored: number; unknown: number }
    assert.equal(cand.total, raw.length)
    assert.equal(cand.kept + cand.rejected + cand.merged + cand.unanchored + cand.unknown, cand.total, '候选科目对账')
    // 全量 raw 每行含 roundId/round/pass/origin/path/quote/evidence
    for (const row of raw) {
      assert.ok(typeof row.rawId === 'string' && row.rawId.startsWith('raw-'))
      assert.ok(row.round === 1 || row.round === 2)
      assert.ok(typeof row.path === 'string')
      assert.ok('anchor' in row && row.anchor && typeof row.anchor === 'object')
      assert.ok(Array.isArray(row.evidence))
    }

    // 两轮全量候选文件存在（round-01/round-02）
    assert.ok(existsSync(join(outDir, 'exhaustive', 'round-01.jsonl')))
    assert.ok(existsSync(join(outDir, 'exhaustive', 'round-02.jsonl')))
    assert.ok(existsSync(join(outDir, 'exhaustive', 'unknowns.jsonl')))

    // 审计 7 条在运行期自审里应全部通过（review 的 audit）
    // 这里从 audit.json 无法直接看 audit 结果；改由 CLI 测试覆盖。
  } finally {
    try { rmSync(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }) } catch { /* ignore */ }
  }
})

/** 给候选的 quote 选择第一块里存在的文本。 */
function candOutcome(bm: BookMap, marker: string, quoteMarker: string): Record<string, unknown> {
  const b = bm.blocks.find((x) => x.type !== 'heading' && (x.text ?? '').length > 0)!
  const cand = candOut(b.text, b.blockId, `${marker}${quoteMarker}`)
  return cand
}

// ================================================================ 4) resume：缺轮不串、不重复

test('--resume：先只完成第一轮，再补齐第二轮 → 只跑 r2；再 resume 0 调用；缺 r1 时 r2 不重跑', async () => {
  const outDir = tmpOut('resume')
  const { bm } = T0
  const windows = sliceWindows(bm)
  const W = windows.length
  const N = bm.chapters.length
  const baseCalls1 = 2 * N + 1  // S2
  const s4calls = 7 * W
  const s5calls = N
  const s6calls = 11
  try {
    // ---- 第一轮：reviewRounds=1；r1 全部完成并落盘
    const f1 = fakeLlm()
    const r1 = await runReviewFromBookMap(bm, {
      outDir, llm: f1.llm, baseUrl: 'http://127.0.0.1:1', model: 'mock', asOf: '2026-12-18',
      exhaustive: true, exhaustiveRounds: { reviewRounds: 1 },
    })
    assert.equal(r1.calls.baseCalls, baseCalls1 + s4calls + s5calls + s6calls + W)
    assert.equal(f1.calls.length, baseCalls1 + s4calls + s5calls + s6calls + W)
    let keys = checkpointKeys(outDir)
    assert.ok(keys.includes(`S4/window/${windows[0]!.windowId}/r1`))
    assert.equal(keys.includes(`S4/window/${windows[0]!.windowId}/r2`), false, '只跑 1 轮时不应有 r2 检查点')
    assert.equal(r1.exhaustive?.rounds, 1)
    const st1 = readJson(join(outDir, 'exhaustive', 'exhaustive-stats.json'))
    assert.deepEqual(st1.roundsDone, [1])

    // ---- 第二次 resume + reviewRounds=2：缺少 r2 → 只补跑 r2（S2/S5/S1/S6 r1 命中）
    const f2 = fakeLlm()
    const r2 = await runReviewFromBookMap(bm, {
      outDir, resume: true, llm: f2.llm, baseUrl: 'http://127.0.0.1:1', model: 'mock', asOf: '2026-12-18',
      exhaustive: true, exhaustiveRounds: { reviewRounds: 2 },
    })
    assert.equal(f2.calls.length, s4calls + s6calls + W, `补齐第 2 轮只应发生 S4 7W + S6 11 + 探针 W 次调用（实际 ${f2.calls.length}）`)
    assert.ok(
      f2.calls.filter((c) => ['VERIFIER', 'DEBATE', 'COMPLETENESS'].includes(c.task)).every((c) => c.prompt.includes('第二轮')),
      '补跑第 2 轮的 VERIFIER/DEBATE/COMPLETENESS 应带第二轮标记',
    )
    assert.equal(f2.calls.filter((c) => c.task === 'VERIFIER').length, 4 * W)
    assert.equal(f2.calls.filter((c) => c.task === 'CHANNEL').length, s6calls)
    assert.equal(r2.calls.baseCalls, s4calls + s6calls + W)
    assert.equal(r2.ran, W + 9, 'S4/S6 的 r2 每窗、每通道都 ran（单轮）')
    keys = checkpointKeys(outDir)
    for (const w of windows) assert.ok(keys.includes(`S4/window/${w.windowId}/r2`), `缺 r2 … ${w.windowId}`)
    assert.equal(r2.exhaustive?.rounds, 2)
    const st2 = readJson(join(outDir, 'exhaustive', 'exhaustive-stats.json'))
    assert.deepEqual(st2.roundsDone, [1, 2])

    // ---- 第三次 resume 全量：0 调用
    const f3 = fakeLlm()
    const r3 = await runReviewFromBookMap(bm, {
      outDir, resume: true, llm: f3.llm, baseUrl: 'http://127.0.0.1:1', model: 'mock', asOf: '2026-12-18',
      exhaustive: true,
    })
    assert.equal(f3.calls.length, 0, 'resume 全命中 → 0 调用')
    assert.equal(r3.calls.baseCalls, 0)
    assert.equal(r3.ran, 0)
    const st3 = readJson(join(outDir, 'exhaustive', 'exhaustive-stats.json'))
    assert.deepEqual(st3.roundsDone, [1, 2])

    // ---- 破坏性检查：删掉所有 r1 检查点、保留 r2 → resume 补跑 r1，不重跑 r2
    const cpDir = join(outDir, 'checkpoint')
    const files = readdirSync(cpDir).filter((f) => f.endsWith('.json'))
    let removedKeys = 0
    for (const f of files) {
      const rec = readJson(join(cpDir, f)) as { key?: string }
      const key = String(rec.key ?? '')
      if (key === 'S4/window/' || key.startsWith('S6/channel/')) {
        // 仅删除窗口/通道的 r1 键；保留 r2
      }
      if (/^S4\/window\/.+\/r1$/.test(key) || /^S6\/channel\/.+\/r1$/.test(key)) {
        rmSync(join(cpDir, f))
        removedKeys += 1
      }
    }
    assert.equal(removedKeys, W + 9, '应删掉 W 个 S4 r1 + 9 个 S6 r1 检查点')
    const f4 = fakeLlm()
    await runReviewFromBookMap(bm, {
      outDir, resume: true, llm: f4.llm, baseUrl: 'http://127.0.0.1:1', model: 'mock', asOf: '2026-12-18',
      exhaustive: true,
    })
    // 缺 r1：只补跑 r1 的 S4 7W + S6 11；探针 r1 检查点仍命中，不重跑；r2 不重跑（S2/S5 命中）
    assert.equal(f4.calls.length, s4calls + s6calls, `缺 r1 应只补跑 r1（实际 ${f4.calls.length}）`)
    const r1Again = f4.calls.filter((c) => c.task === 'VERIFIER' && c.prompt.includes('第二轮'))
    assert.equal(r1Again.length, 0, '缺 r1 时第 2 轮 VERIFIER 不得重跑')
    assert.equal(f4.calls.filter((c) => c.task === 'CHANNEL').length, s6calls, '通道只补跑 r1 (11 次)')
    keys = checkpointKeys(outDir)
    assert.ok(keys.includes(`S4/window/${windows[0]!.windowId}/r1`), 'r1 检查点应补回')
    assert.equal(keys.filter((k) => k.endsWith('/r2')).length, W + 9 + W, 'r2 检查点（含探针）未受影响')
  } finally {
    try { rmSync(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }) } catch { /* ignore */ }
  }
})

// ================================================================ 5) 1000+ 候选全量入账

test('1000+ 候选：raw 全量、dispositions 逐条对账、candidate 科目对平、round 逐轮保留', async () => {
  const outDir = tmpOut('1000')
  const { bm } = T0
  const W = sliceWindows(bm).length
  const N = bm.chapters.length
  // 第一轮第一路 VERIFIER 返回 1000 条候选（同一块、同 quote 不同 summary）；其余返回空
  const block = bm.blocks.find((b) => b.type !== 'heading' && (b.text ?? '').length > 0)!
  const f = fakeLlm({
    verifier: (prompt) => {
      if (/第 1 路/.test(prompt) && !/第二轮/.test(prompt)) {
        return Array.from({ length: 1000 }, (_, i) =>
          candOut(block.text, block.blockId, `批量候选 ${String(i).padStart(4, '0')}：第 ${i + 1} 条问题`, {
            category: 'logic',
            suggestedTriage: 'suspected',
            suggestedSeverity: 'MAJOR',
            confidence: 0.8,
            evidence: [{ claim: '批量原文', support: block.text }],
          }),
        )
      }
      return []
    },
  })
  try {
    const r = await runReviewFromBookMap(bm, {
      outDir, llm: f.llm, baseUrl: 'http://127.0.0.1:1', model: 'mock', asOf: '2026-12-18',
      exhaustive: true, exhaustiveRounds: { reviewRounds: 2 },
    })
    // 两轮都跑：S1 全部完成，不因候选多而截断/停止
    assert.equal(r.calls.hardCap, null)
    assert.equal(r.calls.hitCap, false)
    assert.equal(f.calls.length, 2 * (7 * W + 11 + W) + (2 * N + 1) + N, '候选多不得减少两轮调用')

    const rawDir = join(outDir, 'exhaustive')
    const raw = jsonlRows(join(rawDir, 'candidates.raw.jsonl'))
    const disp = jsonlRows(join(rawDir, 'candidates.dispositions.jsonl'))
    const rejected = jsonlRows(join(rawDir, 'candidates.rejected.jsonl'))
    const unanchored = jsonlRows(join(rawDir, 'candidates.unanchored.jsonl'))
    const stats = readJson(join(rawDir, 'exhaustive-stats.json'))
    const cand = stats.candidate as {
      total: number; kept: number; rejected: number; merged: number; unanchored: number; unknown: number
      rounds: Array<{ round: number; raw: number; kept: number }>
    }

    assert.ok(raw.length >= 1000, `raw 应 ≥1000 条（实际 ${raw.length}）`)
    assert.equal(disp.length, raw.length, 'raw 行数 === dispositions 行数')
    assert.equal(cand.total, raw.length, 'stats.total === raw 行数')
    assert.equal(cand.kept + cand.rejected + cand.merged + cand.unanchored + cand.unknown, cand.total, '各 disposition 科目之和 = raw')
    assert.equal(cand.rejected, rejected.length)
    assert.equal(cand.unanchored, unanchored.length)

    // 每条 raw 恰好一条 disposition（rawId 一一对应，无重复无遗漏）
    const rawIds = raw.map((x) => String(x.rawId))
    const dispIds = disp.map((x) => String(x.rawId))
    assert.equal(new Set(rawIds).size, raw.length, 'rawId 唯一')
    assert.deepEqual([...dispIds].sort(), [...rawIds].sort(), 'dispositions rawId 与 raw 一一对应')
    const byKind = new Map<string, number>()
    for (const d of disp) {
      const k = String(d.disposition)
      assert.ok(['kept', 'rejected_by_debate', 'duplicate', 'unanchored', 'unknown'].includes(k), `bad disposition ${k}`)
      byKind.set(k, (byKind.get(k) ?? 0) + 1)
    }
    assert.equal(byKind.get('kept') ?? 0, cand.kept)
    assert.equal(byKind.get('rejected_by_debate') ?? 0, cand.rejected)
    assert.equal(byKind.get('unanchored') ?? 0, cand.unanchored)
    // 1000 条输入候选都在 raw 里（summary 标记不丢）
    const batchRows = raw.filter((x) => String(x.summary).includes('批量候选'))
    assert.ok(batchRows.length >= 1000, `1000 条批量候选应全部入账（实际 ${batchRows.length}）`)
    for (let i = 0; i < 1000; i += 100) {
      assert.ok(raw.some((x) => String(x.summary).includes(`批量候选 ${String(i).padStart(4, '0')}`)), `缺候选 ${i}`)
    }
    // 每轮保留：round 1 拥有全部候选；raw 每行带 round 1/2
    assert.equal(cand.rounds.length, 2)
    assert.ok(cand.rounds[0]!.raw >= 1000, `round-01 raw 应 ≥1000（实际 ${cand.rounds[0]!.raw}）`)
    assert.equal(cand.rounds.reduce((s, r) => s + r.raw, 0), cand.total, '逐轮 raw 合计 = total')
    for (const row of raw) {
      assert.ok(row.round === 1 || row.round === 2)
      assert.ok(typeof row.rawId === 'string' && row.rawId.startsWith('raw-'))
      assert.ok(typeof row.path === 'string' && row.path.length > 0)
      assert.ok(typeof row.origin === 'string' && row.origin.length > 0)
      assert.ok(typeof row.pass === 'string' && row.pass.length > 0)
    }
    assert.ok(existsSync(join(rawDir, 'round-01.jsonl')))
    assert.ok(existsSync(join(rawDir, 'round-02.jsonl')))
    const round1 = jsonlRows(join(rawDir, 'round-01.jsonl'))
    assert.equal(round1.length, cand.rounds[0]!.raw, 'round-01.jsonl 行数 = round 1 raw')
    assert.equal(round1.filter((x) => x.blockId === block.blockId).length >= 1000, true)
    // review.json 只带摘要（不塞 2000+ 条 raw）；摘要素与 raw 总数对平
    const review = readJson(join(outDir, 'review.json'))
    const summary = review.exhaustive as Record<string, unknown>
    assert.ok(summary && typeof summary === 'object', 'review.json 应带 exhaustive 摘要')
    assert.equal(summary.rawCandidates, raw.length, 'review.summary.rawCandidates === raw.jsonl 行数')
    assert.equal(summary.rounds, 2)
    assert.equal(Array.isArray(review.comments), true)
    assert.ok(JSON.stringify(review).length < 500_000, 'review.json 不应塞入 large raw 候选')
  } finally {
    try { rmSync(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }) } catch { /* ignore */ }
  }
})

// ================================================================ 6) runbook 内 context chunk 落盘

test('exhaustive runReview 小 contextWindow：落盘 exhaustive-chunks.json、每 block 至少 1 chunk、stats.context.chunks 一致', async () => {
  const outDir = tmpOut('chunk')
  // 8 章 × 2 段 × 400 字：小窗口下必须多块
  const bm = chunkBook()
  const f = fakeLlm()
  try {
    await runReviewFromBookMap(bm, {
      outDir, llm: f.llm, baseUrl: 'http://127.0.0.1:1', model: 'mock', asOf: '2026-12-18',
      exhaustive: true, contextWindow: 1024,
    })
    const manifestPath = join(outDir, 'exhaustive-chunks.json')
    assert.ok(existsSync(manifestPath), '应落盘 outDir/exhaustive-chunks.json')
    assert.ok(existsSync(join(outDir, 'exhaustive', 'exhaustive-chunks.json')), '应同时落盘 exhaustive/exhaustive-chunks.json')
    const manifest = readJson(manifestPath)
    const chunks = manifest.chunks as Array<{ chunkId: string; blockIds: string[]; chars: number; requestTokenEstimate?: number }>
    assert.ok(chunks.length >= 2, `小 contextWindow 应 ≥2 chunks（实际 ${chunks.length}）`)
    const all = new Set(bm.blocks.map((b) => b.blockId))
    const inChunks = new Set<string>()
    for (const c of chunks) {
      assert.ok(c.blockIds.length > 0)
      for (const id of c.blockIds) inChunks.add(id)
    }
    assert.deepEqual([...inChunks].sort(), [...all].sort(), '每个 blockId 至少 1 个 chunk，无丢块')
    const stats = readJson(join(outDir, 'exhaustive', 'exhaustive-stats.json'))
    const ctx = stats.context as { contextWindow: number; chunks: number; anyOverflow: boolean }
    assert.equal(ctx.contextWindow, 1024)
    assert.equal(ctx.chunks, chunks.length)
    assert.equal(ctx.anyOverflow, false)
    const rt = readJson(join(outDir, 'runtime.json'))
    assert.equal(rt.contextWindow, 1024)
    // 每轮都覆盖全部块：coverage 两个 round 的 blocksWithCoverage == blocks
    const coverage = stats.coverage as { perRound: Array<{ blocks: number; blocksWithCoverage: number; blocksWithPass4: number }> }
    for (const p of coverage.perRound) {
      assert.equal(p.blocksWithCoverage, p.blocks)
      assert.equal(p.blocksWithPass4, p.blocks)
    }
    // 所有块的原文都出现在通道请求里（每块至少出现在一个 chunk，channels exhaustive 下会发送）
    const channelPrompts = f.calls.filter((c) => c.task === 'CHANNEL').map((c) => c.prompt).join('\n')
    for (const b of bm.blocks) {
      if (b.type === 'heading') continue
      assert.ok(channelPrompts.includes(b.text), `块 ${b.blockId} 原文未进入任何通道请求`)
    }
  } finally {
    try { rmSync(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }) } catch { /* ignore */ }
  }
})

// ================================================================ 7) EX-06 语义探针（v2.2 §4.4）

test('LLM 语义探针：每轮每窗 6 问（D-114 增 q6 篇法）；probe.jsonl/unknowns.jsonl/stats/review 同源对账', async () => {
  const outDir = tmpOut('semantic')
  const { bm } = T0
  const windows = sliceWindows(bm)
  const W = windows.length
  const N = bm.chapters.length
  let probeCount = 0
  const f = fakeLlm({
    probe: (prompt) => {
      probeCount += 1
      const r = Number(/第 (\d+) 轮/.exec(prompt)?.[1] ?? 1)
      const scope = /当前范围：([^，]+)，/.exec(prompt)?.[1] ?? ''
      // 第一轮的第一窗给出一个未决项；其余全部确认（带 reason）
      if (scope === 'ch01-w01' && r === 1) {
        return {
          questions: PROBE_QUESTIONS.map((q, i) => ({ id: `q${i + 1}`, answer: q })),
          confirmed_no_issue: false,
          reason: '存在未决项',
          unknowns: [
            { scope: 'ch01-w01', round: 1, question: 'q2', quote: bm.blocks[1]!.text, reason: '隐性遗漏证据不足，待核' },
          ],
        }
      }
      return {
        questions: PROBE_QUESTIONS.map((q, i) => ({ id: `q${i + 1}`, answer: `确认：${q}` })),
        confirmed_no_issue: true,
        reason: '5 确认全覆盖',
        unknowns: [],
      }
    },
  })
  try {
    const r = await runReviewFromBookMap(bm, {
      outDir, llm: f.llm, baseUrl: 'http://127.0.0.1:1', model: 'mock', asOf: '2026-12-18',
      exhaustive: true,
    })
    // 每轮每窗一次探针次：共 2W 次
    const probes = f.calls.filter((c) => c.task === 'PROBE')
    assert.equal(probes.length, 2 * W, `探针 2 轮 × W 窗 = 2W（实际 ${probes.length}）`)
    for (const c of probes) {
      for (const q of PROBE_QUESTIONS) assert.ok(c.prompt.includes(q), `PROBE prompt 缺第 5 问之一：${q}`)
      assert.ok(c.prompt.includes('TASK: PROBE'))
      assert.ok(c.prompt.includes('confirmed_no_issue'))
    }
    // 调用账：probe 也计入 baseCalls（实际 HTTP 计入）
    assert.equal(f.calls.length, 2 * (7 * W + 11 + W) + (2 * N + 1) + N)
    // 探针逐窗检查点（probe 与 r1/r2 分开）
    const keys = checkpointKeys(outDir)
    for (const w of windows) {
      for (const round of [1, 2]) assert.ok(keys.includes(`S4/probe/${w.windowId}/r${round}`), `缺探针检查点 S4/probe/${w.windowId}/r${round}`)
    }
    // probe.jsonl 5 问回答与 confirmed/unknowns；本 window 的人工回读逐项 const 一致
    const exDir = join(outDir, 'exhaustive')
    const probeRows = jsonlRows(join(exDir, 'probe.jsonl'))
    assert.equal(probeRows.length, 2 * W, 'probe.jsonl 应有每轮每窗一行')
    assert.ok(probeRows.every((r) => Array.isArray(r.questions) && r.questions.length === PROBE_QUESTIONS.length))
    assert.ok(probeRows.every((r) => typeof r.confirmed_no_issue === 'boolean' && typeof r.reason === 'string'))
    const unkRows = probeRows.flatMap((r) => r.unknowns as Array<Record<string, unknown>>)
    assert.equal(unkRows.length, 1, '至少 4 条 confirmed；1 条语义 unknown')
    assert.equal(unkRows[0]!.scope, 'ch01-w01')
    assert.equal(unkRows[0]!.round, 1)
    assert.equal(unkRows[0]!.kind, 'semantic_probe')
    assert.equal(unkRows[0]!.question, 'q2')
    assert.ok(String(unkRows[0]!.detail).includes('待核'))
    const unknownsRows = jsonlRows(join(exDir, 'unknowns.jsonl'))
    assert.ok(unknownsRows.some((r) => r.kind === 'semantic_probe' && r.scope === 'ch01-w01' && r.round === 1), '语义 unknown 必须进入 unknowns.jsonl')
    assert.equal(unknownsRows.filter((r) => r.kind === 'semantic_probe').length, 1)

    const stats = readJson(join(exDir, 'exhaustive-stats.json'))
    const stProbe = stats.probe as Record<string, unknown>
    assert.equal(stProbe.questions, PROBE_QUESTIONS.length)
    assert.equal(stProbe.probes, 2 * W)
    assert.equal(stProbe.answered, 2 * W)
    assert.equal(stProbe.confirmedNoIssue, 2 * W - 1)
    assert.equal(stProbe.unknowns, 1)
    assert.equal(stProbe.failed, 0)
    assert.equal(stats.unknowns, 1)
    // review.json 摘要只带探针计数，不含大 JSON
    const review = readJson(join(outDir, 'review.json'))
    const sum = review.exhaustive as Record<string, unknown>
    assert.equal(sum.unknowns, 1)
    assert.deepEqual(sum.probe, { probes: 2 * W, confirmedNoIssue: 2 * W - 1, unknowns: 1, failed: 0 })
    assert.equal(r.exhaustive?.unknowns, 1)
  } finally {
    try { rmSync(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }) } catch { /* ignore */ }
  }
})

test('语义探针失败不被当作无问题：记 unknown、不落 checkpoint，resume 只补探针', async () => {
  const outDir = tmpOut('probe-fail')
  const { bm } = T0
  const windows = sliceWindows(bm)
  let failOnce = true
  let failedCalls = 0
  const f = fakeLlm({
    probe: (prompt) => {
      if (failOnce && prompt.includes('当前范围：ch01-w01，第 1 轮')) {
        failedCalls += 1
        throw new Error('mock probe transient error')
      }
      return {
        questions: PROBE_QUESTIONS.map((q, i) => ({ id: `q${i + 1}`, answer: q })),
        confirmed_no_issue: true,
        reason: '探针成功',
        unknowns: [],
      }
    },
  })
  try {
    await runReviewFromBookMap(bm, {
      outDir, llm: f.llm, baseUrl: 'http://127.0.0.1:1', model: 'mock', asOf: '2026-12-18',
      exhaustive: true, exhaustiveRounds: { reviewRounds: 1 },
    })
    assert.equal(failedCalls, 2, '一次探针 + 1 次重试')
    const keys = checkpointKeys(outDir)
    assert.equal(keys.includes(`S4/probe/${windows[0]!.windowId}/r1`), false, '失败探针不得落 checkpoint')
    const stats = readJson(join(outDir, 'exhaustive', 'exhaustive-stats.json'))
    const stProbe = stats.probe as Record<string, unknown>
    assert.equal(stProbe.failed, 1)
    assert.equal(stProbe.unknowns, 1)
    assert.equal(stats.unknowns, 1)
    const unknownRows = jsonlRows(join(outDir, 'exhaustive', 'unknowns.jsonl'))
    assert.ok(unknownRows.some((u) => u.kind === 'probe_failed' && u.scope === windows[0]!.windowId), '失败探针必须为 probe_failed unknown')
    const probeRows = jsonlRows(join(outDir, 'exhaustive', 'probe.jsonl'))
    assert.ok(probeRows.some((p) => p.ok === false && p.error === 'mock probe transient error'))
    // 已跑完的 probe 已落点；失败时补齐 remaining 不存在的轮次（仅 1 轮，故 F2 只补 probe）
    failOnce = false
    const f2 = fakeLlm()
    await runReviewFromBookMap(bm, {
      outDir, resume: true, llm: f2.llm, baseUrl: 'http://127.0.0.1:1', model: 'mock', asOf: '2026-12-18',
      exhaustive: true, exhaustiveRounds: { reviewRounds: 1 },
    })
    assert.equal(f2.calls.length, 1, '其余探针命中 checkpoint，resume 只补失败的探针')
    assert.equal(f2.calls[0]!.task, 'PROBE')
    const stats2 = readJson(join(outDir, 'exhaustive', 'exhaustive-stats.json'))
    assert.equal((stats2.probe as Record<string, unknown>).failed, 0)
    assert.equal(stats2.unknowns, 0)
  } finally {
    try { rmSync(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }) } catch { /* ignore */ }
  }
})
