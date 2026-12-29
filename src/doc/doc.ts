/**
 * src/doc/doc.ts —— Word 97-2003 二进制 `.doc` 解析（OLE2 复合文档 + 分片表）。
 *
 * 口径（对齐 docx.ts 的 RawBlock 产出，供 index.ts 的 parseDocument 统一切章）：
 *  - 容器：OLE2 CFB，取 `WordDocument` 流 + `0Table`/`1Table` 流（由 FIB flags 的 fWhichTblStm 决定）。
 *  - FIB：wIdent=0xA5EC、nFib>=0xC1（Word 97+）。Word 6/95（0xA5DC）不支持 → BrError('DOC_INVALID')。
 *  - 正文：Clx → PlcPcd 分片表；压缩分片（fCompressed）按单字节解码（CP1252 / 必要时 GBK），
 *    非压缩分片按 UTF-16LE。只取主文档 [0, ccpText)；D-086：若 ccpFtn>0，按同分片表解码
 *    [ccpText, ccpText+ccpFtn) 脚注文本区，仅当正文 \x02 引用数与脚注段数一致时输出 footnote 块。
 *  - 域代码：0x13..0x14 的指令文本丢弃，0x14..0x15 的结果保留（嵌套按栈处理，如目录 TOC + HYPERLINK）。
 *  - 段落：0x0D 段落结束；0x07 单元格/行结束 → `table` 块（单元格 `\t`、行 `\n`）；
 *    0x0B 软换行 → `\n`；0x0C 分页 → 段落结束。
 *  - 标题：PlcfBtePapx → PAPX FKP → 段落 istd；STSH 样式表按 istd 解析（sti 1..9 或样式名
 *    `Heading N` / `标题 N`，或沿 istdBase 继承）→ headingLevel。无样式信息时全部按 paragraph。
 *  - 输出确定性：同输入两次调用逐字段相同（无时间戳 / 随机数）。
 */
import { BrError } from '../util/errors.ts'
import { cfbRead, isCfb } from '../util/cfb.ts'
import type { DocParseResult, RawBlock } from './types.ts'

interface Piece {
  cpStart: number
  cpEnd: number
  fc: number
  compressed: boolean
}

interface DocStyle {
  sti: number
  stk: number
  istdBase: number
  name: string
}

interface PapxRange {
  fcStart: number
  fcEnd: number
  istd: number
}

/** CP1252 在 0x80–0x9F 区间的映射（未列出的字节按原值处理）。 */
const CP1252_HIGH: Record<number, number> = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021,
  0x88: 0x02c6, 0x89: 0x2030, 0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d,
  0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014,
  0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a, 0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
}

function u16(buf: Buffer, off: number): number {
  if (off < 0 || off + 2 > buf.length) return 0
  return buf.readUInt16LE(off)
}

function u32(buf: Buffer, off: number): number {
  if (off < 0 || off + 4 > buf.length) return 0
  return buf.readUInt32LE(off)
}

/** 压缩分片解码：纯 ASCII → latin1；含 CP1252 特殊标点 → CP1252；含高位字节 → 试 GBK。 */
function decodeCompressed(bytes: Buffer): string {
  let hasC1 = false
  let hasHigh = false
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!
    if (b >= 0x80 && b <= 0x9f) hasC1 = true
    else if (b >= 0xa0) hasHigh = true
  }
  if (!hasC1 && !hasHigh) return bytes.toString('latin1')
  if (hasC1) {
    let out = ''
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i]!
      out += String.fromCharCode(CP1252_HIGH[b] ?? b)
    }
    return out
  }
  // 中文字符集压缩分片（部分生成器会这样写）：优先按 GBK 解码
  try {
    const dec = new TextDecoder('gbk', { fatal: false })
    const s = dec.decode(bytes)
    if (!s.includes('\ufffd')) return s
  } catch { /* 运行时不支持 gbk 时回退 CP1252 */ }
  return bytes.toString('latin1')
}

function parseStyles(tb: Buffer, fc: number, lcb: number): (DocStyle | undefined)[] {
  if (lcb < 6 || fc < 0 || fc + lcb > tb.length) return []
  const end = fc + lcb
  const cbStshi = u16(tb, fc)
  if (cbStshi < 4 || fc + 2 + cbStshi > end) return []
  const cstd = u16(tb, fc + 2)
  const cbBase = u16(tb, fc + 4)
  if (cstd <= 0 || cstd > 5000 || cbBase < 4) return []
  let pos = fc + 2 + cbStshi
  const out: (DocStyle | undefined)[] = []
  for (let i = 0; i < cstd && pos + 2 <= end; i++) {
    const cb = u16(tb, pos)
    pos += 2
    if (cb === 0) { out.push(undefined); continue }
    if (pos + cb > end) break
    const body = pos
    const sti = u16(tb, body) & 0x0fff
    const info2 = u16(tb, body + 2)
    const stk = info2 & 0x0f
    const istdBase = (info2 >> 4) & 0x0fff
    let name = ''
    if (cbBase + 2 <= cb) {
      const cch = u16(tb, body + cbBase)
      if (cch > 0 && cch < 256 && cbBase + 2 + cch * 2 <= cb) {
        name = tb.subarray(body + cbBase + 2, body + cbBase + 2 + cch * 2).toString('utf16le')
      }
    }
    out.push({ sti, stk, istdBase, name })
    pos += cb
  }
  return out
}

