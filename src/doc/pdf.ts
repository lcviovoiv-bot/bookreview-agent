/**
 * src/doc/pdf.ts —— PDF 文本层抽取（B0-02）。
 *
 * 口径（docs/CONTRACTS.md §1）：「仅文本层可用时抽取；否则返回 scanned 标记不抛」。
 * 本机无 pdftotext / pypdf，所以这里用零依赖的最小 PDF 文本层抽取：
 *  - 逐对象扫 stream（FlateDecode → node:zlib inflate），跳过图片 XObject 与加密文档（/Encrypt）；
 *  - 内容流里解析 BT..ET 文本对象：Tj / TJ / ' / " 字符串输出；Td / TD / T* / Tm 视为换行；
 *  - 字节 → Unicode：CP1252 回退；若文档带 ToUnicode CMap（beginbfchar / beginbfrange）则优先用 CMap
 *    （2 字节码空间按双字节解，1 字节按单字节解）；
 *  - 抽出的文本行 → 块：`第X章` / `Chapter N` 行 → heading（level 1），`第X节` → heading（level 2），
 *    其余按句末标点 / 空行分段落（paragraph）；无法判断时逐行成段。
 *  - 抽不到任何文本（扫描件 / 只有图片 / 加密 / 畸形）→ blocks=[]，scanned=true，**不抛**。
 *  - 页数 = 原始字节里 `/Type /Page`（非 /Pages）计数（取不到时用文本流数）；scannedPages = 页数 − 有文本页数。
 *  - 文本出现 U+FFFD → fontDamage=true。
 */
import { inflateRawSync, inflateSync } from 'node:zlib'
import { BrError } from '../util/errors.ts'
import { parseTxtText, txtChapterLevel } from './txt.ts'
import type { DocParseResult, RawBlock } from './types.ts'

// ---------------------------------------------------------------- 字节 → 文本（CP1252 回退）

const CP1252_HIGH: Record<number, string> = {
  0x80: '\u20AC', 0x82: '\u201A', 0x83: '\u0192', 0x84: '\u201E', 0x85: '\u2026', 0x86: '\u2020', 0x87: '\u2021',
  0x88: '\u02C6', 0x89: '\u2030', 0x8A: '\u0160', 0x8B: '\u2039', 0x8C: '\u0152', 0x8E: '\u017D',
  0x91: '\u2018', 0x92: '\u2019', 0x93: '\u201C', 0x94: '\u201D', 0x95: '\u2022', 0x96: '\u2013', 0x97: '\u2014',
  0x98: '\u02DC', 0x99: '\u2122', 0x9A: '\u0161', 0x9B: '\u203A', 0x9C: '\u0153', 0x9E: '\u017E', 0x9F: '\u0178',
}

function cp1252(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!
    if (b >= 0x80 && b <= 0x9f) s += CP1252_HIGH[b] ?? String.fromCharCode(b)
    else s += String.fromCharCode(b)
  }
  return s
}

// ---------------------------------------------------------------- ToUnicode CMap

export interface CMap {
  twoByte: boolean
  map: Map<number, string>
}

function hexToInt(h: string): number {
  const v = parseInt(h.replace(/[^0-9a-fA-F]/g, ''), 16)
  return Number.isFinite(v) ? v : -1
}

function utf16HexToString(h: string): string {
  const clean = h.replace(/[^0-9a-fA-F]/g, '')
  let s = ''
  for (let i = 0; i + 4 <= clean.length; i += 4) s += String.fromCharCode(parseInt(clean.slice(i, i + 4), 16))
  if (clean.length === 2) s += String.fromCharCode(parseInt(clean, 16))
  return s
}

