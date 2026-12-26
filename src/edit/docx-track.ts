/**
 * src/edit/docx-track.ts —— 导出通道一：带修订标记（w:ins / w:del）的 .docx 写回（B5）。
 *
 * 口径（v1.7 §8「写回约束」）：
 *  - 只改 `word/document.xml`，其余成员原样写出；outPath === sourcePath → BrError('EDIT_OVERWRITE')（不覆盖原稿）。
 *  - 定位：优先 change.docxParagraph，否则 BookMap 块 docxParagraph；都没有 → problem 跳过。
 *  - 段落文本 = 该 w:p 的直接文本 run（w:r 下的 w:t）拼接；跳过 w:txbxContent / w:delText / w:instrText
 *    以及嵌套的 w:p / w:tbl 子树。old !== 文本.slice(charStart,charEnd) → problem 跳过，不改。
 *    兼容 src/doc/docx.ts「块文本去首尾空白」：首部空白被裁掉时按裁掉的长度平移偏移再比一次。
 *  - 跨 run 切分：被覆盖的 run 拆成 前段 run / 被改段 / 后段 run；被改段恒包成 **一个** w:del（内含各被改 run
 *    各自的 <w:r>{原 rPr}<w:delText>…</w:delText></w:r>）+ **一个** w:ins（rPr 取首个被改 run 的原文）；
 *    new 为空串则不写 ins。剩余内容按原顺序原样保留，不重排、不重复。
 *  - 实现是**字符串级**（带偏移的元素扫描），写回时保留原 XML 其余字节。
 *  - 写完自检：重读 outPath，`<w:ins ` / `<w:del ` 增量 == 预期（每条 applied：new 非空 → 1 个 ins；
 *    old 非空 → 1 个 del；纯删无 ins、纯插入无 del），w:p 起始标签总数不变。
 *  - **同段同 run 的多条改动**：一趟里只能切分一条（span 会重叠），其余**不放弃**，而是在更新后的 XML 上
 *    下一趟重试（偏移按同段已应用编辑的长度差累计平移）；每条改动恒 1 del + 1 ins。趟数上限 = 条目数 + 2。
 *  - **代理对保护**：区间边界落在高低代理之间 → 记 problem 并跳过（宁可不改，不产出孤立代理）。
 *  - **未处理区**（方案 §8）：落在已有修订区（w:ins / w:del / w:moveFrom / w:moveTo）、域代码（w:fldSimple /
 *    w:instrText / w:fldChar）的改动**默认跳过**，记 problem 并进 `unprocessed` 清单（不写、不记账）。
 *  - 返回 `appliedIndexes`（实际写入的 changes 下标）：调用方**必须按它逐条记账**，保证账本与成稿一致。
 *
 * v2.0 §3.4（炸弹7 完整版）扩展 —— 多部件 DocxLocator + 原生批注写回：
 *  - `TrackedChange.locator = { partUri, paraIndexInPart, cellRef?, noteId? }`（src/edit/docx-locator.ts）
 *    优先于 docxParagraph：可定位 word/document.xml 正文 + w:tc 表格单元格 + footnotes / endnotes /
 *    header* / footer* / comments 诸部件；不传 locator 的老调用方行为与 v1.7 完全一致（只改 document.xml）。
 *  - 每个部件独立跑同一套多趟切分引擎（runPartPasses）：OMML 整段跳过 / w:fldChar 嵌套栈 / 已有修订区 /
 *    代理对 / 同段同 run 重试等 Phase 0 保护逐字保留；w:ins / w:del 的 w:id 跨部件统一递增、不撞号。
 *  - 自检改为**跨部件**：对所有含 w:p 的部件比较 w:p 数与 w:ins/w:del 增量总和。
 *  - `comments: ReviewCommentInput[]` → 写 word/comments.xml（w:comment，按 4 类 w:author 分层：`审校·自动编校` /
 *    `审校·合规核准` / `编辑手改` / `全书体例统一`），
 *    在锚点段插入 w:commentRangeStart / w:commentRangeEnd / w:commentReference，并补 [Content_Types] Override
 *    与 word/_rels/document.xml.rels 关系；与修订痕迹同存一份 .docx（单文件合成导出）。
 *  - `reviewCommentsToDocxComments(review, …)` 把 review.json 批注映射为 ReviewCommentInput（按 4 类 w:author 分层映射）。
 *
 * v2.0 §3.5.3 / AUDIT-C B-12：4 类 `w:author` 分层（不再硬编码单一 'bookreview'）：
 *   · `审校·自动编校` —— A 类自动编校（auto / confirm 系统替换：规则、机械、已确认 K 包修订）；
 *   · `审校·合规核准` —— 合规类（compliance 类条目：origin 'rule_k' / 合规 category / risk 待核）；
 *   · `编辑手改`     —— 人工 edit 通道（channel === 'human'）；
 *   · `全书体例统一` —— format 支线（全书体例统一，channel === 'format' / source === 'format'）。
 * 由 `AUTHOR_BY_KIND` 常量与 `authorForChange(change)` 确定性决定；未标注者默认 `审校·自动编校`。
 *
 * v2.0 §3.4 / AUdit-C M-9 / M-10 补充：
 *  - M-10：含 OMML 公式的段落整段跳过并列入未处理区（保守隔离，绝不切分公式子树 m:oMath / m:oMathPara；
 *    与 245 行 / 591 行 / docx-locator.ts:221 的 protectedReason 一致）；
 *  - M-9：原生批注锚点偏移按「该段已插入修订的长度差」平移（同段内已有 w:ins/w:del 改变段文本长度）；
 *    表格块锚点 → 按 cellRef / 单元格段映射到具体单元格段落再插 commentRangeStart/End。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { BrError } from '../util/errors.ts'
import { zipRead, zipWrite } from '../util/zip.ts'
import { decodeXmlEntities } from '../doc/xml.ts'
import type { BookMap } from '../contracts.ts'
import type { ReviewDocument } from '../contracts.ts'
import { buildDocxIndex, locatorKey, type DocxLocatorRef, type LocatedParagraph } from './docx-locator.ts'

/** v2.0 §3.4：多部件定位（正文 / 表格单元格 / 脚注尾注 / 页眉页脚 / 批注）。 */
export interface DocxChangeLocator extends DocxLocatorRef {}

export interface ReviewCommentInput {
  /** 稳定批注 id（ review.json 的 commentId），用于 w:id 与锚点配对 */
  id: string
  /** w:author（4 类分层：审校·自动编校 / 审校·合规核准 / 编辑手改 / 全书体例统一） */
  author: string
  /** 批注正文（写到 word/comments.xml 的 w:t） */
  text: string
  /** 可选：批注日期（ISO），缺省用导出时刻 */
  date?: string
  /** 批注锚点（段落定位 + 块内字符区间）；没有锚点则只写 comments 部件不插引用 */
  anchor?: DocxLocatorRef & { charStart: number; charEnd: number }
  /** 批注首字母缩写（w:initials），缺省取 author 首字符 */
  initials?: string
}

