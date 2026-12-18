/**
 * src/agents/verifier.ts —— S4 窗口评审（B3-02；docs/CONTRACTS.md §6；v1.7 §6 S4「4+1+1」）。
 *
 * 每个窗口（Window）跑：
 *   4 路 `VERIFIER`（互不可见：每路独立 messages，只带自己的 pass 号与同窗口正文；
 *                     temperature = PROFILE.verifierTemperature = 0.7）
 *   → 1 次 `DEBATE`（输入 4 路候选去重后的列表（带 index），输出 {verdicts:[{index,quote,verdict,reason}]}）
 *   → 1 次 `COMPLETENESS`（查漏；输出同 VERIFIER 的 candidates）
 * 合计 6 次调用/窗；`opts.includeProof === true` 时再并上 `runProof`（+1 → 7 次/窗，即 v1.7 §3 的「每窗 7 次」）。
 *
 * 调用账口径（写在 tests/agents-run.test.ts 文件头）：
 *   正常一窗 = 4 VERIFIER + 1 DEBATE + 1 COMPLETENESS = 6；+ PROOF = 7。
 *   `runWindowReview` 返回的 `calls` = 本窗实际发出的逻辑调用数（含重试的尝试）；`retries` = 其中因失败重试的次数。
 *   于是 `baseCalls = calls - retries`。
 *
 * 失败处理（v1.7 §6 S4）：单路失败重试 1 次（记 retries）；仍失败 → 该窗「降路」：
 *   该路丢弃、warnings 记一条、`partial = true`（coverageInsufficient 同义）。
 *   4 路全挂 → partial=true，DEBATE 池为空仍照常走完（保证「每窗 7 次」的调用账可复算）。绝不抛。
 *
 * 候选 → ModelCandidate（docs/CONTRACTS.md §6 / src/contracts.ts ModelCandidate）：
 *   - `path` = `window:<windowId>:verifier#<pass>`（4 路各自独立 path）；
 *     辩论存活锚点的合并代表候选 = `window:<windowId>:debate`；
 *     COMPLETENESS 的查漏候选 = `window:<windowId>:completeness`；PROOF 见 proof.ts（`:proof`）。
 *   - 每个候选的 `quote` 必须经 `anchors.resolveQuote(块文本)` 回定位成功才留下；
 *     回定位顺序：candidate.blockId 指定的块 → 本窗块（`win.blockIds`，即 prompt 里呈现的块文本）。
 *     找不到 → 丢弃并记 `warnings`（`unanchored ...`），同时放进返回值的 `unanchored[]`（run-review 写到 unanchored.json）。
 *   - suggestedTriage / suggestedSeverity / confidence 取模型给值并**夹紧到合法枚举**：
 *       triage ∈ TRIAGES（非法 → 'suspected'）；severity ∈ SEVERITIES（非法 → 'MINOR'）；
 *       confidence：字符串取枚举值（非法 → 'single_pass'）；数字 0..1 → ≥0.75 → 'multi_pass'，否则 'single_pass'
 *       （数值原样留在 `score`）。**绝不**由模型数字直接给 'certain' / 'human'。
 *   - evidence 归一为 `{claim,support}[]`；suggestedEdit 只接受 kind ∈ replace|insert|delete 且 text 为字符串。
 *
 * 辩论语义（本实现的裁定，写死于此并测试断言）：
 *   - 4 路候选按「anchors 锚点」去重 → 池（index 0 起，顺序 = 首次出现顺序）；
 *   - DEBATE 的 verdict 按 index 优先映射（且 quote 相符），index 不可用时回退按 quote 匹配；
 *     缺 verdict / 非法 verdict 一律按 'unadjudicated'；
 *   - `rejected` 的锚点：该锚点的 4 路候选**全部丢弃**（不进 candidates，放进 `rejected[]`）；
 *   - `upheld` / `unadjudicated`：4 路候选保留各自 path 并带 `debate` 字段；
 *   - 每个存活锚点另产 1 条**合并代表候选**：`path = window:<id>:debate`（evidence 合并 + 辩论理由），
 *     `confidence = 'multi_pass'`（该锚点有 ≥2 条独立 verifier path 支撑）否则 `'single_pass'`。
 *     fuse 的「≥3 路同锚点」即按 path 计数（verifier#1..#4 / debate / completeness 都是路）。
 *
 * 运行时：Node 24 原生 TS（仅可擦除语法），只用 node:* 与仓内相对导入（带 .ts）。
 */
