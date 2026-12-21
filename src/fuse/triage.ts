/**
 * src/fuse/triage.ts —— 定级表 / 调级校验 / Verdict / stats（B4-01，v1.7 §7.1、§8B.2）。
 *
 * 对外（docs/CONTRACTS.md §7）：
 *  - `defaultConfirmSeverity(c: ReviewComment): Severity` —— 确认后默认级别（§7.1 定级表）；
 *  - `canOverrideSeverity(c, next, baseSeverity?): { ok: boolean; reason?: string }` —— 编辑调级边界；
 *  - `computeVerdict(doc): Verdict` —— §8B.2 四档 + 置信三档 + 依据前 3；
 *  - `computeStats(doc): ReviewStats` —— byTriage / bySeverity / byPolicy。
 *
 * 口径与 `src/store/effective.ts` 的内置兜底实现**同规则、同文本**（D-014：B4 的 fuse 落地后须向
 * `replay(snapshot, actions, opts)` 注入真实实现并复核一致）：把 fuse 的 `computeVerdict` /
 * `defaultConfirmSeverity` / `canOverrideSeverity` 注入 store 的 replay，结果应与内置逐字段相同。
 *
 * §7.1 定级表（确认后默认 severity；`severity = severityOverride ?? 表值`）：
 *  | 确认对象 | 默认 |
 *  | 涉政表述 / 重要讲话引文（M-K2） | BLOCKER |
 *  | 法规名称 / 文号 / 条款 / 时效（M-K3） | BLOCKER |
 *  | 人事任职 / 旧提法 / supersedes（M-K2N） | CRITICAL |
 *  | 纪年 / 地名 / 规范词（M-K1） | MAJOR；`era_mismatch` / `place_admin_error` → BLOCKER |
 *  | 辞书 definition 基线（非权威） | MINOR |
 *  | 禁用 / 慎用词合理引用（初始 hint，`ruleTag: banned_word_legit_quote`） | MINOR（两路径均禁调级） |
 *  | PROOF_BOOK 长尾候选 | MINOR；命中词表且影响语义 → MAJOR（禁 BLOCKER / CRITICAL） |
 *  | 含 llm 字段的题录 | MAJOR；`ruleTag: gbt7714_hard` → BLOCKER |
 *
 * 纯函数、确定性；不读写盘、不依赖时间/随机数。
 */
import type {
  ReviewComment,
  ReviewDocument,
  ReviewStats,
  Severity,
  Triage,
  Verdict,
  VerdictConfidence,
  VerdictLevel,
} from '../contracts.ts'
import { ACTION_POLICIES, SEVERITIES, TRIAGES } from '../contracts.ts'
import { HINT_LEGIT_QUOTE_TAG, DEFINITION_ADVICE_TAG, GBT7714_HARD_TAG, severityRank, isLongtailComment } from './matrix.ts'

/** M-K1 中仅这两种 ruleTag 确认后可升 BLOCKER（程序可判）。 */
const MK1_BLOCKER_RULE_TAGS: readonly string[] = ['era_mismatch', 'place_admin_error']

/** packId → 确认后默认 severity（§7.1 定级表）。 */
const PACK_DEFAULT_SEVERITY: Record<string, Severity> = {
  'M-K2': 'BLOCKER',
  'M-K3': 'BLOCKER',
  'M-K2N': 'CRITICAL',
  'M-K1': 'MAJOR',
  'M-K4': 'MAJOR',
  'M-K5': 'MAJOR',
}

/** 辞书 definition 基线（M-K1 非权威释义）→ MINOR；保留别名供下游判断。 */
export const DEFINITION_RULE_TAGS: readonly string[] = [DEFINITION_ADVICE_TAG]

/** 辞书非权威释义候选：非确认 advice 路径，确认后仍 suspected / MINOR，仅允许降到 SUGGESTION。 */
export function isDefinitionAdvice(c: Pick<ReviewComment, 'ruleTag' | 'origin' | 'actionPolicy'>): boolean {
  return c.ruleTag === DEFINITION_ADVICE_TAG || (c.origin === 'rule' && c.actionPolicy === 'advice' && c.ruleTag === DEFINITION_ADVICE_TAG)
}

