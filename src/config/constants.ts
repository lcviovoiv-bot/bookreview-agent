/** Locked constants for bookreview v1.7. */
export const VERSION = '1.7.0'
export const SCHEMA_VERSION = 'bookreview/1.7'

/** v1.0 §0 / v1.7: single locked profile — no cost caps, no truncation of findings. */
export const PROFILE = {
  name: 'EXTRA_HIGH',
  verifiers: 4,
  debates: 1,
  completeness: 1,
  proofBook: 1,
  verifierTemperature: 0.7,
  proofTemperature: 0.3,
  debateTemperature: 0.0,
  planTemperature: 0.0,
} as const

/**
 * v1.7 §4 行 166：锁死双档 `EXTRA_HIGH / THINKING_HIGH`（与 PROFILE.name 并列）。
 * THINKING_HIGH 是思考/推理强度档位：doctor 探测 reasoning_effort 时优先尝试本档，
 * 端点不接受时按降级阶梯回退（low/medium/high）并在 runtime.warnings 留痕，不降 PROFILE、不截断。
 */
export const THINKING_HIGH = {
  /** 档位名（与 PROFILE.name 组成方案锁定的双档） */
  name: 'THINKING_HIGH',
  /** reasoning_effort 探测优先级：首选 high（等价 THINKING_HIGH），再试端点常见别名，最后降级阶梯 */
  preferredEfforts: ['high', 'medium', 'low'] as const,
  /** enable_thinking 风格的布尔参数别名（部分端点用该参数代替 reasoning_effort） */
  enableThinkingParam: 'enable_thinking',
  /** 端点完全不接受推理参数时的补偿策略：4 路独立 + 输出上限拉满（不降档、不截断） */
  fallback: { verifiers: PROFILE.verifiers, strategy: '4-independent-verifiers-and-max-output' } as const,
} as const

/** Call budget for a 300k-char / 12-chapter / 40-window book (v1.7 §3). */
export const CALL_BUDGET = { base: 328, retryCap: 164, hardCap: 492 } as const
export const FORMAT: { specPerCall: number; specPerRequest: number; formatCallLimit: number } = { specPerCall: 1, specPerRequest: 10, formatCallLimit: 10 }

/** Per-window context budget in characters (v1.7 §3 单窗输入预算表). */
export const WINDOW_BUDGET = {
  windowText: 7500, windowTextMax: 8000, windowTextMin: 4000,
  bookCard: 1500, neighborCards: 1600, otherChapterHits: 3000, otherChapterHitsTrimmed: 1800,
  chapterLedger: 800, mechanicalKnown: 500, affairsTopK: 3200, affairsTopKTrimmed: 1200, affairsAfterTrim: 200,
  prompt: 1500, total: 19600,
} as const

/** Windowing defaults (v1.7 §6 S3.5). */
export const WINDOW = { targetChars: 6500, minChars: 6000, maxChars: 8000, orphanMin: 400, coveredByTarget: 4 } as const

/** Affairs (M-K2N) injection limits (v1.7 §5.1). */
export const AFFAIRS = { chapterTopK: 16, windowTopK: 8, entryMaxChars: 400, warnDays: 7, staleDays: 14, asOfWarnDays: 90, dailyEntryLimit: 40 } as const

/** 单窗上下文条目数上限（与 WINDOW_BUDGET.affairsTopK 的字符预算区分）。 */
export const AFFAIRS_TOP_ENTRIES = 8

/** Allowed risk categories for comments (整合 v1.0 §4.1). Unknown categories are kept as-is by the fuse layer. */
export const CATEGORIES = [
  'typo', 'punctuation', 'unit', 'numbering', 'arithmetic', 'citation', 'duplicate', 'consistency',
  'logic', 'structure', 'evidence', 'coherence', 'style', 'data', 'compliance',
  // v2.2 exhaustive 追加 14 类（保留原有 15 类不改名；只增类别）
  'number', 'date', 'format', 'references', 'proper_noun', 'terminology', 'formula', 'image',
  'footnote', 'layout', 'omission', 'spelling_variant', 'translation', 'romanization',
] as const

/** Words that must never appear in an author-facing note (v1.7 §8B.4). */
export const INTERNAL_TERMS = ['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'SUGGESTION', 'rule_k', 'PROOF_BOOK', 'M-K2', 'M-K3', 'M-K1', 'M-K4', 'M-K5', 'M-K2N', 'PARSE_REF', 'FORMAT_SPEC', 'FAIL', 'verifier', 'confirmState', 'severityOverride', 'actionPolicy'] as const

/** Phrases that must never appear in any report (整合 v1.0 §4.2 / v1.7 §7). */
export const FORBIDDEN_ASSERTIONS = ['已核实', '伪造', '不存在'] as const

/** v1.7 §7.1 confirmation severity table defaults (post-confirmation). */
export interface ConfirmRule { defaultSeverity: string; allowBlocker?: boolean; ruleTag?: string }
export const CONFIRM_SEVERITY_ROWS: { match: string; description: string; default: string; upgrade?: string }[] = [
  { match: 'M-K2 涉政/重要讲话', description: '涉政表述 / 重要讲话引文', default: 'BLOCKER' },
  { match: 'M-K3 法规', description: '法规名称/文号/条款/时效', default: 'BLOCKER' },
  { match: 'M-K2N P1/P2/supersedes', description: '人事任职 / 旧提法 / 旧版表述', default: 'CRITICAL' },
  { match: 'M-K1 纪年/地名/规范词', description: '默认 MAJOR；era_mismatch / place_admin_error → BLOCKER', default: 'MAJOR', upgrade: 'BLOCKER' },
  { match: 'banned_word_legit_quote', description: '禁用词合理引用（初始 hint）：MINOR，禁调级', default: 'MINOR' },
  { match: 'PROOF_BOOK 长尾候选', description: '默认 MINOR；影响语义且命中词表 MAJOR；禁 BLOCKER/CRITICAL', default: 'MINOR', upgrade: 'MAJOR' },
]

export const SEVERITY_ORDER = ['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'SUGGESTION'] as const

export const DEFAULT_GENRE = '学术专著'

/**
 * D-114 体裁族（判据组分流）——由书卡 `genre` 的文本（模型自造名，如「公文写作修改方法原稿样本」）
 * 归一到「判据组」。只决定**提示词里附哪组判据**，不改裁决与红线。
 *   'rewrite-case' ：改稿案例 / 改结构 / 改稿方法讲义 → 附「篇法审查」判据组
 *   'default'      ：其余（学术专著 / 论文 / 新闻 / 科技 …）→ 默认判据
 */
export type GenreFamily = 'rewrite-case' | 'default'

/** 归一：`genre` 文本 → 体裁族。无匹配 → 'default'。 */
export function genreFamilyOf(genre: string | undefined | null): GenreFamily {
  const g = typeof genre === 'string' ? genre.trim() : ''
  if (g.length === 0) return 'default'
  if (/改稿|改结构|改逻辑|修改方法|改写法|改稿案例|修改案例/.test(g)) return 'rewrite-case'
  return 'default'
}

/** 判据组的人读名（注入 bookCardText，仅提示用）。 */
export function genreFamilyLabel(family: GenreFamily): string {
  return family === 'rewrite-case' ? '公文改稿（篇法为主）' : '学术专著（默认）'
}
export const DEFAULT_STYLE_GUIDE = 'GB/T 15834 / GB/T 15835 / GB 3100-3102 / GB/T 7714-2015'
