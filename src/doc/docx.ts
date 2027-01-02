/**
 * src/doc/docx.ts —— .docx 解析（B0-02）。
 *
 * 口径（docs/CONTRACTS.md §1 + WBS B0-02）：
 *  - 用 src/util/zip.ts 的 zipRead 读包内 XML；自写轻量 XML 扫描（./xml.ts），不引第三方。
 *  - `w:p` 段落文本 = 该段所有 `w:t` 的拼接（不含 w:delText / w:instrText / w:tab / w:br；不含其内部
 *    `w:txbxContent` 子树——文本框内容另成块）。块 text 去掉首尾空白；空白段落不产生块。
 *  - 标题：`w:pPr/w:pStyle` 的 styleId 或其 styles.xml 名称形如 `Heading1..9` / `标题 1..9` / `h1..9`
 *    （大小写不敏感、可有空格）→ headingLevel 1..9；否则看 `w:pPr/w:outlineLvl`（0..8 → 1..9）。
 *    headingLevel == 1 是章边界（由 index.ts 的 assembleChapters 切章）。
 *  - `w:tbl`：每个表一个 `table` 块，行以 `\n` 分隔、单元格以 `\t` 分隔；docxParagraph = -1。
 *  - `word/footnotes.xml`（及 `word/endnotes.xml`）→ 每注一个 `footnote` 块，紧随引用它的段落之后发出
 *    （`w:footnoteReference` / `w:endnoteReference` 的 w:id）；无引用者追加在正文之后。分隔符注（type=separator 等）跳过。
 *  - `word/comments.xml` → 每个批注一个 `comment` 块，紧随含 `w:commentReference` 的段落之后。
 *  - `word/header*.xml` / `word/footer*.xml` → `header` / `footer` 块（逐段），按文件名尾号排序后追加在文末。
 *  - 修订：段落（或块级容器）含 `w:ins` / `w:del` / `w:moveFrom` / `w:moveTo` → excluded:'revision'。
 *  - 域：含 `w:fldSimple` 或 `w:instrText` → excluded:'field'。
 *  - 文本框：`w:txbxContent` 子树里的段落/表 → excluded:'textbox'（紧随宿主段落之后）。
 *    排除优先级：textbox > revision > field；被排除的块不再做标题/题注/参考文献识别。
 *  - docxParagraph = 该 `w:p` 在 word/document.xml 中**文档序**（深度优先、0 起，含表内与文本框内的 w:p）；
 *    表块与脚注/批注/页眉页脚块（不在 document.xml 的段落序里）为 -1。供写回定位。
 *  - 其他：`w:pStyle` 或样式名 = Caption/题注/图题/表题 → `figure_caption`；标题文本为「参考文献 / References …」
 *    时其后（直到下一个标题）的普通段落 → `reference`。
 *
 * 数值/行为均为确定性：同输入两次运行结果逐字段相同。
 */
import { BrError } from '../util/errors.ts'
import { zipRead } from '../util/zip.ts'
import { localName, parseXml, textOf, XmlDepthError } from './xml.ts'
import type { XmlNode } from './xml.ts'
import { isReferenceHeading } from './assemble.ts'
import type { BlockType } from '../contracts.ts'
import type { DocDiagnostics, DocParseResult, RawBlock } from './types.ts'
import { buildDocxIndex, locateInPart, locatorKey, type DocxLocatorRef, type DocxPackageIndex, type LocatedParagraph } from '../edit/docx-locator.ts'
import { ommlToLatex } from '../stem/omml-to-latex.ts'
import { cmpStr } from '../util/text.ts'

/**
 * B-10：从 .docx 正文中确定性抽取 OMML 公式（`<m:oMath>` / `<m:oMathPara>`）并转为 LaTeX。
 * 单条公式转换失败（不支持的 OMML 节点或畸形 XML）只跳过该条，不阻断整书解析。
 */
