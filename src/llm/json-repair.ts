/**
 * src/llm/json-repair.ts —— 容错 JSON 抽取与修复（零依赖，纯函数）。
 *
 * 导出口径（CONTRACTS §5）：
 *   extractJson(text): unknown | null   只做「抽取 + 严格 JSON.parse」：
 *                                       整段 / ``` 围栏内 / 前后废话剥离（平衡括号扫描）。
 *   repairJson(text): string | null     抽取后做常见修复，返回一个可被 JSON.parse 的字符串：
 *                                       尾逗号、单引号串、未加引号的键、// 与 /* *\/ 注释、
 *                                       Python 字面量（True/False/None）、弯引号、截断补全（容错解析后重序列化）。
 *   追加（非契约必需）：parseJsonLoose(text)、jsonCandidates(text)、stripFences(text)。
 *
 * 边界：只修「语法形态」，不改语义与数值；找不到任何 JSON 候选返回 null（不抛）。
 * 修复走「容错解析 → JSON.stringify」：未闭合的字符串 / 括号 / 截到一半的成员会被补全或丢弃。
 */

export interface LooseParse { value: unknown; repaired: boolean }

function stripBom(s: string): string {
  return s.replace(/^\uFEFF/, '').replace(/^\u200B+/, '')
}

function isWs(c: string): boolean {
  return c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\u00a0' || c === '\u3000' || c === '\uFEFF' || c === '\u200B'
}

/** 取 ``` 围栏内的内容（含未闭合的围栏：取到文本末尾）。 */
export function stripFences(text: string): string[] {
  const out: string[] = []
  const re = /```[^\n`]*\r?\n?([\s\S]*?)```/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) out.push(m[1] ?? '')
  // 未闭合围栏（截断的输出）：把已闭合围栏挖掉后再找一次 ```
  const rest = text.replace(re, ' ')
  const open = /```[^\n`]*\r?\n?([\s\S]*)$/.exec(rest)
  if (open && (open[1] ?? '').trim() !== '') out.push(open[1] ?? '')
  return out
}

interface Balanced { text: string; end: number }

