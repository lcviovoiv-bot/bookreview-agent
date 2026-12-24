/**
 * src/edit/docx-locator.ts —— v2.0 §3.4 多部件 DOCX 定位器（炸弹7 完整版）。
 *
 * 废除单一 `docxParagraph: number` 的正文假设：把 .docx 包内的每一个可写文本段落
 * （word/document.xml 正文 / 表格 w:tc / word/footnotes.xml / word/endnotes.xml /
 * word/header*.xml / word/footer*.xml / word/comments.xml）映射为稳定的坐标：
 *
 *   DocxLocator { partUri, paraIndexInPart, cellRef?, noteId?, partUriHint? }
 *
 * - `partUri` 是包内成员名（如 `word/document.xml`、`word/header1.xml`）；
 * - `paraIndexInPart` 是该部件内 **文档序** w:p 的 0 起索引（表格单元格里的 w:p 也在内）；
 * - `cellRef` 为 `R{row}C{col}`，由 w:tbl → w:tr → w:tc 的文档序推导（单元格独立写回、不碰表格结构）；
 * - `noteId` 为 w:footnote/w:endnote/w:comment 的 w:id（多注同段仍可唯一定位）。
 *
 * 坐标是**稳定**的：同输入两次 locate 结果逐字段相同；只要源 docx 不被其他工具重排，
 * 部件名 + 部件内段序 + 单元格/注 id 在写回前后保持一致。
 *
 * 本模块只做**定位与坐标解析**，不写文件；文本/段/run 的偏移仍由 docx-track.ts 在
 * 具体部件 XML 上用同一套参数计算，避免两套扫描口径不一致。
 */
import { readFileSync } from 'node:fs'
import { zipRead } from '../util/zip.ts'
import { BrError } from '../util/errors.ts'
import { cmpStr } from '../util/text.ts'

/** 与 docx-track.ts 的 TrackedChange 扩展字段同形（独立声明，避免循环 import）。 */
export interface DocxLocatorRef {
  partUri: string
  paraIndexInPart: number
  /** 表格单元格坐标（R1C1 起）；仅当该 w:p 位于 w:tc 内时给出 */
  cellRef?: string
  /**
   * v2.0 / AUDIT-C M-8：该单元格所属**表格**在部件内的 1 起序号（w:tbl 文档序）。
   * 多表格文档里 `cellRef`（R1C1）在不同表之间重复，必须与 tblIndex 组合才是唯一单元格坐标。
   */
  tblIndex?: number
  /** 脚注/尾注/批注的 w:id（字符串） */
  noteId?: string
  /**
   * 可选：**段内**字符区间（覆盖 change.charStart/charEnd）。
   * 用于表格块（块文本 = 整表拼接）这类「块内偏移 ≠ 段内偏移」的场景：由 tableOffsetToCell 产出。
   */
  charStart?: number
  charEnd?: number
}

/** 部件内一个可写段落的定位结果（含稳定坐标与诊断信息）。 */
export interface LocatedParagraph extends DocxLocatorRef {
  /** w:p 元素在部件 XML 中的局部名（固定 'p'，保留字段供诊断） */
  kind: 'body' | 'table-cell' | 'footnote' | 'endnote' | 'header' | 'footer' | 'comment'
  /** 该段是否位于表格单元格内（与 cellRef 对应） */
  inTable: boolean
  /** 该段是否位于已有修订区/公式/域/文本框（写回层据此列入未处理区） */
  protected: boolean
  /** 保护原因（protected 为 true 时给出） */
  protectedReason?: string
  /** 段落拼接文本（w:t，跳过 m:t/w:delText/w:instrText/文本框，与 docx-track 文本口径一致） */
  text: string
  /** 第几个 run（文档序，仅诊断；写回层按 char 偏移重新切分） */
  runCount: number
}

export interface DocxPackageIndex {
  /** 源文件路径（绝对路径） */
  sourcePath: string
  /** 包内所有 XML 部件名（稳定排序） */
  partUris: string[]
  /** 可写段落（文档序：document.xml → footnotes → endnotes → header* → footer* → comments） */
  paragraphs: LocatedParagraph[]
  /** 按稳定 key 查询 */
  byKey: Map<string, LocatedParagraph>
}

/** 稳定定位 key：partUri + '#' + paraIndexInPart。 */
export function locatorKey(loc: DocxLocatorRef): string {
  return `${loc.partUri}#${loc.paraIndexInPart}`
}