/** 从解压后的流文本里扫所有 ToUnicode CMap 定义（beginbfchar / beginbfrange）。 */
export function parseCMaps(text: string): CMap[] {
  const cmaps: CMap[] = []
  const idx = text.indexOf('begincodespacerange')
  const region = idx >= 0 ? text.slice(idx) : text
  const span = region.slice(0, Math.max(0, region.indexOf('endcmap') + 8))
  if (span.length === 0) return cmaps
  let twoByte = false
  const cs = /begincodespacerange([\s\S]*?)endcodespacerange/.exec(span)
  if (cs) {
    const m = /<([0-9a-fA-F]+)>/.exec(cs[1]!)
    if (m && m[1]!.length >= 4) twoByte = true
  }
  const map = new Map<number, string>()
  for (const block of span.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const pair of block[1]!.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g)) {
      const code = hexToInt(pair[1]!)
      if (code >= 0) map.set(code, utf16HexToString(pair[2]!))
    }
  }
  for (const block of span.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    const body = block[1]!
    for (const m of body.matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(\[[^\]]*\]|<[0-9a-fA-F]+>)/g)) {
      const lo = hexToInt(m[1]!), hi = hexToInt(m[2]!)
      if (lo < 0 || hi < lo) continue
      const dst = m[3]!
      if (dst.charAt(0) === '[') {
        let k = 0
        for (const d of dst.matchAll(/<([0-9a-fA-F]+)>/g)) {
          const c = utf16HexToString(d[1]!)
          if (lo + k <= hi && c) map.set(lo + k, c)
          k++
        }
      } else {
        const base = utf16HexToString(dst.slice(1, -1))
        if (!base) continue
        const baseCode = base.charCodeAt(base.length - 1)
        const head = base.slice(0, -1)
        for (let c = lo; c <= hi && c - lo < 65536; c++) map.set(c, head + String.fromCharCode(baseCode + (c - lo)))
      }
    }
  }
  if (map.size > 0) cmaps.push({ twoByte, map })
  return cmaps
}

// ---------------------------------------------------------------- PDF 字面量字符串

/** 从 `(` 起解析 PDF 字面量字符串，返回字节数组与结束位置（指向 `)` 之后）。 */
function readLiteralString(s: string, start: number): { bytes: Uint8Array; end: number } {
  const out: number[] = []
  let i = start + 1
  let depth = 1
  while (i < s.length) {
    const c = s.charAt(i)
    if (c === '\\') {
      const n = s.charAt(i + 1)
      i += 2
      if (n === 'n') out.push(10)
      else if (n === 'r') out.push(13)
      else if (n === 't') out.push(9)
      else if (n === 'b') out.push(8)
      else if (n === 'f') out.push(12)
      else if (n === '\n') { /* line continuation */ }
      else if (n === '\r') { if (s.charAt(i) === '\n') i++ }
      else if (n >= '0' && n <= '7') {
        let oct = n
        while (oct.length < 3 && s.charAt(i) >= '0' && s.charAt(i) <= '7') { oct += s.charAt(i); i++ }
        out.push(parseInt(oct, 8) & 0xff)
      } else if (n === '') { break }
      else out.push(n.charCodeAt(0))
      continue
    }
    if (c === '(') { depth++; out.push(40); i++; continue }
    if (c === ')') { depth--; i++; if (depth === 0) break; out.push(41); continue }
    out.push(c.charCodeAt(0) & 0xff)
    i++
  }
  return { bytes: Uint8Array.from(out), end: i }
}

function readHexString(s: string, start: number): { bytes: Uint8Array; end: number } {
  const close = s.indexOf('>', start + 1)
  const end = close < 0 ? s.length : close + 1
  let hex = s.slice(start + 1, close < 0 ? s.length : close).replace(/[^0-9a-fA-F]/g, '')
  if (hex.length % 2 === 1) hex += '0'
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return { bytes, end }
}

function decodeWithCMap(bytes: Uint8Array, cmap: CMap): string {
  let s = ''
  if (cmap.twoByte) {
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      const code = (bytes[i]! << 8) | bytes[i + 1]!
      s += cmap.map.get(code) ?? ''
    }
  } else {
    for (let i = 0; i < bytes.length; i++) s += cmap.map.get(bytes[i]!) ?? String.fromCharCode(bytes[i]!)
  }
  return s
}

