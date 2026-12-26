/**
 * src/report/shared.ts —— 报告层内部小工具（确定性文本 / 表格 / 位置标签 / 安全清洗）。
 * 不导出给外部契约；只供 src/report/* 使用。
 */
import type { ReviewComment, Severity, Triage } from '../contracts.ts'
import { SEVERITY_ORDER } from '../config/constants.ts'
import { neutralizeAssertions, replaceInternalTerms, hasInternalEnum } from './labels.ts'

/** 严重度序号（0 = 最重）。未知值排最后。 */
export function severityRank(s: Severity | string): number {
  const i = (SEVERITY_ORDER as readonly string[]).indexOf(s)
  return i < 0 ? SEVERITY_ORDER.length : i
}

/** 单行化：折叠空白、去首尾。 */
export function oneLine(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim()
}

/** 截断到 max 个字符（按 UTF-16 长度；超长时末尾加「…」）。 */
export function clip(text: string, max: number): string {
  const t = text ?? ''
  if (t.length <= max) return t
  if (max <= 1) return '…'
  // rev-docedit #8：按 UTF-16 切可能劈开代理对（'😀'.repeat(5) → '\ud83d…' 孤立代理 → 写 utf8 变 U+FFFD）
  let cut = t.slice(0, max - 1)
  if (/[\uD800-\uDBFF]/.test(cut.slice(-1)) && !/[\uDC00-\uDFFF]/.test(cut.slice(-1))) cut = cut.slice(0, -1)
  return cut.trimEnd() + '…'
}

/**
 * 报告正文用的安全文本：
 *  1) 禁语中性化（已核实 → 已比对 …），保证全文 0 禁语；
 *  2) 若含内部英文枚举 → 替换为中文编辑语（报告正文不得出现英文枚举）。
 */
export function safeText(text: string | null | undefined): string {
  let out = neutralizeAssertions(text ?? '')
  if (hasInternalEnum(out)) out = replaceInternalTerms(out)
  return out
}

/** 报告用的「一句话摘要」：单行 + 安全文本 + 截断。 */
export function summaryLine(c: Pick<ReviewComment, 'summary' | 'commentId'>, max = 120): string {
  const s = safeText(oneLine(c.summary))
  return clip(s || `（条目 ${c.commentId}）`, max)
}

/** Markdown 表格单元格转义：竖线转义、换行折叠。 */
export function cell(text: string | null | undefined): string {
  return oneLine(text ?? '').replace(/\|/g, '\\|') || '—'
}

/** 生成 markdown 表格（headers + rows；0 行时返回「（无）」）。 */
export function mdTable(headers: string[], rows: string[][]): string {
  if (rows.length === 0) return '（无）\n'
  const out: string[] = []
  out.push('| ' + headers.map(cell).join(' | ') + ' |')
  out.push('| ' + headers.map(() => '---').join(' | ') + ' |')
  for (const r of rows) out.push('| ' + r.map(x => cell(x)).join(' | ') + ' |')
  return out.join('\n') + '\n'
}

/** `ch01` → `第 1 章`；其它形式原样返回。 */
export function chapterLabel(chapterId: string | null | undefined): string {
  if (!chapterId) return '全书'
  const m = /^ch0*(\d+)$/i.exec(chapterId)
  if (m) return `第 ${Number(m[1])} 章`
  return chapterId
}

/** 从 blockId（`ch01.b003`）或 chapterId 推出章 id。 */
export function chapterIdOf(blockId: string | null | undefined): string {
  if (!blockId) return ''
  const i = blockId.indexOf('.')
  return i > 0 ? blockId.slice(0, i) : ''
}

/** 章的排序号（`ch01` → 1；否则 9999）。 */
export function chapterNo(chapterId: string): number {
  const m = /^ch0*(\d+)$/i.exec(chapterId)
  return m ? Number(m[1]) : 9999
}

/**
 * 位置标签：`第 1 章 · 块 ch01.b003`（块号取 blockId 末段）。
 * chapterTitles 可选：`{ ch01: '绪论' }` → `第 1 章 绪论 · 块 b003`。
 */
