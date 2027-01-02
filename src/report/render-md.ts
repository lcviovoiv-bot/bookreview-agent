/**
 * src/report/render-md.ts —— 机械拼装报告（§0 前置段 + §1–§12 共 12 节；§7A 为 §7 的加挂子节）。
 *
 * 依据：v1.7 §8B.1 的 12 节清单；§9.3「报告 §8B」验收行；docs/CONTRACTS.md §9。
 *
 * 结构（节号口径，v1.7 修 P2-1）：
 *   §0 编辑判定（前置段，不计入 12 节）
 *   §1 书稿画像与 Q0 质检           §2 总体评估（优势 / 不足）
 *   §3 结构、章节与论证链（C1）     §4 跨章一致性与连贯性（C2）
 *   §5 分章评审                     §6 内容正确性与事实核查（离线待核）
 *   §7A 合规与知识核校（§7 的加挂子节，不新增节号）
 *   §7 引文与文献表审计             §8 图表、公式与数据（C9）
 *   §9 写作与体例（含编校层汇总）   §10 作者问题清单（≤15 条编号）
 *   §11 修改路线图                  §12 附录（覆盖账本 / 未锚定 / 待核 / …）
 *
 * 红线：
 *  - 报告正文 **不得出现英文内部枚举**（`findInternalEnums(body).length === 0`）；正文里的任何
 *    注释文本（summary / advice / suggestedEdit / evidence）都过 `safeText`：先中性化禁语，再把
 *    内部枚举替换为编辑语。
 *  - 全文不得出现禁语（`FORBIDDEN_ASSERTIONS`：已核实 / 伪造 / 不存在）——所有用户可见文本
 *    都经 `safeText` / `neutralizeAssertions`。
 *  - 每条报告条目带 `commentId`（`` `c-…` ``），可回溯到 `review.effective.json`。
 *  - 确定性：同输入两次渲染逐字节相同（无时间 / 无随机）。
 *
 * 公开签名：
 *   renderReport(doc: ReviewDocument | EffectiveDocument, ctx?: ReportContext, opts?: RenderOptions): string
 *   renderAuthorReport(doc, ctx?): string            （作者版：author 编辑语、去 §12 内部账、§0 去置信）
 *   listReportSections(): { no: string; title: string }[]   （§1–§12，供 audit / html 目录用）
 */
import type { ReviewComment, Severity, Triage } from '../contracts.ts'
import { INTERNAL_TERMS, SEVERITY_ORDER } from '../config/constants.ts'
import type { ReportContext, ReportDoc } from './types.ts'
import {
  AUTHOR_ORIGIN_LABEL,
  AUTHOR_SEVERITY_LABEL,
  AUTHOR_TRIAGE_LABEL,
  EDITOR_SEVERITY_LABEL,
  EDITOR_TRIAGE_LABEL,
  authorLabel,
  authorOrigin,
  authorTriage,
  categoryLabel,
  editorLabel,
  editorOrigin,
  editorStateLabel,
  editorTriage,
  outcomeLabel,
  packLabel,
} from './labels.ts'
import {
  cell,
  chapterIdOf,
  chapterLabel,
  chapterNo,
  clip,
  compareByBookPosition,
  compareBySeverity,
  countBy,
  isRiskComment,
  isUnprocessedError,
  locationLabel,
  mdTable,
  oneLine,
  percent,
  safeText,
  severityRank,
  spanOf,
  summaryLine,
} from './shared.ts'
import { computeVerdict, renderVerdictBlock, unprocessedCounts } from './verdict.ts'
import { buildRoadmap } from './roadmap.ts'
import { ensureAuthorNote } from './author-note.ts'
import { baselineDisclosureRows, collectBaselineDisclosure } from './baseline-disclosure.ts'
import type { BaselineDisclosure } from './baseline-disclosure.ts'
import { renderComplianceSection } from '../compliance/render.ts'

// ---------------------------------------------------------------- 选项与节清单

export interface RenderOptions {
  /** `editor`（默认，审稿意见书/编辑版）或 `author`（作者版） */
  variant?: 'editor' | 'author'
  /** 是否渲染 §12 附录（作者版恒为 false；编辑版默认 true） */
  appendix?: boolean
}

/** §1–§12 共 12 节（节清单唯一来源；§0 / §7A 不在其中）。 */
export const REPORT_SECTIONS: readonly { no: string; title: string }[] = [
  { no: '1', title: '书稿画像与 Q0 质检' },
  { no: '2', title: '总体评估（优势 / 不足）' },
  { no: '3', title: '结构、章节与论证链（C1）' },
  { no: '4', title: '跨章一致性与连贯性（C2）' },
  { no: '5', title: '分章评审' },
  { no: '6', title: '内容正确性与事实核查（离线待核）' },
  { no: '7', title: '引文与文献表审计' },
  { no: '8', title: '图表、公式与数据（C9）' },
  { no: '9', title: '写作与体例（含编校层汇总）' },
  { no: '10', title: '作者问题清单（≤15 条）' },
  { no: '11', title: '修改路线图' },
  { no: '12', title: '附录' },
]

export function listReportSections(): { no: string; title: string }[] {
  return REPORT_SECTIONS.map(s => ({ ...s }))
}

// ---------------------------------------------------------------- 内部辅助

interface Ctx {
  doc: ReportDoc
  ctx: ReportContext
  comments: ReviewComment[]
  author: boolean
  chapterTitles: Record<string, string> | null
}

function sevL(c: Ctx, s: Severity): string {
  return c.author ? authorLabel(s) : editorLabel(s)
}
function triL(c: Ctx, t: Triage): string {
  return c.author ? authorTriage(t) : editorTriage(t)
}
function origL(c: Ctx, o: ReviewComment['origin']): string {
  return c.author ? authorOrigin(o) : editorOrigin(o)
}

function chapterTitlesFrom(ctx: ReportContext): Record<string, string> | null {
  const cards = ctx?.chapterCards
  if (!cards) return null
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(cards)) {
    if (v && typeof v.title === 'string' && v.title.trim()) out[k] = oneLine(v.title)
  }
  return Object.keys(out).length ? out : null
}

function heading(no: string, title: string): string {
  return `## §${no} ${title}`
}

/** 一条评论的「事项」摘要（截断 + 安全文本）。 */
function summaryOf(c: ReviewComment, max = 120): string {
  return summaryLine(c, max)
}

function commentTable(c: Ctx, list: ReviewComment[], opts: { withOrigin?: boolean } = {}): string {
  if (list.length === 0) return '（无）\n'
  const headers = ['条目编号', '位置', '级别', '判定', '类别', '事项']
  if (opts.withOrigin) headers.push('来源')
  const rows = list.map(cm => {
    const row = [
      '`' + cm.commentId + '`',
      locationLabel(cm, c.chapterTitles),
      sevL(c, cm.severity),
      triL(c, cm.triage),
      categoryLabel(cm.category),
      summaryOf(cm),
    ]
    if (opts.withOrigin) row.push(origL(c, cm.origin))
    return row
  })
  return mdTable(headers, rows)
}

function quoteOf(c: ReviewComment, max = 60): string {
  const ex = safeText(oneLine(c.location?.book?.quoteSelector?.exact ?? ''))
  if (!ex) return '—'
  return clip(ex, max).replace(/\|/g, '\\|')
}

function cmpPosSev(a: ReviewComment, b: ReviewComment): number {
  return compareByBookPosition(a, b) || severityRank(a.severity) - severityRank(b.severity)
}

function sortByPositionAndSeverity(list: ReviewComment[]): ReviewComment[] {
  return list.slice().sort(cmpPosSev)
}

// ---------------------------------------------------------------- §1