import type { BookMap, Confidence, Evidence, ModelCandidate, Severity, SuggestedEdit, Triage } from '../contracts.ts'
import { SEVERITIES, TRIAGES } from '../contracts.ts'
import { PROFILE } from '../config/constants.ts'
import type { LlmClient } from '../llm/index.ts'
import { isAuthError } from '../llm/index.ts'
import { BrError } from '../util/errors.ts'
import { blockById, resolveQuote } from '../structure/anchors.ts'
import { logger } from '../util/logger.ts'
import { errMsg } from '../util/errors.ts'
import { buildWindowContext } from './context.ts'
import type { WindowContextInput, WindowContext } from './context.ts'
import { renderPrompt } from './prompts.ts'
import type { Window } from './windows.ts'

// ---------------------------------------------------------------- 小工具（导给 proof.ts / channels 复用）

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

export function strOf(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

/** triage 夹紧：非法 / 缺失 → 'suspected'。 */
export function clampTriage(v: unknown, fallback: Triage = 'suspected'): Triage {
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase()
    if ((TRIAGES as readonly string[]).includes(s)) return s as Triage
  }
  return fallback
}

/** severity 夹紧：非法 / 缺失 → 'MINOR'（保守）。 */
export function clampSeverity(v: unknown, fallback: Severity = 'MINOR'): Severity {
  if (typeof v === 'string') {
    const s = v.trim().toUpperCase()
    if ((SEVERITIES as readonly string[]).includes(s)) return s as Severity
  }
  return fallback
}

/**
 * confidence 夹紧：
 *  - 字符串：trim 后小写命中枚举 → 原值；否则回退；
 *  - 数字（模型给的 0..1 置信度）：≥0.75 → 'multi_pass'，否则 'single_pass'（不给 'certain' / 'human'）；
 *  - 其它 → fallback（默认 'single_pass'）。
 */
export function clampConfidence(v: unknown, fallback: Confidence = 'single_pass'): Confidence {
  const allowed: readonly Confidence[] = ['certain', 'multi_pass', 'single_pass', 'human']
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase()
    if ((allowed as readonly string[]).includes(s)) return s as Confidence
    return fallback
  }
  if (typeof v === 'number' && Number.isFinite(v)) return v >= 0.75 ? 'multi_pass' : 'single_pass'
  return fallback
}

/** 模型给的数值置信度（0..1）；没有 / 非法 → undefined。 */
export function numericScoreOf(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.max(0, Math.min(1, v))
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) {
    return Math.max(0, Math.min(1, Number(v)))
  }
  return undefined
}

/** category：字符串非空则用（trim），否则用 fallback（不强行夹紧到 CATEGORIES：未知分类由 fuse 保留原值）。 */
export function clampCategory(v: unknown, fallback = 'style'): string {
  const s = strOf(v).trim()
  return s.length > 0 ? s : fallback
}

/** evidence 归一：数组元素收 {claim,support}（都字符串化；缺 support 用 claim 兜底）。 */
export function normalizeEvidence(v: unknown): Evidence[] {
  if (!Array.isArray(v)) return []
  const out: Evidence[] = []
  for (const it of v) {
    if (typeof it === 'string') {
      const s = it.trim()
      if (s) out.push({ claim: s, support: s })
      continue
    }
    if (!isRecord(it)) continue
    const claim = strOf(it.claim).trim()
    const support = strOf(it.support).trim()
    if (!claim && !support) continue
    out.push({ claim: claim || support, support: support || claim })
  }
  return out
}

