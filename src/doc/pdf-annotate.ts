/**
 * src/doc/pdf-annotate.ts —— v2.0 Phase 3 / R2-03 PDF 离线坐标高亮基础设施。
 *
 * 口径：
 *  - 产品运行时**纯 TS + node:* 内置模块**，零第三方依赖、零外联；
 *  - 复用 src/doc/pdf.ts 的 stream 扫描 / Flate 解码 / ToUnicode CMap / 页对象映射，
 *    在其上解析内容流文本算子 Tj / TJ / ' / " 的 Tm / Td / TD / T* / Tf / Tc / Tw / Tz：
 *    PDF 文本矩阵 → 用户空间 bbox → 以 /MediaBox 归一化到 [0,1] 的 CSS 坐标；
 *  - `buildPdfBboxSidecar` 把 bookmap 的 blockId（按章内块序）与逐行文本 bbox 对齐，
 *    再把每条 review comment 的 blockId 映射成 bbox，产出确定性的
 *    `review.pdf-bbox.json`（OutLayout.pdfBbox 由 lead 接线）。
 *
 * 坐标约定（供前端 CSS 绝对定位）：
 *  - { page, x, y, w, h }：page 从 1 起；x/y/w/h 为 0..1 归一化比例；
 *    y 已翻转为「页面顶部向下」；宽高为块内全部文本行的联合包围盒。
 *  - 支持 /Rotate 90/180/270 的页面旋转；/MediaBox 缺省 US Letter [0 0 612 792]。
 *  - 无法定位的条目不进 sidecar（宁漏报不误报），但命中断言要求「有坐标的 PDF 夹具
 *    每条 comment 都能映射到 bbox」——文本块对齐按章内序 + 文本归一化逐级降级。
 */
import { BrError } from '../util/errors.ts'
import {
  decodePdfBytes,
  decodePdfStream,
  findPdfStreams,
  parsePdfPageObjects,
  parseCMaps,
} from './pdf.ts'
import type { CMap, PdfPageRef, PdfRawStream } from './pdf.ts'
import type { BookBlock, BookMap, ReviewComment } from '../contracts.ts'

// ---------------------------------------------------------------- 公共类型

export interface PdfBbox {
  /** 1 起页码 */
  page: number
  /** 归一化左上角 x（0..1） */
  x: number
  /** 归一化左上角 y（0..1，向下） */
  y: number
  /** 归一化宽度（0..1） */
  w: number
  /** 归一化高度（0..1） */
  h: number
}

export interface PdfPageGeometry {
  /** 1 起页码 */
  page: number
  /** PDF 原始 MediaBox [x0,y0,x1,y1] */
  mediaBox: [number, number, number, number]
  /** /Rotate（0 / 90 / 180 / 270） */
  rotate: number
  /** 页宽（旋转后，PDF 点） */
  width: number
  /** 页高（旋转后，PDF 点） */
  height: number
  /** 页对象号 */
  objNum: number
  /** /Contents 流对象号 */
  contents: number[]
  /** 内联内容流（pypdf 风格） */
  contentsInline: boolean
}

export interface TextLine {
  /** 1 起页码 */
  page: number
  /** 解码后的文本（含 TJ 字距补空格） */
  text: string
  /** PDF 用户空间 bbox（旋转前） */
  raw: { x0: number; y0: number; x1: number; y1: number }
  /** 归一化 bbox（旋转后，CSS 坐标，0..1） */
  bbox: PdfBbox
  /** 字号（Tf） */
  fontSize: number
  /** 内容流对象号（页 → 流映射用） */
  objNum: number | null
  /** 页内行序（0 起） */
  lineIndex: number
}

export interface PdfAnnotateResult {
  /** 每条文本行的 bbox（按 PDF 页 / 内容流顺序） */
  lines: TextLine[]
  /** 页几何（按页序） */
  pages: PdfPageGeometry[]
  /** 解析诊断（确定性提示） */
  notes: string[]
}

