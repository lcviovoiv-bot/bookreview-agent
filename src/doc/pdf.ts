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
export function readLiteralString(s: string, start: number): { bytes: Uint8Array; end: number } {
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

export function readHexString(s: string, start: number): { bytes: Uint8Array; end: number } {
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

/** v2.0 R2-03：供坐标层复用的同一套字节 → Unicode 解码（CMap 优先 / CP1252 回退）。
 *  D-080：坐标层与文本层共用同一份版面归一化，避免 review.json 报半角而 PDF 高亮锚点仍按全角匹配。 */
export function decodePdfBytes(bytes: Uint8Array, cmaps: CMap[]): string {
  return normalizePdfLayoutText(decodeBytes(bytes, cmaps))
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
  // `]` 时按序展开回 pending。`outer` 是 `[` 之前残留的 pending。
  // 字距阈值 -250 是**经验阈值**（千分之一个 em 为单位；常见词间空格在 -200..-400）：不是规范常量，只影响是否补一个空格。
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

interface RawStream {
  dict: string
  data: Buffer
  objNum: number | null
  /** 用 /Length 切出的候选（首选）；无 Length 或长度不合法时为 null */
  dataByLength: Buffer | null
  /** 用 endstream 回退切出的候选（不盲裁尾随 \r\n，保留末字节；旧版会误剪 0x0A 结尾的 Flate 数据） */
  dataByEnd: Buffer
}

/** v2.0 R2-03：坐标层复用同一套 stream 扫描（含 /Length 与 endstream 两种切法）。 */
export function findPdfStreams(buf: Buffer): RawStream[] { return findStreams(buf) }

/** v2.0 R2-03：坐标层复用同一套过滤器解码（Flate / ASCIIHex，跳过图片 / 不支持滤镜）。 */
export function decodePdfStream(s: RawStream): string | null { return decodeStream(s) }

/** v2.0 R2-03：坐标层复用的流类型声明。 */
export type { RawStream as PdfRawStream }
export type { PageRef as PdfPageRef }
export { parsePageObjects as parsePdfPageObjects }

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

    // 首选：字典里的直接整数 /Length（`/Length 54`）；间接引用 `/Length 7 0 R` 拿不到就退回 endstream。
    // 注意：用 /Length 切流时，data 末字节 0x0A 是合法数据（Flate 压缩流很常见），**不能**再裁掉。
    let dataByLength: Buffer | null = null
    const lm = /\/Length\s+(\d+)(?![\s\d]*\d\s+R)/.exec(dict)
    if (lm) {
      const len = Number(lm[1])
      if (Number.isFinite(len) && len >= 0 && dataStart + len <= endIdx) dataByLength = buf.subarray(dataStart, dataStart + len)
    }
    // 回退：endstream 定位；只去掉紧贴 endstream 之前的 EOL（\r\n 或单个 \n/\r），**不**连续裁剪
    let dataEnd = endIdx
    if (dataEnd > dataStart && latin.charAt(dataEnd - 1) === '\n') dataEnd--
    if (dataEnd > dataStart && latin.charAt(dataEnd - 1) === '\r') dataEnd--
    const dataByEnd = buf.subarray(dataStart, dataEnd)

    out.push({ dict, data: dataByLength ?? dataByEnd, objNum, dataByLength, dataByEnd })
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

function decodeOne(data: Buffer, filters: string[]): string | null {
  let out: Buffer = data
  if (filters.includes('FlateDecode')) {
    try { out = inflateSync(out) } catch {
      try { out = inflateRawSync(out) } catch { return null }
    }
  }
  if (filters.includes('ASCIIHexDecode')) {
    let hex = out.toString('latin1').replace(/[^0-9a-fA-F]/g, '')
    if (hex.length % 2 === 1) hex += '0'
    const b = Buffer.alloc(hex.length / 2)
    for (let i = 0; i < b.length; i++) b[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
    out = b
  }
  return out.toString('latin1')
}

function decodeStream(s: RawStream): string | null {
  const filters = filterOf(s.dict)
  if (/\/Subtype\s*\/Image/.test(s.dict)) return null
  if (/\/Subtype\s*\/XML|XRef/i.test(s.dict)) return null
  if (filters.some(f => /DCTDecode|JPXDecode|JBIG2Decode|CCITTFaxDecode|RunLengthDecode|LZWDecode/.test(f))) return null
  if (filters.length > 0 && !filters.every(f => f === 'FlateDecode' || f === 'ASCIIHexDecode' || f === 'ASCII85Decode')) return null
  // MAJOR-3：两种切法都试（/Length 优先；失败再试 endstream 回退；有 Length 时也拿回退切法兜底），成功即用。
  const candidates: Buffer[] = []
  if (s.dataByLength) candidates.push(s.dataByLength)
  candidates.push(s.dataByEnd)
  for (const c of candidates) {
    const r = decodeOne(c, filters)
    if (r !== null) return r
  }
  return null
}

function looksLikeContentStream(s: string): boolean {
  return /\bBT\b/.test(s) && /\bET\b/.test(s) && /\b(Tj|TJ)\b/.test(s)
}

/** 把 PDF 抽到的文本行整理成块：章/节标题 → heading，其余按句末标点/空行分段落。 */
function blocksFromPdfText(text: string, rawLinesIn?: string[]): RawBlock[] {
  // 版面归一化只作用于检测文本；block.text 保原文口径（如康熙部首 U+2F00 不被 NFKC 改写）。
  const rawLines = (rawLinesIn && rawLinesIn.length ? rawLinesIn.join('\n') : text).replace(/\r\n?/g, '\n').split('\n').map(l => l.replace(/\s+$/, ''))
  const lines = rawLines.map(l => normalizePdfLayoutText(l).trim())
  const normOf = (raw: string): string => normalizePdfLayoutText(raw).trim()
  const blocks: RawBlock[] = []
  let para: string[] = []
  const flush = (): void => {
    const t = para.join('').trim()
    para = []
    if (t) blocks.push({ type: 'paragraph', text: t })
  }
  // D-080: 书版 PDF 常见版式伪影——书眉重复、隐藏书签控制符、装饰项目符号。
  // 只对「同一标题后续重复出现」或「整行控制符」处理，避免误删正文。
  const seenHeaders = new Set<string>()
  const flushHeading = (line: string, normLine: string, lvl: number): void => {
    if (seenHeaders.has(normLine)) return // 同章题重现 → 奇偶页书眉，跳过，避免 7 章切 87 章
    if (lvl === 1) seenHeaders.add(normLine)
    flush()
    blocks.push({ type: 'heading', headingLevel: lvl, text: line })
  }
  for (let idx = 0; idx < lines.length; idx++) {
    let line = lines[idx]!
    const rawLine = rawLines[idx]!.trim()
    if (!line) { flush(); continue }
    // D-089：方正书版正文流把每页页码单独成行并紧跟一个空行（如「共同包含」/「１００」/空行/
    // 「“了解和获得新闻事实”…」）。仅剔除「独立 2–4 位数字 + 紧随空行」这一稳定版式形态；
    // 正文数字（如「启动」/「８２６」/「门军事职业教育」）下一行非空，不受影响。
    if (/^[0-9０-９]{2,4}$/.test(line) && rawLines[idx + 1] !== undefined && !rawLines[idx + 1]!.trim()) continue
    // 方正书版隐藏书签控制符：整行「书书书」/「书」等（不可能是正文）
    if (/^书{1,4}$/.test(line)) continue
    // 奇偶页书眉与正文同行粘连：已知章题 + 顿号/空格/标点 + 长正文 → 剥去书眉前缀
    for (const h of seenHeaders) {
      const body = h.replace(/^第\s*[零〇一二三四五六七八九十百千万两0-9０-９]+\s*[章回卷篇部节]\s*/u, '').trim()
      const candidates = [h]
      if (body.length >= 4) candidates.push(body)
      // 章题/书眉主体 + 无分隔符直接接正文（如「军队院校新闻采访1923年，…」）
      if (body.length >= 4) candidates.push(body + ' ')
      for (const prefix of candidates) {
        if (!line.startsWith(prefix)) continue
        const tail = line.slice(prefix.length)
        if (tail.length <= 6) continue
        if (prefix !== body + ' ' && !/^[\s·、，,：:.]/.test(tail)) continue
        if (!/[。！？；，,：:]/.test(tail)) continue
        line = tail.trim()
        break
      }
      if (line.length < rawLine.length) break
    }
    // 装饰符号被 CMap 错映射为「友」等单字标题行：整行仅一个非句末字且非数字 → 跳过
    if (/^[^\d，。！？；：、（）《》“”‘’\s]{1,2}$/.test(line) && !/^[一二三四五六七八九十百]+$/.test(line) && txtChapterLevel(line) === undefined) continue
    const lvl = txtChapterLevel(line)
    if (lvl !== undefined) { flushHeading(rawLine, normOf(rawLine), lvl); continue }
    // 仅对已明确命中的版面伪影（全角数字/字母、私用区小数点、全角点号、三连破折号）做整行归一，
    // 其余行完整保留原始文本，避免改变正文标点或康熙部首等原貌。
    const hasLayoutArtifact = /[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A\uE000-\uF8FF．／－—]{1}/.test(rawLine)
    const paraLine = hasLayoutArtifact ? normalizePdfLayoutText(rawLine) : rawLine
    para.push(paraLine)
    if (/[。！？!?.:：；;]["'”’）)]?$/.test(line)) flush()
  }
  flush()
  return blocks
}

/** 版面/编码归一化（只用于审读文本，不改原稿字节）：
 *  - ToUnicode CMap 将书宋半角数字/字母误映到全角（U+FF10..FF19 / U+FF21..FF5A / U+FF41..FF7A）
 *  - 小数点/序号点被映到私用区（如 U+E010）
 *  - 印刷破折号用三段「———」拼成占两字位，文本层抽出多余字符
 *  - 方正隐藏书签控制符「书」只作块间占位
 */
export function normalizePdfLayoutText(text: string): string {
  let out = text
    .replace(/[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/／/g, '/').replace(/．/g, '.').replace(/－/g, '-')
    .replace(/[\uE000-\uF8FF]/g, '.')
    .replace(/—{3,}/g, '——')
    .replace(/^书{1,4}$/gm, '')
  return out
}

// ---------------------------------------------------------------- 入口

export interface PdfExtract {
  text: string
  /** 原始行数组（含空行），供版面噪声判定；无内容流时为 [] */
  lines: string[]
  cmaps: CMap[]
  /** 包内 stream 总数（含图片 / 字体等非内容流） */
  streams: number
  /** 产出可读文本的内容流数（不是"页"数） */
  textStreams: number
  /** 产出可读文本的内容流所在对象号（用于 页 → /Contents 映射） */
  textObjs: Set<number>
  /** 每个流对象解压后的文本（object number → decoded stream text），供 XObject / Do 判定 */
  decodedByObj: Map<number, string>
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
  const lines: string[] = []
  let textStreams = 0
  const textObjs = new Set<number>()
  for (const d of decoded) {
    if (!looksLikeContentStream(d.text)) continue
    const t = extractTextFromContentStream(d.text, cmaps)
    if (t.trim().length > 0) {
      textStreams++
      parts.push(t)
      lines.push(...t.split('\n'))
      if (d.objNum !== null) textObjs.add(d.objNum)
    }
  }
  const decodedByObj = new Map<number, string>()
  for (const d of decoded) if (d.objNum !== null) decodedByObj.set(d.objNum, d.text)
  return { text: lines.join('\n'), lines, cmaps, streams: streams.length, textStreams, textObjs, decodedByObj }
}

// ---------------------------------------------------------------- 页 → 内容流 映射（scannedPages 用）

export interface PageRef {
  objNum: number
  /** /Contents 指向的流对象号（`N 0 R` 或 `[..]`；`N 0 R` 指向数组时已解一层）；null = 无法判定 */
  contents: number[] | null
  /** /Contents 是内联流（pypdf 风格 `<< /Length N >> stream …`，不单独成对象） */
  contentsInline: boolean
  /** 该页对象的原文片段（供 /XObject 映射与内联流判定） */
  seg: string
}

/** 扫出所有 /Type /Page 对象及其 /Contents 操作数形态。 */
export function parsePageObjects(latin: string): PageRef[] {
  const out: PageRef[] = []
  const re = /(\d+)\s+\d+\s+obj\b/g
  let m: RegExpExecArray | null
  while ((m = re.exec(latin)) !== null) {
    const start = m.index
    const end = latin.indexOf('endobj', start)
    const seg = latin.slice(start, end < 0 ? Math.min(latin.length, start + 20000) : end)
    if (!/\/Type\s*\/Page(?![sA-Za-z])/.test(seg)) continue
    const ci = seg.search(/\/Contents\b/)
    let contents: number[] | null = null
    let contentsInline = false
    if (ci >= 0) {
      const rest = seg.slice(ci + 9)
      const arr = /^\s*\[([^\]]*)\]/.exec(rest)
      const ref = /^\s*(\d+)\s+(\d+)\s+R\b/.exec(rest)
      if (arr) {
        contents = []
        for (const r of arr[1]!.matchAll(/(\d+)\s+\d+\s+R/g)) contents.push(Number(r[1]))
      } else if (ref) {
        contents = [Number(ref[1])] // 可能是间接数组，由 countTextPages 再解一层
        contents = resolveContentsRef(latin, contents)
      } else if (/^\s*<</.test(rest)) {
        contentsInline = true
        contents = []
      } else {
        contents = null // 形态不认识 → 未知
      }
    } else {
      contents = [] // 没有 /Contents：空白页（Contents 不可继承）→ 确定无文本
    }
    out.push({ objNum: Number(m[1]), contents, contentsInline, seg })
  }
  return out
}

/** 对象号 → 对象原文（`N G obj … endobj`）；找不到返回 undefined。 */
function objectBody(latin: string, num: number): string | undefined {
  const re = new RegExp(`(?:^|[^0-9])${num}\\s+\\d+\\s+obj\\b`)
  const m = re.exec(latin)
  if (!m) return undefined
  const start = m.index
  const end = latin.indexOf('endobj', start)
  return latin.slice(start, end < 0 ? Math.min(latin.length, start + 20000) : end)
}

/** `/Contents N 0 R` 指向的是流对象就用 [N]；指向数组 `[a 0 R b 0 R]` 则解一层成 [a, b]；找不到 → null（未知）。 */
function resolveContentsRef(latin: string, refs: number[]): number[] | null {
  if (refs.length !== 1) return refs
  const body = objectBody(latin, refs[0]!)
  if (body === undefined) return null
  const arr = /obj\b\s*\[\s*([^\]]*)\]/.exec(body)
  if (arr) {
    const out: number[] = []
    for (const r of arr[1]!.matchAll(/(\d+)\s+\d+\s+R/g)) out.push(Number(r[1]))
    return out
  }
  if (/\bstream\b/.test(body)) return refs
  return null
}

/** 内联内容流（pypdf 风格）是否含文本算子。 */
function inlineContentHasText(seg: string): boolean | null {
  const i = seg.search(/\/Contents\b/)
  if (i < 0) return null
  const sIdx = seg.indexOf('stream', i)
  if (sIdx < 0) return null
  let ds = sIdx + 6
  if (seg.charAt(ds) === '\r') ds++
  if (seg.charAt(ds) === '\n') ds++
  const es = seg.indexOf('endstream', ds)
  if (es < 0) return null
  let data = seg.slice(ds, es)
  const dict = seg.slice(i, sIdx)
  if (/\/Filter\s*\/FlateDecode/.test(dict)) return null // 内联且压缩 → 不判（保守未知）
  if (/\/Filter/.test(dict)) return null
  if (/\b(BT|Tj|TJ)\b/.test(data)) return true
  return false
}

/**
 * 有多少页「带文本层」。
 * 返回 number = 确定值；null = 有页面无法判定（→ 调用方应把 scannedPages 置 0，宁漏报不误拒）。
 *
 * 判定一页有文本的路径（按序）：
 *  1) /Contents 是内联流（pypdf）→ 解出内容看有无 BT/Tj/TJ；
 *  2) /Contents 引用（含 `N 0 R` → `N` 是数组的间接数组）指向的流对象在 textObjs 里；
 *  3) 该页内容流里有 `/Name Do`（Form XObject 承载文本）→ 在页的 /XObject 映射（或全文字典）里
 *     找到 /Name → objNum，若在 textObjs 里 → 有文本；映射不到 → 未知（null）。
 * 任何一步得不出结论（对象找不到 / 形态不认识 / 内容压缩内联）→ 返回 null。
 */
export function countTextPages(latin: string, textObjs: Set<number>, decodedByObj?: Map<number, string>): number | null {
  if (textObjs.size === 0) return 0
  const pages = parsePageObjects(latin)
  if (pages.length === 0) return null
  let n = 0
  for (const pg of pages) {
    const verdict = pageHasText(latin, pg, textObjs, decodedByObj)
    if (verdict === null) return null // 任一页无法判定 → 整个映射作废（保守置 0）
    if (verdict) n++
  }
  return n
}

/**
 * 单页是否有文本层：true / false / null（无法判定）。
 * 路线：内联流 → 内容流对象号 ∈ textObjs → 内容流里的 `/Name Do` 指向的 XObject ∈ textObjs。
 */
function pageHasText(latin: string, pg: PageRef, textObjs: Set<number>, decodedByObj?: Map<number, string>): boolean | null {
  if (pg.contentsInline) return inlineContentHasText(pg.seg)
  if (pg.contents === null) return null
  if (pg.contents.length === 0) return false // 无 /Contents 的空白页：确定无文本
  if (pg.contents.some(o => textObjs.has(o))) return true
  // Form XObject：页内容流里的 `/Name Do`，文本在 Form 流（该流对象号 ∈ textObjs）里
  let anyDo = false
  let anyTextXObject = false
  for (const o of pg.contents) {
    const dec = decodedByObj?.get(o)
    if (dec === undefined) return null // 内容流解不出来 → 无法判定
    for (const dm of dec.matchAll(/\/([^\s/<>\[\]()]+)\s+Do\b/g)) {
      anyDo = true
      const nm = dm[1]!
      const re = new RegExp(`/${nm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+(\\d+)\\s+\\d+\\s+R\\b`)
      const mm = re.exec(pg.seg) ?? re.exec(latin)
      if (!mm) return null // XObject 名字映射不到对象号 → 无法判定
      const xn = Number(mm[1])
      if (textObjs.has(xn)) anyTextXObject = true
    }
  }
  if (anyTextXObject) return true
  if (anyDo) return false // 画了 XObject 但都不含文本（如纯图片）→ 该页无文本
  return false // 内容流没有文本算子、也没画 XObject → 无文本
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

  const emptyExtract = (): PdfExtract => ({ text: '', lines: [], cmaps: [], streams: 0, textStreams: 0, textObjs: new Set<number>(), decodedByObj: new Map<number, string>() })
  let extracted: PdfExtract = emptyExtract()
  if (!encrypted) {
    try { extracted = extractPdf(buf) } catch { extracted = emptyExtract() }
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

  const blocks = blocksFromPdfText(text, extracted.lines)
  const fontDamage = text.includes('\uFFFD')
  // scannedPages = 页数 − 「有文本层的页数」。页 → 文本流 必须按 /Contents 引用映射：
  // 共享同一内容流的多页各算 1 页有文本（不能用「有文本的内容流数」直接当页数）；
  // 映射不可用（页对象是压缩对象流 / Form XObject 里的文本 / 无 /Contents）→ 保守置 0（有文本即不算扫描件）。
  // 任一页无法判定（间接数组解不开 / Form XObject 映射不到 / 内联压缩流）→ textPages=null → scannedPages 置 0：
  // 宁漏报（扫描页少算）也不误拒（把纯文本 PDF 判成 scannedRatio 超限 → acceptable=false）。
  let scannedPages = 0
  const textPages = countTextPages(raw, extracted.textObjs, extracted.decodedByObj)
  if (textPages !== null) scannedPages = Math.max(0, pages - Math.min(pages, textPages))

  const result: DocParseResult = {
    blocks,
    diagnostics: { pages, scannedPages, fontDamage, notes },
  }
  // D-117（F-13）：Info 字典里的 /Title —— 只在「trailer /Info N 0 R 指向的对象」或「trailer 字典本身」里找；
  // 旧实现全串扫 /Title 会把正文流 / XMP / 任意 /XTitle 的 /Title 当书标题（误报）。
  const title = extractInfoTitle(raw)
  if (title) result.title = title
  return result
}

/** 把 PDF 字符串字节（cp1252 / UTF-16BE BOM）→ 文本。 */
function decodeTitleBytes(t: Uint8Array): string {
  let s = cp1252(t)
  if (t.length >= 2 && t[0] === 0xfe && t[1] === 0xff) {
    s = ''
    for (let i = 2; i + 1 < t.length; i += 2) s += String.fromCharCode((t[i]! << 8) | t[i + 1]!)
  }
  return s.replace(/\0/g, '').trim()
}

const TRAILER_INFO_RE = /\/Info\s+(\d+)\s+(\d+)\s+R/

/** 取 trailer 后的第一个 << … >> 字典原文（简单括号配对；不处理字符串里的尖括号，遇到即截断——够用于 key 查找）。 */
function trailerDictOf(raw: string): string {
  const ti = raw.lastIndexOf('trailer')
  if (ti < 0) return ''
  const start = raw.indexOf('<<', ti)
  if (start < 0) return ''
  let depth = 0
  for (let i = start; i < raw.length - 1; i++) {
    if (raw[i] === '<' && raw[i + 1] === '<') { depth++; i++; continue }
    if (raw[i] === '>' && raw[i + 1] === '>') { depth--; i++; if (depth === 0) return raw.slice(start, i + 1) }
  }
  return ''
}

/** 从 Info 字典取 /Title：优先 trailer /Info 引用的对象；其次 trailer 字典本身；再退回「含 Info 典型键的对象」。 */
function extractInfoTitle(raw: string): string | null {
  // D-117（r2 #4 补）：用平衡括号的字面量读取器取 /Title 值（旧正则遇到嵌套括号标题如 (Report (Draft) Final) 会截断）
  const tryFrom = (chunk: string): string | null => {
    const m = /\/Title\s*/.exec(chunk)
    if (!m) return null
    const at = m.index + m[0].length
    const ch = chunk.charAt(at)
    let s = ''
    if (ch === '(') {
      s = decodeTitleBytes(readLiteralString(chunk, at).bytes)
    } else if (ch === '<') {
      const hm = /^<[0-9a-fA-F\s]+>/.exec(chunk.slice(at))
      if (!hm) return null
      s = decodeTitleBytes(readHexString(hm[0], 0).bytes)
    } else {
      return null
    }
    return s.length > 0 ? s : null
  }
  const ref = TRAILER_INFO_RE.exec(raw)
  if (ref) {
    const objRe = new RegExp(`(?:^|[\\r\\n\\s])${ref[1]}\\s+${ref[2]}\\s+obj\\b([\\s\\S]*?)endobj`)
    const m = objRe.exec(raw)
    if (m) {
      const t = tryFrom(m[1]!)
      if (t) return t
    }
  }
  const trailer = trailerDictOf(raw)
  if (trailer) {
    const t = tryFrom(trailer)
    if (t) return t
  }
  // 无 trailer 对象引用（如 xref 流 / 内联 Info）：仅认含典型 Info 键的对象里的 /Title
  const objRe = /(?:^|[\r\n\s])\d+\s+\d+\s+obj\b([\s\S]*?)endobj/g
  let m: RegExpExecArray | null
  while ((m = objRe.exec(raw)) !== null) {
    const body = m[1]!
    if (!/(?:\/Producer|\/Author|\/Creator|\/CreationDate)/.test(body)) continue
    const t = tryFrom(body)
    if (t) return t
  }
  return null
}

/** 便利：文本层直接按 txt 规则解析出块（用于纯文本型 PDF 的快速路径 / 测试）。 */
export function parsePdfTextLayer(text: string): DocParseResult {
  const r = parseTxtText(text)
  return { blocks: r.blocks }
}
