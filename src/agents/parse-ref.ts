/**
 * src/agents/parse-ref.ts —— PARSE_REF：脏题录字段抽取（TASK: PARSE_REF；temperature 0）。
 *
 * 依据：v1.7 §6 S3「脏题录走 PARSE_REF」、§3 调用表「PARSE_REF ≤10/本（另计）」、docs/CONTRACTS.md §6。
 * 只做字段抽取，**不判格式**（格式评判归 `mechanical/checkers/refs.ts` 的 regex 层）。
 *
 * 接口（task-32）：
 *   parseRefWithLlm(llm, rawRefText): Promise<{ author?, title?, year?, journal?, pages?, type?, provenance:'llm' } | null>
 *   —— 失败返回 null + warning；warning 的出口有两条：
 *       1) 函数返回 null 时同时 `logger.warn(...)`（stderr，不污染 stdout）；
 *       2) `parseRefWithLlmDetailed(llm, rawRefText)` → `{ value: RefFields | null; warning: string | null; calls; retries }`
 *          （测试 / 调用方要拿到文案就用这个）。
 *   `RefFields` 的字段：给空串的省略（不放空串字段）；`provenance` 恒 'llm'；`type` 只在非空时给。
 *   `year` 为字符串（保留原样，比如 "2022"）；`pages` 为页码串或 DOI；`journal` 为期刊 / 出版社 / 来源。
 *
 * 失败判定：chatJson 抛错（重试 1 次后仍抛）→ null + warning；
 *           返回不是 JSON 对象 → null + warning；
 *           对象里 6 个字段全是空串（模型什么也没抽出）→ 仍返回对象（字段全空 + provenance:'llm'），
 *           外加 warning「PARSE_REF 未抽出任何字段」。
 *
 * 运行时：Node 24 原生 TS（仅可擦除语法），只用 node:* 与仓内相对导入（带 .ts）。
 */
import type { LlmClient } from '../llm/index.ts'
import { prefixFirstMessages } from '../llm/index.ts'
import { errMsg } from '../util/errors.ts'
import { logger } from '../util/logger.ts'
import { renderPromptSegments } from './prompts.ts'
import type { PromptSegments } from './prompts.ts'

export interface RefFields {
  author?: string
  title?: string
  year?: string
  journal?: string
  pages?: string
  type?: string
  provenance: 'llm'
}

export interface ParseRefOptions {
  /** 单次逻辑调用失败后的重试次数（默认 1） */
  maxRetries?: number
  /** 不写 logger.warn（测试用） */
  quiet?: boolean
}

export interface ParseRefDetailed {
  value: RefFields | null
  warning: string | null
  calls: number
  retries: number
}

const FIELDS = ['author', 'title', 'year', 'journal', 'pages', 'type'] as const

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function s(v: unknown): string {
  if (typeof v === 'string') return v.trim()
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return ''
}

/** PARSE_REF：返回 {value, warning, calls, retries}。永不抛。 */
export async function parseRefWithLlmDetailed(
  llm: LlmClient,
  rawRefText: string,
  opts: ParseRefOptions = {},
): Promise<ParseRefDetailed> {
  const maxRetries = typeof opts.maxRetries === 'number' && opts.maxRetries >= 0 ? Math.floor(opts.maxRetries) : 1
  let calls = 0
  let retries = 0
  let prompt: PromptSegments
  try {
    prompt = renderPromptSegments('parse-ref', { refText: rawRefText })
  } catch (e) {
    const warning = `PARSE_REF: 提示词渲染失败: ${errMsg(e)}`
    if (!opts.quiet) logger.warn(warning)
    return { value: null, warning, calls, retries }
  }

  let value: unknown = undefined
  let ok = false
  let lastErr = ''
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    calls += 1
    try {
      const r = await llm.chatJson<unknown>(prefixFirstMessages(prompt), { temperature: 0 })
      value = r.value
      ok = true
      break
    } catch (e) {
      lastErr = errMsg(e)
      if (attempt < maxRetries) retries += 1
    }
  }
  if (!ok) {
    const warning = `PARSE_REF 调用失败（已重试 ${retries} 次）: ${lastErr || 'unknown'}`
    if (!opts.quiet) logger.warn(warning)
    return { value: null, warning, calls, retries }
  }
  if (!isRecord(value)) {
    const warning = 'PARSE_REF 返回不是 JSON 对象'
    if (!opts.quiet) logger.warn(warning)
    return { value: null, warning, calls, retries }
  }

  const out: RefFields = { provenance: 'llm' }
  let anyField = false
  for (const f of FIELDS) {
    const v = s(value[f])
    if (v.length > 0) {
      out[f] = v
      anyField = true
    }
  }
  let warning: string | null = null
  if (!anyField) {
    warning = 'PARSE_REF 未抽出任何字段（题录原文字段全空）'
    if (!opts.quiet) logger.warn(warning)
  }
  return { value: out, warning, calls, retries }
}

/**
 * PARSE_REF 的对外主入口：成功 → RefFields（provenance:'llm'）；失败 → null（并 logger.warn 一条）。
 */
export async function parseRefWithLlm(
  llm: LlmClient,
  rawRefText: string,
  opts: ParseRefOptions = {},
): Promise<RefFields | null> {
  const r = await parseRefWithLlmDetailed(llm, rawRefText, opts)
  return r.value
}
