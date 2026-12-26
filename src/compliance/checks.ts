/**
 * src/compliance/checks.ts —— 重大选题与审图号预警 / 书名页版权页核验 / 页眉一致性（纯程序、零外联）。
 *
 * 红线：涉政与重大选题类只列 `triage: risk` 待核项，不下结论；所有描述不出现报告禁语。
 * 红线（v2.0 §3.5）：**不引入多角色审批 / 签批流**——本文件不含任何审批角色、签批或兼任检查。
 */
import {
  FILING_NUMBER_RE,
  MAP_APPROVAL_RE,
  MAP_KEYWORDS,
  MAJOR_TOPIC_KEYWORDS,
  uniqueInOrder,
} from './rules.ts'
import type {
  ComplianceRisk,
  FrontMatterResult,
  HeaderConsistencyItem,
  HeaderConsistencyResult,
  PublishingRiskResult,
} from './types.ts'

/** 在阅读文本中查找关键词，返回去重后的命中列表。 */
function matchKeywords(text: string, keywords: readonly string[]): string[] {
  const hits: string[] = []
  for (const kw of keywords) if (text.includes(kw)) hits.push(kw)
  return hits
}

/** 汇总全部输入文本（确定性顺序）。 */
function joinTexts(texts: readonly string[] | undefined, reportText?: string): string {
  const parts = Array.isArray(texts) ? texts.filter(x => typeof x === 'string') : []
  if (typeof reportText === 'string') parts.push(reportText)
  return parts.join('\n')
}

/**
 * 重大选题备案 + 地图审图号预警：只列风险，不下结论。
 * 审图号 / 备案号按国标常见形态做字面匹配，命中即视为「已提供待核线索」，不判断其真伪。
 */
export function checkPublishingRisks(input: {
  texts?: readonly string[]
  reportText?: string
  expectsMajorTopicFiling?: boolean
  expectsMapApproval?: boolean
}): PublishingRiskResult {
  const text = joinTexts(input.texts, input.reportText)
  const majorTopics = matchKeywords(text, MAJOR_TOPIC_KEYWORDS)
  const mapMentions = matchKeywords(text, MAP_KEYWORDS)
  const mapApprovalNumbers = uniqueInOrder(text.match(MAP_APPROVAL_RE) ?? [])
  const filingNumbers = uniqueInOrder(text.match(FILING_NUMBER_RE) ?? [])
  const risks: ComplianceRisk[] = []
  const push = (kind: ComplianceRisk['kind'], message: string, evidence: string): void => {
    risks.push({
      id: `COMP-R-${String(risks.length + 1).padStart(3, '0')}`,
      kind,
      message,
      evidence,
      triage: 'risk',
      actionPolicy: 'risk',
    })
  }

  if (majorTopics.length > 0 || input.expectsMajorTopicFiling === true) {
    if (filingNumbers.length === 0) {
      push(
        '重大选题备案',
        '稿件涉及重大选题主题表述，文本中未见备案号线索；请按重大选题备案制度核对备案情况。',
        uniqueInOrder(majorTopics).join('、') || '调用方标记',
      )
    }
  }
  if (mapMentions.length > 0 || input.expectsMapApproval === true) {
    if (mapApprovalNumbers.length === 0) {
      push(
        '地图审图号',
        '稿件出现地图 / 疆域类图注表述，文本中未见审图号线索；请核对版权页与图注的审图号。',
        uniqueInOrder(mapMentions).join('、') || '调用方标记',
      )
    }
  }

  return { risks, majorTopics, mapMentions, mapApprovalNumbers, filingNumbers }
}

/** GB/T 12450 / 12451 必备字段清单（书名页 / 版权页）。 */
export const FRONT_MATTER_REQUIRED: readonly string[] = [
  '书名', '作者', '出版社', 'ISBN', 'CIP', '版次', '印次', '开本', '印张', '字数', '定价', '印厂',
]

