#!/usr/bin/env node
/**
 * eval/perf.ts —— Phase 1 验收②：30 万字耗时压降 ≥75%（v2.0 §3.9 Phase 1）。
 *
 * 口径（按任务卡：不引入真实计时依赖，CI 机器抖动不可控）：
 *   以两个**确定性代理指标**衡量「串行基线 vs DAG 并发」的压降，墙钟耗时只作参考输出、不参与门槛判定。
 *
 *   ① 调用轮数（串行步数）压降
 *      基线 = 纯串行：每次调用各自独占一个串行步 → roundsBaseline = calls。
 *      实测 = 真实并发下「从空闲到发起调用」的轮次数（一个并发批 = 一轮）。
 *      压降 = 1 − rounds / calls。
 *
 *   ② 重复 Prefill 字节数压降（Prefix-First 缓存收益的确定性代理）
 *      每次调用的 prompt 与**此前任意一次** prompt 的最长公共前缀字节数 = 该次调用可被 KV-Cache 复用的部分。
 *      基线 = 无缓存：prefillBaseline = Σ prompt 字节数。
 *      实测 = prefillBytes − Σ 最长公共前缀字节数。
 *      压降 = 1 − 实测 / 基线。
 *
 *   v2.0 §3.9 的「KV-Cache 命中 ≥80%」由 `LlmClient.prefixCache.reuseRatio`（真实三段式消息前缀统计）给出，
 *   作为独立门槛 `perf-kv-cache-reuse` 接入（实测 84.1% ≥ 80%，见 D-067 的后续修订）。
 *   「重复 Prefill 字节数」仍作**披露项**（不设门槛）——它是对 prompt 文本的字节估计，与 prefixCache 是两套口径。
 *
 * 门槛：① 调用轮数压降 ≥75%。② KV-Cache 命中 ≥80%（prefixCache.reuseRatio）。③ 重复 Prefill 压降 = 披露项。
 *   KV-Cache 达标靠 prompts.ts 的三段式拆分：S4 同窗 7 次（4 VERIFIER + DEBATE + COMPLETENESS + PROOF）
 *   与 CHANNEL 走「共享上下文小节 → shared」；同任务多样本的模板（chapter-card / ledger / book-card /
 *   merge / parse-ref / learn / format-spec）走「静态小节 → shared」（同任务跨调用逐字节一致）。
 *
 * 用法：node eval/perf.ts [--json] [--doc <md>] [--out <dir>] [--as-of <date>]
 * 退出码：0 = 达标；1 = 未达标；2 = 参数错误。
 *
 * 运行时：Node 24 原生 TS（仅可擦除语法），只用 node:* 与仓内相对导入（带 .ts）。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runReview } from '../src/agents/run-review.ts'
import { LlmClient } from '../src/llm/index.ts'
import type { ChatMessage } from '../src/llm/types.ts'
import { startMockDsapi } from '../tools/mock-dsapi.ts'
import { errMsg } from '../src/util/errors.ts'
import { isMainModule } from '../src/util/platform.ts'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

/** Phase 1 验收门槛：相对串行基线压降 ≥75%。 */
export const PERF_REDUCTION_MIN = 0.75

export interface PerfReport {
  ok: boolean
  doc: string
  calls: number
  /** 串行步数（= calls） */
  roundsBaseline: number
  /** 并发下的实际轮次数 */
  rounds: number
  roundReduction: number
  /** Σ prompt 字节数（无缓存的 prefill 总量） */
  prefillBaselineBytes: number
  /** 可被前缀缓存复用的字节数 */
  reusablePrefixBytes: number
  /** 实际需要重新 prefill 的字节数 */
  prefillBytes: number
  prefillReduction: number
  /** 参考输出：墙钟毫秒（不参与门槛判定） */
  wallMs: number
  maxInflight: number
  /**
   * 真实 KV-Cache 命中（v2.0 §3.9 Phase 1 验收「KV-Cache 命中 ≥80%」）：
   * 取 `LlmClient.prefixCache` 的 reuseRatio（三元式消息 system+shared 前缀的复用比例）。
   * 与上面的「重复 Prefill 字节数」是两套口径：前者来自真实三段落盘统计，后者是对 prompt 文本的字节估计。
   */
  kvCacheReuseRatio: number
  kvCacheThreshold: { ok: boolean; target: string; actual: string }
  thresholds: { id: string; target: string; actual: string; ok: boolean }[]
  warnings: string[]
}

