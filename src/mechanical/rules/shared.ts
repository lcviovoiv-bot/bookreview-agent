/**
 * src/mechanical/rules/shared.ts —— 规则实现共用的小工具（纯函数，零依赖）。
 *
 * 约定：所有偏移为块内 UTF-16 code unit、半开区间 [charStart, charEnd)，old === text.slice(start, end)。
 * 「受保护区」= URL / 邮箱 / 行内代码（反引号）/ DOI —— 规则不进去改字。
 */
import type { Confidence, RuleHit, Severity, Triage } from '../types.ts'

export interface Span {
  start: number
  end: number
}

/** 受保护区候选模式（按顺序扫描、合并重叠）。 */
const PROTECTED_PATTERNS: RegExp[] = [
  /```[\s\S]*?```/g,
  /https?:\/\/[^\s<>"'，。；：、）】》]+/g,
  /ftp:\/\/[^\s<>"']+/g,
  /www\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+[^\s<>"']*/g,
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g,
  /`[^`\n]*`/g,
  /10\.\d{4,9}\/[^\s<>"']+/g,
]

/** 文献类型标识（[M] [J] [EB/OL] …）。 */
export const REF_TYPE_RE = /\[(?:M|J|D|C|N|R|S|G|Z|A|P|EB|DB|CP)(?:\/[A-Z]{2})?\]/

/**
 * 题录行（GB/T 7714 参考文献条目）：以 `[n]` 开头且含文献类型标识。
 * R-PUNCT-WIDTH / R-NUM-THOUSAND 等「散文体例」规则对题录行应跳过（交给 R-REF-GBT7714）。
 */
export function isReferenceLine(line: string): boolean {
  return /^\s*\[\d+\]/.test(line) && REF_TYPE_RE.test(line)
}

/** 文本中所有题录行（`^\s*\[\d+\]` + 含 `[M]/[J]/…` 标识，严格形态）的区间（升序、互不重叠）。 */
export function referenceLineSpans(text: string): Span[] {
  const out: Span[] = []
  let off = 0
  for (const line of text.split('\n')) {
    if (isReferenceLine(line)) out.push({ start: off, end: off + line.length })
    off += line.length + 1
  }
  return out
}

/**
 * 宽松题录行：含 `[M].` / `[J].` 著录形态（文献类型标识后紧跟句点）且行内有 19xx/20xx 年份
 * （如「参考文献：张三. 题名[M]. 北京: 出版社, 2021.」「张三，李四. 题名[J]. 期刊, 2021, 66(3): 45-53.」
 * 这类不带 `[n]` 序号的题录行）。只用于「这类行上的 . : , 是著录标点，不能按散文全角化 / 千分位化」。
 */
/** 文献类型标识后紧跟句点：`[M].` / `[J].`（题录著录形态，散文里的「[M] 的适用性」不算）。 */
const REF_TYPE_DOT_RE = /\[(?:M|J|D|C|N|R|S|G|Z|A|P|EB|DB|CP)(?:\/[A-Z]{2})?\]\s*[.．。]/

export function looseRefLineSpans(text: string): Span[] {
  const out: Span[] = []
  let off = 0
  for (const line of text.split('\n')) {
    // Q2：只要「[M]. 形态 + 行尾年份」即算无序号题录行；不再排除中文逗号（多作者题录
    //     「张三，李四. 题名[M]. 北京: 出版社, 2021.」必须被识别）。散文里的「[M] 的适用性」
    //     不满足 REF_TYPE_DOT_RE（[M] 后无句点），不会误判。
    // 年份可在行尾（专著 …2021.）也可在中间（期刊 …, 2021, 66(3): 45-53.）
    const isLooseRef = REF_TYPE_DOT_RE.test(line) && /(?:19|20)\d{2}/.test(line)
    if (isReferenceLine(line) || isLooseRef) {
      out.push({ start: off, end: off + line.length })
    }
    off += line.length + 1
  }
  return out
}

/** 索引 i 是否落在这些区间之一。 */
export function inAnySpan(spans: Span[], i: number): boolean {
  for (const s of spans) {
    if (i < s.start) return false
    if (i < s.end) return true
  }
  return false
}

/** markdown 表格分隔行 / 水平线：`| --- | --- | --- |` 或 `---`。R-DASH 应跳过。 */
export function isMdTableSeparator(line: string): boolean {
  const t = line.trim()
  if (!t.includes('-')) return false
  return /^\|?[\s:|-]+\|?$/.test(t)
}

/** 整块是 JSON 字面量（{ ... } 或 [ ... ]，含 "key": 结构）→ 视为代码/数据块，整块保护。 */
export function looksLikeJsonBlock(text: string): boolean {
  const t = text.trim()
  if (t.length < 2) return false
  if (!((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']')))) return false
  return /"[^"\n]*"\s*:/.test(t) || /^\[\s*"/.test(t)
}

/** 合并后的受保护区（升序、互不重叠）。 */
export function protectedSpans(text: string): Span[] {
  // 整块 JSON（txt 形态没有 ``` 围栏，代码块保护在这里兜底）
  if (looksLikeJsonBlock(text)) return [{ start: 0, end: text.length }]
  const raw: Span[] = []
  for (const re of PROTECTED_PATTERNS) {
    re.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex++
        continue
      }
      raw.push({ start: m.index, end: m.index + m[0].length })
    }
  }
  if (raw.length === 0) return []
  raw.sort((a, b) => a.start - b.start || b.end - a.end)
  const merged: Span[] = [raw[0]!]
  for (let i = 1; i < raw.length; i++) {
    const cur = raw[i]!
    const last = merged[merged.length - 1]!
    if (cur.start <= last.end) last.end = Math.max(last.end, cur.end)
    else merged.push({ start: cur.start, end: cur.end })
  }
  return merged
}