/** 从 start（'{' 或 '['）起做字符串感知的平衡括号扫描；不闭合返回 null。 */
function balancedAt(s: string, start: number): Balanced | null {
  const open = s[start]
  if (open !== '{' && open !== '[') return null
  let depth = 0
  let inStr: string | null = null
  let esc = false
  for (let i = start; i < s.length; i++) {
    const c = s[i]!
    if (inStr !== null) {
      if (esc) { esc = false; continue }
      if (c === '\\') { esc = true; continue }
      if (c === inStr) inStr = null
      continue
    }
    if (c === '"') { inStr = '"'; continue }
    if (c === '“') { inStr = '”'; continue }
    if (c === '\'' && (i === start || /[{,\[:]\s*$/.test(s.slice(Math.max(0, i - 8), i)))) { inStr = '\''; continue }
    if (c === '{' || c === '[') depth++
    else if (c === '}' || c === ']') {
      depth--
      if (depth <= 0) return { text: s.slice(start, i + 1), end: i + 1 }
    }
  }
  return null
}

/** 文本里所有平衡的 {...} / [...] 片段（按出现顺序）；不闭合的尾部片段也作为「截断候选」给出。 */
const SEP_BEFORE = new Set([':', '：', '=', ',', '，', ';', '；', '。', '、', '!', '！', '?', '？'])

function wsChar(c: string): boolean { return c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\u3000' }

/** 括号必须出现在「起头位置」：串首、空白之后或分隔符之后；句中（如 `见[1]`）不算。 */
function admissibleStart(s: string, i: number, open: string): boolean {
  if (i <= 0) return true
  const p = s[i - 1]!
  // 中文左引号 / 书名号 / 直角引号后也算起头（rev-b0-01b D-3：`答案：“{"a":1}”` 要能抽）
  if (wsChar(p) || SEP_BEFORE.has(p) || p === '`' || p === '"' || p === '(' || p === '（'
    || p === '“' || p === '‘' || p === '《' || p === '「' || p === '【') return true
  // 「答案{...}」这类中文紧贴对象也算起头；数组 `[` 不行（避免 见[1] / 文献[3] 误抽）
  return open === '{' && p.charCodeAt(0) > 0x2e7f
}

/** 内容像不像 JSON：'{' 后必须是 '"' / '\'' / '}' / 合法的裸键首字母（含 CJK 裸键）；'[' 后必须是合法值的起始。 */
function plausibleContent(s: string, i: number): boolean {
  const open = s[i]!
  let j = i + 1
  while (j < s.length && wsChar(s[j]!)) j++
  if (j >= s.length) return false
  const n = s[j]!
  if (open === '{') {
    if (n === '}' || n === '"' || n === "'" || n === '“' || n === '‘' || /[A-Za-z_$]/.test(n)) return true
    // rev-b0-01b R-2：CJK 裸键只认「`{` 后是 中文键 + `:` 或 `：`」形态（`{书名: "审读"}` 仍修）；
    // 纯 `{某个说法}`（无冒号）不是对象，是散文里的花括号，不得当 JSON（旧 lambda 会 tolerantParse 成 {}）。
    if (n.charCodeAt(0) > 0x2e7f) {
      let k = j
      while (k < s.length) {
        const ch = s[k]!
        if (ch === ':' || ch === '：') return true
        if (ch === '}' || ch === ',' || ch === ',' || ch === '\n' || ch === '\r' || ch === '。' || ch === '，') return false
        if (ch === ' ' || ch === '\t') { k++; continue }
        if (wsChar(ch) || ch.charCodeAt(0) > 0x2e7f || /[A-Za-z0-9_$]/.test(ch)) { k++; continue }
        return false
      }
      return false
    }
    return false
  }
  return n === ']' || n === '{' || n === '[' || n === '"' || n === "'" || n === '“' || n === '‘'
    || (n >= '0' && n <= '9') || n === '-' || n === '+' || n === '.' || n === 't' || n === 'f' || n === 'n'
}

/**
 * 顶层数组候选的校验（仅用于非围栏的原文扫描）。
 * rev-b0-01b D-3：`结果如下：[5]` / `[true]` / `[-1.5]` 这类「前面是空白/冒号/等号/分隔符」的
 * 合法 JSON 标量数组要放行（旧规则只看顶层逗号，把单元素标量数组误杀）：
 *   - 严格 JSON.parse 能过的数组（`[5]`、`[true]`、`[-1.5]`、`[1,2]`、`[{"a":1}]`）→ 合法；
 *   - 严格过不了时：要求含顶层逗号（多元素，容许尾逗号/单引号待 repair），或首元素是对象 / 数组；
 *   - `[严重]`、`[1-2]`、`[1, 2, 3` 之类非 JSON 内容仍拒绝。
 * R-1 回归修复：`try JSON.parse → true` 短路曾把 `见 [1]。`（空白后起头）也当数组。
 * 现在「纯标量数组」（元素全是 number/boolean/null）在非围栏原文扫描里还必须过上下文关：
 *   - `[` 之前的非空白字符是强分隔符 `:` `：` `=` `,`（如 `结果如下：[5]`、`结果=[3]`），或
 *   - `[` 前没有正文（串首）且 `]` 之后只剩空白 / 收尾引号（整段只有这个数组，如 `[true]`、`[-1.5]`）。
 * 否则视为引文标注（`见 [1]。`、`[1] 第3页…`、`参见文献 [3] 与图 [2-1]。`）拒绝。
 */
function arrayIsScalar(text: string): boolean {
  try {
    const v = JSON.parse(text) as unknown
    return Array.isArray(v) && v.every(e => e === null || typeof e !== 'object')
  } catch { return false }
}

const CLOSERS = new Set(['”', '’', '》', '」', '】', '"', "'", '`', ')', '）'])

/**
 * 纯标量数组的上下文关（R-1）：
 *   - `[` 前（跳过空白）若是非空白正文（CJK 等，如 `见 [1]`）→ 引文标注，拒绝；
 *   - `[` 前是强分隔符 `:` `：` `=` `,` 或没有前文（串首）→ 再看 `]` 之后：
 *     只剩空白 / 收尾引号 / 句号 → 放行；`]` 后还有正文（`[1] 第3页…`）→ 拒绝。
 */
function scalarArrayContextOk(s: string, start: number, end: number): boolean {
  // 1) 往左看（跳过空白）：有前文且不是强分隔符 → 拒绝
  let j = start - 1
  while (j >= 0 && wsChar(s[j]!)) j--
  if (j >= 0) {
    const p = s[j]!
    if (!(p === ':' || p === '：' || p === '=' || p === ',')) return false
  }
  // 2) 往右看（跳过空白）：只剩空白 / 收尾引号 / 句号 → 放行；还有正文 → 拒绝
  let k = end
  while (k < s.length && (wsChar(s[k]!) || CLOSERS.has(s[k]!) || s[k] === '。' || s[k] === '.')) k++
  return k >= s.length
}

function arrayLooksJson(text: string): boolean {
  const t = text.trim()
  if (t === '[]') return true
  try { JSON.parse(t); return true } catch { /* 继续走宽容判定 */ }
  let depth = 0
  let inStr: string | null = null
  let esc = false
  for (let i = 0; i < t.length; i++) {
    const c = t[i]!
    if (inStr !== null) {
      if (esc) { esc = false; continue }
      if (c === '\\') { esc = true; continue }
      if (c === inStr) inStr = null
      continue
    }
    if (c === '"') { inStr = '"'; continue }
    if (c === '{' || c === '[') { depth++; if (depth === 2) return true; continue }
    if (c === '}' || c === ']') { depth--; continue }
    if (c === ',' && depth === 1) return true
  }
  let j = 1
  while (j < t.length && wsChar(t[j]!)) j++
  const first = t[j]
  return first === '"' || first === '{' || first === '['
}

function bracketsIn(s: string, strictArrays: boolean): string[] {
  const out: string[] = []
  let i = 0
  while (i < s.length) {
    const c = s[i]!
    if (c === '{' || c === '[') {
      if (admissibleStart(s, i, c) && plausibleContent(s, i)) {
        const b = balancedAt(s, i)
        if (b) {
          if (strictArrays && c === '[') {
            const ok = arrayLooksJson(b.text) && (!arrayIsScalar(b.text) || scalarArrayContextOk(s, i, b.end))
            if (!ok) { i = b.end; continue }
          }
          out.push(b.text); i = b.end; continue
        }
        // 截断候选：只有 '[' 起头且「内容像数组」时才保留（避免把纯文本的 '[' 当截断 JSON）
        if (!(strictArrays && c === '[') || /^\[\s*(?:\{|\{|"|\[|\d+\s*,)/.test(s.slice(i, i + 16))) out.push(s.slice(i))
        break
      }
    }
    i++
  }
  return out
}

/** 候选 JSON 子串（按「最可能」顺序：整段 → 围栏内 → 平衡括号片段 → 截断尾部）。去重。 */
export function jsonCandidates(text: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const add = (raw: string): void => {
    const t = raw.trim()
    if (!t || seen.has(t)) return
    seen.add(t)
    out.push(t)
  }
  const clean = stripBom(text)
  add(clean)
  for (const f of stripFences(clean)) {
    add(f)
    for (const b of bracketsIn(f, false)) add(b)
  }
  for (const b of bracketsIn(clean, true)) add(b)
  return out
}

/** 围栏抽取 / 前后废话剥离 → 严格解析。失败返回 null。 */
export function extractJson(text: string): unknown | null {
  if (typeof text !== 'string' || text.trim() === '') return null
  for (const c of jsonCandidates(text)) {
    try { return JSON.parse(c) as unknown } catch { /* next candidate */ }
  }
  return null
}

// ------------------------------------------------------------------ tolerant parser

interface PState { s: string; i: number }

function pSkipWs(st: PState): void {
  const s = st.s
  for (;;) {
    while (st.i < s.length && isWs(s[st.i]!)) st.i++
    if (s.startsWith('//', st.i)) {
      const nl = s.indexOf('\n', st.i)
      st.i = nl < 0 ? s.length : nl + 1
      continue
    }
    if (s.startsWith('/*', st.i)) {
      const e = s.indexOf('*/', st.i + 2)
      st.i = e < 0 ? s.length : e + 2
      continue
    }
    break
  }
}

function pString(st: PState): string {
  const s = st.s
  const open = s[st.i]!
  const close = open === '“' ? '”' : open === '‘' ? '’' : open
  st.i++
  let out = ''
  while (st.i < s.length) {
    const c = s[st.i]!
    if (c === close) { st.i++; return out }
    if (c === '\\') {
      const n = s[st.i + 1]
      if (n === undefined) { st.i = s.length; return out }
      if (n === 'n') { out += '\n'; st.i += 2; continue }
      if (n === 't') { out += '\t'; st.i += 2; continue }
      if (n === 'r') { out += '\r'; st.i += 2; continue }
      if (n === 'b') { out += '\b'; st.i += 2; continue }
      if (n === 'f') { out += '\f'; st.i += 2; continue }
      if (n === 'u') {
        const hex = s.slice(st.i + 2, st.i + 6)
        if (/^[0-9a-fA-F]{4}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); st.i += 6 }
        else { out += 'u'; st.i += 2 }
        continue
      }
      out += n
      st.i += 2
      continue
    }
    out += c
    st.i++
  }
  return out
}

const NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/

function pWord(st: PState): unknown {
  const s = st.s
  const start = st.i
  while (st.i < s.length && !isWs(s[st.i]!) && !',:]}'.includes(s[st.i]!)) st.i++
  const w = s.slice(start, st.i)
  if (w === 'true' || w === 'True' || w === 'TRUE') return true
  if (w === 'false' || w === 'False' || w === 'FALSE') return false
  if (w === 'null' || w === 'None' || w === 'nil' || w === 'undefined' || w === 'NULL' || w === '') return null
  if (NUM_RE.test(w)) return Number(w)
  return w // 裸字符串（宽松）
}

function pValue(st: PState): unknown {
  pSkipWs(st)
  const s = st.s
  if (st.i >= s.length) return null
  const c = s[st.i]!
  if (c === '{') return pObject(st)
  if (c === '[') return pArray(st)
  if (c === '"' || c === "'" || c === '“' || c === '‘') return pString(st)
  if (c === '-' || c === '+' || (c >= '0' && c <= '9') || c === '.') {
    const m = NUM_RE.exec(s.slice(st.i, st.i + 64))
    if (m) {
      const n = Number(m[0])
      if (Number.isFinite(n)) { st.i += m[0].length; return n }
    }
  }
  return pWord(st)
}

function pObject(st: PState): Record<string, unknown> {
  const s = st.s
  const obj: Record<string, unknown> = {}
  st.i++ // '{'
  while (st.i < s.length) {
    const guard = st.i
    pSkipWs(st)
    if (st.i >= s.length) break
    const c = s[st.i]!
    if (c === '}') { st.i++; break }
    if (c === ',') { st.i++; continue }
    let key = ''
    if (c === '"' || c === "'" || c === '“' || c === '‘') key = pString(st)
    else {
      const ks = st.i
      while (st.i < s.length && !isWs(s[st.i]!) && s[st.i] !== ':' && s[st.i] !== '}' && s[st.i] !== ',') st.i++
      key = s.slice(ks, st.i)
    }
    pSkipWs(st)
    if (st.i < s.length && s[st.i] === ':') {
      st.i++
      pSkipWs(st)
      if (st.i >= s.length) { obj[key] = null; break }
      const nxt = s[st.i]!
      obj[key] = nxt === '}' || nxt === ',' ? null : pValue(st)
    }
    if (st.i === guard) st.i++ // 保证前进（畸形输入）
  }
  return obj
}

function pArray(st: PState): unknown[] {
  const s = st.s
  const arr: unknown[] = []
  st.i++ // '['
  while (st.i < s.length) {
    const guard = st.i
    pSkipWs(st)
    if (st.i >= s.length) break
    const c = s[st.i]!
    if (c === ']') { st.i++; break }
    if (c === ',') { st.i++; continue }
    arr.push(pValue(st))
    if (st.i === guard) st.i++
  }
  return arr
}

function tolerantParse(src: string): { value: unknown; end: number } {
  const st: PState = { s: src, i: 0 }
  pSkipWs(st)
  if (st.i >= src.length) return { value: undefined, end: st.i }
  const value = pValue(st)
  return { value, end: st.i }
}

/** tolerantParse 停止后，剩余文本是否只是空白 / 收尾引号 / 句号（= 整段就是这一个 JSON，不是「JSON + 散文」）。 */
function trailingOk(rest: string): boolean {
  const t = rest.trim()
  if (t === '') return true
  // 只允许收尾的引号/书名号/句号（如 `结果如下：[5]。`）
  let k = 0
  while (k < t.length && (CLOSERS.has(t[k]!) || t[k] === '。' || t[k] === '.' || wsChar(t[k]!))) k++
  return k >= t.length
}

/**
 * 常见 JSON 形态修复 → 返回可 JSON.parse 的字符串；不可修复返回 null。
 * 修复范围：围栏/废话剥离、尾逗号、单引号串、未加引号的键、注释、Python 字面量、弯引号、截断补全。
 */
export function repairJson(text: string): string | null {
  if (typeof text !== 'string' || text.trim() === '') return null
  const cands = jsonCandidates(text)
  // 1) 已经严格合法：原样返回（不重序列化，保住数字字面量 / 键序）
  for (const c of cands) {
    try { JSON.parse(c); return c } catch { /* next */ }
  }
  // 2) 容错解析 → 重序列化（未闭合的字符串/括号/半截成员被补全或丢弃）
  let fallback: string | null = null
  for (const c of cands) {
    if (c[0] !== '{' && c[0] !== '[') continue
    let parsed: { value: unknown; end: number }
    try { parsed = tolerantParse(c) } catch { continue }
    const v = parsed.value
    if (v === null || typeof v !== 'object') continue
    const empty = Array.isArray(v) ? v.length === 0 : Object.keys(v as Record<string, unknown>).length === 0
    const scalarArr = Array.isArray(v) && v.every(e => e === null || typeof e !== 'object')
    // rev-b0-01b R-1：容错解析只吃掉了开头一小段（`[1] 第3页…` 的 `[1]`、`{某} 其余散文`）→ 不是「整段 JSON」，拒绝
    // （只对「空对象 / 纯标量数组」这类最易误抽的结果设关；有内容的完整对象带后记仍照旧可修）
    if ((empty || scalarArr) && !trailingOk(c.slice(parsed.end))) continue
    // rev-b0-01b R-2：tolerantParse 只得到空对象、且源码里连冒号都没有 → 是散文花括号（`{某个说法}`），不是 JSON
    if (empty && !c.includes(':') && !c.includes('：')) continue
    let s: string
    try { s = JSON.stringify(v) } catch { continue }
    try { JSON.parse(s) } catch { continue }
    if (empty) { if (fallback === null) fallback = s; continue }
    return s
  }
  return fallback
}

/** 严格抽取失败后走 repairJson；仍失败返回 null。repaired=true 表示来自修复。 */
export function parseJsonLoose(text: string): LooseParse | null {
  if (typeof text !== 'string' || text.trim() === '') return null
  for (const c of jsonCandidates(text)) {
    try { return { value: JSON.parse(c) as unknown, repaired: false } } catch { /* next */ }
  }
  const r = repairJson(text)
  if (r === null) return null
  try { return { value: JSON.parse(r) as unknown, repaired: true } } catch { return null }
}
