/**
 * src/mechanical/checkers/refs.ts —— 题录解析 + 正文↔文献表配对 + 轻量 GB/T 7714 校验 + 自引集中度（B2-02）。
 *
 * 口径（docs/CONTRACTS.md §3、docs/WBS.md B2-02）：
 *  - 题录解析（正则优先，provenance 'regex'）：
 *      `作者. 题名[M]. 出版地: 出版社, 年.`、`作者. 题名[J]. 刊名, 年, 卷(期): 页.`、
 *      `作者. 题名[D]. 城市: 学校, 年.`、`作者. 题名[EB/OL]. (日期)[日期]. URL.` 等 GB/T 7714 常见形态。
 *  - 正文引用 `[1]`（含 `[1-3]` / `[1,2]`）↔ 文献表条目配对：
 *      · 引用编号越界（正文引了文献表没有的序号）→ triage 'error'、severity 'MAJOR'、ruleId 'C-REF-CITE'；
 *      · 文献表条目从未被引用 → triage 'hint'、severity 'SUGGESTION'、ruleId 'C-REF-UNCITED'；
 *      · 重复题录 → triage 'suspected'、severity 'MINOR'、ruleId 'C-REF-DUP'；
 *      · GB/T 7714 轻量格式偏差（缺 `[M]` 类型标识、作者与题名间缺 `. `、缺出版年）→ triage 'hint'、
 *        severity 'MINOR'、ruleId 'C-REF-FORMAT'，**绝不给 BLOCKER**（只是轻量校验）。
 *  - 自引集中度：同一第一作者的题录占比 ≥40% 且 ≥2 条（或调用方传入本书作者名 authorNames 时的自引条目占比）
 *      → triage 'hint'、severity 'MINOR'、ruleTag 'self_citation_concentration'、ruleId 'C-REF-SELF'。
 *  - CitationAudit：{ entries, citedIds, missingRefs, uncited, duplicates, selfCitationRatio, selfCitationFlag }。
 *  - 确定性：无随机 / 无时间；同输入两次结果一致。只读、只用 node:* 内置。
 */
import type { BookBlock, BookMap } from '../../contracts.ts'
import type { CitationAudit, MechFinding, RefEntry } from '../types.ts'
import { blockIndexMap, mkFinding, scannableBlocks } from './common.ts'

const CHECKER_ID = 'refs'
const CAT = 'citation'

// ---------------------------------------------------------------- 题录解析

const ID_PREFIX_RE = /^\s*[\[［]\s*(\d{1,4})\s*[\]］]\s*/
const DOC_TYPE_RE = /[\[［]\s*([A-Z]{1,2})\s*(?:\/\s*(OL|CD|DK|MT))?\s*[\]］]/
/** 期刊页码：允许「82-」「82–」等止页待补的显式缺口形态。 */
const JOURNAL_PAGES_RE = /[:：]\s*([0-9]+(?:[-–—~][0-9]*)?)/

function splitAuthors(authorPart: string): string[] {
  return authorPart
    .split(/[,，;；、]/)
    .map((s) => s.trim().replace(/^等$/, '').trim())
    .filter((s) => s.length > 0 && s !== '等')
    .map((s) => s.replace(/\s+/g, ' '))
    .filter((s) => s.length > 0)
}

/**
 * 解析一条题录原文 → RefEntry（provenance 恒 'regex'）。
 * 解析不到作者 / 题名时仍返回条目（字段缺省），由轻量格式校验给出 hint。
 */