export function extractDocxOmmlFormulas(buf: Buffer): { formulaId: string; latex: string; xml: string; paraIndex: number }[] {
  const out: { formulaId: string; latex: string; xml: string; paraIndex: number }[] = []
  try {
    const entries = zipRead(buf)
    const docEntry = entries.find(e => e.name === 'word/document.xml')
    if (!docEntry) return out
    const xml = docEntry.data.toString('utf8')
    const pRe = /<w:p\b[^>]*>[\s\S]*?<\/w:p>/g
    let pm: RegExpExecArray | null
    let pi = 0
    while ((pm = pRe.exec(xml)) !== null) {
      const pXml = pm[0]
      const mRe = /<m:oMathPara\b[^>]*>[\s\S]*?<\/m:oMathPara>|<m:oMath\b[^>]*>[\s\S]*?<\/m:oMath>/g
      let mm: RegExpExecArray | null
      while ((mm = mRe.exec(pXml)) !== null) {
        try {
          const conv = ommlToLatex(mm[0])
          out.push({ formulaId: conv.formulaId, latex: conv.latex, xml: mm[0], paraIndex: pi })
        } catch { /* 不支持的 OMML 节点静默跳过 */ }
      }
      pi++
    }
  } catch { /* 非法 zip / xml 静默返回空 */ }
  return out
}

/**
 * v2.0 §3.4：为 parseDocx(buf).blocks 的每个块给出对应的多部件定位坐标（与 blocks 一一对应）。
 *
 * - 普通正文 / 标题 / 表内段落块：按 docxParagraph 从 word/document.xml 的段落序取；
 * - 表格块（text 为整表拼接；docxParagraph=-1）：按**表序**（w:tbl 文档序，第 k 个表块 ↔ 第 k 个 w:tbl）取
 *   该表首个有文本的 w:tc/w:p 的 { cellRef, tblIndex } 坐标（M-8：多表格必须带 tblIndex 才能跨表唯一）；
 * - 脚注 / 尾注 / 页眉 / 页脚 / 批注块：按块类型与序号从对应部件取；
 * - 匹配不上则返回 undefined（调用方按老口径 docxParagraph 处理）。
 *
 * 本函数只读、确定性，不改变 parseDocx 的既有返回结构。
 */
export function parseDocxLocators(buf: Buffer): (DocxLocatorRef | undefined)[] {
  const parsed = parseDocx(buf)
  const idx = buildDocxIndexFromBuffer(buf)
  const blocks = parsed.blocks
  const out: (DocxLocatorRef | undefined)[] = new Array(blocks.length).fill(undefined)
  const documentParas = idx.paragraphs.filter(p => p.partUri === 'word/document.xml')
  let fn = 0
  let hd = 0
  let ft = 0
  let cm = 0
  // M-8：表格块按表序（w:tbl 文档序）对齐 —— 第 k 个 table 块 ↔ 第 k 个 w:tbl（同表内多个单元格段落
  // 的 tblIndex 相同；取该表第一个 table-cell 段落，带 tblIndex 与之匹配）。
  const tableCellParas = idx.paragraphs.filter(p => p.kind === 'table-cell')
  const tableTblIndices = [...new Set(tableCellParas.map(p => p.tblIndex ?? 1))].sort((a, b) => a - b)
  let tblSeq = 0
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!
    if (b.type === 'table') {
      const wantTbl = tableTblIndices[tblSeq++] // 不存在（表内无文本）→ undefined
      const p = wantTbl === undefined ? undefined : tableCellParas.find(x => (x.tblIndex ?? 1) === wantTbl)
      out[i] = p
        ? { partUri: p.partUri, paraIndexInPart: p.paraIndexInPart, ...(p.cellRef ? { cellRef: p.cellRef } : {}), ...(p.tblIndex !== undefined ? { tblIndex: p.tblIndex } : {}) }
        : firstOfKind(idx, 'table-cell')
      continue
    }
    if (typeof b.docxParagraph === 'number' && b.docxParagraph >= 0) {
      const p = documentParas[b.docxParagraph]
      if (p) out[i] = { partUri: p.partUri, paraIndexInPart: p.paraIndexInPart, ...(p.cellRef ? { cellRef: p.cellRef } : {}) }
      continue
    }
    // 脚注 / 尾注在 parseDocx 里同为 type='footnote'：按块文本精确匹配部件内段落文本区分。
    const target = b.text.trim()
    const match = idx.paragraphs.find(p => p.text.trim() === target && (p.kind === 'footnote' || p.kind === 'endnote'))
    if (match) {
      out[i] = { partUri: match.partUri, paraIndexInPart: match.paraIndexInPart, ...(match.noteId !== undefined ? { noteId: match.noteId } : {}) }
      continue
    }
    if (b.type === 'footnote') out[i] = nthOfKind(idx, 'footnote', fn++)
    else if (b.type === 'header') out[i] = nthOfKind(idx, 'header', hd++)
    else if (b.type === 'footer') out[i] = nthOfKind(idx, 'footer', ft++)
    else if (b.type === 'comment') out[i] = nthOfKind(idx, 'comment', cm++)
  }
  return out
}