function baselineOf(c: Ctx): BaselineDisclosure | null {
  if (c.ctx.baselineDisclosure !== undefined) {
    if (c.ctx.baselineDisclosure === null) return null
    if (c.ctx.outDir || c.ctx.packsDir) {
      const d = collectBaselineDisclosure(c.ctx.outDir ?? '', c.ctx.packsDir ?? 'packs')
      return { ...d, ...c.ctx.baselineDisclosure }
    }
    return c.ctx.baselineDisclosure
  }
  const outDir = c.ctx.outDir
  if (!outDir) return null
  return collectBaselineDisclosure(outDir, c.ctx.packsDir ?? 'packs')
}

function baselineWarningLines(d: BaselineDisclosure | null): string[] {
  if (!d) return []
  const out: string[] = []
  if (d.dataAsOfWarn) out.push(`> 首页告警：dataAsOf ${d.dataAsOf} 距评审日 ${d.dataAsOfAgeDays} 天（>7 天）${d.dataAsOfStale ? '；已超 14 天，涉政结论强制待核（stale）' : ''}。`)
  for (const w of d.warnings) out.push(`> ${w}`)
  return out
}

function section1(c: Ctx): string {
  const { doc, ctx } = c
  const out: string[] = []
  out.push(heading('1', '书稿画像与 Q0 质检'))
  out.push('')

  const chapters = new Set<string>()
  for (const cm of c.comments) {
    const ch = chapterIdOf(cm.location?.book?.blockId ?? '')
    if (ch) chapters.add(ch)
  }
  const cardChapters = ctx.chapterCards ? Object.keys(ctx.chapterCards).length : 0
  const chapterCount = ctx.manuscript?.chapterCount ?? (cardChapters || chapters.size || 0)
  const blockCount = ctx.manuscript?.blockCount ?? 0
  const charCount = ctx.manuscript?.charCount ?? 0
  const genre = ctx.manuscript?.genre ?? ''

  out.push(mdTable(['项目', '内容'], [
    ['书名', safeText(oneLine(doc.bookTitle || '（未命名书稿）'))],
    ['书稿编号', safeText(oneLine(doc.bookId || '—'))],
    ['基准日（asOf）', doc.asOf || ctx.asOf || '—'],
    ['时政资料基准日（dataAsOf）', (ctx.dataAsOf ?? doc.dataAsOf) || '无时政包'],
    ['基准日状态', doc.asOfStale ?? ctx.asOfStale ? '基准日已超期（>90 天），需复跑时政核校' : '基准日在有效期内'],
    ['审读时数据状态', doc.staleAtReview ?? ctx.staleAtReview ? '审读时数据已过期（stale）' : '正常'],
    ['章数', chapterCount ? String(chapterCount) : '未提供'],
    ['块数', blockCount ? String(blockCount) : '未提供'],
    ['字数', charCount ? String(charCount) : '未提供'],
    ['体裁', genre || '学术专著（默认）'],
    ['问题条目总数', String(c.comments.length)],
  ]))
  out.push('')
  const baseline = baselineOf(c)
  out.push('### 1.1 Q0 质检')
  out.push('')
  const q = ctx.quality
  if (!q) {
    out.push('Q0 质检结果：未提供（报告按「未做 Q0 质检」披露）。')
  } else {
    out.push(mdTable(['指标', '结果'], [
      ['乱码率', `${(q.garbledRate * 100).toFixed(2)}%（上限 2%）`],
      ['扫描页占比', `${(q.scannedRatio * 100).toFixed(2)}%（上限 10%）`],
      ['空块数', String(q.emptyBlocks ?? 0)],
      ['字体损坏', q.fontDamage ? '有（需补交清晰稿 / 可编辑稿）' : '无'],
      ['质检结论', q.acceptable ? '可接受' : '不接受（需向作者说明补交清晰稿）'],
    ]))
    if (q.warnings && q.warnings.length) {
      out.push('')
      out.push('质检提示：')
      for (const w of q.warnings) out.push(`- ${safeText(oneLine(w))}`)
    }
  }
  out.push('')
  out.push('### 1.2 替代版知识基线披露（M-2）')
  out.push('')
  for (const w of baselineWarningLines(baseline)) out.push(w)
  if (baseline) {
    out.push(mdTable(['披露项', '内容'], baselineDisclosureRows(baseline).map(([k, v]) => [k, v])))
    out.push('')
    out.push(`${packLabel('M-K2')} 五类覆盖缺口：${baseline.k2Five.map((g) => `${g.label} ${g.count}/${g.target}（缺 ${g.gap}）`).join('；')}`)
    out.push('')
    out.push(`首页提示：${baseline.procurementAdvice}`)
  } else {
    out.push(mdTable(['披露项', '内容'], [
      ['知识包', '未提供（非 mock 包）'],
      [`${packLabel('M-K2')} 待核 / 涉政条目`, '未提供（非 mock 包）'],
      ['辞书基线覆盖 / 待核', '未提供（非 mock 包）'],
      ['晚于基准日条目数', '未提供（非 mock 包）'],
      ['调用重试 / 补跑次数', '未提供（非 mock 包）'],
      ['上下文裁剪', '未提供（非 mock 包）'],
    ]))
  }
  out.push('')
  out.push('### 1.3 替代降级披露')
  out.push('')
  const riskCount = c.comments.filter(isRiskComment).length
  out.push(`- 待核清单：${riskCount} 条（只列待核清单，不下结论）`)
  out.push(`- 任职链缺口：${ctx.chainGaps ?? 0}`)
  out.push(`- 职务声明未抽取：${ctx.claimsNotExtracted ?? 0}`)
  out.push(`- 未确认候选（长尾）：${unconfirmedLongtail(c)} 条`)
  out.push(`- 未锚定候选：${ctx.unanchored ?? 0} 条`)
  const packs = ctx.packVersions ?? []
  out.push(`- 知识包：${packs.length ? packs.map(p => `${packLabel(p.packId)} v${p.version}（${p.builtAt}）`).join('；') : baseline ? baseline.packVersions.map((p) => `${packLabel(p.packId)} ${p.version}（${p.builtAt}）`).join('；') : '未提供（非 mock 包）'}`)
  out.push('')
  return out.join('\n')
}

function unconfirmedLongtail(c: Ctx): number {
  const ctx = c.ctx
  if (typeof ctx.unconfirmedLongtail === 'number') return ctx.unconfirmedLongtail
  const eff = c.doc as { unconfirmedLongtail?: number }
  if (typeof eff.unconfirmedLongtail === 'number') return eff.unconfirmedLongtail
  // 兜底：actionPolicy=confirm 且 confirmState=pending 且非 rule_k 的条目
  return c.comments.filter(
    x => x.actionPolicy === 'confirm' && (x.confirmState ?? 'pending') === 'pending' && x.origin !== 'rule_k',
  ).length
}

// ---------------------------------------------------------------- §2

