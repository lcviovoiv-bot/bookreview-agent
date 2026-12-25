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
import { computeErrorRate } from '../compliance/rules.ts'
import { isCoreComment } from '../compliance/rules.ts'
import { editorLabel, editorStateLabel, editorTriage } from '../report/labels.ts'

export interface ViewerState {
  bm: BookMap
  effective: EffectiveDocument
  actions: ActionRecord[]
  bookTitle: string
  bookId: string
  sourcePath?: string
  outDir?: string
  format?: { request?: unknown; plan?: unknown; decisions?: unknown[] } | null
  /** 核心部位块 ID 列表（封面/扉页/版权页等；M-1 全文批量替换显式排除）。 */
  coreBlockIds?: readonly string[]
  /**
   * 是否已载入一份审阅结果。`false` = 服务起在空目录上（浏览器「上传 → 审阅」入口），
   * 此时 `bm` / `effective` 是空桩，渲染只出「新建审阅」页签，不出审校双栏。
   */
  loaded?: boolean
}

export type CommentFilter = { chapterId?: string; triage?: string; severity?: string; category?: string }

export interface PaneMark {
  commentId: string
  start: number
  end: number
  state: string
  index: number
  /** M-4：左栏依据标准标签（短标签，如 `R-TYPO` / `词表` / `知识包`） */
  basisTag: string
  /** M-4：左栏依据标准完整说明（tooltip / title） */
  basisFull: string
}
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
 * M-4：依据标准标签（左栏 mark 上的小标签 + title 文本）。
 * 数据只来自 `c.basis`（程序生成的依据），不做任何语义推断。
 */