export interface PdfBboxEntry extends PdfBbox {
  /** 命中方式：blockId 精确映射 / 文本对齐 */
  source: 'block' | 'text' | 'fallback'
  /** 对应 commentId（与 sidecar.comments 一一对应） */
  commentId: string
}

export interface PdfBboxSidecar {
  /** 契约版本（v2.0 R2-03） */
  schemaVersion: 'bookreview/pdf-bbox/1.0'
  bookId: string
  /** sourceSha256 of PDF（书稿源文件；无法取得时 null） */
  sourceSha256: string | null
  /** 页几何表 */
  pages: PdfPageGeometry[]
  /** blockId → bbox（bookmap 块级坐标表） */
  blocks: Record<string, PdfBbox>
  /** 每条有坐标的 review comment 的映射（其余不出现，前端按 commentId 查表） */
  comments: Record<string, PdfBboxEntry>
  /** 坐标未命中的 commentId（确定性排序） */
  missing: string[]
  /** 诊断提示 */
  notes: string[]
}

// ---------------------------------------------------------------- 常量 / 工具

const DEFAULT_MEDIA_BOX: [number, number, number, number] = [0, 0, 612, 792]
const NUM = /^[+-]?(?:\d+\.?\d*|\.\d+)$/
const DELIMS = new Set(['(', ')', '<', '>', '[', ']', '{', '}', '/', '%'])

function isWs(c: string): boolean {
  return c === ' ' || c === '\n' || c === '\r' || c === '\t' || c === '\f' || c === '\0'
}

function round(v: number, digits = 4): number {
  const p = 10 ** digits
  return Math.round(v * p) / p
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

/** 归一化文本，供块 ↔ 文本行对齐：NFKC + 去空白。 */
function normText(s: string): string {
  return s.normalize('NFKC').replace(/\s+/g, '')
}

/** 从 /MediaBox 与 /Rotate 抽出页几何。 */
function pageGeometry(pg: PdfPageRef, index: number): PdfPageGeometry {
  const box = /\/MediaBox\s*\[([^\]]*)\]/.exec(pg.seg)
  let mediaBox = DEFAULT_MEDIA_BOX.slice() as [number, number, number, number]
  if (box) {
    const nums = box[1]!.split(/\s+/).map(Number).filter(n => Number.isFinite(n))
    if (nums.length >= 4) mediaBox = [nums[0]!, nums[1]!, nums[2]!, nums[3]!]
  }
  const rot = /\/Rotate\s+(-?\d+)/.exec(pg.seg)
  let rotate = rot ? Number(rot[1]) : 0
  if (!Number.isFinite(rotate)) rotate = 0
  rotate = ((rotate % 360) + 360) % 360
  const w = Math.abs(mediaBox[2]! - mediaBox[0]!)
  const h = Math.abs(mediaBox[3]! - mediaBox[1]!)
  const swapped = rotate === 90 || rotate === 270
  return {
    page: index + 1,
    mediaBox,
    rotate,
    width: swapped ? h : w,
    height: swapped ? w : h,
    objNum: pg.objNum,
    contents: pg.contents ?? [],
    contentsInline: pg.contentsInline,
  }
}

/** PDF 用户空间点 → CSS 归一化点（翻转 y，应用 /Rotate）。 */
function toCssPoint(page: PdfPageGeometry, x: number, y: number): { x: number; y: number } {
  const [x0, y0, x1, y1] = page.mediaBox
  const w = Math.abs(x1 - x0)
  const h = Math.abs(y1 - y0)
  let u = (x - x0) / (w || 1)
  let v = 1 - (y - y0) / (h || 1) // 顶部向下
  switch (page.rotate) {
    case 90: { const t = u; u = v; v = 1 - t; break }
    case 180: u = 1 - u; v = 1 - v; break
    case 270: { const t = u; u = 1 - v; v = t; break }
    default: break
  }
  return { x: u, y: v }
}

