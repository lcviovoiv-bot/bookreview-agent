/**
 * store/effective.ts —— `review.effective.json` 有效视图：`review.json` 快照 + `actions.jsonl` 的纯函数重放（B1-01）。
 *
 * 依据：
 *  - v1.7 §7.0 两层文件（快照只读；有效视图 = 快照 + actions 重放，唯一裁决输入）
 *  - v1.7 §7.1 两段式确认 + 确认后定级表（`severity = severityOverride ?? 表值`；hint 行禁调级；长尾候选仅 MINOR↔MAJOR）
 *  - v1.7 §8A.2 / §8A.4（`edit` 的 `offsetsAfter` → `location.work`；`undo` 带 `targetActionId`；`seen` 仅 risk）
 *  - v1.7 §8B.2 Verdict 四档（未修 = `editorState ∈ {open, stale}` 且 `triage === 'error'` 的 BLOCKER / CRITICAL）
 *  - docs/CONTRACTS.md §8（`replay(snapshot, actions): EffectiveDocument`，纯函数、幂等、确定性）
 *
 * 设计要点（实现备忘，供审查）：
 *  1. 重放是**折叠**：按 `seq` 顺序对每个 commentId 维护一份派生状态（editorState / triage / confirmState /
 *     severityOverride / location.work / seen），最后物化成 EffectiveDocument。除派生字段外，快照字段逐字保留；
 *     `location.work` 总是被派生（初始 = `location.book` 的 `{blockId,charStart,charEnd}`，v1.7 §7.0）。
 *  2. `undo` = 「把目标 action 视作未发生」：先扫描全部 undo，收集被撤销（cancelled）的 action 下标集合，
 *     折叠时跳过它们；undo 自身不产生状态变化。批量撤销（目标或 undo 带 `batchId`）会取消同 `batchId` 的整批动作。
 *     被撤销的 `edit` 因而完全不生效（editorState / location.work / confirmState 回到该 action 之前）。
 *  3. `severity` 是派生的：`severityOverride ?? baseSeverity`。`baseSeverity` 在 adopt 确认时取
 *     `defaultConfirmSeverity(c)`（可由调用方注入），dismiss 时回到快照值。调级校验的 ±1 基准 = 该 `baseSeverity`
 *     （注入实现与内置校验同源，F5）。
 *  4. `applyOne(effective, action)` 是增量入口：内部沿用生成该 effective 的 (snapshot, actions) 再追加一条重放，
 *     与全量 `replay` **逐字段一致**（同一实现，无第二套逻辑）；`replay` 生成的文档在 WeakMap 里登记历史。
 *     **兜底路径**（反序列化后的 effective，无历史）：先跑 `validateAction`，再走与 `fold` 同一批处理器
 *     （`doBatchAdopt` 的 A 类红线 / `doDismiss` 的 confirmed 门禁 / risk 门禁 → 两条路径同口径，F2）。
 *  5. 幂等 / 确定性：不写时间、不用随机数；同一输入两次调用 `canonical` sha256 相同。
 *  6. 状态机（F3/F4/F8）：
 *     - risk 待核条：只可 `seen`；`dismiss` / `edit` 抛 `ACTION_INVALID`（adopt 为 no-op）；
 *     - 已确认（confirmState=confirmed）或已 adopted 的条目不得 `dismiss` → `DISMISS_FORBIDDEN`（回退用 undo）；
 *     - hint 禁用词合理引用行（ruleTag=banned_word_legit_quote）两动作互斥：只有 `open + pending` 可 `mark_needs_fix`，
 *       已 dismissed / edited / stale / confirmed 的再 `mark_needs_fix` → `MARK_NEEDS_FIX_INVALID`；
 *       `mark_needs_fix` 之后 `dismiss` → `DISMISS_FORBIDDEN`；
 *     - bad batch（`batch_adopt` 含非 A 类）→ `BATCH_FORBIDDEN`。
 *  7. `offsetsAfter[cid] === null`（锚点失效）→ 仅对**未处理**条目（open / stale）置 `editorState='stale'`；
 *     已处理条目（adopted / dismissed / edited）**保持原 editorState**（stale 不覆盖已处理态，口径裁定，见 DECISIONS）。
 *
 * 错误（BrError code）：`SEQ_GAP` / `SEQ_DUP`（seq 非连续单调）、`ACTION_INVALID`、`COMMENT_NOT_FOUND`、
 * `UNDO_TARGET_MISSING` / `UNDO_TARGET_NOT_FOUND` / `UNDO_TARGET_INVALID`、`OVERRIDE_FORBIDDEN`、`SEEN_INVALID`、
 * `MARK_NEEDS_FIX_INVALID`、`DISMISS_FORBIDDEN`、`BATCH_FORBIDDEN`、`HISTORY_MISSING`。
 */
import type {
  ActionRecord,
  ConfirmState,
  EffectiveDocument,
  EditorState,
  ReviewComment,
  ReviewDocument,
  ReviewStats,
  Severity,
  Triage,
  Verdict,
  VerdictConfidence,
  VerdictLevel,
  WorkLocation,
} from '../contracts.ts'
import { ACTION_POLICIES, SEVERITIES, TRIAGES } from '../contracts.ts'
import { BrError } from '../util/errors.ts'
import { sha256 } from '../util/hash.ts'
import { canonical } from '../util/json.ts'
import { validateAction } from './actions.ts'

// ---------------------------------------------------------------- 常量 / 规则助手

/** 严重度 ordinal：0 = BLOCKER … 4 = SUGGESTION（±1 级 = ordinal 差 1）。 */
export function severityRank(s: Severity): number {
  const i = SEVERITIES.indexOf(s)
  return i < 0 ? SEVERITIES.length : i
}