function fieldValue(fields: Record<string, unknown>, key: string): string {
  const v = fields[key] ?? fields[key.toLowerCase()] ?? fields[key.replace(/[A-Z]/g, c => c.toLowerCase())]
  return typeof v === 'string' ? v.trim() : (typeof v === 'number' ? String(v) : '')
}

/** ISBN-13 校验位数学验算（仅 13 位数字；其它形态返回 null）。 */
export function checkIsbn13(isbn: string): { valid: boolean; detail: string } | null {
  const digits = isbn.replace(/[\s-]/g, '')
  if (!/^\d{13}$/.test(digits)) return null
  let sum = 0
  for (let i = 0; i < 12; i += 1) sum += Number(digits[i]) * (i % 2 === 0 ? 1 : 3)
  const check = (10 - (sum % 10)) % 10
  const valid = check === Number(digits[12])
  return {
    valid,
    detail: valid ? 'ISBN-13 校验位验算通过（待人工核对书号本身）' : `ISBN-13 校验位不符（按前 12 位应为 ${check}）`,
  }
}

/**
 * 书名页 / 版权页字段核验：缺字段列清单；ISBN-13 仅做数学验算；
 * 书名 / 作者跨部位一致性只列差异（不下结论）。
 *
 * **有输入依据才判**：`provided=false`（调用方未提供任何书名页 / 版权页字段）时，
 * 缺失清单即全部必备字段（如实披露「待补齐」），但 `complete=false` **不得**被上层当作「不合格」。
 */
export function checkFrontMatter(fields: Record<string, unknown> | undefined): FrontMatterResult {
  const f = fields && typeof fields === 'object' ? fields : {}
  const provided = Object.keys(f).length > 0
  const missing = FRONT_MATTER_REQUIRED.filter(k => !fieldValue(f, k))
  const isbn = fieldValue(f, 'ISBN')
  const inconsistencies: string[] = []

  // 跨部位书名 / 作者：约定 `{ title, coverTitle, spineTitle, titlePageTitle, author, coverAuthor, spineAuthor, titlePageAuthor }`
  // 中文键名优先（fields 常用中文键）；英文键名（title/author）做兼容。
  const baseTitle = fieldValue(f, '书名') || fieldValue(f, 'title')
  const baseAuthor = fieldValue(f, '作者') || fieldValue(f, 'author')
  const pairs: readonly [string, string, string][] = [
    ['封面书名', 'coverTitle', baseTitle],
    ['书脊书名', 'spineTitle', baseTitle],
    ['扉页书名', 'titlePageTitle', baseTitle],
    ['封面作者', 'coverAuthor', baseAuthor],
    ['书脊作者', 'spineAuthor', baseAuthor],
    ['扉页作者', 'titlePageAuthor', baseAuthor],
  ]
  for (const [label, other, base] of pairs) {
    const a = fieldValue(f, other)
    const b = base
    if (a && b && a !== b) inconsistencies.push(`${label}与书名页/版权页记录不一致（${a} / ${b}）`)
  }

  return {
    provided,
    missing,
    complete: provided && missing.length === 0 && inconsistencies.length === 0,
    isbnCheck: checkIsbn13(isbn),
    inconsistencies,
  }
}

/** 从页眉文本中取书名片段：去掉常见页码 / 章名后缀与空白（确定性，保守匹配）。 */
function headerCandidates(header: string): string[] {
  const cleaned = header.replace(/[—\-–\s]+/g, ' ').trim()
  const out: string[] = [cleaned]
  // 「书名 · 章名」「书名 | 章名」：取左侧段
  for (const sep of [' · ', ' | ', '｜', '·', '|']) {
    if (cleaned.includes(sep)) {
      const left = cleaned.split(sep)[0]!.trim()
      if (left) out.push(left)
    }
  }
  // 去首尾页码
  out.push(cleaned.replace(/^\d+\s*/, '').replace(/\s*\d+$/, '').trim())
  return out.filter(x => x.length > 0)
}

