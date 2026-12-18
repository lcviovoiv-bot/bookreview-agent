/**
 * src/doc/quality.ts —— S0 输入质检（B0-02）。
 *
 * 口径（docs/CONTRACTS.md §1 / 方案 §6 S0）：
 *   QualityReport { garbledRate, scannedRatio, emptyBlocks, fontDamage, acceptable, warnings }
 *   - garbledRate  = 含 U+FFFD 或控制字符的块的「块字数」之和 / 全书总字数
 *                    （控制字符 = U+0000–U+0008、U+000B、U+000C、U+000E–U+001F、U+007F）
 *   - scannedRatio = 扫描页 / 总页数（来自 parsed.diagnostics；无诊断 → parsed.scanned ? 1 : 0）
 *   - emptyBlocks  = 去空白后文本为空的块数
 *   - fontDamage   = parsed.diagnostics.fontDamage（pdf 文本层出现 U+FFFD）
 *   - acceptable   = garbledRate ≤ 0.02 且 scannedRatio ≤ 0.10
 *   - warnings     = 人读告警（确定性顺序：乱码 → 扫描 → 空块 → 字体 → 解析器 notes）
 * 浮点比较用 1e-12 容差，恰好 0.02 / 0.10 视为通过（「≤」口径）。
 */

import type { ParsedDoc } from './types.ts'

export interface QualityReport {
  garbledRate: number
  scannedRatio: number
  emptyBlocks: number
  fontDamage: boolean
  acceptable: boolean
  warnings: string[]
}

export const QUALITY_LIMITS = { garbledRate: 0.02, scannedRatio: 0.10 } as const

const GARBLED_RE = /[\uFFFD\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/

/** 统计文本里的「乱码」字符数（U+FFFD 或控制字符）。 */
export function countGarbledChars(text: string): number {
  let n = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c === 0xfffd || (c <= 0x08) || c === 0x0b || c === 0x0c || (c >= 0x0e && c <= 0x1f) || c === 0x7f) n++
  }
  return n
}

/** 对解析结果做质量评估（纯函数，确定性）。 */
export function assessQuality(parsed: ParsedDoc): QualityReport {
  const blocks = Array.isArray(parsed.blocks) && parsed.blocks.length > 0 ? parsed.blocks : (parsed.chapters ?? []).flatMap(c => c.blocks)
  let totalChars = 0
  let garbledChars = 0
  let emptyBlocks = 0
  for (const b of blocks) {
    const text = typeof b.text === 'string' ? b.text : ''
    totalChars += text.length
    if (text.trim().length === 0) emptyBlocks++
    else if (GARBLED_RE.test(text)) garbledChars += text.length
  }
  const garbledRate = totalChars > 0 ? garbledChars / totalChars : 0

  const diag = parsed.diagnostics
  let scannedRatio = 0
  if (diag && diag.pages > 0) scannedRatio = Math.max(0, Math.min(1, diag.scannedPages / diag.pages))
  else if (parsed.scanned) scannedRatio = 1

  const fontDamage = Boolean(diag?.fontDamage)
  // D6：0 块 / 无任何非空白文本（空文档 / 只有空白块 / 什么都没抽到）不是「可接受」——S0 门禁必须拦住并给出告警
  const noText = emptyBlocks === blocks.length
  const acceptable = !noText && garbledRate <= QUALITY_LIMITS.garbledRate + 1e-12 && scannedRatio <= QUALITY_LIMITS.scannedRatio + 1e-12

  const warnings: string[] = []
  if (noText) warnings.push('未抽取到任何文本块（空文档或解析不到文本层）：不可审校')
  if (garbledRate > QUALITY_LIMITS.garbledRate + 1e-12) {
    warnings.push(`乱码率 ${(garbledRate * 100).toFixed(2)}% 超过 2% 阈值：请检查原稿编码 / 是否打开方式错误`)
  }
  if (scannedRatio > QUALITY_LIMITS.scannedRatio + 1e-12) {
    warnings.push(`扫描页占比 ${(scannedRatio * 100).toFixed(2)}% 超过 10% 阈值：扫描页没有文本层，无法审校`)
  }
  if (emptyBlocks > 0) warnings.push(`空文本块 ${emptyBlocks} 个（保留占位，不删）`)
  if (fontDamage) warnings.push('PDF 文本层含替换字符 U+FFFD：疑似字体 / 编码损坏，文本可能失真')
  if (diag?.notes) for (const n of diag.notes) if (n && !warnings.includes(n)) warnings.push(n)

  return { garbledRate, scannedRatio, emptyBlocks, fontDamage, acceptable, warnings }
}

/** S0 门禁判定：acceptable=false 时给出退出码与原因（CLI 用它决定非 0 退出）。 */
export function qualityGate(report: QualityReport): { ok: boolean; exitCode: number; reasons: string[] } {
  if (report.acceptable) return { ok: true, exitCode: 0, reasons: [] }
  const reasons: string[] = []
  if (report.warnings.some(w => w.startsWith('未抽取到任何文本块'))) reasons.push('noText')
  if (report.garbledRate > QUALITY_LIMITS.garbledRate + 1e-12) reasons.push(`garbledRate=${report.garbledRate}`)
  if (report.scannedRatio > QUALITY_LIMITS.scannedRatio + 1e-12) reasons.push(`scannedRatio=${report.scannedRatio}`)
  return { ok: false, exitCode: 2, reasons }
}