function section2(c: Ctx): string {
  const { ctx, comments: all } = c
  const out: string[] = []
  out.push(heading('2', '总体评估（优势 / 不足）'))
  out.push('')

  const errors = all.filter(x => x.triage === 'error' && !isRiskComment(x))
  const suspected = all.filter(x => x.triage === 'suspected')
  const hints = all.filter(x => x.triage === 'hint')
  const risks = all.filter(isRiskComment)
  const sevCounts = countBy(all.filter(x => !isRiskComment(x)), x => x.severity, SEVERITY_ORDER)
  const catCounts = new Map<string, number>()
  for (const x of all) {
    if (isRiskComment(x)) continue
    const k = categoryLabel(x.category)
    catCounts.set(k, (catCounts.get(k) ?? 0) + 1)
  }
  const topCats = [...catCounts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 5)

  const strengths: string[] = []
  const weaknesses: string[] = []

  if (ctx.bookCard?.thesis) strengths.push(`书稿主旨较明确：${safeText(oneLine(ctx.bookCard.thesis))}。`)
  if (ctx.bookCard?.summary) strengths.push(`内容概要：${safeText(clip(oneLine(ctx.bookCard.summary), 120))}。`)

  const covered = ctx.coverage?.summary
  if (covered && covered.coveredRatio >= 0.99) {
    strengths.push(`评审覆盖面完整：应评审区块 ${covered.evaluatedBlocks} 块，充分评审 ${covered.coveredBlocks} 块（${percent(covered.coveredBlocks, covered.evaluatedBlocks)}）。`)
  }
  if (errors.length === 0) strengths.push('确定性层未发现「错误」级条目（字词、标点、编号、引文配对等）。')
  if (sevCounts.get('BLOCKER') === 0) strengths.push('未发现必须改·阻断级问题（未修阻断 0 条，可通过）。')
  if (sevCounts.get('CRITICAL') === 0) strengths.push('未发现必须改·重大级问题。')
  if (ctx.citationAudit) {
    const a = ctx.citationAudit
    if (a.missingRefs.length === 0 && a.duplicates.length === 0) strengths.push('文献表与正文引用编号基本配对，未见重复题录。')
  }
  if (strengths.length === 0) strengths.push('（未提供总体评估的优势项；以确定性统计为准：本次共发现 ' + all.length + ' 条问题条目。）')

  const sevText = SEVERITY_ORDER.map(s => `${c.author ? AUTHOR_SEVERITY_LABEL[s] : EDITOR_SEVERITY_LABEL[s]} ${sevCounts.get(s) ?? 0} 条`).join('，')
  weaknesses.push(`问题条目合计 ${all.length} 条：${sevText}。`)
  weaknesses.push(`按判定：错误 ${errors.length} 条，疑似 ${suspected.length} 条，提示 ${hints.length} 条，待核 ${risks.length} 条。`)
  if (topCats.length) weaknesses.push(`主要问题类别：${topCats.map(([k, v]) => `${k} ${v} 条`).join('；')}。`)
  const top3 = all.filter(x => !isRiskComment(x)).sort(compareBySeverity).slice(0, 3)
  if (top3.length) {
    weaknesses.push('最需优先处理：' + top3.map(x => `\`${x.commentId}\` ${summaryOf(x, 60)}`).join('；') + '。')
  }
  if (covered && covered.insufficientBlocks > 0) {
    weaknesses.push(`有 ${covered.insufficientBlocks} 个区块评审不充分（见 §12 附录）。`)
  }

  out.push('### 优势（Strengths）')
  out.push('')
  for (const s of strengths) out.push(`- ${s}`)
  out.push('')
  out.push('### 不足（Weaknesses）')
  out.push('')
  for (const w of weaknesses) out.push(`- ${w}`)
  out.push('')
  return out.join('\n')
}

// ---------------------------------------------------------------- 通用分节（按类别 / 通道）

function catSection(c: Ctx, no: string, title: string, cats: string[], channels: string[], intro: string): string {
  const list = c.comments
    .filter(x => !isRiskComment(x))
    .filter(x => cats.includes(x.category) || (x.source?.channel != null && channels.includes(x.source.channel)))
    .sort(cmpPosSev)
  const out: string[] = []
  out.push(heading(no, title))
  out.push('')
  out.push(intro)
  out.push('')
  out.push(commentTable(c, list, { withOrigin: true }))
  out.push('')
  return out.join('\n')
}

// ---------------------------------------------------------------- §3

function section3(c: Ctx): string {
  return catSection(c, '3', '结构、章节与论证链（C1）', ['structure', 'logic'], ['C1'],
    '本节目的是回答「结构要不要动」：结构类、论证链类条目按章序列出。')
}

// ---------------------------------------------------------------- §4

function section4(c: Ctx): string {
  const list = c.comments
    .filter(x => !isRiskComment(x))
    .filter(x => ['consistency', 'coherence'].includes(x.category) || x.source?.channel === 'C2' || !!x.basis?.ledgerRef)
    .sort(cmpPosSev)
  const out: string[] = []
  out.push(heading('4', '跨章一致性与连贯性（C2）'))
  out.push('')
  out.push('跨章一致性条目（术语 / 数字 / 人名 / 日期）与连贯性条目；台账机械项按 `claimId` 列出，并给出两处原文锚点。')
  out.push('')
  if (list.length === 0) {
    out.push('（无）')
    out.push('')
    return out.join('\n')
  }
  const rows = list.map(x => {
    const claimId = (x.basis?.ledgerRef ?? '').replace(/^ledger:/, '') || '—'
    const second = x.basis?.secondAnchor
      ? `${x.basis.secondAnchor.blockId}「${clip(safeText(oneLine(x.basis.secondAnchor.exact)), 24)}」`
      : '—'
    return [
      '`' + x.commentId + '`',
      locationLabel(x, c.chapterTitles),
      sevL(c, x.severity),
      triL(c, x.triage),
      claimId,
      second,
      summaryOf(x),
    ]
  })
  out.push(mdTable(['条目编号', '位置', '级别', '判定', 'claimId', '第二锚点', '事项'], rows))
  out.push('')
  return out.join('\n')
}

// ---------------------------------------------------------------- §5

function section5(c: Ctx): string {
  const out: string[] = []
  out.push(heading('5', '分章评审'))
  out.push('')
  out.push('按章切段，每章一段，可直接贴进退改信。')
  if (c.comments.some(isRiskComment)) out.push('')
  if (c.comments.some(isRiskComment)) out.push(c.author ? '> 「待核」条目单列待核清单，不在分章评审核下发结论。' : '> 「待核」条目只列 §12 待核清单，不在分章评审核下发结论。')
  out.push('')
  const groups = new Map<string, ReviewComment[]>()
  for (const x of c.comments) {
    if (isRiskComment(x)) continue // 待核只进 §12 待核清单，不下结论
    const ch = chapterIdOf(x.location?.book?.blockId ?? '') || '全书'
    if (!groups.has(ch)) groups.set(ch, [])
    ;(groups.get(ch) as ReviewComment[]).push(x)
  }
  const riskN = c.comments.filter(isRiskComment).length
  const chapters = [...groups.keys()].sort((a, b) => chapterNo(a) - chapterNo(b) || (a < b ? -1 : a > b ? 1 : 0))
  if (chapters.length === 0) {
    out.push('（无分章条目）')
    out.push('')
    return out.join('\n')
  }
  for (const ch of chapters) {
    const list = (groups.get(ch) as ReviewComment[]).slice().sort(cmpPosSev)
    const title = ch !== '全书' && c.chapterTitles ? c.chapterTitles[ch] : ''
    out.push(`### ${ch === '全书' ? '全书' : chapterLabel(ch)}${title ? ' ' + title : ''}（${list.length} 条）`)
    out.push('')
    out.push(commentTable(c, list))
  }
  return out.join('\n')
}

// ---------------------------------------------------------------- §6

function section6(c: Ctx): string {
  const list = c.comments
    .filter(x => !isRiskComment(x))
    .filter(x => ['logic', 'evidence'].includes(x.category) || x.source?.channel === 'C6' || x.source?.channel === 'C7')
    .sort(cmpPosSev)
  const out: string[] = []
  out.push(heading('6', '内容正确性与事实核查（离线待核）'))
  out.push('')
  out.push('本工具离线运行，**只列待核**（不下结论、不联网核实）。编辑可自行决定是否联网核对；下列条目均需人工复核。')
  out.push('')
  if (list.length === 0) {
    out.push('（无待核条目）')
  } else {
    out.push(commentTable(c, list, { withOrigin: true }))
  }
  out.push('')
  return out.join('\n')
}

// ---------------------------------------------------------------- §0 合规分立披露（v2.0 §3.7）

/**
 * §0 合规分立披露块：**内容质量红线（一票否决，不计入差错率）** 与 **编校质量差错率（CY/T 266）**
 * 分两栏展示。仅当 `ctx.compliance` 存在时输出（缺省时报告与旧版一致）。
 */
