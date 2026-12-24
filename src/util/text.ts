/** Text helpers shared by anchors, rules, format. Offsets are UTF-16 code units over the raw block text. */
export function nfkc(s: string): string { return s.normalize('NFKC') }

/**
 * Map every NFKC-normalized code-unit index to the original UTF-16 span of the code point that produced it.
 * Because one original code point may expand to several normalized code units (ﬁ → fi, ㍱ → hPa), a normalized
 * match is only valid when it starts and ends on a code-point boundary of the original text.
 */
export function nfkcSpans(s: string): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = []
  let i = 0
  for (const ch of s) { // iterate code points
    const n = ch.normalize('NFKC')
    for (let k = 0; k < n.length; k++) spans.push({ start: i, end: i + ch.length })
    i += ch.length
  }
  return spans
}

/** Kept for compatibility: normalized index -> original UTF-16 start index (last entry = s.length). */
export function nfkcIndexMap(s: string): number[] {
  const map = nfkcSpans(s).map(x => x.start)
  map.push(s.length)
  return map
}

/** True when the string contains an unpaired UTF-16 surrogate (normalize would not be reversible). */
function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = s.charCodeAt(i + 1)
      if (!(n >= 0xdc00 && n <= 0xdfff)) return true
      i++
    } else if (c >= 0xdc00 && c <= 0xdfff) return true
  }
  return false
}

/** Enumerate every raw occurrence of `exact` in `hay`. */
function allOccurrences(hay: string, exact: string): number[] {
  const hits: number[] = []
  let from = 0
  for (;;) {
    const i = hay.indexOf(exact, from)
    if (i < 0) break
    hits.push(i)
    from = i + 1
  }
  return hits
}

/** Score a candidate hit by prefix/suffix agreement (used only to disambiguate among several occurrences). */
function contextScore(hay: string, start: number, end: number, prefix: string, suffix: string): number {
  let score = 0
  if (prefix && hay.slice(Math.max(0, start - prefix.length), start) === prefix) score += 2
  if (suffix && hay.slice(end, end + suffix.length) === suffix) score += 2
  return score
}

/** Pick the best of several candidate spans: prefix/suffix context wins, then hintStart proximity, then earliest. */
function pickBest(hay: string, spans: { start: number; end: number }[], prefix: string, suffix: string, hintStart: number): { start: number; end: number } {
  if (spans.length === 1) return spans[0]!
  if (prefix || suffix) {
    const scored = spans.map(sp => ({ sp, s: contextScore(hay, sp.start, sp.end, prefix, suffix) }))
    const best = Math.max(...scored.map(x => x.s))
    if (best > 0) {
      const top = scored.filter(x => x.s === best).map(x => x.sp)
      if (top.length === 1) return top[0]!
      return pickBest(hay, top, prefix, suffix, hintStart)
    }
  }
  if (hintStart >= 0) {
    let best = spans[0]!
    for (const h of spans) if (Math.abs(h.start - hintStart) < Math.abs(best.start - hintStart)) best = h
    return best
  }
  return spans[0]!
}

/**
 * Locate `exact` inside `hay`. Raw substring matches win; otherwise an NFKC-normalized search is used and the
 * match is mapped back to original offsets. Multiple hits are disambiguated by prefix/suffix context, then by
 * proximity to `hintStart`. Returns null when nothing matches (or the normalized match cannot be mapped to a
 * whole-code-point span of the original text).
 */
export function locateQuote(hay: string, exact: string, prefix = '', suffix = '', hintStart = -1): { start: number; end: number } | null {
  if (!exact) return null
  // 1. raw occurrences
  const raw = allOccurrences(hay, exact)
  if (raw.length > 0) {
    const spans = raw.map(i => ({ start: i, end: i + exact.length }))
    return pickBest(hay, spans, prefix, suffix, hintStart)
  }
  // 2. NFKC-normalized search mapped back to code-point-aligned original spans
  if (hasLoneSurrogate(hay)) return null // cannot normalize lone surrogates
  const nh = nfkc(hay), ne = nfkc(exact)
  if (!ne) return null
  const spans = nfkcSpans(hay)
  const hits: { start: number; end: number }[] = []
  let from = 0
  for (;;) {
    const j = nh.indexOf(ne, from)
    if (j < 0) break
    from = j + 1
    const a = spans[j], b = spans[j + ne.length - 1]
    if (!a || !b) continue
    // must start and end on code-point boundaries of the original text
    if (j > 0 && spans[j - 1]!.end !== a.start) continue
    const next = spans[j + ne.length]
    if (next && next.start === b.start) continue // match ends in the middle of an expanded code point
    const cand = { start: a.start, end: b.end }
    if (nfkc(hay.slice(cand.start, cand.end)) !== ne) continue
    hits.push(cand)
  }
  if (hits.length === 0) return null
  return pickBest(hay, hits, prefix, suffix, hintStart)
}

export function makeSelector(blockText: string, start: number, end: number, ctx = 24): { exact: string; prefix: string; suffix: string } {
  // never cut a surrogate pair in half: step over a lone low/high surrogate at the window edge
  let s = Math.max(0, start - ctx)
  let e = Math.min(blockText.length, end + ctx)
  if (s > 0 && s < blockText.length) {
    const c = blockText.charCodeAt(s)
    if (c >= 0xdc00 && c <= 0xdfff) s -= 1 // low surrogate at the start: include its high partner
  }
  if (e > 0 && e < blockText.length) {
    const c = blockText.charCodeAt(e - 1)
    if (c >= 0xd800 && c <= 0xdbff) e += 1 // high surrogate at the end: include its low partner
  }
  let prefix = blockText.slice(s, start)
  let suffix = blockText.slice(end, e)
  // if the range boundary itself splits a surrogate pair, keep the context well-formed by trimming
  if (prefix.length > 0) { const c = prefix.charCodeAt(prefix.length - 1); if (c >= 0xd800 && c <= 0xdbff) prefix = prefix.slice(0, -1) }
  if (suffix.length > 0) { const c = suffix.charCodeAt(0); if (c >= 0xdc00 && c <= 0xdfff) suffix = suffix.slice(1) }
  return { exact: blockText.slice(start, end), prefix, suffix }
}

/** Normalize for comparison (NFKC + collapse whitespace + trim). */
export function cmpKey(s: string): string { return nfkc(s).replace(/\s+/g, ' ').trim() }

export function countChars(s: string): number {
  let n = 0
  for (const _ of s) n++
  return n
}

/**
 * 确定性字符串比较（跨平台一致）：按 UTF-16 码元序，**不依赖系统 locale**。
 *
 * 为什么不用 `a.localeCompare(b)`：`localeCompare` 的缺省 collation 随 OS / 系统区域设置变化
 * （macOS·Linux 多为 en_US，Windows 多为 zh-CN），中文排序结果会不同 →
 * 同一输入在不同平台产出的「排序后产物」不一致（测试断言随机失败、文件 sha 漂移）。
 * 需要按语言规则排序的地方应显式写 `localeCompare(b, 'zh-Hans-CN')`；其余一律用本函数。
 */
export function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