/** 该条是否为「初始 triage=hint 的 rule_k 禁用词合理引用行」（v1.7：只有 dismiss / mark_needs_fix 两个动作，禁调级）。 */
export function isHintLegitQuote(c: Pick<ReviewComment, 'ruleTag'>): boolean {
  return c.ruleTag === 'banned_word_legit_quote'
}

/**
 * 该条是否为 `PROOF_BOOK` 长尾候选（v1.7 归 B 类）：
 * `origin ∈ {model, rule}` 且 `basis` 非 `basis.pack` 且 `actionPolicy === 'confirm'`。
 * 终检可机器判定；这类条目确认后禁 BLOCKER / CRITICAL，调级仅 MINOR ↔ MAJOR。
 */
export function isLongtailCandidate(c: Pick<ReviewComment, 'origin' | 'actionPolicy' | 'basis'>): boolean {
  return (c.origin === 'model' || c.origin === 'rule') && c.actionPolicy === 'confirm' && !(c.basis && c.basis.pack)
}

/** `basis.pack.packId` → 确认后默认级别（§7.1 定级表；M-K1 的两种可机器判定的升级 `ruleTag` 单独处理）。 */
const PACK_DEFAULT_SEVERITY: Record<string, Severity> = {
  'M-K2': 'BLOCKER', // 涉政表述 / 重要讲话引文
  'M-K3': 'BLOCKER', // 法规名称 / 文号 / 条款 / 时效
  'M-K2N': 'CRITICAL', // 人事任职 / 旧提法 / supersedes 旧版表述
  'M-K1': 'MAJOR', // 纪年 / 地名 / 规范词
  'M-K4': 'MAJOR', // 出版标准 / 体例
  'M-K5': 'MAJOR', // 社内资产
}

/** M-K1 中只有这两种 `ruleTag` 可升 BLOCKER（其余一律 MAJOR）。 */
const MK1_BLOCKER_RULE_TAGS: readonly string[] = ['era_mismatch', 'place_admin_error']

/**
 * 确认后定级表默认值（§7.1，内置兜底；`fuse/verdict.ts` 的 `defaultConfirmSeverity` 可经 `ReplayOptions` 注入覆盖）。
 * 口径：
 *  - `banned_word_legit_quote`（hint 行）→ MINOR；
 *  - `origin: rule_k` / 带 `basis.pack` → 按 `packId`：M-K2 / M-K3 → BLOCKER，M-K2N → CRITICAL，
 *    M-K1 → MAJOR（`era_mismatch` / `place_admin_error` → BLOCKER），M-K4 / M-K5 → MAJOR，其它 → MAJOR；
 *  - 长尾候选（非 pack 的 model/rule confirm）→ 快照已是 MAJOR（命中词表且影响语义）则 MAJOR，否则 MINOR；
 *  - 其它 confirm（含 `llm` 字段的题录，origin mechanical）→ `ruleTag === 'gbt7714_hard'` 时 BLOCKER，否则 MAJOR；
 *  - 其余情况回退到快照 `severity`。
 */
export function defaultConfirmSeverity(c: ReviewComment): Severity {
  if (isHintLegitQuote(c)) return 'MINOR'
  const packId = c.basis?.pack?.packId
  if (c.origin === 'rule_k' || packId) {
    if (packId === 'M-K1') return c.ruleTag && MK1_BLOCKER_RULE_TAGS.includes(c.ruleTag) ? 'BLOCKER' : 'MAJOR'
    if (packId && PACK_DEFAULT_SEVERITY[packId]) return PACK_DEFAULT_SEVERITY[packId] as Severity
    return 'MAJOR'
  }
  if (c.actionPolicy === 'confirm') {
    if (isLongtailCandidate(c)) return c.severity === 'MAJOR' ? 'MAJOR' : 'MINOR'
    if (c.ruleTag === 'gbt7714_hard') return 'BLOCKER'
    return 'MAJOR'
  }
  return c.severity
}

export interface OverrideCheck {
  ok: boolean
  reason?: string
}

/**
 * 调级校验（§7.1 / §8A.3，内置兜底；`fuse/verdict.ts` 的 `canOverrideSeverity` 可注入覆盖）。
 *  - 仅 `editorState === 'adopted'` 或 `confirmState === 'confirmed'` 的条目可调；
 *  - 初始 hint 的 rule_k 禁用词合理引用行（`ruleTag: banned_word_legit_quote`）禁调；
 *  - A 类（`actionPolicy: 'auto'`）不适用 `severityOverride`（矩阵：A 类「severityOverride 不适用」）；
 *  - `PROOF_BOOK` 长尾候选只允许 MINOR ↔ MAJOR（禁 BLOCKER / CRITICAL / SUGGESTION）；
 *  - 其余最多相对「调级基准」调 ±1 级（按五级 ordinal 相邻）。调级基准默认取内置 `defaultConfirmSeverity(c)`；
 *    `replay` 在 adopt 时用**调用方注入的** `defaultConfirmSeverity` 算出的 `st.baseSeverity`，并经 `baseSeverity`
 *    参数传给本函数（F5：注入实现与内置校验走同一基准，不同源时会出现「注入算 CRITICAL、内置按 MAJOR 判」的错位）。
 */