function firstOfKind(idx: { paragraphs: { kind: string; partUri: string; paraIndexInPart: number; cellRef?: string; noteId?: string; tblIndex?: number }[] }, kind: string): DocxLocatorRef | undefined {
  return nthOfKind(idx, kind, 0)
}

function nthOfKind(idx: { paragraphs: { kind: string; partUri: string; paraIndexInPart: number; cellRef?: string; noteId?: string; tblIndex?: number }[] }, kind: string, n: number): DocxLocatorRef | undefined {
  const p = idx.paragraphs.filter(x => x.kind === kind)[n]
  return p ? { partUri: p.partUri, paraIndexInPart: p.paraIndexInPart, ...(p.cellRef ? { cellRef: p.cellRef } : {}), ...(p.tblIndex !== undefined ? { tblIndex: p.tblIndex } : {}), ...(p.noteId !== undefined ? { noteId: p.noteId } : {}) } : undefined
}


function buildDocxIndexFromBuffer(buf: Buffer): DocxPackageIndex {
  const entries = zipRead(buf)
  const paragraphs: LocatedParagraph[] = []
  const byKey = new Map<string, LocatedParagraph>()
  for (const e of entries) {
    if (!/^word\/(document|footnotes|endnotes|comments|header\d*|footer\d*)\.xml$/i.test(e.name)) continue
    const ps = locateInPart(e.name, e.data.toString('utf8'))
    for (const p of ps) { paragraphs.push(p); byKey.set(locatorKey(p), p) }
  }
  return { sourcePath: '', partUris: entries.map(e => e.name), paragraphs, byKey }
}

// ------------------------------------------------------------------ 小工具

function attr(node: XmlNode, local: string): string | undefined {
  for (const k of Object.keys(node.attrs)) if (localName(k) === local) return node.attrs[k]
  return undefined
}

function childByLocal(node: XmlNode, local: string): XmlNode | undefined {
  for (const c of node.children) if (c.name !== '#text' && localName(c.name) === local) return c
  return undefined
}

/** 全部后代（深度优先、文档序）中局部名等于 local 的元素。 */
function collectByLocal(node: XmlNode, local: string, out: XmlNode[] = []): XmlNode[] {
  for (const c of node.children) {
    if (c.name === '#text') continue
    if (localName(c.name) === local) out.push(c)
    collectByLocal(c, local, out)
  }
  return out
}

// ------------------------------------------------------------------ 标题 / 题注样式

const HEADING_LABEL_RES: RegExp[] = [/^heading\s*([1-9])$/i, /^标题\s*([1-9])$/, /^h([1-9])$/i]
const CAPTION_LABEL_RE = /^(caption|题注|图题|表题)$/i