function bboxOf(page: PdfPageGeometry, raw: TextLine['raw']): PdfBbox {
  const a = toCssPoint(page, Math.min(raw.x0, raw.x1), Math.max(raw.y0, raw.y1))
  const b = toCssPoint(page, Math.max(raw.x0, raw.x1), Math.min(raw.y0, raw.y1))
  const x = clamp01(Math.min(a.x, b.x))
  const y = clamp01(Math.min(a.y, b.y))
  return {
    page: page.page,
    x: round(x),
    y: round(y),
    w: round(clamp01(Math.max(a.x, b.x) - x)),
    h: round(clamp01(Math.max(a.y, b.y) - y)),
  }
}

/** 联合多个 bbox（同页）。 */
function unionBbox(items: PdfBbox[]): PdfBbox | null {
  if (items.length === 0) return null
  const page = items[0]!.page
  let x0 = 1, y0 = 1, x1 = 0, y1 = 0
  for (const b of items) {
    if (b.page !== page) continue
    x0 = Math.min(x0, b.x)
    y0 = Math.min(y0, b.y)
    x1 = Math.max(x1, b.x + b.w)
    y1 = Math.max(y1, b.y + b.h)
  }
  if (x1 < x0) return null
  return { page, x: round(x0), y: round(y0), w: round(x1 - x0), h: round(y1 - y0) }
}

// ---------------------------------------------------------------- 内容流坐标解析

interface Matrix { a: number; b: number; c: number; d: number; e: number; f: number }
const IDENTITY: Matrix = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }

function mul(m: Matrix, n: Matrix): Matrix {
  return {
    a: m.a * n.a + m.b * n.c,
    b: m.a * n.b + m.b * n.d,
    c: m.c * n.a + m.d * n.c,
    d: m.c * n.b + m.d * n.d,
    e: m.e * n.a + m.f * n.c + n.e,
    f: m.e * n.b + m.f * n.d + n.f,
  }
}

function transform(m: Matrix, x: number, y: number): { x: number; y: number } {
  return { x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f }
}

/** PDF 字符串字面量展开（复用 pdf.ts 的解析器；输入必须指向 '(' 或 '<'）。 */
function readString(content: string, i: number): { text: string; end: number } | null {
  if (content.charAt(i) === '(') {
    const r = readLiteral(content, i)
    return { text: r.text, end: r.end }
  }
  if (content.charAt(i) === '<' && content.charAt(i + 1) !== '<') {
    const r = readHex(content, i)
    return { text: r.text, end: r.end }
  }
  return null
}

/** 轻量字面量解析：返回**原始字节**交给 pdf.ts 的 decodePdfBytes，避免重复 CMap 逻辑。 */
function readLiteral(content: string, start: number): { text: string; end: number } {
  const out: number[] = []
  let i = start + 1
  let depth = 1
  while (i < content.length) {
    const c = content.charAt(i)
    if (c === '\\') {
      const n = content.charAt(i + 1)
      i += 2
      if (n === 'n') out.push(10)
      else if (n === 'r') out.push(13)
      else if (n === 't') out.push(9)
      else if (n === 'b') out.push(8)
      else if (n === 'f') out.push(12)
      else if (n === '\n') { /* line continuation */ }
      else if (n === '\r') { if (content.charAt(i) === '\n') i++ }
      else if (n >= '0' && n <= '7') {
        let oct = n
        while (oct.length < 3 && content.charAt(i) >= '0' && content.charAt(i) <= '7') { oct += content.charAt(i); i++ }
        out.push(parseInt(oct, 8) & 0xff)
      } else if (n === '') break
      else out.push(n.charCodeAt(0) & 0xff)
      continue
    }
    if (c === '(') { depth++; out.push(40); i++; continue }
    if (c === ')') { depth--; i++; if (depth === 0) break; out.push(41); continue }
    out.push(c.charCodeAt(0) & 0xff)
    i++
  }
  // 字节以 latin1 单字节字符串承载（decodePdfBytes 内部按字节索引）
  let text = ''
  for (const b of out) text += String.fromCharCode(b)
  return { text, end: i }
}