export function canOverrideSeverity(c: ReviewComment, next: Severity, baseSeverity?: Severity): OverrideCheck {
  if (!SEVERITIES.includes(next)) return { ok: false, reason: `未知级别 ${String(next)}` }
  const confirmed = c.editorState === 'adopted' || c.confirmState === 'confirmed'
  if (!confirmed) return { ok: false, reason: '仅已确认（editorState=adopted 或 confirmState=confirmed）的条目可调级' }
  if (isHintLegitQuote(c)) return { ok: false, reason: '初始 hint 的 rule_k 禁用词合理引用行禁止调级' }
  if (c.actionPolicy === 'auto') return { ok: false, reason: 'A 类自动修改条目不适用 severityOverride' }
  if (isLongtailCandidate(c)) {
    if (next === 'MINOR' || next === 'MAJOR') return { ok: true }
    return { ok: false, reason: 'PROOF_BOOK 长尾候选 severityOverride 仅允许 MINOR ↔ MAJOR' }
  }
  const base = baseSeverity && SEVERITIES.includes(baseSeverity) ? baseSeverity : defaultConfirmSeverity(c)
  const d = severityRank(next) - severityRank(base)
  if (Math.abs(d) <= 1) return { ok: true }
  return { ok: false, reason: `最多相对调级基准（${base}）调 1 级，${base} → ${next} 跨 ${Math.abs(d)} 级` }
}

/** 统计（按**有效视图**重算）：total / byTriage（有效 triage 分布）/ bySeverity（含 override 后的最终级别）/ byPolicy。 */
export function computeStats(comments: readonly ReviewComment[]): ReviewStats {
  const byTriage = { error: 0, suspected: 0, hint: 0, risk: 0 } as Record<Triage, number>
  const bySeverity = { BLOCKER: 0, CRITICAL: 0, MAJOR: 0, MINOR: 0, SUGGESTION: 0 } as Record<Severity, number>
  const byPolicy = { auto: 0, confirm: 0, advice: 0, risk: 0 } as Record<'auto' | 'confirm' | 'advice' | 'risk', number>
  for (const c of comments) {
    if (TRIAGES.includes(c.triage)) byTriage[c.triage] += 1
    if (SEVERITIES.includes(c.severity)) bySeverity[c.severity] += 1
    if (ACTION_POLICIES.includes(c.actionPolicy)) byPolicy[c.actionPolicy] += 1
  }
  return { total: comments.length, byTriage, bySeverity, byPolicy }
}

/** 未修 = `editorState ∈ {open, stale}` 且 `triage === 'error'`（adopted / dismissed / edited 视为已处理，v1.7 §8B.2）。 */
export function isUnprocessedError(c: Pick<ReviewComment, 'editorState' | 'triage'>): boolean {
  return (c.editorState === 'open' || c.editorState === 'stale') && c.triage === 'error'
}

function shortNote(c: ReviewComment): string {
  const s = (c.summary ?? '').replace(/\s+/g, ' ').trim()
  return `${c.severity} · ${s.length > 80 ? s.slice(0, 79) + '…' : s}`
}

/**
 * Verdict 重算（§8B.2 四档；内置同规则实现；可由 `ReplayOptions.computeVerdict` 注入替换）。
 * 档位（按未修 `triage: error` 条目计数）：
 *  - 需重构：未修 BLOCKER ≥ 4 或 未修 CRITICAL ≥ 10
 *  - 大修：未修 BLOCKER 1–3 或 未修 CRITICAL 6–9（且未达需重构）
 *  - 小修：未修 BLOCKER 0 且 未修 CRITICAL 1–5
 *  - 可进入编校：0 / 0
 * 置信：`高` = 3 条依据均为 multi_pass；`中` = 3 条但含 single_pass；`低` = 依据 < 3 条。
 * basis = 未修 error 条目按 severity（BLOCKER 先）再 commentId 排序取前 3（不足 3 条如实给出已有关键条，报告层据 basis.length 标「依据不足」）。
 */
export function computeVerdict(doc: Pick<ReviewDocument, 'comments'>): Verdict {
  const comments = doc.comments ?? []
  const unprocessed = comments.filter(c => isUnprocessedError(c))
  const blockers = unprocessed.filter(c => c.severity === 'BLOCKER').length
  const criticals = unprocessed.filter(c => c.severity === 'CRITICAL').length

  let level: VerdictLevel
  if (blockers >= 4 || criticals >= 10) level = '需重构'
  else if (blockers >= 1 || criticals >= 6) level = '大修'
  else if (criticals >= 1) level = '小修'
  else level = '可进入编校'

  const sorted = unprocessed
    .slice()
    .sort((a, b) => severityRank(a.severity) - severityRank(b.severity) || (a.commentId < b.commentId ? -1 : a.commentId > b.commentId ? 1 : 0))
  const key = sorted.slice(0, 3)
  const basis = key.map(c => ({ commentId: c.commentId, note: shortNote(c) }))

  let confidence: VerdictConfidence
  if (basis.length < 3) confidence = '低'
  else confidence = key.every(c => c.confidence === 'multi_pass') ? '高' : '中'

  return { level, confidence, basis }
}

// ---------------------------------------------------------------- 重放

export interface ReplayOptions {
  /** 确认后默认定级表（默认用内置 `defaultConfirmSeverity`）。 */
  defaultConfirmSeverity?: (c: ReviewComment) => Severity
  /** 调级校验（默认用内置 `canOverrideSeverity`）。 */
  canOverrideSeverity?: (c: ReviewComment, next: Severity) => OverrideCheck
  /** Verdict 重算（默认用内置 `computeVerdict`）。 */
  computeVerdict?: (doc: ReviewDocument) => Verdict
}

interface InitialFields {
  triage: Triage
  severity: Severity
  confirmState: ConfirmState | undefined
  editorState: EditorState
  override: Severity | null
  overrideReason: string | null
}

interface CommentState {
  base: ReviewComment
  initial: InitialFields
  editorState: EditorState
  triage: Triage
  confirmState: ConfirmState | undefined
  baseSeverity: Severity
  override: Severity | null
  overrideReason: string | null
  work: WorkLocation
  seen: boolean
}

