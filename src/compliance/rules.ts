/**
 * src/compliance/rules.ts —— CY/T 266—2023 编校差错率折算与固定词表（纯程序、零外联、确定性）。
 *
 * 加权口径（v2.0 §3.7，逐条对标）：
 *   一般字错 1；同一错字全书封顶 4；多漏 2–5 字计 2、>5 字计 3；
 *   简繁混用 0.5（全书封顶 1.5）；标点 / 破折号 / 行首末标点 0.1；计量符号 0.5（全书封顶 1.5）；
 *   封面 / 扉页 / 版权页 / 书脊 / 作者署名 / 书名核心部位双倍计错 ×2。
 * 折算单位：‱（万分之一），合格线 ≤ 1.0。
 *
 * 红线（v2.0 §3.7）：**内容质量红线（一票否决，不计入差错率）与编校质量差错率严格分立**——
 * 本文件的 `computeErrorRate` 只统计编校类（category ∈ EDITING_CATEGORIES）；
 * 涉政 / 逻辑 / 事实 / 结构等内容类条目由 `computeContentRedline` 单独统计，不进差错率分子。
 */
import type { ReviewComment } from '../contracts.ts'
import type {
  ComplianceLevel,
  ContentRedlineItem,
  ContentRedlineResult,
  ErrorRateInput,
  ErrorRateResult,
} from './types.ts'

/** 合格线（‱）。 */
export const ERROR_RATE_THRESHOLD = 1.0

/**
 * 编校类 category（计入 CY/T 266 编校差错率）：字词 / 标点 / 单位量 / 编号序号 / 重复 /
 * 体例 / 引文著录 / 前后一致。
 */
export const EDITING_CATEGORIES: readonly string[] = [
  'typo', 'punctuation', 'unit', 'numbering', 'duplicate', 'style', 'citation', 'consistency',
  // v2.2 exhaustive：新类别中属「编校差错」口径的（照常计入 CY/T 266 差错率）
  'number', 'date', 'references', 'proper_noun', 'terminology', 'spelling_variant', 'romanization', 'omission',
]

/**
 * 内容类 category（内容质量红线，**不计入**差错率）：逻辑 / 结构 / 证据 / 连贯 / 数据 / 算式 /
 * 合规涉政 / 其他。它们是否「一票否决」只看未处理的 error 级阻断 / 重大条目。
 */
export const CONTENT_CATEGORIES: readonly string[] = [
  'logic', 'structure', 'evidence', 'coherence', 'data', 'arithmetic', 'compliance', 'other',
]

/** 是否编校类（计入差错率）。未知 category 视为内容类（不混入差错率——「有输入依据才计」）。 */
export function isEditingCategory(category: string | null | undefined): boolean {
  return typeof category === 'string' && EDITING_CATEGORIES.includes(category)
}

/** 类别 → 计错权重（编校类；默认一般字错 1）。 */
const CATEGORY_WEIGHT: Readonly<Record<string, number>> = {
  typo: 1,
  unit: 0.5,
  punctuation: 0.1,
  duplicate: 1,
  numbering: 1,
  style: 1,
  citation: 1,
  consistency: 1,
}

/** 同一错字全书封顶（分值）。 */
const SAME_TYPO_CAP = 4
/** 简繁混用全书封顶（0.5 / 条）。 */
const SIMPLIFIED_TRADITIONAL_CAP = 1.5
/** 计量符号全书封顶（0.5 / 条）。 */
const UNIT_CAP = 1.5

/** 从批注摘要 / 正文中识别「多漏 N 字」的加权分值（2–5 字计 2，>5 字计 3；兼容中文数字）。 */
const CN_NUM: Readonly<Record<string, number>> = { 二: 2, 两: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }
function omissionWeight(c: ReviewComment): number | null {
  const text = `${c.summary ?? ''} ${c.bodyMarkdown ?? ''}`
  const m = /(?:漏(?:了)?|多漏|脱漏)\s*(\d+|[二两兩三四五六七八九十])\s*字/.exec(text)
  if (!m) return null
  const raw = m[1]!
  const n = CN_NUM[raw] ?? Number(raw)
  if (!Number.isFinite(n) || n < 2) return null
  return n > 5 ? 3 : 2
}