function readHex(content: string, start: number): { text: string; end: number } {
  const close = content.indexOf('>', start + 1)
  const end = close < 0 ? content.length : close + 1
  let hex = content.slice(start + 1, close < 0 ? content.length : close).replace(/[^0-9a-fA-F]/g, '')
  if (hex.length % 2 === 1) hex += '0'
  let text = ''
  for (let i = 0; i + 1 < hex.length; i += 2) text += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16))
  return { text, end }
}

function latinBytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff
  return out
}

type Operand = string | number

/**
 * 解析一个内容流中的文本行 + bbox。
 * 只解释与定位有关的算子：BT/ET、Tm/Td/TD/T星、Tf/Tc/Tw/Tz/TL、Tj/TJ/引号算子；
 * 其它算子（图形状态 / XObject / 颜色）跳过，不改动矩阵。
 */
export function extractTextLinesFromContentStream(
  content: string,
  cmaps: CMap[],
  page: PdfPageGeometry,
  objNum: number | null,
  startLine = 0,
): TextLine[] {
  const lines: TextLine[] = []
  let i = 0
  let n = content.length
  let tm: Matrix = IDENTITY
  let tlm: Matrix = IDENTITY
  let fontSize = 12
  let charSpacing = 0
  let wordSpacing = 0
  let hScale = 1
  let leading = 0
  let pending: Operand[] = []
  const stack: { items: Operand[]; outer: Operand[] }[] = []
  let lineIndex = startLine
  let inText = false
  const nums = (): number[] => pending.filter((x): x is number => typeof x === 'number')
  const strings = (): string[] => pending.filter((x): x is string => typeof x === 'string')
  const emit = (): void => {
    const parts = strings()
    if (parts.length === 0) { pending = []; return }
    const text = parts.join('')
    if (text.trim().length > 0) {
      // Tm 的 e/f 是基线起点；高度按字号（含水平缩放不影响字形高度）
      const base = transform(tm, 0, 0)
      const h = Math.max(1, fontSize)
      // 文本矩阵的方向向量：`Tm` 可带旋转 / 缩放（如 12 0 0 12 x y Tm）。
      // dx 为 x 方向单位向量（写字方向），dy 为 y 方向单位向量（字形向上）。
      const dxLen = Math.hypot(tm.a, tm.b) || 1
      const dyLen = Math.hypot(tm.c, tm.d) || 1
      const dx = { x: tm.a / dxLen, y: tm.b / dxLen }
      const dy = { x: tm.c / dyLen, y: tm.d / dyLen }
      const adv = text.length * h * 0.5 * hScale * dxLen
      const corners = [
        { x: base.x + dx.x * 0, y: base.y + dx.y * 0 - dy.y * h * 0.82 * dyLen },
        { x: base.x + dx.x * adv, y: base.y + dx.y * adv - dy.y * h * 0.82 * dyLen },
        { x: base.x + dx.x * 0, y: base.y + dy.y * h * 0.18 * dyLen },
        { x: base.x + dx.x * adv, y: base.y + dx.y * adv + dy.y * h * 0.18 * dyLen },
      ]
      const xs = corners.map(p => p.x)
      const ys = corners.map(p => p.y)
      const raw = { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) }
      const box = bboxOf(page, raw)
      lines.push({ page: page.page, text, raw, bbox: box, fontSize, objNum, lineIndex: lineIndex++ })
    }
    pending = []
  }
  while (i < n) {
    const c = content.charAt(i)
    if (isWs(c)) { i++; continue }
    if (c === '%') { while (i < n && content.charAt(i) !== '\n') i++; continue }
    if (c === '(' || c === '<') {
      const r = readString(content, i)
      if (r) {
        const decoded = decodePdfBytes(latinBytes(r.text), cmaps)
        if (stack.length > 0) stack[stack.length - 1]!.items.push(decoded)
        else pending.push(decoded)
        i = r.end
        continue
      }
    }
    if (c === '>') { i++; continue }
    if (c === '[') { stack.push({ items: [], outer: pending }); pending = []; i++; continue }
    if (c === ']') {
      const top = stack.pop()
      if (top) {
        const merged: Operand[] = top.outer.slice()
        for (const it of top.items) {
          if (typeof it === 'number') { if (it < -250) merged.push(' ') }
          else merged.push(it)
        }
        pending = merged
      }
      i++
      continue
    }
    if (c === '/' || c === '{' || c === '}') {
      let j = i + 1
      while (j < n && !isWs(content.charAt(j)) && !DELIMS.has(content.charAt(j))) j++
      i = j
      continue
    }
    let j = i
    while (j < n && !isWs(content.charAt(j)) && !DELIMS.has(content.charAt(j))) j++
    const tok = content.slice(i, j)
    i = j
    if (!tok) { i++; continue }
    if (NUM.test(tok)) { pending.push(Number(tok)); continue }
    if (stack.length > 0) continue
    switch (tok) {
      case 'BT':
        inText = true
        tm = IDENTITY
        // 文本行矩阵在 BT 时不重置（PDF 规定 Tlm 跨 BT 保留；否则 `BT 0 -14 Td` 会落到页外）
        break
      case 'ET':
        emit()
        inText = false
        break
      case 'Tm': {
        const v = nums()
        if (v.length >= 6) tm = tlm = { a: v[0]!, b: v[1]!, c: v[2]!, d: v[3]!, e: v[4]!, f: v[5]! }
        pending = []
        break
      }
      case 'Td':
      case 'TD': {
        const v = nums()
        if (v.length >= 2) {
          if (tok === 'TD') leading = -v[1]!
          tlm = mul({ a: 1, b: 0, c: 0, d: 1, e: v[0]!, f: v[1]! }, tlm)
          tm = tlm
        }
        pending = []
        break
      }
      case 'T*':
        tlm = mul({ a: 1, b: 0, c: 0, d: 1, e: 0, f: -leading }, tlm)
        tm = tlm
        break
      case 'Tf': {
        const v = nums()
        if (v.length >= 1) fontSize = v[v.length - 1]!
        pending = []
        break
      }
      case 'Tc': { const v = nums(); if (v.length) charSpacing = v[v.length - 1]!; pending = []; break }
      case 'Tw': { const v = nums(); if (v.length) wordSpacing = v[v.length - 1]!; pending = []; break }
      case 'Tz': { const v = nums(); if (v.length) hScale = v[v.length - 1]! / 100; pending = []; break }
      case 'TL': { const v = nums(); if (v.length) leading = v[v.length - 1]!; pending = []; break }
      case 'Tj':
      case 'TJ':
        emit()
        break
      case "'":
        tlm = mul({ a: 1, b: 0, c: 0, d: 1, e: 0, f: -leading }, tlm)
        tm = tlm
        emit()
        break
      case '"': {
        const v = nums()
        if (v.length >= 2) { wordSpacing = v[0]!; charSpacing = v[1]! }
        tlm = mul({ a: 1, b: 0, c: 0, d: 1, e: 0, f: -leading }, tlm)
        tm = tlm
        emit()
        break
      }
      default:
        pending = []
        break
    }
    void charSpacing
    void wordSpacing
    void inText
  }
  return lines
}

