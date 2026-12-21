/**
 * src/format/scan.ts —— 格式调整支线的全书扫描与计划生成（B5F）。
 *
 * 口径（v1.7 §8C）：
 *  - 判定全部委托给 scanWithFormatRule（同源 mechanical 规则）；本文件只做区间重叠、块类型、范围过滤等非规则判定。
 *  - scope 之外的块计入 coverage.totalBlocks 但不进 plan；excluded 块一律列进 unprocessed。
 *  - coverage.scannedBlocks = 实际进入规则扫描的块数（totalBlocks − unprocessed − scope 之外 − 空文本块）。
 *  - 与审校有效视图的冲突：open/stale/adopted 一致 → 去重（dedupOf），不一致 → 冲突跳过；
 *    dismissed 默认冲突跳过，opts.forceDismissed 非空时覆盖并留痕；edited 一律冲突跳过（不可 force）；
 *    rule_k + K 包覆盖 / ruleTag 'ref_llm' 覆盖 → needsReview（不可 force）。
 *  - 确定性：同输入两次 JSON.stringify 相同（无 Date.now、无随机数；requestedAt 由调用方给）。
 */
import type { BookBlock, BookMap, EffectiveDocument, ReviewComment } from '../contracts.ts'
import type { CompiledRequest } from './rules.ts'
import { scanWithFormatRule } from './rules.ts'
import { shortHash } from '../util/hash.ts'

// ---------------------------------------------------------------- 类型

export interface FormatPlanItem {
  fmtId: string
  ruleId: string
  requestId: string
  blockId: string
  charStart: number
  charEnd: number
  old: string
  new: string
  context: { before: string; after: string }
  status: 'planned'
  dedupOf?: string
  needsReview?: boolean
}

export interface FormatConflict {
  fmtId: string
  commentId: string
  formatNew: string
  reviewNew: string
  editorState: string
  forcedOverDismissed?: { commentId: string; reason: string }
  /** F-LITERAL-PAIR 命中 K 包区间：强制二次确认，任何 --force 不得覆盖。 */
  needsSecondConfirm?: boolean
  forceForbidden?: boolean
  reason?: string
}

export interface FormatNeedReview {
  fmtId: string
  blockId: string
  charStart: number
  charEnd: number
  reason: string
  commentId?: string
}

export interface FormatCoverage {
  /** bookmap 块数（恒等于 bm.blocks.length） */
  totalBlocks: number
  /** 实际进入规则扫描的块数（不含 unprocessed / scope 之外 / 空文本块） */
  scannedBlocks: number
  byRule: Record<string, number>
  unprocessed: { blockId: string; reason: string }[]
  scopeHit: number
  requestedAt: string
}

export interface FormatScanResult {
  plan: FormatPlanItem[]
  coverage: FormatCoverage
  conflicts: FormatConflict[]
  needsReview: FormatNeedReview[]
  unprocessed: { blockId: string; reason: string }[]
}

// ---------------------------------------------------------------- 判定辅助（纯比较运算）

/** 永远排除的块（文本框 / 域代码 / 已有修订区）。 */
const ALWAYS_EXCLUDED = ['textbox', 'field', 'revision']
/** 默认排除、opts.includeQuotes 才打开的块（引文块 / 古籍原文 / 代码块）。 */
const QUOTE_LIKE = ['quote', 'classic', 'code']

function isAlwaysExcluded(ex: BookBlock['excluded']): boolean {
  return ex !== undefined && ALWAYS_EXCLUDED.includes(ex)
}

function isQuoteLike(ex: BookBlock['excluded']): boolean {
  return ex !== undefined && QUOTE_LIKE.includes(ex)
}

function inScope(block: BookBlock, scope: CompiledRequest['scope']): boolean {
  if (scope.type === 'book') return true
  if (scope.type === 'chapters') return scope.chapterIds.includes(block.chapterId)
  return scope.blockIds.includes(block.blockId)
}

function overlaps(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd
}

function covers(c: ReviewComment, start: number, end: number): boolean {
  const loc = c.location?.book
  if (!loc) return false
  return loc.charStart <= start && end <= loc.charEnd
}

