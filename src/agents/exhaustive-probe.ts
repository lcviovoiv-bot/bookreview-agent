/**
 * src/agents/exhaustive-probe.ts —— v2.2 穷尽审读「未知 / 未决」探针（编辑视角，EX-03/EX-06）。
 *
 * 两层来源：
 *  1. **确定性事实探针**（零 LLM 调用）：未完成窗口、未完成通道、覆盖不足块；
 *  2. **LLM 语义反问探针**（v2.2 §4.4）：每轮每窗调用一次 5 个反问——
 *     是否无问题 / 漏隐性 / 重复 / 漏项 / 不确定。
 *     模型只能给出 `confirmed_no_issue`（必须带 reason）或 `unknowns[]`；不改稿、不新增裁决。
 *
 * 所有 unknown 都会进入 `exhaustive/unknowns.jsonl`，供 `exhaustive-unknowns-disclosed`
 * 逐条核对；LLM 的完整回答（含 confirmed_no_issue）另存 `exhaustive/probe.jsonl`。
 */
import type { BookMap } from '../contracts.ts'
import { buildWindowContext } from './context.ts'
import type { WindowContextInput } from './context.ts'
import type { LlmClient } from '../llm/index.ts'
import { isAuthError, prefixFirstMessages } from '../llm/index.ts'
import { renderPromptSegments } from './prompts.ts'
import { BrError, errMsg } from '../util/errors.ts'
import type { Coverage, Window } from './windows.ts'

export type ExhaustiveUnknownKind = 'unfinished_window' | 'unfinished_channel' | 'block_coverage' | 'semantic_probe' | 'probe_failed' | 'none'

export interface ExhaustiveUnknownRecord {
  disclosed: number
  scope: string
  round: number
  kind: ExhaustiveUnknownKind
  detail: string
  /** 语义探针：来自第几问（q1..q5）；确定性来源可返回 undefined */
  question?: string
  /** 语义探针：逐字引文（可选） */
  quote?: string
}

export interface ProbeInput {
  /** 未完成窗口，形如 `ch01-w01:r1`（非 exhaustive 旧模式无 this 前缀；调用方保证只传 exhaustive） */
  unfinishedWindows: readonly string[]
  /** 未完成通道，形如 `C5:r2` */
  unfinishedChannels: readonly string[]
  /** 覆盖账本（可选）：用于找覆盖不足/未覆盖的块 */
  coverage?: Coverage | null
  /** 最多列出多少块级 unknown（防 JSONL 过大；超出的聚合为一条 + 总数） */
  blockLimit?: number
}

const parseRound = (s: string): number => {
  const m = /:r(\d+)$/.exec(s)
  return m ? Number(m[1]) : 1
}

/** 从 exhaustive 运行事实推出「编辑还欠什么」的 unknowns（确定性、无 LLM）。 */
export function deriveExhaustiveUnknowns(input: ProbeInput): ExhaustiveUnknownRecord[] {
  const out: ExhaustiveUnknownRecord[] = []
  for (const w of input.unfinishedWindows ?? []) {
    if (typeof w !== 'string' || w === '') continue
    const round = parseRound(w)
    out.push({
      disclosed: 1,
      scope: w.replace(/:r\d+$/, ''),
      round,
      kind: 'unfinished_window',
      detail: `窗口 ${w} 未完成（降路或未评审，未达 4 路覆盖）——未覆盖不等于无问题`,
    })
  }
  for (const ch of input.unfinishedChannels ?? []) {
    if (typeof ch !== 'string' || ch === '') continue
    const round = parseRound(ch)
    out.push({
      disclosed: 1,
      scope: ch.replace(/:r\d+$/, ''),
      round,
      kind: 'unfinished_channel',
      detail: `全书通道 ${ch} 未完成（该轮未跑）——未覆盖不等于无问题`,
    })
  }
  const cov = input.coverage
  if (cov && Array.isArray(cov.insufficient) && cov.insufficient.length > 0) {
    const limit = Math.max(1, Math.floor(input.blockLimit ?? 200))
    const shown = cov.insufficient.slice(0, limit)
    for (const blockId of shown) {
      out.push({
        disclosed: 1,
        scope: String(blockId),
        round: 1,
        kind: 'block_coverage',
        detail: `块 ${blockId} 覆盖不足（未达覆盖目标）——未覆盖不等于无问题`,
      })
    }
    if (cov.insufficient.length > shown.length) {
      out.push({
        disclosed: cov.insufficient.length - shown.length,
        scope: 'blocks:overflow',
        round: 1,
        kind: 'block_coverage',
        detail: `另有 ${cov.insufficient.length - shown.length} 个覆盖不足块未逐条列出（见 coverage.json 的 insufficient）`,
      })
    }
  }
  if (out.length === 0) {
    out.push({ disclosed: 0, scope: 'full', round: 0, kind: 'none', detail: '本轮无未完成窗口/通道/覆盖不足块（unknowns=0）' })
  }
  return out
}