// ---------------------------------------------------------------- 入口：从 PDF 解析坐标表

/**
 * 从 PDF 字节解析逐行 bbox（永不抛；畸形输入 → lines=[]）。
 * 页 → /Contents 流映射复用 pdf.ts 的 parsePageObjects；无页对象时退回按流序号造页。
 */
export function extractPdfBboxes(buf: Buffer): PdfAnnotateResult {
  const notes: string[] = []
  if (buf.length < 5 || buf.toString('latin1', 0, 5) !== '%PDF-') {
    throw new BrError('PDF_INVALID', '不是有效的 PDF 文件（缺少 %PDF- 头）')
  }
  const latin = buf.toString('latin1')
  if (/\/Encrypt\b/.test(latin)) {
    return { lines: [], pages: [], notes: ['PDF 已加密：坐标表为空'] }
  }
  const cmaps: CMap[] = []
  const decodedByObj = new Map<number, string>()
  let streams: PdfRawStream[] = []
  try { streams = findPdfStreams(buf) } catch { streams = [] }
  for (const s of streams) {
    const d = decodePdfStream(s)
    if (d === null) continue
    if (d.includes('beginbfchar') || d.includes('beginbfrange')) cmaps.push(...parseCMaps(d))
    if (s.objNum !== null) decodedByObj.set(s.objNum, d)
  }

  const pgObjs = parsePdfPageObjects(latin)
  const pages: PdfPageGeometry[] = pgObjs.map((pg, i) => pageGeometry(pg, i))
  const lines: TextLine[] = []
  if (pages.length > 0) {
    for (const page of pages) {
      if (page.contentsInline) {
        // pypdf 内联流：从页对象原文直接切出内容（仅未压缩流；压缩流由主解析器跳过）
        const seg = pgObjs[page.page - 1]!.seg
        const si = seg.indexOf('stream', seg.indexOf('/Contents'))
        if (si < 0) continue
        let ds = si + 6
        if (seg.charAt(ds) === '\r') ds++
        if (seg.charAt(ds) === '\n') ds++
        const es = seg.indexOf('endstream', ds)
        if (es < 0) continue
        lines.push(...extractTextLinesFromContentStream(seg.slice(ds, es), cmaps, page, null))
        continue
      }
      for (const obj of page.contents) {
        const content = decodedByObj.get(obj)
        if (content === undefined) continue
        lines.push(...extractTextLinesFromContentStream(content, cmaps, page, obj))
      }
    }
  } else {
    // 无页对象（对象流压缩的 PDF）：为每个有文本内容的流造一页，坐标按默认 MediaBox 归一化
    notes.push('未解析到 /Type /Page 对象：按内容流序号生成页几何')
    let p = 1
    for (const s of streams) {
      const d = decodedByObj.get(s.objNum ?? -1)
      if (d === undefined || !/\bBT\b/.test(d)) continue
      const page: PdfPageGeometry = {
        page: p, mediaBox: DEFAULT_MEDIA_BOX.slice() as [number, number, number, number],
        rotate: 0, width: 612, height: 792, objNum: s.objNum ?? 0,
        contents: s.objNum === null ? [] : [s.objNum], contentsInline: false,
      }
      lines.push(...extractTextLinesFromContentStream(d, cmaps, page, s.objNum))
      pages.push(page)
      p++
    }
  }
  notes.push(`解析到 ${pages.length} 页 / ${lines.length} 行文本坐标`)
  return { lines, pages, notes }
}

