#!/usr/bin/env node
/**
 * eval/scale.ts —— 30 万字规模实测（STATUS 已知缺口 #2；方案 §3 基准 328 次 @ 12 章 / 40 窗）。
 *
 * 做什么：
 *   1) **确定性**生成一份 ≥300,000 字的合成样书（运行时写到 out/eval-scale/scale-book.md；out/ 已 gitignore，
 *      **不入库**）。生成法 = 12 章固定模板扩写（术语 × 句式模板 × 章/条序号，纯确定性，两次生成逐字节相同），
 *      第 12 章末尾附 planted-book 的 6 条真实错字 / 体例探针（R-TYPO-PAIR / R-SPACE-REDUNDANT / R-NUM-THOUSAND 命中）。
 *   2) 对这份 30 万字书稿跑 `runReview(arm B)`（本地 mock 端点 `tools/mock-dsapi.ts`，0 外联），
 *      自己写一个**最小统计包装**（不 import eval/perf.ts —— 那份归 task-73 在改），数：
 *        字数 chars / 章数 N / 窗数 W / calls / rounds / roundReduction / maxInflight / wallMs /
 *        重复 Prefill 字节压降。
 *   3) `--json` 机读；`--mode analytic` 走「解析式」口径（见下）。**不设门槛**：退出码恒 0（参数错 2 / 运行崩 1），
 *      压降达到 ≥75% 时输出 `ok=true`（如实披露，不作门禁）。
 *
 * ── 口径（与 eval/perf.ts 同口径，便于对照）────────────────────────────────────────────────────
 *   calls          = 统计包装记录到的 LLM 逻辑调用数（chatJson / chat / chatJsonForRole 各计 1）
 *   roundsBaseline = 纯串行基线 = calls（每次调用各自独占一个串行步）
 *   rounds         = 真实并发下「发起调用时无在途调用」的次数（一个并发批 = 一轮；inflight===0 → rounds+1）
 *   roundReduction = 1 − rounds / calls
 *   prefill*       = 每个 prompt 与**此前任一 prompt** 的公共前缀字节数 = KV-Cache 可复用部分（UTF-16 code unit，
 *                    与 perf 的「字节」口径一致；naive O(n²) 但 n ≤ 500，实测 <100ms）
 *   maxInflight    = 同时在途的最大调用数（run-review 的 STAGE_CONCURRENCY = 6 × 每窗 4 路并发 → 实测 24）
 *   wallMs         = 墙钟（仅参考，不参与任何判定）
 *
 * ── 两种模式 ──────────────────────────────────────────────────────────────────────────────────
 *   run（默认）  ：整本 12 章 / 40 窗全量 arm B 真跑（mock，默认**不带 K 包**；`--packs` 可开启），实测 calls / rounds。
 *   analytic     ：解析式压测 —— 用 `sliceWindows(bm).length` 得 W、`bm.chapters.length` 得 N，
 *                  calls = **3N + 7W + 12**（run-review.ts 文件头的 arm B 口径：
 *                            S2 章卡 N + 书卡 1 + 台账 N = 2N+1；S4 每窗 7 次 = 7W；S5 章级归并 N；S6 通道 11）
 *                  rounds 估算（并发度 6，阶段内 mapBounded 的批次数）：
 *                            ceil(N/6) [S2 章卡] + 1 [书卡] + ceil(N/6) [台账] + ceil(W/6) [S4] + ceil(N/6) [S5] + 1 [S6]
 *                            = 3·ceil(N/6) + ceil(W/6) + 2
 *                  （实测 rounds 通常**小于**该上界：阶段切换时 inflight 未回 0，两段并作一轮）
 *                  再用 mock **抽样校准**：只对第 1 章（`chapterIds:['ch01']`）跑一遍 arm B，核对
 *                  「抽样 calls == 3·1 + 7·w1 + 12」与抽样实测 rounds，其余如实披露为「解析估算」。
 *   30 万字带 K 包的性能：D-066 已把 `buildChapterAffairs`（src/agents/affairs.ts）由逐条
 *   `chapterText.includes(k)` 字面扫描改为倒排索引。2026-12-31 复测：`--packs --mode run` 整套
 *  12 章 × 40 窗 × 328 次 mock 调用墙钟 **17.5s**；`buildChapterAffairs` 在 `packs-prod`（76,604+45,133 条）
 *   上为 **4.4s**。`--packs` 因此可开启带包真跑。**K 层 0 次 LLM 调用、不影响 calls/rounds 口径。**
 *
 * 用法：node eval/scale.ts [--json] [--out <dir>] [--mode run|analytic] [--packs] [--as-of <YYYY-MM-DD>]
 *       [--sample-chapters N]  （analytic 模式的抽样校准章数，默认 1；0 = 不抽样）
 * 退出码：0 = 跑完（不设门槛）；1 = 运行失败；2 = 参数错误。
 *
 * 运行时：Node 24 原生 TS（仅可擦除语法），只用 node:* 与仓内相对导入（带 .ts）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseDocument } from '../src/doc/index.ts'
import { buildBookmap } from '../src/structure/bookmap.ts'
import { sliceWindows } from '../src/agents/windows.ts'
import { runReview } from '../src/agents/run-review.ts'
import { LlmClient } from '../src/llm/index.ts'
import type { ChatMessage } from '../src/llm/types.ts'
import { startMockDsapi } from '../tools/mock-dsapi.ts'
import { errMsg } from '../src/util/errors.ts'
import { isMainModule } from '../src/util/platform.ts'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

/** 规模口径下限：30 万字（方案 §3.9「30 万字耗时压降 ≥75%」的分母）。 */
export const SCALE_MIN_CHARS = 300_000
/** 方案 §3 基准的章数（12 章 / 40 窗 → 328 次）。 */
export const SCALE_CHAPTERS = 12
/** arm B 调用账公式的常量项（S2 书卡 1 + S6 通道 11）。 */
export const CALL_FORMULA_CONST = 12
/** 披露用目标（不设门槛）：轮数压降 ≥75%。 */
export const ROUND_REDUCTION_TARGET = 0.75
/** 阶段内并发度（src/agents/run-review.ts 的 STAGE_CONCURRENCY），解析式估算用。 */
export const ASSUMED_CONCURRENCY = 6