function decodeBytes(bytes: Uint8Array, cmaps: CMap[]): string {
  if (cmaps.length === 0) return cp1252(bytes)
  for (const cm of cmaps) {
    if (!cm.twoByte) continue
    let hits = 0
    for (let i = 0; i + 1 < bytes.length; i += 2) if (cm.map.has((bytes[i]! << 8) | bytes[i + 1]!)) hits++
    if (hits > 0 && hits * 2 >= Math.floor(bytes.length / 2) * 0.6) return decodeWithCMap(bytes, cm)
  }
  for (const cm of cmaps) {
    if (cm.twoByte) continue
    let hits = 0
    for (let i = 0; i < bytes.length; i++) if (cm.map.has(bytes[i]!)) hits++
    if (hits > 0 && hits >= bytes.length * 0.6) return decodeWithCMap(bytes, cm)
  }
  return cp1252(bytes)
}

// ---------------------------------------------------------------- 内容流文本抽取

const DELIMS = new Set(['(', ')', '<', '>', '[', ']', '{', '}', '/', '%'])

function isWsChar(c: string): boolean {
  return c === ' ' || c === '\n' || c === '\r' || c === '\t' || c === '\f' || c === '\0'
}

/**
 * 从一个（已解压的）内容流抽取文本。近似处理：Tj/TJ 输出文本，换行类算子输出 \n。
 */
export function extractTextFromContentStream(content: string, cmaps: CMap[]): string {
  let out = ''
  let i = 0
  const n = content.length
  let pending: string[] = [] // 最近读到的字符串（给后续算子用）
  let pendingNums: number[] = []
  let lastY: number | null = null
  // TJ 的数组操作数 `[ (a) -20 (b) ] TJ`：按出现顺序收集 string | number，
  // `]` 时按序展开回 pending（数字 < -250 视为词间空格）。`outer` 是 `[` 之前残留的 pending。
  const stack: { items: (string | number)[]; outer: string[] }[] = []
  let lineHasText = false
  const newline = (): void => { if (lineHasText && !out.endsWith('\n')) out += '\n'; lineHasText = false }
  while (i < n) {
    const c = content.charAt(i)
    if (isWsChar(c)) { i++; continue }
    if (c === '%') { while (i < n && content.charAt(i) !== '\n') i++; continue }
    if (c === '(') {
      const r = readLiteralString(content, i)
      const s = decodeBytes(r.bytes, cmaps)
      if (stack.length > 0) stack[stack.length - 1]!.items.push(s)
      else pending.push(s)
      i = r.end
      continue
    }
    if (c === '<') {
      if (content.charAt(i + 1) === '<') { i += 2; continue } // dict << >>
      const r = readHexString(content, i)
      const s = decodeBytes(r.bytes, cmaps)
      if (stack.length > 0) stack[stack.length - 1]!.items.push(s)
      else pending.push(s)
      i = r.end
      continue
    }
    if (c === '>') { i++; continue }
    if (c === '[') { stack.push({ items: [], outer: pending }); pending = []; pendingNums = []; i++; continue }
    if (c === ']') {
      const top = stack.pop()
      if (top) {
        // 数组内字符串不能丢：`]` 时必须把本帧 items 与 `[` 之前的残留合并回 pending
        const merged: string[] = top.outer.slice()
        for (const it of top.items) {
          if (typeof it === 'number') { if (it < -250) merged.push(' ') }
          else merged.push(it)
        }
        pending = merged
      }
      i++
      continue
    }
    if (c === '/') {
      let j = i + 1
      while (j < n && !isWsChar(content.charAt(j)) && !DELIMS.has(content.charAt(j))) j++
      i = j
      continue
    }
    if (c === '{' || c === '}') { i++; continue }
    // number or operator
    let j = i
    while (j < n && !isWsChar(content.charAt(j)) && !DELIMS.has(content.charAt(j))) j++
    const tok = content.slice(i, j)
    i = j
    if (!tok) { i++; continue }
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(tok)) {
      if (stack.length > 0) stack[stack.length - 1]!.items.push(Number(tok))
      else pendingNums.push(Number(tok))
      continue
    }
    if (stack.length > 0) continue // 数组里只关心数字 / 字符串
    switch (tok) {
      case 'Tj':
        if (pending.length) { out += pending.join(''); lineHasText = true }
        pending = []
        break
      case 'TJ':
        if (pending.length) { out += pending.join(''); lineHasText = true }
        pending = []
        break
      case "'":
        newline()
        if (pending.length) { out += pending.join(''); lineHasText = true }
        pending = []
        break
      case '"':
        newline()
        if (pending.length) { out += pending.join(''); lineHasText = true }
        pending = []
        break
      case 'Td':
      case 'TD':
        if (pendingNums.length >= 2 && Math.abs(pendingNums[pendingNums.length - 1]!) > 0.01) newline()
        pendingNums = []
        break
      case 'T*':
        newline()
        break
      case 'Tm':
        if (pendingNums.length >= 6) {
          const y = pendingNums[pendingNums.length - 1]!
          if (lastY !== null && Math.abs(y - lastY) > 0.01) newline()
          lastY = y
        }
        pendingNums = []
        break
      case 'BT':
        if (out.length > 0 && !out.endsWith('\n')) out += '\n'
        pendingNums = []
        break
      case 'ET':
        newline()
        break
      case 'Tf':
      case 'Tf ':
        pendingNums = []
        pending = []
        break
      case 'Tz':
      case 'Tc':
      case 'Tw':
      case 'TL':
      case 'Ts':
      case 'Tr':
        pendingNums = []
        break
      default:
        pendingNums = []
        break
    }
    if (pending.length && tok !== 'Tj' && tok !== 'TJ' && tok !== "'" && tok !== '"' && tok !== 'Tf') pending = []
  }
  return out
}