export interface TrackedChange {
  commentId?: string
  blockId: string
  charStart: number
  charEnd: number
  old: string
  new: string
  docxParagraph?: number
  /**
   * v2.0 §3.4 多部件定位坐标（优先于 docxParagraph）：
   * `{ partUri, paraIndexInPart, cellRef?, noteId? }`。
   * partUri ∈ word/document.xml | word/footnotes.xml | word/endnotes.xml | word/header*.xml | word/footer*.xml | word/comments.xml。
   */
  locator?: DocxLocatorRef
  /**
   * v2.0 §3.5.3（B-12）：w:author 分层（4 类）。
   * 缺省按通道推断：`审校·自动编校`（系统替换）；合规类 → `审校·合规核准`；human → `编辑手改`；format → `全书体例统一`。
   */
  author?: string
  /** 可选：来源类型（human / format / compliance / auto）；缺省由调用方在 systemChange 里设定 */
  authorKind?: ChangeAuthorKind
}

/** v2.0 §3.5.3：4 类 w:author 分层（AUDIT-C B-12；不得再硬编码 'bookreview'）。 */
export const AUTHOR_AUTO = '审校·自动编校'
export const AUTHOR_COMPLIANCE = '审校·合规核准'
export const AUTHOR_HUMAN = '编辑手改'
export const AUTHOR_FORMAT = '全书体例统一'
export const CHANGE_AUTHORS = [AUTHOR_AUTO, AUTHOR_COMPLIANCE, AUTHOR_HUMAN, AUTHOR_FORMAT] as const
export type ChangeAuthorKind = 'auto' | 'compliance' | 'human' | 'format'
export const AUTHOR_BY_KIND: Readonly<Record<ChangeAuthorKind, string>> = {
  auto: AUTHOR_AUTO,
  compliance: AUTHOR_COMPLIANCE,
  human: AUTHOR_HUMAN,
  format: AUTHOR_FORMAT,
}
/** 由 authorKind（或显式 author）取 w:author；缺省 `审校·自动编校`。 */
export function authorForChange(c: { author?: string; authorKind?: ChangeAuthorKind }): string {
  if (typeof c.author === 'string' && c.author.trim()) return c.author.trim()
  if (c.authorKind && AUTHOR_BY_KIND[c.authorKind]) return AUTHOR_BY_KIND[c.authorKind]
  return AUTHOR_AUTO
}

export interface TrackedExportResult {
  ok: boolean
  applied: number
  problems: string[]
  /**
   * 「未处理区」清单（方案 §8 写回约束）：落在文本框 / 域代码 / 已有修订区的改动，逐条列 `{index, blockId, reason}`。
   * 这些条目**未写入成稿**，调用方不得记入账本。
   */
  unprocessed?: { index: number; blockId: string; reason: string }[]
  /**
   * 实际写入成稿的 `input.changes` 下标（升序）。**账本必须按它逐条记**，否则 changes.jsonl 会出现
   * 成稿里不存在的改动（rev-b5fc D1）。缺省（老调用方未读）时退化为 `applied` 计数。
   */
  appliedIndexes?: number[]
  /** v2.0 §3.4：各部件实际被改动的段落定位（审计：多部件覆盖证据） */
  touchedParts?: { partUri: string; count: number }[]
  /** v2.0 §3.4：原生 word/comments.xml 写入结果 */
  comments?: { written: number; byAuthor: Record<string, number>; anchored: number }
}

const DOC_PART = 'word/document.xml'

/** XML 转义（& < > "），用于插入的文本与属性值。 */
export function escapeXml(s: string): string {
  return s.replace(/[&<>"]/g, (c: string) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;'))
}

// ------------------------------------------------------------------ 带偏移的元素扫描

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

/** 扫描出全部元素（文档序），带字节偏移；不改写任何字节。 */
function scanElements(xml: string): El[] {
  const els: El[] = []
  const stack: number[] = []
  const n = xml.length
  let i = 0
  while (i < n) {
    const lt = xml.indexOf('<', i)
    if (lt < 0) break
    const skipTo = (marker: string, from: number): number => { const e = xml.indexOf(marker, from); return e < 0 ? n : e + marker.length }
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
        if (els[stack[k]!]!.name === name) { const e = els[stack[k]!]!; e.end = gt; e.innerEnd = lt; stack.length = k; break }
      }
      continue
    }
    const body = raw.endsWith('/') ? raw.slice(0, -1) : raw
    let p = 0
    while (p < body.length && !/\s/.test(body.charAt(p))) p++
    const name = body.slice(0, p)
    if (!name) continue
    const k = name.lastIndexOf(':')
    const parent = stack.length > 0 ? stack[stack.length - 1]! : -1
    els.push({
      name, local: k < 0 ? name : name.slice(k + 1), prefix: k < 0 ? '' : name.slice(0, k),
      start: lt, end: gt, innerStart: gt, innerEnd: gt, parent, children: [],
    })
    if (parent >= 0) els[parent]!.children.push(els.length - 1)
    if (!raw.endsWith('/')) stack.push(els.length - 1)
  }
  for (const idx of stack) { const e = els[idx]!; e.end = n; e.innerEnd = n }
  return els
}

/** 从 j 向上到（不含）stop 之间是否存在局部名在 locals 里的祖先。 */
function hasAncestorLocal(els: El[], j: number, stop: number, locals: string[]): boolean {
  let k = els[j]!.parent
  while (k >= 0 && k !== stop) {
    if (locals.includes(els[k]!.local)) return true
    k = els[k]!.parent
  }
  return false
}

// ------------------------------------------------------------------ 段落 / 文本 run

interface Seg { tIdx: number; rIdx: number; text: string; pStart: number; pEnd: number; protected: boolean; why: string }
interface Para {
  start: number
  end: number
  text: string
  segs: Seg[]
  hasField: boolean
  hasFldChar: boolean
  inTextbox: boolean
  hasDeletion: boolean
  hasFormula: boolean
}

/** 已有修订容器 / 域代码容器：落在其中的文本**不得再写**（会产出嵌套 w:ins / w:del）。 */
const PROTECTED_ANCESTORS = ['ins', 'del', 'moveFrom', 'moveTo', 'fldSimple', 'oMath', 'oMathPara']

/**
 * 文档序的 w:p（深度优先，含表内与文本框内的 w:p —— 与 src/doc/docx.ts 的 docxParagraph 口径一致）。
 *
 * 文本口径不变（w:t 拼接），但每个 seg 记 `protected`：
 *   · 祖先链上有 w:ins / w:del / w:moveFrom / w:moveTo / w:fldSimple / m:oMath / m:oMathPara
 *     → 已有修订区 / 域代码容器 / OMML 公式（公式整体隔离，绝不切分）；
 *   · 段落内出现 w:instrText / w:fldChar（复杂域）→ `hasField`，具体受保护文本由嵌套栈判定；
 *   · 段落内出现 m:oMath / m:oMathPara → `hasFormula`，整段跳过并列入未处理区（M-10 冻结口径，
 *     绝不切分含公式的段落；与 44 行、591 行及 docx-locator.ts:221 的 protectedReason 一致）。
 * 方案 §8「写回约束」：文本框 / 公式 / 域代码 / 已有修订区**默认跳过并列入「未处理区」清单**。
 */
