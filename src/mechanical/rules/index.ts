/**
 * src/mechanical/rules/index.ts —— 确定性文本规则总表（CONTRACTS §3）。
 *
 * 导出：
 *  - RULES: TextRule[]                全部 16 条 R-* 文本规则（ruleId 冻结，见 types.REVIEW_RULE_IDS）
 *  - getRule(ruleId)                  按 ruleId 查（R-* 审校 id；也接受 F-* 别名 → 映射到对应 R-*）
 *  - FORMAT_RULE_MAP                  13 条 F-* → 审校 R-* 的映射（format 支线同源复用，不得另起实现）
 *  - RULE_SEVERITY                    各 R-* 的默认 triage / severity（rules → MechFinding 转换用）
 */
import type { FormatRuleId, ReviewRuleId, RuleParams, RuleHit, Severity, TextRule, Triage } from '../types.ts'
import { FORMAT_RULE_IDS, REVIEW_RULE_IDS } from '../types.ts'
import { PUNCTUATION_RULES } from './punctuation.ts'
import { STYLE_RULES } from './style.ts'
import { LEXICON_RULES } from './lexicon-rules.ts'

export const RULES: TextRule[] = [...PUNCTUATION_RULES, ...STYLE_RULES, ...LEXICON_RULES]

const byId = new Map<string, TextRule>()
for (const r of RULES) byId.set(r.ruleId, r)

/** 13 条 F-* → 审校 R-* 的映射（F-* 均为 R-* 的子集，同源复用）。 */
export const FORMAT_RULE_MAP: Record<FormatRuleId, ReviewRuleId> = {
  'F-QUOTE-CURLY': 'R-QUOTE-CURLY',
  'F-BRACKET-HALF2FULL': 'R-BRACKET-HALF2FULL',
  'F-ELLIPSIS': 'R-ELLIPSIS',
  'F-DASH': 'R-DASH',
  'F-PUNCT-WIDTH': 'R-PUNCT-WIDTH',
  'F-SPACE-CJK-LATIN': 'R-SPACE-CJK-LATIN',
  'F-SPACE-REDUNDANT': 'R-SPACE-REDUNDANT',
  'F-NUM-THOUSAND': 'R-NUM-THOUSAND',
  'F-UNIT-SPACE': 'R-UNIT-SPACE',
  'F-SEQ-STYLE': 'R-SEQ-STYLE',
  'F-DATE-FORMAT': 'R-DATE-FORMAT',
  'F-REF-GBT7714': 'R-REF-GBT7714',
  'F-LITERAL-PAIR': 'R-LITERAL-PAIR',
}

/** 反向映射 R-* → F-*（仅 13 条有 F 映射的规则；其余返回 undefined）。 */
export const REVIEW_TO_FORMAT: Partial<Record<ReviewRuleId, FormatRuleId>> = (() => {
  const out: Partial<Record<ReviewRuleId, FormatRuleId>> = {}
  for (const f of FORMAT_RULE_IDS) out[FORMAT_RULE_MAP[f]] = f
  return out
})()

/**
 * 按 ruleId 取规则。接受 'R-*'；也接受 'F-*'（按 FORMAT_RULE_MAP 解析到对应 R-* 实现）。
 * 未知 id 返回 undefined。
 */
export function getRule(ruleId: string): TextRule | undefined {
  const direct = byId.get(ruleId)
  if (direct) return direct
  const mapped = (FORMAT_RULE_MAP as Record<string, ReviewRuleId | undefined>)[ruleId]
  if (mapped) return byId.get(mapped)
  return undefined
}

/** 全部 ruleId（16 条 R-*；与 types.REVIEW_RULE_IDS 一致性由 tests 校验）。 */
export function listRuleIds(): string[] {
  return RULES.map((r) => r.ruleId)
}

export interface RuleDefaultMeta {
  triage: Triage
  severity: Severity
  ruleTag?: string
}

/**
 * 规则层默认裁决提示（rules → MechFinding 时用；裁决层可覆盖）。
 * R-LEXICON-BANNED：hint / MINOR / ruleTag 'banned_word_legit_quote'（红线：只提示、不作结论）。
 * 其余确定性体例命中：error / MINOR。
 */
export const RULE_DEFAULTS: Record<string, RuleDefaultMeta> = {
  'R-QUOTE-CURLY': { triage: 'error', severity: 'MINOR' },
  'R-BRACKET-HALF2FULL': { triage: 'error', severity: 'MINOR' },
  'R-ELLIPSIS': { triage: 'error', severity: 'MINOR' },
  'R-DASH': { triage: 'error', severity: 'MINOR' },
  'R-PUNCT-WIDTH': { triage: 'error', severity: 'MINOR' },
  'R-SPACE-CJK-LATIN': { triage: 'error', severity: 'MINOR' },
  'R-SPACE-REDUNDANT': { triage: 'error', severity: 'MINOR' },
  'R-NUM-THOUSAND': { triage: 'error', severity: 'MINOR' },
  'R-UNIT-SPACE': { triage: 'error', severity: 'MINOR' },
  'R-SEQ-STYLE': { triage: 'error', severity: 'MINOR' },
  'R-DATE-FORMAT': { triage: 'error', severity: 'MINOR' },
  'R-REF-GBT7714': { triage: 'error', severity: 'MINOR' },
  'R-LITERAL-PAIR': { triage: 'error', severity: 'MINOR' },
  // R-TYPO-PAIR：3 字及以上词条 / 高置信 2 字白名单 → error/MINOR；其余 2 字词条规则自身给 triage 'hint'（防误改）
  'R-TYPO-PAIR': { triage: 'error', severity: 'MINOR' },
  'R-LEXICON-BANNED': { triage: 'hint', severity: 'MINOR', ruleTag: 'banned_word_legit_quote' },
  'R-HALF-FULL-ALNUM': { triage: 'error', severity: 'MINOR' },
}

/** 供测试与 CI 断言：RULES 覆盖 CONTRACTS 冻结清单（少 / 多都报错）。 */
export function missingOrExtraRuleIds(): { missing: string[]; extra: string[] } {
  const have = new Set(RULES.map((r) => r.ruleId))
  const know = new Set<string>(REVIEW_RULE_IDS)
  const missing = [...know].filter((id) => !have.has(id))
  const extra = [...have].filter((id) => !know.has(id))
  return { missing, extra }
}

/** 统一扫描入口（带 params 传参；纯函数）。 */
export function scanWith(ruleId: string, text: string, params?: RuleParams): RuleHit[] {
  const rule = getRule(ruleId)
  if (!rule) return []
  return rule.scan(text, params)
}

export type { FormatRuleId, ReviewRuleId, RuleHit, RuleParams, TextRule }