/** 索引 idx 是否落在任一受保护区内（spans 已升序，线性扫描够用）。 */
export function inSpans(spans: Span[], idx: number): boolean {
  for (const s of spans) {
    if (idx < s.start) return false
    if (idx < s.end) return true
  }
  return false
}

/** [start, end) 是否与任一受保护区相交。 */
export function rangeTouchesSpans(spans: Span[], start: number, end: number): boolean {
  for (const s of spans) {
    if (s.end <= start) continue
    if (s.start >= end) break
    return true
  }
  return false
}

// ---------------------------------------------------------------- 字符分类

export function isCjk(ch: string | undefined): boolean {
  if (!ch) return false
  const c = ch.codePointAt(0)!
  return (
    (c >= 0x3400 && c <= 0x4dbf) ||
    (c >= 0x4e00 && c <= 0x9fff) ||
    (c >= 0xf900 && c <= 0xfaff) ||
    (c >= 0x20000 && c <= 0x2ebef) ||
    (c >= 0x30000 && c <= 0x3134f)
  )
}

export function isCjkPunct(ch: string | undefined): boolean {
  if (!ch) return false
  const c = ch.codePointAt(0)!
  if (c >= 0x3000 && c <= 0x303f) return true
  if (c >= 0xff01 && c <= 0xff0f) return true
  if (c >= 0xff1a && c <= 0xff20) return true
  if (c >= 0xff3b && c <= 0xff40) return true
  if (c >= 0xff5b && c <= 0xff65) return true
  return c === 0x2018 || c === 0x2019 || c === 0x201c || c === 0x201d || c === 0x2014 || c === 0x2013 || c === 0x2026 || c === 0x00b7
}

/** 中文语境字符：汉字或中文/全角标点。 */
export function isChinese(ch: string | undefined): boolean {
  return isCjk(ch) || isCjkPunct(ch)
}

export function isAsciiLetter(ch: string | undefined): boolean {
  if (!ch) return false
  const c = ch.charCodeAt(0)
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122)
}

export function isDigit(ch: string | undefined): boolean {
  if (!ch) return false
  const c = ch.charCodeAt(0)
  return c >= 48 && c <= 57
}

export function isAsciiAlnum(ch: string | undefined): boolean {
  return isAsciiLetter(ch) || isDigit(ch)
}

export function isWhitespace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\u00a0' || ch === '\u3000'
}

/** 从 i 往左找第一个非空白字符（原样返回，不做归一）。 */
export function prevNonSpace(text: string, i: number): string | undefined {
  for (let j = i - 1; j >= 0; j--) {
    if (!isWhitespace(text[j])) return text[j]
  }
  return undefined
}

/** 从 i 往右找第一个非空白字符。 */
export function nextNonSpace(text: string, i: number): string | undefined {
  for (let j = i + 1; j < text.length; j++) {
    if (!isWhitespace(text[j])) return text[j]
  }
  return undefined
}

export function hasCjk(s: string): boolean {
  for (const ch of s) if (isCjk(ch)) return true
  return false
}