// ---------------------------------------------------------------- 确定性样书生成

const CN_NUM = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二'] as const

const TERMS = [
  '地方文献', '古籍保护', '文献价值', '资源建设', '文化传承', '信息组织',
  '知识组织', '学术研究', '公共文化服务', '数字化整理', '版本校勘', '著录规范',
] as const

type Frame = (a: string, b: string, c: string, k: number) => string

const FRAMES: readonly Frame[] = [
  (a, b, c, k) => `${a}与${b}的衔接，需要在${c}的框架内统筹（第 ${k} 号记录）。`,
  (a, b, c, k) => `就${a}而言，${b}的口径应与${c}保持一致（第 ${k} 号记录）。`,
  (a, b, c, k) => `${c}的规范化程度，直接影响${a}的效果（第 ${k} 号记录）。`,
  (a, b, c, k) => `实践部门普遍感到，${a}的难点在于与${b}的衔接（第 ${k} 号记录）。`,
  (a, b, c, k) => `从方法上看，${a}强调结合${b}的实际情况（第 ${k} 号记录）。`,
  (a, b, c, k) => `${a}提供了参照，而${b}给出了具体路径（第 ${k} 号记录）。`,
  (a, b, c, k) => `本章围绕${a}展开，兼及${b}与${c}的联系（第 ${k} 号记录）。`,
  (a, b, c, k) => `由此可见，${a}与${b}往往交织在一起（第 ${k} 号记录）。`,
  (a, b, c, k) => `需要强调的是，${a}同时关涉${b}与${c}两个层面（第 ${k} 号记录）。`,
  (a, b, c, k) => `在${a}方面，既要重视${b}的积累，也要关注${c}的更新（第 ${k} 号记录）。`,
  (a, b, c, k) => `有研究者指出，${a}与${b}之间的张力值得注意（第 ${k} 号记录）。`,
  (a, b, c, k) => `${a}是${b}的基础环节，也是衡量${c}的尺度（第 ${k} 号记录）。`,
]

