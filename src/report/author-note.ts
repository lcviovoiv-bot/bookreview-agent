/**
 * src/report/author-note.ts —— `authorNote` 模板兜底 + 清洗（§8B.4）。
 *
 * 口径：
 *  - 每条 MINOR 及以上条目必带 `authorNote`，≤120 字，面向作者，**不出现内部术语**
 *    （`INTERNAL_TERMS` 0 次：rule_k / PROOF_BOOK / M-K2 / BLOCKER / MAJOR …）。
 *  - 由裁决层生成 + 本模板兜底：`ensureAuthorNote(c)` 当 `c.authorNote` 为空/含内部术语/超长时
 *    用 `authorLabel` / `authorTriage` 等编辑语生成模板。
 *  - `sanitizeAuthorNote(text)`：清洗任意文本 → 去内部术语 + 禁语中性化 + 截断 ≤120。
 *
 * 确定性：不引入随机 / 时间；同输入同输出。
 */
import type { ReviewComment } from '../contracts.ts'
import { FORBIDDEN_ASSERTIONS } from '../config/constants.ts'
import { hasInternalEnum, neutralizeAssertions, replaceInternalTerms, authorLabel, authorTriage } from './labels.ts'
import { clip, oneLine, safeText } from './shared.ts'

export const AUTHOR_NOTE_MAX = 120

/** 内部术语出现检测（INTERNAL_TERMS 里的全部词 + 内部枚举正则）。 */
export function containsInternalTerm(text: string): boolean {
  if (!text) return false
  if (hasInternalEnum(text)) return true
  // 与 constants.INTERNAL_TERMS 同口径（逐词查；含中文环境下的英文词）。
  const terms = [
    'BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'SUGGESTION', 'rule_k', 'PROOF_BOOK',
    'M-K1', 'M-K2', 'M-K3', 'M-K4', 'M-K5', 'M-K2N', 'PARSE_REF', 'FORMAT_SPEC',
    'FAIL', 'verifier', 'confirmState', 'severityOverride', 'actionPolicy',
  ]
  return terms.some(t => text.includes(t))
}

/**
 * 清洗一段面向作者的文字：
 *  1) 折叠空白、去首尾；
 *  2) 内部术语 → 作者版编辑语（`replaceInternalTerms`）；
 *  3) 禁语中性化（FORBIDDEN_ASSERTIONS）；
 *  4) 截断 ≤ `max`（默认 120）。
 */
export function sanitizeAuthorNote(text: string | null | undefined, max = AUTHOR_NOTE_MAX): string {
  let out = oneLine(text ?? '')
  if (!out) return ''
  if (containsInternalTerm(out)) out = replaceInternalTerms(out)
  out = neutralizeAssertions(out)
  // 兜底：如果还有任何 INTERNAL_TERMS 残留，去词。
  if (containsInternalTerm(out)) out = replaceInternalTerms(out)
  out = oneLine(out)
  return clip(out, max)
}

/**
 * 模板兜底（面向作者，≤120 字，0 内部术语）。
 * 组成：`【级别】摘要 + 建议动作`。
 */
export function templateAuthorNote(c: Pick<ReviewComment, 'severity' | 'triage' | 'summary' | 'suggestedEdit' | 'advice' | 'category'>): string {
  const label = authorLabel(c.severity)
  const tri = authorTriage(c.triage)
  const sum = sanitizeAuthorNote(c.summary, 70) || '请核对相关表述'
  const advice = sanitizeAuthorNote(c.advice ?? '', 40)
  let action = ''
  if (c.suggestedEdit && c.suggestedEdit.kind === 'replace' && c.suggestedEdit.text) {
    const repl = sanitizeAuthorNote(c.suggestedEdit.text, 24)
    action = repl ? `建议改为「${repl}」。` : '建议按意见核对修改。'
  } else if (c.suggestedEdit && c.suggestedEdit.kind === 'delete') {
    action = '建议酌删。'
  } else if (c.suggestedEdit && c.suggestedEdit.kind === 'insert') {
    action = '建议酌补。'
  } else if (advice) {
    action = advice.endsWith('。') ? advice : `${advice}。`
  } else {
    action = '请核对并酌情修改。'
  }
  const head = `【${label}·${tri}】`
  const budget = Math.max(20, AUTHOR_NOTE_MAX - head.length - action.length)
  return sanitizeAuthorNote(`${head}${clip(sum, budget)}${action}`, AUTHOR_NOTE_MAX)
}

/**
 * 保证 `authorNote` 非空（MINOR 及以上必填）、≤120 字、无内部术语。
 *  - 现有 `c.authorNote` 合规（非空、无内部术语、≤120）→ 原样（clean 后）返回；
 *  - 否则 → 模板兜底；
 *  - SUGGESTION / 非 MINOR 以上也可以有（可选），模板同样可用。
 */
export function ensureAuthorNote(c: ReviewComment): string {
  const raw = typeof c.authorNote === 'string' ? c.authorNote : ''
  const clean = sanitizeAuthorNote(raw, AUTHOR_NOTE_MAX)
  if (clean.length >= 4 && !containsInternalTerm(raw) && raw.length <= AUTHOR_NOTE_MAX) return clean
  if (clean.length >= 4 && raw.length <= AUTHOR_NOTE_MAX && hasInternalEnum(raw) === false) {
    // 清洗后合规（例如只含禁语 → 中性化后仍可读）：仍优先用清洗后的原意。
    if (!containsInternalTerm(raw)) return clean
  }
  return templateAuthorNote(c)
}

/** `authorNote` 是否达标（非空 + 无内部术语 + 无禁语 + ≤120）。 */
export function isAuthorNoteValid(c: Pick<ReviewComment, 'authorNote'>): boolean {
  const n = c.authorNote
  if (typeof n !== 'string') return false
  if (n.trim().length === 0) return false
  if (n.length > AUTHOR_NOTE_MAX) return false
  if (containsInternalTerm(n)) return false
  for (const w of FORBIDDEN_ASSERTIONS) if (n.includes(w)) return false
  return true
}

export { safeText }