/**
 * 确认后默认级别（§7.1 定级表；`severity = severityOverride ?? defaultConfirmSeverity(c)`）。
 *  - 禁用词合理引用行（`ruleTag: banned_word_legit_quote`）→ MINOR；
 *  - `origin: rule_k` / 带 `basis.pack` → 按 packId：M-K2 / M-K3 → BLOCKER，M-K2N → CRITICAL，
 *    M-K1 → MAJOR（`era_mismatch` / `place_admin_error` → BLOCKER；`definition_non_authoritative` → MINOR），
 *    M-K4 / M-K5 → MAJOR，其它 → MAJOR；
 *  - `PROOF_BOOK` 长尾候选（非 pack 的 model/rule confirm）→ 快照 severity === 'MAJOR'（命中词表且影响语义）
 *    则 MAJOR，否则 MINOR（一律不得 BLOCKER / CRITICAL）；
 *  - 含 llm 字段的题录（其它 confirm）→ `ruleTag === 'gbt7714_hard'` 时 BLOCKER，否则 MAJOR；
 *  - 其余情况回退到快照 `severity`。
 *
 * 可选读取运行时注入的 `confirmSeverity`（K 包候选由 checkKb 给出的确认后默认值）优先采用：
 * `ReviewComment` 契约未含该字段（只可加可选字段），调用方可传入带该字段的对象或省略。
 */
export function defaultConfirmSeverity(c: ReviewComment): Severity {
  // kb.confirmSeverity 若存在则优先取（运行时可带；契约字段之外的可选扩展）
  const kbConfirm = (c as ReviewComment & { confirmSeverity?: Severity | null }).confirmSeverity
  if (kbConfirm && SEVERITIES.includes(kbConfirm)) return kbConfirm

  if (isDefinitionAdvice(c)) return 'MINOR'
  if (c.ruleTag === HINT_LEGIT_QUOTE_TAG) return 'MINOR'

  const packId = c.basis?.pack?.packId
  if (c.origin === 'rule_k' || packId) {
    if (c.ruleTag && DEFINITION_RULE_TAGS.includes(c.ruleTag)) return 'MINOR'
    if (packId === 'M-K1') {
      return c.ruleTag && MK1_BLOCKER_RULE_TAGS.includes(c.ruleTag) ? 'BLOCKER' : 'MAJOR'
    }
    if (packId && PACK_DEFAULT_SEVERITY[packId]) return PACK_DEFAULT_SEVERITY[packId] as Severity
    return 'MAJOR'
  }

  if (c.actionPolicy === 'confirm') {
    if (isLongtailComment(c)) return c.severity === 'MAJOR' ? 'MAJOR' : 'MINOR'
    if (c.ruleTag === GBT7714_HARD_TAG) return 'BLOCKER'
    return 'MAJOR'
  }

  return c.severity
}

export interface OverrideCheck {
  ok: boolean
  reason?: string
}

/**
 * 调级校验（§7.1 / §8A.3）：
 *  - 仅**已确认**（`confirmState === 'confirmed'` 或 `editorState === 'adopted'`）的条目可调；
 *  - 初始 hint 的 rule_k 禁用词合理引用行（`ruleTag: banned_word_legit_quote`）**禁调**（两条路径均禁）；
 *  - A 类（`actionPolicy: 'auto'`）不适用 `severityOverride`；
 *  - `PROOF_BOOK` 长尾候选只允许 MINOR ↔ MAJOR（禁 BLOCKER / CRITICAL / SUGGESTION）；
 *  - 其余最多相对「调级基准」调 ±1 级（按五级 ordinal 相邻；基准缺省取 `defaultConfirmSeverity(c)`）。
 */