/** suggestedEdit 归一：kind ∈ replace|insert|delete 且 text 为字符串（空串的 delete 也接受）。非法 → undefined。 */
export function normalizeSuggestedEdit(v: unknown): SuggestedEdit | undefined {
  if (!isRecord(v)) return undefined
  const kind = strOf(v.kind).trim().toLowerCase()
  if (kind !== 'replace' && kind !== 'insert' && kind !== 'delete') return undefined
  if (typeof v.text !== 'string') return undefined
  const note = strOf(v.note).trim()
  return note ? { kind, text: v.text, note } : { kind, text: v.text }
}

// ---------------------------------------------------------------- 锚点回定位

export interface AnchorHit {
  blockId: string
  charStart: number
  charEnd: number
}

/**
 * 把一个 quote 回定位到块：先试 candidate.blockId 指定的块，再按 `searchBlockIds` 给出的块顺序逐个试。
 * 成功 → {blockId,charStart,charEnd}（相对块全文，UTF-16 半开区间）；失败 → null。
 */
export function anchorQuote(
  bm: BookMap,
  blockIdRaw: unknown,
  quote: string,
  searchBlockIds?: readonly string[],
  hintStart?: number,
): AnchorHit | null {
  if (typeof quote !== 'string' || quote.length === 0) return null
  const hint = typeof hintStart === 'number' && Number.isFinite(hintStart) ? hintStart : undefined
  const order: string[] = []
  const push = (id: unknown): void => {
    if (typeof id === 'string' && id.trim().length > 0 && !order.includes(id.trim())) order.push(id.trim())
  }
  push(blockIdRaw)
  for (const id of searchBlockIds ?? []) push(id)
  for (const id of order) {
    const b = blockById(bm, id)
    if (!b) continue
    const hit = resolveQuote(b.text, quote, undefined, undefined, hint)
    if (hit) return { blockId: id, charStart: hit.start, charEnd: hit.end }
  }
  return null
}

// ---------------------------------------------------------------- raw 候选 → ModelCandidate

export interface RawToCandidateOpts {
  /** 该候选的来源 path（如 window:ch01-w01:verifier#1） */
  path: string
  /** 回定位时可按序尝试的块 id 列表（窗口 = win.blockIds；通道 = 全书块） */
  searchBlockIds?: readonly string[]
  defaultTriage?: Triage
  defaultSeverity?: Severity
  defaultCategory?: string
  /** 强制 confidence（如 PROOF 固定 single_pass；辩论合并代表按路数定） */
  forceConfidence?: Confidence
  /** 模型给的 0..1 数值置信度（写入 score） */
  score?: number
  /** candidateType（PROOF 的 typo|collocation|punct_ctx|concept|cite_suspect） */
  candidateType?: string
  /** 附加字段（channel / debate / basis …） */
  extra?: Partial<ModelCandidate>
}

export interface RawToCandidateResult {
  candidate?: ModelCandidate
  /** quote 回定位失败（但仍是一条形状完整的候选，放进 unanchored） */
  unanchored?: ModelCandidate
  warning?: string
}

/** 候选型任务的 raw 候选对象 → ModelCandidate（quote 回定位失败 → unanchored；缺 quote → 无效丢弃）。 */
export function candidateFromRaw(bm: BookMap, raw: unknown, o: RawToCandidateOpts): RawToCandidateResult {
  const r = isRecord(raw) ? raw : {}
  const quote = strOf(r.quote)
  if (quote.length === 0) return { warning: `${o.path}: 候选缺 quote，已丢弃` }

  const summary = strOf(r.summary).trim() || strOf(r.reason).trim() || quote
  const body = strOf(r.bodyMarkdown).trim() || strOf(r.reason).trim() || summary
  const category = clampCategory(r.category, o.defaultCategory ?? 'style')
  const suggestedTriage = clampTriage(r.suggestedTriage, o.defaultTriage ?? 'suspected')
  const suggestedSeverity = clampSeverity(r.suggestedSeverity, o.defaultSeverity ?? 'MINOR')
  const rawScore = numericScoreOf(r.confidence)
  const score = typeof o.score === 'number' ? o.score : rawScore
  const confidence = o.forceConfidence ?? clampConfidence(r.confidence)
  const evidence = normalizeEvidence(r.evidence)
  const suggestedEdit = normalizeSuggestedEdit(r.suggestedEdit)
  const authorNote = strOf(r.authorNote).trim()
  const candidateType = o.candidateType ?? (strOf(r.candidateType).trim() || strOf(r.candidate_type).trim() || undefined)

  const hit = anchorQuote(bm, r.blockId, quote, o.searchBlockIds, numericScoreOf(r.charStart))
  const base: ModelCandidate = {
    path: o.path,
    quote,
    blockId: hit ? hit.blockId : typeof r.blockId === 'string' && r.blockId.trim() ? r.blockId.trim() : undefined,
    ...(hit ? { charStart: hit.charStart, charEnd: hit.charEnd } : {}),
    summary,
    bodyMarkdown: body,
    category,
    suggestedTriage,
    suggestedSeverity,
    confidence,
    evidence,
    ...(suggestedEdit ? { suggestedEdit } : {}),
    ...(authorNote ? { authorNote } : {}),
    ...(candidateType ? { candidateType } : {}),
    ...(score !== undefined ? { score } : {}),
    ...(o.extra ?? {}),
  }
  if (!hit) {
    return { unanchored: base, warning: `${o.path}: quote 回定位失败（已丢弃）: ${quote.slice(0, 40)}` }
  }
  return { candidate: base }
}