function levelFromStyleLabel(label: string | undefined): number | undefined {
  if (!label) return undefined
  const t = label.trim()
  for (const re of HEADING_LABEL_RES) {
    const m = re.exec(t)
    if (m) return Number(m[1])
  }
  return undefined
}

function styleIdOf(p: XmlNode): string | undefined {
  const pPr = childByLocal(p, 'pPr')
  if (!pPr) return undefined
  const ps = childByLocal(pPr, 'pStyle')
  return ps ? attr(ps, 'val') : undefined
}

function headingLevelOf(p: XmlNode, styles: Map<string, string>): number | undefined {
  const id = styleIdOf(p)
  if (id) {
    const byId = levelFromStyleLabel(id)
    if (byId !== undefined) return byId
    const byName = levelFromStyleLabel(styles.get(id))
    if (byName !== undefined) return byName
  }
  const pPr = childByLocal(p, 'pPr')
  const ol = pPr ? childByLocal(pPr, 'outlineLvl') : undefined
  if (ol) {
    const v = Number(attr(ol, 'val'))
    if (Number.isInteger(v) && v >= 0 && v <= 8) return v + 1
  }
  return undefined
}

function isCaptionStyle(p: XmlNode, styles: Map<string, string>): boolean {
  const id = styleIdOf(p)
  if (!id) return false
  return CAPTION_LABEL_RE.test(id.trim()) || CAPTION_LABEL_RE.test((styles.get(id) ?? '').trim())
}

// ------------------------------------------------------------------ 段落 / 表格文本

/**
 * `w:p` 的文本 = 所有 `w:t` 的拼接（文档序）。
 * 跳过 `w:txbxContent` 子树（文本框另成块）；`w:delText` / `w:instrText` / `w:tab` / `w:br` 不是 `w:t`，不参与。
 * 局部名 `t` 也覆盖公式里的 `m:t`。
 */
export function paragraphText(p: XmlNode): string {
  let out = ''
  const walk = (n: XmlNode): void => {
    for (const c of n.children) {
      if (c.name === '#text') continue
      const ln = localName(c.name)
      if (ln === 'txbxContent') continue
      if (ln === 't') { out += textOf(c); continue }
      walk(c)
    }
  }
  walk(p)
  return out
}

function cellText(tc: XmlNode): string {
  const parts: string[] = []
  const walk = (node: XmlNode): void => {
    for (const c of node.children) {
      if (c.name === '#text') continue
      const ln = localName(c.name)
      if (ln === 'p') {
        const t = paragraphText(c).trim()
        if (t) parts.push(t)
      } else if (ln === 'tbl') {
        const t = tableText(c).trim()
        if (t) parts.push(t.replace(/\s*\n\s*/g, ' / '))
      } else if (ln === 'sdt' || ln === 'sdtContent' || ln === 'customXml') {
        walk(c)
      }
    }
  }
  walk(tc)
  return parts.join(' ')
}

function rowText(tr: XmlNode): string {
  const cells: string[] = []
  const walk = (node: XmlNode): void => {
    for (const c of node.children) {
      if (c.name === '#text') continue
      const ln = localName(c.name)
      if (ln === 'tc') cells.push(cellText(c))
      else if (ln === 'sdt' || ln === 'sdtContent' || ln === 'customXml') walk(c)
    }
  }
  walk(tr)
  return cells.join('\t')
}

/** 表格文本：每行 `\t` 拼单元格、行间 `\n`。 */
export function tableText(tbl: XmlNode): string {
  const rows: string[] = []
  const walk = (node: XmlNode): void => {
    for (const c of node.children) {
      if (c.name === '#text') continue
      const ln = localName(c.name)
      if (ln === 'tr') rows.push(rowText(c))
      else if (ln === 'tbl' || ln === 'sdt' || ln === 'sdtContent' || ln === 'customXml') walk(c)
    }
  }
  walk(tbl)
  return rows.join('\n')
}