function fmtIdOf(requestId: string, ruleId: string, blockId: string, start: number, end: number, old: string, neu: string): string {
  return 'fmt-' + shortHash(`${requestId}|${ruleId}|${blockId}|${start}|${end}|${old}|${neu}`, 8)
}

interface Decision {
  kind: 'dedup' | 'conflict' | 'forced' | 'needsReview'
  comment: ReviewComment
  reviewNew: string
  reason: string
}

/** K 包 / ref_llm 覆盖 → needsReview（不可 force）。 */
function needsReviewOf(c: ReviewComment, start: number, end: number): string | null {
  if (!covers(c, start, end)) return null
  if (c.origin === 'rule_k' && c.basis?.pack) return `rule_k 条目 ${c.commentId} 依赖 K 包 ${c.basis.pack.packId}，须人工核对`
  if (c.ruleTag === 'ref_llm') return `题录含 llm 字段（${c.commentId}），须人工核对`
  return null
}

function decide(comment: ReviewComment, formatNew: string, forceReason: string): Decision {
  const reviewNew = comment.suggestedEdit?.text ?? ''
  const state = comment.editorState
  if (state === 'edited') return { kind: 'conflict', comment, reviewNew, reason: 'edited' }
  if (state === 'dismissed') {
    if (forceReason.length > 0) return { kind: 'forced', comment, reviewNew, reason: forceReason }
    return { kind: 'conflict', comment, reviewNew, reason: 'dismissed' }
  }
  // open / stale / adopted
  if (formatNew === reviewNew) return { kind: 'dedup', comment, reviewNew, reason: state }
  return { kind: 'conflict', comment, reviewNew, reason: state }
}

// ---------------------------------------------------------------- 主入口

