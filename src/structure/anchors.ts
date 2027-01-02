/**
 * structure/anchors.ts —— 引文锚点回定位与 BookLocation 校验（B0-05）。
 *
 * 口径（docs/CONTRACTS.md §0/§2）：
 *  - 所有偏移为 UTF-16 code unit、半开区间 [charStart, charEnd)，相对块原文 block.text。
 *  - resolveQuote：原文（raw）命中优先（多命中按 hintStart / prefix / suffix 消歧），
 *    否则在 NFKC 规范化文本上回定位并把结果映射回原偏移；失配返回 null（不抛错——调用方据此记 unanchored）。
 *  - makeBookLocation：给定块内区间生成 BookLocation，quoteSelector 自动取 ±24 字上下文。
 *  - verifyLocation：块存在 && 区间合法 && slice === quoteSelector.exact && chapterId 一致。
 */
import type { BookBlock, BookLocation, BookMap, Chapter } from '../contracts.ts'
import { BrError } from '../util/errors.ts'
import { locateQuote, makeSelector, nfkc } from '../util/text.ts'

/** quoteSelector 上下文半径（字符数）。CONTRACTS §2：±24 字。 */
export const QUOTE_CONTEXT = 24

export interface QuoteHit {
  start: number
  end: number
}

/**
 * 在块文本中回定位一段引文。
 * 命中规则完全由 util/text.locateQuote 给出：raw indexOf 全部命中 → 有 hintStart 取最近 →
 * 多命中且有 prefix/suffix 时按上下文得分取最优；raw 无命中则 NFKC 规范化后查找并映射回原偏移。
 * 无命中（含 exact 为空串）返回 null。
 */
function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** D-100：仅折叠空白差异（[ \t\r\n]+ ↔ [ \t\r\n]+），严禁增删改任何非空白字符。 */
function locateWhitespaceFolded(blockText: string, exact: string, hintStart: number): QuoteHit | null {
  const tokens = exact.trim().split(/[ \t\r\n]+/).filter(Boolean)
  if (tokens.length < 2) return null
  if (tokens.join('').length < 2) return null
  const pattern = tokens.map(escapeRe).join('[ \\t\\r\\n]+')
  const re = new RegExp(pattern, 'g')
  const hits: QuoteHit[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(blockText)) !== null) {
    hits.push({ start: m.index, end: m.index + m[0].length })
  }
  if (hits.length === 0) return null
  if (hits.length === 1) return hits[0]!
  if (hintStart >= 0) {
    hits.sort((a, b) => Math.abs(a.start - hintStart) - Math.abs(b.start - hintStart))
    return hits[0]!
  }
  return null
}

export function resolveQuote(
  blockText: string,
  exact: string,
  prefix?: string,
  suffix?: string,
  hintStart?: number,
): QuoteHit | null {
  if (typeof blockText !== 'string' || typeof exact !== 'string' || exact.length === 0) return null
  const hint = typeof hintStart === 'number' && Number.isFinite(hintStart) ? hintStart : -1
  let hit = locateQuote(blockText, exact, prefix ?? '', suffix ?? '', hint)
  if (!hit && /[ \t\r\n]/.test(exact)) hit = locateWhitespaceFolded(blockText, exact, hint)
  if (!hit) return null
  // 防御：locateQuote 的结果必须落在块内且非空
  if (hit.start < 0 || hit.end > blockText.length || hit.end <= hit.start) return null
  // D-117（F-13）：命中边界不得切半代理对（emoji 等）——`'😀'.slice(0,1)` 这类单个代理码元 exact 不再被当作独立命中
  const splitsSurrogate = (idx: number): boolean => {
    if (idx <= 0 || idx >= blockText.length) return false
    const a = blockText.charCodeAt(idx - 1)
    const b = blockText.charCodeAt(idx)
    return a >= 0xd800 && a <= 0xdbff && b >= 0xdc00 && b <= 0xdfff
  }
  if (splitsSurrogate(hit.start) || splitsSurrogate(hit.end)) return null
  // NFKC / 空白折叠回定位的命中必须整码位对齐：原文 slice 等于 exact，或二者 NFKC 后相等
  const got = blockText.slice(hit.start, hit.end)
  if (got !== exact && nfkc(got) !== nfkc(exact) && got.replace(/[ \t\r\n]+/g, ' ') !== exact.replace(/[ \t\r\n]+/g, ' ')) return null
  return { start: hit.start, end: hit.end }
}

