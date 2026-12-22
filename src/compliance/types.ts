/**
 * src/compliance/types.ts —— 出版国标合规补丁模块的公共类型（纯数据；零外联）。
 *
 * 依据：v2.0 §3.7（合规 4 项：CY/T 266—2023 差错率、重大选题/地图审图号、GB/T 12450 / 12451、userPrompt）。
 * 口径：所有检查只给「待核 / 缺失 / 不符合」等中性描述，不下结论、不使用报告禁语。
 * 红线（v2.0 §3.5）：**不引入多角色审批 / 签批流**——本模块不含任何审批角色、签批或兼任字段。
 */
import type { ReviewComment } from '../contracts.ts'

/** 差错率等级（与《图书质量管理规定》合格线对应）。 */
export type ComplianceLevel = '合格' | '不合格'

/** 合规风险条目（只列风险，不下结论）。 */
export interface ComplianceRisk {
  /** 稳定编号（按输入顺序生成，便于报告与审计引用）。 */
  id: string
  /** 风险类别：重大选题备案 / 地图审图号。 */
  kind: '重大选题备案' | '地图审图号'
  /** 一句话说明；只描述触发条件与待核事项。 */
  message: string
  /** 触发关键词或证据。 */
  evidence: string
  /** 固定 risk：只进待核清单，不进结论。 */
  triage: 'risk'
  /** 固定 risk 处置策略。 */
  actionPolicy: 'risk'
}

/**
 * CY/T 266—2023 编校质量差错率折算结果（**只统计编校类**；内容质量红线另见 ContentRedlineResult）。
 *
 * 加权口径（v2.0 §3.7 逐条）：
 *   一般字错 1；同一错字全书封顶 4；多漏 2–5 字计 2、>5 字计 3；
 *   简繁混用 0.5（全书封顶 1.5）；标点 / 破折号 / 行首末标点 0.1；计量符号 0.5（全书封顶 1.5）；
 *   封面 / 扉页 / 版权页 / 书脊 / 作者署名 / 书名核心部位双倍计错 ×2。
 */
export interface ErrorRateResult {
  /** 参与计错的编校类 error 级批注数（risk / 已处理 / 内容类 / 三级字降噪条目不计入）。 */
  errorCount: number
  /** 总字数（由调用方提供，如 bookmap / quality）。 */
  totalChars: number
  /** 折算差错基数（加权分值之和；核心部位双倍；含 extraWeighted 程序附加项）。 */
  weightedErrors: number
  /** 预估编校差错率（‱，万分之一单位）。 */
  perTenThousand: number
  /** 与 1.0/10000 合格线比较结果。 */
  level: ComplianceLevel
  /** 合格线（‱）。 */
  threshold: number
  /** 《通用规范汉字表》三级字表人名 / 地名上下文自动降噪而跳过的条数。 */
  noiseSuppressed: number
  /** 内容类（涉政 / 逻辑 / 事实 / 结构）error 级条目数：不计入差错率分子，另见 contentRedline。 */
  contentExcluded: number
}

/** 内容质量红线条目（一票否决，**不计入**编校差错率）。 */
export interface ContentRedlineItem {
  commentId: string
  category: string
  /** 原始 severity 枚举值（仅供内部 / 披露；报告层用编辑语展示）。 */
  severity: string
  summary: string
  blockId: string
}

/** 内容质量红线：未处理的 error 级阻断 / 重大条目（内容类）。 */
export interface ContentRedlineResult {
  /** 未处理且 triage=error 的「阻断」级（最高级）条数。 */
  blockers: number
  /** 未处理且 triage=error 的「重大」级条数。 */
  criticals: number
  /** 是否触发一票否决（存在未处理的内容类阻断级条目）。 */
  veto: boolean
  /** 触发红线的条目（确定顺序）。 */
  items: ContentRedlineItem[]
}

/** 页眉书名 / 作者跨部位一致性差异项（CY/T 266 核心部位双倍计错；一律 B 类逐条确认）。 */
export interface HeaderConsistencyItem {
  id: string
  /** 差异类别。 */
  kind: '页眉书名' | '页眉作者'
  /** 页眉中出现的文本。 */
  header: string
  /** 版权页 / 书名页记录的规范文本。 */
  canonical: string
  message: string
  evidence: string
  /** 按 CY/T 266 核心部位双倍计错：固定 2 分。 */
  weight: number
  /** 固定 error（由确定性比对得出）。 */
  triage: 'error'
  /** 固定 B 类逐条确认。 */
  actionPolicy: 'confirm'
  /** 禁止进入全文批量替换（固定 false）。 */
  batchReplaceAllowed: false
}

/** 页眉一致性检查结果。 */
export interface HeaderConsistencyResult {
  /** 参与比对的页眉块数。 */
  checked: number
  /** 不一致项（逐条确认，禁全文批量替换）。 */
  items: HeaderConsistencyItem[]
  /** 处置口径：一律逐条确认（B 类），禁全文批量替换。 */
  policy: 'confirm-per-item'
  batchReplaceAllowed: false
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
  /** 调用方是否提供了书名页 / 版权页字段（false = 未提供：只披露缺失清单，**不据此降级**）。 */
  provided: boolean
  /** 必备字段清单（缺失项）；未提供时即全部必备字段。 */
  missing: string[]
  /** 必备字段是否齐全且无跨部位差异（**仅披露**，不作为「不合格」判据）。 */
  complete: boolean
  /** ISBN-13 校验位验算结果：null = 未提供 / 非 ISBN-13。 */
  isbnCheck: { valid: boolean; detail: string } | null
  /** 书名 / 作者跨部位一致性差异（只列差异，不下结论）。 */
  inconsistencies: string[]
}

/** 合规检查总结果（报告层与 audit.json 的统一输入）。 */
export interface ComplianceResult {
  /** CY/T 266 编校质量差错率（只含编校类；内容类红线另列）。 */
  errorRate: ErrorRateResult
  /** 内容质量红线（一票否决，不计入差错率）。 */
  contentRedline: ContentRedlineResult
  publishingRisks: PublishingRiskResult
  frontMatter: FrontMatterResult
  /** 页眉书名 / 作者跨部位一致性（逐条确认，禁批量替换）。 */
  headerConsistency: HeaderConsistencyResult
  /** 综合等级：仅由编校差错率与内容质量红线推导（待核 / 缺失只披露，不据此判「不合格」）。 */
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
  /** 程序确定性附加的加权计错分（如页眉不一致 ×2）。 */
  extraWeighted?: number
}

/** 合规检查输入（全部可选；缺省时按「未提供」如实披露）。 */
export interface ComplianceInput {
  comments?: readonly ReviewComment[]
  totalChars?: number
  coreBlockIds?: readonly string[]
  /** 书稿正文 / 图注 / 版权页文本（可为多段）。 */
  manuscriptTexts?: readonly string[]
  /** 报告文本（可选：与书稿文本一并扫描）。 */
  reportText?: string
  /** 书名页 / 版权页字段（缺失即列清单；未提供只披露不降级）。 */
  frontMatter?: Record<string, unknown>
  /** 页眉块文本（用于书名 / 作者跨部位一致性校验）。 */
  headers?: readonly string[]
  /** 是否期望重大选题备案（调用方已识别主题时传 true）。 */
  expectsMajorTopicFiling?: boolean
  /** 是否期望地图审图号（调用方已识别地图时传 true）。 */
  expectsMapApproval?: boolean
  /** userPrompt 中补充的编辑重点（安全文本，调用方负责清洗）。 */
  editorFocus?: string
}