// ---------------------------------------------------------------- 对象 / 流扫描（Buffer 层，latin1 视图）

interface RawStream { dict: string; data: Buffer; objNum: number | null }

function findStreams(buf: Buffer): RawStream[] {
  const latin = buf.toString('latin1')
  const out: RawStream[] = []
  let from = 0
  for (;;) {
    const idx = latin.indexOf('stream', from)
    if (idx < 0) break
    // 必须是一整个 token（前一个字符不能是字母）
    const prev = idx > 0 ? latin.charAt(idx - 1) : '\n'
    if (/[A-Za-z]/.test(prev) || latin.startsWith('streams', idx)) { from = idx + 6; continue }
    // 字典：向前找最近的 '<<'
    const dictStart = latin.lastIndexOf('<<', idx)
    const dict = dictStart >= 0 ? latin.slice(dictStart, idx) : ''
    // 该流所属对象号（`N G obj << ... >> stream`）——用于「页 → /Contents 流」映射
    const head = latin.slice(Math.max(0, dictStart - 200), dictStart >= 0 ? dictStart : idx)
    let objNum: number | null = null
    for (const om of head.matchAll(/(\d+)\s+\d+\s+obj\b/g)) objNum = Number(om[1]) // 取最后一个（最近的那个对象头）
    let dataStart = idx + 6
    if (latin.charAt(dataStart) === '\r') dataStart++
    if (latin.charAt(dataStart) === '\n') dataStart++
    const endIdx = latin.indexOf('endstream', dataStart)
    if (endIdx < 0) break
    let dataEnd = endIdx
    while (dataEnd > dataStart && (latin.charAt(dataEnd - 1) === '\n' || latin.charAt(dataEnd - 1) === '\r')) dataEnd--
    out.push({ dict, data: buf.subarray(dataStart, dataEnd), objNum })
    from = endIdx + 9
  }
  return out
}

function filterOf(dict: string): string[] {
  const out: string[] = []
  const m = /\/Filter\s*(\[[^\]]*\]|\/\w+)/.exec(dict)
  if (!m) return out
  for (const f of m[1]!.matchAll(/\/(\w+)/g)) out.push(f[1]!)
  return out
}

