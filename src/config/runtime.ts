/**
 * src/config/runtime.ts —— runtime.json（运行态配方）的类型与读写。
 *
 * 字段（CONTRACTS §5 / v1.7 §9.1）：
 *   baseUrl, model, contextWindow, maxOutputTokens, jsonMode, reasoningEffort,
 *   throughputIn, throughputOut, probedAt, source: 'live'|'mock', arm,
 *   formatRequestId: null, formatCalls, contextBudget
 * 追加可选字段（CONTRACTS 允许「只增可选」）：precision（v1.5 --precision 取值写入 runtime.json）、
 *   warnings（doctor 探测降级记录，不遮蔽主字段）。
 *
 * 语义速查：
 *  - throughputIn / throughputOut：doctor 探针实测吞吐，单位 token/s（0 = 未测到 / 未测算）。
 *  - reasoningEffort：doctor 探针中被端点接受的 reasoning_effort 取值；null = 端点不接受（请求不发送该参数）。
 *  - arm：--arm A | A+ | B（默认 'B' = 全量）。
 *  - formatRequestId / formatCalls：review / fix 固定写 null / 0；只有 format 支线运行时会写（v1.7 P1-8）。
 *  - contextBudget：单窗输入预算的裁剪记录（v1.7 §3）；默认 { totalChars: WINDOW_BUDGET.total, level: 0, cuts: [] }，
 *    由 agents/context.ts 在每次裁剪后追加（本文件只负责承载 / 归一化，不实现裁剪）。
 *
 * 读取是宽容的：缺字段 / 类型不对的字段补齐默认值；未知附加字段原样保留（向前兼容别的模块追加的可选字段）。
 * 写入是确定性的：固定字段顺序（JSON.stringify 按插入序），原子替换（writeJson）。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { stripUrlCredentials } from '../util/url.ts'
import { join } from 'node:path'
import { writeJson } from '../util/json.ts'
import { BrError, errMsg } from '../util/errors.ts'
import { nowIso } from '../util/date.ts'
import { WINDOW_BUDGET } from './constants.ts'

export const RUNTIME_FILE = 'runtime.json'

export type RuntimeSource = 'live' | 'mock'
export type Arm = 'A' | 'A+' | 'B'
export type Precision = 'accurate' | 'recall'

/** 单窗输入预算的一次裁剪记录（如 时政 top-k 8→3）。 */
export interface ContextBudgetCut { step: string; from: number; to: number }

/** 单窗输入预算裁剪记录；允许附加字段（[k: string]: unknown）以便 agents/context.ts 追加自己的账目。 */
export interface ContextBudget {
  /** 单窗输入预算总量（字），默认 WINDOW_BUDGET.total（19,600） */
  totalChars?: number
  /** 已执行到的裁剪档位：0 未裁剪；1 时政 8→3；2 + 他章 5→3；3 + 窗口 8,000→4,000 */
  level?: number
  cuts?: ContextBudgetCut[]
  [k: string]: unknown
}

export interface RuntimeInfo {
  baseUrl: string
  model: string
  contextWindow: number
  maxOutputTokens: number
  jsonMode: boolean
  reasoningEffort: string | null
  throughputIn: number
  throughputOut: number
  probedAt: string
  source: RuntimeSource
  arm: Arm
  formatRequestId: string | null
  formatCalls: number
  contextBudget: ContextBudget
  /** 追加可选（v1.5）：--precision 取值；缺省视为 'accurate' */
  precision?: Precision
  /** 追加可选：doctor 探测降级 / 回退记录 */
  warnings?: string[]
  /**
   * 追加可选（rev-cli #9）：doctor 是否至少有一次 chat 探针拿到 2xx（**端点实际可用**）。
   * 单独的能力探针不支持（response_format / reasoning_effort / maxOutputTokens / throughput 返回 4xx）
   * 属于正常降级，probeOk 仍为 true；仅全部 chat 探针失败 / 整体异常时为 false。
   * cmdDoctor 据此决定退出码，不再靠中文 warning 正则猜测。
   */
  probeOk?: boolean
  /**
   * 追加可选：PARSE_REF（脏题录模型抽取）调用数。方案 §3「PARSE_REF ≤10/本（另计）」——
   * **不进** baseCalls / 328 / 492；review / fix 固定写 0。
   */
  parseRefCalls?: number
  /**
   * 追加可选：书稿规模与单窗 token 预检（本地估算**上界**，非实测；来源 src/config/tokens.ts）。
   * 只披露，不阻断、不改 §3 的字符预算。
   */
  tokenEstimate?: {
    manuscriptChars: number
    manuscriptTokens: number
    cjkChars: number
    latinChars: number
    windowBudgetChars: number
    windowTokensUpperBound: number
    contextWindow: number
    reserveOutputTokens: number
    windowFitsContext: boolean
    /** needed / available；available=0 时为 null */
    windowRatio: number | null
  }
  /**
   * 追加可选（v2.0 Prefix-First，§3.2.1）：三段式消息的前缀复用统计快照（由 LlmClient.prefixCache 产出）。
   * 让「KV-Cache 命中 ≥80%」可被门禁验证；缺省视为未统计（不写该字段）。
   */
  prefixCache?: {
    /** 统计过的 chat 请求数（三段式消息） */
    calls: number
    /** 其中带非空 shared 段的请求数 */
    sharedCalls: number
    /** 首次出现、必须完整 Prefill 的前缀字节数（system+shared，去重） */
    uniquePrefixBytes: number
    /** 重复出现、可被 KV-Cache 复用的前缀字节数 */
    reusablePrefixBytes: number
    /** 所有请求的前缀字节数总和 */
    totalPrefixBytes: number
    /** reusable / total（0..1）；Phase 1 验收「≥80%」即此值 */
    reuseRatio: number
    /** 出现过的不同前缀个数 */
    distinctPrefixes: number
  }
}

