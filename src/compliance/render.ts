/**
 * src/compliance/render.ts —— 合规结果 → 报告小节 / audit.json 披露（纯程序、确定性）。
 *
 * 报告层只负责把本模块返回的 markdown / 披露对象嵌入正文与 audit.json；
 * 本模块不 import 报告层，避免循环依赖。
 *
 * 红线（v2.0 §3.5 / §3.7）：本小节**不含多角色审批 / 签批**；内容质量红线与编校差错率**分两栏展示**。
 */
import type { ComplianceResult } from './types.ts'
import { neutralize } from './prompt.ts'

/** 报告小节标题（嵌入 §7A 后，作为合规补丁子节，不新增 §1–§12 节号）。 */
export const COMPLIANCE_SECTION_TITLE = '7A.1 出版国标合规补丁'

/** 报告禁语最后一道保险（本节所有文本都过一遍）。 */
function safe(s: string | null | undefined): string {
  return neutralize(s ?? '').replace(/\s+/g, ' ').trim()
}

/** 生成合规小节 markdown（编辑版 / 作者版同一口径；只列待核不下结论）。 */
export function renderComplianceSection(result: ComplianceResult): string {
  const e = result.errorRate
  const c = result.contentRedline
  const p = result.publishingRisks
  const f = result.frontMatter
  const h = result.headerConsistency
  const out: string[] = []
  out.push(`### §${COMPLIANCE_SECTION_TITLE}`)
  out.push('')
  out.push('本节只列出版合规待核事项与缺失清单，不下结论、不替代法定审签。内容质量红线与编校质量差错率分两栏分立统计。')
  out.push('')
  out.push('| 检查项 | 结果 | 说明 |')
  out.push('| --- | --- | --- |')
  out.push(`| 内容质量红线（一票否决，不计入差错率） | ${c.veto ? `已触发：阻断级未处理 ${c.blockers} 条` : '未触发'} | 重大级未处理 ${c.criticals} 条；仅统计内容类（涉政 / 逻辑 / 事实 / 结构）错误级条目，不进编校差错率分子 |`)
  out.push(`| 编校质量差错率（‱，CY/T 266） | ${e.perTenThousand.toFixed(4)}（${e.level}） | 合格线 ≤ ${e.threshold.toFixed(1)}；加权计错 ${e.weightedErrors} / 总字数 ${e.totalChars}；编校类 error 级批注 ${e.errorCount} 条（内容类 ${e.contentExcluded} 条另列；三级字表降噪 ${e.noiseSuppressed} 条） |`)
  out.push(`| 重大选题 / 地图审图号 | 待核 ${p.risks.length} 项 | 备案线索 ${p.filingNumbers.length} 条；审图号线索 ${p.mapApprovalNumbers.length} 条 |`)
  out.push(`| 书名页 / 版权页 | ${f.provided ? `缺失 ${f.missing.length} 项` : '未提供（待补齐，不据此降级）'} | ISBN-13 ${f.isbnCheck ? (f.isbnCheck.valid ? '校验位通过（待人工核对书号）' : f.isbnCheck.detail) : '未提供 / 非 13 位'}；一致性差异 ${f.inconsistencies.length} 项 |`)
  out.push(`| 页眉书名 / 作者一致性 | 逐条确认 ${h.items.length} 项（检查页眉 ${h.checked} 条） | 不一致按 CY/T 266 核心部位双倍计错（每条 ×2）；一律逐条确认，禁止全文批量替换 |`)
  out.push('')
  if (c.items.length > 0) {
    out.push('内容质量红线条目（一票否决，不计入差错率）：')
    out.push('')
    for (const it of c.items) {
      out.push(`- \`${safe(it.commentId)}\`：${safe(it.summary)}（${it.severity === 'BLOCKER' ? '阻断级' : '重大级'}）`)
    }
    out.push('')
  }
  if (p.risks.length > 0) {
    out.push('待核清单（只列待核，不下结论）：')
    out.push('')
    for (const r of p.risks) {
      out.push(`- ${safe(r.id)}：${safe(r.message)}（证据：${safe(r.evidence)}）`)
    }
    out.push('')
  }
  if (h.items.length > 0) {
    out.push('页眉一致性差异（逐条确认，不得全文批量替换）：')
    out.push('')
    for (const it of h.items) out.push(`- ${safe(it.id)}：${safe(it.message)}（证据：${safe(it.evidence)}）`)
    out.push('')
  }
  if (f.missing.length > 0) {
    out.push(f.provided
      ? `待补齐字段：${f.missing.map(safe).join('、')}。`
      : `版权页必备字段缺失 ${f.missing.length} 项（待补齐；未提供书名页 / 版权页字段，不据此降级）。`)
    out.push('')
  }
  if (f.inconsistencies.length > 0) {
    out.push('跨部位差异：')
    out.push('')
    for (const d of f.inconsistencies) out.push(`- ${safe(d)}`)
    out.push('')
  }
  out.push('可复制的编辑核对提示词：')
  out.push('')
  out.push('```')
  out.push(safe(result.userPrompt))
  out.push('```')
  out.push('')
  return neutralize(out.join('\n'))
}

/** audit.json 披露对象（字段名稳定，便于门禁 / lead 集成）。 */
export function complianceAuditDisclosure(result: ComplianceResult): Record<string, unknown> {
  return {
    complianceLevel: result.level,
    contentRedline: {
      blockers: result.contentRedline.blockers,
      criticals: result.contentRedline.criticals,
      veto: result.contentRedline.veto,
      items: result.contentRedline.items.length,
    },
    errorRate: {
      perTenThousand: result.errorRate.perTenThousand,
      level: result.errorRate.level,
      threshold: result.errorRate.threshold,
      weightedErrors: result.errorRate.weightedErrors,
      errorCount: result.errorRate.errorCount,
      noiseSuppressed: result.errorRate.noiseSuppressed,
      contentExcluded: result.errorRate.contentExcluded,
    },
    publishingRisks: {
      total: result.publishingRisks.risks.length,
      filingNumbers: result.publishingRisks.filingNumbers.length,
      mapApprovalNumbers: result.publishingRisks.mapApprovalNumbers.length,
    },
    frontMatter: {
      provided: result.frontMatter.provided,
      complete: result.frontMatter.complete,
      missing: result.frontMatter.missing.slice(),
      isbnValid: result.frontMatter.isbnCheck?.valid ?? null,
    },
    headerConsistency: {
      checked: result.headerConsistency.checked,
      items: result.headerConsistency.items.length,
      batchReplaceAllowed: false,
    },
  }
}