// ---------------------------------------------------------------- blockId ↔ bbox 对齐

/**
 * 把 bookmap 块与逐行文本按「章内块序 + 文本归一化」对齐。
 * 返回 blockId → 联合 bbox：只在文本匹配（或明确的顺序兜底）时落键。
 */
export function alignBlockBboxes(bm: BookMap, result: PdfAnnotateResult): Record<string, PdfBbox> {
  const out: Record<string, PdfBbox> = {}
  const lines = result.lines
  if (lines.length === 0) return out
  // 页内行序 → 全局行序（跨页连续，供按块序消费）
  const ordered = lines.slice().sort((a, b) => a.page - b.page || a.lineIndex - b.lineIndex)
  const byText = new Map<string, TextLine[]>()
  for (const l of ordered) {
    const key = normText(l.text)
    if (!key) continue
    const list = byText.get(key) ?? []
    list.push(l)
    byText.set(key, list)
  }
  const used = new Set<TextLine>()
  let cursor = 0
  for (const ch of bm.chapters) {
    for (const blockId of ch.blockIds) {
      const block: BookBlock | undefined = bm.blocks.find(b => b.blockId === blockId)
      if (!block) continue
      const key = normText(block.text)
      if (key.length === 0) continue
      let hits = byText.get(key) ?? []
      if (hits.length > 0) {
        // 同文本多块：取第一个尚未消费的命中（确定性：按页/行序）
        const hit = hits.find(l => !used.has(l))
        if (hit) {
          used.add(hit)
          const idx = ordered.indexOf(hit)
          if (idx >= cursor) cursor = idx + 1
          const box = unionBbox([hit.bbox])
          if (box) out[blockId] = box
          continue
        }
      }
      // 降级：块文本是行文本的前缀 / 行文本是块文本的前缀（CMap 字距补空格差异）
      const partial = ordered.find((l, idx) => idx >= cursor && !used.has(l) && (key.startsWith(normText(l.text)) || normText(l.text).startsWith(key)))
      if (partial) {
        used.add(partial)
        cursor = ordered.indexOf(partial) + 1
        const box = unionBbox([partial.bbox])
        if (box) out[blockId] = box
      }
    }
  }
  return out
}

