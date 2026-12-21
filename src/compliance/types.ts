/**
 * src/compliance/types.ts —— 出版国标合规补丁模块的公共类型（纯数据；零外联）。
 *
 * 依据：v2.0 §3.7；CY/T 266—2023、三审三校、GB/T 12450 / 12451。
 * 口径：所有检查只给「待核 / 缺失 / 不符合」等中性描述，不下结论、不使用报告禁语。
 */
import type { ReviewComment } from '../contracts.ts'

/** 差错率等级（与《图书质量管理规定》合格线对应）。 */
export type ComplianceLevel = '合格' | '不合格'

/** 合规风险条目（只列风险，不下结论）。 */
export interface ComplianceRisk {
  /** 稳定编号（按输入顺序生成，便于报告与审计引用）。 */
  id: string
  /** 风险类别：三审兼任 / 重大选题备案 / 地图审图号。 */
  kind: '三审兼任' | '重大选题备案' | '地图审图号'
  /** 一句话说明；只描述触发条件与待核事项。 */
  message: string
  /** 触发关键词或证据。 */
  evidence: string
  /** 固定 risk：只进待核清单，不进结论。 */
  triage: 'risk'
  /** 固定 risk 处置策略。 */
  actionPolicy: 'risk'
}

/** 三审角色声明（来自 review.json / claims / actions 的职务声明或签批记录）。 */
export interface ReviewRoleClaim {
  actorId: string
  stage: 'review_1' | 'review_2' | 'review_3'
  /** 可选：原文依据，仅用于说明。 */
  source?: string
}

/** 三审防兼任检查结果。 */
export interface TripleReviewResult {
  /** 声明总条数。 */
  declared: number
  /** 有效角色数（初审 / 复审 / 终审各至少 1 条声明）。 */
  roleCoverage: number
  /** 同一 actorId 兼任多审的违规项。 */
  overlaps: ComplianceRisk[]
  /** 是否三审角色齐全（缺任一审为 true，列为待核）。 */
  incomplete: boolean
}

/** CY/T 266—2023 差错率折算结果。 */
export interface ErrorRateResult {
  /** 参与计错的 error 级批注数（risk 与已处理条目不计入）。 */
  errorCount: number
  /** 总字数（由调用方提供，如 bookmap / quality）。 */
  totalChars: number
  /** 折算差错基数（加权分值之和；核心部位双倍）。 */
  weightedErrors: number
  /** 预估编校差错率（‱，万分之一单位）。 */
  perTenThousand: number
  /** 与 1.0/10000 合格线比较结果。 */
  level: ComplianceLevel
  /** 合格线（‱）。 */
  threshold: number
}

/** 重大选题 / 地图审图号预警结果。 */
export interface PublishingRiskResult {
  risks: ComplianceRisk[]
  /** 命中的重大选题关键词（去重，按输入顺序）。 */
  majorTopics: string[]
  /** 命中的地图 / 疆域表述关键词（去重，按输入顺序）。 */
  mapMentions: string[]
  /** 文本中检出的审图号（去重，按输入顺序）。 */
  mapApprovalNumbers: string[]
  /** 文本中检出的备案号（去重，按输入顺序）。 */
  filingNumbers: string[]
}

/** GB/T 12450 / 12451 书名页 / 版权页字段核验结果。 */
export interface FrontMatterResult {
  /** 必备字段清单（缺失项）。 */
  missing: string[]
  /** 必备字段是否齐全。 */
  complete: boolean
  /** ISBN-13 校验位验算结果：null = 未提供 / 非 ISBN-13。 */
  isbnCheck: { valid: boolean; detail: string } | null
  /** 书名 / 作者跨部位一致性差异（只列差异，不下结论）。 */
  inconsistencies: string[]
}

/** 合规检查总结果（报告层与 audit.json 的统一输入）。 */
export interface ComplianceResult {
  errorRate: ErrorRateResult
  tripleReview: TripleReviewResult
  publishingRisks: PublishingRiskResult
  frontMatter: FrontMatterResult
  /** 综合等级：任一不合格项存在时为「不合格」，否则「合格」。 */
  level: ComplianceLevel
  /** 面向编辑的可复制提示词（0 禁语）。 */
  userPrompt: string
}

/** 差错率折算输入。 */
export interface ErrorRateInput {
  comments: readonly ReviewComment[]
  totalChars: number
  /** 书名 / 扉页 / 版权页 / 书脊 / 作者署名等核心部位 blockId 前缀或精确 id。 */
  coreBlockIds?: readonly string[]
}

/** 合规检查输入（全部可选；缺省时按「未提供」如实披露）。 */
export interface ComplianceInput {
  comments?: readonly ReviewComment[]
  totalChars?: number
  coreBlockIds?: readonly string[]
  claims?: readonly ReviewRoleClaim[]
  /** 书稿正文 / 图注 / 版权页文本（可为多段）。 */
  manuscriptTexts?: readonly string[]
  /** 报告文本（可选：与书稿文本一并扫描）。 */
  reportText?: string
  /** 书名页 / 版权页字段（缺失即列清单）。 */
  frontMatter?: Record<string, unknown>
  /** 是否期望重大选题备案（调用方已识别主题时传 true）。 */
  expectsMajorTopicFiling?: boolean
  /** 是否期望地图审图号（调用方已识别地图时传 true）。 */
  expectsMapApproval?: boolean
  /** userPrompt 中补充的编辑重点（安全文本，调用方负责清洗）。 */
  editorFocus?: string
}