// ------------------------------------------------------------------ 子树扫描（排除标记 / 引用）

interface ScanInfo {
  hasRevision: boolean
  hasField: boolean
  /** `w:txbxContent` 根（不包含嵌套在另一个 textbox 里的） */
  textboxRoots: XmlNode[]
  footnoteRefs: string[]
  endnoteRefs: string[]
  commentRefs: string[]
}

function scanSubtree(root: XmlNode): ScanInfo {
  const info: ScanInfo = { hasRevision: false, hasField: false, textboxRoots: [], footnoteRefs: [], endnoteRefs: [], commentRefs: [] }
  const walk = (n: XmlNode): void => {
    for (const c of n.children) {
      if (c.name === '#text') continue
      const ln = localName(c.name)
      // D4：w:pPr / w:rPr 是「段落标记 / 字符格式」属性，其中的 w:ins / w:del 是修订的格式标记
      //（rPrChange、段落标记插入删除），不是内容区修订 → 不据此把整段标 excluded:'revision'
      if (ln === 'pPr' || ln === 'rPr') continue
      if (ln === 'txbxContent') { info.textboxRoots.push(c); continue }
      if (ln === 'AlternateContent') {
        // Word 对同一文本框会同时写 mc:Choice 与 mc:Fallback（两份同样的文字）→ 只取第一个分支，避免重复块
        const first = c.children.find(x => x.name !== '#text')
        if (first) walk(first)
        continue
      }
      if (ln === 'ins' || ln === 'del' || ln === 'moveFrom' || ln === 'moveTo') info.hasRevision = true
      else if (ln === 'fldSimple' || ln === 'instrText') info.hasField = true
      else if (ln === 'footnoteReference') { const id = attr(c, 'id'); if (id !== undefined) info.footnoteRefs.push(id) }
      else if (ln === 'endnoteReference') { const id = attr(c, 'id'); if (id !== undefined) info.endnoteRefs.push(id) }
      else if (ln === 'commentReference') { const id = attr(c, 'id'); if (id !== undefined) info.commentRefs.push(id) }
      walk(c)
    }
  }
  walk(root)
  return info
}

// ------------------------------------------------------------------ 解析状态

interface WalkCtx {
  inTextbox: boolean
  /** 祖先块级容器就是 w:ins / w:del（非标准但容错） */
  revision: boolean
}

interface DocxState {
  paraIndex: Map<XmlNode, number>
  styles: Map<string, string>
  /** key: 'fn:<id>' | 'en:<id>' | 'cm:<id>' → 模板块 */
  notes: Map<string, RawBlock>
  emitted: Set<string>
  refMode: boolean
}

function emitNote(st: DocxState, key: string, out: RawBlock[]): void {
  if (st.emitted.has(key)) return
  const blk = st.notes.get(key)
  if (!blk) return
  st.emitted.add(key)
  out.push({ ...blk })
}

function handleParagraph(p: XmlNode, ctx: WalkCtx, out: RawBlock[], st: DocxState): void {
  const scan = scanSubtree(p)
  const text = paragraphText(p).trim()
  const paraIndex = st.paraIndex.get(p) ?? -1

  let excluded: RawBlock['excluded'] | undefined
  if (ctx.inTextbox) excluded = 'textbox'
  else if (ctx.revision || scan.hasRevision) excluded = 'revision'
  else if (scan.hasField) excluded = 'field'

  if (text.length > 0) {
    let type: BlockType = 'paragraph'
    let headingLevel: number | undefined
    if (!excluded) {
      const lvl = headingLevelOf(p, st.styles)
      if (lvl !== undefined) {
        type = 'heading'
        headingLevel = lvl
        st.refMode = isReferenceHeading(text)
      } else if (isCaptionStyle(p, st.styles)) {
        type = 'figure_caption'
      } else if (st.refMode) {
        type = 'reference'
      }
    }
    const block: RawBlock = { type, text }
    if (headingLevel !== undefined) block.headingLevel = headingLevel
    block.docxParagraph = paraIndex
    if (excluded) block.excluded = excluded
    out.push(block)
  }

  // 文本框内容紧随宿主段落
  for (const tb of scan.textboxRoots) walkContainer(tb, { inTextbox: true, revision: false }, out, st)
  // 脚注 / 尾注 / 批注紧随引用它的段落
  for (const id of scan.footnoteRefs) emitNote(st, 'fn:' + id, out)
  for (const id of scan.endnoteRefs) emitNote(st, 'en:' + id, out)
  for (const id of scan.commentRefs) emitNote(st, 'cm:' + id, out)
}

