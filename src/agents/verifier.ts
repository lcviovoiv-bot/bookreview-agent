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
import { isAuthError, prefixFirstMessages } from '../llm/index.ts'
import { BrError } from '../util/errors.ts'
import { blockById, resolveQuote } from '../structure/anchors.ts'
import { logger } from '../util/logger.ts'
import { errMsg } from '../util/errors.ts'
import { buildWindowContext } from './context.ts'
import type { WindowContextInput, WindowContext } from './context.ts'
import { renderPrompt, renderPromptSegments, splitPromptSegments } from './prompts.ts'
import type { PromptSegments } from './prompts.ts'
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
  // v2.0 §3.3：把模型候选自带的程序可验证字段转成 Basis（封堵自由文本正则后门后，
  // reproducibleEvidence 只认程序证据）。secondQuote 必须在本书中经 anchorQuote 回定位成功
  // 才写入 secondAnchor；ruleId 为稳定规则 id。二者都不是 evidence 自由文本。
  const basis: Record<string, unknown> = {}
  const rid = strOf(r.ruleId).trim()
  // P1-5：只接受标准规则号格式（R-*/C-*/KB-*/F-*/REVIEW:*），防止模型自由文本幻觉冒充程序可复现 ruleId。
  // REVIEW:<category> 是评测夹具（tools/make-eval-fixtures.ts）给「审读组」候选生成的标准 id 形态
  // —— 之前被本正则误杀 → 40 条 VERIFIER 候选的 basis.ruleId 全丢 → clusterHasReproducibleEvidence 假
  // → multi_pass 升不上去 → eval 的 review-blocker-critical-recall 从 40/40 掉到 10/40（已复现）。
  if (/^(?:R|C|KB|F)-[A-Z0-9-]+$/.test(rid) || /^REVIEW:[a-z][a-z_-]*$/i.test(rid)) basis.ruleId = rid
  const secondQuote = strOf(r.secondQuote).trim()
  if (secondQuote.length > 0) {
    // anchorQuote 只搜显式给定的 blockId / searchBlockIds；第二锚点在别章，故传全书块 id
    const secondHit = anchorQuote(bm, undefined, secondQuote, bm.blocks.map((b) => b.blockId))
    if (secondHit) basis.secondAnchor = { blockId: secondHit.blockId, exact: secondQuote }
  }
  // D-100：空白折叠回定位后，候选 quote 必须写成块内真实切片，确保
  // block.text.slice(charStart, charEnd) === c.quote 恒真（不改写任何非空白字符）。
  const anchoredQuote = hit ? (blockById(bm, hit.blockId)?.text.slice(hit.charStart, hit.charEnd) ?? quote) : quote
  const base: ModelCandidate = {
    path: o.path,
    quote: anchoredQuote,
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
    ...(Object.keys(basis).length > 0
      ? { basis: { ...basis, ...(isRecord(o.extra?.basis) ? o.extra.basis : {}) } }
      : {}),
  }
  if (!hit) {
    return { unanchored: base, warning: `${o.path}: quote 回定位失败（已丢弃）: ${quote.slice(0, 40)}` }
  }
  return { candidate: base }
}

// ---------------------------------------------------------------- 有界并发（DAG 层）

/** 有界并发 map：保留输入顺序，worker 抛错时短路其余任务（401 等致命错误原样上抛）。 */
export async function mapBounded<T, R>(items: readonly T[], limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const n = items.length
  if (n === 0) return []
  const cap = Math.max(1, Math.min(n, Math.floor(limit) > 0 ? Math.floor(limit) : n))
  const out = new Array<R>(n)
  let cursor = 0
  let fatal: unknown = undefined
  const runners: Promise<void>[] = []
  for (let i = 0; i < cap; i++) {
    runners.push((async () => {
      for (;;) {
        if (fatal !== undefined) return
        const idx = cursor++
        if (idx >= n) return
        try { out[idx] = await worker(items[idx]!, idx) }
        catch (e) { fatal = e; return }
      }
    })())
  }
  await Promise.all(runners)
  if (fatal !== undefined) throw fatal
  return out
}