export function locationLabel(
  c: Pick<ReviewComment, 'location'>,
  chapterTitles?: Record<string, string> | null,
): string {
  const bid = c?.location?.book?.blockId ?? ''
  const ch = chapterIdOf(bid)
  const title = ch && chapterTitles ? chapterTitles[ch] : ''
  const chLabel = ch ? chapterLabel(ch) + (title ? ` ${title}` : '') : '全书'
  const shortBid = bid.includes('.') ? bid.slice(bid.indexOf('.') + 1) : bid || '—'
  return `${chLabel} · 第 ${shortBid.replace(/^b0*/, '') || '0'} 块`
}

/** 锚点区间长度（块内偏移）。 */
export function spanOf(c: Pick<ReviewComment, 'location'>): number {
  const b = c.location.book
  if (!b) return 0
  return Math.max(0, (b.charEnd ?? 0) - (b.charStart ?? 0))
}

/** 该条是否是「待核」（只进待核清单，不进结论 / 路线图）。 */
export function isRiskComment(c: Pick<ReviewComment, 'triage' | 'actionPolicy'>): boolean {
  return c.triage === 'risk' || c.actionPolicy === 'risk'
}

/** 未修 = editorState ∈ {open, stale} 且 triage === 'error'（v1.7 §8B.2）。 */
export function isUnprocessedError(c: Pick<ReviewComment, 'editorState' | 'triage'>): boolean {
  return (c.editorState === 'open' || c.editorState === 'stale') && c.triage === 'error'
}

/** 已处理 = adopted / dismissed / edited（edited 标「人工改（未确认）」）。 */
export function isHandled(c: Pick<ReviewComment, 'editorState'>): boolean {
  return c.editorState === 'adopted' || c.editorState === 'dismissed' || c.editorState === 'edited'
}

/** 纯比较（确定性）：按章序 → 块内偏移 → commentId。 */
export function compareByBookPosition(a: ReviewComment, b: ReviewComment): number {
  const ca = chapterNo(chapterIdOf(a.location?.book?.blockId ?? ''))
  const cb = chapterNo(chapterIdOf(b.location?.book?.blockId ?? ''))
  if (ca !== cb) return ca - cb
  const ba = a.location?.book?.blockId ?? ''
  const bb = b.location?.book?.blockId ?? ''
  if (ba !== bb) return ba < bb ? -1 : 1
  const sa = a.location?.book?.charStart ?? 0
  const sb = b.location?.book?.charStart ?? 0
  if (sa !== sb) return sa - sb
  return a.commentId < b.commentId ? -1 : a.commentId > b.commentId ? 1 : 0
}

/** 按 severity 再 commentId 排序（Verdict basis 用）。 */
export function compareBySeverity(a: ReviewComment, b: ReviewComment): number {
  return (
    severityRank(a.severity) - severityRank(b.severity) ||
    (a.commentId < b.commentId ? -1 : a.commentId > b.commentId ? 1 : 0)
  )
}

/** 分桶计数（确定性 Map 顺序 = 给定 keys）。 */
export function countBy<T>(items: readonly T[], key: (t: T) => string, keys?: readonly string[]): Map<string, number> {
  const m = new Map<string, number>()
  for (const k of keys ?? []) m.set(k, 0)
  for (const it of items) {
    const k = key(it)
    m.set(k, (m.get(k) ?? 0) + 1)
  }
  return m
}

/** 中文标点化：把一段 plain 文本包进「」并安全清洗（用于引用原文 / 建议）。 */
export function quoteZh(text: string | null | undefined, max = 60): string {
  const t = clip(safeText(oneLine(text)), max)
  return t ? `「${t}」` : '—'
}

export function percent(n: number, d: number): string {
  if (!d) return '—'
  return `${(Math.round((n / d) * 1000) / 10).toFixed(1)}%`
}

export function num(v: unknown, fallback = 0): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

/** 安全读取字符串。 */
export function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

/** Pick all strings in a list that are non-empty. */
export function nonEmpty(arr: readonly (string | null | undefined)[]): string[] {
  return arr.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
}

/** 三档严重度分组（A/B/C 桶口径，见 roadmap.ts）。 */
export const SEVERITY_GROUPS = { A: ['BLOCKER'], B: ['CRITICAL', 'MAJOR'], C: ['MINOR', 'SUGGESTION'] } as const

export function triageLabelSafe(t: Triage | string): string {
  return t
}