export const RUNTIME_DEFAULTS = {
  contextWindow: 32768,
  maxOutputTokens: 4096,
  jsonMode: false,
  reasoningEffort: null as string | null,
  throughputIn: 0,
  throughputOut: 0,
  arm: 'B' as Arm,
} as const

export function defaultContextBudget(): ContextBudget {
  return { totalChars: WINDOW_BUDGET.total, level: 0, cuts: [] }
}

/** 一份带默认值的 RuntimeInfo（probedAt = 当前时间；source 默认 'live'）。 */
export function defaultRuntime(baseUrl: string, model: string): RuntimeInfo {
  return {
    // r2 #2：任何写 runtime.json 的路径（review/doctor/…）都不得把 baseUrl 的 userinfo 落盘
    baseUrl: stripUrlCredentials(baseUrl),
    model,
    contextWindow: RUNTIME_DEFAULTS.contextWindow,
    maxOutputTokens: RUNTIME_DEFAULTS.maxOutputTokens,
    jsonMode: RUNTIME_DEFAULTS.jsonMode,
    reasoningEffort: RUNTIME_DEFAULTS.reasoningEffort,
    throughputIn: RUNTIME_DEFAULTS.throughputIn,
    throughputOut: RUNTIME_DEFAULTS.throughputOut,
    probedAt: nowIso(),
    source: 'live',
    arm: RUNTIME_DEFAULTS.arm,
    formatRequestId: null,
    formatCalls: 0,
    contextBudget: defaultContextBudget(),
  }
}

function numOr(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

function normalizeBudget(v: unknown): ContextBudget {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const b = v as Record<string, unknown>
    const out: ContextBudget = {
      totalChars: numOr(b.totalChars, WINDOW_BUDGET.total),
      level: numOr(b.level, 0),
      cuts: Array.isArray(b.cuts) ? (b.cuts.filter(x => x && typeof x === 'object') as ContextBudgetCut[]) : [],
    }
    for (const k of Object.keys(b)) if (!(k in out)) out[k] = b[k]
    return out
  }
  return defaultContextBudget()
}