/** 简繁混用标记（按文字描述，不依赖外部分词库）。 */
function isMixedScript(c: ReviewComment): boolean {
  return /简繁|繁简混用|简化字.*繁体|繁体.*简化/.test(`${c.summary ?? ''} ${c.bodyMarkdown ?? ''}`)
}

/** 核心部位（封面 / 扉页 / 版权页 / 书脊 / 作者署名 / 书名）。 */
export function isCoreComment(c: ReviewComment, coreIds: ReadonlySet<string>): boolean {
  const bid = c.location?.book?.blockId ?? ''
  if (coreIds.has(bid)) return true
  // rev-docedit #6：旧版对 summary 全文做「书名|版权页…」文本匹配 → 正文块只因摘要提到
  // 「此处引用了书名页的写法」就被 ×2 加权。核心部位只认 blockId / coreBlockIds。
  return c.category === 'compliance' && /封面|扉页|版权页|书脊|作者署名|书名/.test(c.category + ' ' + (c.summary ?? ''))
}

/** 同一错字键：按批注的精确引文，逐字归一化（去空白）。 */
function typoKey(c: ReviewComment): string {
  return (c.location?.book?.quoteSelector?.exact ?? c.summary ?? '').replace(/\s+/g, '')
}

// ---------------------------------------------------------------- 三级字表降噪（M-6）

/**
 * 《通用规范汉字表》三级字表（示例小表：专用于人名 / 地名等生僻字）。
 * 完整 8105 字表（含三级 1605 字）由知识包 M-K1 装载；此处内置必要子集，保证
 * 「三级字命中人名 / 地名上下文时自动降噪防误报」在无知识包时也生效（纯程序、零外联）。
 */
export const LEVEL3_CHARS: readonly string[] = [
  '龘', '靐', '齉', '齾', '爩', '灪', '龖', '厵', '纞', '虋', '靇', '飝', '鱻', '麤', '矗',
  '甪', '埭', '圩', '垟', '岙', '汖', '沚', '浍', '塅', '岜', '崀', '垌', '埇', '堎', '塬',
  '硿', '砼', '畈', '畲', '寮', '崳', '嵊', '溆', '滁', '鄞', '婺', '歙', '黟', '郫', '郯',
  '蠡', '湄', '汨', '汭', '沭', '泷', '浈', '涪', '淠', '漯', '濮', '瀍', '澧', '沅', '湟',
  '邛', '邳', '酃', '醴', '阆', '阌', '隰', '陉', '郧', '夔', '筠', '珙', '珥', '珣',
]

const LEVEL3_SET: ReadonlySet<string> = new Set(LEVEL3_CHARS)

/** 人名 / 地名上下文标记（summary / bodyMarkdown / 引文前后文中出现即视为专名语境）。 */
// rev-docedit #3：去掉 圩/埭/岙/畈 自身（原正则自匹配会把「错字：圩→墟」直接降噪抹掉），
// 且只看引文**前后文**而非 summary / bodyMarkdown 全文（否则「该地区用字“圩”应为“墟”」的“地区”
// 就把普通错字整条抹掉 → 差错率分子偏低）。
const PROPER_CONTEXT_RE = /人名|地名|姓氏|人名用字|地名用字|村|镇|乡|县|区|市|省|州|旗|盟|河|江|湖|山|岛|湾|港|站|街道|社区|屯|堡|寨|岗|坪|坝|沟|峪|坳|冲|塝/

/**
 * 三级字表降噪：引文含三级字表生僻字 **且** 引文前后文呈人名 / 地名等专名语境
 * → 视为专名用字误报，**自动降噪**（不计入差错率，不改写原文）。
 */
