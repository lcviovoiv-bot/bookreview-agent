/**
 * src/edit/docx-track.ts —— 导出通道一：带修订标记（w:ins / w:del）的 .docx 写回（B5）。
 *
 * 口径（v1.7 §8「写回约束」）：
 *  - 只改 `word/document.xml`，其余成员原样写出；outPath === sourcePath → BrError('EDIT_OVERWRITE')（不覆盖原稿）。
 *  - 定位：优先 change.docxParagraph，否则 BookMap 块 docxParagraph；都没有 → problem 跳过。
 *  - 段落文本 = 该 w:p 的直接文本 run（w:r 下的 w:t）拼接；跳过 w:txbxContent / w:delText / w:instrText
 *    以及嵌套的 w:p / w:tbl 子树。old !== 文本.slice(charStart,charEnd) → problem 跳过，不改。
 *    兼容 src/doc/docx.ts「块文本去首尾空白」：首部空白被裁掉时按裁掉的长度平移偏移再比一次。
 *  - 跨 run 切分：被覆盖的 run 拆成 前段 run / w:del / w:ins / 后段 run；rPr 原文复制进 del/ins 的 run。
 *    同一改动跨多个 run 时，若相邻被改 run 之间没有剩余内容，则合并为**一个** w:del（多个 run）+ **一个** w:ins；
 *    否则逐 run 各自一个 w:del，w:ins 只出一次（不重排任何原内容）。
 *  - 实现是**字符串级**（带偏移的元素扫描），写回时保留原 XML 其余字节。
 *  - 写完自检：重读 outPath，`<w:ins ` / `<w:del ` 增量 == 预期（每条 applied：new 非空 1 个 ins；
 *    old 非空至少 1 个 del），w:p 起始标签总数不变。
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

export interface TrackedExportResult { ok: boolean; applied: number; problems: string[] }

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

interface Seg { tIdx: number; rIdx: number; text: string; pStart: number; pEnd: number }
interface Para { start: number; end: number; text: string; segs: Seg[] }

/** 文档序的 w:p（深度优先，含表内与文本框内的 w:p —— 与 src/doc/docx.ts 的 docxParagraph 口径一致）。 */
function collectParagraphs(xml: string, els: El[]): Para[] {
  const out: Para[] = []
  for (let i = 0; i < els.length; i++) {
    const p = els[i]!
    if (p.local !== 'p') continue
    const segs: Seg[] = []
    let text = ''
    for (let j = i + 1; j < els.length && els[j]!.start < p.end; j++) {
      const t = els[j]!
      if (t.local !== 't' || t.parent < 0) continue
      const par = els[t.parent]!
      if (par.local !== 'r' || par.prefix !== t.prefix) continue
      if (hasAncestorLocal(els, j, i, ['txbxContent', 'p', 'tbl'])) continue
      const s = decodeXmlEntities(xml.slice(t.innerStart, t.innerEnd))
      segs.push({ tIdx: j, rIdx: t.parent, text: s, pStart: text.length, pEnd: text.length + s.length })
      text += s
    }
    out.push({ start: p.start, end: p.end, text, segs })
  }
  return out
}

