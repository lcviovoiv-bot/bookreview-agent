/**
 * src/fuse/matrix.ts —— 融合裁决常量矩阵与判定辅助（B4-01，v1.7 §7.1 / §7.2）。
 *
 * 本文件只放**常量**与**纯判定辅助**（不读盘、不依赖时间/随机数）：
 *  - §7.2 各行（origin / triage / pending 上限 / 确认后默认 / confidence / actionPolicy / confirmState）的常量表 `MATRIX`；
 *  - `severityRank`（五级 ordinal：0 = BLOCKER … 4 = SUGGESTION）与 strength 辅助；
 *  - `isLongtailCandidate(c)`：`candidateType ∈ typo|collocation|punct_ctx|concept` 且非 `rule_k`（PROOF_BOOK 长尾候选，v1.7 归 B 类）；
 *  - `isHintLegitQuote(c)`：`ruleTag === 'banned_word_legit_quote'` 且初始 triage 为 `hint`（禁用词合理引用行）；
 *  - `isLongtailComment(c)`：ReviewComment 版长尾候选判定（`origin ∈ {model, rule}` 且 `actionPolicy === 'confirm'` 且
 *    `basis` 非 `basis.pack`）——与 store/effective.ts 的兜底判定同口径（终检可机器判定）。
 *
 * 口径来源：docs/plan/bookreview建设方案_大模型替代版_v1.7.md §7.1（确认后定级表）、§7.2（矩阵 + 硬规则）、§8A.5。
 */
import type { ActionPolicy, Confidence, ConfirmState, Origin, ReviewComment, Severity, Triage } from '../contracts.ts'
import { SEVERITIES } from '../contracts.ts'

/** PROOF_BOOK 长尾候选的 candidateType 集合（v1.7 归 B 类）。 */
export const LONGTAIL_TYPES = ['typo', 'collocation', 'punct_ctx', 'concept'] as const
export type LongtailType = (typeof LONGTAIL_TYPES)[number]
const LONGTAIL_SET: ReadonlySet<string> = new Set<string>(LONGTAIL_TYPES)

/** 禁用词合理引用行的 ruleTag（初始 triage=hint）。 */
export const HINT_LEGIT_QUOTE_TAG = 'banned_word_legit_quote'

/** 含 llm 字段题录的 ruleTag 标记（PARSE_REF 产物）。 */
export const REF_LLM_TAG = 'ref_llm'

/** 辞书非权威释义的 ruleTag（独立非确认 advice 路径）。 */
export const DEFINITION_ADVICE_TAG = 'definition_non_authoritative'

/** GB/T 7714 硬偏差的 ruleTag（确认后默认 BLOCKER）。 */
export const GBT7714_HARD_TAG = 'gbt7714_hard'

// ---------------------------------------------------------------- severity 辅助

/** 合法 Severity 值判定（TypeScript 类型守卫）。 */
export function isSeverityValue(v: unknown): v is Severity {
  return typeof v === 'string' && (SEVERITIES as readonly string[]).includes(v)
}

const CONFIDENCE_VALUES: readonly string[] = ['certain', 'multi_pass', 'single_pass', 'human']

/** 合法 Confidence 值判定（TypeScript 类型守卫）。 */
export function isConfidenceValue(v: unknown): v is Confidence {
  return typeof v === 'string' && CONFIDENCE_VALUES.includes(v)
}

/** 严重度 ordinal：0 = BLOCKER … 4 = SUGGESTION（±1 级 = ordinal 差 1）。未知值排在最后。 */
export function severityRank(s: Severity): number {
  const i = SEVERITIES.indexOf(s)
  return i < 0 ? SEVERITIES.length : i
}

/** 取更「重」的一个（ordinal 更小者）。 */
export function strongerSeverity(a: Severity, b: Severity): Severity {
  return severityRank(a) <= severityRank(b) ? a : b
}

/** 取更「轻」的一个（ordinal 更大者）。 */
export function weakerSeverity(a: Severity, b: Severity): Severity {
  return severityRank(a) >= severityRank(b) ? a : b
}

/**
 * 以 cap 为**上限**（cap = 允许的最高严重度）夹紧：比 cap 更重（ordinal 更小）→ 退回 cap；
 * 其余原样返回。例：clampMaxSeverity('BLOCKER', 'MAJOR') === 'MAJOR'；clampMaxSeverity('MINOR', 'MAJOR') === 'MINOR'。
 */
export function clampMaxSeverity(s: Severity, cap: Severity): Severity {
  return severityRank(s) < severityRank(cap) ? cap : s
}

// ---------------------------------------------------------------- 长尾 / 禁用词合理引用