function collectParagraphs(xml: string, els: El[]): Para[] {
  const out: Para[] = []
  for (let i = 0; i < els.length; i++) {
    const p = els[i]!
    if (p.local !== 'p') continue
    const segs: Seg[] = []
    let text = ''
    let hasField = false
    let hasFldChar = false
    let hasFormula = false
    // 该 w:p 自身是否位于文本框内（祖先链含 w:txbxContent）。
    // 方案 §8「文本框默认跳过并列入未处理区」：文本框**内层段落**有自己的 w:t，
    // 「宿主段文本为空」这条判据挡不住它（rev-b4-recheck3 缺陷 2）——
    // 实测 docxParagraph 指向内层段时改动会被写进 w:txbxContent。
    const inTextbox = hasAncestorLocal(els, i, -1, ['txbxContent'])
    // 该段是否含**他人已删除的修订**（w:del 内的 w:delText）：delText 不进段落文本，
    // 故落在被删区间上的改动 old 永远匹配不上 → 必须归「未处理区」而非 problems
    // （rev-b4-recheck3 缺陷 3：否则含他人删除修订的原稿会让整批 ok:false）。
    // （`hasAncestorLocal` 从 els[i].parent 往上走，故这里传 -1 = 一路走到根）
    let hasDeletion = false
    for (let j = i + 1; j < els.length && els[j]!.start < p.end; j++) {
      const t = els[j]!
      if (t.local === 'delText' || (t.local === 'del' && t.parent === i)) { hasDeletion = true; break }
    }
    const fieldT = fieldCharProtectedTexts(xml, els, i)
    for (let j = i + 1; j < els.length && els[j]!.start < p.end; j++) {
      const t = els[j]!
      if (t.local === 'instrText' || t.local === 'fldChar') hasField = true
      if (t.local === 'fldChar') hasFldChar = true
      if (t.local === 'oMath' || t.local === 'oMathPara') hasFormula = true
      if (t.local !== 't' || t.parent < 0) continue
      const par = els[t.parent]!
      if (par.local !== 'r' || par.prefix !== t.prefix) continue
      if (hasAncestorLocal(els, j, i, ['txbxContent', 'p', 'tbl'])) continue
      const s = decodeXmlEntities(xml.slice(t.innerStart, t.innerEnd))
      const isProtected = hasAncestorLocal(els, j, i, PROTECTED_ANCESTORS) || fieldT.has(j)
      // OMML 公式内的 <m:t> 虽局部名也是 t，但外层是 <m:r>；若按普通 run 切分会拼出
      // <m:r>...</w:r> 交叉嵌套，Word/WPS 报「文件已损坏」。公式整体列入未处理区。
      const inFormula = hasAncestorLocal(els, j, i, ['oMath', 'oMathPara'])
      // 区分未处理原因：OMML 公式 / 域代码（fldSimple、fldChar）/ 已有修订区
      const why = inFormula ? 'OMML 公式（m:oMath / m:oMathPara）'
        : fieldT.has(j) ? '复杂域（w:fldChar begin…end）'
          : !isProtected ? ''
            : hasAncestorLocal(els, j, i, ['fldSimple']) ? 'w:fldSimple'
              : 'w:ins / w:del / w:moveFrom / w:moveTo'
      segs.push({ tIdx: j, rIdx: t.parent, text: s, pStart: text.length, pEnd: text.length + s.length, protected: isProtected, why })
      text += s
    }
    out.push({ start: p.start, end: p.end, text, segs, hasField, hasFldChar, inTextbox, hasDeletion, hasFormula })
  }
  return out
}

/**
 * 复杂域（w:fldChar）嵌套栈：域结果文本只有落在 begin…end 之间才算域内。
 * 仅按段落出现 fldChar 就把整段列入未处理区会误伤 begin 前 / end 后的普通文字；
 * 这里按 begin/end 维护深度，返回受保护的 w:t 索引；未闭合的 begin 保护到段尾。
 */