function decodeStream(s: RawStream): string | null {
  const filters = filterOf(s.dict)
  if (/\/Subtype\s*\/Image/.test(s.dict)) return null
  if (/\/Subtype\s*\/XML|XRef/i.test(s.dict)) return null
  if (filters.some(f => /DCTDecode|JPXDecode|JBIG2Decode|CCITTFaxDecode|RunLengthDecode|LZWDecode/.test(f))) return null
  let data: Buffer = s.data
  if (filters.includes('FlateDecode')) {
    try { data = inflateSync(data) } catch {
      try { data = inflateRawSync(data) } catch { return null }
    }
  } else if (filters.length > 0 && !filters.every(f => f === 'ASCIIHexDecode' || f === 'ASCII85Decode')) {
    return null
  }
  if (filters.includes('ASCIIHexDecode')) {
    let hex = data.toString('latin1').replace(/[^0-9a-fA-F]/g, '')
    if (hex.length % 2 === 1) hex += '0'
    const b = Buffer.alloc(hex.length / 2)
    for (let i = 0; i < b.length; i++) b[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
    data = b
  }
  return data.toString('latin1')
}

function looksLikeContentStream(s: string): boolean {
  return /\bBT\b/.test(s) && /\bET\b/.test(s) && /\b(Tj|TJ)\b/.test(s)
}

/** 把 PDF 抽到的文本行整理成块：章/节标题 → heading，其余按句末标点/空行分段落。 */
function blocksFromPdfText(text: string): RawBlock[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n').map(l => l.replace(/\s+$/, ''))
  const blocks: RawBlock[] = []
  let para: string[] = []
  const flush = (): void => {
    const t = para.join('').trim()
    para = []
    if (t) blocks.push({ type: 'paragraph', text: t })
  }
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) { flush(); continue }
    const lvl = txtChapterLevel(line)
    if (lvl !== undefined) { flush(); blocks.push({ type: 'heading', headingLevel: lvl, text: line }); continue }
    para.push(line)
    if (/[。！？!?.:：；;]["'”’）)]?$/.test(line)) flush()
  }
  flush()
  return blocks
}

// ---------------------------------------------------------------- 入口

export interface PdfExtract {
  text: string
  cmaps: CMap[]
  /** 包内 stream 总数（含图片 / 字体等非内容流） */
  streams: number
  /** 产出可读文本的内容流数（不是"页"数） */
  textStreams: number
  /** 产出可读文本的内容流所在对象号（用于 页 → /Contents 映射） */
  textObjs: Set<number>
}

/** 抽取 PDF 文本层。永不抛（畸形输入 → 空文本）。 */
export function extractPdf(buf: Buffer): PdfExtract {
  let streams: RawStream[] = []
  try { streams = findStreams(buf) } catch { streams = [] }
  const cmaps: CMap[] = []
  const decoded: { text: string; objNum: number | null }[] = []
  for (const s of streams) {
    const d = decodeStream(s)
    if (d === null) continue
    decoded.push({ text: d, objNum: s.objNum })
    if (d.includes('beginbfchar') || d.includes('beginbfrange')) cmaps.push(...parseCMaps(d))
  }
  const parts: string[] = []
  let textStreams = 0
  const textObjs = new Set<number>()
  for (const d of decoded) {
    if (!looksLikeContentStream(d.text)) continue
    const t = extractTextFromContentStream(d.text, cmaps)
    if (t.trim().length > 0) {
      textStreams++
      parts.push(t)
      if (d.objNum !== null) textObjs.add(d.objNum)
    }
  }
  return { text: parts.join('\n'), cmaps, streams: streams.length, textStreams, textObjs }
}

// ---------------------------------------------------------------- 页 → 内容流 映射（scannedPages 用）

interface PageRef { objNum: number; contents: number[] }

/** 扫出所有 /Type /Page 对象及其 /Contents 引用（`N 0 R` 或 `[N 0 R M 0 R ...]`）。 */
export function parsePageObjects(latin: string): PageRef[] {
  const out: PageRef[] = []
  const re = /(\d+)\s+\d+\s+obj\b/g
  let m: RegExpExecArray | null
  while ((m = re.exec(latin)) !== null) {
    const start = m.index
    const end = latin.indexOf('endobj', start)
    const seg = latin.slice(start, end < 0 ? Math.min(latin.length, start + 20000) : end)
    if (!/\/Type\s*\/Page(?![sA-Za-z])/.test(seg)) continue
    const c = /\/Contents\s*(\[[^\]]*\]|\d+\s+\d+\s+R)/.exec(seg)
    const refs: number[] = []
    if (c) for (const r of c[1]!.matchAll(/(\d+)\s+\d+\s+R/g)) refs.push(Number(r[1]))
    out.push({ objNum: Number(m[1]), contents: refs })
  }
  return out
}

/**
 * 有多少页「带文本层」：按每页 /Contents 引用映射页 → 流（同一流被多页引用时每页都算有文本）。
 * 映射不可用（解析不到页对象 / 页对象无 /Contents）→ 返回 -1 表示未知。
 */