/** istd → 标题级别（1..9）；0 表示非标题。 */
function buildHeadingResolver(styles: (DocStyle | undefined)[]): (istd: number) => number {
  const memo = new Map<number, number>()
  const resolve = (istd: number, depth: number): number => {
    if (memo.has(istd)) return memo.get(istd)!
    if (depth > 8 || istd < 0 || istd >= styles.length) return 0
    const s = styles[istd]
    if (!s) return 0
    let lvl = 0
    if (s.stk === 1) {
      if (s.sti >= 1 && s.sti <= 9) lvl = s.sti
      else {
        const m = /^(?:heading|标题)\s*([1-9])$/i.exec(s.name.trim())
        if (m) lvl = Number(m[1])
        else if (s.istdBase !== istd && s.istdBase !== 0x0fff) lvl = resolve(s.istdBase, depth + 1)
      }
    }
    memo.set(istd, lvl)
    return lvl
  }
  return (istd: number) => resolve(istd, 0)
}

function parsePieces(tb: Buffer, fcClx: number, lcbClx: number): Piece[] {
  if (lcbClx <= 0 || fcClx < 0 || fcClx + lcbClx > tb.length) {
    throw new BrError('DOC_INVALID', 'doc 分片表（Clx）越界或缺失')
  }
  let pos = fcClx
  const end = fcClx + lcbClx
  let plcStart = -1
  let plcLen = 0
  while (pos < end) {
    const t = tb[pos]!
    if (t === 0x01) {
      if (pos + 3 > end) break
      const cb = u16(tb, pos + 1)
      pos += 3 + cb
    } else if (t === 0x02) {
      if (pos + 5 > end) break
      plcLen = u32(tb, pos + 1)
      plcStart = pos + 5
      break
    } else {
      break
    }
  }
  if (plcStart < 0 || plcLen < 4 || plcStart + plcLen > end) {
    throw new BrError('DOC_INVALID', 'doc 分片表（PlcPcd）结构非法')
  }
  const n = Math.floor((plcLen - 4) / 12)
  if (n <= 0) return []
  const pieces: Piece[] = []
  const pcdBase = plcStart + (n + 1) * 4
  for (let i = 0; i < n; i++) {
    const cpStart = u32(tb, plcStart + i * 4)
    const cpEnd = u32(tb, plcStart + (i + 1) * 4)
    const rawFc = u32(tb, pcdBase + i * 8 + 2)
    const compressed = (rawFc & 0x40000000) !== 0
    let fc = rawFc & 0x3fffffff
    if (compressed) fc = Math.floor(fc / 2)
    if (cpEnd > cpStart) pieces.push({ cpStart, cpEnd, fc, compressed })
  }
  return pieces
}

function decodePiece(wd: Buffer, p: Piece): string {
  const len = p.cpEnd - p.cpStart
  if (len <= 0) return ''
  if (p.compressed) {
    if (p.fc < 0 || p.fc + len > wd.length) return ''
    return decodeCompressed(wd.subarray(p.fc, p.fc + len))
  }
  const bytesLen = len * 2
  if (p.fc < 0 || p.fc + bytesLen > wd.length) return ''
  return wd.subarray(p.fc, p.fc + bytesLen).toString('utf16le')
}

function parsePapxRanges(tb: Buffer, wd: Buffer, fc: number, lcb: number): PapxRange[] {
  if (lcb < 8 || fc < 0 || fc + lcb > tb.length) return []
  const n = Math.floor((lcb - 4) / 8)
  if (n <= 0) return []
  const ranges: PapxRange[] = []
  const pnBase = fc + (n + 1) * 4
  for (let k = 0; k < n; k++) {
    const pn = u32(tb, pnBase + k * 4)
    const pageOff = pn * 512
    if (pn > 0x0fffffff || pageOff + 512 > wd.length) continue
    const fkp = wd.subarray(pageOff, pageOff + 512)
    const crun = fkp[511]!
    if (crun === 0 || crun > 100) continue
    const rgbxOff = 4 * (crun + 1)
    if (rgbxOff + crun * 13 > 511) continue
    for (let i = 0; i < crun; i++) {
      const fcStart = u32(fkp, i * 4)
      const fcEnd = u32(fkp, (i + 1) * 4)
      const bOff = fkp[rgbxOff + i * 13]! * 2
      let istd = 0
      if (bOff !== 0 && bOff + 3 <= 512) {
        const cb = fkp[bOff]!
        if (cb === 0) {
          if (bOff + 4 <= 512) istd = u16(fkp, bOff + 2)
        } else {
          istd = u16(fkp, bOff + 1)
        }
      }
      if (fcEnd > fcStart) ranges.push({ fcStart, fcEnd, istd })
    }
  }
  ranges.sort((a, b) => a.fcStart - b.fcStart)
  return ranges
}