/**
 * 第 12 章末尾的 6 条「校核抽检」探针 —— 逐字取自 eval/planted-book/expected.json 的 proofreading 组
 * （R-TYPO-PAIR ×4、R-SPACE-REDUNDANT ×1、R-SPACE-CJK-LATIN ×1、R-NUM-THOUSAND ×1）。
 * 让 30 万字样书带上**真实可判定的错**，编校层不是空跑。
 */
const PROBE_PARAGRAPHS: readonly string[] = [
  '本节做为全书的引言部分，重点说明整理工作的缘起与目标。',
  '既使在条件不具备的情况下，整理工作也应当按计划推进。',
  '读者迫不急待地翻阅这批新上架的地方文献。',
  '项目组一如即往地执行既定的质量控制流程。',
  '索引编制需要   耐心与细致。',
  '本次普查共登记地方文献128000件，并核对英文term与中文的混排格式。',
]

/** 各章目标字数（生成到 ≥ 该字数为止；8 章 ~23.5k + 4 章 ~30k → 全书 ≈31 万字 / 12 章 / 40 窗）。 */
const CHAPTER_TARGETS: readonly number[] = [23500, 23500, 23500, 23500, 23500, 23500, 23500, 23500, 30000, 30000, 30000, 30000]

export interface GeneratedBook {
  /** 完整 markdown 文本（= 写盘内容） */
  text: string
  /** 正文字数 = 全部块 text 的 UTF-16 长度之和（含标题块；与 bookmap 的 charCount 同口径） */
  chars: number
  /** 章数（# 一级标题数） */
  chapters: number
  /** 写盘字节的 sha256（hex，小写） */
  sha256: string
}

/** 一条工作记录段落：术语 a/b/c 与句式由（章号, 条号）的确定性整数派生（无随机数 / 无时间）。 */
function recordParagraph(ch: number, k: number): string {
  const s = ch * 131 + k
  const a = TERMS[s % TERMS.length]!
  const b = TERMS[(s * 5 + 3) % TERMS.length]!
  const c = TERMS[(s * 7 + 1) % TERMS.length]!
  const f1 = FRAMES[s % FRAMES.length]!
  const f2 = FRAMES[(s * 3 + 5) % FRAMES.length]!
  const f3 = FRAMES[(s * 5 + 2) % FRAMES.length]!
  return `第 ${k} 号工作记录（第${CN_NUM[ch - 1]}卷）：${f1(a, b, c, k)}${f2(b, c, a, k)}${f3(c, a, b, k)}`
}

/**
 * 确定性生成 ≥30 万字样书。**同输入（无输入）两次调用逐字节相同**：
 * 无随机数、无 Date、无 Math.random、无对象键序依赖；只用字符串拼接与整数取模。
 *
 * 结构：12 章 × （# 章标题 + 2 个 ## 二级标题 + 说明段 + N 条工作记录段落）；第 12 章末尾 + 1 个 ## 节 + 6 条探针。
 * 12 章由 CHAPTER_TARGETS 控制到 ≥30 万字（不足时在最后一章继续补记录段，直至达标）。
 */
export function generateScaleBook(): GeneratedBook {
  const parts: string[] = []
  let chars = 0
  const heading = (level: 1 | 2, text: string): void => {
    parts.push((level === 1 ? '# ' : '## ') + text)
    chars += text.length
  }
  const para = (text: string): void => {
    parts.push(text)
    chars += text.length
  }

  for (let ch = 1; ch <= SCALE_CHAPTERS; ch++) {
    heading(1, `第${CN_NUM[ch - 1]}章 地方文献整理工作记录之${CN_NUM[ch - 1]}`)
    heading(2, '一、本章说明')
    para(`本章为第${CN_NUM[ch - 1]}卷工作记录，收录本卷的登记条目与校核条目，供整理组逐条复核。`)
    heading(2, '二、工作记录条目')
    let len = 0
    let k = 0
    const target = CHAPTER_TARGETS[ch - 1] ?? 23500
    while (len < target) {
      k += 1
      const p = recordParagraph(ch, k)
      para(p)
      len += p.length
    }
  }

  // 兜底：万一模板调整后不足 30 万字 → 在最后一章继续补记录段（保持确定性：只依赖当前字数）
  if (chars < SCALE_MIN_CHARS) {
    let k = 500
    heading(2, '三、补录条目')
    while (chars < SCALE_MIN_CHARS) {
      k += 1
      para(recordParagraph(SCALE_CHAPTERS, k))
    }
  }

  // 第 12 章末尾的校核抽检（真实错字 / 体例探针）
  heading(2, '四、校核抽检')
  for (const p of PROBE_PARAGRAPHS) para(p)

  const text = parts.join('\n\n') + '\n'
  const sha256 = createHash('sha256').update(text, 'utf8').digest('hex')
  return { text, chars, chapters: SCALE_CHAPTERS, sha256 }
}