const ACTION_KINDS_KNOWN: ReadonlySet<string> = new Set([
  'adopt', 'dismiss', 'edit', 'batch_adopt', 'undo', 'override_severity', 'seen', 'mark_needs_fix',
])

/**
 * 运行时可接受的动作形状（比冻结契约 `ActionRecord` 宽两处，二者均为「只加可选字段」的兼容扩展）：
 *  - `commentIds?: string[]`：`batch_adopt` 整批清单（契约 `commentId` 只有单数）；
 *  - `offsetsAfter?: Record<string, WorkLocation | null>`：`null` = 该条锚点失效（§8A.2 stale），写读两侧同一口径（F1）。
 */
export type ActionRecordWithBatch = Omit<ActionRecord, 'offsetsAfter'> & {
  commentIds?: string[]
  offsetsAfter?: Record<string, WorkLocation | null>
}
export type AnyActionRecord = ActionRecord | ActionRecordWithBatch

/**
 * seq 必须从 1 起连续单调：重复 → `SEQ_DUP`；缺号（含首条不是 1）→ `SEQ_GAP`。
 * `readActions` 与 `replay` 共用（同一规则，不留第二套口径）。
 */
export function assertSeqContiguous(actions: readonly Pick<ActionRecord, 'seq' | 'actionId' | 'action'>[]): void {
  let last = 0
  for (const a of actions) {
    const s = a.seq
    if (typeof s !== 'number' || !Number.isInteger(s) || s < 1) {
      throw new BrError('SEQ_GAP', `actions seq 必须为从 1 起的整数，实际 ${String(s)}（actionId=${String(a.actionId)}）`)
    }
    if (s === last || s < last) {
      throw new BrError('SEQ_DUP', `actions seq 重复或乱序：${s} 出现在 ${last} 之后（actionId=${String(a.actionId)}）`)
    }
    if (s > last + 1) {
      throw new BrError('SEQ_GAP', `actions seq 缺号：期望 ${last + 1}，实际 ${s}（actionId=${String(a.actionId)}）`)
    }
    last = s
  }
}

function cloneComment(c: ReviewComment): ReviewComment {
  return structuredClone(c)
}

/**
 * 取条目的工作偏移（`location.work ?? location.book`），**防御式**（rev-dr D-4）：
 * 真实数据里 location / location.book / 各偏移字段都可能缺键或为 null，直接解构会在重放期抛
 * TypeError（viewer 起不来）。取不到合法偏移时回退到**空占位**（blockId ''、偏移 0）——
 * 与 fuse 的「无锚点 risk 合法空 location」同口径，调用方按「未定位」处理，不崩。
 */
function pickWorkLoc(c: ReviewComment): WorkLocation {
  const EMPTY: WorkLocation = { blockId: '', charStart: 0, charEnd: 0 }
  const loc = (c as { location?: unknown } | null | undefined)?.location as
    | { work?: unknown; book?: unknown }
    | null
    | undefined
  if (!loc || typeof loc !== 'object') return EMPTY
  const pick = (v: unknown): WorkLocation | null => {
    if (!v || typeof v !== 'object') return null
    const o = v as Record<string, unknown>
    if (typeof o.blockId !== 'string' || o.blockId.length === 0) return null
    if (typeof o.charStart !== 'number' || !Number.isFinite(o.charStart)) return null
    if (typeof o.charEnd !== 'number' || !Number.isFinite(o.charEnd)) return null
    if (o.charStart < 0 || o.charEnd < o.charStart) return null
    return { blockId: o.blockId, charStart: o.charStart, charEnd: o.charEnd }
  }
  return pick(loc.work) ?? pick(loc.book) ?? EMPTY
}

function initState(c: ReviewComment): CommentState {
  const base = cloneComment(c)
  const confirmState: ConfirmState | undefined = base.confirmState ?? (base.actionPolicy === 'confirm' ? 'pending' : undefined)
  const work: WorkLocation = pickWorkLoc(base)
  return {
    base,
    initial: {
      triage: base.triage,
      severity: base.severity,
      confirmState,
      editorState: base.editorState,
      override: base.severityOverride ?? null,
      overrideReason: base.severityOverrideReason ?? null,
    },
    editorState: base.editorState,
    triage: base.triage,
    confirmState,
    baseSeverity: base.severity,
    override: base.severityOverride ?? null,
    overrideReason: base.severityOverrideReason ?? null,
    work,
    seen: false,
  }
}

function materialize(st: CommentState): ReviewComment {
  const c = cloneComment(st.base)
  c.editorState = st.editorState
  if (st.confirmState !== undefined) c.confirmState = st.confirmState
  c.triage = st.triage
  c.severity = st.override ?? st.baseSeverity
  if (st.override !== null) {
    c.severityOverride = st.override
    c.severityOverrideReason = st.overrideReason
  }
  const prevLoc = (c as { location?: unknown }).location
  c.location = {
    ...(prevLoc && typeof prevLoc === 'object' ? (prevLoc as object) : {}),
    work: { blockId: st.work.blockId, charStart: st.work.charStart, charEnd: st.work.charEnd },
  } as ReviewComment['location']
  return c
}

/**
 * 解析全部 undo：返回被撤销（视为未发生）的 action 下标集合。
 *  - `targetActionId` 必填，必须指向**先前**存在的非 undo 动作；
 *  - 目标为 `batch_adopt`（或目标带 `batchId`）→ 同 `batchId` 的整批动作一并取消；
 *  - undo 自身带 `batchId` → 同 `batchId` 的整批动作取消。
 */