// ---------------------------------------------------------------- 一次逻辑调用（含重试 1 次）

interface CallOutcome {
  ok: boolean
  value?: unknown
  calls: number
  retries: number
  error?: string
}

async function callOnce(
  llm: LlmClient,
  prompt: string,
  temperature: number,
  maxRetries: number,
): Promise<CallOutcome> {
  let calls = 0
  let retries = 0
  let lastErr = ''
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    // 凭证已失效（粘性标记）：不再计数、不再重试，直接上抛
    // （让调用方中止整轮，而不是把窗口记成「已评审」）
    if ((llm as { authFailed?: boolean }).authFailed === true) {
      throw new BrError('LLM_AUTH', 'LLM 端点凭证已失效，中止本次调用')
    }
    calls += 1
    try {
      const messages = [{ role: 'user' as const, content: prompt }]
      const r = await llm.chatJson<unknown>(messages, { temperature })
      return { ok: true, value: r.value, calls, retries }
    } catch (e) {
      // 401 / 403：**原样上抛**（不吞成 {ok:false}）——否则该窗口会被落进检查点，
      // --resume 永不再跑，报告却声称已评审（rev-dr D-1）。
      if (isAuthError(e)) throw e
      lastErr = errMsg(e)
      if (attempt < maxRetries) retries += 1
    }
  }
  return { ok: false, calls, retries, error: lastErr }
}

// ---------------------------------------------------------------- DEBATE 池

interface PoolEntry {
  index: number
  quote: string
  blockId: string
  charStart: number
  charEnd: number
  summary: string
  category: string
  suggestedTriage: Triage
  suggestedSeverity: Severity
  evidence: Evidence[]
  paths: string[]
}

function anchorKey(c: Pick<ModelCandidate, 'blockId' | 'charStart' | 'charEnd'>): string {
  return `${c.blockId ?? ''}:${c.charStart ?? -1}-${c.charEnd ?? -1}`
}

function buildPool(cands: ModelCandidate[]): PoolEntry[] {
  const byKey = new Map<string, PoolEntry>()
  for (const c of cands) {
    if (c.blockId === undefined || c.charStart === undefined || c.charEnd === undefined) continue
    const k = anchorKey(c)
    let e = byKey.get(k)
    if (!e) {
      e = {
        index: byKey.size,
        quote: c.quote,
        blockId: c.blockId,
        charStart: c.charStart,
        charEnd: c.charEnd,
        summary: c.summary,
        category: c.category,
        suggestedTriage: c.suggestedTriage,
        suggestedSeverity: c.suggestedSeverity,
        evidence: c.evidence.slice(),
        paths: [],
      }
      byKey.set(k, e)
    }
    if (!e.paths.includes(c.path)) e.paths.push(c.path)
    if (c.evidence.length > 0 && e.evidence.length === 0) e.evidence = c.evidence.slice()
  }
  return [...byKey.values()]
}