export function parseRefEntry(raw: string, extra: { id?: number; blockId?: string; charStart?: number; charEnd?: number } = {}): RefEntry {
  const text = String(raw ?? '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim()
  const entry: RefEntry = {
    id: extra.id ?? -1,
    raw: text,
    authors: [],
    title: '',
    provenance: 'regex',
    fieldsProvenance: {},
  }
  if (extra.blockId !== undefined) entry.blockId = extra.blockId
  if (extra.charStart !== undefined) entry.charStart = extra.charStart
  if (extra.charEnd !== undefined) entry.charEnd = extra.charEnd

  let rest = text
  const idm = ID_PREFIX_RE.exec(rest)
  if (idm) {
    if (entry.id < 0) entry.id = Number.parseInt(idm[1]!, 10)
    rest = rest.slice(idm[0].length)
  }

  const dtm = DOC_TYPE_RE.exec(rest)
  let head: string
  let tail = ''
  if (dtm) {
    entry.docType = dtm[2] ? `${dtm[1]}/${dtm[2]}` : dtm[1]!
    head = rest.slice(0, dtm.index).trim()
    tail = rest.slice(dtm.index + dtm[0].length).replace(/^\s*[.．。]\s*/, '').trim()
  } else {
    head = rest
  }

  // head = 「作者. 题名」：以第一个「. 」切分（中文题名里极少出现半角句点）
  const sep = /[.．]\s+/.exec(head)
  let authorPart = ''
  let titlePart = ''
  if (sep) {
    authorPart = head.slice(0, sep.index).trim()
    titlePart = head.slice(sep.index + sep[0].length).trim()
  } else {
    // 无「. 」分隔：尝试在中文字符与字母间切（作者多为 2-4 字人名）——只做保守启发：前 2-6 字含「等」或常见姓氏
    titlePart = head.trim()
  }
  entry.authors = splitAuthors(authorPart)
  entry.title = titlePart.replace(/[.．]$/, '').trim()

  if (tail.length > 0) {
    if (entry.docType === 'J' || entry.docType === 'J/OL') {
      // 刊名, 年, 卷(期): 页.
      const jm = /^(.+?)\s*[,，]\s*((?:19|20)\d{2})(?:[a-z])?\s*(?:[,，]\s*(\d+)\s*(?:\((\d+)\))?)?\s*(?:[:：]\s*([0-9\-–—~+]+))?/.exec(tail)
      if (jm) {
        entry.journal = jm[1]!.trim()
        entry.year = jm[2]!
        if (jm[3]) entry.volume = jm[3]
        if (jm[4]) entry.issue = jm[4]
        if (jm[5]) entry.pages = jm[5]
      } else {
        const ym = /((?:19|20)\d{2})/.exec(tail)
        if (ym) entry.year = ym[1]!
      }
      if (!entry.pages) {
        const pf = JOURNAL_PAGES_RE.exec(tail)
        if (pf) entry.pages = pf[1]!
      }
    } else {
      // 出版地: 出版社, 年. / 城市: 学校, 年. / 日期[日期]. URL.
      const pm = /^(.+?)\s*[:：]\s*(.+?)\s*[,，]\s*((?:19|20)\d{2})(?:[a-z])?\s*[.．]?/.exec(tail)
      if (pm) {
        entry.place = pm[1]!.trim()
        entry.publisher = pm[2]!.trim()
        entry.year = pm[3]!
      } else {
        const ym = /((?:19|20)\d{2})/.exec(tail)
        if (ym) entry.year = ym[1]!
      }
      const um = /(https?:\/\/[^\s]+)/.exec(tail)
      if (um) entry.url = um[1]!.replace(/[.．]$/, '')
    }
    const um2 = /(https?:\/\/[^\s]+)/.exec(tail)
    if (um2 && !entry.url) entry.url = um2[1]!.replace(/[.．]$/, '')
    const pm2 = /([0-9]+[-–—~][0-9]+)/.exec(tail)
    if (pm2 && !entry.pages && entry.docType !== 'J') entry.pages = pm2[1]!
  }

  // 逐字段 provenance（全部 regex）
  const fp: Record<string, 'regex'> = {}
  for (const k of ['id', 'authors', 'title', 'docType', 'place', 'publisher', 'year', 'journal', 'volume', 'issue', 'pages', 'url']) {
    if ((entry as unknown as Record<string, unknown>)[k] !== undefined) fp[k] = 'regex'
  }
  entry.fieldsProvenance = fp
  const first = entry.authors[0]
  if (first) {
    entry.authorKey = first.replace(/\s+/g, '')
    entry.selfCitation = false
  }
  return entry
}

export interface ParsedRefAnchor {
  entry: RefEntry
  blockId: string
  charStart: number
  charEnd: number
}

/**
 * 从 BookMap 的 reference 块解析全部题录（逐行切分；每条带 blockId 与块内偏移）。
 * 无 reference 块时回退：识别「看起来像题录」的段落（含 [M]/[J]/[D]/[S]/[C] 标识且以年份结尾）。
 */
export function parseReferences(bm: BookMap): ParsedRefAnchor[] {
  const out: ParsedRefAnchor[] = []
  const blocks = scannableBlocks(bm)
  const refBlocks = blocks.filter((b) => b.type === 'reference')
  const candidates: BookBlock[] = refBlocks.length > 0 ? refBlocks : blocks.filter((b) => b.type === 'paragraph' && /[\[［][MJDCSPRGNZ]{1,2}(?:\/OL)?[\]］]/.test(b.text))
  for (const b of candidates) {
    const text = b.text
    let pos = 0
    for (const line of text.split('\n')) {
      const lineStart = pos
      pos += line.length + 1
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      const lead = line.indexOf(trimmed)
      const start = lineStart + lead
      const end = start + trimmed.length
      if (!/^[\[［]\s*\d+\s*[\]］]|^[A-Za-z\u4e00-\u9fff]/.test(trimmed)) continue
      if (trimmed.length < 6) continue
      const entry = parseRefEntry(trimmed, { blockId: b.blockId, charStart: start, charEnd: end })
      out.push({ entry, blockId: b.blockId, charStart: start, charEnd: end })
    }
  }
  // 无序号时按出现序补 id（-1 → 序号）
  let autoId = 1
  for (const p of out) {
    if (p.entry.id < 0) p.entry.id = autoId
    autoId = Math.max(autoId, p.entry.id) + 1
  }
  return out
}

// ---------------------------------------------------------------- 正文引用扫描

export interface CitationRef {
  /** 1 起序号（-1 = 作者-年制，不映射编号） */
  ids: number[]
  blockId: string
  charStart: number
  charEnd: number
  text: string
  kind: 'numeric' | 'authoryear'
  author?: string
  year?: string
}

const NUMERIC_CITE_RE = /[\[［]\s*(\d{1,4}(?:\s*[-–—~,，]\s*\d{1,4})*)\s*[\]］]/g
const AUTHOR_YEAR_RE = /[（(]\s*([\u4e00-\u9fffA-Za-z·.\-]{2,20}(?:\s*(?:等|et al\.?))?(?:\s*[,，、]\s*[\u4e00-\u9fffA-Za-z·.\-]{2,20})*)\s*[,，]\s*((?:19|20)\d{2})[a-z]?\s*[）)]/g

/**
 * 数学区间 / 矩阵下标语境判定（M7）：「区间 [1,2]」「x ∈ [1,2]」「取值 [1, 2]」不是文献引用。
 * 命中时该 `[n]` / `[n,m]` 不当作引用编号（不报越界）。
 */
function isMathIntervalContext(text: string, index: number): boolean {
  const pre = text.slice(Math.max(0, index - 10), index)
  if (/(?:∈|区间|范围|取值|值域|定义域|闭区间|开区间|半开区间|矩阵|向量|数组|下标|索引)\s*$/.test(pre)) return true
  // 前一个非空白字符是 [ / = / ∈（如 `[[1,2],[3,4]]`、`x = [1,2]`、`x ∈ [1,2]`）→ 数学集合写法
  // 注意：不把「，[3]」当数学写法——「……，[3]」是正文里常见的引用标点。
  const t = pre.replace(/\s+$/, '')
  const last = t.slice(-1)
  if (last === '[' || last === '［' || last === '=' || last === '＝' || last === '∈') return true
  // 前一个非空白字符是半角逗号且「逗号后紧跟 [」的形态（如 `[[1,2],[3,4]]`：`]` 后跟 `,` 不判；`[1,2]` 内部的 `,` 由内层 m 的 index 判断）
  if (last === ',') return true
  return false
}

function expandIdList(s: string): number[] {
  const ids: number[] = []
  for (const part of s.split(/[,，]/)) {
    const t = part.trim()
    if (!t) continue
    const range = /^(\d{1,4})\s*[-–—~]\s*(\d{1,4})$/.exec(t)
    if (range) {
      const a = Number.parseInt(range[1]!, 10)
      const b = Number.parseInt(range[2]!, 10)
      if (b >= a && b - a <= 50) for (let k = a; k <= b; k++) ids.push(k)
      else {
        ids.push(a)
        ids.push(b)
      }
    } else if (/^\d{1,4}$/.test(t)) {
      ids.push(Number.parseInt(t, 10))
    }
  }
  return ids
}

/** 扫描正文块（非 reference / 非 excluded）里的 `[n]` 与 `（张三，2020）` 类引用。 */
export function scanCitations(bm: BookMap): CitationRef[] {
  const out: CitationRef[] = []
  for (const b of scannableBlocks(bm)) {
    if (b.type === 'reference') continue
    if (b.type === 'table') continue
    const text = b.text
    NUMERIC_CITE_RE.lastIndex = 0
    for (let m = NUMERIC_CITE_RE.exec(text); m !== null; m = NUMERIC_CITE_RE.exec(text)) {
      if (isMathIntervalContext(text, m.index)) continue
      const ids = expandIdList(m[1]!)
      if (ids.length === 0) continue
      out.push({ ids, blockId: b.blockId, charStart: m.index, charEnd: m.index + m[0].length, text: m[0], kind: 'numeric' })
    }
    AUTHOR_YEAR_RE.lastIndex = 0
    for (let m = AUTHOR_YEAR_RE.exec(text); m !== null; m = AUTHOR_YEAR_RE.exec(text)) {
      const author = m[1]!.replace(/\s*(等|et al\.?)\s*$/, '').split(/[,，、]/)[0]!.trim()
      out.push({ ids: [-1], blockId: b.blockId, charStart: m.index, charEnd: m.index + m[0].length, text: m[0], kind: 'authoryear', author, year: m[2]! })
    }
  }
  return out
}

// ---------------------------------------------------------------- 引用审计

function normKey(s: string): string {
  return s.normalize('NFKC').replace(/\s+/g, '').toLowerCase()
}

function entryDupKey(e: RefEntry): string {
  const title = normKey(e.title)
  const first = normKey(e.authors[0] ?? '')
  const year = e.year ?? ''
  if (title.length > 0) return `${first}|${title}|${year}`
  return normKey(e.raw)
}

export interface RefAuditOptions {
  /** 调用方传入的题录（PARSE_REF / llm 字段等）；不给则从 bm 的 reference 块正则解析 */
  refs?: RefEntry[]
  /** 本书作者名（用于自引判定）；不给则按「同一第一作者占比」计算集中度 */
  authorNames?: string[]
  /** 是否产出题录相关的 MechFinding（默认 true） */
  findings?: boolean
}

export interface RefAuditResult {
  findings: MechFinding[]
  audit: CitationAudit
}

/** 仅 CitationAudit（findings 为空）的便捷入口由 runRefsAudit 提供；这里给出两者。 */
export function checkRefs(bm: BookMap, opts: RefAuditOptions = {}): MechFinding[] {
  return runRefsAudit(bm, opts).findings
}

/**
 * 题录 + 引用审计主入口：返回 { findings, audit }。
 * findings 含：引用编号越界 / 作者-年引用落空 / 文献表条目未被引用 / 重复题录 / GB/T 7714 轻量偏差 / 自引集中度。
 */
export function runRefsAudit(bm: BookMap, opts: RefAuditOptions = {}): RefAuditResult {
  const findings: MechFinding[] = []
  const bmMap = blockIndexMap(bm)

  let anchors: ParsedRefAnchor[]
  if (Array.isArray(opts.refs) && opts.refs.length > 0) {
    anchors = opts.refs.map((e) => {
      const block = e.blockId ? bmMap.get(e.blockId) : undefined
      if (!block || !e.blockId) return { entry: e, blockId: e.blockId ?? '', charStart: -1, charEnd: -1 }
      const raw = typeof e.raw === 'string' ? e.raw.trim() : ''
      // 1) 调用方给了合法区间 → 原样用
      if (e.charStart !== undefined && e.charEnd !== undefined && e.charStart >= 0 && e.charEnd <= block.text.length && e.charEnd > e.charStart) {
        return { entry: e, blockId: e.blockId, charStart: e.charStart, charEnd: e.charEnd }
      }
      // 2) 未给区间（如 PARSE_REF 产物）：块内原样找 raw
      if (raw.length > 0) {
        const at = block.text.indexOf(raw)
        if (at >= 0) return { entry: e, blockId: e.blockId, charStart: at, charEnd: at + raw.length }
      }
      // 3) 退回整块（仍保证 old === block.text.slice(0, len)）
      return { entry: e, blockId: e.blockId, charStart: 0, charEnd: block.text.length }
    })
  } else {
    anchors = parseReferences(bm)
  }
  const entries = anchors.map((a) => a.entry)

  // ---- 自引 / 集中度 ----
  const authorSet = new Set((opts.authorNames ?? []).map((s) => normKey(s)).filter((s) => s.length > 0))
  const firstGroups = new Map<string, number[]>()
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!
    const k = normKey(e.authors[0] ?? '')
    if (!k) continue
    const arr = firstGroups.get(k) ?? []
    arr.push(i)
    firstGroups.set(k, arr)
    if (authorSet.size > 0 && [...authorSet].some((a) => k === a || k.includes(a) || a.includes(k))) e.selfCitation = true
  }

  let selfCitationRatio = 0
  let selfCitationFlag = false
  let selfGroupIdx: number[] = []
  let selfGroupKey = ''
  if (authorSet.size > 0) {
    const selfIdx: number[] = []
    for (let i = 0; i < entries.length; i++) if (entries[i]!.selfCitation === true) selfIdx.push(i)
    selfCitationRatio = entries.length > 0 ? selfIdx.length / entries.length : 0
    selfCitationFlag = selfIdx.length >= 2 && selfCitationRatio >= 0.4
    selfGroupIdx = selfIdx
  } else {
    // 无本书作者名：按「同一第一作者占比」判集中度
    let best: { key: string; idx: number[] } | null = null
    for (const [k, idx] of firstGroups) {
      if (!best || idx.length > best.idx.length) best = { key: k, idx }
    }
    if (best && entries.length > 0) {
      selfCitationRatio = best.idx.length / entries.length
      selfCitationFlag = best.idx.length >= 2 && selfCitationRatio >= 0.4
      selfGroupIdx = best.idx
      selfGroupKey = best.key
    }
  }

  if (opts.findings !== false && selfCitationFlag && selfGroupIdx.length > 0) {
    const anchor = anchors[selfGroupIdx[0]!]!
    const block = bmMap.get(anchor.blockId)
    if (block && anchor.charEnd <= block.text.length && anchor.charEnd > anchor.charStart) {
      const old = block.text.slice(anchor.charStart, anchor.charEnd)
      const pct = Math.round(selfCitationRatio * 1000) / 10
      findings.push(
        mkFinding({
          checkerId: CHECKER_ID, ruleId: 'C-REF-SELF', blockId: anchor.blockId, charStart: anchor.charStart, charEnd: anchor.charEnd, old,
          message: `自引集中度偏高：同一第一作者（或本书作者）的题录 ${selfGroupIdx.length} 条，占文献表 ${entries.length} 条的 ${pct}%（≥40% 且 ≥2 条）`,
          category: CAT, severity: 'MINOR', triage: 'hint',
          ruleTag: 'self_citation_concentration',
          detail: { count: selfGroupIdx.length, total: entries.length, ratio: selfCitationRatio, authorKey: selfGroupKey || entries[selfGroupIdx[0]!]!.authorKey || '' },
        }),
      )
    }
  }

  // ---- 正文引用（仅当有题录时才判）----
  const cites = entries.length > 0 ? scanCitations(bm) : []
  const idSet = new Set(entries.filter((e) => e.id >= 0).map((e) => e.id))
  const citedIdsSet = new Set<number>()
  const missingRefsSet = new Set<number>()
  const reportedMissing = new Set<string>()

  for (const c of cites) {
    if (c.kind === 'numeric') {
      const missingHere = c.ids.filter((id) => !idSet.has(id))
      for (const id of c.ids) if (idSet.has(id)) citedIdsSet.add(id)
      for (const id of missingHere) missingRefsSet.add(id)
      if (missingHere.length > 0 && reportedMissing.size < 200) {
        const block = bmMap.get(c.blockId)
        if (!block) continue
        const old = block.text.slice(c.charStart, c.charEnd)
        if (old.length === 0) continue
        const key = `${c.blockId}:${c.charStart}`
        if (reportedMissing.has(key)) continue
        reportedMissing.add(key)
        findings.push(
          mkFinding({
            checkerId: CHECKER_ID, ruleId: 'C-REF-CITE', blockId: c.blockId, charStart: c.charStart, charEnd: c.charEnd, old,
            message: `引用编号越界：正文引用 ${missingHere.map((id) => `[${id}]`).join('、')} 在文献表（共 ${entries.length} 条）中找不到对应条目`,
            category: CAT, severity: 'MAJOR', triage: 'error',
            detail: { missingIds: missingHere, ...(c.ids.length > 0 ? { citedIds: c.ids } : {}) },
          }),
        )
      }
    } else {
      // 作者-年制引用：题录里找 author + year
      const surname = normKey(c.author ?? '')
      const year = c.year ?? ''
      const matched = entries.some((e) => {
        if (e.year !== year) return false
        const rawN = normKey(e.raw)
        if (surname.length > 0 && rawN.includes(surname)) return true
        return e.authors.some((a) => normKey(a).includes(surname))
      })
      if (!matched) {
        const block = bmMap.get(c.blockId)
        if (!block) continue
        const old = block.text.slice(c.charStart, c.charEnd)
        if (old.length === 0) continue
        findings.push(
          mkFinding({
            checkerId: CHECKER_ID, ruleId: 'C-REF-CITE', blockId: c.blockId, charStart: c.charStart, charEnd: c.charEnd, old,
            message: `作者-年制引用「${c.text}」在文献表中找不到对应条目`,
            category: CAT, severity: 'MINOR', triage: 'hint',
            detail: { author: c.author, year: c.year },
          }),
        )
      }
    }
  }

  // ---- 文献表条目从未被引用 ----
  const uncited: number[] = []
  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i]!
    if (a.entry.id < 0) continue
    if (citedIdsSet.has(a.entry.id)) continue
    uncited.push(a.entry.id)
    if (a.charStart < 0 || a.charEnd <= a.charStart) continue // 调用方没给可定位的锚点 → 只记审计，不出 finding
    const block = bmMap.get(a.blockId)
    if (!block) continue
    const old = a.charEnd <= block.text.length ? block.text.slice(a.charStart, a.charEnd) : a.entry.raw
    if (old.length === 0) continue
    findings.push(
      mkFinding({
        checkerId: CHECKER_ID, ruleId: 'C-REF-UNCITED', blockId: a.blockId, charStart: a.charStart, charEnd: a.charEnd, old,
        message: `文献表条目 [${a.entry.id}] 在全书中未被正文引用（${a.entry.title || a.entry.raw.slice(0, 20)}）`,
        category: CAT, severity: 'SUGGESTION', triage: 'hint',
        detail: { refId: a.entry.id },
      }),
    )
  }

  // ---- 重复题录 ----
  const dupGroups = new Map<string, ParsedRefAnchor[]>()
  for (const a of anchors) {
    const k = entryDupKey(a.entry)
    const arr = dupGroups.get(k) ?? []
    arr.push(a)
    dupGroups.set(k, arr)
  }
  const duplicates: string[][] = []
  for (const arr of dupGroups.values()) {
    if (arr.length < 2) continue
    duplicates.push(arr.map((a) => a.entry.raw))
    for (let k = 1; k < arr.length; k++) {
      const a = arr[k]!
      if (a.charStart < 0 || a.charEnd <= a.charStart) continue
      const block = bmMap.get(a.blockId)
      if (!block) continue
      if (a.charEnd > block.text.length) continue
      const old = block.text.slice(a.charStart, a.charEnd)
      if (old.length === 0) continue
      const first = arr[0]!
      if (first.charStart < 0 || first.charEnd > block.text.length) continue
      findings.push(
        mkFinding({
          checkerId: CHECKER_ID, ruleId: 'C-REF-DUP', blockId: a.blockId, charStart: a.charStart, charEnd: a.charEnd, old,
          message: `重复题录：与 ${first.blockId} 的文献条目内容重复（${a.entry.title || a.entry.raw.slice(0, 20)}）`,
          category: CAT, severity: 'MINOR', triage: 'suspected',
          secondAnchor: { blockId: first.blockId, exact: block.text.slice(first.charStart, first.charEnd) },
          detail: { duplicateOf: first.entry.id },
        }),
      )
    }
  }

  // ---- GB/T 7714 轻量格式偏差（hint / suspected，绝不给 BLOCKER）----
  if (opts.findings !== false) {
    for (const a of anchors) {
      const e = a.entry
      if (e.provenance !== 'regex') continue // 含 llm 字段的题录不进机械定错（由裁决层 needsReview）
      if (a.charStart < 0 || a.charEnd <= a.charStart) continue
      const block = bmMap.get(a.blockId)
      if (!block) continue
      if (a.charEnd > block.text.length) continue
      const old = block.text.slice(a.charStart, a.charEnd)
      if (old.length === 0) continue
      const issues: string[] = []
      const semanticIssues: string[] = []
      if (!e.docType) issues.push('缺文献类型标识（如 [M]、[J]、[D]）')
      if (e.authors.length === 0) issues.push('缺作者')
      if (!e.title) issues.push('缺题名')
      if (!e.year) issues.push('缺出版年')
      // 语义级题录异常（D-078）：只报明显的机读/录入损坏线索，不下「伪造/不存在」断言。
      // 作者名中的连续非字母噪声（如 "A H a L V G"、"AH DLVG"）或 "(none)" / "(Complete)" 占位符
      const authorBlob = e.authors.join(' ')
      if (/\(\s*(?:none|complete|unknown|n\/a)\s*\)/i.test(authorBlob)) {
        semanticIssues.push('作者字段含占位文本，须核对原始题录')
      }
      if (/[A-Za-z]{3,}\s+[A-Za-z]{3,}/.test(authorBlob) && /[A-Za-z]{4,}/.test(e.title ?? '')) {
        // 拉丁字母作者名中连续 ≥3 个全大写词（如 "A H a L V G" / "AH DLVG"）→ 疑似 OCR/解析串列
        const upperRuns = authorBlob.match(/\b[A-Z]{2,}\b/g) ?? []
        if (upperRuns.length >= 2) semanticIssues.push('作者姓名疑似大小写或解析异常，须核对原始题录')
      }
      if (e.pages && /(?:^|[:：\-–—])\s*0\s*[-–—~]\s*\d/.test(e.pages)) {
        semanticIssues.push('页码起始为 0，须核对页码字段')
      }
      if (e.pages && /(?:^|[:：\-–—])\s*\d+\s*[-–—~]\s*$/.test(e.pages)) {
        semanticIssues.push('页码止页待补（形如「82-」），须补齐止页')
      }
      if (e.docType === 'J' && e.journal && e.year && !e.pages) {
        semanticIssues.push('期刊题录缺页码，须核对是否解析遗漏')
      }
      const pageRange = /[:：]\s*(\d{1,4})\s*[-–—~]\s*(\d{1,4})\b/.exec(old)
      if (pageRange && Number(pageRange[1]) === 0) {
        semanticIssues.push('页码起始为 0，须核对页码字段')
      }
      if (/\b\d{6}\s*-\s*\d{2}\b/.test(old)) {
        semanticIssues.push('页码范围含疑似挤压数字（缺空格或连字符），须核对')
      }
      if (e.year && e.journal && !e.volume && !e.issue && !e.pages) {
        semanticIssues.push('期刊题录缺卷、期、页码，须核对是否解析遗漏')
      }
      if (e.docType === 'J' && e.authors.length > 0 && e.title && /(?:^|\s)(?:Dk|NA|N\/A)(?:\s|$)/.test(old)) {
        semanticIssues.push('题录含可疑缩写字段，须核对')
      }
      // 与正文一致性的弱线索：题录作者全为单字母缩写串（如 "A S S A"）且无正常姓氏形态
      if (e.authors.length >= 3 && e.authors.every((a) => /^[A-Za-z](?:\s+[A-Za-z]){0,2}$/.test(a.trim()) && !/[a-z]{2,}/.test(a.trim()))) {
        semanticIssues.push('作者姓名疑似被拆成单字母组合，须核对原始题录')
      }
      issues.push(...semanticIssues)
      if (issues.length === 0) continue
      const lite = issues.filter((s) => s !== '缺文献类型标识（如 [M]、[J]、[D]）')
      findings.push(
        mkFinding({
          checkerId: CHECKER_ID, ruleId: 'C-REF-FORMAT', blockId: a.blockId, charStart: a.charStart, charEnd: a.charEnd, old,
          message: `题录轻量格式偏差（GB/T 7714）：${issues.join('；')}`,
          category: CAT,
          severity: 'MINOR',
          triage: semanticIssues.length > 0 ? 'suspected' : (lite.length > 0 ? 'suspected' : 'hint'),
          detail: { issues, semanticIssues, docType: e.docType ?? null },
        }),
      )
    }
  }

  const audit: CitationAudit = {
    entries,
    citedIds: [...citedIdsSet].sort((x, y) => x - y),
    missingRefs: [...missingRefsSet].sort((x, y) => x - y),
    uncited: [...uncited].sort((x, y) => x - y),
    duplicates,
    selfCitationRatio,
    selfCitationFlag,
  }

  return { findings, audit }
}
