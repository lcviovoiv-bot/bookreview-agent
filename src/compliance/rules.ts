/**
 * src/compliance/rules.ts —— CY/T 266—2023 差错率折算与固定词表（纯程序、零外联、确定性）。
 *
 * 加权口径（v2.0 §3.7）：一般字错 1；同一错字全书封顶 4；多漏 2–5 字计 2、>5 字计 3；
 * 简繁混用 0.5（全书封顶 1.5）；标点 / 破折号 / 行首末标点 0.1；计量符号 0.5（全书封顶 1.5）；
 * 核心部位（封面 / 扉页 / 版权页 / 书脊 / 作者署名 / 书名）双倍计错。
 * 折算单位：‱（万分之一），合格线 ≤ 1.0。
 */
import type { ReviewComment } from '../contracts.ts'
import type { ComplianceLevel, ErrorRateInput, ErrorRateResult } from './types.ts'

/** 合格线（‱）。 */
export const ERROR_RATE_THRESHOLD = 1.0

/** 类别 → 计错权重（默认一般字错 1）。 */
const CATEGORY_WEIGHT: Readonly<Record<string, number>> = {
  typo: 1,
  unit: 0.5,
  punctuation: 0.1,
  duplicate: 1,
  numbering: 1,
  style: 1,
  citation: 1,
  consistency: 1,
  logic: 1,
  structure: 1,
  evidence: 1,
  coherence: 1,
  data: 1,
  compliance: 1,
  other: 1,
}

/** 同一错字全书封顶（分值）。 */
const SAME_TYPO_CAP = 4
/** 简繁混用全书封顶。 */
const SIMPLIFIED_TRADITIONAL_CAP = 1.5
/** 计量符号全书封顶。 */
const UNIT_CAP = 1.5

/** 从批注摘要 / 正文中识别「多漏 N 字」的加权分值。 */
function omissionWeight(c: ReviewComment): number | null {
  const text = `${c.summary ?? ''} ${c.bodyMarkdown ?? ''}`
  const m = /(?:漏(?:了)?|多漏|脱漏)\s*(\d+)\s*字/.exec(text)
  if (!m) return null
  const n = Number(m[1])
  if (!Number.isFinite(n) || n < 2) return null
  return n > 5 ? 3 : 2
}

/** 简繁混用标记（按文字描述，不依赖外部分词库）。 */
function isMixedScript(c: ReviewComment): boolean {
  return /简繁|繁简混用|简化字.*繁体|繁体.*简化/.test(`${c.summary ?? ''} ${c.bodyMarkdown ?? ''}`)
}

/** 核心部位（书名 / 扉页 / 版权页 / 书脊 / 作者署名）。 */
function isCoreComment(c: ReviewComment, coreIds: ReadonlySet<string>): boolean {
  const bid = c.location?.book?.blockId ?? ''
  if (coreIds.has(bid)) return true
  return /封面|扉页|版权页|书脊|作者署名|书名/.test(`${c.category} ${c.summary ?? ''}`)
}

/** 同一错字键：按批注的精确引文，逐字归一化（去空白）。 */
function typoKey(c: ReviewComment): string {
  return (c.location?.book?.quoteSelector?.exact ?? c.summary ?? '').replace(/\s+/g, '')
}

/**
 * 确定性折算：只统计 triage === 'error' 且未处理（editorState open / stale）的批注；
 * risk / 已处理 / 非 error 不计入。返回‱值（保留 4 位小数，便于稳定比对）。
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

  for (const c of comments) {
    if (c.triage !== 'error') continue
    const state = c.editorState ?? 'open'
    if (state !== 'open' && state !== 'stale') continue
    errorCount += 1
    const om = omissionWeight(c)
    let w = om ?? CATEGORY_WEIGHT[c.category] ?? 1
    // 简繁混用 / 计量符号：基础分计入该类别权重，附加部分受全书封顶约束（封顶 1.5）。
    if (isMixedScript(c) && mixed < SIMPLIFIED_TRADITIONAL_CAP) {
      const add = Math.min(0.5, SIMPLIFIED_TRADITIONAL_CAP - mixed)
      mixed += add
      w += add
    }
    if (c.category === 'unit') {
      // unit 的基础权重 0.5 本身即计量符号计分；再从封顶池中加 0.5（总共 1.0/条，封顶 1.5）。
      if (unit < UNIT_CAP) {
        const add = Math.min(0.5, UNIT_CAP - unit)
        unit += add
        w += add
      }
    }
    if (!om && c.category === 'typo') {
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

  const roundedWeighted = Math.round(weighted * 1000) / 1000
  const perTenThousand = totalChars > 0
    ? Math.round((roundedWeighted / totalChars) * 1e4 * 1e4) / 1e4
    : 0
  const level: ComplianceLevel = perTenThousand <= ERROR_RATE_THRESHOLD ? '合格' : '不合格'
  return {
    errorCount,
    totalChars,
    weightedErrors: roundedWeighted,
    perTenThousand,
    level,
    threshold: ERROR_RATE_THRESHOLD,
  }
}

/** 重大选题关键词（党史国史 / 民族宗教 / 外交 / 港澳台 / 国界等）。 */
export const MAJOR_TOPIC_KEYWORDS: readonly string[] = [
  '党史', '国史', '民族宗教', '宗教政策', '外交', '港澳台', '国界', '边界', '领土',
]

/** 地图 / 疆域 / 国界 / 政区 / 示意图图注关键词。 */
export const MAP_KEYWORDS: readonly string[] = [
  '地图', '疆域', '国界', '政区', '示意图', '区划图',
]

/** 审图号：`审字〔202X〕XXXX号`（兼容 [ ]、年份 2–4 位、编号 1–5 位）。 */
export const MAP_APPROVAL_RE = /审字\s*[〔\[【]\s*\d{2,4}\s*[〕\]】]\s*\d{1,5}\s*号/g

/** 备案号：重大选题备案号常见形态（备案〔202X〕XXXX号 / 重大选题备案号：XXXX）。 */
export const FILING_NUMBER_RE = /(?:重大选题)?备案(?:号)?\s*[:：]?\s*(?:[〔\[【]\s*\d{2,4}\s*[〕\]】]\s*[:：]?\s*)?\d{1,6}(?:[-—]\d{1,6})?\s*号?/g

/** 去重且保持输入顺序（确定性）。 */
export function uniqueInOrder(items: readonly string[]): string[] {
  return [...new Set(items.filter(x => x.trim().length > 0))]
}
