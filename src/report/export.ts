/**
 * src/report/export.ts —— 四种导出（`export --format …`，§8B.4 / §8B.5 / §8B.1）。
 *
 *  `review_letter`  审稿意见书 md：编辑语映射（editorLabel / editorTriage / editorOrigin）；
 *                   含 §0 编辑判定 + 总体评估 + 必改事项（A/B）+ 建议事项（C）+ 工作量摘要。
 *  `author_list`    作者问题清单（≤15 条编号；每条带 commentId + 原文位置；作者版编辑语；0 内部枚举）。
 *  `author_report`  作者版报告：与 `renderReport(doc, ctx, {variant:'author'})` 相同——
 *                   去 §12 内部账、去 §0 内部置信、英文枚举全换作者版编辑语。
 *  `errata`         编校勘误表 CSV（列：位置,原文,建议,依据,级别）；
 *                   行 = 编校层（proofreading lane / origin rule|mechanical）且带具体替换文本的条目，
 *                   按章序 → 块内偏移 → commentId 排序；确定性、逐字节可复现。
 *
 * 公开签名（见文件尾 re-export 汇总）：
 *   exportReport(doc, format, ctx?): string             —— 文件内容（md 或 csv）
 *   exportReportFile(doc, format, ctx?): { name: string; content: string }
 *   exportReportFiles(doc, formats, ctx?): { name: string; content: string }[]
 */
import type { ReviewComment } from '../contracts.ts'
import { zipWrite } from '../util/zip.ts'
import type { ZipEntry } from '../util/zip.ts'
import type { ReportContext, ReportDoc } from './types.ts'
import { authorLabel, authorOrigin, authorTriage, categoryLabel, editorLabel, editorOrigin, editorTriage } from './labels.ts'
import {
  chapterIdOf,
  chapterLabel,
  chapterNo,
  clip,
  compareByBookPosition,
  isRiskComment,
  locationLabel,
  mdTable,
  oneLine,
  percent,
  safeText,
  severityRank,
  summaryLine,
} from './shared.ts'
import { computeVerdict, renderVerdictBlock, unprocessedCounts } from './verdict.ts'
import { buildRoadmap } from './roadmap.ts'
import { renderAuthorListMarkdown, renderAuthorReport, renderReport } from './render-md.ts'
import type { RoadmapItem } from './roadmap.ts'

export type ExportFormat = 'review_letter' | 'author_list' | 'author_report' | 'errata' | 'review_exhaustive'

export const EXPORT_FORMATS: readonly ExportFormat[] = ['review_letter', 'author_list', 'author_report', 'errata']

const FILE_NAMES: Readonly<Record<ExportFormat, string>> = {
  review_letter: 'review-letter.md',
  author_list: 'author-list.md',
  author_report: 'author-report.md',
  errata: 'errata.csv',
  review_exhaustive: 'review-exhaustive.md',
}

/**
 * 编辑侧“全量版”导出：**逐条列出全部问题，不做 top-N 截断**（v2.2）。
 * 与 `review_letter`（给社里/编辑部的摘要）不同：这是给**负责逐条核签的编辑**的清单。
 * 每条：编号 → 位置 → 级别 → 判定 → 建议 → 依据；附「编辑怎么用」。
 */
