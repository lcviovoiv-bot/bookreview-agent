/**
 * src/compliance/render.ts —— 合规结果 → 报告小节 / audit.json 披露（纯程序、确定性）。
 *
 * 报告层只负责把本模块返回的 markdown / 披露对象嵌入正文与 audit.json；
 * 本模块不 import 报告层，避免循环依赖。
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
  const t = result.tripleReview
  const p = result.publishingRisks
  const f = result.frontMatter
  const out: string[] = []
  out.push(`### §${COMPLIANCE_SECTION_TITLE}`)
  out.push('')
  out.push('本节只列出版合规待核事项与缺失清单，不下结论、不替代法定审签。')
  out.push('')
  out.push('| 检查项 | 结果 | 说明 |')
  out.push('| --- | --- | --- |')
  out.push(`| 预估编校差错率（‱） | ${e.perTenThousand.toFixed(4)}（${e.level}） | 合格线 ≤ ${e.threshold.toFixed(1)}；计错 ${e.weightedErrors} / 总字数 ${e.totalChars}；error 级批注 ${e.errorCount} 条 |`)
  out.push(`| 三审防兼任 | 角色覆盖 ${t.roleCoverage}/3，待核 ${t.overlaps.length} 项 | ${t.incomplete ? '三审声明不齐，请核对签批记录' : '三审角色声明齐全（签批仍须人工核对）'} |`)
  out.push(`| 重大选题 / 地图审图号 | 待核 ${p.risks.length} 项 | 备案线索 ${p.filingNumbers.length} 条；审图号线索 ${p.mapApprovalNumbers.length} 条 |`)
  out.push(`| 书名页 / 版权页 | 缺失 ${f.missing.length} 项 | ISBN-13 ${f.isbnCheck ? (f.isbnCheck.valid ? '校验位通过（待人工核对书号）' : f.isbnCheck.detail) : '未提供 / 非 13 位'}；一致性差异 ${f.inconsistencies.length} 项 |`)
  out.push('')
  if (t.overlaps.length > 0 || p.risks.length > 0) {
    out.push('待核清单（只列待核，不下结论）：')
    out.push('')
    for (const r of [...t.overlaps, ...p.risks]) {
      out.push(`- ${safe(r.id)}：${safe(r.message)}（证据：${safe(r.evidence)}）`)
    }
    out.push('')
  }
  if (f.missing.length > 0) {
    out.push(`待补齐字段：${f.missing.map(safe).join('、')}。`)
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
    errorRate: {
      perTenThousand: result.errorRate.perTenThousand,
      level: result.errorRate.level,
      threshold: result.errorRate.threshold,
    },
    tripleReview: {
      roleCoverage: result.tripleReview.roleCoverage,
      overlaps: result.tripleReview.overlaps.length,
      incomplete: result.tripleReview.incomplete,
    },
    publishingRisks: {
      total: result.publishingRisks.risks.length,
      filingNumbers: result.publishingRisks.filingNumbers.length,
      mapApprovalNumbers: result.publishingRisks.mapApprovalNumbers.length,
    },
    frontMatter: {
      complete: result.frontMatter.complete,
      missing: result.frontMatter.missing.slice(),
      isbnValid: result.frontMatter.isbnCheck?.valid ?? null,
    },
  }
}