type DebateVerdict = 'upheld' | 'rejected' | 'unadjudicated'

function normalizeVerdict(v: unknown): DebateVerdict | null {
  if (typeof v !== 'string') return null
  const s = v.trim().toLowerCase()
  if (s === 'upheld' || s === 'rejected' || s === 'unadjudicated') return s
  return null
}

// ---------------------------------------------------------------- runWindowReview

export interface WindowReviewOptions {
  /** 精确率/召回模式：只有 PROOF 的置信阈值用它（见 proof.ts）；VERIFIER 部分不受影响 */
  precision?: 'accurate' | 'recall'
  /** true → 同时跑 PROOF（runProof 的产物并入 candidates / proofCandidates / claimSuspects）；默认 false */
  includeProof?: boolean
  /** 单次逻辑调用失败后的重试次数（默认 1） */
  maxRetries?: number
  /** 路数（默认 PROFILE.verifiers = 4） */
  passes?: number
}

export interface WindowReviewResult {
  /** 回定位成功的候选（4 路 verifier + 辩论合并代表 + completeness [+ proof]） */
  candidates: ModelCandidate[]
  /** 实际发出的逻辑调用数（含重试的尝试） */
  calls: number
  /** 其中重试次数 */
  retries: number
  warnings: string[]
  /** true = 有路降级（覆盖不足，进补跑队列） */
  partial: boolean
  /** quote 回定位失败被丢弃的候选（形状完整，blockId 可能带模型原值） */
  unanchored: ModelCandidate[]
  /** 辩论判 rejected 而丢弃的 4 路候选 */
  rejected: ModelCandidate[]
  /** 各 verifier 路是否成功（len = passes） */
  passesDetail?: { pass: number; ok: boolean; candidates: number }[]
  /** includeProof 时的 PROOF 候选与 claim_suspect（并入 candidates 的也在 proofCandidates） */
  proofCandidates?: ModelCandidate[]
  claimSuspects?: unknown[]
  /** 本窗 buildWindowContext 的 contextBudget（run-review 汇总进 runtime.json.contextBudget） */
  contextBudget?: WindowContext['contextBudget']
}

/**
 * 单窗评审：4 路 VERIFIER → DEBATE → COMPLETENESS（+ 可选 PROOF）。
 *
 * 参数：`ctxInput` 交 `buildWindowContext(bm, win, ctxInput)` 组「本窗上下文」（正文 / 书卡 / 前后章卡 /
 * 本章台账 / 机械层已知项 / 时政段），其 `.text` 作为 4+1+1 各次调用的 {{context}}。
 */