export function canOverrideSeverity(c: ReviewComment, next: Severity, baseSeverity?: Severity): OverrideCheck {
  if (!SEVERITIES.includes(next)) return { ok: false, reason: `未知级别 ${String(next)}` }
  if (isDefinitionAdvice(c)) {
    // 非确认 advice 行无确认态，不参与 severityOverride（§7.2：仅可降到 SUGGESTION 是级别上限口径，不是开放调级入口）。
    return { ok: false, reason: '辞书非权威释义为非确认 advice 路径，不适用 severityOverride' }
  }
  const confirmed = c.editorState === 'adopted' || c.confirmState === 'confirmed'
  if (!confirmed) return { ok: false, reason: '仅已确认（editorState=adopted 或 confirmState=confirmed）的条目可调级' }
  if (c.ruleTag === HINT_LEGIT_QUOTE_TAG) {
    return { ok: false, reason: '初始 hint 的 rule_k 禁用词合理引用行禁止调级' }
  }
  if (c.actionPolicy === 'auto') return { ok: false, reason: 'A 类自动修改条目不适用 severityOverride' }
  if (isLongtailComment(c)) {
    if (next === 'MINOR' || next === 'MAJOR') return { ok: true }
    return { ok: false, reason: 'PROOF_BOOK 长尾候选 severityOverride 仅允许 MINOR ↔ MAJOR' }
  }
  const base = baseSeverity && SEVERITIES.includes(baseSeverity) ? baseSeverity : defaultConfirmSeverity(c)
  const d = severityRank(next) - severityRank(base)
  if (Math.abs(d) <= 1) return { ok: true }
  return { ok: false, reason: `最多相对调级基准（${base}）调 1 级，${base} → ${next} 跨 ${Math.abs(d)} 级` }
}

// ---------------------------------------------------------------- Verdict（§8B.2）

/** 未修 = `editorState ∈ {open, stale}` 且 `triage === 'error'`（adopted / dismissed / edited 视为已处理）。 */
export function isUnprocessedError(c: Pick<ReviewComment, 'editorState' | 'triage'>): boolean {
  const es = c.editorState ?? 'open'
  return (es === 'open' || es === 'stale') && c.triage === 'error'
}

function shortNote(c: ReviewComment): string {
  const s = (c.summary ?? '').replace(/\s+/g, ' ').trim()
  return `${c.severity} · ${s.length > 80 ? s.slice(0, 79) + '…' : s}`
}

/**
 * §8B.2 四档 Verdict（程序，按有效视图里「未修」的 `triage=error` 条目计数）：
 *  - 需重构：未修 BLOCKER ≥ 4 或 未修 CRITICAL ≥ 10；
 *  - 大修：未修 BLOCKER 1–3 或 未修 CRITICAL 6–9（且未达需重构）；
 *  - 小修：未修 BLOCKER 0 且 未修 CRITICAL 1–5；
 *  - 可进入编校：0 / 0。
 * basis = 未修 error 条目按 severity（BLOCKER 先）再 commentId 排序取前 3，带 commentId；
 * confidence：高 = 依据 3 条且均为 multi_pass；中 = 依据 3 条但含 single_pass；低 = 依据 < 3 条。
 */
export function computeVerdict(doc: Pick<ReviewDocument, 'comments'>): Verdict {
  const comments = doc?.comments ?? []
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
    .sort(
      (a, b) =>
        severityRank(a.severity) - severityRank(b.severity) ||
        (a.commentId < b.commentId ? -1 : a.commentId > b.commentId ? 1 : 0),
    )
  const key = sorted.slice(0, 3)
  const basis = key.map(c => ({ commentId: c.commentId, note: shortNote(c) }))

  let confidence: VerdictConfidence
  if (basis.length < 3) confidence = '低'
  else confidence = key.every(c => c.confidence === 'multi_pass') ? '高' : '中'

  return { level, confidence, basis }
}

/** 统计（byTriage / bySeverity / byPolicy，全部枚举键恒在，含 0）。 */
export function computeStats(doc: Pick<ReviewDocument, 'comments'> | readonly ReviewComment[]): ReviewStats {
  const comments: readonly ReviewComment[] = Array.isArray(doc) ? (doc as readonly ReviewComment[]) : ((doc as Pick<ReviewDocument, 'comments'>)?.comments ?? [])
  const byTriage = { error: 0, suspected: 0, hint: 0, risk: 0 } as Record<Triage, number>
  const bySeverity = { BLOCKER: 0, CRITICAL: 0, MAJOR: 0, MINOR: 0, SUGGESTION: 0 } as Record<Severity, number>
  const byPolicy = { auto: 0, confirm: 0, advice: 0, risk: 0 } as Record<'auto' | 'confirm' | 'advice' | 'risk', number>
  for (const c of comments) {
    if (c && TRIAGES.includes(c.triage)) byTriage[c.triage] += 1
    if (c && SEVERITIES.includes(c.severity)) bySeverity[c.severity] += 1
    if (c && ACTION_POLICIES.includes(c.actionPolicy)) byPolicy[c.actionPolicy] += 1
  }
  return { total: comments.length, byTriage, bySeverity, byPolicy }
}