/** unknowns 总数（含 disclosed 的条数） */
export function countExhaustiveUnknowns(records: readonly ExhaustiveUnknownRecord[]): number {
  return records.reduce((n, r) => n + Math.max(0, Number(r.disclosed) || 0), 0)
}

// ------------------------------------------------------------------ 语义探针（v2.2 §4.4）

/** 六条语义反问（v2.2 §4.4：无问题 / 漏隐性 / 重复 / 漏项 / 不确定；D-114 增 q6 篇法）。与 prompt `probe.md` 一一对应。 */
export const PROBE_QUESTIONS = [
  '本窗是否无问题？如果不是，列出所有可指认的疑问。',
  '是否只检查了显性错误，而遗漏隐性遗漏（漏词、错位、重复、时序、数量级）？',
  '是否存在重复问题、重复报告或同义反复（同窗内同一问题重复出现时只列一次）？',
  '是否存在漏项（漏字、漏词、漏句、漏段、漏条目、漏引文、漏图表/脚注）？',
  '哪些判断仍不确定（证据不足、待核）？是否把「不确定」压成了「无问题」？',
  '这一篇的结构 / 层次 / 标题 / 开场白是否还有可改进的空间？（篇法类评价，不是找错）',
] as const

export interface SemanticProbeQuestion {
  id: string
  answer: string
}

/** 语义探针结果（`probe.jsonl` 一行；unknowns 已转成审计可用形状）。 */
export interface SemanticProbeResult {
  schema: 'bookreview.exhaustive-probe/1'
  windowId: string
  round: number
  /** true = 拿到合法 JSON 且通过 5 问口径确认（或明确列出 unknown） */
  ok: boolean
  confirmed_no_issue: boolean
  reason: string
  questions: SemanticProbeQuestion[]
  unknowns: ExhaustiveUnknownRecord[]
  /** 调用尝试次数（HTTP 级重试由 LlmClient 自行记账；这里仅用于说明） */
  calls: number
  error?: string
}