// ---------------------------------------------------------------- 最小统计包装（不 import eval/perf.ts）

export interface CountState {
  calls: number
  rounds: number
  inflight: number
  maxInflight: number
  prompts: string[]
}

function promptText(messages: ChatMessage[]): string {
  return (messages ?? []).map((m) => (typeof m?.content === 'string' ? m.content : '')).join('\n')
}

/**
 * 包一层 LlmClient：只统计（calls / rounds / inflight / prompts），**不改变调用语义**。
 * 轮次 = 「发起调用时 inflight === 0」的次数（同一并发批共用一轮）——与 eval/perf.ts 的 instrumentLlm 同口径，
 * 此处独立实现一份最小版本（不 import perf，避免与 task-73 的改动耦合）。
 */
export function wrapCountingLlm(inner: LlmClient): { llm: LlmClient; state: CountState } {
  const state: CountState = { calls: 0, rounds: 0, inflight: 0, maxInflight: 0, prompts: [] }
  const wrap = <T>(fn: (m: ChatMessage[], o?: unknown) => Promise<T>) =>
    async (messages: ChatMessage[], o?: unknown): Promise<T> => {
      if (state.inflight === 0) state.rounds += 1
      state.calls += 1
      state.inflight += 1
      if (state.inflight > state.maxInflight) state.maxInflight = state.inflight
      state.prompts.push(promptText(messages))
      try {
        return await fn(messages, o)
      } finally {
        state.inflight -= 1
      }
    }
  // 透传 LlmClient 的只读字段（stats / authFailed）与全部方法；未列出的成员用一个 Proxy 兜底。
  const llm = new Proxy(inner as unknown as Record<string | symbol, unknown>, {
    get(target, prop, receiver) {
      if (prop === 'chatJson') return wrap((m, o) => inner.chatJson(m, o as never))
      if (prop === 'chat') return wrap((m, o) => inner.chat(m, o as never))
      if (prop === 'chatJsonForRole') return wrap((m, o) => inner.chatJsonForRole(m, o as never))
      const v = Reflect.get(target, prop, receiver)
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v
    },
  }) as unknown as LlmClient
  return { llm, state }
}

/**
 * 重复 Prefill 可复用字节：对每个 prompt 求它与**此前任一 prompt** 的最长公共前缀长度（UTF-16 code unit）。
 * 与 eval/perf.ts 的 reusablePrefixBytes 同定义（独立实现；n ≤ 500 → 实测 < 100ms）。
 */
