/**
 * src/compliance/index.ts —— 出版国标合规补丁模块（v2.0 §3.7）统一出口。
 *
 * 纯程序、零外联、确定性：只读入参，不读盘、不联网、无时间 / 随机。
 * 能力：
 *   ① CY/T 266—2023 差错率折算器（computeErrorRate）
 *   ② 三审防兼任（checkTripleReview）
 *   ③ 重大选题备案 + 地图审图号预警（checkPublishingRisks，全部 triage: risk）
 *   ④ GB/T 12450 / 12451 书名页 / 版权页核验（checkFrontMatter）
 *   ⑤ userPrompt（buildUserPrompt）
 */
import type { ComplianceInput, ComplianceResult, ComplianceLevel, ErrorRateResult } from './types.ts'
import { computeErrorRate } from './rules.ts'
import { checkFrontMatter, checkPublishingRisks, checkTripleReview } from './checks.ts'
import { buildUserPrompt } from './prompt.ts'

export * from './types.ts'
export {
  ERROR_RATE_THRESHOLD,
  MAJOR_TOPIC_KEYWORDS,
  MAP_KEYWORDS,
  MAP_APPROVAL_RE,
  FILING_NUMBER_RE,
  computeErrorRate,
  uniqueInOrder,
} from './rules.ts'
export { checkTripleReview, checkPublishingRisks, checkFrontMatter, checkIsbn13, FRONT_MATTER_REQUIRED } from './checks.ts'
export { buildUserPrompt, neutralize } from './prompt.ts'
export { renderComplianceSection, complianceAuditDisclosure } from './render.ts'

/**
 * 由结果数组推导综合等级：任一「有输入依据」的子项不合格即「不合格」。
 * v2.0 §3.5：**不引入多角色三审审批流**——三审防兼任仅作可选提示，未提供 claims 时
 * （incomplete=true 但 declared===0）**不**据此判不合格，避免无输入时恒判「不合格」。
 */
export function complianceLevelOf(
  errorRate: ErrorRateResult,
  extra: { incomplete?: boolean; overlaps?: number; risks?: number; frontMatterComplete?: boolean; tripleDeclared?: number } = {},
): ComplianceLevel {
  if (errorRate.level === '不合格') return '不合格'
  if ((extra.overlaps ?? 0) > 0) return '不合格'
  if ((extra.risks ?? 0) > 0) return '不合格'
  if (extra.frontMatterComplete === false) return '不合格'
  // 仅当调用方显式提供了三审声明且声明不足时才列为不合格（未提供=不作数）
  if (extra.incomplete === true && (extra.tripleDeclared ?? 0) > 0) return '不合格'
  return '合格'
}

/** 运行全部合规检查并生成 userPrompt（纯函数）。 */
export function runCompliance(input: ComplianceInput = {}): ComplianceResult {
  const errorRate = computeErrorRate({
    comments: input.comments ?? [],
    totalChars: input.totalChars ?? 0,
    coreBlockIds: input.coreBlockIds ?? [],
  })
  const tripleReview = checkTripleReview(input.claims ?? [])
  const publishingRisks = checkPublishingRisks({
    texts: input.manuscriptTexts ?? [],
    reportText: input.reportText,
    expectsMajorTopicFiling: input.expectsMajorTopicFiling,
    expectsMapApproval: input.expectsMapApproval,
  })
  const frontMatter = checkFrontMatter(input.frontMatter)
  const partial: Omit<ComplianceResult, 'userPrompt'> = {
    errorRate,
    tripleReview,
    publishingRisks,
    frontMatter,
    level: complianceLevelOf(errorRate, {
      incomplete: tripleReview.incomplete,
      overlaps: tripleReview.overlaps.length,
      risks: publishingRisks.risks.length,
      frontMatterComplete: frontMatter.complete,
      tripleDeclared: tripleReview.declared,
    }),
  }
  const userPrompt = buildUserPrompt(input, partial)
  return { ...partial, userPrompt }
}
