/**
 * src/viewer/state.ts —— 双栏工作台的纯派生状态（v1.7 §8A.2 / §8A.3）。
 *
 * 口径：
 *  - 一律只读 `ViewerState`（bookmap + 有效视图 effective + actions），不写盘、不产生副作用；
 *  - 偏移一律用 `location.work ?? location.book`（有效视图已把重放结果落到 `location.work`）；
 *  - 左栏只给**未处理**条目（`editorState ∈ {open, stale}`）与 risk 待核条目打 mark（标黄），已处理条目只在右栏卡片里出现；
 *  - 同块多条按 start 排序并给 index（角标 ①②③，与右栏对应）。
 */
import type { ActionRecord, BookBlock, BookMap, EffectiveDocument, ReviewComment } from '../contracts.ts'

export interface ViewerState {
  bm: BookMap
  effective: EffectiveDocument
  actions: ActionRecord[]
  bookTitle: string
  bookId: string
  sourcePath?: string
  outDir?: string
  format?: { request?: unknown; plan?: unknown; decisions?: unknown[] } | null
  /**
   * 是否已载入一份审阅结果。`false` = 服务起在空目录上（浏览器「上传 → 审阅」入口），
   * 此时 `bm` / `effective` 是空桩，渲染只出「新建审阅」页签，不出审校双栏。
   */
  loaded?: boolean
}

export type CommentFilter = { chapterId?: string; triage?: string; severity?: string; category?: string }

export interface PaneMark { commentId: string; start: number; end: number; state: string; index: number }
export interface PaneBlock { block: BookBlock; marks: PaneMark[] }

/** mark 的 class 后缀（st-open / st-adopted / st-dismissed / st-edited / st-risk / st-stale）。 */
export function markStateClass(c: Pick<ReviewComment, 'editorState' | 'triage'>): string {
  if (c.editorState === 'stale') return 'st-stale'
  if (c.editorState === 'adopted') return 'st-adopted'
  if (c.editorState === 'dismissed') return 'st-dismissed'
  if (c.editorState === 'edited') return 'st-edited'
  if (c.triage === 'risk') return 'st-risk'
  return 'st-open'
}

/** 条目是否仍需在左栏标黄：未处理（open / stale）或 risk 待核（editorState 仍为 open）。 */
function needsMark(c: ReviewComment): boolean {
  return c.editorState === 'open' || c.editorState === 'stale'
}

/**
 * 取条目的工作偏移（`location.work ?? location.book`），**防御式**：
 * 真实数据里 location / location.book / 各偏移字段都可能缺键或为 null（Google Deep Review 的
 * `boundingBoxes` 同类坑：直接解构会在渲染期抛 TypeError 打崩整页——见 DECISIONS D-033）。
 * 取不到合法偏移时返回 `null`，调用方**跳过该条目**（不标黄、不崩页），右栏卡片照常渲染。
 */
export function workLoc(c: ReviewComment): { blockId: string; charStart: number; charEnd: number } | null {
  const loc = (c as { location?: unknown } | null | undefined)?.location as
    | { work?: unknown; book?: unknown }
    | null
    | undefined
  if (!loc || typeof loc !== 'object') return null
  const pick = (v: unknown): { blockId: string; charStart: number; charEnd: number } | null => {
    if (!v || typeof v !== 'object') return null
    const o = v as Record<string, unknown>
    if (typeof o.blockId !== 'string' || o.blockId.length === 0) return null
    if (typeof o.charStart !== 'number' || !Number.isFinite(o.charStart)) return null
    if (typeof o.charEnd !== 'number' || !Number.isFinite(o.charEnd)) return null
    if (o.charStart < 0 || o.charEnd < o.charStart) return null
    return { blockId: o.blockId, charStart: o.charStart, charEnd: o.charEnd }
  }
  return pick(loc.work) ?? pick(loc.book)
}

/** 右栏问题卡列表：按筛选条件过滤（空 / undefined 的筛选项不过滤），保持 effective.comments 原顺序。 */
export function visibleComments(state: ViewerState, filter?: CommentFilter): ReviewComment[] {
  const all = state.effective?.comments ?? []
  if (!filter) return all.slice()
  return all.filter(c => {
    if (filter.chapterId && c.location?.book?.chapterId !== filter.chapterId) return false
    if (filter.triage && c.triage !== filter.triage) return false
    if (filter.severity && c.severity !== filter.severity) return false
    if (filter.category && c.category !== filter.category) return false
    return true
  })
}

/**
 * 左栏块序列（bookmap 块序）+ 每块内待标黄的 mark（按 start 升序，index 从 1 起）。
 *
 * 偏移不合法的条目（`workLoc` 返回 null）**不标黄但也不隐藏**：右栏卡片照常渲染，
 * 并把条数记进 `paneBlocks.unlocatable`（纯函数不写 state，改用返回值的附加属性）。
 */
export function paneBlocks(state: ViewerState): PaneBlock[] & { unlocatable: number } {
  const comments = state.effective?.comments ?? []
  const byBlock = new Map<string, { c: ReviewComment; start: number; end: number }[]>()
  let unlocatable = 0
  for (const c of comments) {
    if (!needsMark(c)) continue
    const loc = workLoc(c)
    if (loc === null) { unlocatable += 1; continue }   // 偏移不合法 → 不标黄、不崩页
    const list = byBlock.get(loc.blockId)
    const item = { c, start: loc.charStart, end: loc.charEnd }
    if (list) list.push(item)
    else byBlock.set(loc.blockId, [item])
  }
  const blocks = (state.bm?.blocks ?? []).map(block => {
    const items = (byBlock.get(block.blockId) ?? []).slice().sort((a, b) => a.start - b.start || a.end - b.end || (a.c.commentId < b.c.commentId ? -1 : 1))
    const marks: PaneMark[] = items.map((it, i) => ({
      commentId: it.c.commentId,
      start: it.start,
      end: it.end,
      state: markStateClass(it.c),
      index: i + 1,
    }))
    return { block, marks }
  })
  return Object.assign(blocks, { unlocatable })
}

/** 顶部计数：total 全部 / open 待处理（open + stale）/ handled 已处理（adopted + dismissed + edited）/ risk 待核（未标已看）。 */
export function counts(state: ViewerState): { total: number; open: number; handled: number; risk: number } {
  const all = state.effective?.comments ?? []
  const seen = state.effective?.seen ?? {}
  let open = 0, handled = 0, risk = 0
  for (const c of all) {
    if (c.editorState === 'open' || c.editorState === 'stale') open += 1
    else handled += 1
    if (c.triage === 'risk' && !seen[c.commentId]) risk += 1
  }
  return { total: all.length, open, handled, risk }
}