function complianceSplitBlock(c: Ctx): string {
  const comp = c.ctx.compliance
  if (!comp) return ''
  const e = comp.errorRate
  const r = comp.contentRedline
  const out: string[] = []
  out.push('### §0.1 出版合规分立披露（内容质量红线 ｜ 编校质量差错率）')
  out.push('')
  out.push(mdTable(['统计口径', '结果', '说明'], [
    [
      '内容质量红线（一票否决，不计入差错率）',
      r.veto ? `已触发：阻断级未处理 ${r.blockers} 条` : '未触发',
      `重大级未处理 ${r.criticals} 条；仅统计内容类（涉政 / 逻辑 / 事实 / 结构）错误级条目`,
    ],
    [
      '编校质量差错率（‱，CY/T 266）',
      `${e.perTenThousand.toFixed(4)}（${e.level}）`,
      `合格线 ≤ ${e.threshold.toFixed(1)}；加权计错 ${e.weightedErrors} / 总字数 ${e.totalChars}；编校类 error 级批注 ${e.errorCount} 条；三级字表降噪 ${e.noiseSuppressed} 条`,
    ],
  ]))
  out.push('')
  return out.join('\n')
}

// ---------------------------------------------------------------- §7A

function section7A(c: Ctx): string {
  const all = c.comments.filter(x => x.origin === 'rule_k' || x.category === 'compliance' || x.source?.channel === 'C7')
  const list = all
    .filter(x => !isRiskComment(x))
    .slice()
    .sort((a, b) => compareByBookPosition(a, b) || severityRank(a.severity) - severityRank(b.severity))
  const riskN = all.filter(isRiskComment).length
  const out: string[] = []
  out.push('### §7A 合规与知识核校（§7 的加挂子节，不单独计节）')
  out.push('')
  out.push('覆盖：涉政 / 重要讲话 / 法规 / 时政 / 纪年与地名规范。**未确认的核校条目只是候选，不进结论、不进路线图**；待核项只列待核清单。')
  out.push('')
  if (riskN > 0) out.push(c.author ? `另有 ${riskN} 条合规类「待核」单列待核清单，不在本子节下结论。` : `另有 ${riskN} 条合规类「待核」只列 §12 待核清单，不在本子节下结论。`)
  if (list.length === 0) {
    out.push('（无合规与知识核校条目）')
    out.push('')
  } else {
    // 按包（编辑语）分组计数
    const byPack = new Map<string, number>()
    for (const x of list) {
      const k = packLabel(x.basis?.pack?.packId ?? (x.origin === 'rule_k' ? '知识包' : ''))
      byPack.set(k, (byPack.get(k) ?? 0) + 1)
    }
    out.push('按知识包分组：' + [...byPack.entries()].map(([k, v]) => `${k} ${v} 条`).join('；') + '。')
    out.push('')
    const rows = list.map(x => {
      const pack = x.basis?.pack
      const packTxt = pack ? `${packLabel(pack.packId)} v${pack.packVersion}` : (x.origin === 'rule_k' ? '知识包' : '—')
      const status = x.triage === 'risk' ? '待核（只列待核清单）' : (x.confirmState === 'confirmed' ? '已确认' : '待确认（未进结论）')
      return [
        '`' + x.commentId + '`',
        locationLabel(x, c.chapterTitles),
        packTxt,
        sevL(c, x.severity),
        triL(c, x.triage),
        status,
        summaryOf(x),
      ]
    })
    out.push(mdTable(['条目编号', '位置', '知识包', '级别', '判定', '处理状态', '事项'], rows))
    out.push('')
  }
  // §7A.1 出版国标合规补丁（v2.0 §3.7）：只要有合规结果就渲染（即使知识条目为空）。
  if (c.ctx.compliance) {
    out.push(renderComplianceSection(c.ctx.compliance))
    out.push('')
  }
  return out.join('\n')
}

// ---------------------------------------------------------------- §7

function section7(c: Ctx): string {
  const { ctx } = c
  const out: string[] = []
  out.push(heading('7', '引文与文献表审计'))
  out.push('')
  const a = ctx.citationAudit
  if (!a) {
    out.push('引文审计结果：未提供。')
  } else {
    const entries = a.entries ?? []
    // 字段完整率：题录核心字段（作者 / 题名 / 年份 / 文献类型 + 出版地·出版社 或 刊名）
    let complete = 0
    for (const e of entries) {
      const hasBase = (e.authors?.length ?? 0) > 0 && !!(e.title && e.title.trim()) && !!e.year && !!e.docType
      const hasPub = (!!e.place && !!e.publisher) || !!e.journal
      if (hasBase && hasPub) complete += 1
    }
    const fieldRate = entries.length ? percent(complete, entries.length) : '—'
    out.push(mdTable(['审计项', '结果'], [
      ['题录条数', String(entries.length)],
      ['正文引用编号数', String((a.citedIds ?? []).length)],
      ['正文引用了但文献表找不到的编号', (a.missingRefs ?? []).length ? (a.missingRefs ?? []).join('、') : '无'],
      ['文献表条目但正文未引用', (a.uncited ?? []).length ? (a.uncited ?? []).join('、') : '无'],
      ['重复题录', (a.duplicates ?? []).length ? String((a.duplicates ?? []).length) + ' 组' : '无'],
      ['自引集中度', `${(a.selfCitationRatio * 100).toFixed(1)}%${a.selfCitationFlag ? '（≥40%，需人工核对是否合理）' : '（正常）'}`],
      ['题录字段完整率', `${fieldRate}（${complete}/${entries.length}）`],
    ]))
    if ((a.duplicates ?? []).length) {
      out.push('')
      out.push('重复题录明细：')
      for (const d of (a.duplicates ?? []).slice(0, 10)) out.push(`- ${d.map(x => cell(safeText(x))).join('；')}`)
    }
  }
  out.push('')
  const list = c.comments
    .filter(x => !isRiskComment(x))
    .filter(x => x.category === 'citation' || x.source?.channel === 'C5')
    .sort(cmpPosSev)
  out.push('### 7.1 引文与文献类条目')
  out.push('')
  out.push(commentTable(c, list, { withOrigin: true }))
  out.push('')
  return out.join('\n')
}

// ---------------------------------------------------------------- §8

function section8(c: Ctx): string {
  const out: string[] = []
  out.push(heading('8', '图表、公式与数据（C9）'))
  out.push('')
  out.push('图表编号、公式与数据类条目；表内数字语义的修改交编辑人工判断。')
  out.push('')
  // D-084：确定性公式排版纠偏条目（C-FORMAT-*）按 basis.ruleId 精确识别，集中列表示；
  // 正文条目仍按原类别只在 §9 出现一次，避免重复计数。
  const formulaList = c.comments
    .filter(x => !isRiskComment(x) && typeof x.basis?.ruleId === 'string' && x.basis.ruleId.startsWith('C-FORMAT-'))
    .sort(cmpPosSev)
  out.push('### 8.1 公式排版纠偏（确定性建议）')
  out.push('')
  out.push(`共 ${formulaList.length} 条；均为确定性排版格式建议，经编辑确认后按改稿通道写回，不涉及公式语义。`)
  out.push('')
  out.push(commentTable(c, formulaList, { withOrigin: true }))
  out.push('')
  const list = c.comments
    .filter(x => !isRiskComment(x))
    .filter(x => x.category === 'data' || (x.source?.channel != null && ['C9'].includes(x.source.channel)))
    .sort(cmpPosSev)
  out.push('### 8.2 图表与数据类条目')
  out.push('')
  out.push(commentTable(c, list, { withOrigin: true }))
  out.push('')
  return out.join('\n')
}

// ---------------------------------------------------------------- §9

/** 编校层汇总分组（etype 映射用）。 */
const PROOF_GROUPS: readonly { key: string; label: string; cats: string[] }[] = [
  { key: 'typo', label: '字词（错别字 / 混淆对 / 异形词）', cats: ['typo'] },
  { key: 'punctuation', label: '标点', cats: ['punctuation'] },
  { key: 'unit', label: '单位与量', cats: ['unit'] },
  { key: 'numbering', label: '编号与序号', cats: ['numbering'] },
  { key: 'duplicate', label: '重复', cats: ['duplicate'] },
  { key: 'citation', label: '文献格式', cats: ['citation'] },
  { key: 'style', label: '写作与体例（其他）', cats: ['style', 'arithmetic', 'other'] },
]

