/**
 * src/agents/proof.ts —— PROOF_BOOK：每窗 1 次（TASK: PROOF；temperature = PROFILE.proofTemperature = 0.3）。
 *
 * 依据：v1.7 §6 S4「PROOF_BOOK（temp 0.3，含 cite_suspect 与 claim_suspect）」、§7.1「PROOF_BOOK 长尾候选」
 *       （typo / collocation / punct_ctx / concept → 归 B 类，fuse 靠 `candidateType` 判）、docs/CONTRACTS.md §6。
 *
 * 输出（src/agents/prompts/proof.md 的 schema）：
 *   { candidates: [{blockId, quote, type, wrong, right, reason, summary, bodyMarkdown, category,
 *                   suggestedTriage, suggestedSeverity, confidence}],
 *     claim_suspect: [{blockId, person, position, org, title, asOfQuote}] }
 *
 * 本模块的裁定（写入此处并测试断言）：
 *  - `candidateType` = 模型给的 `type`（∈ typo|collocation|punct_ctx|concept|cite_suspect 之一；其它字符串原样保留，空 → 'typo'）。
 *  - `confidence` 阈值：`opts.precision === 'recall'` → 0.5；否则（accurate，默认）→ 0.7。
 *    模型给 0..1 数值：`< 阈值` 丢弃；`>= 阈值` 保留，`score` = 该数值，`confidence` 夹紧
 *    （≥0.75 → 'multi_pass'，否则 'single_pass'；PROOF 单路 → 实际一率为 'single_pass'）。
 *    模型没给数值 → 按 0（< 阈值）丢弃（PROOF 必须有分数才收）。
 *  - quote 必须经 `anchors.resolveQuote(块文本)` 回定位成功（先 candidate.blockId 的块，再本窗块）；
 *    失败 → 丢弃并记 warnings（同时放 `unanchored[]`，供 run-review 写 unanchored.json）。
 *  - `path` = `window:<windowId>:proof`；`blockId/charStart/charEnd` 用回定位结果。
 *  - `suggestedEdit`：仅当 `wrong` 与 `right` 都非空 → `{kind:'replace', text: right}`（note = wrong）。
 *  - claim_suspect → ClaimSuspect（`asOfQuote` 优先，`quote` 兜底）：
 *      `{person, position, org?, title?, quote, blockId?, charStart?, charEnd?}`；person 或 position 缺 → 丢。
 *      给了 blockId → 用回定位（asOfQuote / quote）填 charStart/charEnd；回定位失败仍保留（无偏移，
 *      由 `addClaimsFromLlm(claims, suspects, bm)` 自行回定位）。可另给 `asOfQuote`（与 quote 同值）。
 *  - 单次调用失败：重试 1 次（默认 maxRetries=1）；仍失败 → 返回空 candidates + warnings，不抛。
 *
 * 运行时：Node 24 原生 TS（仅可擦除语法），只用 node:* 与仓内相对导入（带 .ts）。
 */
import type { BookMap, ModelCandidate } from '../contracts.ts'
import { PROFILE } from '../config/constants.ts'
import type { LlmClient } from '../llm/index.ts'
import { isAuthError, prefixFirstMessages } from '../llm/index.ts'
import type { ClaimSuspect } from '../structure/claims.ts'
import { blockById } from '../structure/anchors.ts'
import { errMsg } from '../util/errors.ts'
import type { WindowContextInput } from './context.ts'
import { renderPromptSegments } from './prompts.ts'
import type { Window } from './windows.ts'
import { anchorQuote, candidateFromRaw, isRecord, numericScoreOf, strOf } from './verifier.ts'

export interface ProofOptions {
  /** 'accurate'（默认，阈值 0.7）| 'recall'（阈值 0.5） */
  precision?: 'accurate' | 'recall'
  /** 单次逻辑调用失败后的重试次数（默认 1） */
  maxRetries?: number
  /** B-7：编辑额外要求（由 userPromptSection 格式化，追加到 dynamicTask 保持 Prefix-First） */
  userPrompt?: string
}

export interface ProofResult {
  candidates: ModelCandidate[]
  claimSuspects: ClaimSuspect[]
  /** 实际发出的逻辑调用数（含重试） */
  calls: number
  /** 其中重试次数 */
  retries: number
  warnings: string[]
  /** quote 回定位失败 / 低置信丢弃的候选（形状完整） */
  unanchored: ModelCandidate[]
  /** 本窗 PROOF 的上下文预算（来自 buildWindowContext；由 runWindowReview 透传亦可） */
  contextBudget?: { totalChars: number; level: number; cuts: { step: string; from: number; to: number }[] }
}

/** 置信阈值（accurate 0.7 / recall 0.5）。 */
export function proofThreshold(precision?: 'accurate' | 'recall'): number {
  return precision === 'recall' ? 0.5 : 0.7
}

