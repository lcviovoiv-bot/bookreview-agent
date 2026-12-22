/**
 * src/compliance/index.ts —— 出版国标合规补丁模块（v2.0 §3.7）统一出口。
 *
 * 纯程序、零外联、确定性：只读入参，不读盘、不联网、无时间 / 随机。
 * 能力（合规 4 项，**不引入多角色审批 / 签批流**）：
 *   ① CY/T 266—2023 编校差错率折算器（computeErrorRate，只含编校类）
 *   ② 内容质量红线（computeContentRedline，一票否决，**不计入**差错率）
 *   ③ 重大选题备案 + 地图审图号预警（checkPublishingRisks，全部 triage: risk）
 *   ④ GB/T 12450 / 12451 书名页 / 版权页核验（checkFrontMatter）+ 页眉一致性（checkHeaderConsistency）
 *   ⑤ userPrompt（buildUserPrompt）
 */
import type { ComplianceInput, ComplianceResult, ComplianceLevel, ErrorRateResult } from './types.ts'
import { computeContentRedline, computeErrorRate } from './rules.ts'
import { checkFrontMatter, checkHeaderConsistency, checkPublishingRisks } from './checks.ts'
import { buildUserPrompt } from './prompt.ts'

export * from './types.ts'
export {
  ERROR_RATE_THRESHOLD,
  EDITING_CATEGORIES,
  CONTENT_CATEGORIES,
  LEVEL3_CHARS,
  MAJOR_TOPIC_KEYWORDS,
  MAP_KEYWORDS,
  MAP_APPROVAL_RE,
  FILING_NUMBER_RE,
  computeErrorRate,
  computeContentRedline,
  isEditingCategory,
  isLevel3Noise,
  isCoreComment,
  uniqueInOrder,
} from './rules.ts'
export {
  checkPublishingRisks,
  checkFrontMatter,
  checkHeaderConsistency,
  checkIsbn13,
  FRONT_MATTER_REQUIRED,
} from './checks.ts'
export { buildUserPrompt, neutralize } from './prompt.ts'
export { renderComplianceSection, complianceAuditDisclosure } from './render.ts'

/**
 * 由结果推导综合等级（v2.0 §3.7「内容质量红线一票否决 + 编校质量差错率」两项硬判据）。
 *
 * 口径（「有输入依据才判」）：
 *   - 编校差错率 > 1.0‱ → 不合格；
 *   - 内容质量红线触发（未处理的内容类阻断级条目 > 0）→ 不合格；
 *   - 重大选题 / 审图号待核、版权页字段缺失、页眉不一致 **只披露 / 逐条确认，不据此判「不合格」**。
 */
export function complianceLevelOf(
  errorRate: ErrorRateResult,
  extra: { contentBlockers?: number } = {},
): ComplianceLevel {
  if (errorRate.level === '不合格') return '不合格'
  if ((extra.contentBlockers ?? 0) > 0) return '不合格'
  return '合格'
}

/** 运行全部合规检查并生成 userPrompt（纯函数）。 */
export function runCompliance(input: ComplianceInput = {}): ComplianceResult {
  const frontMatter = checkFrontMatter(input.frontMatter)
  const fm = input.frontMatter as Record<string, unknown> | undefined
  const canonicalTitle = typeof fm?.['书名'] === 'string' ? fm['书名']
    : (typeof fm?.['title'] === 'string' ? fm['title'] : undefined)
  const canonicalAuthor = typeof fm?.['作者'] === 'string' ? fm['作者']
    : (typeof fm?.['author'] === 'string' ? fm['author'] : undefined)
  const headerConsistency = checkHeaderConsistency({
    headers: input.headers,
    canonicalTitle,
    canonicalAuthor,
  })
  const errorRate = computeErrorRate({
    comments: input.comments ?? [],
    totalChars: input.totalChars ?? 0,
    coreBlockIds: input.coreBlockIds ?? [],
    // 页眉不一致按 CY/T 266 核心部位双倍计错（每条 weight=2）计入加权分。
    extraWeighted: headerConsistency.items.reduce((n, it) => n + it.weight, 0),
  })
  const contentRedline = computeContentRedline(input.comments ?? [])
  const publishingRisks = checkPublishingRisks({
    texts: input.manuscriptTexts ?? [],
    reportText: input.reportText,
    expectsMajorTopicFiling: input.expectsMajorTopicFiling,
    expectsMapApproval: input.expectsMapApproval,
  })
  const partial: Omit<ComplianceResult, 'userPrompt'> = {
    errorRate,
    contentRedline,
    publishingRisks,
    frontMatter,
    headerConsistency,
    level: complianceLevelOf(errorRate, { contentBlockers: contentRedline.blockers }),
  }
  const userPrompt = buildUserPrompt(input, partial)
  return { ...partial, userPrompt }
}