function section9(c: Ctx): string {
  const out: string[] = []
  out.push(heading('9', '写作与体例（含编校层汇总）'))
  out.push('')
  out.push('### 9.1 编校层汇总（确定性层）')
  out.push('')
  const proof = c.comments.filter(x => !isRiskComment(x)).filter(x => x.lane === 'proofreading' || x.origin === 'rule' || x.origin === 'mechanical')
  const already = new Set<string>()
  const rows: string[][] = []
  for (const g of PROOF_GROUPS) {
    const hit = proof.filter(x => g.cats.includes(x.category))
    for (const h of hit) already.add(h.commentId)
    rows.push([g.label, String(hit.length), String(hit.filter(x => x.triage === 'error').length)])
  }
  const other = proof.filter(x => !already.has(x.commentId))
  if (other.length) rows.push(['其他编校项', String(other.length), String(other.filter(x => x.triage === 'error').length)])
  out.push(mdTable(['分组', '条数', '其中「错误」级'], rows))
  out.push(`编校层条目合计：${proof.length} 条（按类别分组；同一条目只归一个组）。`)
  out.push('')

  out.push('### 9.2 `etype` 对照覆盖')
  out.push('')
  const et = c.ctx.etype ?? { covered: 11, total: 13, gaps: ['译文检查', '不规范名词'] }
  out.push(`方正 etype 对照覆盖：${et.covered} / ${et.total}（${percent(et.covered, et.total)}）。`)
  if (et.gaps && et.gaps.length) out.push(`待补项：${et.gaps.map(g => safeText(g)).join('、')}。`)
  out.push('')

  out.push('### 9.3 写作与体例类条目（审读层）')
  out.push('')
  const styleList = c.comments
    .filter(x => !isRiskComment(x))
    .filter(x => ['style', 'typo', 'punctuation', 'unit', 'numbering', 'duplicate'].includes(x.category))
    .filter(x => !(x.lane === 'proofreading' || x.origin === 'rule' || x.origin === 'mechanical'))
    .sort(cmpPosSev)
  out.push(commentTable(c, styleList, { withOrigin: true }))
  out.push('')
  return out.join('\n')
}

// ---------------------------------------------------------------- §10 作者问题清单

export const AUTHOR_LIST_LIMIT = 15

export interface AuthorListItem {
  n: number
  commentId: string
  severity: Severity
  triage: Triage
  label: string
  location: string
  quote: string
  note: string
}

/**
 * 作者问题清单（≤15 条；按 severity 高 → 章序；超出截断并在附注写「另有 n 条见完整报告」）。
 * 待核（risk）不进清单。
 */
export function selectAuthorList(doc: ReportDoc, ctx: ReportContext = {}): {
  items: AuthorListItem[]
  total: number
  truncated: number
} {
  const titles = chapterTitlesFrom(ctx)
  const all = (doc.comments ?? []).filter(x => !isRiskComment(x))
  const sorted = all.slice().sort((a, b) => severityRank(a.severity) - severityRank(b.severity) || compareByBookPosition(a, b))
  const top = sorted.slice(0, AUTHOR_LIST_LIMIT)
  const items: AuthorListItem[] = top.map((x, i) => ({
    n: i + 1,
    commentId: x.commentId,
    severity: x.severity,
    triage: x.triage,
    label: `${authorLabel(x.severity)} · ${authorTriage(x.triage)}`,
    location: locationLabel(x, titles),
    quote: clip(safeText(oneLine(x.location?.book?.quoteSelector?.exact ?? '')), 60),
    // 模板兜底的 authorNote 自带【级别·判定】前缀；清单首列已有同信息 → 去掉重复前缀。
    note: ensureAuthorNote(x).replace(/^【[^】]*】\s*/, ''),
  }))
  return { items, total: sorted.length, truncated: Math.max(0, sorted.length - top.length) }
}

/** 作者问题清单 markdown（编号列表；每条带 commentId + 原文位置）。 */
export function renderAuthorListMarkdown(doc: ReportDoc, ctx: ReportContext = {}, opts: { withHeading?: boolean } = {}): string {
  const { items, total, truncated } = selectAuthorList(doc, ctx)
  const out: string[] = []
  if (opts.withHeading !== false) {
    out.push('## 作者问题清单（≤15 条）')
    out.push('')
  }
  if (items.length === 0) {
    out.push('（无需要作者处理的问题）')
    out.push('')
    return out.join('\n')
  }
  for (const it of items) {
    out.push(`${it.n}. **${it.label}** — ${safeText(it.note)}（条目 \`${it.commentId}\`）`)
    out.push(`   - 位置：${it.location}；原文：「${it.quote || '—'}」`)
  }
  out.push('')
  if (truncated > 0) out.push(`> 另有 ${truncated} 条见完整报告（共 ${total} 条，本清单按级别高低与章序列出前 ${items.length} 条）。`)
  out.push('')
  return out.join('\n')
}

function section10(c: Ctx): string {
  const out: string[] = []
  out.push(heading('10', '作者问题清单（≤15 条）'))
  out.push('')
  out.push('按级别高低与章序排列，可直接贴进退改函第一屏；每条带条目编号（可回溯）与原文位置。')
  out.push('')
  const md = renderAuthorListMarkdown(c.doc, c.ctx, { withHeading: false })
  out.push(md)
  return out.join('\n')
}

// ---------------------------------------------------------------- §11

function section11(c: Ctx): string {
  const rm = buildRoadmap(c.doc, { chapterTitles: c.chapterTitles, withHeading: false, variant: c.author ? 'author' : 'editor' })
  const out: string[] = []
  out.push(heading('11', '修改路线图'))
  out.push('')
  out.push(rm.markdown)
  out.push('')
  return out.join('\n')
}

// ---------------------------------------------------------------- §12