export function basisTagOf(c: ReviewComment): { tag: string; full: string } {
  const b = c.basis ?? {}
  const parts: string[] = []
  if (b.ruleId) parts.push(`规则 ${b.ruleId}`)
  if (b.lexiconEntry) parts.push(`词表 ${b.lexiconEntry}`)
  if (b.ledgerRef) parts.push(`账本 ${b.ledgerRef}`)
  if (b.pack) parts.push(`知识包 ${b.pack.refText ?? b.pack.entryId ?? ''}`.trim())
  const tag = b.ruleId ?? (b.lexiconEntry ? '词表' : b.ledgerRef ? '账本' : b.pack ? '知识包' : '依据')
  return { tag, full: parts.length ? parts.join(' · ') : '无依据' }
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
      basisTag: basisTagOf(it.c).tag,
      basisFull: basisTagOf(it.c).full,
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

// ---------------------------------------------------------------- v2.0 §3.5：按章分片（虚拟滚动）与双栏对齐

/** 右栏卡片的分片大小（每片 100 条；≥500 条时首屏只挂 1 片，滚动到片尾再放下一片）。 */
export const CARD_CHUNK_SIZE = 100

export interface ChapterGroup {
  chapterId: string
  title: string
  /** 该章的左栏块（bookmap 块序） */
  blocks: BookBlock[]
  /** 该章的右栏卡片下标（相对 visibleComments 的顺序） */
  cardIndexes: number[]
  /** 该章批注条数（分片渲染的分母） */
  commentCount: number
}

/**
 * 按章分组（章序 = bookmap 章序；无章信息的块归入 `''` 组排在最后）。
 * 纯函数：左栏块与右栏卡片都按章聚合，供「章节目录跳锚 + 按章分片渲染」使用。
 */
export function chapterGroups(state: ViewerState, comments?: ReviewComment[]): ChapterGroup[] {
  const blocks = state.bm?.blocks ?? []
  const chapters = state.bm?.chapters ?? []
  const list = comments ?? state.effective?.comments ?? []
  const byChapter = new Map<string, BookBlock[]>()
  for (const b of blocks) {
    const k = b.chapterId ?? ''
    const arr = byChapter.get(k)
    if (arr) arr.push(b)
    else byChapter.set(k, [b])
  }
  const cardByChapter = new Map<string, number[]>()
  list.forEach((c, i) => {
    const k = c.location?.book?.chapterId ?? ''
    const arr = cardByChapter.get(k)
    if (arr) arr.push(i)
    else cardByChapter.set(k, [i])
  })
  const out: ChapterGroup[] = []
  const seen = new Set<string>()
  for (const ch of chapters) {
    seen.add(ch.chapterId)
    out.push({
      chapterId: ch.chapterId,
      title: ch.title ?? ch.chapterId,
      blocks: byChapter.get(ch.chapterId) ?? [],
      cardIndexes: cardByChapter.get(ch.chapterId) ?? [],
      commentCount: (cardByChapter.get(ch.chapterId) ?? []).length,
    })
  }
  for (const [k, bs] of byChapter) {
    if (seen.has(k)) continue
    out.push({ chapterId: k, title: k || '未分章', blocks: bs, cardIndexes: cardByChapter.get(k) ?? [], commentCount: (cardByChapter.get(k) ?? []).length })
  }
  // 只在右栏出现的章（批注所在块不在 bookmap 里，或 location 缺键 → chapterId=''）：
  // **仍要出组**，否则这些卡片会在分片渲染里被静默丢掉（D-033 的「未定位条目不隐藏」）。
  for (const [k, idxs] of cardByChapter) {
    if (out.some(g => g.chapterId === k)) continue
    out.push({ chapterId: k, title: k || '未定位', blocks: [], cardIndexes: idxs, commentCount: idxs.length })
  }
  return out
}

/**
 * 把下标序列切成固定大小的片（确定性）。
 * `size` ≤ 0 时不切（返回单个片）——**不做条数截断**，只做分片。
 */
export function chunkIndexes(indexes: readonly number[], size: number = CARD_CHUNK_SIZE): number[][] {
  const n = Array.isArray(indexes) ? indexes.length : 0
  if (n === 0) return []
  const step = Number.isFinite(size) && size > 0 ? Math.floor(size) : n
  const out: number[][] = []
  for (let i = 0; i < n; i += step) out.push(indexes.slice(i, i + step))
  return out
}

export interface AlignInput {
  /** 被点击项在**本栏**内容坐标里的顶部偏移（offsetTop 累加） */
  sourceTop: number
  /** 本栏当前 scrollTop */
  sourceScrollTop: number
  /** 对侧栏对应项在**对侧内容坐标**里的顶部偏移 */
  targetTop: number
  /** 对侧栏当前 scrollTop */
  targetScrollTop: number
  /** 视口高度（两栏相同） */
  viewportHeight: number
  /** 期望的视线高度占比（0..1，默认 0.3：让两侧对应项停在同一条水平线上） */
  anchorRatio?: number
}

/**
 * 双栏双向水平自动对齐（v2.0 §3.5 ②）：点击一侧某项后，算出**对侧栏**应滚到的 scrollTop，
 * 使两侧对应项的视口垂直位置落在同一条水平线上。
 *
 * 口径：
 *  - 目标 = `targetTop − anchorRatio × viewportHeight`（把目标项顶到距视口顶部 anchorRatio 处）；
 *  - **只滚对侧栏，不滚被点击侧**（M-5：重滚被点击侧造成视觉抖动）——
 *    `source` 原样返回 `sourceScrollTop`（= 不改变被点击侧）；
 *  - 结果下限 0（不出现负 scrollTop）；不做上限裁剪（浏览器自行 clamp）。
 *
 * 纯函数、确定性；非法输入（NaN / 非数）返回对侧当前 scrollTop（不乱滚）。
 */
export function alignScrollTop(input: AlignInput): { source: number; target: number } {
  const { sourceTop, sourceScrollTop, targetTop, targetScrollTop, viewportHeight } = input
  const ratio = typeof input.anchorRatio === 'number' && input.anchorRatio >= 0 && input.anchorRatio <= 1 ? input.anchorRatio : 0.3
  const nums = [sourceTop, sourceScrollTop, targetTop, targetScrollTop, viewportHeight]
  if (!nums.every(v => typeof v === 'number' && Number.isFinite(v))) {
    return { source: Number.isFinite(sourceScrollTop) ? sourceScrollTop : 0, target: Number.isFinite(targetScrollTop) ? targetScrollTop : 0 }
  }
  const anchor = ratio * viewportHeight
  // 被点击侧不动（M-5 不抖）；只算对侧目标位置
  return { source: sourceScrollTop, target: Math.max(0, targetTop - anchor) }
}

/** 内容质量红线（一票否决）：未处理的 error 级 BLOCKER / CRITICAL 条数。 */
export interface RedlineSummary {
  /** 未处理且 triage=error 的 BLOCKER 条数 */
  blockers: number
  /** 未处理且 triage=error 的 CRITICAL 条数 */
  criticals: number
  /** 是否触发一票否决（存在未处理 BLOCKER） */
  veto: boolean
  /** 待核（risk）条数：只进待核清单，不进红线也不进差错率 */
  risk: number
}

/** 红线只认「未处理 + triage=error」的 BLOCKER / CRITICAL（与 verdict 同口径）。 */
export function redlineSummary(state: ViewerState): RedlineSummary {
  const all = state.effective?.comments ?? []
  let blockers = 0, criticals = 0, risk = 0
  for (const c of all) {
    const pending = c.editorState === 'open' || c.editorState === 'stale'
    if (c.triage === 'risk') { if (pending) risk += 1; continue }
    if (!pending || c.triage !== 'error') continue
    if (c.severity === 'BLOCKER') blockers += 1
    else if (c.severity === 'CRITICAL') criticals += 1
  }
  return { blockers, criticals, veto: blockers > 0, risk }
}

/** 全书覆盖声明：左栏是否完整渲染了 bookmap 的全部块（绝不截断只看片段）。 */
export function coverageStatement(state: ViewerState): { blocks: number; chapters: number; chars: number; complete: boolean } {
  const blocks = state.bm?.blocks ?? []
  const chars = blocks.reduce((a, b) => a + (b.text ?? '').length, 0)
  return {
    blocks: blocks.length,
    chapters: (state.bm?.chapters ?? []).length,
    chars,
    complete: blocks.length > 0,
  }
}

// ---------------------------------------------------------------- v2.0 AUDIT-B：M-1 全文修改（真实 N 处）

/**
 * M-1：核心部位（封面 / 扉页 / 版权页 / 书脊 / 作者署名 / 书名）块识别。
 * 口径与 `src/compliance/rules.ts` 的 `isCoreComment` 同源：blockId 在 coreIds 或被 summary 命中。
 * 这里不经 `computeErrorRate` 的 coreIds（viewer 没有该入参），只在注释里复用同一正则。
 */
export function isCorePart(c: ReviewComment, coreBlockIds?: ReadonlySet<string> | readonly string[]): boolean {
  const set = coreBlockIds instanceof Set ? coreBlockIds : new Set(coreBlockIds ?? [])
  return isCoreComment(c, set)
}

/** 条目是否属「涉政 / 法规 / 重要讲话」类（K 包 / compliance 类：显式排除全文批量替换）。 */
function isSensitive(c: ReviewComment): boolean {
  if (c.origin === 'rule_k' || c.basis?.pack) return true
  if (c.category === 'compliance') return true
  if (c.triage === 'risk') return true
  return false
}

/** 可全文批量替换的键：同 ruleId + 同 old→new（原引文 exact + 替换文本）。 */
export function batchKeyOf(c: ReviewComment, coreBlockIds?: ReadonlySet<string> | readonly string[]): string | null {
  if (c.actionPolicy !== 'auto' || !c.suggestedEdit) return null
  if (isSensitive(c) || isCorePart(c, coreBlockIds)) return null
  const oldText = c.location?.book?.quoteSelector?.exact ?? ''
  return `${c.basis?.ruleId ?? c.category}::${oldText}→${c.suggestedEdit.text}`
}

export interface BatchGroup {
  key: string
  commentIds: string[]
  count: number
}

/**
 * M-1：按「同 ruleId + 同 old→new」在**当前未处理（open/stale）且 A 类带替换文本**的条目里分组统计。
 * 显式排除：版权页/书名页等核心部位、涉政/法规（rule_k / basis.pack / category=compliance / triage=risk）。
 * 返回的每个组只含「可批量条目」；组 count 就是真实 N（可替换处数）。
 */
export function batchGroups(
  comments: readonly ReviewComment[],
  coreBlockIds?: ReadonlySet<string> | readonly string[],
): Map<string, BatchGroup> {
  const coreSet = coreBlockIds instanceof Set ? coreBlockIds : new Set(coreBlockIds ?? [])
  const out = new Map<string, BatchGroup>()
  for (const c of comments) {
    if (c.editorState !== 'open' && c.editorState !== 'stale') continue
    const key = batchKeyOf(c, coreSet)
    if (!key) continue
    const g = out.get(key)
    if (g) { g.commentIds.push(c.commentId); g.count += 1 }
    else out.set(key, { key, commentIds: [c.commentId], count: 1 })
  }
  return out
}

/** 某条可批量条目所属组的全部 commentId（真实 N 处一起改）；不可批量 → 返回 []。 */
export function batchIdsFor(comments: readonly ReviewComment[], commentId: string): string[] {
  const c = comments.find(x => x.commentId === commentId)
  if (!c) return []
  const key = batchKeyOf(c)
  if (!key) return []
  return batchGroups(comments).get(key)?.commentIds ?? []
}

/** 该条可批量条目的真实「全文修改 (N处)」计数（N ≥ 1 才显示按钮）。 */
export function batchCountFor(comments: readonly ReviewComment[], commentId: string): number {
  return batchIdsFor(comments, commentId).length
}

// ---------------------------------------------------------------- v2.0 AUDIT-B：B-4② 撤销链

/**
 * B-4②：从 actions 末尾向前找「未被 undo 的最后一个动作」的 actionId（连续 Ctrl+Z 的撤销目标）。
 *
 * 口径：一条 action 被 undo 撤销后就不能再当撤销目标；undo 自身也不能当目标。
 * `batch_adopt` 被撤销时同 `batchId` 的整批动作都算已撤销（与 `store/effective.ts: resolveCancelled` 同口径）。
 */
export function lastUndoTarget(actions: readonly Pick<ActionRecord, 'actionId' | 'action' | 'targetActionId' | 'batchId'>[]): string | null {
  if (!Array.isArray(actions) || actions.length === 0) return null
  const cancelled = new Set<string>()
  for (const a of actions) {
    if (a.action !== 'undo') continue
    if (typeof a.targetActionId === 'string' && a.targetActionId) cancelled.add(a.targetActionId)
    if (a.batchId) {
      for (const x of actions) {
        if (x.action !== 'undo' && x.batchId === a.batchId) cancelled.add(x.actionId)
      }
    }
  }
  for (let i = actions.length - 1; i >= 0; i--) {
    const a = actions[i]!
    if (a.action === 'undo') continue
    if (cancelled.has(a.actionId)) continue
    return a.actionId
  }
  return null
}

// ---------------------------------------------------------------- v2.0 AUDIT-B：M-1 / 统计增量（局部更新）

export interface ViewerStats {
  handled: number
  open: number
  total: number
  risk: number
  blockers: number
  criticals: number
  veto: boolean
  errorRate: number
  errorCount: number
  threshold: number
  level: string
  /** 版面检查字数（差错率分母，= 全书 bookmap 块字符数） */
  chars: number
}

/** 顶栏统计（与 render.ts 首屏同源：counts + redlineSummary + computeErrorRate）。 */
export function viewerStats(state: ViewerState): ViewerStats {
  const all = state.effective?.comments ?? []
  const c = counts(state)
  const red = redlineSummary(state)
  const cov = coverageStatement(state)
  const rate = computeErrorRate({ comments: all, totalChars: cov.chars })
  return {
    handled: c.handled,
    open: c.open,
    total: c.total,
    risk: red.risk,
    blockers: red.blockers,
    criticals: red.criticals,
    veto: red.veto,
    errorRate: rate.perTenThousand,
    errorCount: rate.errorCount,
    threshold: rate.threshold,
    level: rate.level,
    chars: cov.chars,
  }
}

/** 顶栏文案（局部更新时前端直接写 textContent，与首屏渲染同一口径）。 */
export function statsTexts(s: ViewerStats): {
  counts: string
  redline: string
  errorrate: string
  coverage: string
  risk: string
} {
  return {
    counts: `已处理 ${s.handled} / 待处理 ${s.open} / 待核 ${s.risk}`,
    redline: `内容质量红线：${s.blockers > 0 ? `一票否决（BLOCKER ${s.blockers} 条未处理）` : '未触发'}` +
      `${s.criticals > 0 ? ` · CRITICAL ${s.criticals} 条未处理` : ''}`,
    errorrate: `CY/T 266 编校残余差错率：${s.errorRate}‱（合格线 ${s.threshold}‱ · ${s.level} · 计错 ${s.errorCount} 条 / 版面 ${s.chars} 字）`,
    coverage: '',
    risk: `待核 ${s.risk} 条（只进待核清单，不计入差错率）`,
  }
}

/** 左栏 mark 的状态 class（与 markStateClass 同口径，供前端局部更新）。 */
export function markClassOf(c: Pick<ReviewComment, 'editorState' | 'triage'>): string {
  return markStateClass(c)
}

/** 条目是否仍需显示 mark（未处理态）；已处理（adopted / dismissed / edited）→ false。 */
export function isPendingComment(c: Pick<ReviewComment, 'editorState'>): boolean {
  return c.editorState === 'open' || c.editorState === 'stale'
}

/** 两层正交状态（M-3）：判定（triage × severity）× 处置（editorState × confirmState）。 */
export function dualStateText(c: ReviewComment): {
  verdict: string
  disposition: string
  confirm: string
} {
  const verdict = `${editorLabel(c.severity)} · ${editorTriage(c.triage)}`
  let disposition = editorStateLabel(c.editorState)
  let confirm = ''
  if (c.actionPolicy === 'confirm' && c.confirmState) {
    confirm = c.confirmState === 'pending' ? '待确认' : c.confirmState === 'confirmed' ? '已确认' : '已否'
    disposition = `${disposition} · ${confirm}`
  }
  return { verdict, disposition, confirm }
}

// ---------------------------------------------------------------- v2.0 AUDIT-B：B-6 局部增量更新快照

/** 右栏单卡在局部更新时需要的字段（全部由服务端纯函数算出，前端不再自拼标签）。 */
export interface UiCommentState {
  id: string
  pending: boolean
  triage: string
  severity: string
  category: string
  chapter: string
  /** 「判定 × 处置」两层正交状态的显示文本（M-3） */
  verdictText: string
  disposeText: string
  confirmText: string
  /** 左栏 mark 状态 class（st-open / st-adopted / …） */
  markClass: string
  /** 该条所属可批量组的大小（真实 N；0 = 不可批量） */
  batchCount: number
  /** 该条可批量组的全部 commentId */
  batchIds: string[]
}

/** B-6：后端每次返回 action 结果时附带的「最新有效视图摘要」——前端据此局部更新，不重载整页。 */
export interface UiSnapshot {
  stats: ViewerStats
  countsText: string
  redlineText: string
  errorrateText: string
  riskText: string
  /** 顶栏「批量修改 (N)」按钮文案 */
  batchButtonText: string
  /** 当前所有可批量条目（A 类且非核心部位/非涉政） */
  batchIds: string[]
  /** B-4②：下一次 Ctrl+Z 的撤销目标（跳过 undo 与被撤销的动作） */
  lastActionId: string | null
  comments: UiCommentState[]
}

/** 生成局部更新快照（纯函数；render.ts 首屏 DATA 与 server.ts 每个 action 响应共用同一实现）。 */
export function uiSnapshot(state: ViewerState): UiSnapshot {
  const all = state.effective?.comments ?? []
  const stats = viewerStats(state)
  const texts = statsTexts(stats)
  const groups = batchGroups(all, state.coreBlockIds)
  const idsOf = new Map<string, string[]>()
  for (const g of groups.values()) for (const id of g.commentIds) idsOf.set(id, g.commentIds)
  const batchIds: string[] = []
  for (const g of groups.values()) for (const id of g.commentIds) if (!batchIds.includes(id)) batchIds.push(id)
  const comments: UiCommentState[] = all.map((c) => {
    const dual = dualStateText(c)
    return {
      id: c.commentId,
      pending: isPendingComment(c),
      triage: c.triage,
      severity: c.severity,
      category: c.category,
      chapter: c.location?.book?.chapterId ?? '',
      verdictText: dual.verdict,
      disposeText: dual.disposition,
      confirmText: dual.confirm,
      markClass: markStateClass(c),
      batchCount: (idsOf.get(c.commentId) ?? []).length,
      batchIds: idsOf.get(c.commentId) ?? [],
    }
  })
  const actions = Array.isArray(state.actions) ? state.actions : []
  return {
    stats,
    countsText: texts.counts,
    redlineText: texts.redline,
    errorrateText: texts.errorrate,
    riskText: texts.risk,
    batchButtonText: `批量修改 (${batchIds.length})`,
    batchIds,
    lastActionId: lastUndoTarget(actions),
    comments,
  }
}

// ---------------------------------------------------------------- v2.0 AUDIT-B：B-4① 编辑索引（可单测的纯函数）

/**
 * B-4①：由「改前块文本 → 改后块文本」计算 edit 动作的最小改动区间。
 *
 * 口径（与 app.ts 的 blur 监听同一算法，前端须逐字一致）：
 *  - p = 公共前缀长度；s = 公共后缀长度（不越过 p）；
 *  - es = p，ee = before.length − s（改前被替换区间）；
 *  - ne = after.length − s（改后新文本的结束偏移）；newText = after.slice(es, ne)；
 *  - after.charEnd 必须是 `es + newText.length`（= ne），不是 ee —— 这是 B-4① 的原 Bug 点。
 */
export function computeEditSpan(before: string, after: string): {
  es: number; ee: number; ne: number; newText: string
} {
  const o = String(before ?? ''), n = String(after ?? '')
  if (o === n) return { es: 0, ee: 0, ne: 0, newText: '' }
  let p = 0
  const m = Math.min(o.length, n.length)
  while (p < m && o[p] === n[p]) p++
  let s = 0
  while (s < m - p && o[o.length - 1 - s] === n[n.length - 1 - s]) s++
  const es = p
  const ee = o.length - s
  const ne = n.length - s
  return { es, ee, ne, newText: n.slice(es, ne) }
}

/**
 * B-4①：一次块内手改后，同块其它条目的新偏移（offsetsAfter）。
 * 与 app.ts 的前端算法同口径：改后文本中每条平移 delta = newText.length − (ee − es)；
 * 重叠 → 用 exact 在改后文本里重新找（找不到 → null = 锚点失效）。
 */
export function editOffsetsAfter(
  before: string, after: string,
  comments: readonly { id: string; blockId: string; start: number; end: number; exact?: string }[],
): Record<string, { blockId: string; charStart: number; charEnd: number } | null> {
  const { es, ee, newText } = computeEditSpan(before, after)
  const delta = newText.length - (ee - es)
  const out: Record<string, { blockId: string; charStart: number; charEnd: number } | null> = {}
  for (const c of comments) {
    if (c.start === null || c.end === null) continue
    if (ee <= c.start) out[c.id] = { blockId: c.blockId, charStart: c.start + delta, charEnd: c.end + delta }
    else if (es >= c.end) out[c.id] = { blockId: c.blockId, charStart: c.start, charEnd: c.end }
    else {
      const i = c.exact ? after.indexOf(c.exact, Math.max(0, c.start + delta)) : -1
      out[c.id] = i < 0 ? null : { blockId: c.blockId, charStart: i, charEnd: i + (c.exact ?? '').length }
    }
  }
  return out
}

// ---------------------------------------------------------------- 修订后文本（已采纳/已确认/手改的块）

export interface RevisedView {
  /** 块 id → 已应用修改后的文本（未变的块不在表里） */
  text: Record<string, string>
  /** commentId → 该条修改落进改后文本的锚点区间（用于左栏 mark 与两栏逐条对齐） */
  anchors: Record<string, { blockId: string; start: number; end: number }>
}

/**
 * 「修订后块文本 + 锚点」：把**已生效的修改**应用到原块文本。
 *
 * 两类来源（与 server.ts 的 computeRevisedBlocks 同源同口径）：
 *   A. **人工手改**（`state.actions` 里的 `edit` action）：`after` 是 EditSide 对象 {blockId,charStart,charEnd,text}。
 *      同 commentId 只认**最后一条未被 undo 的** edit（与 exportFromActions 一致）；
 *      无 commentId 的手改用 `a:blockId:start:end` 归组。→ 这些区间的锚点按 commentId 落进 anchors。
 *   B. **已采纳 / 已确认的 suggestedEdit**（editorState adopted 或 confirmState confirmed）：
 *      editorState === 'edited' **不走这里**——`edited` 只说明这条评论被手改过，
 *      手改文本在 edit action 的 after.text 里（A 已覆盖）。若把 edited 也按 suggestedEdit 套，
 *      「显示成建议文本，不是真实手改」的错就被犯。
 *
 * 应用顺序：同块多条**按 start 倒序**应用（从后往前改，偏移不漂移）；与已改区间重叠的跳过
 * （判定 `ed.end > lastStart`，与 computeRevisedBlocks 完全一致 —— 同输入两份文本必须相同）。
 * 纯函数、确定性；不改入参。
 */
export function revisedView(state: ViewerState): RevisedView {
  type Edit = { key: string; commentId: string | null; start: number; end: number; text: string }
  const byBlock = new Map<string, Edit[]>()

  // ── A. 人工手改（edit action）：只认最后一条未 undo 的 ──
  const undone = new Set<string>()
  for (const a of state.actions ?? []) {
    if (a.action === 'undo' && typeof a.targetActionId === 'string') undone.add(a.targetActionId)
  }
  const lastEditByKey = new Map<string, { commentId: string | null; blockId: string; start: number; end: number; text: string }>()
  for (const a of state.actions ?? []) {
    const ar = a as unknown as { action?: string; actionId?: string; commentId?: string; after?: { blockId?: string; charStart?: number; charEnd?: number; text?: string } | null }
    if (ar.action !== 'edit' || !ar.after) continue
    if (typeof ar.actionId === 'string' && undone.has(ar.actionId)) continue
    const af = ar.after
    if (!af || typeof af.blockId !== 'string' || typeof af.text !== 'string') continue
    if (typeof af.charStart !== 'number' || typeof af.charEnd !== 'number') continue
    const cid = typeof ar.commentId === 'string' && ar.commentId ? ar.commentId : null
    const key = cid ? `c:${cid}` : `a:${af.blockId}:${af.charStart}:${af.charEnd}`
    lastEditByKey.set(key, { commentId: cid, blockId: af.blockId, start: af.charStart, end: af.charEnd, text: af.text })
  }
  for (const [key, ed] of lastEditByKey) {
    const arr = byBlock.get(ed.blockId) ?? []
    arr.push({ key: key, commentId: ed.commentId, start: ed.start, end: ed.end, text: ed.text })
    byBlock.set(ed.blockId, arr)
  }

  // ── B. 已采纳 / 已确认的 suggestedEdit（**不含 edited** —— 手改已在 A 覆盖） ──
  for (const c of state.effective?.comments ?? []) {
    const adopted = c.editorState === 'adopted' || c.confirmState === 'confirmed'
    if (!adopted || !c.suggestedEdit) continue
    const loc = c.location?.work ?? c.location?.book
    if (!loc || typeof loc.blockId !== 'string') continue
    const start = typeof loc.charStart === 'number' ? loc.charStart : -1
    const end = typeof loc.charEnd === 'number' ? loc.charEnd : -1
    if (start < 0 || end < start) continue
    const text = c.suggestedEdit.kind === 'delete' ? '' : (typeof c.suggestedEdit.text === 'string' ? c.suggestedEdit.text : '')
    const arr = byBlock.get(loc.blockId) ?? []
    arr.push({ key: `c:${c.commentId}`, commentId: c.commentId, start, end, text })
    byBlock.set(loc.blockId, arr)
  }

  const text: Record<string, string> = {}
  const anchors: RevisedView['anchors'] = {}
  for (const blk of state.bm?.blocks ?? []) {
    const edits = byBlock.get(blk.blockId)
    if (!edits || edits.length === 0) continue
    const src = String(blk.text ?? '')
    // 倒序 + 与 computeRevisedBlocks 同口径（ed.end > lastStart → 跳过，说明与后一条区间重叠）
    const descending = edits.slice().sort((a, b) => b.start - a.start)
    let out = src
    let lastStart = src.length + 1
    let touched = false
    const applied: typeof descending = []
    for (const ed of descending) {
      if (ed.end > lastStart || ed.start < 0 || ed.end > src.length || ed.end < ed.start) continue
      out = out.slice(0, ed.start) + ed.text + out.slice(ed.end)
      lastStart = ed.start
      touched = true
      applied.push(ed)
    }
    if (!touched) continue
    text[blk.blockId] = out
    // 锚点：倒序应用**不改动更前面**的偏移 —— 所以每条被应用 edit 在 out 里的区间就是
    // 它被应用那一刻的 [ed.start, ed.start + ed.text.length)。（与 applied 同批次，天然一致）
    for (const ed of applied) {
      if (ed.commentId) anchors[ed.commentId] = { blockId: blk.blockId, start: ed.start, end: ed.start + ed.text.length }
    }
  }

  // ── C. 未处理条目（open / stale / risk）的锚点也要投影到「改后文本」上 ──
  // 否则：同块有一条 adopted（改长/改短了）以后，其它未处理条目的 book 坐标切 revised 文本会错位
  // （probe12：c1 adopt「做为→作为一名」后，c2「编辑」在 revised 文本 slice(4,6)=「名编」）。
  // 做法：对「文本被改过」的块，把未处理条目的 (book) 偏移按「已应用的 edits 的 delta 累计」映射过去。
  for (const blk of state.bm?.blocks ?? []) {
    const out = text[blk.blockId]
    if (typeof out !== 'string') continue                    // 这块没改 → 坐标一致，无需投影
    const src = String(blk.text ?? '')
    const edits = byBlock.get(blk.blockId) ?? []
    const desc = edits.slice().sort((a, b) => b.start - a.start)
    const appliedEdits: typeof desc = []
    let ls = src.length + 1
    for (const ed of desc) {
      if (ed.end > ls || ed.start < 0 || ed.end > src.length || ed.end < ed.start) continue
      appliedEdits.push(ed); ls = ed.start
    }
    const mapPos = (p: number): number => {
      // p 是 src 里的位置 → 映射到 out 里的位置：按升序累加 delta
      let delta = 0
      for (const ed of appliedEdits.slice().sort((a, b) => a.start - b.start)) {
        if (p <= ed.start) break
        if (p >= ed.end) delta += ed.text.length - (ed.end - ed.start)
        else return ed.start + delta + Math.min(ed.text.length, p - ed.start)  // 落在被改区间里
      }
      return p + delta
    }
    for (const c of state.effective?.comments ?? []) {
      if (anchors[c.commentId]) continue                      // 已处理条目已算过（A/B）
      const loc = c.location?.work ?? c.location?.book
      if (!loc || loc.blockId !== blk.blockId) continue
      const s0 = typeof loc.charStart === 'number' ? loc.charStart : -1
      const e0 = typeof loc.charEnd === 'number' ? loc.charEnd : -1
      if (s0 < 0 || e0 < s0) continue
      const ns = mapPos(s0), ne = mapPos(e0)
      anchors[c.commentId] = { blockId: blk.blockId, start: Math.max(0, Math.min(out.length, ns)), end: Math.max(0, Math.min(out.length, ne)) }
    }
  }
  return { text, anchors }
}

/** 兼容旧调用：只要「修订后块文本」表。 */
export function revisedBlockTexts(state: ViewerState): Record<string, string> {
  return revisedView(state).text
}