export function renderExhaustiveReviewList(doc: ReportDoc, ctx: ReportContext = {}): string {
  const out: string[] = []
  const title = oneLine(doc.bookTitle || '未命名书稿')
  out.push(`# 穷尽审读问题全量清单：${title}`)
  out.push('')
  out.push(`- 书稿编号：${oneLine(doc.bookId || '—')}`)
  out.push(`- 判定：${doc.verdict?.level ?? '—'}`)
  out.push(`- 问题条目：**${doc.comments.length}** 条（全量，未截断）`)
  out.push('')
  out.push('> 本清单由 `review --exhaustive` 生成：逐条列出全部问题，不做 top-N 截断；')
  out.push('> 被辩驳 / 未锚定 / 未决候选另见 `exhaustive/` 目录（未删除）。')
  out.push('')
  out.push('| # | 条目编号 | 位置 | 级别 | 判定 | 类别 | 事项 | 建议 |')
  out.push('|---|---|---|---|---|---|---|---|')
  const sorted = doc.comments.slice().sort((a, b) => compareByBookPosition(a, b) || severityRank(a.severity) - severityRank(b.severity))
  sorted.forEach((cm, i) => {
    const loc = locationLabel(cm, chapterTitlesOf(ctx))
    const tri = editorTriage(cm.triage)
    const sev = editorLabel(cm.severity)
    const summary = summaryLine(cm, 120).replace(/\|/g, '\\|')
    const sug = (cm.suggestedEdit?.text ?? cm.advice ?? '').replace(/\n/g, ' ').replace(/\|/g, '\\|').slice(0, 200)
    out.push(`| ${i + 1} | \`${cm.commentId}\` | ${loc} | ${sev} | ${tri} | ${categoryLabel(cm.category)} | ${summary} | ${sug || '—'} |`)
  })
  out.push('')
  return out.join('\n')
}

export function exportFileName(format: ExportFormat): string {
  return FILE_NAMES[format] ?? `${format}.md`
}

function chapterTitlesOf(ctx: ReportContext): Record<string, string> | null {
  const cards = ctx?.chapterCards
  if (!cards) return null
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(cards)) if (v && v.title) out[k] = oneLine(v.title)
  return Object.keys(out).length ? out : null
}

// ---------------------------------------------------------------- review_letter

function roadmapItemLine(it: RoadmapItem): string {
  return `- \`${it.commentId}\`　${it.location}　【${it.severityLabel}】${it.summary}（工作量 ${it.workload}）`
}