/** 从定位结果生成可落盘到 BookMap / changes 的简洁字符串（便于审计与日志）。 */
export function formatLocator(loc: DocxLocatorRef): string {
  const bits = [loc.partUri, `p${loc.paraIndexInPart}`]
  if (loc.cellRef) bits.push(loc.cellRef)
  if (loc.noteId !== undefined) bits.push(`id=${loc.noteId}`)
  return bits.join(':')
}

/** 解析 formatLocator 生成的字符串（容许多余空格、缺 cellRef/noteId）。 */
export function parseLocator(s: string): DocxLocatorRef | undefined {
  const parts = s.split(':').map(x => x.trim()).filter(Boolean)
  if (parts.length < 2 || !/^p\d+$/.test(parts[1] ?? '')) return undefined
  const ref: DocxLocatorRef = { partUri: parts[0]!, paraIndexInPart: Number((parts[1] ?? '').slice(1)) }
  for (const p of parts.slice(2)) {
    if (/^R\d+C\d+$/.test(p)) ref.cellRef = p
    else if (/^id=/.test(p)) ref.noteId = p.slice(3)
  }
  return ref
}

// ------------------------------------------------------------------ 轻量 XML 扫描（与 docx-track 同口径）

interface El {
  name: string
  local: string
  prefix: string
  start: number
  end: number
  innerStart: number
  innerEnd: number
  parent: number
  children: number[]
}

/** 扫描 XML 元素（带偏移，不改写字节）；跳过注释 / CDATA / PI / doctype。 */
function scanElements(xml: string): El[] {
  const els: El[] = []
  const stack: number[] = []
  const n = xml.length
  let i = 0
  while (i < n) {
    const lt = xml.indexOf('<', i)
    if (lt < 0) break
    const skipTo = (marker: string, from: number): number => {
      const e = xml.indexOf(marker, from)
      return e < 0 ? n : e + marker.length
    }
    if (xml.startsWith('<!--', lt)) { i = skipTo('-->', lt + 4); continue }
    if (xml.startsWith('<![CDATA[', lt)) { i = skipTo(']]>', lt + 9); continue }
    if (xml.startsWith('<?', lt) || xml.startsWith('<!', lt)) { i = skipTo('>', lt + 2); continue }
    let j = lt + 1
    let quote = ''
    for (; j < n; j++) {
      const c = xml.charAt(j)
      if (quote) { if (c === quote) quote = '' }
      else if (c === '"' || c === "'") quote = c
      else if (c === '>') break
    }
    if (j >= n) break
    const raw = xml.slice(lt + 1, j)
    const gt = j + 1
    i = gt
    if (raw.startsWith('/')) {
      const name = raw.slice(1).trim()
      for (let k = stack.length - 1; k >= 0; k--) {
        if (els[stack[k]!]!.name === name) {
          const e = els[stack[k]!]!
          e.end = gt
          e.innerEnd = lt
          stack.length = k
          break
        }
      }
      continue
    }
    const body = raw.endsWith('/') ? raw.slice(0, -1) : raw
    let p = 0
    while (p < body.length && !/\s/.test(body.charAt(p))) p++
    const name = body.slice(0, p)
    if (!name) continue
    const colon = name.lastIndexOf(':')
    const parent = stack.length > 0 ? stack[stack.length - 1]! : -1
    els.push({
      name, local: colon < 0 ? name : name.slice(colon + 1), prefix: colon < 0 ? '' : name.slice(0, colon),
      start: lt, end: gt, innerStart: gt, innerEnd: gt, parent, children: [],
    })
    if (parent >= 0) els[parent]!.children.push(els.length - 1)
    if (!raw.endsWith('/')) stack.push(els.length - 1)
  }
  for (const idx of stack) {
    const e = els[idx]!
    e.end = n
    e.innerEnd = n
  }
  return els
}

function hasAncestorLocal(els: El[], j: number, locals: string[]): boolean {
  let k = els[j]!.parent
  while (k >= 0) {
    if (locals.includes(els[k]!.local)) return true
    k = els[k]!.parent
  }
  return false
}

function attrOf(xml: string, e: El, local: string): string | undefined {
  const raw = xml.slice(e.start, e.innerStart)
  const re = new RegExp(`(?:^|\\s)(?:[A-Za-z_][\\w.-]*:)?${local}\\s*=\\s*(['"])(.*?)\\1`)
  return re.exec(raw)?.[2]
}