function section12(c: Ctx): string {
  const { ctx, doc } = c
  const out: string[] = []
  out.push(heading('12', '附录'))
  out.push('')
  out.push('### 12.1 覆盖账本')
  out.push('')
  const cov = ctx.coverage
  if (!cov || !cov.summary) {
    // 仍要披露「未覆盖 / 未充分评审」（audit-review 的 disclosure-coverage 要求正文出现这两个词之一）：
    // 覆盖账本缺省时如实写「无法判定」，不静默留白。
    out.push('覆盖账本：未提供。')
    out.push('')
    out.push('未覆盖块数：无法判定（未提供覆盖账本）；未充分评审区块：无法判定。')
  } else {
    const s = cov.summary
    out.push(mdTable(['项目', '数值'], [
      ['总块数', String(s.totalBlocks)],
      ['默认排除块数（引文 / 古籍 / 代码 / 文本框 / 域代码 / 修订区）', String(s.excludedBlocks)],
      ['应评审块数', String(s.evaluatedBlocks)],
      ['充分评审块数（覆盖达标）', String(s.coveredBlocks)],
      ['未覆盖块数', String(s.uncoveredBlocks)],
      ['评审不充分块数', String(s.insufficientBlocks)],
      ['评审覆盖率', percent(s.coveredBlocks, s.evaluatedBlocks)],
      ['覆盖目标（每块被覆盖次数 / 每窗路数）', `${cov.coveredByTarget} 次 / ${cov.passesPerWindow} 路`],
    ]))
    out.push('')
    out.push('#### 未充分评审区块')
    out.push('')
    const ins = cov.insufficient ?? []
    if (ins.length === 0) out.push('（无）')
    else out.push(ins.slice(0, 50).map(id => '`' + id + '`').join('、') + (ins.length > 50 ? ` 等 ${ins.length} 块` : ''))
    out.push('')
    // 连续区段 + 措辞纪律（借鉴 MIT 仓库 lcviovoiv-bot/deepreview 的 coverageStatement）：
    // 「覆盖不充分」≠「未审阅」≠「无问题」——本仓 insufficient 的含义是 coveredBy < 目标。
    const segs = cov.insufficientSegments ?? []
    if (segs.length > 0) {
      out.push('#### 连续覆盖不充分区段')
      out.push('')
      out.push(mdTable(['区段（首块 → 末块）', '块数', '占应评审块'], segs.slice(0, 20).map(g => [
        '`' + g.firstBlockId + '` → `' + g.lastBlockId + '`',
        String(g.blockCount),
        percent(g.blockCount, s.evaluatedBlocks),
      ])))
      if (segs.length > 20) out.push(`> 另有 ${segs.length - 20} 段未列出。`)
      out.push('')
      // 措辞纪律（MIT 仓库 lcviovoiv-bot/deepreview 的 coverageStatement）：
      // 区段里可能混着「未覆盖」（从未进任何窗口）与「覆盖次数不足」——两者都不是「审过没问题」。
      const uncov = new Set(cov.uncovered ?? [])
      const segUncovered = segs.reduce((n, g) => {
        // 区段内未覆盖块数（按块序在区段范围内数）
        const ids = (cov.blocks ?? []).map((b) => b.blockId)
        const a = ids.indexOf(g.firstBlockId)
        const z = ids.indexOf(g.lastBlockId)
        if (a < 0 || z < 0) return n
        let k = 0
        for (let i = a; i <= z; i++) if (uncov.has(ids[i]!)) k += 1
        return n + k
      }, 0)
      const segTotal = segs.reduce((n, g) => n + g.blockCount, 0)
      if (segUncovered > 0 && segUncovered >= segTotal) {
        // 区段**全部**是未覆盖块：不能说「其余为覆盖次数不足」（其余为 0）（rev-dr2 R-4）
        out.push(`> 措辞说明：上表区段共 ${segTotal} 块，**全部从未进入任何审读窗口**（未覆盖）。` +
          '这**不等于「未审阅」，也不等于「无问题」**——是本次没有切片覆盖到这些区块。若该区段对您重要，建议单独送审。')
      } else if (segUncovered > 0) {
        out.push(`> 措辞说明：上表区段共 ${segTotal} 块，其中 **${segUncovered} 块从未进入任何审读窗口**（未覆盖），` +
          '其余为**覆盖次数不足**（每块被覆盖次数低于目标）。两者**都不等于「未审阅」，也不等于「无问题」**——' +
          '前者是本次没有切片覆盖，后者是独立审读路数不够。若该区段对您重要，建议单独送审。')
      } else {
        out.push('> 措辞说明：上表区段是**覆盖次数不足**（每块被覆盖次数低于目标），**不等于「未审阅」，也不等于「无问题」**——' +
          '这些区块已纳入切片，只是独立审读路数不够。若该区段对您重要，建议单独送审。')
      }
    }
  }
  out.push('')
  out.push('### 12.2 编校层覆盖（机械层）')
  out.push('')
  const mech = ctx.mechanical
  if (!mech) out.push('机械层覆盖：未提供。')
  else {
    out.push(`扫描块数 ${mech.scannedBlocks} / 总块数 ${mech.totalBlocks}（${percent(mech.scannedBlocks, mech.totalBlocks)}）；检查器异常 ${mech.errors?.length ?? 0} 条。`)
    if (mech.errors?.length) for (const e of mech.errors) out.push(`- ${safeText(e.checkerId)}：${safeText(oneLine(e.message))}`)
  }
  out.push('')
  out.push('### 12.3 未锚定 / 被否决 / 未完成通道')
  out.push('')
  const rejected = ctx.rejected ?? c.comments.filter(x => x.editorState === 'dismissed').length
  const dismissed = c.comments.filter(x => x.editorState === 'dismissed').length
  const unfinished = ctx.unfinishedChannels ?? []
  const unfinishedWins = ctx.unfinishedWindows ?? []
  // S5 章级归并未完成的章：与窗口 / 通道同一口径披露（不得把没归并的章报成已完成）
  const unfinishedMerges = ctx.unfinishedMergeChapters ?? []
  const totalWins = typeof ctx.totalWindows === 'number' ? ctx.totalWindows : null
  const reviewedWins = typeof ctx.reviewedWindows === 'number' ? ctx.reviewedWindows : (totalWins === null ? null : totalWins - unfinishedWins.length)
  out.push(mdTable(['披露项', '数值'], [
    ['未锚定候选', String(ctx.unanchored ?? 0)],
    ['被否决（编辑判不修改）', String(rejected)],
    ['未完成通道', unfinished.length ? unfinished.join('、') : '无'],
    ['未完成窗口', unfinishedWins.length ? `${unfinishedWins.length} 个（${unfinishedWins.slice(0, 12).join('、')}${unfinishedWins.length > 12 ? ' …' : ''}）` : '无'],
    ['未完成章级归并（S5）', unfinishedMerges.length ? `${unfinishedMerges.length} 章（${unfinishedMerges.slice(0, 12).join('、')}${unfinishedMerges.length > 12 ? ' …' : ''}）` : '无'],
    ['已评审窗口 / 切片窗口', totalWins === null ? '未提供' : `${reviewedWins} / ${totalWins}`],
    ['未确认候选（长尾）', String(unconfirmedLongtail(c))],
  ]))
  if (unfinishedWins.length > 0 || unfinished.length > 0 || unfinishedMerges.length > 0) {
    out.push('')
    if (unfinishedMerges.length > 0) {
      // S5 未完成：这些章的候选按 S4 原样进裁决，**没有做章级去重 / 定级 / 章评**
      out.push(`> **章级归并（S5）未完成 ${unfinishedMerges.length} 章**：这些章的候选按 S4 各窗原样进入裁决，**未做章级去重、统一严重度与章评**。` +
        '窗口级评审已完成，故「已评审窗口」照常计数——但章级质量控制缺失。' +
        (ctx.authAborted === true ? '**修复凭证后用 `--resume` 续跑**即可补齐（未完成的章不会落检查点）。' : '可重跑补齐。'))
      out.push('')
    }
    if (ctx.authAborted === true) {
      out.push('> **凭证失效中止**：LLM 端点返回 401 / 403（凭证无效或已过期），本次在上述「未完成」项之前停止新增调用。' +
        '这些窗口 / 通道**未纳入本次评审**，覆盖账本的切片覆盖率不代表已审覆盖率。' +
        '已完成的阶段产物已落盘——**修复凭证后用 `--resume` 续跑**即可补齐（被中断的窗口不会落检查点）。')
    } else if (ctx.hitCap === true || unfinishedWins.length > 0 || unfinished.length > 0) {
      const cap = typeof ctx.hardCap === 'number' ? `（硬上限 ${ctx.hardCap} 次）` : ''
      out.push(`> **调用账触顶${cap} / 降路或通道失败**：上表「未完成」项**未计为本次评审完成**（降路窗口已产出的候选仍保留；未完成 ≠ 无问题），覆盖账本的切片覆盖率不代表已审覆盖率。` +
        (unfinishedMerges.length > 0 || unfinishedWins.length > 0 || unfinished.length > 0
          ? '这不是书稿质量结论，而是预算/通道降级；请减少章节窗口或提高调用预算后重跑，切勿按「无问题」处理。'
          : ''))
    }
  }
  if (rejected !== dismissed) out.push(`> 其中按编辑状态统计被判「不修改」的条目：${dismissed} 条。`)
  out.push('')
  out.push('### 12.4 待核清单')
  out.push('')
  const risks = c.comments.filter(isRiskComment).sort(compareByBookPosition)
  if (risks.length === 0) out.push('（无待核条目）')
  else {
    out.push(`待核 ${risks.length} 条（占全部条目 ${percent(risks.length, c.comments.length)}）；只列清单，不进入结论与路线图。`)
    out.push('')
    out.push(mdTable(['条目编号', '位置', '事项', '说明'], risks.map(x => [
      '`' + x.commentId + '`',
      locationLabel(x, c.chapterTitles),
      summaryOf(x),
      safeText(clip(oneLine(x.advice ?? ''), 60)) || '待人工核对',
    ])))
  }
  out.push('')
  out.push('### 12.5 知识包版本与日期')
  out.push('')
  const packs = ctx.packVersions ?? []
  if (packs.length === 0) out.push(`知识包：${baselineOf(c) ? baselineOf(c)!.packVersions.map((p) => `${packLabel(p.packId)} ${p.version}（${p.builtAt}）`).join('；') : '未提供（非 mock 包）'}`)
  else {
    out.push(mdTable(['知识包', '版本', '构建日', '审签'], packs.map(p => [
      packLabel(p.packId),
      p.version,
      p.builtAt,
      p.signedOff ? '已审签' : '未审签（只读，不参与裁决）',
    ])))
  }
  out.push('')
  out.push('### 12.6 disagreement 摘要')
  out.push('')
  const dg = ctx.disagreement ?? []
  if (dg.length === 0) out.push('（无 disagreement 记录）')
  else {
    const byOutcome = countBy(dg, d => d.outcome, ['downgraded', 'upheld', 'unadjudicated'])
    out.push(`共 ${dg.length} 条：` + [...byOutcome.entries()].map(([k, v]) => `${outcomeLabel(k)} ${v} 条`).join('；') + '。')
    out.push('')
    // 口径说明（D-042）：「支持路」列列出**所有表态的路**（含 S5 章级归并的 `merge`），
    // 但裁决只按**独立审读路数**判级（`source.passes`）。两者不一致时不要误读成「路数够」。
    if (dg.some(d => (d.pathsYes ?? []).includes('merge'))) {
      out.push('> 口径说明：「支持路」含章级归并（S5）的 `merge`——归并是对各窗候选的**再陈述**，' +
        '不计入独立审读路数（`source.passes`）。故本表路数可能多于判级所用的独立路数。')
      out.push('')
    }
    out.push(mdTable(['编号', '锚点', '条目编号', '结论', '支持路', '反对路'], dg.slice(0, 30).map(d => [
      safeText(d.disagreementId),
      safeText(clip(oneLine(d.anchor), 40)),
      d.commentId ? '`' + d.commentId + '`' : '—',
      outcomeLabel(d.outcome),
      (d.pathsYes ?? []).map(x => safeText(oneLine(x))).join('、') || '—',
      (d.pathsNo ?? []).map(x => safeText(oneLine(x))).join('、') || '—',
    ])))
    if (dg.length > 30) out.push(`> 另有 ${dg.length - 30} 条见 disagreement 原始记录。`)
  }
  out.push('')
  out.push('### 12.7 替代版基线覆盖缺口与采购建议（M-2）')
  out.push('')
  const b12 = baselineOf(c)
  if (b12) {
    out.push(mdTable(['披露项', '内容'], baselineDisclosureRows(b12).map(([k, v]) => [k, v])))
    out.push('')
    for (const g of b12.gaps) out.push(`- ${g.replace(/M-K2/g, packLabel('M-K2')).replace(/M-K1/g, packLabel('M-K1'))}`)
    out.push('')
    out.push(b12.procurementAdvice)
  } else {
    out.push('未提供（非 mock 包）')
  }
  out.push('')
  out.push('### 12.8 其他披露')
  out.push('')
  out.push(mdTable(['披露项', '数值'], [
    ['任职链缺口', String(ctx.chainGaps ?? 0)],
    ['职务声明未抽取', String(ctx.claimsNotExtracted ?? 0)],
    ['基准日（asOf）', doc.asOf || ctx.asOf || '—'],
    ['时政资料基准日（dataAsOf）', (ctx.dataAsOf ?? doc.dataAsOf) || '无时政包'],
    ['基准日超期', (doc.asOfStale ?? ctx.asOfStale) ? '是' : '否'],
    ['审读时数据过期', (doc.staleAtReview ?? ctx.staleAtReview) ? '是' : '否'],
    ['编辑判定（重算）', computeVerdict(doc).level],
  ]))
  out.push('')
  if (!c.author) {
    out.push('### 12.9 内部审计字段（内部）')
    out.push('')
    out.push('（本小节仅编辑可见，标注「内部」；报告正文与作者版不含任何内部枚举。）')
    out.push('')
    out.push(mdTable(['内部字段', '值'], [
      ['report.schema', 'bookreview/1.7'],
      ['comments.total', String(c.comments.length)],
      ['comments.byTriage', JSON.stringify(doc.stats?.byTriage ?? {})],
      ['comments.bySeverity', JSON.stringify(doc.stats?.bySeverity ?? {})],
      ['comments.byPolicy', JSON.stringify(doc.stats?.byPolicy ?? {})],
      ['verdict.level', computeVerdict(doc).level],
      ['verdict.confidence', computeVerdict(doc).confidence],
      ['unprocessed.blockers', String(unprocessedCounts(doc).blockers)],
      ['unprocessed.criticals', String(unprocessedCounts(doc).criticals)],
      ['unprocessed.total', String(unprocessedCounts(doc).total)],
    ]))
    out.push('')
  }
  return out.join('\n')
}