/** 按 FC 查段落 istd（二分；找不到返回 0）。 */
function istdAtFc(ranges: PapxRange[], fc: number): number {
  if (ranges.length === 0 || fc < 0) return 0
  let lo = 0
  let hi = ranges.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const r = ranges[mid]!
    if (fc < r.fcStart) hi = mid - 1
    else if (fc >= r.fcEnd) lo = mid + 1
    else return r.istd
  }
  // 未命中：取 fc 之前最近一段（分页/字段造成的空隙）
  if (hi >= 0) {
    const r = ranges[hi]!
    if (fc >= r.fcStart && fc <= r.fcEnd + 2) return r.istd
  }
  return 0
}

/** D-086：解码 [ccpText, ccpText+ccpFtn) 脚注文本区；仅当结构自洽（段数 === 正文 \x02 引用数）才输出。 */
function decodeFootnotes(wd: Buffer, pieces: Piece[], ccpText: number, ccpFtn: number, refs: number): RawBlock[] {
  if (ccpFtn <= 0 || refs <= 0) return []
  const out: RawBlock[] = []
  let para = ''
  const flush = (): void => {
    const t = para.replace(/^\x02/, '').trim()
    para = ''
    if (t) out.push({ type: 'footnote', text: t })
  }
  const fieldStack: ('instr' | 'result')[] = []
  const endCp = ccpText + ccpFtn
  outer: for (const piece of pieces) {
    if (piece.cpStart >= endCp) break
    if (piece.cpEnd <= ccpText) continue
    const text = decodePiece(wd, piece)
    for (let i = 0; i < text.length; i++) {
      const cp = piece.cpStart + i
      if (cp < ccpText) continue
      if (cp >= endCp) break outer
      const ch = text.charCodeAt(i)
      if (ch === 0x13) { fieldStack.push('instr'); continue }
      if (ch === 0x14) { if (fieldStack.length > 0) fieldStack[fieldStack.length - 1] = 'result'; continue }
      if (ch === 0x15) { fieldStack.pop(); continue }
      if (fieldStack.length > 0 && fieldStack[fieldStack.length - 1] === 'instr') continue
      if (ch === 0x0d) { flush(); continue }
      if (ch === 0x0b || ch === 0x09) { para += ' '; continue }
      if (ch < 0x20) continue
      if (ch === 0xa0) { para += ' '; continue }
      para += String.fromCharCode(ch)
    }
  }
  flush()
  // 严格自洽校验：段数必须与正文  引用数相等，且不含控制/替换乱码字符，否则整批不附加。
  if (out.length !== refs) return []
  if (out.some(b => /[\x00-\x1f\ufffd]/.test(b.text))) return []
  return out
}