function handleTable(tbl: XmlNode, ctx: WalkCtx, out: RawBlock[], st: DocxState): void {
  const scan = scanSubtree(tbl)
  const text = tableText(tbl).trim()
  if (text.length > 0) {
    const block: RawBlock = { type: 'table', text, docxParagraph: -1 }
    if (ctx.inTextbox) block.excluded = 'textbox'
    else if (ctx.revision || scan.hasRevision) block.excluded = 'revision'
    out.push(block)
  }
  for (const tb of scan.textboxRoots) walkContainer(tb, { inTextbox: true, revision: false }, out, st)
  for (const id of scan.footnoteRefs) emitNote(st, 'fn:' + id, out)
  for (const id of scan.endnoteRefs) emitNote(st, 'en:' + id, out)
  for (const id of scan.commentRefs) emitNote(st, 'cm:' + id, out)
}

/** 块级容器遍历：p / tbl / sdt(w:sdtContent) / customXml / 块级 ins|del。 */
function walkContainer(el: XmlNode, ctx: WalkCtx, out: RawBlock[], st: DocxState): void {
  for (const c of el.children) {
    if (c.name === '#text') continue
    const ln = localName(c.name)
    if (ln === 'p') handleParagraph(c, ctx, out, st)
    else if (ln === 'tbl') handleTable(c, ctx, out, st)
    else if (ln === 'sdt') {
      const sc = childByLocal(c, 'sdtContent')
      if (sc) walkContainer(sc, ctx, out, st)
    } else if (ln === 'sdtContent' || ln === 'customXml') walkContainer(c, ctx, out, st)
    else if (ln === 'txbxContent') {
      // D-117（r2 #6 补）：块级容器里直接出现的 w:txbxContent（如 AlternateContent/Choice 的直接子节点）→ 文本框内容照常输出
      walkContainer(c, { inTextbox: true, revision: ctx.revision }, out, st)
    }
    else if (ln === 'AlternateContent') {
      // D-117（F-13）：块级 mc:AlternateContent（Word 文本框 / 图形 / 兼容回退的常见包法）——
      // mc:Choice 与 mc:Fallback 是同一内容的两种表示，只取第一个分支（与 scanSubtree 的文本框口径一致），
      // 否则该子树内所有块（表格/段落）全部丢失。旧实现 walkContainer 不认 AlternateContent → 整段内容消失。
      const first = c.children.find(x => x.name !== '#text')
      if (first) walkContainer(first, ctx, out, st)
    }
    else if (ln === 'ins' || ln === 'del' || ln === 'moveFrom' || ln === 'moveTo') walkContainer(c, { inTextbox: ctx.inTextbox, revision: true }, out, st)
  }
}

// ------------------------------------------------------------------ 各部件

function parseStyles(xml: string | undefined): Map<string, string> {
  const m = new Map<string, string>()
  if (!xml) return m
  const root = parseXml(xml)
  for (const st of collectByLocal(root, 'style')) {
    const id = attr(st, 'styleId')
    if (!id) continue
    const nameEl = childByLocal(st, 'name')
    const nm = nameEl ? attr(nameEl, 'val') : undefined
    if (nm) m.set(id, nm)
  }
  return m
}