/** 与 docx-track.ts 字段级一致的保护集合（OMML / 域 / 修订 / 文本框）。 */
const PROTECTED_ANCESTORS = ['ins', 'del', 'moveFrom', 'moveTo', 'fldSimple', 'oMath', 'oMathPara']

/** 段落文本：只拼普通 w:t，跳过 m:t / delText / instrText / 文本框子树。 */
function paragraphText(xml: string, els: El[], pIdx: number): { text: string; runCount: number; protectedReason?: string; hasField: boolean; hasFldChar: boolean; hasFormula: boolean } {
  const p = els[pIdx]!
  let text = ''
  let runCount = 0
  let hasField = false
  let hasFldChar = false
  let hasFormula = false
  let protectedReason: string | undefined
  if (hasAncestorLocal(els, pIdx, ['txbxContent'])) protectedReason = '文本框（w:txbxContent）'
  for (let j = pIdx + 1; j < els.length && els[j]!.start < p.end; j++) {
    const t = els[j]!
    if (t.local === 'instrText' || t.local === 'fldChar') hasField = true
    if (t.local === 'fldChar') hasFldChar = true
    if (t.local === 'oMath' || t.local === 'oMathPara') hasFormula = true
    if (t.local === 'r' && t.prefix === 'w') runCount++
    if (t.local !== 't' || t.prefix !== 'w' || t.parent < 0) continue
    const par = els[t.parent]!
    if (par.local !== 'r' || par.prefix !== 'w') continue
    if (hasAncestorLocal(els, j, ['txbxContent'])) continue
    if (hasAncestorLocal(els, j, ['oMath', 'oMathPara'])) continue
    if (!protectedReason) {
      if (hasAncestorLocal(els, j, ['fldSimple'])) protectedReason = '域代码（w:fldSimple）'
      else if (hasAncestorLocal(els, j, ['ins', 'del', 'moveFrom', 'moveTo'])) protectedReason = '已有修订区'
    }
    text += decode(xml.slice(t.innerStart, t.innerEnd))
  }
  if (hasFormula && !protectedReason) protectedReason = 'OMML 公式（m:oMath / m:oMathPara，整段跳过）'
  if (hasField && !protectedReason) protectedReason = hasFldChar ? '复杂域（w:fldChar）' : '域代码（w:instrText）'
  if (PROTECTED_ANCESTORS.some(x => hasAncestorLocal(els, pIdx, [x])) && !protectedReason) {
    protectedReason = '已有修订区 / 域代码容器'
  }
  return { text, runCount, protectedReason, hasField, hasFldChar, hasFormula }
}

function decode(s: string): string {
  if (s.indexOf('&') < 0) return s
  return s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (m, g: string) => {
    if (g === 'amp') return '&'
    if (g === 'lt') return '<'
    if (g === 'gt') return '>'
    if (g === 'quot') return '"'
    if (g === 'apos') return "'"
    if (g.startsWith('#x') || g.startsWith('#X')) return String.fromCodePoint(parseInt(g.slice(2), 16))
    if (g.startsWith('#')) return String.fromCodePoint(parseInt(g.slice(1), 10))
    return m
  })
}

/** 表格单元格坐标：从 w:p 向上找 w:tc，再数它在 w:tr / w:tbl 中的序号（tblIndex = 1 起的 w:tbl 文档序）。 */
function cellRefOf(els: El[], pIdx: number): { cellRef: string; tblIndex: number } | undefined {
  let tc = els[pIdx]!.parent
  while (tc >= 0 && els[tc]!.local !== 'tc') tc = els[tc]!.parent
  if (tc < 0) return undefined
  let tr = els[tc]!.parent
  // OOXML 常在 w:tbl 与 w:tr 之间插 w:tbody/sdtContent；向上找到最近 w:tr。
  while (tr >= 0 && els[tr]!.local !== 'tr') tr = els[tr]!.parent
  if (tr < 0) return undefined
  let tbl = els[tr]!.parent
  while (tbl >= 0 && els[tbl]!.local !== 'tbl') tbl = els[tbl]!.parent
  if (tbl < 0) return undefined
  const rowEls = els[tbl]!.children.filter(c => els[c]!.local === 'tr')
  // 单元格可能嵌在 w:tr 下的 w:tc / w:sdt 容器中；取 w:tr 下所有 w:tc 的文档序位置。
  const cellEls: number[] = []
  const collectCells = (n: number): void => {
    for (const c of els[n]!.children) {
      if (els[c]!.local === 'tc') cellEls.push(c)
      else if (els[c]!.local === 'sdt' || els[c]!.local === 'sdtContent') collectCells(c)
    }
  }
  collectCells(tr)
  const row = rowEls.indexOf(tr) + 1
  const col = cellEls.indexOf(tc) + 1
  if (row < 1 || col < 1) return undefined
  // M-8：多表格文档里 cellRef（R1C1）在不同 w:tbl 间重复 → 补 tblIndex（该 w:tbl 在部件内 w:tbl 文档序，1 起）。
  // 嵌套表（w:tc 内的 w:tbl）也用「部件内 w:tbl 文档序」——与外层表同样唯一可辨。
  let tblIndex = 0
  for (let k = 0; k <= tbl && k < els.length; k++) if (els[k]!.local === 'tbl') tblIndex++
  return { cellRef: `R${row}C${col}`, tblIndex }
}