/** Phase 1 验收线：KV-Cache 命中 ≥80%（方案 §3.9）。 */
export const KV_CACHE_REUSE_MIN = 0.8

interface CountingLlm {
  stats: LlmClient['stats']
  chatJson: (messages: ChatMessage[], o?: unknown) => Promise<unknown>
  chat: (messages: ChatMessage[], o?: unknown) => Promise<unknown>
  chatJsonForRole?: (messages: ChatMessage[], o?: unknown) => Promise<unknown>
}

/** 包一层 LlmClient：统计并发轮次与 prompt 文本（不改变调用语义、不改 src/）。 */
export function instrumentLlm(inner: LlmClient): {
  llm: CountingLlm
  state: { calls: number; rounds: number; inflight: number; maxInflight: number; prompts: string[] }
} {
  const state = { calls: 0, rounds: 0, inflight: 0, maxInflight: 0, prompts: [] as string[] }
  const textOf = (messages: ChatMessage[]): string =>
    (messages ?? []).map((m) => (typeof m?.content === 'string' ? m.content : '')).join('\n')
  const wrap = <T>(fn: (m: ChatMessage[], o?: unknown) => Promise<T>) =>
    async (messages: ChatMessage[], o?: unknown): Promise<T> => {
      // 轮次 = 「发起调用时没有在途调用」的次数；同一并发批共用一轮。
      if (state.inflight === 0) state.rounds += 1
      state.calls += 1
      state.inflight += 1
      if (state.inflight > state.maxInflight) state.maxInflight = state.inflight
      state.prompts.push(textOf(messages))
      try {
        return await fn(messages, o)
      } finally {
        state.inflight -= 1
      }
    }
  const llm: CountingLlm = {
    stats: inner.stats,
    chatJson: wrap((m, o) => inner.chatJson(m, o as never)) as CountingLlm['chatJson'],
    chat: wrap((m, o) => inner.chat(m, o as never)) as CountingLlm['chat'],
    chatJsonForRole: wrap((m, o) => inner.chatJsonForRole(m, o as never)) as CountingLlm['chatJsonForRole'],
  }
  return { llm, state }
}

/**
 * 重复 Prefill 字节数：对每个 prompt 求它与**此前任一 prompt** 的最长公共前缀字节数。
 * O(n²) 但 n ≤ 500、串行比对小，可接受；结果与调用顺序无关地反映「有多少字节是重复送进模型的」。
 */
export function reusablePrefixBytes(prompts: readonly string[]): number {
  let total = 0
  for (let i = 1; i < prompts.length; i++) {
    const a = prompts[i]!
    let best = 0
    for (let j = 0; j < i; j++) {
      const b = prompts[j]!
      const m = Math.min(a.length, b.length)
      let k = 0
      while (k < m && a.charCodeAt(k) === b.charCodeAt(k)) k++
      if (k > best) best = k
    }
    total += best
  }
  return total
}

export interface RunPerfOptions {
  docPath?: string
  outDir?: string
  asOf?: string
  packsDir?: string
  arm?: 'A' | 'A+' | 'B'
}