export function scanBook(
  bm: BookMap,
  compiled: CompiledRequest,
  opts: { includeQuotes?: boolean; effective?: EffectiveDocument | null; forceDismissed?: string; requestedAt?: string } = {},
): FormatScanResult {
  const includeQuotes = opts.includeQuotes === true
  const forceReason = typeof opts.forceDismissed === 'string' ? opts.forceDismissed : ''
  const comments = opts.effective?.comments ?? []

  const commentsByBlock = new Map<string, ReviewComment[]>()
  for (const c of comments) {
    const blockId = c.location?.book?.blockId
    if (typeof blockId !== 'string') continue
    const list = commentsByBlock.get(blockId)
    if (list) list.push(c)
    else commentsByBlock.set(blockId, [c])
  }

  const unprocessed: { blockId: string; reason: string }[] = []
  const plan: FormatPlanItem[] = []
  const conflicts: FormatConflict[] = []
  const needsReview: FormatNeedReview[] = []
  const byRule: Record<string, number> = {}
  const seenFmtIds = new Set<string>()
  let scopeHit = 0

  const ordered: { item: FormatPlanItem; blockIndex: number }[] = []
  const blockOrder = new Map<string, number>()
  bm.blocks.forEach((b, i) => blockOrder.set(b.blockId, i))
  /** 实际进入规则扫描的块数（排除 unprocessed / scope 之外 / 空文本块） */
  let scanned = 0

  for (let blockIndex = 0; blockIndex < bm.blocks.length; blockIndex++) {
    const block = bm.blocks[blockIndex]!
    const ex = block.excluded
    if (ex !== undefined && (isAlwaysExcluded(ex) || (isQuoteLike(ex) && !includeQuotes))) {
      unprocessed.push({ blockId: block.blockId, reason: ex })
      continue
    }
    if (!inScope(block, compiled.scope)) continue
    if (block.text.length === 0) continue
    scanned++

    const blockComments = commentsByBlock.get(block.blockId) ?? []

    for (const rule of compiled.rules) {
      const hits = scanWithFormatRule(rule.ruleId, block.text, rule.params, { blockType: block.type })
      for (const hit of hits) {
        if (hit.new === hit.old) continue
        scopeHit++
        const fmtId = fmtIdOf(compiled.requestId, rule.ruleId, block.blockId, hit.charStart, hit.charEnd, hit.old, hit.new)
        if (seenFmtIds.has(fmtId)) continue
        seenFmtIds.add(fmtId)

        const item: FormatPlanItem = {
          fmtId,
          ruleId: rule.ruleId,
          requestId: compiled.requestId,
          blockId: block.blockId,
          charStart: hit.charStart,
          charEnd: hit.charEnd,
          old: hit.old,
          new: hit.new,
          context: hit.context,
          status: 'planned',
        }

        // 1) K 包 / ref_llm 覆盖优先（不可 force）
        let reviewReason: { reason: string; commentId: string } | null = null
        let packCovered = false
        for (const c of blockComments) {
          const r = needsReviewOf(c, hit.charStart, hit.charEnd)
          if (r !== null) {
            reviewReason = { reason: r, commentId: c.commentId }
            if (c.origin === 'rule_k' && c.basis?.pack) packCovered = true
            break
          }
        }
        if (reviewReason !== null) {
          if (rule.ruleId === 'F-LITERAL-PAIR' && packCovered) {
            conflicts.push({
              fmtId,
              commentId: reviewReason.commentId,
              formatNew: hit.new,
              reviewNew: '',
              editorState: 'open',
              needsSecondConfirm: true,
              forceForbidden: true,
              reason: 'F-LITERAL-PAIR 命中 K 包区间（涉政 / 讲话 / 法规 / 时政），须二次确认且不允许 --force',
            })
            continue
          }
          item.needsReview = true
          needsReview.push({
            fmtId,
            blockId: block.blockId,
            charStart: hit.charStart,
            charEnd: hit.charEnd,
            reason: reviewReason.reason,
            commentId: reviewReason.commentId,
          })
          ordered.push({ item, blockIndex })
          continue
        }

        // 2) 与审校条目的状态机
        let decision: Decision | null = null
        for (const c of blockComments) {
          const loc = c.location?.book
          if (!loc) continue
          const same = loc.charStart === hit.charStart && loc.charEnd === hit.charEnd
          if (!same && !overlaps(hit.charStart, hit.charEnd, loc.charStart, loc.charEnd)) continue
          decision = decide(c, hit.new, forceReason)
          break
        }

        if (decision === null) {
          ordered.push({ item, blockIndex })
          continue
        }

        if (decision.kind === 'dedup') {
          item.dedupOf = decision.comment.commentId
          ordered.push({ item, blockIndex })
          continue
        }

        const conflict: FormatConflict = {
          fmtId,
          commentId: decision.comment.commentId,
          formatNew: hit.new,
          reviewNew: decision.reviewNew,
          editorState: decision.comment.editorState,
        }
        if (decision.kind === 'forced') {
          conflict.forcedOverDismissed = { commentId: decision.comment.commentId, reason: decision.reason }
          ordered.push({ item, blockIndex })
        }
        conflicts.push(conflict)
      }
    }
  }

  // 排序：blockId 序 → charStart → charEnd → ruleId（blockId 序以书图顺序为准，id 字典序兜底）。
  ordered.sort(
    (a, b) =>
      (blockOrder.get(a.item.blockId) ?? 0) - (blockOrder.get(b.item.blockId) ?? 0) ||
      (a.item.blockId < b.item.blockId ? -1 : a.item.blockId > b.item.blockId ? 1 : 0) ||
      a.item.charStart - b.item.charStart ||
      a.item.charEnd - b.item.charEnd ||
      (a.item.ruleId < b.item.ruleId ? -1 : a.item.ruleId > b.item.ruleId ? 1 : 0),
  )
  for (const o of ordered) {
    plan.push(o.item)
    byRule[o.item.ruleId] = (byRule[o.item.ruleId] ?? 0) + 1
  }

  const coverage: FormatCoverage = {
    // totalBlocks 恒等于 bookmap 块数（§9.3「coverage 块数 == bookmap 块数」）；
    // scannedBlocks 是**实际进入规则扫描**的块数（= totalBlocks − unprocessed − scope 之外 − 空文本块）。
    totalBlocks: bm.blocks.length,
    scannedBlocks: scanned,
    byRule,
    unprocessed: unprocessed.map((u) => ({ ...u })),
    scopeHit,
    requestedAt: opts.requestedAt ?? '',
  }

  return {
    plan,
    coverage,
    conflicts,
    needsReview,
    unprocessed: unprocessed.map((u) => ({ ...u })),
  }
}