function noteParagraphsText(el: XmlNode): string {
  const parts: string[] = []
  for (const p of collectByLocal(el, 'p')) {
    const t = paragraphText(p).trim()
    if (t) parts.push(t)
  }
  return parts.join('\n').trim()
}

const NOTE_SKIP_TYPES = new Set(['separator', 'continuationSeparator', 'continuationNotice'])

function parseFootnoteEntries(xml: string, tags: string[]): { id: string; block: RawBlock }[] {
  const res: { id: string; block: RawBlock }[] = []
  const root = parseXml(xml)
  for (const tag of tags) {
    for (const el of collectByLocal(root, tag)) {
      if (NOTE_SKIP_TYPES.has((attr(el, 'type') ?? '').trim())) continue
      const id = attr(el, 'id')
      const text = noteParagraphsText(el)
      if (!id || !text) continue
      res.push({ id, block: { type: 'footnote', text, docxParagraph: -1 } })
    }
  }
  return res
}

function parseCommentEntries(xml: string): { id: string; block: RawBlock }[] {
  const res: { id: string; block: RawBlock }[] = []
  const root = parseXml(xml)
  for (const el of collectByLocal(root, 'comment')) {
    const id = attr(el, 'id')
    const text = noteParagraphsText(el)
    if (!id || !text) continue
    res.push({ id, block: { type: 'comment', text, docxParagraph: -1 } })
  }
  return res
}

function headerFooterBlocks(xml: string, type: 'header' | 'footer'): RawBlock[] {
  const out: RawBlock[] = []
  const root = parseXml(xml)
  for (const p of collectByLocal(root, 'p')) {
    const text = paragraphText(p).trim()
    if (text) out.push({ type, text, docxParagraph: -1 })
  }
  return out
}

function coreTitle(xml: string | undefined): string | undefined {
  if (!xml) return undefined
  const root = parseXml(xml)
  const titles = collectByLocal(root, 'title')
  for (const t of titles) {
    const s = textOf(t).trim()
    if (s) return s
  }
  return undefined
}

function numSuffix(name: string, base: 'header' | 'footer'): number {
  const m = new RegExp(`^word/${base}(\\d*)\\.xml$`, 'i').exec(name)
  if (!m) return -1
  return m[1] ? Number(m[1]) : 0
}

// ------------------------------------------------------------------ 入口

/**
 * 解析 .docx 包（Buffer 来自 zip）。返回扁平块序（headingLevel==1 即章边界，由 index.ts 切章）。
 * 包内缺 word/document.xml → 抛 BrError('DOCX_INVALID')。
 */
export function parseDocx(buf: Buffer): DocParseResult {
  try {
    return parseDocxInner(buf)
  } catch (e) {
    if (e instanceof BrError) throw e
    // 深层嵌套 XML（XmlDepthError）/ 畸形输入导致的栈溢出或其他意外 → 统一成 BrError，不把堆栈漏给调用方
    const why = e instanceof XmlDepthError ? '嵌套过深' : e instanceof Error ? e.message : String(e)
    throw new BrError('DOCX_INVALID', `docx 解析失败：${why}`, e)
  }
}

