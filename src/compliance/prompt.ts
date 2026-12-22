/**
 * src/compliance/prompt.ts —— 可复制的责编定向审读提示词（userPrompt，0 禁语）。
 *
 * 只引导编辑补充信息，不评价书稿、不下结论、不出现报告禁语。
 * 口径（v2.0 §3.7）：合规 4 项（差错率 / 重大选题与审图号 / 书名页版权页 / 编辑重点），不含多角色审批流。
 */
import type { ComplianceResult, ComplianceInput } from './types.ts'

/** 报告 / userPrompt 禁语中性化（与报告层同一口径；本模块不 import 报告层，避免耦合）。 */
export function neutralize(text: string | null | undefined): string {
  return (text ?? '')
    .replace(/已核实/g, '已比对')
    .replace(/伪造/g, '存疑')
    .replace(/不存在/g, '未找到')
}

/** 生成可复制的用户提示词：引导编辑补齐合规信息（确定性）。 */
export function buildUserPrompt(input: ComplianceInput, result: Omit<ComplianceResult, 'userPrompt'>): string {
  const focus = neutralize(input.editorFocus ?? '').replace(/\s+/g, ' ').trim()
  const lines: string[] = [
    '请重点核对以下出版合规事项，并补充相关信息（只列待核，不需要下结论）：',
    `1. 编校差错率（CY/T 266）：当前折算 ${result.errorRate.perTenThousand.toFixed(4)}‱，合格线 ≤ ${result.errorRate.threshold.toFixed(1)}‱；内容质量红线${result.contentRedline.veto ? `已触发（阻断级未处理 ${result.contentRedline.blockers} 条，不计入差错率）` : '未触发'}。请核对总字数与 error 级批注是否齐全。`,
    `2. 重大选题与地图：请确认重大选题备案号、地图审图号是否已在稿件与版权页中列明；当前备案线索 ${result.publishingRisks.filingNumbers.length} 条、审图号线索 ${result.publishingRisks.mapApprovalNumbers.length} 条。`,
    `3. 书名页 / 版权页：请补齐必备字段（${result.frontMatter.missing.join('、') || '当前清单齐全'}），并核对 ISBN-13 校验位、书名 / 作者跨部位一致性与页眉一致性（页眉不一致请逐条确认，不得全文批量替换）。`,
  ]
  if (focus) lines.push(`4. 编辑重点：${focus}。`)
  lines.push('请将补充信息回填至书稿说明与相应版权页 / 书名页字段，再复跑审读。')
  return neutralize(lines.join('\n'))
}
