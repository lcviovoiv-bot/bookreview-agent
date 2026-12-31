/**
 * src/report/labels.ts —— §8B.5 编辑语映射（**单一映射表**）+ 内部枚举 / 禁语检测工具。
 *
 * 口径（v1.7 §8B.5 表，逐项照抄，不得改写）：
 *   severity（审稿意见书 / 作者版）：
 *     BLOCKER → 必须改 · 阻断 / 必须修改（影响出版）
 *     CRITICAL → 必须改 · 重大 / 必须修改
 *     MAJOR → 应改 / 建议修改
 *     MINOR → 建议改 / 可改可不改
 *     SUGGESTION → 可选优化 / 可选优化
 *   triage（审稿意见书 / 作者版）：
 *     error → 错误 / 错误
 *     suspected → 疑似 / 疑似（请核对）
 *     hint → 提示 / 提示
 *     risk → 待核（仅列待核清单） / 待核（请核对）
 *   origin（审稿意见书 / 作者版）：
 *     rule / mechanical → 确定性检查 / 体例检查
 *     model → 智能审校 / 内容审校
 *     rule_k → 知识库比对 / 参考资料比对
 *     both → 交叉确认 / 复核确认
 *
 * 红线：报告正文与作者版中**不得出现内部枚举**（§12 附录的「内部」小节除外）。
 * 本文件是这些映射的唯一来源；其它 report 文件一律从这里取编辑语。
 */
import type { EditorState, Origin, Severity, Triage } from '../contracts.ts'
import { FORBIDDEN_ASSERTIONS, INTERNAL_TERMS } from '../config/constants.ts'

// ---------------------------------------------------------------- 映射表（单一来源）

export const EDITOR_SEVERITY_LABEL: Readonly<Record<Severity, string>> = {
  BLOCKER: '必须改 · 阻断',
  CRITICAL: '必须改 · 重大',
  MAJOR: '应改',
  MINOR: '建议改',
  SUGGESTION: '可选优化',
}

export const AUTHOR_SEVERITY_LABEL: Readonly<Record<Severity, string>> = {
  BLOCKER: '必须修改（影响出版）',
  CRITICAL: '必须修改',
  MAJOR: '建议修改',
  MINOR: '可改可不改',
  SUGGESTION: '可选优化',
}

export const EDITOR_TRIAGE_LABEL: Readonly<Record<Triage, string>> = {
  error: '错误',
  suspected: '疑似',
  hint: '提示',
  risk: '待核（仅列待核清单）',
}

export const AUTHOR_TRIAGE_LABEL: Readonly<Record<Triage, string>> = {
  error: '错误',
  suspected: '疑似（请核对）',
  hint: '提示',
  risk: '待核（请核对）',
}

export const EDITOR_ORIGIN_LABEL: Readonly<Record<Origin, string>> = {
  rule: '确定性检查',
  mechanical: '确定性检查',
  model: '智能审校',
  rule_k: '知识库比对',
  both: '交叉确认',
}

export const AUTHOR_ORIGIN_LABEL: Readonly<Record<Origin, string>> = {
  rule: '体例检查',
  mechanical: '体例检查',
  model: '内容审校',
  rule_k: '参考资料比对',
  both: '复核确认',
}

/** 编辑处理状态（`editorState`）的编辑语。「edited」必须标「人工改（未确认）」（v1.7 §8B.2）。 */
export const EDITOR_STATE_LABEL: Readonly<Record<EditorState, string>> = {
  open: '未处理',
  adopted: '已采纳',
  dismissed: '已判不修改',
  edited: '人工改（未确认）',
  stale: '锚点失效',
}