export function isLevel3Noise(c: ReviewComment): boolean {
  const exact = c.location?.book?.quoteSelector?.exact ?? ''
  let hasL3 = false
  for (const ch of exact) if (LEVEL3_SET.has(ch)) { hasL3 = true; break }
  if (!hasL3) return false
  const ctx = `${c.location?.book?.quoteSelector?.prefix ?? ''}${c.location?.book?.quoteSelector?.suffix ?? ''}`
  if (PROPER_CONTEXT_RE.test(ctx)) return true
  // 显式「人名/地名/用字」声明仍允许（只认明确的专名标记，不看「地区」这类普通词）
  return /人名|地名|姓氏|专名/.test(`${c.summary ?? ''} ${c.bodyMarkdown ?? ''}`)
}

/**
 * 确定性折算：只统计 triage === 'error' 且未处理（editorState open / stale）的**编校类**批注；
 * risk / 已处理 / 内容类 / 三级字降噪条目不计入。返回‱值（保留 4 位小数，便于稳定比对）。
 */
export function computeErrorRate(input: ErrorRateInput): ErrorRateResult {
  const comments = Array.isArray(input.comments) ? input.comments : []
  const totalChars = Number.isFinite(input.totalChars) ? Math.max(0, input.totalChars) : 0
  const coreIds = new Set(input.coreBlockIds ?? [])
  const typoSeen = new Map<string, number>()
  let mixed = 0
  let unit = 0
  let weighted = 0
  let errorCount = 0
  let noiseSuppressed = 0
  let contentExcluded = 0

  for (const c of comments) {
    if (c.triage !== 'error') continue
    const state = c.editorState ?? 'open'
    if (state !== 'open' && state !== 'stale') continue
    // 内容类（涉政 / 逻辑 / 事实 / 结构等）不进差错率分子：另由 computeContentRedline 统计。
    if (!isEditingCategory(c.category)) {
      contentExcluded += 1
      continue
    }
    // 三级字表人名 / 地名上下文自动降噪：不计入差错率。
    if (isLevel3Noise(c)) {
      noiseSuppressed += 1
      continue
    }
    errorCount += 1
    const om = omissionWeight(c)
    let w = om ?? CATEGORY_WEIGHT[c.category] ?? 1
    // 简繁混用：0.5 / 条（全书封顶 1.5）。按「简繁混用 0.5」单一口径计，不与基础字错叠加。
    // rev-docedit #7：简繁权重只作用于 typo 类；否则 punctuation(0.1) 被覆盖成 0.5（5 倍）
    if (c.category === 'typo' && isMixedScript(c) && !om) {
      if (mixed >= SIMPLIFIED_TRADITIONAL_CAP) {
        w = 0
      } else {
        const add = Math.min(0.5, SIMPLIFIED_TRADITIONAL_CAP - mixed)
        mixed += add
        w = add
      }
    } else if (c.category === 'unit') {
      // 计量符号：0.5 / 条（全书封顶 1.5）。**只计一次**（基础权重即计分值，不再叠加附加分）。
      if (unit >= UNIT_CAP) {
        w = 0
      } else {
        const add = Math.min(0.5, UNIT_CAP - unit)
        unit += add
        w = add
      }
    } else if (!om && c.category === 'typo') {
      // 同一错字全书封顶 4 分。
      const key = typoKey(c)
      const used = typoSeen.get(key) ?? 0
      if (used >= SAME_TYPO_CAP) {
        w = 0
      } else {
        const add = Math.min(w, SAME_TYPO_CAP - used)
        typoSeen.set(key, used + add)
        w = add
      }
    }
    if (isCoreComment(c, coreIds)) w *= 2
    weighted += w
  }

  // 程序确定性附加项（如页眉不一致 ×2）计入加权分，但不算 errorCount。
  const extra = Number.isFinite(input.extraWeighted) ? Math.max(0, Number(input.extraWeighted)) : 0
  const roundedWeighted = Math.round((weighted + extra) * 1000) / 1000
  const perTenThousand = totalChars > 0
    ? Math.round((roundedWeighted / totalChars) * 1e4 * 1e4) / 1e4
    : 0
  // P0 #1：totalChars <= 0 但存在已确认编校差错时不得静默判合格
  const level: ComplianceLevel = totalChars <= 0
    ? (roundedWeighted > 0 ? '不合格' : '合格')
    : (perTenThousand <= ERROR_RATE_THRESHOLD ? '合格' : '不合格')
  return {
    errorCount,
    totalChars,
    weightedErrors: roundedWeighted,
    perTenThousand,
    level,
    threshold: ERROR_RATE_THRESHOLD,
    noiseSuppressed,
    contentExcluded,
  }
}