export interface SemanticProbeOptions {
  /** 轮次（1/2）；未知项必须带轮次 */
  round: number
  /** 单次逻辑调用失败后的重试次数（默认 1；401/403 直接上抛） */
  maxRetries?: number
  temperature?: number
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function nonEmpty(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

function asOf(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

function normalizeQuestions(raw: unknown): SemanticProbeQuestion[] {
  if (!Array.isArray(raw)) return []
  const out: SemanticProbeQuestion[] = []
  for (const item of raw) {
    if (isRecord(item)) {
      const id = nonEmpty(item.id) || nonEmpty(item.question) || `q${out.length + 1}`
      const answer = nonEmpty(item.answer) || nonEmpty(item.reason) || nonEmpty(item.note)
      if (answer.trim() !== '') out.push({ id, answer })
    } else if (typeof item === 'string' && item.trim() !== '') {
      out.push({ id: `q${out.length + 1}`, answer: item.trim() })
    }
  }
  return out
}

function unknownRecord(raw: unknown, windowId: string, round: number, idx: number): ExhaustiveUnknownRecord {
  if (typeof raw === 'string') {
    return {
      disclosed: 1,
      scope: windowId,
      round,
      kind: 'semantic_probe',
      question: `q${idx + 1}`,
      detail: raw.trim() || '语义探针未确认（无理由）',
    }
  }
  const r = isRecord(raw) ? raw : {}
  const question = nonEmpty(r.question) || nonEmpty(r.dimension) || nonEmpty(r.id) || `q${idx + 1}`
  const reason =
    nonEmpty(r.reason) ||
    nonEmpty(r.detail) ||
    nonEmpty(r.evidence) ||
    nonEmpty(r.uncertainty) ||
    '语义探针未确认（模型未提供理由）'
  const quote = nonEmpty(r.quote)
  return {
    disclosed: 1,
    scope: nonEmpty(r.scope) || windowId,
    round: asOf(r.round, round),
    kind: 'semantic_probe',
    question,
    detail: reason,
    ...(quote ? { quote } : {}),
  }
}

/**
 * 把语义探针原始 JSON 归一化为审计结果；纯函数（可在不调 LLM 单测中直接验证）。
 *
 * 规则（防止“不确定被抹成无问题”）：
 *  - `unknowns` 非空 → probes 逐条落账，`confirmed_no_issue` 强制 false；
 *  - `unknowns` 为空但 `confirmed_no_issue !== true` → 落一条尚未确认的 unknown；
 *  - `unknowns` 为空且 `confirmed_no_issue === true` 但 `reason` 为空 → 落一条缺理由的 unknown。
 */
export function normalizeSemanticProbe(
  raw: unknown,
  windowId: string,
  round: number,
): SemanticProbeResult {
  const value = isRecord(raw) ? raw : null
  if (!value) {
    return {
      schema: 'bookreview.exhaustive-probe/1',
      windowId,
      round,
      ok: false,
      confirmed_no_issue: false,
      reason: '',
      questions: [],
      unknowns: [{
        disclosed: 1,
        scope: windowId,
        round,
        kind: 'semantic_probe',
        question: '语义探针',
        detail: '语义探针返回的不是 JSON 对象；不能把未确认当成无问题',
      }],
      calls: 0,
      error: 'probe did not return a JSON object',
    }
  }
  const questions = normalizeQuestions(value.questions)
  const reason = nonEmpty(value.reason)
  const modelUnknowns = Array.isArray(value.unknowns)
    ? value.unknowns.map((u, i) => unknownRecord(u, windowId, round, i))
    : []
  const unknowns = [...modelUnknowns]
  let confirmed = value.confirmed_no_issue === true
  if (value.unknowns !== undefined && !Array.isArray(value.unknowns)) {
    unknowns.push({
      disclosed: 1,
      scope: windowId,
      round,
      kind: 'semantic_probe',
      question: '语义探针',
      detail: 'unknowns 字段不是数组；按未确认处理',
    })
  }
  if (confirmed && reason === '') {
    unknowns.push({
      disclosed: 1,
      scope: windowId,
      round,
      kind: 'semantic_probe',
      question: 'q5',
      detail: 'confirmed_no_issue=true 但未带 reason；按未完全确认处理',
    })
  }
  if (!confirmed && unknowns.length === 0) {
    unknowns.push({
      disclosed: 1,
      scope: windowId,
      round,
      kind: 'semantic_probe',
      question: 'q5',
      detail: reason || '模型未确认无问题（confirmed_no_issue=false），但未列出 unknown；按未决处理',
    })
  }
  if (unknowns.length > 0) confirmed = false
  return {
    schema: 'bookreview.exhaustive-probe/1',
    windowId,
    round,
    ok: true,
    confirmed_no_issue: confirmed,
    reason,
    questions,
    unknowns,
    calls: 0,
  }
}

function semanticPromptContext(win: Window, bm: BookMap, ctxInput: WindowContextInput): string {
  const ctx = buildWindowContext(bm, win, ctxInput)
  // buildWindowContext 在极端预算下可能裁剪 windowText；显式补回本窗，保证探针看到的是全窗原文。
  if (ctx.text.includes(win.text)) return ctx.text
  return `【本窗全文】\n${win.text}\n\n【审读上下文】\n${ctx.text}`
}

/**
 * 对单窗跑一次 LLM 语义反问探针（v2.2 §4.4）。
 * 401/403 原样抛出（调用方按 auth 中止处理）；其它失败重试后仍失败 → `ok:false` + 一条 unknown。
 */
export async function runSemanticProbe(
  llm: LlmClient,
  bm: BookMap,
  win: Window,
  ctxInput: WindowContextInput = {},
  opts: SemanticProbeOptions,
): Promise<SemanticProbeResult> {
  const round = Math.max(1, Math.floor(opts.round || 1))
  const maxRetries = Math.max(0, Math.floor(opts.maxRetries ?? 1))
  const context = semanticPromptContext(win, bm, ctxInput)
  const prompt = renderPromptSegments('probe', {
    context,
    scope: win.windowId,
    round,
  })
  const messages = prefixFirstMessages(prompt)
  let lastError = ''
  let calls = 0
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if ((llm as { authFailed?: boolean }).authFailed === true) {
      throw new BrError('LLM_AUTH', 'LLM 端点凭证已失效，中止语义探针')
    }
    calls += 1
    try {
      const r = await llm.chatJson<unknown>(messages, { temperature: opts.temperature ?? 0.05 })
      const res = normalizeSemanticProbe(r.value, win.windowId, round)
      res.calls = calls
      return res
    } catch (e) {
      if (isAuthError(e)) throw e
      lastError = errMsg(e)
    }
  }
  return {
    schema: 'bookreview.exhaustive-probe/1',
    windowId: win.windowId,
    round,
    ok: false,
    confirmed_no_issue: false,
    reason: '',
    questions: [],
    unknowns: [{
      disclosed: 1,
      scope: win.windowId,
      round,
      kind: 'probe_failed',
      question: '语义探针',
      detail: `语义探针调用失败（已重试 ${maxRetries} 次）：${lastError || 'unknown'}；未确认，不能当作无问题`,
    }],
    calls,
    error: lastError || 'probe failed',
  }
}
