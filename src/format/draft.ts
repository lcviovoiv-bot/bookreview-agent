/**
 * src/format/draft.ts —— 白话格式需求 → FORMAT_SPEC 规则草案（B5F；v1.7 §8C.2 / §8C.8）。
 *
 * 口径：
 *  - FORMAT_SPEC 每需求单硬上限 10 次（`outDir/format/draft-calls.json` 累计）；第 11 次 → BrError('FORMAT_DRAFT_LIMIT')。
 *  - 每次调用后原子写 `format/draft-calls.json`（requestTag / calls / limit），供 audit 层读取（M-7）。
 *  - 草案**不得直接 apply**：写 `format/request.draft.json`，note 固定「未确认前不得 apply」。
 *  - 模型不得发明规则：ruleId 不在 FORMAT_RULE_IDS 的条目移入 `unmatched`，不进 request.rules。
 *  - **不写 runtime.json**（formatCalls 不计入 328 / 492；review / fix 固定写 formatCalls: 0）。
 */
import { join } from 'node:path'
import { renderPromptSegments } from '../agents/prompts.ts'
import { prefixFirstMessages } from '../llm/index.ts'
import { FORMAT_RULE_IDS } from '../mechanical/types.ts'
import { readJsonOr, writeJson } from '../util/json.ts'
import { BrError } from '../util/errors.ts'
import { stamp } from '../util/date.ts'
import type { FormatRequest } from './rules.ts'

export interface FormatDraftResult {
  request: FormatRequest
  unmatched: string[]
  calls: number
  formatCalls: number
}

export interface FormatDraftLlm {
  chatJson<T>(messages: { role: string; content: string }[], opts?: { temperature?: number }): Promise<{ value: T }>
}

interface DraftReply { rules?: unknown; unmatched?: unknown }
interface DraftCalls {
  requestTag?: string
  calls?: number
  limit?: number
  /** 兼容旧账本：按请求分组的累计值。 */
  byRequest?: Record<string, number>
}

export const FORMAT_DRAFT_LIMIT = 10

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

export async function draftFormatSpec(llm: FormatDraftLlm, plainText: string, outDir: string): Promise<FormatDraftResult> {
  const fmtDir = join(outDir, 'format')
  const callsFile = join(fmtDir, 'draft-calls.json')
  // 需求单标识：同一 outDir 下按需求单累计（缺省账本兼容为 default）。
  const requestTag = 'default'

  const prev = readJsonOr<DraftCalls>(callsFile, { calls: 0 })
  const before = typeof prev.calls === 'number' && Number.isFinite(prev.calls) ? prev.calls : 0
  if (before >= FORMAT_DRAFT_LIMIT) {
    throw new BrError('FORMAT_DRAFT_LIMIT', '每需求单白话草案上限 10 次；请改用规则目录勾选')
  }
  const calls = before + 1
  // 先落计数（失败的调用也占额度，避免预算被异常重试击穿）；不写 runtime.json。
  const byRequest = { ...(prev.byRequest ?? {}) }
  byRequest[requestTag] = calls
  writeJson(callsFile, { requestTag, calls, limit: FORMAT_DRAFT_LIMIT, byRequest })

  const prompt = renderPromptSegments('FORMAT_SPEC', { text: plainText, requestText: plainText })
  const { value } = await llm.chatJson<DraftReply>(prefixFirstMessages(prompt), { temperature: 0 })

  const known = FORMAT_RULE_IDS as readonly string[]
  const rules: FormatRequest['rules'] = []
  const unmatched: string[] = []
  const seen = new Set<string>()
  const rawRules = isPlainObject(value) && Array.isArray(value.rules) ? value.rules : []
  for (const item of rawRules) {
    const ruleId = isPlainObject(item) ? item.ruleId : undefined
    if (typeof ruleId !== 'string' || !known.includes(ruleId)) {
      unmatched.push(String(ruleId))
      continue
    }
    if (seen.has(ruleId)) continue
    seen.add(ruleId)
    const params = isPlainObject(item) && isPlainObject(item.params) ? item.params : undefined
    rules.push(params ? { ruleId, params } : { ruleId })
  }
  if (isPlainObject(value) && Array.isArray(value.unmatched)) {
    for (const u of value.unmatched) if (typeof u === 'string' && !unmatched.includes(u)) unmatched.push(u)
  }

  const request: FormatRequest = {
    requestId: `draft-${stamp()}`,
    scope: { type: 'book' },
    outputMode: 'tracked',
    rules,
    note: 'FORMAT_SPEC 草案（未确认前不得 apply）',
    providedBy: 'llm',
  }
  writeJson(join(fmtDir, 'request.draft.json'), request)

  return { request, unmatched, calls, formatCalls: calls }
}

/**
 * 供 audit 层读取的白话草案调用账（M-7，不改 runtime.json / 不计入 328/492）。
 * 缺文件时返回 0 调用与硬上限 10；畸形账本取 0 调用，不抛。
 */
export function readFormatCalls(outDir: string): { formatCalls: number; formatCallLimit: number } {
  const data = readJsonOr<DraftCalls>(join(outDir, 'format', 'draft-calls.json'), { calls: 0 })
  const n = typeof data.calls === 'number' && Number.isFinite(data.calls) && data.calls >= 0 ? data.calls : 0
  return { formatCalls: n, formatCallLimit: FORMAT_DRAFT_LIMIT }
}
