/**
 * src/report/roadmap.ts —— §11 修改路线图（§8B.3）。
 *
 * 口径：
 *  - 三桶：A 阻断 = BLOCKER；B 必改 = CRITICAL + MAJOR；C 建议 = MINOR + SUGGESTION + hint。
 *  - 待核（triage=risk / actionPolicy=risk）**不进路线图**，只进 §12 待核清单。
 *  - 每项带 commentId、章/节位置、severity 编辑语、工作量 S/M/L。
 *  - 工作量口径（§8B.3）：S = 1–2 条同锚点字句级；M = 3–5 条或段落级；
 *    L = ≥6 条或结构级（category ∈ {structure, coherence}）或需补写。
 *  - 默认排序：章序（章 → 块内偏移 → commentId），桶内一致；markdown 按 A → B → C。
 *  - 覆盖率：BLOCKER + CRITICAL 100% 进入路线图（含已处理条目——标出处理状态，不丢项）。
 */
import type { EditorState, ReviewComment, Severity, Triage } from '../contracts.ts'
import type { ReportDoc } from './types.ts'
import {
  chapterIdOf,
  chapterLabel,
  chapterNo,
  clip,
  isRiskComment,
  mdTable,
  safeText,
  oneLine,
  severityRank,
} from './shared.ts'
import { authorLabel, authorTriage, editorLabel, editorStateLabel, editorTriage, categoryLabel } from './labels.ts'

// ---------------------------------------------------------------- 类型

export type RoadmapBucket = 'A' | 'B' | 'C'
export type Workload = 'S' | 'M' | 'L'

export interface RoadmapItem {
  commentId: string
  bucket: RoadmapBucket
  chapterId: string
  chapterLabel: string
  blockId: string
  charStart: number
  /** `第 1 章 · 第 3 块` */
  location: string
  severity: Severity
  severityLabel: string
  triage: Triage
  triageLabel: string
  category: string
  categoryLabel: string
  editorState: EditorState
  stateLabel: string
  summary: string
  workload: Workload
  /** 同一锚点（同一块）内的条目数（工作量判定的依据之一） */
  sameAnchorCount: number
}

export interface Roadmap {
  buckets: { A: RoadmapItem[]; B: RoadmapItem[]; C: RoadmapItem[] }
  markdown: string
  /** 三条桶合计（= 路线图条目总数） */
  total: number
  /** BLOCKER + CRITICAL 总数 / 已进入路线图的数（覆盖率应 100%） */
  criticalCoverage: { required: number; included: number }
}

export interface RoadmapOptions {
  /** `ch01` → 章标题（位置标签带标题） */
  chapterTitles?: Record<string, string> | null
  /** 是否在 markdown 里带 `## §11 修改路线图` 标题（默认 true） */
  withHeading?: boolean
  /** 编辑语版本：`editor`（默认）或 `author`（作者版） */
  variant?: 'editor' | 'author'
}

// ---------------------------------------------------------------- 桶 / 工作量

/** 桶归属：A 阻断 / B 必改 / C 建议；待核返回 null。 */
export function bucketOf(c: Pick<ReviewComment, 'severity' | 'triage' | 'actionPolicy'>): RoadmapBucket | null {
  if (isRiskComment(c)) return null
  if (c.severity === 'BLOCKER') return 'A'
  if (c.severity === 'CRITICAL' || c.severity === 'MAJOR') return 'B'
  if (c.triage === 'hint') return 'C'
  return 'C'
}

const SUPPLEMENT_HINT_RE = /补写|补充|增写|补一段|加一段|需要重写|重写/

/** 是否「需补写」（advice 文案暗示 或 suggestedEdit.kind === 'insert'）。 */
export function needsSupplement(c: Pick<ReviewComment, 'advice' | 'suggestedEdit' | 'summary'>): boolean {
  const text = `${c.advice ?? ''} ${c.summary ?? ''}`
  if (SUPPLEMENT_HINT_RE.test(text)) return true
  if (c.suggestedEdit && c.suggestedEdit.kind === 'insert') return true
  return false
}

/**
 * 工作量 S/M/L（§8B.3 口径）：
 *   L = category ∈ {structure, coherence} 或需补写 或 同锚点 ≥6 条；
 *   M = 同锚点 3–5 条 或 段落级（锚点跨度 ≥ 40 字）；
 *   S = 其余（1–2 条同锚点字句级）。
 */
export type WorkloadInput = Pick<ReviewComment, 'category' | 'advice' | 'suggestedEdit' | 'summary'> & {
  location?: ReviewComment['location']
}

export function workloadOf(c: WorkloadInput, sameAnchorCount: number): Workload {
  if (c.category === 'structure' || c.category === 'coherence') return 'L'
  if (needsSupplement(c)) return 'L'
  if (sameAnchorCount >= 6) return 'L'
  if (sameAnchorCount >= 3) return 'M'
  const b = c.location?.book
  const span = b ? Math.max(0, (b.charEnd ?? 0) - (b.charStart ?? 0)) : 0
  if (span >= 40) return 'M'
  return 'S'
}

// ---------------------------------------------------------------- buildRoadmap