export function reusablePrefixUnits(prompts: readonly string[]): number {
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

// ---------------------------------------------------------------- 解析式（analytic）口径

/** arm B 调用账公式：`3N + 7W + 12`（run-review.ts 文件头；N = 章数，W = 窗数）。 */
export function callsFormula(N: number, W: number): number {
  return 3 * N + 7 * W + CALL_FORMULA_CONST
}

/**
 * 解析式轮次上界（并发度 = ASSUMED_CONCURRENCY = 6，阶段内按批次数）：
 *   S2 章卡 ceil(N/6) + 书卡 1 + 台账 ceil(N/6)
 *   S4 窗口 ceil(W/6)
 *   S5 章级归并 ceil(N/6)
 *   S6 全书通道 1
 *   ⇒ 3·ceil(N/6) + ceil(W/6) + 2
 * 实测 rounds 通常小于该上界（阶段切换时 inflight 未回 0 → 两段并入同一轮）。
 */
export function roundsModel(N: number, W: number, concurrency: number = ASSUMED_CONCURRENCY): number {
  const c = Math.max(1, Math.floor(concurrency))
  const ceilDiv = (x: number): number => (x <= 0 ? 0 : Math.ceil(x / c))
  return 3 * ceilDiv(N) + ceilDiv(W) + 2
}

// ---------------------------------------------------------------- 报告与运行

export interface ScaleReport {
  /** true = 轮数压降 ≥ ROUND_REDUCTION_TARGET（披露用，**不作门槛**；退出码恒 0） */
  ok: boolean
  mode: 'run' | 'analytic'
  /** 数字来源：measured = mock 真跑实测；analytic = 解析估算（calls 为公式，rounds 为并发度模型） */
  source: 'measured' | 'analytic'
  doc: string
  docSha256: string
  docBytes: number
  /** 正文字数（全书块 text 长度之和） */
  chars: number
  /** 章数 N */
  chapters: number
  /** 窗数 W = sliceWindows(bm).length */
  windows: number
  blocks: number
  /** 实测 / 估算的 LLM 逻辑调用数 */
  calls: number
  /** 公式值 3N + 7W + 12 */
  callsFormula: number
  callsMatchFormula: boolean
  /** 串行基线 = calls */
  roundsBaseline: number
  rounds: number
  roundReduction: number
  maxInflight: number
  /** Σ prompt 长度（UTF-16 code unit，同 perf 的「字节」口径） */
  prefillBaselineBytes: number
  reusablePrefixBytes: number
  prefillBytes: number
  prefillReduction: number
  /** 墙钟毫秒（参考，不参与判定） */
  wallMs: number
  /** 样书生成耗时（参考） */
  generateMs: number
  /** 解析 + bookmap + 切片耗时（参考） */
  measureMs: number
  /** analytic 模式：并发度模型估算（见 roundsModel）；run 模式为 null */
  analytic: {
    concurrency: number
    roundsEstimate: number
    roundReductionEstimate: number
    /** 抽样校准：只对前 sampleChapters 章跑 arm B 的实测数字 */
    sample: {
      chapters: number
      windows: number
      calls: number
      callsFormula: number
      callsMatchFormula: boolean
      rounds: number
      roundReduction: number
      maxInflight: number
      wallMs: number
    } | null
  } | null
  /** 带 K 包跑（--packs）？ */
  packs: boolean
  asOf: string
  thresholds: { id: string; target: string; actual: string; ok: boolean }[]
  warnings: string[]
  notes: string[]
}

export interface RunScaleOptions {
  outDir?: string
  mode?: 'run' | 'analytic'
  packs?: boolean
  asOf?: string
  /** analytic 抽样校准章数（默认 1；0 = 不抽样） */
  sampleChapters?: number
}

function sumBlockChars(bm: { blocks: { text: string }[] }): number {
  return (bm.blocks ?? []).reduce((n, b) => n + (typeof b.text === 'string' ? b.text.length : 0), 0)
}

export async function runScale(opts: RunScaleOptions = {}): Promise<ScaleReport> {
  const outDir = resolve(opts.outDir ?? join(ROOT, 'out', 'eval-scale'))
  const mode: 'run' | 'analytic' = opts.mode === 'analytic' ? 'analytic' : 'run'
  const asOf = typeof opts.asOf === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.asOf) ? opts.asOf : '2026-01-20'
  const withPacks = opts.packs === true
  const sampleChapters = typeof opts.sampleChapters === 'number' && Number.isFinite(opts.sampleChapters) ? Math.max(0, Math.floor(opts.sampleChapters)) : 1
  const warnings: string[] = []
  const notes: string[] = []

  mkdirSync(outDir, { recursive: true })
  const docPath = join(outDir, 'scale-book.md')

  // ---- 1) 生成确定性样书（写盘）
  const g0 = Date.now()
  const gen = generateScaleBook()
  writeFileSync(docPath, gen.text, 'utf8')
  const generateMs = Date.now() - g0
  const docSha256 = createHash('sha256').update(readFileSync(docPath)).digest('hex')
  if (docSha256 !== gen.sha256) warnings.push('写盘后 sha256 与生成值不一致（磁盘写入异常）')

  // ---- 2) 解析 + bookmap + 切片（0 次 LLM）
  const m0 = Date.now()
  const doc = await parseDocument(docPath)
  const bm = buildBookmap(doc, { bookId: 'eval-scale' })
  const windows = sliceWindows(bm)
  const measureMs = Date.now() - m0
  const chars = sumBlockChars(bm)
  const N = bm.chapters.length
  const W = windows.length
  const formula = callsFormula(N, W)

  const thresholds: ScaleReport['thresholds'] = [
    {
      id: 'scale-min-chars',
      target: `样书字数 ≥ ${SCALE_MIN_CHARS}`,
      actual: `${chars} 字（${N} 章 / ${W} 窗 / ${bm.blocks.length} 块）`,
      ok: chars >= SCALE_MIN_CHARS,
    },
  ]

  let calls = 0
  let rounds = 0
  let maxInflight = 0
  let wallMs = 0
  let prefillBaselineBytes = 0
  let reusable = 0
  let prefillBytes = 0
  let prefillReduction = 0
  let roundReduction = 0
  let source: 'measured' | 'analytic' = 'measured'
  let analytic: ScaleReport['analytic'] = null
  const callWarnings: string[] = []

  if (mode === 'run') {
    // ---- 3a) 整本 arm B 真跑（mock 端点）
    const mock = await startMockDsapi({ port: 0, quiet: true })
    const inner = new LlmClient({ baseUrl: mock.baseUrl, model: 'mock' })
    const { llm, state } = wrapCountingLlm(inner)
    const t0 = Date.now()
    try {
      const r = await runReview({
        docPath,
        outDir: join(outDir, 'run'),
        baseUrl: mock.baseUrl,
        model: 'mock',
        llm,
        arm: 'B',
        asOf,
        ...(withPacks ? { packsDir: join(ROOT, 'packs') } : {}),
        bookId: 'eval-scale',
      })
      callWarnings.push(...(r.warnings ?? []))
      if (r.calls?.hitCap) warnings.push(`调用账触顶 hitCap=true（hardCap=${r.calls.hardCap}）`)
    } catch (e) {
      warnings.push(`runReview 失败: ${errMsg(e)}`)
    } finally {
      await mock.close()
    }
    wallMs = Date.now() - t0
    calls = state.calls
    rounds = state.rounds
    maxInflight = state.maxInflight
    prefillBaselineBytes = state.prompts.reduce((n, p) => n + p.length, 0)
    reusable = reusablePrefixUnits(state.prompts)
    prefillBytes = prefillBaselineBytes - reusable
    prefillReduction = prefillBaselineBytes === 0 ? 0 : reusable / prefillBaselineBytes
    roundReduction = calls === 0 ? 0 : 1 - rounds / calls
    source = 'measured'
    if (withPacks) notes.push('带 K 包真跑（--packs）：buildChapterAffairs 倒排索引（D-066）后 30 万字整套 runReview 约 17.5s（2026-12-31 复测）。')
    else notes.push('未带 K 包（默认）：K 层 0 次 LLM、不影响 calls/rounds；带 --packs 可开启 D-066 倒排后的带包真跑（秒级）。')
  } else {
    // ---- 3b) 解析式：calls 用公式、rounds 用并发度 6 模型；再抽样校准
    source = 'analytic'
    calls = formula
    rounds = roundsModel(N, W)
    roundReduction = calls === 0 ? 0 : 1 - rounds / calls
    analytic = {
      concurrency: ASSUMED_CONCURRENCY,
      roundsEstimate: rounds,
      roundReductionEstimate: roundReduction,
      sample: null,
    }
    notes.push('解析式压测：calls = 3N + 7W + 12；rounds = 3·ceil(N/6) + ceil(W/6) + 2（并发度 6 的批次数上界）。实测 rounds 通常小于该上界。')
    if (sampleChapters > 0) {
      const scoped = bm.chapters.slice(0, sampleChapters).map((c) => c.chapterId)
      const wScoped = windows.filter((w) => scoped.includes(w.chapterId)).length
      const mock = await startMockDsapi({ port: 0, quiet: true })
      const inner = new LlmClient({ baseUrl: mock.baseUrl, model: 'mock' })
      const { llm, state } = wrapCountingLlm(inner)
      const t0 = Date.now()
      try {
        await runReview({
          docPath,
          outDir: join(outDir, 'sample'),
          baseUrl: mock.baseUrl,
          model: 'mock',
          llm,
          arm: 'B',
          asOf,
          bookId: 'eval-scale-sample',
          chapterIds: scoped,
        })
      } catch (e) {
        warnings.push(`抽样校准 runReview 失败: ${errMsg(e)}`)
      } finally {
        await mock.close()
      }
      const sampleWall = Date.now() - t0
      const sFormula = callsFormula(scoped.length, wScoped)
      analytic.sample = {
        chapters: scoped.length,
        windows: wScoped,
        calls: state.calls,
        callsFormula: sFormula,
        callsMatchFormula: state.calls === sFormula,
        rounds: state.rounds,
        roundReduction: state.calls === 0 ? 0 : 1 - state.rounds / state.calls,
        maxInflight: state.maxInflight,
        wallMs: sampleWall,
      }
      if (state.calls !== sFormula) warnings.push(`抽样 calls ${state.calls} ≠ 公式 ${sFormula}（3×${scoped.length} + 7×${wScoped} + 12）`)
    }
  }

  thresholds.push(
    {
      id: 'scale-call-formula',
      target: `arm B 调用账 == 3N + 7W + 12`,
      actual: `${mode === 'run' ? '实测' : '解析'} calls = ${calls}，公式 = 3×${N} + 7×${W} + 12 = ${formula}`,
      // run：实测 calls 必须 == 公式；analytic：calls 取公式值，另有抽样校准时一并看抽样是否命中公式
      ok: calls === formula && (analytic?.sample ? analytic.sample.callsMatchFormula : true),
    },
    {
      id: 'scale-round-reduction',
      target: `调用轮数相对串行基线压降 ≥${(ROUND_REDUCTION_TARGET * 100).toFixed(0)}%（披露，不作门槛）`,
      actual: `${rounds} 轮 / ${calls} 次调用 → 压降 ${(roundReduction * 100).toFixed(1)}%（最大并发 ${maxInflight}）`,
      ok: roundReduction >= ROUND_REDUCTION_TARGET - 1e-9,
    },
  )
  if (mode === 'run') {
    thresholds.push({
      id: 'scale-prefill-reduction-disclosure',
      target: '重复 Prefill 字节压降（披露项，不设门槛）',
      actual: `可复用前缀 ${reusable} / 总量 ${prefillBaselineBytes}（UTF-16 code unit）→ ${(prefillReduction * 100).toFixed(1)}%；需重算 ${prefillBytes}`,
      ok: true,
    })
  }

  const report: ScaleReport = {
    ok: roundReduction >= ROUND_REDUCTION_TARGET - 1e-9,
    mode,
    source,
    doc: docPath,
    docSha256,
    docBytes: Buffer.byteLength(gen.text, 'utf8'),
    chars,
    chapters: N,
    windows: W,
    blocks: bm.blocks.length,
    calls,
    callsFormula: formula,
    // 「calls 是否 == 3N + 7W + 12」：run 模式是**实测 vs 公式**；analytic 模式 calls 本身取公式值（恒真），
    // 真正的校准看 analytic.sample.callsMatchFormula（抽样真跑）。
    callsMatchFormula: calls === formula,
    roundsBaseline: calls,
    rounds,
    roundReduction,
    maxInflight,
    prefillBaselineBytes,
    reusablePrefixBytes: reusable,
    prefillBytes,
    prefillReduction,
    wallMs,
    generateMs,
    measureMs,
    analytic,
    packs: withPacks,
    asOf,
    thresholds,
    warnings,
    notes,
  }

  // 报告落盘（out/ 已 gitignore）；runReview 的 warnings 只留前 20 条，避免 JSON 过大
  const reportForDisk = { ...report, warnings: [...new Set(report.warnings)].slice(0, 20) }
  writeFileSync(join(outDir, 'scale-report.json'), JSON.stringify(reportForDisk, null, 2) + '\n', 'utf8')
  return report
}