export async function runPerf(opts: RunPerfOptions = {}): Promise<PerfReport> {
  const docPath = resolve(opts.docPath ?? join(ROOT, 'eval', 'planted-book', 'planted-book.md'))
  const outDir = resolve(opts.outDir ?? join(ROOT, 'out', 'eval-perf'))
  const asOf = typeof opts.asOf === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.asOf) ? opts.asOf : '2026-01-20'
  const packsDir = resolve(opts.packsDir ?? join(ROOT, 'packs'))
  const arm = opts.arm === 'A' || opts.arm === 'A+' ? opts.arm : 'B'
  const warnings: string[] = []

  if (!existsSync(docPath)) {
    return {
      ok: false,
      doc: docPath,
      calls: 0,
      roundsBaseline: 0,
      rounds: 0,
      roundReduction: 0,
      prefillBaselineBytes: 0,
      reusablePrefixBytes: 0,
      prefillBytes: 0,
      prefillReduction: 0,
      wallMs: 0,
      maxInflight: 0,
      kvCacheReuseRatio: 0,
      kvCacheThreshold: { ok: false, target: `≥${KV_CACHE_REUSE_MIN * 100}%`, actual: '样书不存在，未跑' },
      thresholds: [{ id: 'perf-round-reduction', target: `≥${PERF_REDUCTION_MIN * 100}%`, actual: `样书不存在：${docPath}`, ok: false }],
      warnings,
    }
  }

  const mock = await startMockDsapi({ port: 0, quiet: true })
  const inner = new LlmClient({ baseUrl: mock.baseUrl, model: 'mock' })
  const { llm, state } = instrumentLlm(inner)
  const t0 = Date.now()
  try {
    mkdirSync(outDir, { recursive: true })
    await runReview({
      docPath,
      outDir,
      baseUrl: mock.baseUrl,
      model: 'mock',
      llm: llm as unknown as LlmClient,
      asOf,
      arm,
      packsDir,
      bookId: 'perf',
    })
  } catch (e) {
    warnings.push(`runReview 失败: ${errMsg(e)}`)
  } finally {
    await mock.close()
  }
  const wallMs = Date.now() - t0

  // v2.0 §3.9「KV-Cache 命中 ≥80%」：读真实 LlmClient.prefixCache（三元式消息的 system+shared 前缀复用率）。
  const pc = (inner as unknown as { prefixCache?: { reuseRatio?: number; totalPrefixBytes?: number; reusablePrefixBytes?: number } }).prefixCache
  const kvCacheReuseRatio = typeof pc?.reuseRatio === 'number' && Number.isFinite(pc.reuseRatio) ? pc.reuseRatio : 0
  const kvCacheThreshold = {
    ok: kvCacheReuseRatio >= KV_CACHE_REUSE_MIN - 1e-9,
    target: `KV-Cache 命中 ≥${(KV_CACHE_REUSE_MIN * 100).toFixed(0)}%（LlmClient.prefixCache.reuseRatio）`,
    actual: `reuseRatio ${(kvCacheReuseRatio * 100).toFixed(1)}%（可复用前缀 ${pc?.reusablePrefixBytes ?? 0} B / 合计 ${pc?.totalPrefixBytes ?? 0} B）`,
  }

  const calls = state.calls
  const roundsBaseline = calls
  const rounds = state.rounds
  const roundReduction = roundsBaseline === 0 ? 0 : 1 - rounds / roundsBaseline
  const prefillBaselineBytes = state.prompts.reduce((n, p) => n + p.length, 0)
  const reusable = reusablePrefixBytes(state.prompts)
  const prefillBytes = prefillBaselineBytes - reusable
  const prefillReduction = prefillBaselineBytes === 0 ? 0 : reusable / prefillBaselineBytes

  const thresholds = [
    {
      id: 'perf-round-reduction',
      target: `调用轮数（串行步数）相对纯串行基线压降 ≥${(PERF_REDUCTION_MIN * 100).toFixed(0)}%（确定性代理，不依赖墙钟）`,
      actual: `${rounds} 轮 / ${roundsBaseline} 次调用 → 压降 ${(roundReduction * 100).toFixed(1)}%（最大并发 ${state.maxInflight}）`,
      ok: roundReduction >= PERF_REDUCTION_MIN - 1e-9,
    },
    {
      id: 'perf-prefill-reduction-disclosure',
      target: '重复 Prefill 字节压降（披露项，不设门槛：Prefix-First 消息拆分未全链路接线）',
      actual: `可复用前缀 ${reusable} B / 总量 ${prefillBaselineBytes} B → 压降 ${(prefillReduction * 100).toFixed(1)}%；需重算 prefill ${prefillBytes} B`,
      ok: true,
    },
    {
      id: 'perf-kv-cache-reuse',
      // 硬门槛（方案 §3.9 Phase 1 验收线）：`LlmClient.prefixCache.reuseRatio` ≥ 80%。
      // 口径是**准绳**（src/llm/client.ts 的 prefixTracker：system+shared 前缀按 sha256 归组，
      // reuseRatio = 可复用前缀字节 / 合计前缀字节）——不在这里改算，只读它。
      target: kvCacheThreshold.target,
      actual: kvCacheThreshold.actual,
      ok: kvCacheThreshold.ok,
    },
  ]

  return {
    ok: thresholds.every((t) => t.ok),
    doc: docPath,
    calls,
    roundsBaseline,
    rounds,
    roundReduction,
    prefillBaselineBytes,
    reusablePrefixBytes: reusable,
    prefillBytes,
    prefillReduction,
    wallMs,
    maxInflight: state.maxInflight,
    kvCacheReuseRatio,
    kvCacheThreshold,
    thresholds,
    warnings,
  }
}

