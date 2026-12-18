/**
 * src/store/offsets.ts —— 手改（edit）后的偏移重算（v1.7 §8A.2「改后重定位」）。
 *
 * 口径：
 *  - 偏移一律是**块内 UTF-16 code unit 半开区间** [charStart, charEnd)，以块文本为准；
 *  - 编辑区间 [editStart, editEnd) 被替换为长度 newLen 的新文本 → 之后的内容整体平移 delta = newLen - (editEnd - editStart)；
 *  - 与编辑区间**重叠**的条目不能平移，须用 quoteSelector 在改后文本里回定位（locateQuote + hintStart）；
 *  - 定位失败 → 该条 `offsetsAfter[commentId] = null`（重放侧置 editorState='stale'），并计入 `stale`。
 */
import { locateQuote } from '../util/text.ts'

export interface OffsetComment {
  commentId: string
  blockId: string
  charStart: number
  charEnd: number
  quoteSelector: { exact: string; prefix: string; suffix: string }
}

export type OffsetAfter = { blockId: string; charStart: number; charEnd: number } | null

/**
 * 纯函数：一次块内编辑对某条目的平移量。
 *  - 编辑区间完全在该条**之前**（editEnd <= charStart）→ newLen - (editEnd - editStart)（负数=变短）；
 *  - 完全在**之后**（editStart >= charEnd）→ 0；
 *  - 重叠 → NaN（表示须用 quoteSelector 重定位）。
 */
export function shiftForEdit(charStart: number, charEnd: number, editStart: number, editEnd: number, newLen: number): number {
  if (editEnd <= charStart) return newLen - (editEnd - editStart)
  if (editStart >= charEnd) return 0
  return NaN
}

/** 块内一次编辑：把 [charStart, charEnd) 替换为 text（越界自动收口；纯函数，不抛错）。 */
export function applyEditToBlock(before: string, charStart: number, charEnd: number, text: string): string {
  const s = Math.max(0, Math.min(before.length, Math.floor(charStart)))
  const e = Math.max(s, Math.min(before.length, Math.floor(charEnd)))
  return before.slice(0, s) + text + before.slice(e)
}

/**
 * 重算一批条目在「块文本从 blockText 改为 afterText」之后的偏移。
 * `blockText` 与 `afterText` 必须是**同一次**块内编辑的前后文本（afterText = applyEditToBlock(...)）。
 * 返回：offsetsAfter（commentId → 新位置 | null）与 stale（定位失败的 commentId 列表，按输入顺序）。
 */
export function recomputeOffsets(
  blockText: string,
  afterText: string,
  comments: readonly OffsetComment[],
): { offsetsAfter: Record<string, OffsetAfter>; stale: string[] } {
  // 从前后文本推出编辑区间（两次扫描均相同则 delta=0，无编辑）
  let pre = 0
  const max = Math.min(blockText.length, afterText.length)
  while (pre < max && blockText[pre] === afterText[pre]) pre += 1
  let suf = 0
  while (suf < max - pre && blockText[blockText.length - 1 - suf] === afterText[afterText.length - 1 - suf]) suf += 1
  const editStart = pre
  const editEnd = blockText.length - suf
  const newLen = afterText.length - pre - suf
  const delta = newLen - (editEnd - editStart)

  const offsetsAfter: Record<string, OffsetAfter> = {}
  const stale: string[] = []
  for (const c of comments) {
    const shift = shiftForEdit(c.charStart, c.charEnd, editStart, editEnd, newLen)
    if (!Number.isNaN(shift)) {
      offsetsAfter[c.commentId] = { blockId: c.blockId, charStart: c.charStart + shift, charEnd: c.charEnd + shift }
      continue
    }
    const q = c.quoteSelector
    const hit = q && q.exact ? locateQuote(afterText, q.exact, q.prefix ?? '', q.suffix ?? '', c.charStart + delta) : null
    if (hit) offsetsAfter[c.commentId] = { blockId: c.blockId, charStart: hit.start, charEnd: hit.end }
    else {
      offsetsAfter[c.commentId] = null
      stale.push(c.commentId)
    }
  }
  return { offsetsAfter, stale }
}