/** 按 blockId 取块（不存在返回 undefined）。O(n) 线性扫描，块数量级为千，够用。 */
export function blockById(bm: BookMap, id: string): BookBlock | undefined {
  if (!bm || typeof id !== 'string' || !Array.isArray(bm.blocks)) return undefined
  for (const b of bm.blocks) if (b && typeof b === 'object' && b.blockId === id) return b
  return undefined
}

/** 取块所属章（块不存在返回 undefined）。 */
export function chapterOfBlock(bm: BookMap, blockId: string): Chapter | undefined {
  const block = blockById(bm, blockId)
  if (!block) return undefined
  if (!Array.isArray(bm.chapters)) return undefined
  for (const c of bm.chapters) if (c && typeof c === 'object' && c.chapterId === block.chapterId) return c
  return undefined
}

/**
 * 由块内区间生成 BookLocation（quoteSelector 自动取 ±24 字上下文）。
 * 块不存在抛 BrError('ANCHOR_BLOCK_NOT_FOUND')；区间非法（非整数 / 越界 / 空区间）抛 BrError('ANCHOR_RANGE_INVALID')。
 * 确定性：同 bm + 参数两次调用逐字段相同。
 */
export function makeBookLocation(bm: BookMap, blockId: string, start: number, end: number): BookLocation {
  const block = blockById(bm, blockId)
  if (!block) {
    throw new BrError('ANCHOR_BLOCK_NOT_FOUND', `block not found: ${blockId}`)
  }
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end > block.text.length ||
    end <= start ||
    splitsSurrogate(block.text, start, end)
  ) {
    throw new BrError(
      'ANCHOR_RANGE_INVALID',
      `invalid range [${start}, ${end}) for block ${blockId} (length ${block.text.length})`,
    )
  }
  return {
    chapterId: block.chapterId,
    blockId: block.blockId,
    charStart: start,
    charEnd: end,
    quoteSelector: makeSelector(block.text, start, end, QUOTE_CONTEXT),
  }
}

function splitsSurrogate(text: string, start: number, end: number): boolean {
  for (const b of [start, end]) {
    if (b > 0 && b < text.length) {
      const c = text.charCodeAt(b)
      if (c >= 0xdc00 && c <= 0xdfff) return true
    }
  }
  return false
}

/**
 * 校验 BookLocation 是否在当前 BookMap 上仍成立（纯判定，不抛错）：
 *  - 块存在；
 *  - chapterId 与块所属章一致；
 *  - 区间为整数且 0 ≤ charStart < charEnd ≤ block.text.length；
 *  - block.text.slice(charStart, charEnd) === loc.quoteSelector.exact（且 exact 非空）。
 */
export function verifyLocation(bm: BookMap, loc: BookLocation): boolean {
  if (!bm || !loc || typeof loc !== 'object') return false
  const block = blockById(bm, loc.blockId)
  if (!block || typeof block.text !== 'string') return false
  if (loc.chapterId !== block.chapterId) return false
  const { charStart: s, charEnd: e } = loc
  if (!Number.isInteger(s) || !Number.isInteger(e)) return false
  if (s < 0 || e > block.text.length || e <= s) return false
  const sel = loc.quoteSelector
  if (!sel || typeof sel.exact !== 'string' || sel.exact.length === 0) return false
  return block.text.slice(s, e) === sel.exact
}