function fieldCharProtectedTexts(xml: string, els: El[], pIdx: number): Set<number> {
  const p = els[pIdx]!
  const protectedT = new Set<number>()
  let depth = 0
  for (let j = pIdx + 1; j < els.length && els[j]!.start < p.end; j++) {
    const el = els[j]!
    // 公式子树内的 w:t 由 hasFormula 整段保护；这里只处理复杂域，不能把公式里的局部 t 当域文本。
    if (el.local === 'oMath' || el.local === 'oMathPara') {
      const formulaEnd = el.end
      for (; j < els.length && els[j]!.start < formulaEnd; j++) { /* 整棵公式子树跳过 */ }
      j--
      continue
    }
    if (el.local === 'fldChar') {
      const raw = xml.slice(el.start, el.innerStart)
      const m = /\bw:fldCharType\s*=\s*(['"])(.*?)\1/.exec(raw)
      const type = m?.[2] ?? ''
      if (type === 'begin') depth++
      else if (type === 'end' && depth > 0) depth--
      // separate 只划分指令/结果，不改变域深度。
      continue
    }
    if (depth > 0 && el.local === 't' && el.parent >= 0) {
      const par = els[el.parent]!
      if (par.local === 'r' && par.prefix === el.prefix) protectedT.add(j)
    }
  }
  return protectedT
}

/** 段落是否完全落在未处理域里（instrText 整段，或 fldChar 栈覆盖全部文本）。 */
function fieldCoversParagraph(para: Para): boolean {
  if (!para.hasField) return false
  if (!para.hasFldChar) return para.segs.every(s => s.protected || s.text.length === 0)
  // 复杂域：仅当所有非空文本段都在 begin…end 栈内（或未闭合 begin 到段尾）才整段跳过。
  if (!para.segs.some(s => s.text.length > 0)) return true
  return para.segs.every(s => s.text.length === 0 || s.why.includes('fldChar'))
}

interface Span { start: number; end: number; xml: string }
interface Plan { spans: Span[]; runs: number[]; ins: number; del: number; error?: string }

function tEl(text: string): string { return `<w:t xml:space="preserve">${escapeXml(text)}</w:t>` }
function rawOf(xml: string, els: El[], idxs: number[]): string { return idxs.map(c => xml.slice(els[c]!.start, els[c]!.end)).join('') }
const fail = (error: string): Plan => ({ spans: [], runs: [], ins: 0, del: 0, error })
const label = (c: TrackedChange, i: number): string => `change#${i}${c.commentId ? `(${c.commentId})` : ''} block=${c.blockId}`

function planChange(
  xml: string, els: El[], para: Para, cs: number, ce: number, newText: string, id: number, date: string, author: string,
): Plan {
  const hit: { seg: Seg; a: number; b: number }[] = []
  if (ce > cs) {
    for (const s of para.segs) {
      const a = Math.max(cs, s.pStart)
      const b = Math.min(ce, s.pEnd)
      if (b > a) hit.push({ seg: s, a: a - s.pStart, b: b - s.pStart })
    }
    if (hit.length === 0) return fail('改动区间没有覆盖任何文本 run')
  } else {
    const seg = para.segs.find(s => s.pStart <= cs && cs < s.pEnd) ?? para.segs.filter(s => s.pEnd === cs).pop()
    if (!seg) return fail('插入点不在任何文本 run 上')
    if (newText === '') return fail('空改动（区间为空且 new 为空串）')
    hit.push({ seg, a: cs - seg.pStart, b: cs - seg.pStart })
  }
  const groups: { rIdx: number; items: { seg: Seg; a: number; b: number }[] }[] = []
  for (const h of hit) {
    const last = groups[groups.length - 1]
    if (last && last.rIdx === h.seg.rIdx) last.items.push(h)
    else groups.push({ rIdx: h.seg.rIdx, items: [h] })
  }
  const dateAttr = escapeXml(date)
  const authorAttr = escapeXml(author)
  let firstRPr = ''
  const parts: { run: El; preXml: string; tailXml: string; delRun: string }[] = []
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi]!
    const run = els[g.rIdx]!
    const first = g.items[0]!
    const last = g.items[g.items.length - 1]!
    const prefix = gi === 0 ? first.seg.text.slice(0, first.a) : ''
    const suffix = gi === groups.length - 1 ? last.seg.text.slice(last.b) : ''
    const aff = new Set(g.items.map(x => x.seg.tIdx))
    const firstT = els[first.seg.tIdx]!
    const lastT = els[last.seg.tIdx]!
    const rPrIdx = run.children.find(c => els[c]!.local === 'rPr')
    // tEl() 固定生成 w:t，因此只能切分普通 w:r；m:r 等公式 run 必须整段保留，
    // 否则会拼出交叉嵌套 <m:r>...</w:r>（炸弹7）。run 内出现 fldChar 同样不可切分。
    if (run.prefix !== 'w' || run.children.some((c) => els[c]!.local === 'fldChar')) {
      return fail('不可切分 run（OMML 公式 / 域字符）')
    }
    const rPr = rPrIdx === undefined ? '' : xml.slice(els[rPrIdx]!.start, els[rPrIdx]!.end)
    if (gi === 0) firstRPr = rPr
    const openTag = xml.slice(run.start, run.innerStart)
    const pre = run.children.filter(c => els[c]!.start < firstT.start && c !== rPrIdx)
    const mid = run.children.filter(c => els[c]!.start > firstT.start && els[c]!.start < lastT.start && !aff.has(c) && c !== rPrIdx)
    const post = run.children.filter(c => els[c]!.start > lastT.start && c !== rPrIdx)
    if (mid.length > 0) return fail('run 内有未被改动覆盖的中间内容，无法安全切分')
    const preXml = pre.length > 0 || prefix !== '' ? openTag + rPr + rawOf(xml, els, pre) + (prefix !== '' ? tEl(prefix) : '') + '</w:r>' : ''
    const tailXml = post.length > 0 || suffix !== ''
      ? openTag + rPr + (suffix !== '' ? tEl(suffix) : '') + rawOf(xml, els, post) + '</w:r>' : ''
    const delText = g.items.map(x => x.seg.text.slice(x.a, x.b)).join('')
    const delRun = delText === '' ? '' : `<w:r>${rPr}<w:delText xml:space="preserve">${escapeXml(delText)}</w:delText></w:r>`
    parts.push({ run, preXml, tailXml, delRun })
  }
  const insXml = newText === '' ? '' :
    `<w:ins w:id="${id + 1}" w:author="${authorAttr}" w:date="${dateAttr}"><w:r>${firstRPr}${tEl(newText)}</w:r></w:ins>`
  // 单条改动恒为 1 个 w:del（内含各被改 run 的 delText run）+ 1 个 w:ins；
  // 未被改动的剩余内容（前段 / 后段 run、run 之间的原有字节）按原顺序原样保留，不重排、不重复。
  const first = parts[0]!
  const last = parts[parts.length - 1]!
  let region = ''
  for (let gi = 0; gi < parts.length; gi++) {
    if (gi > 0) region += xml.slice(parts[gi - 1]!.run.end, parts[gi]!.run.start)
    region += parts[gi]!.preXml
    if (gi < parts.length - 1) region += parts[gi]!.tailXml
  }
  const delBody = parts.map(p => p.delRun).join('')
  if (delBody !== '') region += `<w:del w:id="${id}" w:author="${authorAttr}" w:date="${dateAttr}">${delBody}</w:del>`
  region += insXml + last.tailXml
  const spans: Span[] = region === '' ? [] : [{ start: first.run.start, end: last.run.end, xml: region }]
  return { spans, runs: groups.map(g => g.rIdx), ins: insXml === '' ? 0 : 1, del: delBody === '' ? 0 : 1 }
}

// ------------------------------------------------------------------ 主入口

function countOf(hay: string, needle: string): number {
  let c = 0
  let i = hay.indexOf(needle)
  while (i >= 0) { c++; i = hay.indexOf(needle, i + needle.length) }
  return c
}
const countParagraphTags = (xml: string): number => countOf(xml, '<w:p>') + countOf(xml, '<w:p ') + countOf(xml, '<w:p/')

function maxRevisionId(xml: string): number {
  let max = 0
  const re = /w:id="(\d+)"/g
  let m = re.exec(xml)
  while (m) { const v = Number(m[1]); if (v > max) max = v; m = re.exec(xml) }
  return max
}

/**
 * 把 review.json 的批注（C 类 authorNote / risk 待核项）转换为原生 OOXML 批注输入。
 *
 * - `authorOf` 决定 w:author：按单编辑分层默认 `rule_k / compliance / risk` → `审校·合规核准`，
 *   `F-*` 格式规则 → `全书体例统一`，其余 → `审校·自动编校`（不再使用已废止的三审角色）。
 * - `locators` 是与 `review.comments` 对应 BookMap 块顺序的定位数组（由 parseDocxLocators 生成）。
 *   也可用 `blockLocator` 回调按 blockId（及可选字符区间）直接取（推荐：避免数组对位误差并支持表格单元格映射）。
 * - 无定位的批注仍写入 comments.xml（不带锚点），不会丢条目。
 */