export function buildRoadmap(doc: ReportDoc, opts: RoadmapOptions = {}): Roadmap {
  const comments = doc?.comments ?? []
  const chapterTitles = opts.chapterTitles ?? null
  const author = opts.variant === 'author'
  const sevLabel = (s: Severity): string => (author ? authorLabel(s) : editorLabel(s))
  const triLabel = (t: Triage): string => (author ? authorTriage(t) : editorTriage(t))
  const routeable = comments.filter(c => bucketOf(c) !== null)

  // 同锚点（同一块）计数：只有进路线图的条目参与。
  const anchorCount = new Map<string, number>()
  for (const c of routeable) {
    const k = c.location?.book?.blockId ?? ''
    anchorCount.set(k, (anchorCount.get(k) ?? 0) + 1)
  }

  const toItem = (c: ReviewComment): RoadmapItem => {
    const bid = c.location?.book?.blockId ?? ''
    const ch = chapterIdOf(bid)
    const title = ch && chapterTitles ? chapterTitles[ch] : ''
    const shortBid = bid.includes('.') ? bid.slice(bid.indexOf('.') + 1) : bid || '—'
    const loc = `${ch ? chapterLabel(ch) + (title ? ` ${title}` : '') : '全书'} · 第 ${shortBid.replace(/^b0*/, '') || '0'} 块`
    const same = anchorCount.get(bid) ?? 1
    return {
      commentId: c.commentId,
      bucket: bucketOf(c) as RoadmapBucket,
      chapterId: ch,
      chapterLabel: ch ? chapterLabel(ch) + (title ? ` ${title}` : '') : '全书',
      blockId: bid,
      charStart: c.location?.book?.charStart ?? 0,
      location: loc,
      severity: c.severity,
      severityLabel: sevLabel(c.severity),
      triage: c.triage,
      triageLabel: triLabel(c.triage),
      category: c.category,
      categoryLabel: categoryLabel(c.category),
      editorState: c.editorState ?? 'open',
      stateLabel: editorStateLabel(c.editorState ?? 'open'),
      summary: clip(safeText(oneLine(c.summary)), 90),
      workload: workloadOf(c, same),
      sameAnchorCount: same,
    }
  }

  const all = routeable.map(toItem)
  const byPos = (a: RoadmapItem, b: RoadmapItem): number =>
    chapterNo(a.chapterId) - chapterNo(b.chapterId) ||
    (a.blockId < b.blockId ? -1 : a.blockId > b.blockId ? 1 : 0) ||
    a.charStart - b.charStart ||
    (a.commentId < b.commentId ? -1 : a.commentId > b.commentId ? 1 : 0) ||
    severityRank(a.severity) - severityRank(b.severity)

  const buckets = {
    A: all.filter(i => i.bucket === 'A').sort(byPos),
    B: all.filter(i => i.bucket === 'B').sort(byPos),
    C: all.filter(i => i.bucket === 'C').sort(byPos),
  }

  // 覆盖率：BLOCKER + CRITICAL 必须 100% 进路线图。
  const required = comments.filter(c => !isRiskComment(c) && (c.severity === 'BLOCKER' || c.severity === 'CRITICAL')).length
  const includedSet = new Set(all.map(i => i.commentId))
  const included = comments.filter(
    c => !isRiskComment(c) && (c.severity === 'BLOCKER' || c.severity === 'CRITICAL') && includedSet.has(c.commentId),
  ).length

  const markdown = renderRoadmapMarkdown(buckets, { withHeading: opts.withHeading !== false, variant: opts.variant })

  return { buckets, markdown, total: all.length, criticalCoverage: { required, included } }
}

// ---------------------------------------------------------------- markdown

function bucketMarkdown(title: string, items: RoadmapItem[]): string {
  const lines: string[] = []
  lines.push(`### ${title}（${items.length} 条）`)
  lines.push('')
  if (items.length === 0) {
    lines.push('（无）')
    lines.push('')
    return lines.join('\n')
  }
  const rows = items.map((it, i) => [
    String(i + 1),
    it.commentId,
    it.location,
    `${it.severityLabel} / ${it.triageLabel}`,
    it.categoryLabel,
    it.summary,
    it.workload,
    it.stateLabel,
  ])
  lines.push(mdTable(['#', '条目编号', '位置', '级别 / 判定', '类别', '事项', '工作量', '处理状态'], rows).trimEnd())
  lines.push('')
  return lines.join('\n')
}

export function renderRoadmapMarkdown(
  buckets: { A: RoadmapItem[]; B: RoadmapItem[]; C: RoadmapItem[] },
  opts: { withHeading?: boolean; variant?: 'editor' | 'author' } = {},
): string {
  const author = opts.variant === 'author'
  const lines: string[] = []
  if (opts.withHeading !== false) {
    lines.push('## §11 修改路线图')
    lines.push('')
  }
  lines.push('> 工作量口径：S = 1–2 条同锚点字句级；M = 3–5 条或段落级；L = ≥6 条或结构级，或需补写。'
    + '默认按章序排列；「待核」条目只进待核清单，不列入路线图。')
  lines.push('')
  const tA = author ? 'A 必须修改（影响出版）' : 'A 阻断（必须改 · 阻断）'
  const tB = author ? 'B 必须修改 / 建议修改' : 'B 必改（必须改 · 重大 / 应改）'
  const tC = author ? 'C 可改可不改 / 可选优化 / 提示' : 'C 建议（建议改 / 可选优化 / 提示）'
  lines.push(bucketMarkdown(tA, buckets.A))
  lines.push(bucketMarkdown(tB, buckets.B))
  lines.push(bucketMarkdown(tC, buckets.C))
  return lines.join('\n')
}

/** 桶内条目摘要（供 §12 / export 用）：`A=3 B=12 C=20`。 */
export function roadmapCounts(buckets: { A: unknown[]; B: unknown[]; C: unknown[] }): string {
  return `A 阻断 ${buckets.A.length} 条 / B 必改 ${buckets.B.length} 条 / C 建议 ${buckets.C.length} 条`
}