/** 把任意 JSON 值归一化为合法的 RuntimeInfo（缺字段补默认；未知字段保留；非对象抛 BrError）。 */
export function normalizeRuntime(v: unknown): RuntimeInfo {
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    throw new BrError('RUNTIME_INVALID', 'runtime.json 必须是 JSON 对象')
  }
  const o = v as Record<string, unknown>
  const info: RuntimeInfo = {
    baseUrl: typeof o.baseUrl === 'string' ? o.baseUrl : '',
    model: typeof o.model === 'string' ? o.model : '',
    contextWindow: numOr(o.contextWindow, RUNTIME_DEFAULTS.contextWindow),
    maxOutputTokens: numOr(o.maxOutputTokens, RUNTIME_DEFAULTS.maxOutputTokens),
    jsonMode: typeof o.jsonMode === 'boolean' ? o.jsonMode : RUNTIME_DEFAULTS.jsonMode,
    reasoningEffort: typeof o.reasoningEffort === 'string' ? o.reasoningEffort : null,
    throughputIn: numOr(o.throughputIn, RUNTIME_DEFAULTS.throughputIn),
    throughputOut: numOr(o.throughputOut, RUNTIME_DEFAULTS.throughputOut),
    probedAt: typeof o.probedAt === 'string' ? o.probedAt : '',
    source: o.source === 'mock' ? 'mock' : 'live',
    arm: o.arm === 'A' || o.arm === 'A+' || o.arm === 'B' ? o.arm : RUNTIME_DEFAULTS.arm,
    formatRequestId: typeof o.formatRequestId === 'string' ? o.formatRequestId : null,
    formatCalls: numOr(o.formatCalls, 0),
    contextBudget: normalizeBudget(o.contextBudget),
  }
  if (o.precision === 'accurate' || o.precision === 'recall') info.precision = o.precision
  // D-117（F-16）：probeOk 只接受布尔（旧实现让非布尔值原样进 info → 类型说谎）
  if (typeof o.probeOk === 'boolean') info.probeOk = o.probeOk
  if (Array.isArray(o.warnings)) info.warnings = o.warnings.filter((w): w is string => typeof w === 'string')
  if (typeof o.parseRefCalls === 'number' && Number.isFinite(o.parseRefCalls)) info.parseRefCalls = Math.max(0, Math.floor(o.parseRefCalls))
  if (o.tokenEstimate && typeof o.tokenEstimate === 'object' && !Array.isArray(o.tokenEstimate)) {
    const t = o.tokenEstimate as Record<string, unknown>
    info.tokenEstimate = {
      manuscriptChars: numOr(t.manuscriptChars, 0),
      manuscriptTokens: numOr(t.manuscriptTokens, 0),
      cjkChars: numOr(t.cjkChars, 0),
      latinChars: numOr(t.latinChars, 0),
      windowBudgetChars: numOr(t.windowBudgetChars, WINDOW_BUDGET.total),
      windowTokensUpperBound: numOr(t.windowTokensUpperBound, 0),
      contextWindow: numOr(t.contextWindow, RUNTIME_DEFAULTS.contextWindow),
      reserveOutputTokens: numOr(t.reserveOutputTokens, RUNTIME_DEFAULTS.maxOutputTokens),
      windowFitsContext: t.windowFitsContext === true,
      windowRatio: typeof t.windowRatio === 'number' && Number.isFinite(t.windowRatio) ? t.windowRatio : null,
    }
  }
  if (o.prefixCache && typeof o.prefixCache === 'object' && !Array.isArray(o.prefixCache)) {
    const p = o.prefixCache as Record<string, unknown>
    info.prefixCache = {
      calls: numOr(p.calls, 0),
      sharedCalls: numOr(p.sharedCalls, 0),
      uniquePrefixBytes: numOr(p.uniquePrefixBytes, 0),
      reusablePrefixBytes: numOr(p.reusablePrefixBytes, 0),
      totalPrefixBytes: numOr(p.totalPrefixBytes, 0),
      reuseRatio: numOr(p.reuseRatio, 0),
      distinctPrefixes: numOr(p.distinctPrefixes, 0),
    }
  }
  // 其它未知附加字段原样保留（向前兼容）
  for (const k of Object.keys(o)) {
    if (k === 'precision' || k === 'warnings' || k === 'tokenEstimate' || k === 'parseRefCalls' || k === 'prefixCache' || k === 'probeOk') continue
    if (!(k in info)) (info as unknown as Record<string, unknown>)[k] = o[k]
  }
  return info
}

/** 接受「out 目录」或「runtime.json 文件路径」，返回 runtime.json 的文件路径。 */
export function runtimePath(fileOrDir: string): string {
  try {
    if (statSync(fileOrDir).isDirectory()) return join(fileOrDir, RUNTIME_FILE)
  } catch {
    // 不存在：按后缀判断
  }
  if (fileOrDir.toLowerCase().endsWith('.json')) return fileOrDir
  return join(fileOrDir, RUNTIME_FILE)
}

/** 读 runtime.json；文件不存在返回 null；不是合法 JSON 抛 BrError('RUNTIME_INVALID')。 */
export function readRuntime(fileOrDir: string): RuntimeInfo | null {
  const file = runtimePath(fileOrDir)
  if (!existsSync(file)) return null
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch (e) {
    throw new BrError('RUNTIME_INVALID', `runtime.json 不是合法 JSON：${file}（${errMsg(e)}）`)
  }
  return normalizeRuntime(raw)
}

/** 写 runtime.json（归一化后按固定字段顺序原子写入）；返回写入的文件路径。 */
export function writeRuntime(fileOrDir: string, info: RuntimeInfo): string {
  const file = runtimePath(fileOrDir)
  writeJson(file, normalizeRuntime(info))
  return file
}