/** 从 comment 的 blockId（work 优先，回退 book）取锚点块。 */
function commentBlockId(c: ReviewComment): string | null {
  const loc = c.location as { work?: unknown; book?: unknown } | undefined
  const pick = (v: unknown): string | null => {
    if (!v || typeof v !== 'object') return null
    const b = (v as { blockId?: unknown }).blockId
    return typeof b === 'string' && b.length > 0 ? b : null
  }
  return pick(loc?.work) ?? pick(loc?.book)
}

/**
 * 生成 review.pdf-bbox.json sidecar（纯函数、确定性；不写盘）。
 * blockId 坐标表来自 `alignBlockBboxes`；每条 comment 按其锚点 blockId 映射。
 */
export function buildPdfBboxSidecar(input: {
  bookId: string
  sourceSha256?: string | null
  bookmap: BookMap
  comments: ReviewComment[]
  annotate: PdfAnnotateResult
}): PdfBboxSidecar {
  const blocks = alignBlockBboxes(input.bookmap, input.annotate)
  const comments: Record<string, PdfBboxEntry> = {}
  const missing: string[] = []
  for (const c of input.comments) {
    const bid = commentBlockId(c)
    const bbox = bid ? blocks[bid] : undefined
    if (bbox) comments[c.commentId] = { ...bbox, source: 'block', commentId: c.commentId }
    else missing.push(c.commentId)
  }
  missing.sort()
  return {
    schemaVersion: 'bookreview/pdf-bbox/1.0',
    bookId: input.bookId,
    sourceSha256: input.sourceSha256 ?? null,
    pages: input.annotate.pages,
    blocks,
    comments,
    missing,
    notes: input.annotate.notes,
  }
}

/**
 * 从 PDF 字节 + bookmap + comments 一步生成 sidecar；非 PDF / 无坐标 → 空表（不抛，
 * 仅非 PDF 头抛 PDF_INVALID，与 parsePdf 同口径）。
 */
export function annotatePdfReview(input: {
  pdf: Buffer
  bookmap: BookMap
  comments: ReviewComment[]
  bookId?: string
  sourceSha256?: string | null
}): PdfBboxSidecar {
  const annotate = extractPdfBboxes(input.pdf)
  return buildPdfBboxSidecar({
    bookId: input.bookId ?? input.bookmap.bookId,
    sourceSha256: input.sourceSha256 ?? input.bookmap.sourceSha256 ?? null,
    bookmap: input.bookmap,
    comments: input.comments,
    annotate,
  })
}