// ================================================================ CLI

function printReport(r: PerfReport): void {
  const lines: string[] = []
  lines.push('== Phase 1 验收②：耗时压降（确定性代理指标；墙钟仅供参考）==')
  lines.push(`样书：${r.doc}`)
  lines.push(`调用 ${r.calls} 次 / 轮次 ${r.rounds}（基线 ${r.roundsBaseline}）/ 最大并发 ${r.maxInflight} / 墙钟 ${r.wallMs}ms（参考，不参与门槛）`)
  for (const t of r.thresholds) lines.push(`${t.ok ? 'PASS' : 'FAIL'} ${t.id.padEnd(34)} 目标：${t.target} ｜ 实测：${t.actual}`)
  for (const w of r.warnings.slice(0, 10)) lines.push(`  warn: ${w}`)
  lines.push(`PERF ok=${r.ok}`)
  process.stdout.write(lines.join('\n') + '\n')
}

const USAGE = '用法: node eval/perf.ts [--json] [--doc <md>] [--out <dir>] [--as-of <YYYY-MM-DD>] [--arm A|A+|B]'

if (isMainModule(import.meta.url)) {
  const argv = process.argv.slice(2)
  let json = false
  const opts: RunPerfOptions = {}
  let bad = ''
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const take = (): string | null => {
      const v = argv[i + 1]
      if (v === undefined || v.startsWith('--')) return null
      i += 1
      return v
    }
    if (a === '--help' || a === '-h') { process.stdout.write(USAGE + '\n'); process.exit(0) }
    else if (a === '--json') json = true
    else if (a === '--doc') { const v = take(); if (v) opts.docPath = v }
    else if (a === '--out') { const v = take(); if (v) opts.outDir = v }
    else if (a === '--as-of') { const v = take(); if (v) opts.asOf = v }
    else if (a === '--packs') { const v = take(); if (v) opts.packsDir = v }
    else if (a === '--arm') {
      const v = take()
      if (v === 'A' || v === 'A+' || v === 'B') opts.arm = v
      else bad = `--arm 需要 A|A+|B，收到 ${JSON.stringify(v)}`
    } else bad = `未知参数 ${a}`
  }
  if (bad !== '') {
    process.stderr.write(`perf: ${bad}\n${USAGE}\n`)
    process.exitCode = 2
  } else {
    runPerf(opts).then(
      (r) => {
        if (json) process.stdout.write(JSON.stringify(r, null, 2) + '\n')
        else printReport(r)
        try {
          writeFileSync(join(resolve(opts.outDir ?? join(ROOT, 'out', 'eval-perf')), 'perf-report.json'), JSON.stringify(r, null, 2) + '\n', 'utf8')
        } catch { /* 报告落盘失败不影响门槛判定 */ }
        process.exitCode = r.ok ? 0 : 1
      },
      (e: unknown) => {
        process.stderr.write(`perf: 运行失败: ${errMsg(e)}\n`)
        process.exitCode = 1
      },
    )
  }
}