function normalizePrecision(v: unknown): 'accurate' | 'recall' {
  return v === 'recall' ? 'recall' : 'accurate'
}

const PROOF_TYPES = ['typo', 'collocation', 'punct_ctx', 'concept', 'cite_suspect'] as const

function proofTypeOf(raw: Record<string, unknown>): string {
  const t = (strOf(raw.type) || strOf(raw.candidateType) || strOf(raw.candidate_type)).trim().toLowerCase()
  if ((PROOF_TYPES as readonly string[]).includes(t)) return t
  return t.length > 0 ? t : 'typo'
}

/**
 * 文本替换锚点对齐（全局规则 #3）：
 * PROOF_BOOK 模型常把整句放入 `quote` 用于定位，而 `wrong` / `right` 只填局部待改词段。
 * 若直接保留整句 `charStart..charEnd` 并挂上局部 `right`，一方面采纳修改会把整句误删为局部词，
 * 另一方面过宽的整句区间会在 S7 聚类时把同句其他独立问题（如另一处史实错误）连坐吞并。
 *
 * 对齐规则：
 *  1. `wrong` 非空且是已定位 `cand.quote` 的字面子串 → 将 `quote` 与 `charStart/charEnd` 精确收缩到 `wrong` 区间，
 *     并同源校验 `block.text.slice(newStart, newEnd) === wrong`；若 `right` 非空且 `right !== wrong`，保留替换建议，否则删除替换建议。
 *  2. `wrong` 非空但**不在** `cand.quote` 中（锚点与待改词脱节）→ 安全丢弃 `suggestedEdit`（仅保留文本提示，绝不越界替换）。
 *  3. `wrong` 为空或 `right === wrong` → 不生成 `suggestedEdit`。
 */