/** 类别（`category`）的编辑语（报告分组用；未知类别归「其他」，不回显内部串）。 */
export const CATEGORY_LABEL: Readonly<Record<string, string>> = {
  typo: '字词',
  punctuation: '标点',
  unit: '单位与量',
  numbering: '编号与序号',
  arithmetic: '算式与数据',
  citation: '引文与文献',
  duplicate: '重复',
  consistency: '前后一致性',
  logic: '逻辑与论证',
  structure: '结构',
  evidence: '证据与出处',
  coherence: '连贯性',
  style: '写作与体例',
  data: '数据与图表',
  format: '公式排版',
  compliance: '合规与规范',
  // v2.2 exhaustive 追加 14 类的编辑语
  number: '数字与数值',
  date: '日期与纪年',
  references: '参考文献与著录',
  proper_noun: '专名与地名',
  terminology: '术语与提法',
  formula: '公式与符号',
  image: '插图与图表',
  footnote: '脚注与尾注',
  layout: '版面与版式',
  omission: '漏字与漏项',
  spelling_variant: '异形词与规范写法',
  translation: '译文与译名',
  romanization: '拼音与罗马化',
}

/** 知识包（`packId`）的编辑语名称。报告正文只写这个，不写内部包代号。 */
export const PACK_LABEL: Readonly<Record<string, string>> = {
  'M-K1': '规范与纪年地名包',
  'M-K2': '涉政与重要讲话包',
  'M-K2N': '时政增量包',
  'M-K3': '法规包',
  'M-K4': '出版标准包',
  'M-K5': '社内资产包',
}

export const OUTCOME_LABEL: Readonly<Record<string, string>> = {
  downgraded: '降级（降为疑似）',
  upheld: '维持',
  unadjudicated: '未裁决',
}

// ---------------------------------------------------------------- 取值函数（带安全兜底）

export function editorLabel(sev: Severity | string | null | undefined): string {
  return (sev && EDITOR_SEVERITY_LABEL[sev as Severity]) || '其他'
}

export function authorLabel(sev: Severity | string | null | undefined): string {
  return (sev && AUTHOR_SEVERITY_LABEL[sev as Severity]) || '其他'
}

export function editorTriage(triage: Triage | string | null | undefined): string {
  return (triage && EDITOR_TRIAGE_LABEL[triage as Triage]) || '其他'
}

export function authorTriage(triage: Triage | string | null | undefined): string {
  return (triage && AUTHOR_TRIAGE_LABEL[triage as Triage]) || '其他'
}

export function editorOrigin(origin: Origin | string | null | undefined): string {
  return (origin && EDITOR_ORIGIN_LABEL[origin as Origin]) || '其他'
}

export function authorOrigin(origin: Origin | string | null | undefined): string {
  return (origin && AUTHOR_ORIGIN_LABEL[origin as Origin]) || '其他'
}

export function editorStateLabel(state: EditorState | string | null | undefined): string {
  return (state && EDITOR_STATE_LABEL[state as EditorState]) || '未处理'
}

export function categoryLabel(category: string | null | undefined): string {
  if (!category) return '其他'
  return CATEGORY_LABEL[category] ?? '其他'
}

export function packLabel(packId: string | null | undefined): string {
  if (!packId) return '知识包'
  return PACK_LABEL[packId] ?? '知识包'
}

export function outcomeLabel(outcome: string | null | undefined): string {
  if (!outcome) return '未裁决'
  return OUTCOME_LABEL[outcome] ?? '未裁决'
}

// ---------------------------------------------------------------- 内部枚举 / 禁语检测

/**
 * 内部枚举（英文）检测正则——与 task-34 / 方案 §8B.5 的审计口径一致。
 * 注意：**不带 g 标志**（可安全复用 `.test`）；需要逐项定位请用 `findInternalEnums`。
 */
export const INTERNAL_ENUM_RE = /\b(BLOCKER|CRITICAL|MAJOR|MINOR|SUGGESTION|rule_k|PROOF_BOOK|M-K[1-5]N?|PARSE_REF|FORMAT_SPEC)\b/

export interface InternalEnumHit {
  token: string
  index: number
}