function resolveCancelled(actions: readonly ActionRecordWithBatch[]): Set<number> {
  const idxById = new Map<string, number>()
  for (let i = 0; i < actions.length; i++) {
    const a = actions[i]!
    if (typeof a.actionId === 'string' && a.actionId) idxById.set(a.actionId, i)
  }
  const cancelled = new Set<number>()
  const cancelBatch = (b: string | undefined, before: number) => {
    if (!b) return
    for (let j = 0; j < before; j++) {
      const x = actions[j]!
      if (x.action !== 'undo' && x.batchId === b) cancelled.add(j)
    }
  }
  for (let i = 0; i < actions.length; i++) {
    const a = actions[i]!
    if (a.action !== 'undo') continue
    // undo 必带 targetActionId（§8A.4）；target 必须指向它之前的一条非 undo 动作
    if (!a.targetActionId) throw new BrError('UNDO_TARGET_MISSING', `undo seq=${a.seq} 必带 targetActionId`)
    const ti = idxById.get(a.targetActionId)
    if (ti === undefined) throw new BrError('UNDO_TARGET_NOT_FOUND', `undo seq=${a.seq} 的 targetActionId=${a.targetActionId} 不存在`)
    if (ti >= i) throw new BrError('UNDO_TARGET_INVALID', `undo seq=${a.seq} 只能撤销它之前的动作（target seq=${actions[ti]!.seq}）`)
    const t = actions[ti]!
    if (t.action === 'undo') throw new BrError('UNDO_TARGET_INVALID', `undo seq=${a.seq} 不能撤销另一条 undo`)
    cancelled.add(ti)
    // 批量撤销：撤销 batch_adopt 记录本身，或 undo 自带 batchId → 整批取消
    if (t.action === 'batch_adopt') cancelBatch(t.batchId, i)
    else if (t.batchId) cancelBatch(t.batchId, i)
    cancelBatch(a.batchId, i)
  }
  return cancelled
}

interface FoldContext {
  states: Map<string, CommentState>
  seen: Record<string, boolean>
  opts: ReplayOptions
}

function needState(ctx: FoldContext, cid: string | undefined, a: ActionRecordWithBatch): CommentState {
  if (typeof cid !== 'string' || !cid) throw new BrError('ACTION_INVALID', `${a.action} seq=${a.seq} 缺 commentId`)
  const st = ctx.states.get(cid)
  if (!st) throw new BrError('COMMENT_NOT_FOUND', `${a.action} seq=${a.seq} 引用不存在的 commentId=${cid}`)
  return st
}

/**
 * 应用 `offsetsAfter`（`edit` / `adopt` / `batch_adopt` 可带）：受影响条目的 `location.work` 重算结果。
 * 值为 `null` 表示该条目在改后的工作副本里锚点失效（原文已改动）：
 *  - **未处理**条目（`open` / `stale`）→ `editorState = 'stale'`（§8A.2「锚点失效」留档，不静默丢；§8B.2 计为未修）；
 *  - **已处理**条目（`adopted` / `dismissed` / `edited`）→ **保持原 editorState**（不进未修计数），仅 location.work 停留在
 *    最后一次已知位置（口径裁定：stale 不覆盖已处理态；否则「确认/手改已完成、但后续一次编辑让锚点失配」会被错误判回未修）。
 */
function applyOffsets(ctx: FoldContext, offsets: Record<string, WorkLocation | null> | undefined): boolean {
  if (!offsets) return false
  let any = false
  for (const cid of Object.keys(offsets)) {
    const st = ctx.states.get(cid)
    const loc = offsets[cid] as WorkLocation | null | undefined
    if (!st) continue
    if (loc === null) {
      if (st.editorState === 'open' || st.editorState === 'stale') st.editorState = 'stale'
      any = true
      continue
    }
    if (!loc) continue
    // 非法偏移（缺键 / 非数 / 区间倒置）不写入：保持原 work，避免把坏数据灌进有效视图
    if (typeof loc.blockId !== 'string' || loc.blockId.length === 0) continue
    if (typeof loc.charStart !== 'number' || !Number.isFinite(loc.charStart)) continue
    if (typeof loc.charEnd !== 'number' || !Number.isFinite(loc.charEnd)) continue
    if (loc.charStart < 0 || loc.charEnd < loc.charStart) continue
    st.work = { blockId: loc.blockId, charStart: loc.charStart, charEnd: loc.charEnd }
    any = true
  }
  return any
}

function doAdopt(ctx: FoldContext, st: CommentState): void {
  const c = st.base
  if (c.actionPolicy === 'auto') {
    st.editorState = 'adopted'
    return
  }
  if (c.actionPolicy === 'confirm') {
    if (isHintLegitQuote(c)) return // hint 禁用词合理引用行没有「修改」按钮：adopt 视为 no-op（v1.7）
    st.confirmState = 'confirmed'
    st.triage = 'error'
    st.baseSeverity = (ctx.opts.defaultConfirmSeverity ?? defaultConfirmSeverity)(c)
    st.editorState = 'adopted'
    return
  }
  // advice（C 类，仅一句话方向、无替换文本）与 risk（只可标为已看）：adopt 不适用 → no-op
}