export function reviewCommentsToDocxComments(
  review: ReviewDocument,
  opts: {
    locators?: (DocxLocatorRef | undefined)[]
    blockLocator?: (blockId: string, charStart?: number, charEnd?: number) => DocxLocatorRef | undefined
    authorOf?: (c: ReviewDocument['comments'][number]) => string
    date?: string
  } = {},
): ReviewCommentInput[] {
  return review.comments.map((c, i) => {
    const work = c.location.work ?? c.location.book
    const defaultAuthor =
      c.origin === 'rule_k' || c.category === 'compliance' || c.triage === 'risk'
        ? AUTHOR_COMPLIANCE
        : (c.basis?.ruleId?.startsWith('F-') ? AUTHOR_FORMAT : AUTHOR_AUTO)
    const author = opts.authorOf?.(c) ?? defaultAuthor
    const loc = opts.blockLocator?.(work.blockId, work.charStart, work.charEnd) ?? opts.locators?.[i]
    const anchorStart = typeof loc?.charStart === 'number' ? loc.charStart : work.charStart
    const anchorEnd = typeof loc?.charEnd === 'number' ? loc.charEnd : work.charEnd
    const anchor: ReviewCommentInput['anchor'] = loc ? {
      partUri: loc.partUri,
      paraIndexInPart: loc.paraIndexInPart,
      ...(loc.cellRef ? { cellRef: loc.cellRef } : {}),
      ...(loc.noteId !== undefined ? { noteId: loc.noteId } : {}),
      charStart: anchorStart,
      charEnd: Math.max(anchorEnd, anchorStart + 1),
    } : undefined
    const textParts = [c.summary, c.advice ?? (c.suggestedEdit?.note ?? ''), c.bodyMarkdown]
      .map(x => (x ?? '').trim()).filter(Boolean)
    return {
      id: c.commentId,
      author,
      text: textParts.join('：').slice(0, 400),
      ...(opts.date ? { date: opts.date } : {}),
      ...(anchor ? { anchor } : {}),
    }
  })
}

// ------------------------------------------------------------------ 主入口（v2.0 §3.4 多部件）

// ------------------------------------------------------------------ 多部件写回引擎（v2.0 §3.4）

/** 一个部件的一趟计划结果。 */
interface Work { c: TrackedChange; i: number; pi: number; delta: number }

interface PartRunOpts {
  partUri: string
  xml: string
  paras: Para[]
  pending: Work[]
  nextId: number
  date: string
  problems: string[]
  unprocessed: { index: number; blockId: string; reason: string }[]
  appliedIdx: number[]
  appliedEditsFor: (pi: number) => { pi: number; cs: number; ce: number; delta: number }[]
  recordEdit: (e: { pi: number; cs: number; ce: number; delta: number; partUri: string }) => void
  onApplied: (w: Work) => void
}

/** 在单个部件 XML 上执行「同一段同 run 多改动」多趟切分（Phase 0 保护逻辑原样保留）。 */
function runPartPasses(o: PartRunOpts): { xml: string; applied: number; ins: number; del: number } {
  let curXml = o.xml
  let pending = o.pending
  let applied = 0
  let expIns = 0
  let expDel = 0
  const MAX_PASSES = pending.length + 2
  for (let pass = 0; pass < MAX_PASSES && pending.length > 0; pass++) {
    const els = scanElements(curXml)
    const paras = collectParagraphs(curXml, els)
    const byPara = new Map<number, Work[]>()
    for (const w of pending) {
      const list = byPara.get(w.pi)
      if (list) list.push(w)
      else byPara.set(w.pi, [w])
    }
    const spans: Span[] = []
    const next: Work[] = []
    let progressed = false
    const lastPass = pass === MAX_PASSES - 1

    for (const pi of [...byPara.keys()].sort((a, b) => a - b)) {
      const para = paras[pi]
      const list = byPara.get(pi)!
      if (!para) {
        for (const w of list) {
          if (lastPass) o.problems.push(`${label(w.c, w.i)}：无法定位段落（docxParagraph 缺失或越界）`)
          else next.push(w)
        }
        continue
      }
      // 同段按段内原始偏移升序（P0 #2：表格块用 locator.charStart 段内偏移，不混用整表偏移）
      const segStartOf = (c: TrackedChange): number => (typeof c.locator?.charStart === 'number' ? c.locator.charStart : c.charStart)
      const segEndOf = (c: TrackedChange): number => (typeof c.locator?.charEnd === 'number' ? c.locator.charEnd : c.charEnd)
      list.sort((a, b) => segStartOf(a.c) - segStartOf(b.c) || segEndOf(a.c) - segEndOf(b.c) || a.i - b.i)
      const claimed = new Set<number>()
      let prevEnd = -1
      for (const w of list) {
        const c = w.c
        // 段内偏移：locator 若显式给了 charStart/charEnd（表格块 → 单元格段内偏移），以它为准
        const baseS = segStartOf(c)
        const baseE = segEndOf(c)
        const cs = baseS + w.delta
        const ce = baseE + w.delta
        const bad = (why: string): void => { o.problems.push(`${label(c, w.i)} 段${pi}：${why}`) }
        const defer = (): void => { next.push(w) }
        if (!Number.isInteger(cs) || !Number.isInteger(ce) || cs < 0 || ce < cs) { bad('偏移非法'); continue }
        let a = cs
        let b = ce
        if (para.text.slice(a, b) !== c.old) {
          const lead = para.text.length - para.text.trimStart().length
          if (lead > 0 && para.text.slice(a + lead, b + lead) === c.old) { a += lead; b += lead }
          else if (para.hasDeletion) {
            // 该段含他人已删除的修订（w:del 内的 w:delText 不进段落文本）：old 永远匹配不上。
            // 归「未处理区」而非 problems（方案 §8；rev-b4-recheck3 缺陷 3）。
            o.unprocessed.push({ index: w.i, blockId: c.blockId, reason: '已有删除修订区（w:del 内的 w:delText 不进段落文本）' })
            continue
          } else { bad(`old 与段落文本不匹配（期望 "${c.old}"，实际 "${para.text.slice(a, b)}"）`); continue }
        }
        // 可恢复冲突（同段重叠 / 同一 run）：本趟让给已规划的改动，下一趟在切分后的 XML 上重试。
        if (a < prevEnd) { if (lastPass) bad('与同段前一条改动重叠'); else defer(); continue }
        const touches = (s: Seg): boolean => (a === b ? s.pStart <= a && a <= s.pEnd : s.pStart < b && s.pEnd > a)
        if (para.segs.some(s => claimed.has(s.rIdx) && touches(s))) {
          if (lastPass) bad('与同段前一条改动落在同一 run')
          else defer()
          continue
        }
        // 未处理区（方案 §8）：已有修订区 / 域代码 / 公式 / 文本框里的文本不得再写。
        // 含 OMML 公式的整段一律跳过（即使改动落在普通 w:t 上）；复杂域按 w:fldChar 嵌套栈逐段判定。
        const protHit = para.segs.find((s) => s.protected && (a === b ? s.pStart <= a && a <= s.pEnd : s.pStart < b && s.pEnd > a))
        const fieldTouched = para.segs.some((s) => s.why.includes('fldChar') && (a === b ? s.pStart <= a && a <= s.pEnd : s.pStart < b && s.pEnd > a))
        const fieldAll = fieldCoversParagraph(para)
        if (para.hasFormula || fieldAll || fieldTouched || protHit !== undefined) {
          const reason = para.hasFormula ? 'OMML 公式（m:oMath / m:oMathPara）'
            : fieldAll ? '域代码（w:instrText / w:fldChar）'
              : protHit!.why.includes('fldSimple') ? '域代码（w:fldSimple）'
                : protHit!.why.includes('fldChar') ? '复杂域（w:fldChar begin…end）'
                  : protHit ? `已有修订区 / 域代码容器（${protHit.why}）` : '域代码（w:instrText / w:fldChar）'
          o.unprocessed.push({ index: w.i, blockId: c.blockId, reason })
          continue
        }
        // 代理对保护（rev-b5fd 缺陷 4）
        const splitsPair = (pos: number): boolean => {
          if (pos <= 0 || pos >= para.text.length) return false
          const prev = para.text.charCodeAt(pos - 1)
          const next = para.text.charCodeAt(pos)
          return prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff
        }
        if (splitsPair(a) || splitsPair(b)) { bad('改动区间劈开代理对（会造成乱码），跳过'); continue }
        const plan = planChange(curXml, els, para, a, b, c.new, o.nextId, o.date, authorForChange(c))
        if (plan.error) { if (lastPass) bad(plan.error); else defer(); continue }
        for (const r of plan.runs) claimed.add(r)
        spans.push(...plan.spans)
        o.nextId += 2
        applied++
        expIns += plan.ins
        expDel += plan.del
        o.appliedIdx.push(w.i)
        o.onApplied(w)
        o.recordEdit({ pi, cs: baseS, ce: baseE, delta: c.new.length - c.old.length, partUri: o.partUri })
        prevEnd = b
        progressed = true
      }
    }

    spans.sort((a, b) => a.start - b.start)
    let outXml = ''
    let pos = 0
    for (const s of spans) {
      if (s.start < pos) throw new BrError('EDIT_INTERNAL', '内部错误：替换区间重叠')
      outXml += curXml.slice(pos, s.start) + s.xml
      pos = s.end
    }
    outXml += curXml.slice(pos)
    curXml = outXml

    if (!progressed) {
      for (const w of next) o.problems.push(`${label(w.c, w.i)} 段${w.pi}：与同段前一条改动冲突（无法安全切分）`)
      pending = []
      break
    }
    // 被推迟的改动：按「同段中段内原始 ce ≤ 本条段内 cs 的已应用编辑」累计长度差（P0 #2）
    for (const w of next) {
      const wStart = typeof w.c.locator?.charStart === 'number' ? w.c.locator.charStart : w.c.charStart
      let d = 0
      for (const e of o.appliedEditsFor(w.pi)) if (e.ce <= wStart) d += e.delta
      w.delta = d
    }
    pending = next
  }
  if (pending.length > 0) {
    for (const w of pending) o.problems.push(`${label(w.c, w.i)} 段${w.pi}：与同段前一条改动冲突（超过 ${MAX_PASSES} 趟仍无法安全切分）`)
  }
  return { xml: curXml, applied, ins: expIns, del: expDel }
}

