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
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { BrError } from '../util/errors.ts'
import { zipRead, zipWrite } from '../util/zip.ts'
import { decodeXmlEntities } from '../doc/xml.ts'
import type { BookMap } from '../contracts.ts'

export interface TrackedChange {
  commentId?: string
  blockId: string
  charStart: number
  charEnd: number
  old: string
  new: string
  docxParagraph?: number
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
}

const AUTHOR = 'bookreview'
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
 *   · 段落内出现 m:oMath / m:oMathPara → `hasFormula`，整段跳过并列入未处理区。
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
  xml: string, els: El[], para: Para, cs: number, ce: number, newText: string, id: number, date: string,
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
    `<w:ins w:id="${id + 1}" w:author="${AUTHOR}" w:date="${dateAttr}"><w:r>${firstRPr}${tEl(newText)}</w:r></w:ins>`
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
  if (delBody !== '') region += `<w:del w:id="${id}" w:author="${AUTHOR}" w:date="${dateAttr}">${delBody}</w:del>`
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

export function exportTrackedDocx(input: {
  sourcePath: string
  outPath: string
  changes: TrackedChange[]
  bm?: BookMap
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
  const xml0 = docEntry.data.toString('utf8')
  const paras0 = collectParagraphs(xml0, scanElements(xml0))

  const blockPara = new Map<string, number>()
  for (const b of input.bm?.blocks ?? []) if (typeof b.docxParagraph === 'number') blockPara.set(b.blockId, b.docxParagraph)

  // 段落索引只解析一次（w:p 的数量与顺序在各趟之间不变）
  interface Work { c: TrackedChange; i: number; pi: number; delta: number }
  let pending: Work[] = []
  const unprocessed: { index: number; blockId: string; reason: string }[] = []
  input.changes.forEach((c, i) => {
    const pi = c.docxParagraph ?? blockPara.get(c.blockId)
    if (pi === undefined || !Number.isInteger(pi) || pi < 0 || pi >= paras0.length) {
      problems.push(`${label(c, i)}：无法定位段落（docxParagraph 缺失或越界）`)
      return
    }
    // 段落文本为空：该 w:p 是**文本框宿主段**（w:txbxContent 的内容另成块，宿主段自身无 w:t）
    // 或空段。方案 §8「写回约束」要求文本框**默认跳过并列入「未处理区」清单**——
    // 此前只记 problems、没进 unprocessed，调用方无法把它与「真正的失败」区分开。
    if (paras0[pi]!.text.length === 0) {
      unprocessed.push({ index: i, blockId: c.blockId, reason: '文本框宿主段 / 空段（无可写文本）' })
      return
    }
    // 文本框**内层段落**（w:txbxContent 里的 w:p）：方案 §8 要求跳过并列入未处理区
    if (paras0[pi]!.inTextbox) {
      unprocessed.push({ index: i, blockId: c.blockId, reason: '文本框（w:txbxContent 内层段落）' })
      return
    }
    pending.push({ c, i, pi, delta: 0 })
  })

  let curXml = xml0
  let nextId = maxRevisionId(xml0) + 1
  const date = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  let applied = 0
  let expIns = 0
  let expDel = 0
  const appliedIdx: number[] = []

  /** 已应用编辑（原始偏移 + 长度差），用于给被推迟的改动重算偏移 */
  const appliedEdits: { pi: number; cs: number; ce: number; delta: number }[] = []

  // 同段同 run 的多条改动不能在同一趟里切分（span 会重叠）：先应用不冲突的，其余在**更新后的 XML** 上重试。
  // 每趟至少应用 1 条；没有任何进展就停（剩余记 problem）。趟数上限 = 条目数 + 2（每趟至少消化 1 条），
  // 不用固定常量——否则同一段同一 run 内超过该常量的命中会被静默截断（rev-b5fd 缺陷 2）。
  const MAX_PASSES = input.changes.length + 2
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
          if (lastPass) problems.push(`${label(w.c, w.i)}：无法定位段落（docxParagraph 缺失或越界）`)
          else next.push(w)
        }
        continue
      }
      // 同段按原始 charStart 升序（delta 是整段平移量，不改变相对顺序）
      list.sort((a, b) => a.c.charStart - b.c.charStart || a.c.charEnd - b.c.charEnd || a.i - b.i)
      const claimed = new Set<number>()
      let prevEnd = -1
      for (const w of list) {
        const c = w.c
        const cs = c.charStart + w.delta
        const ce = c.charEnd + w.delta
        const bad = (why: string): void => { problems.push(`${label(c, w.i)} 段${pi}：${why}`) }
        const defer = (): void => { next.push(w) }
        if (!Number.isInteger(cs) || !Number.isInteger(ce) || cs < 0 || ce < cs) { bad('偏移非法'); continue }
        let a = cs
        let b = ce
        if (para.text.slice(a, b) !== c.old) {
          const lead = para.text.length - para.text.trimStart().length
          if (lead > 0 && para.text.slice(a + lead, b + lead) === c.old) { a += lead; b += lead }
          else if (para.hasDeletion) {
            // 该段含他人已删除的修订（w:del 内的 w:delText 不进段落文本）：old 永远匹配不上。
            // 归「未处理区」而非 problems（方案 §8；rev-b4-recheck3 缺陷 3）——
            // 否则一份含他人删除修订的原稿会让整批导出 ok:false，而它其实是可预期的跳过。
            unprocessed.push({ index: w.i, blockId: c.blockId, reason: '已有删除修订区（w:del 内的 w:delText 不进段落文本）' })
            continue
          } else { bad(`old 与段落文本不匹配（期望 "${c.old}"，实际 "${para.text.slice(a, b)}"）`); continue }
        }
        // 可恢复冲突（同段重叠 / 同一 run）：本趟让给已规划的改动，下一趟在切分后的 XML 上重试。
        // 纯插入（a === b）按「点」判触碰：落在某 run 的边界上也算触碰该 run —— 否则两条改动会各自
        // 产出覆盖同一个 run 的 span，拼接时抛 EDIT_INTERNAL（整批导出失败；rev-b5fd 缺陷 3）。
        if (a < prevEnd) { if (lastPass) bad('与同段前一条改动重叠'); else defer(); continue }
        const touches = (s: Seg): boolean => (a === b ? s.pStart <= a && a <= s.pEnd : s.pStart < b && s.pEnd > a)
        if (para.segs.some(s => claimed.has(s.rIdx) && touches(s))) {
          if (lastPass) bad('与同段前一条改动落在同一 run')
          else defer()
          continue
        }
        // 未处理区（方案 §8）：已有修订区 / 域代码 / 公式 / 文本框里的文本不得再写。
        // 含 OMML 公式的整段一律跳过（即使改动落在普通 w:t 上），杜绝公式内部交叉嵌套；
        // 复杂域按 w:fldChar 嵌套栈逐段判定，begin 前 / end 后的普通文字仍可正常改。
        // 跳过并列入 unprocessed，账本不记。
        const protHit = para.segs.find((s) => s.protected && (a === b ? s.pStart <= a && a <= s.pEnd : s.pStart < b && s.pEnd > a))
        const fieldTouched = para.segs.some((s) => s.why.includes('fldChar') && (a === b ? s.pStart <= a && a <= s.pEnd : s.pStart < b && s.pEnd > a))
        const fieldAll = fieldCoversParagraph(para)
        if (para.hasFormula || fieldAll || fieldTouched || protHit !== undefined) {
          // **默认跳过不算失败**：只进 unprocessed 清单（调用方按未处理区披露、计入 skipped），不进 problems，
          // 否则一份含他人修订或域代码的原稿会让整批导出 ok:false。
          const reason = para.hasFormula ? 'OMML 公式（m:oMath / m:oMathPara）'
            : fieldAll ? '域代码（w:instrText / w:fldChar）'
              : protHit!.why.includes('fldSimple') ? '域代码（w:fldSimple）'
                : protHit!.why.includes('fldChar') ? '复杂域（w:fldChar begin…end）'
                  : protHit ? `已有修订区 / 域代码容器（${protHit.why}）` : '域代码（w:instrText / w:fldChar）'
          unprocessed.push({ index: w.i, blockId: c.blockId, reason })
          continue
        }
        // 代理对保护（rev-b5fd 缺陷 4）：区间边界落在高低代理之间 → 切出的 XML 会含孤立代理（写盘变 U+FFFD）。
        // 宁可不改：记 problem 并跳过（账本不记，成稿保持原样）。
        const splitsPair = (pos: number): boolean => {
          if (pos <= 0 || pos >= para.text.length) return false
          const prev = para.text.charCodeAt(pos - 1)
          const next = para.text.charCodeAt(pos)
          return prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff
        }
        if (splitsPair(a) || splitsPair(b)) { bad('改动区间劈开代理对（会造成乱码），跳过'); continue }
        const plan = planChange(curXml, els, para, a, b, c.new, nextId, date)
        if (plan.error) { if (lastPass) bad(plan.error); else defer(); continue }
        for (const r of plan.runs) claimed.add(r)
        spans.push(...plan.spans)
        nextId += 2
        applied++
        expIns += plan.ins
        expDel += plan.del
        appliedIdx.push(w.i)
        appliedEdits.push({ pi, cs: c.charStart, ce: c.charEnd, delta: c.new.length - c.old.length })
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
      for (const w of next) problems.push(`${label(w.c, w.i)} 段${w.pi}：与同段前一条改动冲突（无法安全切分）`)
      pending = []
      break
    }
    // 被推迟的改动：按「同段中原始 ce ≤ 本条 cs 的已应用编辑」累计长度差
    for (const w of next) {
      let d = 0
      for (const e of appliedEdits) if (e.pi === w.pi && e.ce <= w.c.charStart) d += e.delta
      w.delta = d
    }
    pending = next
  }
  if (pending.length > 0) {
    for (const w of pending) problems.push(`${label(w.c, w.i)} 段${w.pi}：与同段前一条改动冲突（超过 ${MAX_PASSES} 趟仍无法安全切分）`)
  }

  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, zipWrite(entries.map(e => ({
    name: e.name,
    data: e.name === DOC_PART ? Buffer.from(curXml, 'utf8') : e.data,
    method: 'deflate' as const,
  }))))

  // ---- 自检：重读产物
  try {
    const part = zipRead(readFileSync(out)).find(e => e.name === DOC_PART)
    if (!part) throw new Error(`${DOC_PART} 缺失`)
    const doc = part.data.toString('utf8')
    const insDelta = countOf(doc, '<w:ins ') - countOf(xml0, '<w:ins ')
    const delDelta = countOf(doc, '<w:del ') - countOf(xml0, '<w:del ')
    if (insDelta !== expIns) problems.push(`自检失败：w:ins 增量 ${insDelta} ≠ 预期 ${expIns}`)
    if (delDelta !== expDel) problems.push(`自检失败：w:del 增量 ${delDelta} ≠ 预期 ${expDel}`)
    const pBefore = countParagraphTags(xml0)
    const pAfter = countParagraphTags(doc)
    if (pBefore !== pAfter) problems.push(`自检失败：w:p 数 ${pBefore} → ${pAfter}`)
  } catch (e) {
    problems.push(`自检失败：${e instanceof Error ? e.message : String(e)}`)
  }

  return { ok: problems.length === 0, applied, problems, unprocessed, appliedIndexes: appliedIdx.slice().sort((a, b) => a - b) }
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