/** 祖先 w:footnote / w:endnote / w:comment 的 w:id。 */
function ancestorNoteId(xml: string, els: El[], pIdx: number): { kind: 'footnote' | 'endnote' | 'comment'; id?: string } | undefined {
  let k = els[pIdx]!.parent
  while (k >= 0) {
    const e = els[k]!
    if (e.local === 'footnote' || e.local === 'endnote' || e.local === 'comment') {
      return { kind: e.local, id: attrOf(xml, e, 'id') }
    }
    k = e.parent
  }
  return undefined
}

const NOTE_SKIP_TYPES = new Set(['separator', 'continuationSeparator', 'continuationNotice'])

function isSeparatorNote(xml: string, els: El[], pIdx: number): boolean {
  let k = els[pIdx]!.parent
  while (k >= 0) {
    const e = els[k]!
    if (e.local === 'footnote' || e.local === 'endnote') {
      const type = attrOf(xml, e, 'type') ?? ''
      return NOTE_SKIP_TYPES.has(type.trim())
    }
    k = e.parent
  }
  return false
}

/** 从部件名推导段落归属类型。 */
function partKind(partUri: string): LocatedParagraph['kind'] {
  if (/^word\/header\d*\.xml$/i.test(partUri)) return 'header'
  if (/^word\/footer\d*\.xml$/i.test(partUri)) return 'footer'
  if (/^word\/footnotes\.xml$/i.test(partUri)) return 'footnote'
  if (/^word\/endnotes\.xml$/i.test(partUri)) return 'endnote'
  if (/^word\/comments\.xml$/i.test(partUri)) return 'comment'
  return 'body'
}

/** 扫描单个部件的全部 w:p，返回带稳定坐标的段落列表。
 *  索引 = 该部件内**全部** w:p 的文档序（含分隔符注的 w:p），与 docx-track.ts 的 collectParagraphs 同口径。 */
export function locateInPart(partUri: string, xml: string): LocatedParagraph[] {
  const els = scanElements(xml)
  const out: LocatedParagraph[] = []
  let pi = 0
  for (let i = 0; i < els.length; i++) {
    if (els[i]!.local !== 'p') continue
    const idx = pi++
    if (isSeparatorNote(xml, els, i)) continue // 分隔符注不产生块（docx.ts 跳过），仍占段序
    const info = paragraphText(xml, els, i)
    const cell = cellRefOf(els, i)
    const cellRef = cell?.cellRef
    const note = ancestorNoteId(xml, els, i)
    const kind: LocatedParagraph['kind'] = note?.kind ?? (cellRef ? 'table-cell' : partKind(partUri))
    const loc: LocatedParagraph = {
      partUri,
      paraIndexInPart: idx,
      ...(cellRef ? { cellRef } : {}),
      ...(cell ? { tblIndex: cell.tblIndex } : {}),
      ...(note?.id !== undefined ? { noteId: note.id } : {}),
      kind,
      inTable: Boolean(cellRef),
      protected: Boolean(info.protectedReason),
      ...(info.protectedReason ? { protectedReason: info.protectedReason } : {}),
      text: info.text,
      runCount: info.runCount,
    }
    out.push(loc)
  }
  return out
}