function parseDocxInner(buf: Buffer): DocParseResult {
  let entries: { name: string; data: Buffer }[]
  try {
    entries = zipRead(buf)
  } catch (e) {
    throw new BrError('DOCX_INVALID', 'docx 不是有效的 zip 包', e)
  }
  const files = new Map<string, Buffer>()
  const lower = new Map<string, string>()
  for (const e of entries) {
    const name = e.name.replace(/^\/+/, '')
    files.set(name, e.data)
    lower.set(name.toLowerCase(), name)
  }
  const get = (name: string): Buffer | undefined => {
    const exact = files.get(name)
    if (exact) return exact
    const real = lower.get(name.toLowerCase())
    return real ? files.get(real) : undefined
  }

  const docBuf = get('word/document.xml')
  if (!docBuf) throw new BrError('DOCX_INVALID', 'docx 中缺少 word/document.xml')
  const root = parseXml(docBuf.toString('utf8'))
  const body = collectByLocal(root, 'body')[0]
  if (!body) throw new BrError('DOCX_INVALID', 'word/document.xml 中缺少 w:body')

  const styles = parseStyles(get('word/styles.xml')?.toString('utf8'))

  // document.xml 中**全部** w:p 的文档序索引（含表内、文本框内）——写回定位用
  const paraIndex = new Map<XmlNode, number>()
  let pi = 0
  for (const p of collectByLocal(root, 'p')) paraIndex.set(p, pi++)

  const st: DocxState = { paraIndex, styles, notes: new Map(), emitted: new Set(), refMode: false }

  // 脚注 / 尾注 / 批注部件 → st.notes（按部件内顺序登记）
  const fnBuf = get('word/footnotes.xml')
  if (fnBuf) for (const e of parseFootnoteEntries(fnBuf.toString('utf8'), ['footnote'])) st.notes.set('fn:' + e.id, e.block)
  const enBuf = get('word/endnotes.xml')
  if (enBuf) for (const e of parseFootnoteEntries(enBuf.toString('utf8'), ['endnote'])) st.notes.set('en:' + e.id, e.block)
  const cmBuf = get('word/comments.xml')
  if (cmBuf) for (const e of parseCommentEntries(cmBuf.toString('utf8'))) st.notes.set('cm:' + e.id, e.block)

  const out: RawBlock[] = []
  walkContainer(body, { inTextbox: false, revision: false }, out, st)

  // 未被正文引用的脚注 / 尾注 / 批注：按登记顺序追加在正文之后
  for (const key of st.notes.keys()) {
    if (key.startsWith('cm:')) continue
    emitNote(st, key, out)
  }
  for (const key of st.notes.keys()) {
    if (!key.startsWith('cm:')) continue
    emitNote(st, key, out)
  }

  // 页眉 / 页脚：按尾号排序后追加
  const headerNames = entries.map(e => e.name.replace(/^\/+/, '')).filter(n => numSuffix(n, 'header') >= 0)
  headerNames.sort((a, b) => numSuffix(a, 'header') - numSuffix(b, 'header') || cmpStr(a, b))
  for (const n of headerNames) out.push(...headerFooterBlocks(files.get(n)!.toString('utf8'), 'header'))
  const footerNames = entries.map(e => e.name.replace(/^\/+/, '')).filter(n => numSuffix(n, 'footer') >= 0)
  footerNames.sort((a, b) => numSuffix(a, 'footer') - numSuffix(b, 'footer') || cmpStr(a, b))
  for (const n of footerNames) out.push(...headerFooterBlocks(files.get(n)!.toString('utf8'), 'footer'))

  // 诊断：页数 = 1 + 显式分页符 + 渲染分页标记
  let pages = 1
  for (const br of collectByLocal(root, 'br')) if (String(attr(br, 'type') ?? '').toLowerCase() === 'page') pages++
  pages += collectByLocal(root, 'lastRenderedPageBreak').length
  const hasText = out.some(b => b.text.trim().length > 0)
  let scannedPages = 0
  const notes: string[] = []
  if (!hasText) {
    scannedPages = pages
    notes.push('docx 无任何文本块：按扫描件处理（scannedRatio = 1）')
  }

  const diagnostics: DocDiagnostics = { pages, scannedPages, fontDamage: false, notes }
  const result: DocParseResult = { blocks: out, diagnostics }
  const t = coreTitle(get('docProps/core.xml')?.toString('utf8'))
  if (t) result.title = t
  if (!hasText) result.scanned = true
  return result
}
