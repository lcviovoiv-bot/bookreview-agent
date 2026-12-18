/** Text helpers shared by anchors, rules, format. Offsets are UTF-16 code units over the raw block text. */
export function nfkc(s: string): string { return s.normalize('NFKC') }

/** Build a map from NFKC-normalized index -> original index (best effort character-wise). */
export function nfkcIndexMap(s: string): number[] {
  const map: number[] = []
  let i = 0
  for (const ch of s) { // iterate code points
    const n = ch.normalize('NFKC')
    for (let k = 0; k < n.length; k++) map.push(i)
    i += ch.length
  }
  map.push(s.length)
  return map
}

export function locateQuote(hay: string, exact: string, prefix = '', suffix = '', hintStart = -1): { start: number; end: number } | null {
  if (!exact) return null
  // 1. exact raw search nearest to hintStart
  const hits: number[] = []
  let from = 0
  for (;;) {
    const i = hay.indexOf(exact, from)
    if (i < 0) break
    hits.push(i); from = i + 1
  }
  if (hits.length > 0) {
    let best = hits[0]!
    if (hintStart >= 0) for (const h of hits) if (Math.abs(h - hintStart) < Math.abs(best - hintStart)) best = h
    if (hits.length > 1 && (prefix || suffix)) {
      const score = (h: number) => (prefix && hay.slice(Math.max(0, h - prefix.length), h) === prefix ? 2 : 0) + (suffix && hay.slice(h + exact.length, h + exact.length + suffix.length) === suffix ? 2 : 0)
      best = hits.slice().sort((a, b) => score(b) - score(a))[0]!
    }
    return { start: best, end: best + exact.length }
  }
  // 2. NFKC-normalized search then map back
  const nh = nfkc(hay), ne = nfkc(exact)
  const j = nh.indexOf(ne)
  if (j >= 0) {
    const map = nfkcIndexMap(hay)
    const s = map[j] ?? 0
    const e = map[j + ne.length] ?? hay.length
    return { start: s, end: e }
  }
  return null
}

export function makeSelector(blockText: string, start: number, end: number, ctx = 24): { exact: string; prefix: string; suffix: string } {
  return { exact: blockText.slice(start, end), prefix: blockText.slice(Math.max(0, start - ctx), start), suffix: blockText.slice(end, end + ctx) }
}

/** Normalize for comparison (NFKC + collapse whitespace + trim). */
export function cmpKey(s: string): string { return nfkc(s).replace(/\s+/g, ' ').trim() }

export function countChars(s: string): number {
  let n = 0
  for (const _ of s) n++
  return n
}