/** 逐项定位文本里出现的内部枚举（确定性：按出现先后）。 */
export function findInternalEnums(text: string): InternalEnumHit[] {
  const hits: InternalEnumHit[] = []
  if (!text) return hits
  const re = new RegExp(INTERNAL_ENUM_RE.source, 'g')
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    hits.push({ token: m[1], index: m.index })
    if (m.index === re.lastIndex) re.lastIndex += 1
  }
  return hits
}

export function hasInternalEnum(text: string): boolean {
  return INTERNAL_ENUM_RE.test(text ?? '')
}

export interface WordHit {
  token: string
  index: number
}

/** 禁语（FORBIDDEN_ASSERTIONS：已核实 / 伪造 / 不存在）逐项定位。 */
export function findForbiddenAssertions(text: string, words: readonly string[] = FORBIDDEN_ASSERTIONS): WordHit[] {
  const hits: WordHit[] = []
  if (!text) return hits
  for (const w of words) {
    let from = 0
    for (;;) {
      const i = text.indexOf(w, from)
      if (i < 0) break
      hits.push({ token: w, index: i })
      from = i + w.length
    }
  }
  hits.sort((a, b) => a.index - b.index)
  return hits
}

export function hasForbiddenAssertion(text: string): boolean {
  return findForbiddenAssertions(text).length > 0
}

/** 禁语的中性改写（报告渲染前对**引用文本**做兜底，保证全文 0 禁语）。 */
const ASSERTION_REPLACEMENTS: readonly [string, string][] = [
  ['已核实', '已比对'],
  ['伪造', '存疑'],
  ['不存在', '未找到'],
]

export function neutralizeAssertions(text: string): string {
  if (!text) return ''
  let out = text
  for (const [from, to] of ASSERTION_REPLACEMENTS) {
    if (out.includes(from)) out = out.split(from).join(to)
  }
  for (const w of FORBIDDEN_ASSERTIONS) {
    if (out.includes(w)) out = out.split(w).join('（略）')
  }
  return out
}

/**
 * 作者版文本里残留内部术语（`INTERNAL_TERMS`，含 `confirmState` / `verifier` 等）的编辑语替换表。
 * 顺序：先长后短，避免 `M-K2N` 被 `M-K2` 截断。
 */
const TERM_REPLACEMENTS: readonly [string, string][] = [
  ['severityOverride', '级别调整'],
  ['confirmState', '确认状态'],
  ['actionPolicy', '处理方式'],
  ['verifier', '审校'],
  ['PROOF_BOOK', '校对复核'],
  ['PARSE_REF', '题录解析'],
  ['FORMAT_SPEC', '格式规范'],
  ['rule_k', '参考资料比对'],
  ['M-K2N', '时政资料'],
  ['M-K1', '规范资料'],
  ['M-K2', '涉政资料'],
  ['M-K3', '法规资料'],
  ['M-K4', '出版标准'],
  ['M-K5', '社内资料'],
  ['BLOCKER', '必须修改（影响出版）'],
  ['CRITICAL', '必须修改'],
  ['MAJOR', '建议修改'],
  ['MINOR', '可改可不改'],
  ['SUGGESTION', '可选优化'],
  ['FAIL', '未通过'],
]

/** 把一段文本里残留的内部术语替换为作者可读的表达（不改动正常中文）。 */
export function replaceInternalTerms(text: string): string {
  let out = text ?? ''
  if (!out) return ''
  for (const [from, to] of TERM_REPLACEMENTS) {
    if (out.includes(from)) out = out.split(from).join(to)
  }
  // 兜底：任何仍能被 INTERNAL_ENUM_RE 命中的 token 一律移除，保证 0 命中。
  out = out.replace(new RegExp(INTERNAL_ENUM_RE.source, 'g'), '')
  // INTERNAL_TERMS 里其余词（不在枚举正则内）也一并清理。
  for (const t of INTERNAL_TERMS) {
    if (out.includes(t)) out = out.split(t).join('')
  }
  return out
}