/** 最长公共子序列长度（确定性的逐字相似度；仅用于短文本页眉比对）。 */
function lcsLen(a: string, b: string): number {
  const n = a.length
  const m = b.length
  if (n === 0 || m === 0) return 0
  let prev = new Array<number>(m + 1).fill(0)
  for (let i = 1; i <= n; i += 1) {
    const cur = new Array<number>(m + 1).fill(0)
    for (let j = 1; j <= m; j += 1) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, cur[j - 1]!)
    }
    prev = cur
  }
  return prev[m]!
}

/** 近似变体：与规范文本同量级（≥60% 逐字相同）且长度接近——才算「页眉在写书名 / 作者但写错了」。 */
function nearVariant(candidate: string, canonical: string): boolean {
  const a = candidate.replace(/\s+/g, '')
  const b = canonical.replace(/\s+/g, '')
  if (a.length === 0 || b.length === 0) return false
  if (a.length < 2 || b.length < 2) return false
  const ratio = Math.min(a.length, b.length) / Math.max(a.length, b.length)
  if (ratio < 0.6) return false
  return lcsLen(a, b) / Math.max(a.length, b.length) >= 0.6
}

/**
 * 页眉书名 / 作者跨部位一致性校验（M-6，v2.0 §3.7 ③）：
 * 页眉（`header` 块文本）应与版权页 / 书名页记录的书名、作者一致；不一致按 CY/T 266
 * 核心部位 **双倍计错**（weight = 2），并**一律 B 类逐条确认、禁止进入全文批量替换**。
 */
export function checkHeaderConsistency(input: {
  headers?: readonly string[]
  canonicalTitle?: string
  canonicalAuthor?: string
}): HeaderConsistencyResult {
  const headers = (Array.isArray(input.headers) ? input.headers : [])
    .map(h => (typeof h === 'string' ? h.replace(/\s+/g, ' ').trim() : ''))
    .filter(h => h.length > 0)
  const title = (input.canonicalTitle ?? '').replace(/\s+/g, '').trim()
  // rev-docedit #9：页眉作者双侧归一化（去空白 + 剥「著/编著/主编/译」等署名后缀）→
  // 版权页「张三 著」与页眉「张三」不再误报（#2 修了 extract，这里保护外部直接调用）。
  const normAuthor = (s: string): string => s.replace(/\s+/g, '').replace(/(?:等|合著|编著|副主编|主编|译者|译|撰|著)+$/, '')
  const author = normAuthor(input.canonicalAuthor ?? '')
  const items: HeaderConsistencyItem[] = []
  const push = (kind: HeaderConsistencyItem['kind'], header: string, canonical: string, message: string): void => {
    items.push({
      id: `COMP-H-${String(items.length + 1).padStart(3, '0')}`,
      kind,
      header,
      canonical,
      message,
      evidence: `${header} / ${canonical}`,
      weight: 2,
      triage: 'error',
      actionPolicy: 'confirm',
      batchReplaceAllowed: false,
    })
  }

  for (const h of headers) {
    const cands = headerCandidates(h)
    // 只在页眉确实在写「书名 / 作者」时才比对：与规范文本有足够的字面相似（否则视为章名页眉，跳过）。
    if (title) {
      const exact = cands.some(c => c.replace(/\s+/g, '') === title)
      const near = !exact && cands.some(c => nearVariant(c, title))
      if (near) push('页眉书名', h, input.canonicalTitle ?? '', '页眉书名与版权页 / 书名页记录不一致；请逐条确认页眉用字（不得全文批量替换）。')
    }
    if (author) {
      const exact = cands.some(c => normAuthor(c) === author)
      const near = !exact && cands.some(c => nearVariant(normAuthor(c), author))
      if (near) push('页眉作者', h, input.canonicalAuthor ?? '', '页眉作者署名与版权页 / 书名页记录不一致；请逐条确认页眉用字（不得全文批量替换）。')
    }
  }

  return { checked: headers.length, items, policy: 'confirm-per-item', batchReplaceAllowed: false }
}