export function countTextPages(latin: string, textObjs: Set<number>): number {
  if (textObjs.size === 0) return 0
  const pages = parsePageObjects(latin)
  if (pages.length === 0) return -1
  let n = 0
  for (const pg of pages) {
    if (pg.contents.length === 0) continue
    if (pg.contents.some(o => textObjs.has(o))) n++
  }
  return n
}

function countPages(buf: Buffer): number {
  const latin = buf.toString('latin1')
  const m = latin.match(/\/Type\s*\/Page(?![sA-Za-z])/g)
  return m ? m.length : 0
}

/** 解析 PDF → 块（无文本层 → blocks=[]，scanned=true，不抛）。 */
export function parsePdf(buf: Buffer): DocParseResult {
  if (buf.length < 5 || buf.toString('latin1', 0, 5) !== '%PDF-') {
    throw new BrError('PDF_INVALID', '不是有效的 PDF 文件（缺少 %PDF- 头）')
  }
  const raw = buf.toString('latin1')
  const notes: string[] = []
  const encrypted = /\/Encrypt\b/.test(raw)
  if (encrypted) notes.push('PDF 已加密（/Encrypt）：无法抽取文本层，按扫描件处理')

  let extracted: PdfExtract = { text: '', cmaps: [], streams: 0, textStreams: 0, textObjs: new Set<number>() }
  if (!encrypted) {
    try { extracted = extractPdf(buf) } catch { extracted = { text: '', cmaps: [], streams: 0, textStreams: 0, textObjs: new Set<number>() } }
  }

  // 页数：优先用 /Type /Page 对象个数（对象流压缩的 PDF 解析不到时退回正则计数 / 文本流数）
  const pageObjs = parsePageObjects(raw)
  let pages = pageObjs.length > 0 ? pageObjs.length : countPages(buf)
  if (pages <= 0) pages = Math.max(1, extracted.textStreams)
  const text = extracted.text
  if (!text.trim()) {
    return {
      blocks: [],
      scanned: true,
      diagnostics: { pages, scannedPages: pages, fontDamage: false, notes: [...notes, 'PDF 无文本层（扫描件或纯图片）：blocks 为空，scanned=true'] },
    }
  }

  const blocks = blocksFromPdfText(text)
  const fontDamage = text.includes('\uFFFD')
  // scannedPages = 页数 − 「有文本层的页数」。页 → 文本流 必须按 /Contents 引用映射：
  // 共享同一内容流的多页各算 1 页有文本（不能用「有文本的内容流数」直接当页数）；
  // 映射不可用（页对象是压缩对象流 / Form XObject 里的文本 / 无 /Contents）→ 保守置 0（有文本即不算扫描件）。
  let scannedPages = 0
  const textPages = countTextPages(raw, extracted.textObjs)
  if (textPages > 0) scannedPages = Math.max(0, pages - textPages)
  else if (extracted.textObjs.size === 0 && pageObjs.length > 0) {
    // 抽到文本但找不到产生文本的流对象号（极其罕见）→ 按有文本处理
    scannedPages = 0
  }

  const result: DocParseResult = {
    blocks,
    diagnostics: { pages, scannedPages, fontDamage, notes },
  }
  // Info 字典里的 /Title（简单字面量）
  const tm = /\/Title\s*(\((?:\\.|[^\\)])*\)|<[0-9a-fA-F\s]+>)/.exec(raw)
  if (tm) {
    const t = tm[1]!.charAt(0) === '(' ? readLiteralString(tm[1]!, 0).bytes : readHexString(tm[1]!, 0).bytes
    let s = cp1252(t)
    if (t.length >= 2 && t[0] === 0xfe && t[1] === 0xff) {
      s = ''
      for (let i = 2; i + 1 < t.length; i += 2) s += String.fromCharCode((t[i]! << 8) | t[i + 1]!)
    }
    s = s.replace(/\0/g, '').trim()
    if (s) result.title = s
  }
  return result
}

/** 便利：文本层直接按 txt 规则解析出块（用于纯文本型 PDF 的快速路径 / 测试）。 */
export function parsePdfTextLayer(text: string): DocParseResult {
  const r = parseTxtText(text)
  return { blocks: r.blocks }
}