// ------------------------------------------------------------------ 单条改动的切分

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
  const insXml = (insId: number): string => newText === '' ? '' :
    `<w:ins w:id="${insId}" w:author="${AUTHOR}" w:date="${dateAttr}"><w:r>${firstRPr}${tEl(newText)}</w:r></w:ins>`
  const wrapDel = (delId: number, body: string): string =>
    `<w:del w:id="${delId}" w:author="${AUTHOR}" w:date="${dateAttr}">${body}</w:del>`
  let mergeable = true
  for (let gi = 1; gi < parts.length && mergeable; gi++) {
    if (parts[gi - 1]!.tailXml !== '' || parts[gi]!.preXml !== '' || xml.slice(parts[gi - 1]!.run.end, parts[gi]!.run.start).trim() !== '') mergeable = false
  }
  const spans: Span[] = []
  let del = 0
  const insX = insXml(id + 1)
  if (mergeable) {
    // 相邻被改 run 之间没有剩余内容 → 一个 w:del（多个 run）+ 一个 w:ins；run 之间的原样空白照抄
    const first = parts[0]!
    const last = parts[parts.length - 1]!
    let region = ''
    for (let gi = 0; gi < parts.length; gi++) {
      if (gi > 0) region += xml.slice(parts[gi - 1]!.run.end, parts[gi]!.run.start)
      region += parts[gi]!.preXml
    }
    const delBody = parts.map(p => p.delRun).join('')
    if (delBody !== '') { region += wrapDel(id, delBody); del++ }
    region += insX + last.tailXml
    if (region !== '') spans.push({ start: first.run.start, end: last.run.end, xml: region })
  } else {
    parts.forEach((p, gi) => {
      let body = p.preXml
      if (p.delRun !== '') { body += wrapDel(id + gi, p.delRun); del++ }
      if (gi === 0) body += insX
      body += p.tailXml
      if (body !== '') spans.push({ start: p.run.start, end: p.run.end, xml: body })
    })
  }
  return { spans, runs: groups.map(g => g.rIdx), ins: insX === '' ? 0 : 1, del }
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
  const xml = docEntry.data.toString('utf8')
  const els = scanElements(xml)
  const paras = collectParagraphs(xml, els)

  const blockPara = new Map<string, number>()
  for (const b of input.bm?.blocks ?? []) if (typeof b.docxParagraph === 'number') blockPara.set(b.blockId, b.docxParagraph)
  const byPara = new Map<number, { c: TrackedChange; i: number }[]>()
  input.changes.forEach((c, i) => {
    const pi = c.docxParagraph ?? blockPara.get(c.blockId)
    if (pi === undefined || !Number.isInteger(pi) || pi < 0 || pi >= paras.length) {
      problems.push(`${label(c, i)}：无法定位段落（docxParagraph 缺失或越界）`)
      return
    }
    const list = byPara.get(pi)
    if (list) list.push({ c, i })
    else byPara.set(pi, [{ c, i }])
  })

  let nextId = maxRevisionId(xml) + 1
  const date = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
  const spans: Span[] = []
  const claimed = new Set<number>()
  let applied = 0
  let expIns = 0
  let expDel = 0
  // 同段多条改动按 charStart 排序；重叠或落在同一 run 的后续改动 → problem 跳过（不重排、不丢内容）

  for (const pi of [...byPara.keys()].sort((a, b) => a - b)) {
    const para = paras[pi]!
    const list = byPara.get(pi)!
    list.sort((a, b) => a.c.charStart - b.c.charStart || a.c.charEnd - b.c.charEnd || a.i - b.i)
    let prevEnd = -1
    for (const { c, i } of list) {
      const bad = (why: string): void => { problems.push(`${label(c, i)} 段${pi}：${why}`) }
      if (!Number.isInteger(c.charStart) || !Number.isInteger(c.charEnd) || c.charStart < 0 || c.charEnd < c.charStart) { bad('偏移非法'); continue }
      let cs = c.charStart
      let ce = c.charEnd
      if (para.text.slice(cs, ce) !== c.old) {
        const lead = para.text.length - para.text.trimStart().length
        if (lead > 0 && para.text.slice(cs + lead, ce + lead) === c.old) { cs += lead; ce += lead }
        else { bad(`old 与段落文本不匹配（期望 "${c.old}"，实际 "${para.text.slice(cs, ce)}"）`); continue }
      }
      if (cs < prevEnd) { bad('与同段前一条改动重叠'); continue }
      if (para.segs.some(s => claimed.has(s.rIdx) && s.pStart < ce && s.pEnd > cs)) { bad('与同段前一条改动落在同一 run'); continue }
      const plan = planChange(xml, els, para, cs, ce, c.new, nextId, date)
      if (plan.error) { bad(plan.error); continue }
      for (const r of plan.runs) claimed.add(r)
      spans.push(...plan.spans)
      nextId += Math.max(2, plan.runs.length + 1)
      applied++
      expIns += plan.ins
      expDel += plan.del
      prevEnd = ce
    }
  }

  spans.sort((a, b) => a.start - b.start)
  let outXml = ''
  let pos = 0
  for (const s of spans) {
    if (s.start < pos) throw new BrError('EDIT_INTERNAL', '内部错误：替换区间重叠')
    outXml += xml.slice(pos, s.start) + s.xml
    pos = s.end
  }
  outXml += xml.slice(pos)

  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, zipWrite(entries.map(e => ({
    name: e.name,
    data: e.name === DOC_PART ? Buffer.from(outXml, 'utf8') : e.data,
    method: 'deflate' as const,
  }))))

  // ---- 自检：重读产物
  try {
    const part = zipRead(readFileSync(out)).find(e => e.name === DOC_PART)
    if (!part) throw new Error(`${DOC_PART} 缺失`)
    const doc = part.data.toString('utf8')
    const insDelta = countOf(doc, '<w:ins ') - countOf(xml, '<w:ins ')
    const delDelta = countOf(doc, '<w:del ') - countOf(xml, '<w:del ')
    if (insDelta !== expIns) problems.push(`自检失败：w:ins 增量 ${insDelta} ≠ 预期 ${expIns}`)
    if (delDelta !== expDel) problems.push(`自检失败：w:del 增量 ${delDelta} ≠ 预期 ${expDel}`)
    const pBefore = countParagraphTags(xml)
    const pAfter = countParagraphTags(doc)
    if (pBefore !== pAfter) problems.push(`自检失败：w:p 数 ${pBefore} → ${pAfter}`)
  } catch (e) {
    problems.push(`自检失败：${e instanceof Error ? e.message : String(e)}`)
  }

  return { ok: problems.length === 0, applied, problems }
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
    chars += decodeXmlEntities(xml.slice(e.innerStart, e.innerEnd)).length
  }
  return { paragraphs, chars }
}