// ---------------------------------------------------------------- RuleHit 构造

export interface HitDefaults {
  severity?: Severity
  triage?: Triage
  confidence?: Confidence
  ruleTag?: string
  detail?: Record<string, unknown>
}

/**
 * 构造一条 RuleHit：old 一律由 text.slice(start, end) 得出（保证不变量），
 * 并填上该规则的默认 severity / triage / confidence。
 */
export function mkHit(
  ruleId: string,
  text: string,
  start: number,
  end: number,
  newText: string,
  message: string,
  category: string,
  defaults: HitDefaults = {},
): RuleHit {
  const out: RuleHit = {
    ruleId,
    charStart: start,
    charEnd: end,
    old: text.slice(start, end),
    newText,
    message,
    category,
    confidence: defaults.confidence ?? 'certain',
  }
  if (defaults.severity !== undefined) out.severity = defaults.severity
  if (defaults.triage !== undefined) out.triage = defaults.triage
  if (defaults.ruleTag !== undefined) out.ruleTag = defaults.ruleTag
  if (defaults.detail !== undefined) out.detail = defaults.detail
  return out
}

/**
 * 统一收尾：按 charStart 升序（同起点长者优先），丢弃与已接受命中重叠的项。
 * 另做两重防御：空区间丢弃（除非 newText 非空，即插入型）；old 与 slice 不一致直接丢弃（不该发生）。
 */
export function finalizeHits(text: string, hits: RuleHit[]): RuleHit[] {
  const sorted = hits
    .filter((h) => h.charEnd > h.charStart && h.charEnd <= text.length && h.charStart >= 0)
    .sort((a, b) => a.charStart - b.charStart || b.charEnd - a.charEnd)
  const out: RuleHit[] = []
  let lastEnd = -1
  for (const h of sorted) {
    if (h.charStart < lastEnd) continue
    if (h.old !== text.slice(h.charStart, h.charEnd)) continue
    out.push(h)
    lastEnd = h.charEnd
  }
  return out
}

/** 把命中按从右到左应用回文本（测试与幂等验证用；重叠命中已由 finalizeHits 排除）。 */
export function applyRuleHits(text: string, hits: RuleHit[]): string {
  const sorted = hits.slice().sort((a, b) => b.charStart - a.charStart || b.charEnd - a.charEnd)
  let out = text
  for (const h of sorted) {
    out = out.slice(0, h.charStart) + h.newText + out.slice(h.charEnd)
  }
  return out
}

export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// ---------------------------------------------------------------- 参数读取

export function paramString(params: Record<string, unknown> | undefined, key: string): string | undefined {
  if (!params) return undefined
  const v = params[key]
  return typeof v === 'string' ? v : undefined
}

/** 升序合并重叠 span。 */
export function mergeSpans(spans: Span[]): Span[] {
  if (spans.length === 0) return []
  const sorted = spans.slice().sort((a, b) => a.start - b.start || b.end - a.end)
  const out: Span[] = [{ start: sorted[0]!.start, end: sorted[0]!.end }]
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i]!
    const last = out[out.length - 1]!
    if (cur.start <= last.end) last.end = Math.max(last.end, cur.end)
    else out.push({ start: cur.start, end: cur.end })
  }
  return out
}

/**
 * 通用 params.exclude：字符串数组，按字面（非正则）在 text 中查找；
 * 与任一出现区间相交的命中一律丢弃（供 format 的 exclude[] 与审校白名单复用）。
 */
export function applyExcludes(text: string, hits: RuleHit[], params: Record<string, unknown> | undefined): RuleHit[] {
  const ex = paramStringArray(params, 'exclude')
  if (!ex || ex.length === 0) return hits
  const spans: Span[] = []
  for (const lit of ex) {
    if (!lit) continue
    let from = 0
    for (;;) {
      const i = text.indexOf(lit, from)
      if (i < 0) break
      spans.push({ start: i, end: i + lit.length })
      from = i + 1
    }
  }
  if (spans.length === 0) return hits
  const merged = mergeSpans(spans)
  return hits.filter((h) => !rangeTouchesSpans(merged, h.charStart, h.charEnd))
}

export function paramStringArray(params: Record<string, unknown> | undefined, key: string): string[] | undefined {
  if (!params) return undefined
  const v = params[key]
  if (!Array.isArray(v)) return undefined
  return v.filter((x): x is string => typeof x === 'string')
}