export async function runWindowReview(
  llm: LlmClient,
  bm: BookMap,
  win: Window,
  ctxInput: WindowContextInput = {},
  opts: WindowReviewOptions = {},
): Promise<WindowReviewResult> {
  const passes = Math.max(1, Math.floor(opts.passes ?? PROFILE.verifiers))
  const maxRetries = typeof opts.maxRetries === 'number' && opts.maxRetries >= 0 ? Math.floor(opts.maxRetries) : 1
  const warnings: string[] = []
  const unanchored: ModelCandidate[] = []
  const rejected: ModelCandidate[] = []
  const passesDetail: { pass: number; ok: boolean; candidates: number }[] = []

  let calls = 0
  let retries = 0

  const wctx = buildWindowContext(bm, win, ctxInput)
  const contextText = wctx.text
  const searchIds = win.blockIds.slice()

  // ---- 4 路 VERIFIER（互不可见：每路独立 prompt，只带自己的 pass 号 + 同一窗上下文） ----
  const perPass: ModelCandidate[][] = []
  for (let pass = 1; pass <= passes; pass++) {
    const prompt = renderPrompt('verifier', { pass, passes, context: contextText })
    const out = await callOnce(llm, prompt, PROFILE.verifierTemperature, maxRetries)
    calls += out.calls
    retries += out.retries
    if (!out.ok) {
      warnings.push(`VERIFIER#${pass} @${win.windowId} 失败（已重试 ${out.retries} 次）: ${out.error ?? 'unknown'}`)
      passesDetail.push({ pass, ok: false, candidates: 0 })
      perPass.push([])
      continue
    }
    const rawList = isRecord(out.value) && Array.isArray(out.value.candidates) ? out.value.candidates : []
    const got: ModelCandidate[] = []
    for (const raw of rawList) {
      const r = candidateFromRaw(bm, raw, {
        path: `window:${win.windowId}:verifier#${pass}`,
        searchBlockIds: searchIds,
      })
      if (r.candidate) got.push(r.candidate)
      else if (r.unanchored) unanchored.push(r.unanchored)
      if (r.warning) warnings.push(r.warning)
    }
    passesDetail.push({ pass, ok: true, candidates: got.length })
    perPass.push(got)
  }
  const failedPasses = passesDetail.filter((p) => !p.ok).length
  const partial = failedPasses > 0

  const verifierCandidates: ModelCandidate[] = perPass.flat()
  if (partial) warnings.push(`${win.windowId}: 降路 ${failedPasses}/${passes} 路（coverage 不足，进补跑队列）`)

  // ---- DEBATE（1 次）：输入 = 4 路候选按锚点去重后的池（带 index） ----
  const pool = buildPool(verifierCandidates)
  const poolPayload = pool.map((e) => ({
    index: e.index,
    blockId: e.blockId,
    quote: e.quote,
    summary: e.summary,
    category: e.category,
    suggestedTriage: e.suggestedTriage,
    suggestedSeverity: e.suggestedSeverity,
    paths: e.paths,
  }))
  const debatePrompt = renderPrompt('debate', {
    context: contextText,
    candidates: JSON.stringify(poolPayload),
  })
  const debateOut = await callOnce(llm, debatePrompt, PROFILE.debateTemperature, maxRetries)
  calls += debateOut.calls
  retries += debateOut.retries

  const verdictByPool = new Map<number, { verdict: DebateVerdict; reason: string }>()
  let debateOk = false
  if (debateOut.ok) {
    debateOk = true
    const rawVerdicts = isRecord(debateOut.value) && Array.isArray(debateOut.value.verdicts) ? debateOut.value.verdicts : []
    for (const rv of rawVerdicts) {
      if (!isRecord(rv)) continue
      const v = normalizeVerdict(rv.verdict) ?? 'unadjudicated'
      const reason = strOf(rv.reason).trim()
      const idxRaw = typeof rv.index === 'number' ? rv.index : Number(rv.index)
      const quote = strOf(rv.quote)
      let target = -1
      if (Number.isInteger(idxRaw) && idxRaw >= 0 && idxRaw < pool.length) {
        const e = pool[idxRaw]
        if (!quote || quote === e.quote) target = idxRaw
      }
      if (target < 0 && quote) {
        const hit = pool.find((e) => e.quote === quote)
        if (hit) target = hit.index
      }
      if (target >= 0 && !verdictByPool.has(target)) verdictByPool.set(target, { verdict: v, reason })
    }
  } else {
    warnings.push(`DEBATE @${win.windowId} 失败（已重试 ${debateOut.retries} 次）: ${debateOut.error ?? 'unknown'} → 全部候选按 unadjudicated 保留`)
  }

  const verdictOf = (c: ModelCandidate): { verdict: DebateVerdict; reason: string } => {
    const e = pool.find((p) => p.blockId === c.blockId && p.charStart === c.charStart && p.charEnd === c.charEnd)
    if (!e) return { verdict: 'unadjudicated', reason: '' }
    return verdictByPool.get(e.index) ?? { verdict: 'unadjudicated', reason: '' }
  }

  // 4 路候选：附 debate 字段；rejected 的锚点整簇丢弃
  const survived: ModelCandidate[] = []
  for (const c of verifierCandidates) {
    const v = verdictOf(c)
    if (v.verdict === 'rejected') {
      rejected.push({ ...c, debate: 'rejected' })
      continue
    }
    survived.push({ ...c, debate: v.verdict })
  }

  // 辩论合并代表：每个存活锚点 1 条 `window:<id>:debate`
  const mergedCandidates: ModelCandidate[] = []
  for (const e of pool) {
    const v = verdictByPool.get(e.index)
    if (v && v.verdict === 'rejected') continue
    const members = survived.filter((c) => c.blockId === e.blockId && c.charStart === e.charStart && c.charEnd === e.charEnd)
    if (members.length === 0) continue
    const distinctPaths = new Set(members.map((m) => m.path))
    const ev: Evidence[] = []
    const seenEv = new Set<string>()
    for (const m of members) {
      for (const it of m.evidence) {
        const k = `${it.claim}\u0000${it.support}`
        if (seenEv.has(k)) continue
        seenEv.add(k)
        ev.push(it)
      }
    }
    if (v && v.reason) ev.push({ claim: '辩论裁决', support: v.reason })
    const lead = members[0]
    const merged: ModelCandidate = {
      path: `window:${win.windowId}:debate`,
      quote: lead.quote,
      blockId: lead.blockId,
      charStart: lead.charStart,
      charEnd: lead.charEnd,
      summary: lead.summary,
      bodyMarkdown: lead.bodyMarkdown,
      category: lead.category,
      suggestedTriage: lead.suggestedTriage,
      suggestedSeverity: lead.suggestedSeverity,
      confidence: distinctPaths.size >= 2 ? 'multi_pass' : 'single_pass',
      evidence: ev,
      debate: v ? v.verdict : 'unadjudicated',
      ...(lead.suggestedEdit ? { suggestedEdit: lead.suggestedEdit } : {}),
      ...(lead.authorNote ? { authorNote: lead.authorNote } : {}),
    }
    mergedCandidates.push(merged)
  }

  // ---- COMPLETENESS（1 次）：输入 = 存活候选摘要（勿重复） ----
  const brief = survived
    .map((c, i) => ({ index: i, blockId: c.blockId, quote: c.quote, summary: c.summary }))
    .slice(0, 80)
  const completenessPrompt = renderPrompt('completeness', {
    context: contextText,
    candidates: JSON.stringify(brief),
  })
  const compOut = await callOnce(llm, completenessPrompt, 0, maxRetries)
  calls += compOut.calls
  retries += compOut.retries

  const completenessCandidates: ModelCandidate[] = []
  if (compOut.ok) {
    const rawList = isRecord(compOut.value) && Array.isArray(compOut.value.candidates) ? compOut.value.candidates : []
    for (const raw of rawList) {
      const r = candidateFromRaw(bm, raw, {
        path: `window:${win.windowId}:completeness`,
        searchBlockIds: searchIds,
      })
      if (r.candidate) completenessCandidates.push(r.candidate)
      else if (r.unanchored) unanchored.push(r.unanchored)
      if (r.warning) warnings.push(r.warning)
    }
  } else {
    warnings.push(`COMPLETENESS @${win.windowId} 失败（已重试 ${compOut.retries} 次）: ${compOut.error ?? 'unknown'}`)
  }

  const candidates: ModelCandidate[] = [...survived, ...mergedCandidates, ...completenessCandidates]

  // ---- 可选 PROOF（+1 次 → 每窗 7 次） ----
  let proofCandidates: ModelCandidate[] | undefined
  let claimSuspects: unknown[] | undefined
  if (opts.includeProof === true) {
    const { runProof } = await import('./proof.ts')
    const pr = await runProof(llm, bm, win, ctxInput, { precision: opts.precision ?? 'accurate', maxRetries })
    calls += pr.calls
    retries += pr.retries
    warnings.push(...pr.warnings)
    proofCandidates = pr.candidates
    claimSuspects = pr.claimSuspects
    candidates.push(...pr.candidates)
    unanchored.push(...pr.unanchored)
  }

  if (partial) logger.warn(`S4 ${win.windowId}: partial（降路 ${failedPasses}/${passes}）`)

  return {
    candidates,
    calls,
    retries,
    warnings,
    partial,
    unanchored,
    rejected,
    passesDetail,
    ...(proofCandidates ? { proofCandidates } : {}),
    ...(claimSuspects ? { claimSuspects } : {}),
    contextBudget: wctx.contextBudget,
  }
}