function doDismiss(st: CommentState, a: ActionRecordWithBatch): void {
  const c = st.base
  // F8：risk 待核条目只有「标为已看」一个动作（§8A.3）→ dismiss 拒绝
  if (c.actionPolicy === 'risk') {
    throw new BrError('ACTION_INVALID', `dismiss seq=${a.seq} 不适用于 risk 待核条目（${c.commentId} 只能 seen）`)
  }
  // F3：已确认（confirmState=confirmed）或已 adopt 的条目不得 dismiss —— 否则会出现 rejected + error/BLOCKER 的自相矛盾态；
  //     要回退请用 undo（把 adopt / mark_needs_fix 视作未发生）。
  if (st.confirmState === 'confirmed' || st.editorState === 'adopted') {
    throw new BrError('DISMISS_FORBIDDEN', `dismiss seq=${a.seq}：${c.commentId} 已确认/已采纳（confirmState=${String(st.confirmState)} / editorState=${st.editorState}），请用 undo 回退`)
  }
  // F4：hint 行「改为需修改」（mark_needs_fix）之后不得再「确认无误（封案）」→ 已由上面 confirmState=confirmed 拦截
  // dismiss 只改状态，不碰 triage / severity（「triage / severity 保持」；hint 行因此保持 hint / MINOR）
  st.editorState = 'dismissed'
  const isConfirmEntry = c.actionPolicy === 'confirm' || st.initial.confirmState !== undefined
  if (isConfirmEntry) st.confirmState = 'rejected'
}

function doEdit(ctx: FoldContext, a: ActionRecordWithBatch): void {
  const own = a.commentId && a.offsetsAfter ? a.offsetsAfter[a.commentId] : undefined
  const ownKey = !!a.commentId && !!a.offsetsAfter && Object.prototype.hasOwnProperty.call(a.offsetsAfter, a.commentId)
  const ownInvalidated = ownKey && own === null
  if (a.commentId) {
    const st = ctx.states.get(a.commentId)
    if (!st) throw new BrError('COMMENT_NOT_FOUND', `edit seq=${a.seq} 引用不存在的 commentId=${a.commentId}`)
    // F8：risk 待核条目只可 seen，不参与手改（§8A.3「不改（只可标为已看）」）
    if (st.base.actionPolicy === 'risk') {
      throw new BrError('ACTION_INVALID', `edit seq=${a.seq} 不适用于 risk 待核条目（${a.commentId} 只能 seen）`)
    }
  }
  applyOffsets(ctx, a.offsetsAfter)
  if (a.commentId) {
    const st = ctx.states.get(a.commentId)!
    // offsetsAfter[commentId] === null → 该条锚点失效（§8A.2：置灰标「锚点失效」并留档 editorState=stale）。
    // 口径：stale 只作用于**未处理**条目（applyOffsets 内已做）；已处理（adopted / dismissed / edited）保持原 editorState。
    if (!ownInvalidated) st.editorState = 'edited'
    if (!ownKey && a.after) {
      st.work = { blockId: a.after.blockId, charStart: a.after.charStart, charEnd: a.after.charEnd }
    }
  } else if (!a.anchor) {
    throw new BrError('ACTION_INVALID', `edit seq=${a.seq} 无 commentId 时必须带 anchor（空白处自由编辑）`)
  }
}

function doOverride(ctx: FoldContext, st: CommentState, a: ActionRecordWithBatch): void {
  const next = a.severityOverride
  if (!next || !SEVERITIES.includes(next)) throw new BrError('ACTION_INVALID', `override_severity seq=${a.seq} 必带合法 severityOverride`)
  if (!a.reason || !String(a.reason).trim()) throw new BrError('ACTION_INVALID', `override_severity seq=${a.seq} 必带 reason`)
  const view = materialize(st)
  const confirmed = view.editorState === 'adopted' || view.confirmState === 'confirmed'
  if (!confirmed) throw new BrError('OVERRIDE_FORBIDDEN', `override_severity seq=${a.seq}：条目尚未确认（editorState=${view.editorState} / confirmState=${String(view.confirmState)}）`)
  // 调级基准 = adopt 确认时算出的 baseSeverity（若调用方注入了 defaultConfirmSeverity，这里就是注入值，F5 同源）；
  // 基准不含既有 override，避免「先调一级再调一级」越过 ±1 边界。
  const baseView: ReviewComment = { ...view, severity: st.baseSeverity, severityOverride: null, severityOverrideReason: null }
  const builtin = canOverrideSeverity(baseView, next, st.baseSeverity)
  if (!builtin.ok) throw new BrError('OVERRIDE_FORBIDDEN', `override_severity seq=${a.seq}：${builtin.reason}`)
  const checkFn = ctx.opts.canOverrideSeverity
  if (checkFn) {
    // 注入实现（fuse/verdict.canOverrideSeverity）只做级别边界判断；hint 行 / 长尾候选 / A 类的结构性禁调已由内置规则先拦（红线不可被注入放松）
    const injected = checkFn(baseView, next)
    if (!injected.ok) throw new BrError('OVERRIDE_FORBIDDEN', `override_severity seq=${a.seq}：${injected.reason ?? '不允许调级'}`)
  }
  st.override = next
  st.overrideReason = a.reason ?? null
}

function doSeen(ctx: FoldContext, st: CommentState, a: ActionRecordWithBatch): void {
  if (st.base.triage !== 'risk') throw new BrError('SEEN_INVALID', `seen seq=${a.seq} 仅适用于 triage=risk 条（实际 ${st.base.triage}）`)
  st.seen = true
  ctx.seen[st.base.commentId] = true
}