/** 可写的全部部件名（含是否存在）。 */
function partNames(entries: { name: string }[]): string[] {
  return entries
    .map(e => e.name)
    .filter(n => /^word\/(document|footnotes|endnotes|comments|header\d*|footer\d*)\.xml$/i.test(n))
}

export function exportTrackedDocx(input: {
  sourcePath: string
  outPath: string
  changes: TrackedChange[]
  bm?: BookMap
  /** v2.0 §3.4：原生 word/comments.xml 批注（多 w:author） */
  comments?: ReviewCommentInput[]
}): TrackedExportResult {
  const src = resolve(input.sourcePath)
  const out = resolve(input.outPath)
  if (src === out) throw new BrError('EDIT_OVERWRITE', `拒绝覆盖原稿：${input.sourcePath}`)
  const problems: string[] = []
  let buf: Buffer
  try { buf = readFileSync(src) } catch (e) {
    throw new BrError('EDIT_SOURCE_MISSING', `读不到原稿：${input.sourcePath}`, e)
  }
  const entries = zipRead(buf)
  const docEntry = entries.find(e => e.name === DOC_PART)
  if (!docEntry) throw new BrError('EDIT_INVALID_DOCX', `包内缺少 ${DOC_PART}：${input.sourcePath}`)
  const xmlByName = new Map<string, string>()
  for (const e of entries) xmlByName.set(e.name, e.data.toString('utf8'))
  const xml0 = docEntry.data.toString('utf8')

  // 多部件段落索引（v2.0 §3.4）：partUri → 文档序 w:p 列表
  const idx = buildDocxIndex(src)
  const parasByPart = new Map<string, Para[]>()
  for (const name of partNames(entries)) {
    const x = xmlByName.get(name)
    if (x !== undefined) parasByPart.set(name, collectParagraphs(x, scanElements(x)))
  }
  const paras0 = parasByPart.get(DOC_PART) ?? collectParagraphs(xml0, scanElements(xml0))

  // 定位：优先 change.locator（多部件），否则 change.docxParagraph（document.xml），否则 BookMap 块 docxParagraph
  const blockPara = new Map<string, number>()
  for (const b of input.bm?.blocks ?? []) if (typeof b.docxParagraph === 'number') blockPara.set(b.blockId, b.docxParagraph)

  interface Resolved { partUri: string; pi: number; para: Para }
  const resolved = new Map<number, Resolved>()
  const pendingByPart = new Map<string, Work[]>()
  const unprocessed: { index: number; blockId: string; reason: string }[] = []
  input.changes.forEach((c, i) => {
    let partUri = DOC_PART
    let pi: number | undefined
    if (c.locator && typeof c.locator.partUri === 'string') {
      partUri = c.locator.partUri
      pi = c.locator.paraIndexInPart
    } else {
      pi = c.docxParagraph ?? blockPara.get(c.blockId)
    }
    const paras = parasByPart.get(partUri)
    if (paras === undefined) {
      problems.push(`${label(c, i)}：无法定位段落（部件不存在：${partUri}）`)
      return
    }
    if (pi === undefined || !Number.isInteger(pi) || pi < 0 || pi >= paras.length) {
      problems.push(`${label(c, i)}：无法定位段落（docxParagraph 缺失或越界）`)
      return
    }
    const para = paras[pi]!
    // 空段 / 文本框宿主段
    if (para.text.length === 0) {
      unprocessed.push({ index: i, blockId: c.blockId, reason: '文本框宿主段 / 空段（无可写文本）' })
      return
    }
    if (para.inTextbox) {
      unprocessed.push({ index: i, blockId: c.blockId, reason: '文本框（w:txbxContent 内层段落）' })
      return
    }
    // 脚注引用标记 <w:footnoteRef/> / <w:endnoteRef/> 所在 run 不参与文本偏移（不产生 w:t），无需额外处理
    resolved.set(i, { partUri, pi, para })
    const list = pendingByPart.get(partUri)
    const w: Work = { c, i, pi, delta: 0 }
    if (list) list.push(w)
    else pendingByPart.set(partUri, [w])
  })

  const date = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  let applied = 0
  let expIns = 0
  let expDel = 0
  const appliedIdx: number[] = []
  const touchedPartsCount = new Map<string, number>()

  // 全局统一递增 w:id：跨部件不重复（document → footnotes → endnotes → header* → footer* → comments）
  let nextId = 0
  for (const name of partNames(entries)) {
    const x = xmlByName.get(name)
    if (x !== undefined) nextId = Math.max(nextId, maxRevisionId(x))
  }
  nextId += 1

  const outXmlByName = new Map<string, string>(xmlByName)
  const appliedEditsByPart = new Map<string, { pi: number; cs: number; ce: number; delta: number }[]>()

  for (const partUri of partNames(entries)) {
    const list = pendingByPart.get(partUri)
    const xmlStart = outXmlByName.get(partUri)
    if (!list || list.length === 0 || xmlStart === undefined) continue
    const editsForPart = appliedEditsByPart.get(partUri) ?? []
    appliedEditsByPart.set(partUri, editsForPart)
    const r = runPartPasses({
      partUri,
      xml: xmlStart,
      paras: parasByPart.get(partUri) ?? [],
      pending: list,
      nextId,
      date,
      problems,
      unprocessed,
      appliedIdx,
      appliedEditsFor: (pi: number) => editsForPart.filter(e => e.pi === pi),
      recordEdit: (e) => { editsForPart.push(e) },
      onApplied: () => {
        applied++
        touchedPartsCount.set(partUri, (touchedPartsCount.get(partUri) ?? 0) + 1)
      },
    })
    nextId += r.applied * 2
    expIns += r.ins
    expDel += r.del
    if (r.xml !== xmlStart) outXmlByName.set(partUri, r.xml)
  }
  // 把 nextId 推进到各部件实际用过的最大 id，防止后续 comments 撞号
  for (const x of outXmlByName.values()) nextId = Math.max(nextId, maxRevisionId(x) + 1)

  // ---- 原生 word/comments.xml 批注写回（v2.0 §3.4）
  let commentsResult: TrackedExportResult['comments']
  if (input.comments && input.comments.length > 0) {
    const cr = writeNativeComments({
      entries,
      outXmlByName,
      comments: input.comments,
      date,
      nextId,
      problems,
      appliedEditsByPart,
    })
    commentsResult = cr
  }

  mkdirSync(dirname(out), { recursive: true })
  // 写出：原有成员按 outXmlByName 覆盖；新增成员（word/comments.xml）追加在末尾，保持原条目顺序
  const originalNames = new Set(entries.map(e => e.name))
  const zipEntries: { name: string; data: Buffer; method: 'deflate' }[] = entries.map(e => ({
    name: e.name,
    data: outXmlByName.has(e.name) ? Buffer.from(outXmlByName.get(e.name)!, 'utf8') : e.data,
    method: 'deflate' as const,
  }))
  for (const [name, xml] of outXmlByName) {
    if (!originalNames.has(name)) zipEntries.push({ name, data: Buffer.from(xml, 'utf8'), method: 'deflate' })
  }
  writeFileSync(out, zipWrite(zipEntries))

  // ---- 自检：重读产物（跨部件统计 ins/del 增量 + 每部件 w:p 数不变）
  try {
    const after = zipRead(readFileSync(out))
    let insDelta = 0
    let delDelta = 0
    for (const e of entries) {
      const x0 = xmlByName.get(e.name)
      if (x0 === undefined) continue
      const x1 = after.find(a => a.name === e.name)?.data.toString('utf8')
      if (x1 === undefined) throw new Error(`${e.name} 缺失`)
      insDelta += countOf(x1, '<w:ins ') - countOf(x0, '<w:ins ')
      delDelta += countOf(x1, '<w:del ') - countOf(x0, '<w:del ')
      if (countParagraphTags(x0) !== countParagraphTags(x1)) {
        problems.push(`自检失败：${e.name} w:p 数 ${countParagraphTags(x0)} → ${countParagraphTags(x1)}`)
      }
    }
    if (insDelta !== expIns) problems.push(`自检失败：w:ins 增量 ${insDelta} ≠ 预期 ${expIns}`)
    if (delDelta !== expDel) problems.push(`自检失败：w:del 增量 ${delDelta} ≠ 预期 ${expDel}`)
  } catch (e) {
    problems.push(`自检失败：${e instanceof Error ? e.message : String(e)}`)
  }

  const result: TrackedExportResult = {
    ok: problems.length === 0,
    applied,
    problems,
    unprocessed,
    appliedIndexes: appliedIdx.slice().sort((a, b) => a - b),
  }
  if (touchedPartsCount.size > 0) {
    result.touchedParts = [...touchedPartsCount.entries()].map(([partUri, count]) => ({ partUri, count }))
  }
  if (commentsResult) result.comments = commentsResult
  return result
}