/** 从 .docx 包建立全部件定位索引。 */
export function buildDocxIndex(sourcePath: string): DocxPackageIndex {
  let buf: Buffer
  try {
    buf = readFileSync(sourcePath)
  } catch (e) {
    throw new BrError('EDIT_SOURCE_MISSING', `读不到原稿：${sourcePath}`, e)
  }
  const entries = zipRead(buf)
  if (!entries.some(e => e.name === 'word/document.xml')) {
    throw new BrError('EDIT_INVALID_DOCX', `包内缺少 word/document.xml：${sourcePath}`)
  }
  const order = (a: string, b: string): number => {
    const rank = (n: string): number => {
      if (n === 'word/document.xml') return 0
      if (n === 'word/footnotes.xml') return 1
      if (n === 'word/endnotes.xml') return 2
      if (/^word\/header\d*\.xml$/i.test(n)) return 3
      if (/^word\/footer\d*\.xml$/i.test(n)) return 4
      if (n === 'word/comments.xml') return 5
      return 9
    }
    return rank(a) - rank(b) || cmpStr(a, b)
  }
  const relevant = entries
    .filter(e => /^word\/(document|footnotes|endnotes|comments|header\d*|footer\d*)\.xml$/i.test(e.name))
    .sort((a, b) => order(a.name, b.name))
  const paragraphs: LocatedParagraph[] = []
  const byKey = new Map<string, LocatedParagraph>()
  for (const e of relevant) {
    for (const p of locateInPart(e.name, e.data.toString('utf8'))) {
      paragraphs.push(p)
      byKey.set(locatorKey(p), p)
    }
  }
  return {
    sourcePath,
    partUris: relevant.map(e => e.name),
    paragraphs,
    byKey,
  }
}

/** 由 blockId + BookMap 扩展字段得到定位（docx-track.ts 供入）。 */
export function locatorFromBlockExtra(extra: unknown): DocxLocatorRef | undefined {
  if (!extra || typeof extra !== 'object') return undefined
  const o = extra as Record<string, unknown>
  if (typeof o.partUri !== 'string' || !Number.isInteger(o.paraIndexInPart) || (o.paraIndexInPart as number) < 0) return undefined
  const ref: DocxLocatorRef = { partUri: o.partUri, paraIndexInPart: o.paraIndexInPart as number }
  if (typeof o.cellRef === 'string') ref.cellRef = o.cellRef
  if (typeof o.noteId === 'string') ref.noteId = o.noteId
  return ref
}

// ------------------------------------------------------------------ 表格块偏移 → 单元格坐标（v2.0 §3.4 cellMap）

/**
 * 把「表格块文本」(docx.ts: tableText(...).trim(), 行以 \n、单元格以 \t 拼接) 内的字符区间
 * 映射到 cellRef + 单元格段落内的局部偏移。
 *
 * 返回 undefined 表示区间跨单元格 / 落在分隔符上（调用方按整段无法精确写回处理）。
 * 单元格段落文本 = 该 w:tc 内 w:p 文本按 \n 拼接后 trim（与 docx.ts 的段落文本口径一致）；
 * 传入 cells 时用真实单元格段落文本做校准，保证局部偏移与 docx-track 的段落文本可比。
 */
export function tableOffsetToCell(
  blockText: string,
  charStart: number,
  charEnd: number,
): { row: number; col: number; cellRef: string; localStart: number; localEnd: number } | undefined {
  const lead = blockText.length - blockText.trimStart().length
  const cs = Math.max(0, charStart - lead)
  const ce = Math.max(cs, charEnd - lead)
  if (ce > blockText.length) return undefined
  // 遍历行/列，找出包含 [cs, ce) 的单元格
  let pos = 0
  const rows = blockText.split('\n')
  for (let r = 0; r < rows.length; r++) {
    const cols = rows[r]!.split('\t')
    let cpos = pos
    for (let c = 0; c < cols.length; c++) {
      const cellText = cols[c]!
      const cellStart = cpos
      const cellEnd = cpos + cellText.length
      if (cs >= cellStart && ce <= cellEnd) {
        const localStart = cs - cellStart
        const localEnd = ce - cellStart
        // 单元格文本去首尾空白后与段落文本对齐（docx.ts 段落文本 = trim 后）
        const trimLead = cellText.length - cellText.trimStart().length
        return { row: r + 1, col: c + 1, cellRef: `R${r + 1}C${c + 1}`, localStart: localStart - trimLead, localEnd: localEnd - trimLead }
      }
      cpos = cellEnd + 1 // 跳过 '\t'
    }
    pos = cpos // cpos 已在末尾单元格后 +1（跨过 '\n' 或行末结束）
  }
  return undefined
}