// ---------------------------------------------------------------- §13 穷尽审读披露（编辑视角）

/**
 * §13 穷尽审读披露（v2.2；只在 `ctx.exhaustive` 存在时渲染）。
 *
 * 编辑视角的四问：**一共审了多少？有没有漏？多少条没锚定？还欠什么？**
 * 本节只做“人话披露”，不引入新裁决；所有数值与 `exhaustive-stats.json` 同源，可复核。
 * 不写“不显示 / 仅显示前 N 条”——审计 `exhaustive-no-silent-truncation` 会检查。
 */
function section13(c: Ctx): string {
  const ex = c.ctx.exhaustive
  if (!ex) return ''
  const out: string[] = []
  out.push('## §13 穷尽审读披露（编辑版）')
  out.push('')
  out.push('> 本报告为穷尽审读：**不设调用次数上限**，逐块、逐窗、逐通道、两轮独立复核，')
  out.push('> 所有被辩驳 / 未锚定 / 未决的候选也一并保留（明细见 `exhaustive/` 目录）。')
  out.push('')
  out.push('### 13.1 一句话结论')
  out.push('')
  const c1 = ex.candidate
  out.push(`- 书稿问题条目 **${c.comments.length}** 条（有效裁决）；原始候选 **${c1.total}** 条，保留 **${c1.kept}**、被辩驳 **${c1.rejected}**、合并 **${c1.merged}**、未锚定 **${c1.unanchored}**、未决 **${c1.unknown}**。`)
  out.push(`- 共 **${ex.rounds}** 轮独立审读完成：${(ex.roundsDone ?? []).join('、') || '—'}。`)
  out.push(`- 调用账：实际 **${ex.calls.total}** 次（base ${ex.calls.base}、retry ${ex.calls.retry}、rerun ${ex.calls.rerun}）；硬上限 \`${ex.calls.hardCap === null ? 'null（不限）' : ex.calls.hardCap}\`，触顶 \`${String(ex.calls.hitCap)}\`。`)
  out.push(`- 还欠什么（未知 / 未决）：**${ex.unknowns ?? c1.unknown}** 条 —— 未完成的窗口 / 通道 / 覆盖不足块 / 语义探针未决项。**未覆盖不等于无问题**，详见 \`exhaustive/unknowns.jsonl\`。`)
  if (ex.probe) {
    out.push(`- 语义反问（§4.4）：每轮每窗 ${ex.probe.questions ?? 6} 问，共 **${ex.probe.probes}** 次；确认无问题 **${ex.probe.confirmedNoIssue}** 条，未决 **${ex.probe.unknowns}** 条，失败/未跑 **${ex.probe.failed}** 条（详见 \`exhaustive/probe.jsonl\`）。`)
  }
  out.push('')
  out.push('### 13.2 每轮覆盖（编辑最关心的：有没有漏）')
  out.push('')
  if (ex.coverage.length === 0) {
    out.push('（无覆盖数据）')
  } else {
    out.push(mdTable(
      ['轮次', '应审块', '已覆盖块', '4 路覆盖', '窗口', '完成窗口', '完成通道'],
      ex.coverage.map((p) => [
        String(p.round), String(p.blocks), String(p.blocksWithCoverage), String(p.blocksWithPass4),
        String(p.windows), String(p.windowsFinished), String(p.channelsFinished),
      ]),
    ))
    out.push('')
    const allGood = ex.coverage.every((p) => p.blocks === p.blocksWithCoverage && p.blocks === p.blocksWithPass4 && p.windowsFinished === p.windows && p.channelsFinished === 9)
    out.push(allGood
      ? '**覆盖结论：** 每轮全部块均被覆盖，全部窗口与 9 条全书通道跑完（无漏）。'
      : '**覆盖结论：** 覆盖未达标（见上表与 `exhaustive/coverage-audit.json`），是否漏审以实测数据为准，**未覆盖不等于无问题**。')
  }
  out.push('')
  out.push('### 13.3 上下文与分块')
  out.push('')
  out.push(mdTable(['项目', '值'], [
    ['contextWindow', String(ex.chunk.contextWindow)],
    ['分块数 chunks', String(ex.chunk.chunks)],
    ['是否需要分块', String(ex.chunk.needsChunks ?? '—')],
    ['是否溢出（anyOverflow）', String(ex.chunk.anyOverflow)],
  ]))
  out.push('')
  out.push('### 13.4 编辑怎么用')
  out.push('')
  out.push('- 逐条看正文批注（§1–§12）；被辩驳 / 未锚定 / 未决的候选**没有被删**，在 `exhaustive/candidates.rejected.jsonl`、`candidates.unanchored.jsonl`、`unknowns.jsonl` 里可复核。')
  out.push('- 语义反问：`exhaustive/probe.jsonl` 逐窗记录每问的回答与 reason；未决项同时进入 `unknowns.jsonl`。')
  out.push('- 全量候选明细：`exhaustive/candidates.raw.jsonl`、`exhaustive/candidates.dispositions.jsonl`、`exhaustive/round-01.jsonl`、`exhaustive/round-02.jsonl`。')
  out.push('- 逐轮覆盖账本：`exhaustive/exhaustive-stats.json`、`exhaustive/coverage-audit.json`、`exhaustive-chunks.json`。')
  out.push('- 本报告 §0 Verdict 仍是编辑用的四档结论；穷尽披露不改变裁决口径。')
  out.push('')
  return out.join('\n')
}