// ================================================================ CLI

function printReport(r: ScaleReport): void {
  const lines: string[] = []
  lines.push('== 30 万字规模实测（STATUS 已知缺口 #2）==')
  lines.push(`模式：${r.mode}（source=${r.source}）  样书：${r.doc}`)
  lines.push(`字数 ${r.chars} ｜ 章数 ${r.chapters} ｜ 窗数 ${r.windows} ｜ 块数 ${r.blocks} ｜ 文件 ${r.docBytes} B`)
  lines.push(`calls ${r.calls}（公式 3N+7W+12 = ${r.callsFormula}，${r.callsMatchFormula ? '一致' : '不一致'}） ｜ rounds ${r.rounds}（基线 ${r.roundsBaseline}） ｜ 压降 ${(r.roundReduction * 100).toFixed(1)}% ｜ maxInflight ${r.maxInflight}`)
  if (r.mode === 'run') {
    lines.push(`prefill：可复用 ${r.reusablePrefixBytes} / 总量 ${r.prefillBaselineBytes} → ${(r.prefillReduction * 100).toFixed(1)}%`)
    lines.push(`wallMs ${r.wallMs}（参考） ｜ 生成 ${r.generateMs}ms ｜ 解析+切片 ${r.measureMs}ms`)
  } else if (r.analytic) {
    lines.push(`解析估算：rounds=${r.analytic.roundsEstimate}（并发度 ${r.analytic.concurrency} 模型上界）→ 压降 ${(r.analytic.roundReductionEstimate * 100).toFixed(1)}%`)
    const s = r.analytic.sample
    if (s) lines.push(`抽样校准（前 ${s.chapters} 章 / ${s.windows} 窗）：calls ${s.calls}（公式 ${s.callsFormula}，${s.callsMatchFormula ? '一致' : '不一致'}）｜ rounds ${s.rounds} ｜ 压降 ${(s.roundReduction * 100).toFixed(1)}% ｜ maxInflight ${s.maxInflight} ｜ wallMs ${s.wallMs}`)
  }
  for (const t of r.thresholds) lines.push(`${t.ok ? 'PASS' : 'FAIL'} ${t.id.padEnd(34)} 目标：${t.target} ｜ 实测：${t.actual}`)
  for (const n of r.notes) lines.push(`  note: ${n}`)
  for (const w of r.warnings.slice(0, 10)) lines.push(`  warn: ${w}`)
  lines.push(`SCALE ok=${r.ok}（不设门槛：退出码恒 0）`)
  process.stdout.write(lines.join('\n') + '\n')
}