/** 审稿意见书（编辑用；编辑语映射）。 */
export function renderReviewLetter(doc: ReportDoc, ctx: ReportContext = {}): string {
  const comments = doc.comments ?? []
  const titles = chapterTitlesOf(ctx)
  const v = computeVerdict(doc)
  const counts = unprocessedCounts(doc)
  const rm = buildRoadmap(doc, { chapterTitles: titles, withHeading: false })
  const out: string[] = []

  out.push(`# 审稿意见书：${safeText(oneLine(doc.bookTitle || '（未命名书稿）'))}`)
  out.push('')
  out.push(`- 书稿编号：${safeText(oneLine(doc.bookId || '—'))}`)
  out.push(`- 基准日：${doc.asOf || ctx.asOf || '—'}`)
  out.push(`- 问题条目合计：${comments.length} 条`)
  out.push('')

  out.push('## 一、审读结论')
  out.push('')
  out.push(`**编辑判定：${v.level}**　置信：${v.confidence}`)
  out.push('')
  out.push(`未处理的「错误」级条目：必须改 · 阻断 ${counts.blockers} 条，必须改 · 重大 ${counts.criticals} 条。`)
  out.push('')
  if (v.basis.length) {
    out.push('关键依据：')
    for (let i = 0; i < v.basis.length; i += 1) out.push(`${i + 1}. \`${v.basis[i].commentId}\` — ${safeText(v.basis[i].note)}`)
    if (v.basis.length < 3) out.push('')
    if (v.basis.length < 3) out.push('（依据不足：关键条目不足 3 条，已如实列出全部。）')
  } else {
    out.push('关键依据：依据不足（当前没有未处理的「错误」级条目）。')
  }
  out.push('')

  out.push('## 二、总体评估')
  out.push('')
  const nonRisk = comments.filter(x => !isRiskComment(x))
  const bySev = new Map<string, number>()
  for (const x of nonRisk) bySev.set(x.severity, (bySev.get(x.severity) ?? 0) + 1)
  out.push(mdTable(['级别', '条数'], ['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'SUGGESTION'].map(s => [editorLabel(s), String(bySev.get(s) ?? 0)])))
  out.push(`- 判定分布：${['error', 'suspected', 'hint', 'risk'].map(t => `${editorTriage(t)} ${comments.filter(x => x.triage === t).length} 条`).join('，')}。`)
  out.push(`- 修改路线图：A 阻断 ${rm.buckets.A.length} 条 / B 必改 ${rm.buckets.B.length} 条 / C 建议 ${rm.buckets.C.length} 条。`)
  out.push(`- 待核清单：${comments.filter(isRiskComment).length} 条（只列待核清单，不下结论）。`)
  out.push('')

  out.push('## 三、必须修改事项（A 阻断 / B 必改）')
  out.push('')
  const must = [...rm.buckets.A, ...rm.buckets.B]
  if (must.length === 0) out.push('（无）')
  else for (const it of must) out.push(roadmapItemLine(it))
  out.push('')

  out.push('## 四、建议事项（C 建议）')
  out.push('')
  if (rm.buckets.C.length === 0) out.push('（无）')
  else for (const it of rm.buckets.C.slice(0, 30)) out.push(roadmapItemLine(it))
  if (rm.buckets.C.length > 30) out.push(`- 另有 ${rm.buckets.C.length - 30} 条建议事项见完整报告 §11 修改路线图。`)
  out.push('')

  out.push('## 五、修改路线图工作量')
  out.push('')
  const all = [...rm.buckets.A, ...rm.buckets.B, ...rm.buckets.C]
  const wk = (k: 'S' | 'M' | 'L'): number => all.filter(x => x.workload === k).length
  out.push(mdTable(['桶', '条数', 'S', 'M', 'L'], [
    ['A 阻断', String(rm.buckets.A.length), String(rm.buckets.A.filter(x => x.workload === 'S').length), String(rm.buckets.A.filter(x => x.workload === 'M').length), String(rm.buckets.A.filter(x => x.workload === 'L').length)],
    ['B 必改', String(rm.buckets.B.length), String(rm.buckets.B.filter(x => x.workload === 'S').length), String(rm.buckets.B.filter(x => x.workload === 'M').length), String(rm.buckets.B.filter(x => x.workload === 'L').length)],
    ['C 建议', String(rm.buckets.C.length), String(rm.buckets.C.filter(x => x.workload === 'S').length), String(rm.buckets.C.filter(x => x.workload === 'M').length), String(rm.buckets.C.filter(x => x.workload === 'L').length)],
    ['合计', String(all.length), String(wk('S')), String(wk('M')), String(wk('L'))],
  ]))
  out.push('')
  out.push('> 完整 12 节报告（含覆盖账本、引文审计、待核清单、disagreement 摘要）见 report.md / report.html。')
  out.push('')

  let md = out.join('\n')
  md = md.replace(/已核实/g, '已比对').replace(/伪造/g, '存疑').replace(/不存在/g, '未找到')
  return md.endsWith('\n') ? md : md + '\n'
}

// ---------------------------------------------------------------- errata

/** CSV 字段转义（含逗号 / 引号 / 换行时加双引号，内部引号翻倍）。 */
export function csvField(value: string): string {
  const s = value ?? ''
  if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"'
  return s
}

export function csvLine(fields: readonly string[]): string {
  return fields.map(csvField).join(',')
}

/** 勘误表行：编校层（proofreading lane / rule / mechanical）且带具体替换文本的条目（非待核）。 */
export function errataComments(doc: ReportDoc): ReviewComment[] {
  return (doc.comments ?? [])
    .filter(c => !isRiskComment(c))
    .filter(c => c.suggestedEdit !== null && c.suggestedEdit !== undefined)
    .filter(c => c.lane === 'proofreading' || c.origin === 'rule' || c.origin === 'mechanical')
    .slice()
    .sort(compareByBookPosition)
}

export const ERRATA_HEADER = ['位置', '原文', '建议', '依据', '级别'] as const

/**
 * 编校勘误表 CSV（RFC 4180 风格；列：位置,原文,建议,依据,级别）。
 *  - 位置：`第 1 章 · 第 3 块（偏移 12–14）`
 *  - 原文 / 建议：取 `suggestedEdit.text`（delete 类建议为空 + 标「（删）」
 *  - 依据：编辑语来源 + 类别（如「确定性检查 · 标点」）
 *  - 级别：编辑语（editorLabel）
 * 末行不带空行；`\n` 换行。0 行时只输出表头。
 */
export function errataCsv(doc: ReportDoc, ctx: ReportContext = {}): string {
  const titles = chapterTitlesOf(ctx)
  const rows = errataComments(doc)
  const lines: string[] = [csvLine(ERRATA_HEADER)]
  for (const c of rows) {
    const b = c.location.book
    const ch = chapterIdOf(b.blockId)
    const loc = `${ch ? chapterLabel(ch) : '全书'} · 第 ${(b.blockId.split('.')[1] ?? '').replace(/^b0*/, '') || '0'} 块（偏移 ${b.charStart}–${b.charEnd}）`
    const oldText = safeText(oneLine(b.quoteSelector?.exact ?? ''))
    const se = c.suggestedEdit
    let newText = ''
    if (se) {
      if (se.kind === 'delete') newText = '（删）'
      else newText = safeText(oneLine(se.text))
    }
    const basis = `${editorOrigin(c.origin)} · ${categoryLabel(c.category)}`
    lines.push(csvLine([loc, oldText, newText, basis, editorLabel(c.severity)]))
  }
  return lines.join('\n') + '\n'
}

/** 解析 errata CSV 的简单助手（测试用）：返回行数组（不含表头）。 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cur = ''
  let inQ = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inQ) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cur += '"'; i += 1 } else inQ = false
      } else cur += ch
      continue
    }
    if (ch === '"') { inQ = true; continue }
    if (ch === ',') { row.push(cur); cur = ''; continue }
    if (ch === '\n') { row.push(cur); cur = ''; rows.push(row); row = []; continue }
    if (ch === '\r') continue
    cur += ch
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row) }
  return rows
}

// ---------------------------------------------------------------- 入口

/**
 * 导出报告（返回文件内容字符串）。
 * @param doc ReviewDocument | EffectiveDocument
 * @param format 'review_letter' | 'author_list' | 'author_report' | 'errata'
 * @param ctx ReportContext
 */
export function exportReport(doc: ReportDoc, format: ExportFormat, ctx: ReportContext = {}): string {
  switch (format) {
    case 'review_letter':
      return renderReviewLetter(doc, ctx)
    case 'author_list':
      return renderAuthorListMarkdown(doc, ctx, { withHeading: true })
    case 'author_report':
      return renderAuthorReport(doc, ctx)
    case 'errata':
      return errataCsv(doc, ctx)
    case 'review_exhaustive':
      return renderExhaustiveReviewList(doc, ctx)
    default:
      return renderReport(doc, ctx)
  }
}

/** 导出单个文件（带文件名）。 */
export function exportReportFile(doc: ReportDoc, format: ExportFormat, ctx: ReportContext = {}): { name: string; content: string } {
  return { name: exportFileName(format), content: exportReport(doc, format, ctx) }
}

/** 批量导出（`{name, content}[]`，按给定 formats 顺序）。 */
export function exportReportFiles(
  doc: ReportDoc,
  formats: readonly ExportFormat[] = EXPORT_FORMATS,
  ctx: ReportContext = {},
): { name: string; content: string }[] {
  return formats.map(f => exportReportFile(doc, f, ctx))
}

// re-export 常用 helper（便于 CLI / audit 层引用）
export { renderAuthorListMarkdown, renderAuthorReport, renderReport, renderVerdictBlock }

// ---------------------------------------------------------------- v2.0 §3.5 ③：导出与交付物

/**
 * 交付物束（v2.0 §3.5 ③）：内交付含审计明细，外交付只含对外稿。
 * 两种交付物都是**文件清单 + 是否含内部信息**，实际落盘由 CLI / 工作台负责。
 */
export interface DeliveryArtifacts {
  kind: 'internal' | 'external'
  files: { name: string; content: string | Uint8Array }[]
}

/** 交付物文件名（相对 out 目录；确定性）。 */
export const DELIVERY_FILE_NAMES = {
  fullReviewReport: '全书严审报告.md',
  authorNoteList: '作者退改沟通清单.md',
  authorNoteZip: '作者退改沟通清单.zip',
  internalDocx: '审校合成稿-内部.docx',
  externalDocx: '审校合成稿-对外.docx',
} as const

/**
 * 《全书严审报告》—— 内交付物（编辑用）：§0 判定 + 12 节完整报告 + 审稿意见书 + 勘误表。
 * 与既有 `renderReport` / `renderReviewLetter` 同源；本函数只做拼装与标题，**不改任何判定口径**。
 */
export function renderFullReviewReport(doc: ReportDoc, ctx: ReportContext = {}): string {
  const out: string[] = []
  out.push(`# 全书严审报告：${safeText(oneLine(doc.bookTitle || '（未命名书稿）'))}`)
  out.push('')
  out.push(`- 书稿编号：${safeText(oneLine(doc.bookId || '—'))}`)
  out.push(`- 基准日：${doc.asOf || ctx.asOf || '—'}`)
  out.push(`- 问题条目合计：${(doc.comments ?? []).length} 条`)
  out.push('')
  out.push('---')
  out.push('')
  out.push(renderReport(doc, ctx))
  out.push('')
  out.push('---')
  out.push('')
  out.push(renderReviewLetter(doc, ctx))
  return (out.join('\n').endsWith('\n') ? out.join('\n') : out.join('\n') + '\n')
}

/**
 * 《作者退改沟通清单》—— 外交付物（给作者）：只含作者版编辑语与逐条修改请求，
 * **不含**任何内部枚举、内部置信、审计明细或 commentId 之外的内部标识。
 */
export function renderAuthorReturnList(doc: ReportDoc, ctx: ReportContext = {}): string {
  const out: string[] = []
  out.push(`# 作者退改沟通清单：${safeText(oneLine(doc.bookTitle || '（未命名书稿）'))}`)
  out.push('')
  out.push(`- 基准日：${doc.asOf || ctx.asOf || '—'}`)
  out.push('')
  out.push('请按下列意见修改后返稿；返稿后本系统会做增量复核（只复核改动章节）。')
  out.push('')
  out.push(renderAuthorListMarkdown(doc, ctx, { withHeading: true }))
  out.push('')
  out.push('---')
  out.push('')
  // 外稿**不带 §12 附录**（覆盖账本 / 未锚定 / 内部账属内交付物）——只保留作者版正文。
  out.push(renderReport(doc, ctx, { variant: 'author', appendix: false }))
  const md = out.join('\n')
  return md.endsWith('\n') ? md : md + '\n'
}

/**
 * 内外双交付物清单（纯函数；不落盘）。
 *  - internal：全书严审报告 + 审稿意见书 + 勘误表（**含审计明细**）
 *  - external：作者退改沟通清单（只对外稿，0 内部枚举）
 */
export function buildDeliveryArtifacts(doc: ReportDoc, ctx: ReportContext = {}): DeliveryArtifacts[] {
  const internal: DeliveryArtifacts = {
    kind: 'internal',
    files: [
      { name: DELIVERY_FILE_NAMES.fullReviewReport, content: renderFullReviewReport(doc, ctx) },
      { name: exportFileName('review_letter'), content: renderReviewLetter(doc, ctx) },
      { name: exportFileName('errata'), content: errataCsv(doc, ctx) },
    ],
  }
  const external: DeliveryArtifacts = {
    kind: 'external',
    files: [{ name: DELIVERY_FILE_NAMES.authorNoteList, content: renderAuthorReturnList(doc, ctx) }],
  }
  return [internal, external]
}

/**
 * 把交付物清单打成 zip（外交付《作者退改沟通清单.zip》）。
 * 只用 `src/util/zip.ts`（零第三方依赖）；内容确定性（条目按给定顺序）。
 */
export function zipDeliveryArtifacts(artifacts: DeliveryArtifacts): Uint8Array {
  const entries: ZipEntry[] = []
  for (const f of artifacts.files) {
    const data = typeof f.content === 'string' ? Buffer.from(f.content, 'utf8') : Buffer.from(f.content)
    entries.push({ name: f.name, data, method: 'deflate' })
  }
  return zipWrite(entries)
}