/**
 * PROOF_BOOK 长尾候选（v1.7 归 B 类）：`candidateType ∈ typo|collocation|punct_ctx|concept` 且非 `rule_k`。
 * 入参可以是 ModelCandidate（带 candidateType），也可以是任意带 `candidateType` / `origin` 的对象。
 */
export function isLongtailCandidate(
  c: { candidateType?: string | null; origin?: string | null } | null | undefined,
): boolean {
  if (!c || typeof c !== 'object') return false
  if (c.origin === 'rule_k') return false
  return typeof c.candidateType === 'string' && LONGTAIL_SET.has(c.candidateType)
}

/**
 * 禁用词合理引用行：`ruleTag === 'banned_word_legit_quote'` 且初始 triage 为 `hint`。
 * 同时接受 ReviewComment 的 `triage` 与 ModelCandidate 的 `suggestedTriage`。
 * （确认后该行 triage 会变 error；需要「按 ruleTag 判行」的地方请直接用 ruleTag 判定。）
 */
export function isHintLegitQuote(
  c:
    | { ruleTag?: string | null; triage?: string | null; suggestedTriage?: string | null }
    | null
    | undefined,
): boolean {
  if (!c || typeof c !== 'object') return false
  if (c.ruleTag !== HINT_LEGIT_QUOTE_TAG) return false
  const t = c.triage ?? c.suggestedTriage
  return t === 'hint'
}

/**
 * ReviewComment 版长尾候选判定（与 store/effective.ts 的 `isLongtailCandidate(ReviewComment)` 同口径）：
 * `origin ∈ {model, rule}` 且 `actionPolicy === 'confirm'` 且 `basis` 非 `basis.pack`。
 */
export function isLongtailComment(c: Pick<ReviewComment, 'origin' | 'actionPolicy' | 'basis'>): boolean {
  return (
    (c.origin === 'model' || c.origin === 'rule') &&
    c.actionPolicy === 'confirm' &&
    !(c.basis && c.basis.pack)
  )
}

// ---------------------------------------------------------------- §7.2 常量矩阵

/** 矩阵行：一行 = §7.2 的一个情形。 */
export interface MatrixRow {
  /** 稳定 id（仲裁代码按 id 取常量，避免散落魔法字符串）。 */
  readonly id: string
  readonly situation: string
  readonly origin: Origin
  readonly triage: Triage
  /** pending / 该行允许的最高 severity（上限）。 */
  readonly maxSeverity: Severity
  readonly confidence: Confidence
  readonly actionPolicy: ActionPolicy
  readonly confirmState: ConfirmState | null
  /** 确认后默认级别（§7.1 定级表；无 confirm 的行省略）。 */
  readonly confirmAfter?: Severity
}

/**
 * §7.2 矩阵常量表（v1.7）。actionPolicy 四值：
 *  - `auto`（A 类自动修改；必须带 suggestedEdit）
 *  - `confirm`（B 类：rule_k / 含 llm 题录 / PROOF_BOOK 长尾候选 / 禁用词合理引用行）
 *  - `advice`（C 类仅建议；suggestedEdit 为 null）
 *  - `risk`（待核，不进结论）
 */