/**
 * 内容质量红线（一票否决）：未处理的 error 级内容类（涉政 / 逻辑 / 事实 / 结构等）阻断 / 重大条目。
 * **不计入** 编校差错率（与 `computeErrorRate` 严格分立）。
 */
export function computeContentRedline(comments: readonly ReviewComment[]): ContentRedlineResult {
  const items: ContentRedlineItem[] = []
  let blockers = 0
  let criticals = 0
  for (const c of comments ?? []) {
    if (c.triage !== 'error') continue
    const state = c.editorState ?? 'open'
    if (state !== 'open' && state !== 'stale') continue
    if (isEditingCategory(c.category)) continue
    if (c.severity === 'BLOCKER') blockers += 1
    else if (c.severity === 'CRITICAL') criticals += 1
    else continue
    items.push({
      commentId: c.commentId,
      category: c.category,
      severity: c.severity,
      summary: c.summary ?? '',
      blockId: c.location?.book?.blockId ?? '',
    })
  }
  return { blockers, criticals, veto: blockers > 0, items }
}

/** 重大选题关键词（党史国史 / 民族宗教 / 外交 / 港澳台 / 国界等）。 */
export const MAJOR_TOPIC_KEYWORDS: readonly string[] = [
  '党史', '国史', '民族宗教', '宗教政策', '外交', '港澳台', '国界', '边界', '领土',
]

/** 地图 / 疆域 / 国界 / 政区 / 示意图图注关键词。 */
export const MAP_KEYWORDS: readonly string[] = [
  '地图', '疆域', '国界', '政区', '示意图', '区划图',
]

/**
 * 审图号（M-7 收窄 + 补齐新式）：
 *   旧式 `审字〔202X〕XXXX号`（兼容 [ ] 【 】）；新式 `GS（202X）XXXX号`（全角括号 + GS 前缀，兼容半角）。
 * 必须带 `审字` 或 `GS` 前缀才命中，避免把普通括注数字误判为审图号。
 */
export const MAP_APPROVAL_RE = /(?:GS\s*[（(]\s*\d{4}\s*[）)]\s*\d{3,6}\s*号|审字\s*[〔\[【]\s*\d{2,4}\s*[〕\]】]\s*\d{1,5}\s*号)/g

/**
 * 重大选题备案号（M-7 收窄到真实备案号形态，不再把普通「备案 + 数字」误压成备案号）：
 *   ① `(重大选题)备案〔202X〕XXXX号`（必须带文号括注）；
 *   ② `重大选题备案号：2024-001`（必须带「重大选题」限定 + 年份-序号形态）。
 */
export const FILING_NUMBER_RE = /(?:(?:重大选题)?备案\s*[〔\[【]\s*\d{4}\s*[〕\]】]\s*\d{1,5}\s*号|重大选题备案(?:号)?\s*[:：]?\s*\d{4}\s*[-—]\s*\d{1,6}(?:\s*号)?)/g

/** 去重且保持输入顺序（确定性）。 */
export function uniqueInOrder(items: readonly string[]): string[] {
  return [...new Set(items.filter(x => x.trim().length > 0))]
}