function parseDocInner(buf: Buffer): DocParseResult {
  if (!isCfb(buf)) throw new BrError('DOC_INVALID', 'doc 不是有效的 OLE2 复合文档（请确认文件未损坏，或另存为 .docx）')
  const streams = cfbRead(buf)
  const wd = streams.get('WordDocument')
  if (!wd || wd.length < 0x200) throw new BrError('DOC_INVALID', 'doc 中缺少 WordDocument 流（可能是其它 OLE 文档或已损坏）')
  const wIdent = u16(wd, 0)
  if (wIdent === 0xa5dc) throw new BrError('DOC_INVALID', '暂不支持 Word 6/95 格式的 .doc，请在 Word 中另存为 .docx 后重试')
  if (wIdent !== 0xa5ec) throw new BrError('DOC_INVALID', `doc 文件头非法（wIdent=0x${wIdent.toString(16)}）`)
  const nFib = u16(wd, 2)
  if (nFib < 0x00c1) throw new BrError('DOC_INVALID', `暂不支持 Word 97 之前的 .doc（nFib=0x${nFib.toString(16)}），请另存为 .docx 后重试`)

  const flags = u16(wd, 0x0a)
  const tableName = (flags & 0x0200) !== 0 ? '1Table' : '0Table'
  const tb = streams.get(tableName) ?? streams.get(tableName === '1Table' ? '0Table' : '1Table')
  if (!tb) throw new BrError('DOC_INVALID', `doc 中缺少 ${tableName} 流`)

  const ccpText = u32(wd, 0x4c)
  const ccpFtn = u32(wd, 0x50)
  const fcClx = u32(wd, 0x1a2)
  const lcbClx = u32(wd, 0x1a6)
  const fcStshf = u32(wd, 0xa2)
  const lcbStshf = u32(wd, 0xa6)
  const fcPapx = u32(wd, 0x102)
  const lcbPapx = u32(wd, 0x106)

  const styles = parseStyles(tb, fcStshf, lcbStshf)
  const headingOf = buildHeadingResolver(styles)
  const ranges = parsePapxRanges(tb, wd, fcPapx, lcbPapx)
  const pieces = parsePieces(tb, fcClx, lcbClx)

  const blocks: RawBlock[] = []
  let para = ''
  let paraStartFc = -1
  let cells: string[] = []
  let rows: string[] = []
  let justCell = false
  const fieldStack: ('instr' | 'result')[] = []
  let footnoteRefs = 0

  const emitTable = (): void => {
    if (rows.length === 0) return
    blocks.push({ type: 'table', text: rows.join('\n') })
    rows = []
  }

  const emitParagraph = (text: string, fc: number): void => {
    const t = text.trim()
    if (!t) return
    const istd = istdAtFc(ranges, fc)
    const lvl = headingOf(istd)
    if (lvl >= 1 && lvl <= 9) blocks.push({ type: 'heading', text: t, headingLevel: lvl })
    else blocks.push({ type: 'paragraph', text: t })
  }

  const endParagraph = (): void => {
    if (cells.length > 0) {
      const row = cells.join('\t').replace(/\t+$/, '')
      if (row.trim().length > 0) rows.push(row)
      cells = []
    }
    justCell = false
    emitParagraph(para, paraStartFc)
    para = ''
    paraStartFc = -1
    emitTable()
  }

  const limit = ccpText > 0 ? ccpText : Number.MAX_SAFE_INTEGER
  outer: for (const piece of pieces) {
    if (piece.cpStart >= limit) break
    const text = decodePiece(wd, piece)
    for (let i = 0; i < text.length; i++) {
      const cp = piece.cpStart + i
      if (cp >= limit) break outer
      const ch = text.charCodeAt(i)
      const fc = piece.compressed ? piece.fc + i : piece.fc + i * 2

      // ---- 域代码：0x13 指令开始 / 0x14 结果开始 / 0x15 域结束 ----
      if (ch === 0x13) { fieldStack.push('instr'); continue }
      if (ch === 0x14) { if (fieldStack.length > 0) fieldStack[fieldStack.length - 1] = 'result'; continue }
      if (ch === 0x15) { fieldStack.pop(); continue }
      if (fieldStack.length > 0 && fieldStack[fieldStack.length - 1] === 'instr') continue

      // ---- 段落 / 表格 / 特殊字符 ----
      if (ch === 0x02) { footnoteRefs++; continue } // 脚注引用标记（D-086：脚注正文另由 ccpFtn 区抽取）
      if (ch === 0x0d) { endParagraph(); continue }
      if (ch === 0x07) {
        if (justCell && cells.length > 0) {
          const row = cells.join('\t').replace(/\t+$/, '')
          if (row.trim().length > 0) rows.push(row)
          cells = []
          justCell = false
        } else {
          cells.push(para.trim())
          para = ''
          paraStartFc = -1
          justCell = true
        }
        continue
      }
      justCell = false
      if (ch === 0x0c) { endParagraph(); continue }
      if (ch === 0x0b) { para += '\n'; continue }
      if (ch === 0x09) { para += '\t'; continue }
      if (ch === 0x1e) { para += '-'; continue }
      if (ch === 0x1f || ch === 0x0e) continue
      if (ch < 0x20) continue
      if (ch === 0xa0) { para += ' '; continue }
      if (paraStartFc < 0) paraStartFc = fc
      para += String.fromCharCode(ch)
    }
  }
  endParagraph()
  const footnotes = decodeFootnotes(wd, pieces, ccpText, ccpFtn, footnoteRefs)
  blocks.push(...footnotes)

  return {
    blocks,
    diagnostics: {
      pages: 1,
      scannedPages: 0,
      fontDamage: false,
      notes: [`source=doc`, `docPieces=${pieces.length}`, `docFootnotes=${footnotes.length}`],
    },
  }
}

/** 解析 Word 97-2003 二进制 .doc。失败统一抛 BrError('DOC_INVALID')。 */
export function parseDoc(buf: Buffer): DocParseResult {
  try {
    return parseDocInner(buf)
  } catch (e) {
    if (e instanceof BrError) throw e
    throw new BrError('DOC_INVALID', `doc 解析失败：${e instanceof Error ? e.message : String(e)}`, e)
  }
}