function doMarkNeedsFix(st: CommentState, a: ActionRecordWithBatch): void {
  if (!(st.base.origin === 'rule_k' && isHintLegitQuote(st.base) && st.initial.triage === 'hint')) {
    throw new BrError('MARK_NEEDS_FIX_INVALID', `mark_needs_fix seq=${a.seq} 仅适用于初始 triage=hint 且 ruleTag=banned_word_legit_quote 的 rule_k 行`)
  }
  // F4：hint 行两动作互斥——只有「open 且 pending」才能「改为需修改」：
  //  已 dismissed（封案）的不得再 mark_needs_fix；已 mark_needs_fix（confirmed）的不得重复；已手改（edited）的不得再改弦；
  //  锚点失效（stale）的也不得再改判。
  if (st.editorState !== 'open' || st.confirmState !== 'pending') {
    throw new BrError('MARK_NEEDS_FIX_INVALID', `mark_needs_fix seq=${a.seq}：${st.base.commentId} 当前 editorState=${st.editorState} / confirmState=${String(st.confirmState)}，仅 open + pending 可「改为需修改」`)
  }
  st.confirmState = 'confirmed'
  st.triage = 'error'
  st.baseSeverity = 'MINOR'
  // editorState 保持 open（不生成替换文本；随后编辑手改走人工手改通道）
}

/**
 * 批量采纳（F2：fold 与 applyOne 兜底路径共用）。
 * 红线：批量清单只允许 A 类（`actionPolicy: 'auto'`）—— B / C / rule_k / 长尾候选 / risk 永不可批量通过。
 */
function doBatchAdopt(ctx: FoldContext, a: ActionRecordWithBatch): void {
  const ids: string[] = Array.isArray(a.commentIds) && a.commentIds.length > 0
    ? a.commentIds.slice()
    : a.commentId ? [a.commentId] : []
  if (ids.length === 0) throw new BrError('ACTION_INVALID', `batch_adopt seq=${a.seq} 缺 commentId / commentIds`)
  if (!a.batchId) throw new BrError('ACTION_INVALID', `batch_adopt seq=${a.seq} 必带 batchId`)
  for (const id of ids) {
    const st = needState(ctx, id, a)
    if (st.base.actionPolicy !== 'auto') {
      throw new BrError('BATCH_FORBIDDEN', `batch_adopt seq=${a.seq} 只允许 A 类条目（commentId=${id} 的 actionPolicy=${st.base.actionPolicy}，须逐条确认）`)
    }
  }
  for (const id of ids) doAdopt(ctx, needState(ctx, id, a))
  applyOffsets(ctx, a.offsetsAfter)
}

interface FoldResult {
  comments: ReviewComment[]
  seen: Record<string, boolean>
  applied: number
}

function fold(snapshot: ReviewDocument, actions: readonly ActionRecordWithBatch[], opts: ReplayOptions): FoldResult {
  assertSeqContiguous(actions)
  if (!snapshot || !Array.isArray(snapshot.comments)) throw new BrError('SNAPSHOT_INVALID', 'review 快照缺少 comments 数组')

  const states = new Map<string, CommentState>()
  const order: string[] = []
  for (const c of snapshot.comments) {
    if (!c || typeof c.commentId !== 'string') throw new BrError('SNAPSHOT_INVALID', 'review 快照存在无 commentId 的条目')
    states.set(c.commentId, initState(c))
    order.push(c.commentId)
  }
  const ctx: FoldContext = { states, seen: {}, opts }

  const cancelled = resolveCancelled(actions)
  let applied = 0

  for (let i = 0; i < actions.length; i++) {
    const a = actions[i]!
    if (!a || typeof a !== 'object' || !ACTION_KINDS_KNOWN.has(String(a.action))) {
      throw new BrError('ACTION_INVALID', `actions[${i}] 未知 action=${String(a && (a as ActionRecord).action)}`)
    }
    if (a.action === 'undo' || cancelled.has(i)) continue
    applied += 1
    switch (a.action) {
      case 'adopt': {
        const st = needState(ctx, a.commentId, a)
        doAdopt(ctx, st)
        applyOffsets(ctx, a.offsetsAfter)
        break
      }
      case 'batch_adopt': {
        doBatchAdopt(ctx, a)
        break
      }
      case 'dismiss': {
        const st = needState(ctx, a.commentId, a)
        doDismiss(st, a)
        break
      }
      case 'edit': {
        doEdit(ctx, a)
        break
      }
      case 'override_severity': {
        const st = needState(ctx, a.commentId, a)
        doOverride(ctx, st, a)
        break
      }
      case 'seen': {
        const st = needState(ctx, a.commentId, a)
        doSeen(ctx, st, a)
        break
      }
      case 'mark_needs_fix': {
        const st = needState(ctx, a.commentId, a)
        doMarkNeedsFix(st, a)
        break
      }
      default:
        throw new BrError('ACTION_INVALID', `actions[${i}] 未知 action=${String(a.action)}`)
    }
  }

  const comments = order.map(id => materialize(states.get(id)!))
  return { comments, seen: ctx.seen, applied }
}

function countUnconfirmedLongtail(comments: readonly ReviewComment[]): number {
  // 未确认长尾候选：origin ∈ {model, rule} 且 basis 非 pack 且 actionPolicy='confirm' 且 confirmState='pending'
  let n = 0
  for (const c of comments) {
    if (!isLongtailCandidate(c)) continue
    const cs = c.confirmState ?? 'pending'
    if (cs === 'pending') n += 1
  }
  return n
}

// 重放历史：让 `applyOne` 与 `replay` 共享同一 (snapshot, actions, opts) 来源，保证「增量 == 全量」。
interface History { snapshot: ReviewDocument; actions: AnyActionRecord[]; opts: ReplayOptions | undefined }
const HISTORY = new WeakMap<EffectiveDocument, History>()

/**
 * 纯函数重放：`review.json`（只读快照）+ `actions.jsonl`（按 seq 顺序）→ `EffectiveDocument`。
 *  - 幂等 / 确定性：同输入两次调用 canonical sha256 相同；
 *  - seq 非连续单调 → BrError('SEQ_GAP' / 'SEQ_DUP')；
 *  - 用返回文档调用 `applyOne` 可与全量 `replay` 逐字段一致；
 *  - `effectiveOf` = 快照的 canonical sha256；`appliedActions` = 实际折叠的动作条数（不含 undo 本身与被撤销的动作）。
 */