/** pass → 正交透镜模板（1..4；超过 4 路时循环复用）。 */
export const VERIFIER_LENSES = ['verifier-lens1', 'verifier-lens2', 'verifier-lens3', 'verifier-lens4'] as const

type LensPromptTask = Parameters<typeof renderPrompt>[0]

function assertLensTask(task: string): LensPromptTask {
  return task as LensPromptTask
}

/**
 * 四路结论一致判断。按锚点比较四路候选的「问题集合」（blockId + 逐字 quote + category +
 * suggestedTriage + suggestedSeverity）；所有成功路集合完全相同即一致（含全空），无需 DEBATE。
 */
export function lensesUnanimous(perPass: readonly (readonly ModelCandidate[])[]): boolean {
  const successful = perPass.filter((list) => Array.isArray(list))
  if (successful.length === 0) return true // 全路失败：池空，辩论无意义
  const keyOf = (c: ModelCandidate): string => [c.blockId, c.quote, c.category, c.suggestedTriage, c.suggestedSeverity].join('\u0000')
  const signature = successful[0]!.map(keyOf).sort().join('\u0001')
  return successful.slice(1).every((list) => list.map(keyOf).sort().join('\u0001') === signature)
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
  prompt: string | PromptSegments,
  temperature: number,
  maxRetries: number,
  role?: string,
): Promise<CallOutcome> {
  // v2.0 Prefix-First（§3.2.1）：三段式消息 [system, shared?, task?]。
  // 传 PromptSegments 时用其分段；传整串（兼容旧调用点）时按 `## 上下文` 小节回退拆分。
  const seg: PromptSegments = typeof prompt === 'string' ? splitPromptSegments(prompt) : prompt
  const messages = prefixFirstMessages(seg)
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
      const r = role
        ? await llm.chatJsonForRole<unknown>(messages, { role, temperature })
        : await llm.chatJson<unknown>(messages, { temperature })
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
  /** 四路透镜 DAG 并发上限（默认 4；≤0 表示不限制，仍按 pass 数封顶） */
  concurrency?: number
  /** true → 四路使用 verifier-lens1..4 正交模板；默认 false（沿用 verifier.md，保护既有调用账） */
  lenses?: boolean
  /** v2.0：四路结论一致时短路 DEBATE；默认 false（保留 v1.7 每窗 7 次调用账） */
  skipDebateOnUnanimous?: boolean
  /** P0-5：编辑额外要求（由 userPromptSection 格式化，注入 VERIFIER/DEBATE/COMPLETENESS/PROOF 的 task 段） */
  userPrompt?: string
  /** v2.2 exhaustive：独立轮次（1/2）与全量模式（不截断 completeness 候选池） */
  round?: 1 | 2
  exhaustive?: boolean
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
  /** v2.0：四路透镜是否结论一致而短路 DEBATE（callOnce 未发 DEBATE 请求） */
  debateSkipped?: boolean
  /** v2.0：DEBATE 短路原因（'emptyPool' | 'unanimous' | undefined） */
  debateSkipReason?: 'emptyPool' | 'unanimous'
  /** v2.0：四路透镜实际采用的模板（顺序 = pass 1..passes） */
  lensesUsed?: string[]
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
  // v2.2 第二轮独立视角：只改渲染后的系统提示（task 段），第一轮候选 id 不进入第二轮提示词。
  const ROUND2_BADGE = '你是第二轮独立审稿人，不知道第一轮结论；请逐字依据当前正文独立作答，不要提及上一轮候选。'
  const markRound = (prompt: PromptSegments): PromptSegments => {
    if (opts.round === 2) prompt.task = `${prompt.task}\n\n${ROUND2_BADGE}`
    return prompt
  }

  // ---- 4 路正交透镜（互不可见：每路独立 prompt，只带自己的 pass 号 + 同一窗上下文） ----
  // 有界并发 + 401 原样上抛；promise 顺序与 pass 号一致，调用账与 v1.7 相同（4 次逻辑调用）。
  // 默认（未显式传 lenses）：保留原 verifier.md 模板，避免改变既有 prompt 契约与调用账测试；
  // 显式 lenses:true 时启用四份正交透镜（v2.0 Phase 1）。
  const concurrency = opts.concurrency ?? VERIFIER_LENSES.length
  const lensesUsed: string[] = []
  const injectUp = (seg: PromptSegments): PromptSegments => {
    if (typeof opts.userPrompt !== 'string' || opts.userPrompt.trim() === '') return seg
    const up = opts.userPrompt.trim()
    const ruleIdx = seg.task.indexOf('## 输出规则')
    seg.task = ruleIdx >= 0
      ? `${seg.task.slice(0, ruleIdx)}${up}\n\n${seg.task.slice(ruleIdx)}`
      : (seg.task ? `${seg.task}\n\n${up}` : up)
    return seg
  }
  const passResults = await mapBounded(Array.from({ length: passes }, (_, i) => i + 1), concurrency, async (pass) => {
    const lens = opts.lenses === true ? VERIFIER_LENSES[(pass - 1) % VERIFIER_LENSES.length]! : 'verifier'
    lensesUsed[pass - 1] = lens
    const prompt = markRound(injectUp(renderPromptSegments(assertLensTask(lens), { pass, passes, context: contextText })))
    // v2.0 角色入口：VERIFIER 槽位（默认同一 dsapi，temperature 与 PROFILE 一致）。
    const out = await callOnce(llm, prompt, PROFILE.verifierTemperature, maxRetries, 'VERIFIER')
    if (!out.ok) {
      return { pass, out, got: [] as ModelCandidate[] }
    }
    const rawList = isRecord(out.value) && Array.isArray(out.value.candidates) ? out.value.candidates : []
    const got: ModelCandidate[] = []
    for (const raw of rawList) {
      const r = candidateFromRaw(bm, raw, {
        path: `window:${win.windowId}${opts.round ? `:r${opts.round}` : ''}:verifier#${pass}`,
        searchBlockIds: searchIds,
      })
      if (r.candidate) got.push(r.candidate)
      else if (r.unanchored) unanchored.push(r.unanchored)
      if (r.warning) warnings.push(r.warning)
    }
    return { pass, out, got }
  })

  const perPass: ModelCandidate[][] = []
  for (const { pass, out, got } of passResults) {
    calls += out.calls
    retries += out.retries
    if (!out.ok) {
      warnings.push(`VERIFIER#${pass} @${win.windowId} 失败（已重试 ${out.retries} 次）: ${out.error ?? 'unknown'}`)
      passesDetail.push({ pass, ok: false, candidates: 0 })
      perPass.push([])
      continue
    }
    passesDetail.push({ pass, ok: true, candidates: got.length })
    perPass.push(got)
  }
  const failedPasses = passesDetail.filter((p) => !p.ok).length
  const partial = failedPasses > 0

  const verifierCandidates: ModelCandidate[] = perPass.flat()
  if (partial) warnings.push(`${win.windowId}: 降路 ${failedPasses}/${passes} 路（coverage 不足，进补跑队列）`)

  // ---- DEBATE（1 次，可确定性短路）：输入 = 4 路候选按锚点去重后的池（带 index） ----
  const pool = buildPool(verifierCandidates)
  let debateSkipped = false
  let debateSkipReason: 'emptyPool' | 'unanimous' | undefined
  if (pool.length === 0) {
    // v1.7 默认调用账：空池仍跑 DEBATE（保持 4+1+1）。v2.0 可在 opts 里声明跳过。
    if (opts.skipDebateOnUnanimous === true) {
      debateSkipped = true
      debateSkipReason = 'emptyPool'
    }
  } else if (opts.skipDebateOnUnanimous === true && lensesUnanimous(perPass)) {
    debateSkipped = true
    debateSkipReason = 'unanimous'
  }

  const verdictByPool = new Map<number, { verdict: DebateVerdict; reason: string }>()
  let debateOk = false
  if (!debateSkipped) {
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
    const debatePrompt = markRound(injectUp(renderPromptSegments('debate', {
      context: contextText,
      candidates: JSON.stringify(poolPayload),
    })))
    const debateOut = await callOnce(llm, debatePrompt, PROFILE.debateTemperature, maxRetries, 'DEBATE')
    calls += debateOut.calls
    retries += debateOut.retries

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
  } else {
    warnings.push(`DEBATE @${win.windowId} 确定性跳过（${debateSkipReason}）`)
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

  // 辩论合并代表：每个存活锚点 1 条 `window:<id>:debate`；短路时仍确定性生成（保持候选形状）。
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
      path: `window:${win.windowId}${opts.round ? `:r${opts.round}` : ''}:debate`,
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
      ...(lead.basis ? { basis: lead.basis } : {}),
      ...(lead.suggestedEdit ? { suggestedEdit: lead.suggestedEdit } : {}),
      ...(lead.authorNote ? { authorNote: lead.authorNote } : {}),
    }
    mergedCandidates.push(merged)
  }

  // ---- COMPLETENESS（1 次）：输入 = 存活候选摘要（勿重复） ----
  const brief = survived
    .map((c, i) => ({ index: i, blockId: c.blockId, quote: c.quote, summary: c.summary }))
    .slice(0, opts.exhaustive === true ? undefined : 80)
  const completenessPrompt = markRound(injectUp(renderPromptSegments('completeness', {
    context: contextText,
    candidates: JSON.stringify(brief),
  })))
  const compOut = await callOnce(llm, completenessPrompt, 0, maxRetries, 'CHANNEL')
  calls += compOut.calls
  retries += compOut.retries

  const completenessCandidates: ModelCandidate[] = []
  if (compOut.ok) {
    const rawList = isRecord(compOut.value) && Array.isArray(compOut.value.candidates) ? compOut.value.candidates : []
    for (const raw of rawList) {
      const r = candidateFromRaw(bm, raw, {
        path: `window:${win.windowId}${opts.round ? `:r${opts.round}` : ''}:completeness`,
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
    const pr = await runProof(llm, bm, win, ctxInput, {
      precision: opts.precision ?? 'accurate',
      maxRetries,
      ...(opts.userPrompt ? { userPrompt: opts.userPrompt } : {}),
    })
    calls += pr.calls
    retries += pr.retries
    warnings.push(...pr.warnings)
    proofCandidates = pr.candidates
    claimSuspects = pr.claimSuspects
    candidates.push(...pr.candidates)
    unanchored.push(...pr.unanchored)
  }

  if (partial) logger.warn(`S4 ${win.windowId}: partial（降路 ${failedPasses}/${passes}）`)

  // v2.2：轮次元数据（decisive 轮次）；rejected / unanchored 也必须带 round，供全量候选账对账。
  if (opts.round === 1 || opts.round === 2) {
    for (const c of candidates) c.round = opts.round
    for (const c of rejected) c.round = opts.round
    for (const c of unanchored) c.round = opts.round
  }

  return {
    candidates,
    calls,
    retries,
    warnings,
    partial,
    unanchored,
    rejected,
    passesDetail,
    debateSkipped,
    debateSkipReason,
    lensesUsed,
    ...(proofCandidates ? { proofCandidates } : {}),
    ...(claimSuspects ? { claimSuspects } : {}),
    contextBudget: wctx.contextBudget,
  }
}