// ------------------------------------------------------------------ 原生 word/comments.xml 批注（v2.0 §3.4）

const W_NS_URI = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const COMMENTS_CT = 'application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml'
const COMMENTS_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments'
const PARAS_WITH_CMT = 'word/paras-comments'
const COMMENTS_PART = 'word/comments.xml'
const DOC_RELS = 'word/_rels/document.xml.rels'
const CT_PART = '[Content_Types].xml'

/**
 * 把批注写进 word/comments.xml，并在锚点段落里插入 commentRangeStart / commentRangeEnd / commentReference。
 *
 * 结构（与 Word 生成的 OOXML 一致）：
 *   <w:comment w:id="N" w:author="初审" w:date="…" w:initials="初">
 *     <w:p><w:r><w:t>批注正文</w:t></w:r></w:p>
 *   </w:comment>
 * 锚点（在锚点所在 w:p 内、被锚定文本的 run 边界处）：
 *   <w:commentRangeStart w:id="N"/><w:commentRangeEnd w:id="N"/>
 *   <w:r><w:commentReference w:id="N"/></w:r>
 * 锚点段落若不存在或不匹配则只写 comments 部件，不插锚点内容（计入 unanchored）。
 */
function writeNativeComments(o: {
  entries: { name: string; data: Buffer }[]
  outXmlByName: Map<string, string>
  comments: ReviewCommentInput[]
  date: string
  nextId: number
  problems: string[]
  appliedEditsByPart?: Map<string, { pi: number; cs: number; ce: number; delta: number }[]>
}): { written: number; byAuthor: Record<string, number>; anchored: number } {
  const byAuthor: Record<string, number> = {}
  const newComments: { id: number; c: ReviewCommentInput; xml: string }[] = []
  const usedIds = new Set<number>()
  // 已存在的 comments.xml 里占用的 id 也要避开
  const existing = o.outXmlByName.get(COMMENTS_PART)
  if (existing) {
    const re = /<w:comment\b[^>]*\bw:id="(\d+)"/g
    let m: RegExpExecArray | null
    while ((m = re.exec(existing)) !== null) usedIds.add(Number(m[1]))
  }
  let nextId = o.nextId
  for (let i = 0; i < o.comments.length; i++) {
    const c = o.comments[i]!
    const text = (c.text ?? '').trim()
    if (!text) { o.problems.push(`批注 ${c.id}：正文为空，跳过`); continue }
    if (!c.author || !c.author.trim()) { o.problems.push(`批注 ${c.id}：缺 w:author，跳过`); continue }
    while (usedIds.has(nextId)) nextId++
    const id = nextId++
    usedIds.add(id)
    const date = escapeXml(c.date ?? o.date)
    const author = escapeXml(c.author)
    const initials = escapeXml(c.initials ?? c.author.trim().slice(0, 1))
    const body = `<w:comment w:id="${id}" w:author="${author}" w:date="${date}" w:initials="${initials}">` +
      `<w:p><w:r><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p></w:comment>`
    newComments.push({ id, c, xml: body })
    byAuthor[c.author] = (byAuthor[c.author] ?? 0) + 1
  }
  if (newComments.length === 0) return { written: 0, byAuthor, anchored: 0 }

  // ---- 锚点：逐条在目标 part 的 w:p 里按 char 偏移插入 range start / end / reference
  // 为避免复杂偏移计算导致破坏 run 边界，锚点定位按「段落文本 char 偏移 → 段内最后一个覆盖 run 的 w:t 之后」
  // 的口径：start 放在区间起点所在 w:t 的 run 之前，end + reference 放在区间终点所在 w:t 的 run 之后。
  let anchored = 0
  const anchorsByPart = new Map<string, { id: number; charStart: number; charEnd: number; pi: number }[]>()
  for (const nc of newComments) {
    const a = nc.c.anchor
    if (!a || typeof a.partUri !== 'string' || !Number.isInteger(a.paraIndexInPart)) continue
    if (!o.outXmlByName.has(a.partUri)) continue
    const list = anchorsByPart.get(a.partUri)
    const item = { id: nc.id, charStart: a.charStart, charEnd: a.charEnd, pi: a.paraIndexInPart }
    if (list) list.push(item)
    else anchorsByPart.set(a.partUri, [item])
  }
  for (const [partUri, anchors] of anchorsByPart) {
    const xml = o.outXmlByName.get(partUri)
    if (xml === undefined) continue
    const els = scanElements(xml)
    const paras = collectParagraphs(xml, els)
    // 收集每个 w:t 的字符区间与 run 的偏移，供定位
    const ins: { pos: number; xml: string }[] = []
    const partEdits = o.appliedEditsByPart?.get(partUri) ?? []
    for (const anch of anchors) {
      const para = paras[anch.pi]
      if (!para) continue
      // M-9：随同段已写入的 <w:ins>/<w:del> 长度差平移批注起止偏移（避免插入批注锚点错位）
      let shiftStart = 0
      let shiftEnd = 0
      for (const e of partEdits) {
        if (e.pi !== anch.pi) continue
        if (e.ce <= anch.charStart) shiftStart += e.delta
        if (e.ce <= anch.charEnd) shiftEnd += e.delta
      }
      const cs = Math.max(0, Math.min(anch.charStart + shiftStart, para.text.length))
      const ce = Math.max(cs, Math.min(anch.charEnd + shiftEnd, para.text.length))
      if (para.text.length === 0) continue
      // 找到覆盖 cs 的 seg 与覆盖 ce 的 seg（区间为空时取第一个 seg）
      const startSeg = para.segs.find(s => s.pStart <= cs && cs < s.pEnd) ?? para.segs.find(s => s.pEnd > cs) ?? para.segs[0]
      const endSeg = ce > cs
        ? (para.segs.find(s => s.pStart < ce && ce <= s.pEnd) ?? para.segs[para.segs.length - 1])
        : startSeg
      if (!startSeg || !endSeg) continue
      const startRun = els[startSeg.rIdx]!
      const endRun = els[endSeg.rIdx]!
      if (startRun.prefix !== 'w' || endRun.prefix !== 'w') continue
      ins.push({ pos: startRun.start, xml: `<w:commentRangeStart w:id="${anch.id}"/>` })
      ins.push({ pos: endRun.end, xml: `<w:commentRangeEnd w:id="${anch.id}"/><w:r><w:commentReference w:id="${anch.id}"/></w:r>` })
      anchored++
    }
    if (ins.length === 0) continue
    ins.sort((a, b) => a.pos - b.pos)
    let outXml = ''
    let pos = 0
    for (const x of ins) {
      if (x.pos < pos) continue
      outXml += xml.slice(pos, x.pos) + x.xml
      pos = x.pos
    }
    outXml += xml.slice(pos)
    o.outXmlByName.set(partUri, outXml)
  }

  // ---- 写 comments.xml（新建或追加）
  const body = newComments.map(x => x.xml).join('')
  if (existing) {
    // 追加：在 </w:comments> 之前插入
    const at = existing.lastIndexOf('</w:comments>')
    o.outXmlByName.set(COMMENTS_PART, at >= 0 ? existing.slice(0, at) + body + existing.slice(at) : existing + body)
  } else {
    const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<w:comments xmlns:w="${W_NS_URI}">${body}</w:comments>`
    o.outXmlByName.set(COMMENTS_PART, xml)
    // [Content_Types].xml：加 Override
    const ct = o.outXmlByName.get(CT_PART)
    if (ct !== undefined && !ct.includes('/word/comments.xml')) {
      const override = `<Override PartName="/word/comments.xml" ContentType="${COMMENTS_CT}"/>`
      const at = ct.lastIndexOf('</Types>')
      o.outXmlByName.set(CT_PART, at >= 0 ? ct.slice(0, at) + override + ct.slice(at) : ct + override)
    }
    // word/_rels/document.xml.rels：加 Relationship（rId 递增不冲突）
    const rels = o.outXmlByName.get(DOC_RELS)
    if (rels !== undefined && !rels.includes('relationships/comments')) {
      const ids = new Set<string>()
      const re = /Id="(rId\d+)"/g
      let m: RegExpExecArray | null
      while ((m = re.exec(rels)) !== null) ids.add(m[1])
      let n = 1
      while (ids.has(`rId${n}`)) n++
      const rel = `<Relationship Id="rId${n}" Type="${COMMENTS_REL}" Target="comments.xml"/>`
      const at = rels.lastIndexOf('</Relationships>')
      o.outXmlByName.set(DOC_RELS, at >= 0 ? rels.slice(0, at) + rel + rels.slice(at) : rels + rel)
    }
  }
  return { written: newComments.length, byAuthor, anchored }
}

// ------------------------------------------------------------------ 保真统计（供 fidelity.ts）

/** 段落数（w:p 起始标签）与全部 w:t 文本总长（不含 w:delText；跳过文本框子树）。 */
export function docxTextStats(xml: string): { paragraphs: number; chars: number } {
  const els = scanElements(xml)
  let paragraphs = 0
  let chars = 0
  for (let j = 0; j < els.length; j++) {
    const e = els[j]!
    if (e.local === 'p') { paragraphs++; continue }
    if (e.local !== 't' || hasAncestorLocal(els, j, -1, ['txbxContent'])) continue
    // OMML 公式里的 <m:t> 不是普通正文 run；字数统计与写回口径保持一致。
    if (e.prefix === 'm' || hasAncestorLocal(els, j, -1, ['oMath', 'oMathPara'])) continue
    chars += decodeXmlEntities(xml.slice(e.innerStart, e.innerEnd)).length
  }
  return { paragraphs, chars }
}