export function replay(snapshot: ReviewDocument, actions: readonly AnyActionRecord[], opts: ReplayOptions = {}): EffectiveDocument {
  // 深拷贝快照：重放期间只读快照原件，且历史记录不随调用方后续改动而漂移
  const snap = structuredClone(snapshot)
  const acts = structuredClone(actions.slice()) as AnyActionRecord[]
  const folded = fold(snap, acts as readonly ActionRecordWithBatch[], opts)
  const stats = computeStats(folded.comments)
  const effectiveOf = sha256(canonical(snap))

  const doc = structuredClone(snapshot) as unknown as EffectiveDocument
  doc.comments = folded.comments
  doc.stats = stats
  doc.effectiveOf = effectiveOf
  doc.appliedActions = folded.applied
  doc.seen = { ...folded.seen }
  doc.unconfirmedLongtail = countUnconfirmedLongtail(folded.comments)

  const verdictFn = opts.computeVerdict ?? computeVerdict
  doc.verdict = verdictFn(doc)
  // 注：派生的 `seen` / `unconfirmedLongtail` / `appliedActions` 在重算 verdict 前已就位（注入实现可按需读取）

  HISTORY.set(doc, { snapshot: snap, actions: acts, opts })
  return doc
}

function deriveStateFromEffective(c: ReviewComment): CommentState {
  // 兜底路径（没有重放历史、拿到的是 JSON 反序列化后的 effective）：以当前派生值为基线
  const base = cloneComment(c)
  const work: WorkLocation = pickWorkLoc(base)
  return {
    base,
    initial: {
      triage: base.triage,
      severity: base.severity,
      confirmState: base.confirmState,
      editorState: base.editorState,
      override: base.severityOverride ?? null,
      overrideReason: base.severityOverrideReason ?? null,
    },
    editorState: base.editorState,
    triage: base.triage,
    confirmState: base.confirmState,
    baseSeverity: base.severity,
    override: base.severityOverride ?? null,
    overrideReason: base.severityOverrideReason ?? null,
    work,
    seen: false,
  }
}

/**
 * 增量入口：给已有 effective 追加一条 action，返回新的 EffectiveDocument。
 * 与 `replay(snapshot, [...actions, action])` **逐字段一致**（同一折叠实现）。
 * 对 `replay` 返回的文档走历史重放；对反序列化后的 effective 走「以当前派生值为基线」的兜底（undo 无历史 → BrError('HISTORY_MISSING')）。
 */
export function applyOne(effective: EffectiveDocument, action: AnyActionRecord, opts?: ReplayOptions): EffectiveDocument {
  const h = HISTORY.get(effective)
  if (h) return replay(h.snapshot, [...h.actions, action], opts ?? h.opts ?? {})

  if (action.action === 'undo') {
    throw new BrError('HISTORY_MISSING', 'applyOne(undo) 需要 replay() 生成的 effective（反序列化后的有效视图没有重放历史）')
  }
  const comments = effective.comments ?? []
  const states = new Map<string, CommentState>()
  const order: string[] = []
  for (const c of comments) {
    states.set(c.commentId, deriveStateFromEffective(c))
    order.push(c.commentId)
  }
  const seen: Record<string, boolean> = {}
  for (const [cid, v] of Object.entries(effective.seen ?? {})) if (v) seen[cid] = true
  const ctx: FoldContext = { states, seen, opts: opts ?? {} }
  // F2：兜底路径同样先跑 validateAction —— 与 appendAction / readActions 同一套字段校验，不绕过 batchId / 必填字段等约束
  const v = validateAction(action)
  if (!v.ok) throw new BrError('ACTION_INVALID', `action 非法：${v.errors.join('；')}`)
  const act = action as ActionRecordWithBatch
  // 与 fold 共用同一批处理器（batch_adopt 的 A 类红线 / batchId 必填在 doBatchAdopt 内，两条路径同口径）
  if (act.action === 'adopt') { const st = needState(ctx, act.commentId, act); doAdopt(ctx, st); applyOffsets(ctx, act.offsetsAfter) }
  else if (act.action === 'batch_adopt') doBatchAdopt(ctx, act)
  else if (act.action === 'dismiss') doDismiss(needState(ctx, act.commentId, act), act)
  else if (act.action === 'edit') doEdit(ctx, act)
  else if (act.action === 'override_severity') doOverride(ctx, needState(ctx, act.commentId, act), act)
  else if (act.action === 'seen') doSeen(ctx, needState(ctx, act.commentId, act), act)
  else if (act.action === 'mark_needs_fix') doMarkNeedsFix(needState(ctx, act.commentId, act), act)
  else throw new BrError('ACTION_INVALID', `未知 action=${String((act as ActionRecord).action)}`)

  const nextComments = order.map(id => materialize(states.get(id)!))
  const doc = structuredClone(effective)
  doc.comments = nextComments
  doc.stats = computeStats(nextComments)
  doc.seen = { ...seen }
  doc.appliedActions = (effective.appliedActions ?? 0) + 1
  doc.unconfirmedLongtail = countUnconfirmedLongtail(nextComments)
  doc.verdict = (opts?.computeVerdict ?? computeVerdict)(doc)
  return doc
}

// 契约（docs/CONTRACTS.md §8）把 readActionsLenient 记在 effective.ts 名下；实现住在 actions.ts，这里转出，两边都可导入。
export { readActionsLenient, readActions, appendAction, nextSeq, validateAction, applyAction } from './actions.ts'