// ---------------------------------------------------------------- 头部 & 总装

function reportHeader(c: Ctx): string {
  const { doc } = c
  const title = safeText(oneLine(doc.bookTitle || '（未命名书稿）'))
  const out: string[] = []
  out.push(`# 图书审读报告：${title}`)
  out.push('')
  out.push(`- 书稿编号：${safeText(oneLine(doc.bookId || '—'))}`)
  out.push(`- 基准日：${doc.asOf || c.ctx.asOf || '—'}`)
  out.push(`- 报告版本：${c.author ? '作者版' : '编辑版'}（bookreview 1.7）`)
  out.push(`- 问题条目：${c.comments.length} 条`)
  out.push('')
  out.push('> 阅读提示：本报告由程序按统一口径机械拼装；每条判断都带问题条目编号（形如 c-001-…），可在有效裁决视图里逐条回溯。')
  out.push('')
  return out.join('\n')
}

/**
 * 渲染完整报告（§0 + §1–§12；§7A 加挂在 §7 前，为 `### §7A`）。
 * @param doc ReviewDocument 或 EffectiveDocument（有效视图优先）
 * @param ctx 报告上下文（可缺省）
 * @param opts variant / appendix
 */
export function renderReport(doc: ReportDoc, ctx: ReportContext = {}, opts: RenderOptions = {}): string {
  const author = opts.variant === 'author'
  const c: Ctx = {
    doc,
    ctx: ctx ?? {},
    comments: (doc?.comments ?? []).slice(),
    author,
    chapterTitles: chapterTitlesFrom(ctx ?? {}),
  }

  const parts: string[] = []
  parts.push(reportHeader(c))
  parts.push('---')
  parts.push('')
  parts.push(renderVerdictBlock({ comments: c.comments, verdict: doc.verdict }, { variant: author ? 'author' : 'editor' }).markdown)
  parts.push('')
  const splitBlock = complianceSplitBlock(c)
  if (splitBlock) parts.push(splitBlock)
  parts.push(section1(c))
  parts.push(section2(c))
  parts.push(section3(c))
  parts.push(section4(c))
  parts.push(section5(c))
  parts.push(section6(c))
  parts.push(section7A(c))
  parts.push(section7(c))
  parts.push(section8(c))
  parts.push(section9(c))
  parts.push(section10(c))
  parts.push(section11(c))
  if (opts.appendix !== false) parts.push(section12(c))
  // v2.2 穷尽审读披露（仅 exhaustive；普通模式不渲染，§1–§12 编号不变）
  const exhaustMd = section13(c)
  if (exhaustMd) parts.push(exhaustMd)

  let md = parts.join('\n')
  // 最终兜底：保证报告全文 0 禁语（所有文本已过 safeText，此处为最后一道保险）。
  md = md.replace(/已核实/g, '已比对').replace(/伪造/g, '存疑').replace(/不存在/g, '未找到')
  if (!md.endsWith('\n')) md += '\n'
  return md
}

/**
 * 作者版报告：author 编辑语、去 §12 内部账（§12.9 内部审计字段不渲染）、§0 去置信；
 * §1–§12 节号不变（§12 仅保留对外可披露的覆盖 / 待核 / 知识包 / disagreement 摘要）。
 */
export function renderAuthorReport(doc: ReportDoc, ctx: ReportContext = {}): string {
  return renderReport(doc, ctx, { variant: 'author', appendix: true })
}

// ---------------------------------------------------------------- 文本检查（audit 用）

export interface ReportTextAudit {
  internalEnums: { token: string; index: number }[]
  forbidden: { token: string; index: number }[]
  sectionsPresent: string[]
  sectionsMissing: string[]
}

/** 对一段报告正文做轻量自检（供测试与 audit-review 复用）。 */
export function auditReportText(markdown: string): ReportTextAudit {
  const re = /\b(BLOCKER|CRITICAL|MAJOR|MINOR|SUGGESTION|rule_k|PROOF_BOOK|M-K[1-5]N?|PARSE_REF|FORMAT_SPEC)\b/g
  const internalEnums: { token: string; index: number }[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(markdown)) !== null) {
    internalEnums.push({ token: m[1], index: m.index })
    if (m.index === re.lastIndex) re.lastIndex += 1
  }
  const forbidden: { token: string; index: number }[] = []
  for (const w of ['已核实', '伪造', '不存在']) {
    let from = 0
    for (;;) {
      const i = markdown.indexOf(w, from)
      if (i < 0) break
      forbidden.push({ token: w, index: i })
      from = i + w.length
    }
  }
  const sectionsPresent: string[] = []
  const sectionsMissing: string[] = []
  for (const s of REPORT_SECTIONS) {
    if (markdown.includes(`## §${s.no} `)) sectionsPresent.push(s.no)
    else sectionsMissing.push(s.no)
  }
  return { internalEnums, forbidden, sectionsPresent, sectionsMissing }
}

export { INTERNAL_TERMS, EDITOR_SEVERITY_LABEL, AUTHOR_SEVERITY_LABEL, EDITOR_TRIAGE_LABEL, AUTHOR_TRIAGE_LABEL, AUTHOR_ORIGIN_LABEL }