const USAGE = '用法: node eval/scale.ts [--json] [--out <dir>] [--mode run|analytic] [--packs] [--as-of <YYYY-MM-DD>] [--sample-chapters N]'

if (isMainModule(import.meta.url)) {
  const argv = process.argv.slice(2)
  let json = false
  const opts: RunScaleOptions = {}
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
    else if (a === '--packs') opts.packs = true
    else if (a === '--out') { const v = take(); if (v) opts.outDir = v }
    else if (a === '--as-of') { const v = take(); if (v) opts.asOf = v }
    else if (a === '--mode') {
      const v = take()
      if (v === 'run' || v === 'analytic') opts.mode = v
      else bad = `--mode 需要 run|analytic，收到 ${JSON.stringify(v)}`
    }
    else if (a === '--sample-chapters') {
      const v = take()
      const n = v === null ? NaN : Number(v)
      if (Number.isInteger(n) && n >= 0) opts.sampleChapters = n
      else bad = `--sample-chapters 需要非负整数，收到 ${JSON.stringify(v)}`
    }
    else bad = `未知参数 ${a}`
  }
  if (bad !== '') {
    process.stderr.write(`scale: ${bad}\n${USAGE}\n`)
    process.exitCode = 2
  } else {
    const argvOutDir = opts.outDir
    runScale(opts).then(
      (r) => {
        if (json) process.stdout.write(JSON.stringify(r, null, 2) + '\n')
        else printReport(r)
        // 确保 outDir 下的报告文件已写（runScale 已写）；此处仅兜底校验
        try {
          if (!existsSync(join(resolve(argvOutDir ?? join(ROOT, 'out', 'eval-scale')), 'scale-report.json'))) {
            process.stderr.write('scale: scale-report.json 未落盘\n')
          }
        } catch { /* 忽略 */ }
        // 不设门槛：跑完即 0（ok 只作披露）。
        process.exitCode = 0
      },
      (e: unknown) => {
        process.stderr.write(`scale: 运行失败: ${errMsg(e)}\n`)
        process.exitCode = 1
      },
    )
  }
}