export const MATRIX: Record<string, MatrixRow> = {
  // A 类自动修改：标点 / 全半角 / 异形词 / 词表命中 / 著录格式（题录字段全 regex）——确定错，只是轻微
  rule_auto: {
    id: 'rule_auto',
    situation: 'A 类自动修改（rule · 确定错 · 轻微）',
    origin: 'rule',
    triage: 'error',
    maxSeverity: 'MAJOR',
    confidence: 'certain',
    actionPolicy: 'auto',
    confirmState: null,
  },
  // 机械核验确定错：算错 / 编号落空 / 两处锚点数字矛盾 / GB/T 7714 硬偏差 —— BLOCKER
  mechanical_certain: {
    id: 'mechanical_certain',
    situation: '机械核验确定错（arithmetic BLOCKER；numbering/crosschapter 按 finding）',
    origin: 'mechanical',
    triage: 'error',
    maxSeverity: 'BLOCKER',
    confidence: 'certain',
    actionPolicy: 'auto',
    confirmState: null,
  },
  // 含 llm 字段的题录（PARSE_REF 产物）：B 类 confirm，pending 上限 MAJOR
  llm_ref: {
    id: 'llm_ref',
    situation: '含 llm 字段的题录（confirm；确认后 MAJOR，gbt7714_hard → BLOCKER）',
    origin: 'mechanical',
    triage: 'suspected',
    maxSeverity: 'MAJOR',
    confidence: 'single_pass',
    actionPolicy: 'confirm',
    confirmState: 'pending',
    confirmAfter: 'MAJOR',
  },
  // PROOF_BOOK 长尾候选（未命中词表）：B 类 confirm，默认 MINOR
  longtail_model: {
    id: 'longtail_model',
    situation: 'PROOF_BOOK 长尾候选（model；确认后 MINOR，不得 BLOCKER/CRITICAL）',
    origin: 'model',
    triage: 'suspected',
    maxSeverity: 'MAJOR',
    confidence: 'single_pass',
    actionPolicy: 'confirm',
    confirmState: 'pending',
    confirmAfter: 'MINOR',
  },
  // PROOF_BOOK 长尾候选（命中词表 / 规范表；定位来自 LLM，仍须确认）
  longtail_wordlist: {
    id: 'longtail_wordlist',
    situation: 'PROOF_BOOK 长尾候选 + 命中词表（origin rule；确认后 MINOR，影响语义者 MAJOR）',
    origin: 'rule',
    triage: 'suspected',
    maxSeverity: 'MAJOR',
    confidence: 'certain',
    actionPolicy: 'confirm',
    confirmState: 'pending',
    confirmAfter: 'MINOR',
  },
  // K 包字面命中（rule_k）：两段式，pending 期间恒 suspected、最高 MAJOR
  rule_k: {
    id: 'rule_k',
    situation: 'K 包命中（rule_k；待编辑确认，确认后按 §7.1 定级表）',
    origin: 'rule_k',
    triage: 'suspected',
    maxSeverity: 'MAJOR',
    confidence: 'certain',
    actionPolicy: 'confirm',
    confirmState: 'pending',
  },
  // 禁用词合理引用行（初始 hint）：只有 dismiss / mark_needs_fix 两个动作；禁调级
  hint_legit_quote: {
    id: 'hint_legit_quote',
    situation: '禁用/慎用词合理引用行（ruleTag banned_word_legit_quote · 初始 hint）',
    origin: 'rule_k',
    triage: 'hint',
    maxSeverity: 'MINOR',
    confidence: 'human',
    actionPolicy: 'confirm',
    confirmState: 'pending',
    confirmAfter: 'MINOR',
  },
  // 语义 / 逻辑 / 结构候选：≥3 路同锚点 + ≥1 路可复现证据 + 辩论存活 → error / BLOCKER·CRITICAL / multi_pass
  semantic_multi_pass: {
    id: 'semantic_multi_pass',
    situation: '语义候选 ≥3 路同锚点 + ≥1 路可复现证据 + 辩论存活',
    origin: 'model',
    triage: 'error',
    maxSeverity: 'BLOCKER',
    confidence: 'multi_pass',
    actionPolicy: 'advice',
    confirmState: null,
  },
  // 语义候选：2 路或单路带证据 + 辩论存活 → suspected / MAJOR / single_pass
  semantic_suspected: {
    id: 'semantic_suspected',
    situation: '语义候选 2 路或单路带证据 + 辩论存活',
    origin: 'model',
    triage: 'suspected',
    maxSeverity: 'MAJOR',
    confidence: 'single_pass',
    actionPolicy: 'advice',
    confirmState: null,
  },
  // 解释性矛盾 / 辩论未裁决 → suspected / MAJOR / human
  semantic_unadjudicated: {
    id: 'semantic_unadjudicated',
    situation: '解释性矛盾 / 辩论未裁决',
    origin: 'model',
    triage: 'suspected',
    maxSeverity: 'MAJOR',
    confidence: 'human',
    actionPolicy: 'advice',
    confirmState: null,
  },
  // 风格 / 可选改进 → hint / SUGGESTION / advice
  style_advice: {
    id: 'style_advice',
    situation: '风格 / 可选改进',
    origin: 'model',
    triage: 'hint',
    maxSeverity: 'SUGGESTION',
    confidence: 'single_pass',
    actionPolicy: 'advice',
    confirmState: null,
  },
  // 辞书释义 M-K1 definition（非权威）→ suspected / MINOR / advice（非确认路径，不给系统替换）
  definition_advice: {
    id: 'definition_advice',
    situation: '辞书释义命中 M-K1 definition 基线（非权威，待核辞书）',
    origin: 'rule',
    triage: 'suspected',
    maxSeverity: 'MINOR',
    confidence: 'single_pass',
    actionPolicy: 'advice',
    confirmState: null,
  },
  // risk 待核：不进结论，只入待核清单
  risk: {
    id: 'risk',
    situation: 'risk 待核（kbRisk / cite_suspect 未命中 K / 辞书 · 时事等）',
    origin: 'model',
    triage: 'risk',
    maxSeverity: 'SUGGESTION',
    confidence: 'human',
    actionPolicy: 'risk',
    confirmState: null,
  },
}

/** 矩阵 id 联合类型（便于引用）。 */
export type MatrixRowId = keyof typeof MATRIX

/** 取一行（不存在返回 undefined；不抛错）。 */
export function matrixRow(id: string): MatrixRow | undefined {
  return MATRIX[id]
}