export function alignProofCandidate(bm: BookMap, cand: ModelCandidate, wrong: string, right: string): ModelCandidate {
  const dropEdit = (c: ModelCandidate): ModelCandidate => {
    const next = { ...c }
    delete next.suggestedEdit
    return next
  }
  if (!wrong || !right || wrong === right) return dropEdit(cand)
  if (typeof cand.blockId !== 'string' || typeof cand.charStart !== 'number' || typeof cand.charEnd !== 'number') {
    return dropEdit(cand)
  }
  const blk = blockById(bm, cand.blockId)
  if (!blk) return dropEdit(cand)
  const anchoredSlice = blk.text.slice(cand.charStart, cand.charEnd)
  if (anchoredSlice === wrong) {
    return { ...cand, suggestedEdit: { kind: 'replace', text: right, note: wrong } }
  }
  const subIdx = anchoredSlice.indexOf(wrong)
  if (subIdx < 0) return dropEdit(cand)
  // 若同一 quote 内该 wrong 出现多次且无法唯一消歧，不自动替换，防止误改错位置
  if (anchoredSlice.indexOf(wrong, subIdx + 1) >= 0) return dropEdit(cand)
  const newStart = cand.charStart + subIdx
  const newEnd = newStart + wrong.length
  if (blk.text.slice(newStart, newEnd) !== wrong) return dropEdit(cand)
  // 保留 ModelCandidate.quote 原样（满足 runProof 候选契约），由 S7 arbitrate 的 narrowAnchorToEditNote
  // 在聚类与成稿前将最终 location.book 精确收缩至 note（wrong）子区间。
  return {
    ...cand,
    suggestedEdit: { kind: 'replace', text: right, note: wrong },
  }
}
export async function runProof(
  llm: LlmClient,
  bm: BookMap,
  win: Window,
  ctxInput: WindowContextInput = {},
  opts: ProofOptions = {},
): Promise<ProofResult> {
  const precision = normalizePrecision(opts.precision)
  const threshold = proofThreshold(precision)
  const maxRetries = typeof opts.maxRetries === 'number' && opts.maxRetries >= 0 ? Math.floor(opts.maxRetries) : 1
  const warnings: string[] = []
  const unanchored: ModelCandidate[] = []
  const candidates: ModelCandidate[] = []
  const claimSuspects: ClaimSuspect[] = []
  let calls = 0
  let retries = 0

  // 组上下文（与 VERIFIER 同一份窗口上下文：正文 / 书卡 / 前后章卡 / 本章台账 / 机械已知项 / 时政）
  const { buildWindowContext } = await import('./context.ts')
  const wctx = buildWindowContext(bm, win, ctxInput)
  const prompt = renderPromptSegments('proof', { context: wctx.text })
  if (typeof opts.userPrompt === 'string' && opts.userPrompt.trim() !== '') {
    const up = opts.userPrompt.trim()
    const ruleIdx = prompt.task.indexOf('## 输出规则')
    prompt.task = ruleIdx >= 0
      ? `${prompt.task.slice(0, ruleIdx)}${up}\n\n${prompt.task.slice(ruleIdx)}`
      : (prompt.task ? `${prompt.task}\n\n${up}` : up)
  }
  // v2.0 Prefix-First（§3.2.1）：三段式 [system, shared?, task?]；首行 TASK: PROOF 契约不变。
  const messages = prefixFirstMessages(prompt)

  let ok = false
  let value: unknown = undefined
  let lastErr = ''
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    calls += 1
    try {
      const r = await llm.chatJson<unknown>(messages, { temperature: PROFILE.proofTemperature })
      value = r.value
      ok = true
      break
    } catch (e) {
      // 凭证失效：原样上抛（不吞成失败），否则该窗口会被记成「已评审」（rev-dr D-1）
      if (isAuthError(e)) throw e
      lastErr = errMsg(e)
      if (attempt < maxRetries) retries += 1
    }
  }

  if (!ok) {
    warnings.push(`PROOF @${win.windowId} 失败（已重试 ${retries} 次）: ${lastErr || 'unknown'}`)
    return { candidates, claimSuspects, calls, retries, warnings, unanchored, contextBudget: wctx.contextBudget }
  }

  const obj = isRecord(value) ? value : {}
  const rawCands = Array.isArray(obj.candidates) ? obj.candidates : []

  for (const rawc of rawCands) {
    const raw = isRecord(rawc) ? rawc : {}
    const score = numericScoreOf(raw.confidence)
    if (score === undefined) {
      warnings.push(`PROOF @${win.windowId}: 候选缺数值 confidence（按低置信丢弃）: ${strOf(raw.quote).slice(0, 30)}`)
      continue
    }
    if (score < threshold) continue // 低置信：静默丢弃（计入 warnings 一条汇总计数即可）

    const type = proofTypeOf(raw)
    const wrong = strOf(raw.wrong).trim()
    const right = strOf(raw.right).trim()
    const summary = strOf(raw.summary).trim() || strOf(raw.reason).trim() || (wrong && right ? `${wrong} 应为 ${right}` : '')
    const body = strOf(raw.bodyMarkdown).trim() || strOf(raw.reason).trim() || summary
    const merged: Record<string, unknown> = {
      ...raw,
      summary: summary || strOf(raw.quote),
      bodyMarkdown: body || summary || strOf(raw.quote),
      category: strOf(raw.category).trim() || (type === 'typo' || type === 'punct_ctx' ? 'typo' : type === 'cite_suspect' ? 'citation' : type === 'concept' ? 'consistency' : 'style'),
      suggestedTriage: strOf(raw.suggestedTriage).trim() || 'suspected',
      suggestedSeverity: strOf(raw.suggestedSeverity).trim() || 'MINOR',
      ...(wrong && right ? { suggestedEdit: { kind: 'replace', text: right, note: wrong } } : {}),
    }
    const r = candidateFromRaw(bm, merged, {
      path: `window:${win.windowId}:proof`,
      searchBlockIds: win.blockIds.slice(),
      candidateType: type,
      score,
      // PROOF 是单路候选：confidence 恒 single_pass（数值分在 score）
      forceConfidence: 'single_pass',
    })
    if (r.candidate) candidates.push(alignProofCandidate(bm, r.candidate, wrong, right))
    else if (r.unanchored) unanchored.push(r.unanchored)
    if (r.warning) warnings.push(r.warning)
  }

  // ---- claim_suspect ----
  const rawSuspects = Array.isArray(obj.claim_suspect)
    ? obj.claim_suspect
    : Array.isArray(obj.claimSuspects)
      ? obj.claimSuspects
      : []
  for (const rs of rawSuspects) {
    if (!isRecord(rs)) continue
    const person = strOf(rs.person).trim()
    const position = strOf(rs.position).trim()
    if (!person || !position) continue // 缺 person/position：addClaimsFromLlm 也会丢，直接不计
    const asOfQuote = strOf(rs.asOfQuote).trim() || strOf(rs.quote).trim()
    const blockId = strOf(rs.blockId).trim()
    const suspect: ClaimSuspect = { person, position }
    const org = strOf(rs.org).trim()
    const title = strOf(rs.title).trim()
    if (org) suspect.org = org
    if (title) suspect.title = title
    if (asOfQuote) {
      suspect.quote = asOfQuote
      suspect.asOfQuote = asOfQuote
    }
    if (blockId) {
      suspect.blockId = blockId
      if (asOfQuote) {
        const hit = anchorQuote(bm, blockId, asOfQuote, win.blockIds.slice())
        if (hit && hit.blockId === blockId) {
          suspect.charStart = hit.charStart
          suspect.charEnd = hit.charEnd
        }
      }
    }
    claimSuspects.push(suspect)
  }

  return { candidates, claimSuspects, calls, retries, warnings, unanchored, contextBudget: wctx.contextBudget }
}
