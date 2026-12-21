/**
 * src/compliance/checks.ts —— 三审防兼任 / 重大选题与审图号预警 / 书名页版权页核验（纯程序、零外联）。
 *
 * 红线：涉政与重大选题类只列 `triage: risk` 待核项，不下结论；所有描述不出现报告禁语。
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
  PublishingRiskResult,
  ReviewRoleClaim,
  TripleReviewResult,
} from './types.ts'

/** 标准化 actorId（NFKC + 去空白；空值视为未提供）。 */
function normalizeActor(v: unknown): string {
  return typeof v === 'string' ? v.normalize('NFKC').replace(/\s+/g, '') : ''
}

/** 标准化角色（兼容中文声明与契约 stage 名）。 */
function normalizeStage(v: unknown): ReviewRoleClaim['stage'] | null {
  if (v === 'review_1' || v === 'review_2' || v === 'review_3') return v
  const s = typeof v === 'string' ? v.normalize('NFKC').replace(/\s+/g, '') : ''
  if (/初审|一审|复审|二审|终审|三审/.test(s)) {
    if (/初审|一审/.test(s)) return 'review_1'
    if (/复审|二审/.test(s)) return 'review_2'
    return 'review_3'
  }
  return null
}

const STAGE_LABEL: Readonly<Record<ReviewRoleClaim['stage'], string>> = {
  review_1: '初审',
  review_2: '复审',
  review_3: '终审',
}

/**
 * 三审防兼任：同一 actorId 出现在任意两审（初审 / 复审 / 终审）即为违规；
 * 角色不齐时只列待核，不据此判断书稿质量。
 */
export function checkTripleReview(input: readonly ReviewRoleClaim[] | undefined): TripleReviewResult {
  const claims: readonly ReviewRoleClaim[] = Array.isArray(input) ? input : []
  const byActor = new Map<string, Map<ReviewRoleClaim['stage'], string[]>>()
  const declaredStages = new Set<ReviewRoleClaim['stage']>()
  let declared = 0

  for (const item of claims) {
    const actor = normalizeActor(item?.actorId)
    const stage = normalizeStage((item as { stage?: unknown })?.stage)
    if (!actor || !stage) continue
    declared += 1
    declaredStages.add(stage)
    let stages = byActor.get(actor)
    if (!stages) {
      stages = new Map()
      byActor.set(actor, stages)
    }
    const src = typeof item?.source === 'string' ? item.source : ''
    const list = stages.get(stage) ?? []
    list.push(src)
    stages.set(stage, list)
  }

  const overlaps: ComplianceRisk[] = []
  for (const [actor, stages] of byActor) {
    if (stages.size < 2) continue
    const names = [...stages.keys()].sort((a, b) => a.localeCompare(b))
    overlaps.push({
      id: `COMP-T-${String(overlaps.length + 1).padStart(3, '0')}`,
      kind: '三审兼任',
      message: `签批人 ${actor} 同时声明${names.map(s => STAGE_LABEL[s]).join('、')}；请按三审三校制度核对签批记录。`,
      evidence: actor,
      triage: 'risk',
      actionPolicy: 'risk',
    })
  }

  return {
    declared,
    roleCoverage: declaredStages.size,
    overlaps,
    incomplete: declaredStages.size < 3,
  }
}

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
 */
export function checkFrontMatter(fields: Record<string, unknown> | undefined): FrontMatterResult {
  const f = fields && typeof fields === 'object' ? fields : {}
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
    missing,
    complete: missing.length === 0 && inconsistencies.length === 0,
    isbnCheck: checkIsbn13(isbn),
    inconsistencies,
  }
}
