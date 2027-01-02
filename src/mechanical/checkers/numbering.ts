/**
 * src/mechanical/checkers/numbering.ts —— 编号连续性与参见落空检查器（B2-02）。
 *
 * 口径（docs/CONTRACTS.md §3、docs/WBS.md B2-02）：
 *  - 编号连续性（ruleId 'C-NUMBERING'）：章 / 节 / 图 / 表 / 式 的编号序列跳号、重复、回退、首号不为 1。
 *    · 章：「第三章 …」类一级标题（中文数字 / 阿拉伯数字）按出现序检查 1,2,3…；
 *    · 节：二级标题里的「一、」「（一）」中文序号（`一、`）、`3.2` 数字小节号（同一章内 minor 递增）、`第X节`；
 *    · 图 / 表 / 式：题注块（`图 1-1 标题`、`表 4-1 …`、`式(1-1)`）。有章前缀（`1-1`）按章分组、无前缀按全书一组，
 *      每组必须从 1 起、逐 1 递增（跳号 / 重复 / 回退均报）。
 *  - 参见落空（ruleId 'C-CROSSREF'）：正文「见表 2-3」「如图 1-2」「图 1-2 所示」「见 3.2 节」「见第 3 章」等
 *    指向全书查无此号的编号 → 报「参见落空」。
 *  - 所有 MechFinding：confidence 'certain'，category 'numbering'，triage 'error'，severity 'MAJOR'，
 *    old === block.text.slice(charStart, charEnd)。检查器只读、确定性。
 *  - 边界：excluded 块（引文 / 古籍 / 代码 / 文本框 / 域代码 / 修订区）与 reference 块不参与扫描。
 */
import type { BookBlock, BookMap } from '../../contracts.ts'
import type { MechFinding } from '../types.ts'
import { mkFinding, normalizeNumberToken, parseCnOrArabicNumber, scannableBlocks } from './common.ts'

const CHECKER_ID = 'numbering'
const CAT = 'numbering'

// ---------------------------------------------------------------- 题注（图 / 表 / 式）

export type CaptionKind = 'figure' | 'table' | 'formula'

export interface CaptionRef {
  kind: CaptionKind
  /** 章前缀（`图 1-2` → 1）；无前缀的 `图 3` → null */
  prefix: number | null
  /** 序号（`图 1-2` → 2；`图 3` → 3） */
  seq: number
  blockId: string
  /** 题注编号 token（含标记）：'图 1-2' / '表 4-1' / '式(1-1)' */
  token: string
  charStart: number
  charEnd: number
}

const FIG_TABLE_CAPTION_RE = /^(\s*)(图|表)\s*(\d{1,4})(?:\s*[-－–—.．]\s*(\d{1,4}))?(?![0-9])/
const FORMULA_CAPTION_RE = /^(\s*)式\s*[（(]?\s*(\d{1,4})\s*[-－–—.．]\s*(\d{1,4})\s*[)）]?/

function numToken(kind: CaptionKind, prefix: number | null, seq: number): string {
  const mark = kind === 'figure' ? '图' : kind === 'table' ? '表' : '式'
  return prefix === null ? `${mark} ${seq}` : `${mark} ${prefix}-${seq}`
}

/** 从题注块文本解析编号（不是题注返回 null）。 */
export function parseCaption(block: Pick<BookBlock, 'text' | 'type'>): { kind: CaptionKind; prefix: number | null; seq: number; charStart: number; charEnd: number; token: string } | null {
  const text = block.text
  if (typeof text !== 'string' || text.length === 0) return null
  if (block.type === 'table') return null
  // 题注形态：figure_caption 块（解析器已判为图题），或短段落（≤80 字且不含句号）——
  // 后者还必须「以图 X-Y / 表 X-Y 开头且编号后不是正文谓语」（「图 1-2 给出了三种类型的划分标准」是正文，不是题注）。
  const typedCaption = block.type === 'figure_caption'
  const looksCaption = typedCaption || (text.length <= 80 && !/[。；;]/.test(text))
  if (!looksCaption) return null

  let m = FORMULA_CAPTION_RE.exec(text)
  if (m) {
    if (!typedCaption && !captionTailOk(text.slice(m[0].length))) return null
    const prefix = Number.parseInt(m[2]!, 10)
    const seq = Number.parseInt(m[3]!, 10)
    return { kind: 'formula', prefix, seq, charStart: 0, charEnd: m[0].length, token: m[0].trim() }
  }
  m = FIG_TABLE_CAPTION_RE.exec(text)
  if (!m) return null
  if (!typedCaption && !captionTailOk(text.slice(m[0].length))) return null
  const kind: CaptionKind = m[2] === '图' ? 'figure' : 'table'
  let prefix: number | null
  let seq: number
  if (m[4] !== undefined) {
    prefix = Number.parseInt(m[3]!, 10)
    seq = Number.parseInt(m[4]!, 10)
  } else {
    prefix = null
    seq = Number.parseInt(m[3]!, 10)
  }
  const start = m[1]!.length
  const end = m[0].length
  return { kind, prefix, seq, charStart: start, charEnd: end, token: text.slice(start, end).trim() }
}

const KIND_ZH: Record<CaptionKind, string> = { figure: '图', table: '表', formula: '式' }

function tokenLabel(kind: CaptionKind, prefix: number | null, seq: number): string {
  return numToken(kind, prefix, seq)
}

/** 编号 token 之后的「正文谓语」：出现则说明这是正文句（「图 1-2 给出了…」）而不是题注。 */
const CAPTION_PROSE_TAIL_RE = /^(?:所示|给出|可知|可见|表明|显示|说明|反映|展示|列出|呈现|指出|讲述|描述|介绍|表示|用来|用于|可以|是|为|有)/

/** 题注编号之后的余文是否像题注名（空 / 分隔符 / 名词性题名），而不是正文谓语。 */
function captionTailOk(rest: string): boolean {
  const t = rest.replace(/^[\s\u3000:：、,，.．]+/, '')
  if (t.length === 0) return true
  return !CAPTION_PROSE_TAIL_RE.test(t)
}

// ---------------------------------------------------------------- 章 / 节编号

/**
 * 由一级标题文本解析章号（「第三章 …」/「第 3 章 …」/「Chapter 3」）；无编号返回 null。
 * D-117（F-12）：同时返回编号**单位**（章/回/卷/篇/部/Chapter）——连续性检查按单位分流域，
 * 不能把「第一卷 / 第一章 / 第二卷 / 第二章」当成同一串章号（否则报「章编号重复」）。
 */
export function parseChapterNumberInfo(text: string): { num: number; unit: string } | null {
  const t = text.trim()
  let m = /^第\s*([零〇一二三四五六七八九十百两0-9０-９]+)\s*([章回卷篇部])/.exec(t)
  if (m) {
    const n = parseCnOrArabicNumber(m[1]!)
    return n === null ? null : { num: n, unit: m[2]! }
  }
  m = /^chapter\s+(\d+)\b/i.exec(t)
  if (m) return { num: Number.parseInt(m[1]!, 10), unit: 'Chapter' }
  return null
}

/** 由一级标题文本解析章号（「第三章 …」/「第 3 章 …」/「Chapter 3」）；无编号返回 null。 */
export function parseChapterNumber(text: string): number | null {
  return parseChapterNumberInfo(text)?.num ?? null
}

interface SectionRef {
  num: number
  major: number | null
  /** 层级深度：cn / cnSection 恒为 1；dotted 为点分段数（1.1 → 2，1.1.1 → 3） */
  depth: number
  /** dotted 的父编号（1.1.1 → '1.1'，1.1 → '1'）；其它样式为 '' */
  parent: string
  style: 'cn' | 'dotted' | 'cnSection'
  blockId: string
  charStart: number
  charEnd: number
  token: string
  chapterId: string
  /** dotted 的完整数字 token（去空白，'1.1.1'）；其它样式为 '' */
  dottedToken: string
}

type SectionHeading = Omit<SectionRef, 'chapterId'>

function parseSectionHeading(block: BookBlock): SectionHeading | null {
  const text = block.text
  const lead = text.length - text.trimStart().length
  const t = text.trim()
  // 一、二、… 中文序号（只认标题块）
  let m = /^([一二三四五六七八九十百]+)\s*[、．.]/.exec(t)
  if (m && block.type === 'heading') {
    const n = parseCnOrArabicNumber(m[1]!)
    if (n !== null) {
      return { num: n, major: null, depth: 1, parent: '', style: 'cn', blockId: block.blockId, charStart: lead, charEnd: lead + m[0].length, token: m[0].trim(), dottedToken: '' }
    }
  }
  // 3.2 / 3.2.1 / 3.2.1.4 数字小节号（只认标题块）：整串 token 定层级，depth = 段数、parent = 去掉末段
  m = /^(\d{1,3}(?:\s*[.．]\s*\d{1,3}){1,3})(?![0-9])/.exec(t)
  if (m && block.type === 'heading') {
    const dotted = m[0].replace(/\s+/g, '').replace(/．/g, '.')
    const parts = dotted.split('.').map((x) => Number.parseInt(x, 10))
    if (parts.length >= 2 && parts.every((x) => Number.isFinite(x))) {
      return {
        num: parts[parts.length - 1]!,
        major: parts[0]!,
        depth: parts.length,
        parent: parts.slice(0, -1).join('.'),
        style: 'dotted',
        blockId: block.blockId,
        charStart: lead,
        charEnd: lead + m[0].length,
        token: m[0].trim(),
        dottedToken: parts.join('.'),
      }
    }
  }
  // 第三节
  m = /^第\s*([零〇一二三四五六七八九十百两0-9０-９]+)\s*节/.exec(t)
  if (m && block.type === 'heading') {
    const n = parseCnOrArabicNumber(m[1]!)
    if (n !== null) {
      return { num: n, major: null, depth: 1, parent: '', style: 'cnSection', blockId: block.blockId, charStart: lead, charEnd: lead + m[0].length, token: m[0].trim(), dottedToken: '' }
    }
  }
  return null
}

// ---------------------------------------------------------------- C-NUMBERING

/**
 * 编号连续性检查：章 / 节 / 图 / 表 / 式 的跳号、重复、回退、首号不为 1。
 * 返回的每条 finding 锚在「出问题的那个编号」上（题注块 / 标题块）。
 */
export function checkNumbering(bm: BookMap): MechFinding[] {
  const out: MechFinding[] = []
  const blocks = scannableBlocks(bm)

  // ---- 章编号（D-117 F-12：按编号单位分流域检查）----
  const chapterNums: { num: number; unit: string; block: BookBlock; token: string; charStart: number; charEnd: number }[] = []
  for (const b of blocks) {
    if (b.type !== 'heading' || b.headingLevel !== 1) continue
    const info = parseChapterNumberInfo(b.text)
    if (!info) continue
    const lead = b.text.length - b.text.trimStart().length
    chapterNums.push({ num: info.num, unit: info.unit, block: b, token: b.text.trim(), charStart: lead, charEnd: lead + b.text.trim().length })
  }
  const streams = new Map<string, typeof chapterNums>()
  for (const c of chapterNums) {
    const arr = streams.get(c.unit)
    if (arr) arr.push(c)
    else streams.set(c.unit, [c])
  }
  for (const [unit, list] of streams) {
    const isChapterStream = unit === '章' || unit === '回' || unit === 'Chapter'
    // r2 #10：提示措辞按编号单位区分（卷/篇/部/回 不再一律说「章」）
    const un = unit === 'Chapter' ? '章' : unit
    let prevChapter: number | null = null
    for (const c of list) {
      const old = c.block.text.slice(c.charStart, c.charEnd)
      if (prevChapter === null) {
        // 仅「章/回/Chapter」流域首号必须为 1；卷/篇/部（常与章并存）不要求
        if (isChapterStream && c.num !== 1) {
          out.push(
            mkFinding({
              checkerId: CHECKER_ID, ruleId: 'C-NUMBERING', blockId: c.block.blockId, charStart: c.charStart, charEnd: c.charEnd, old,
              message: `${un}编号未从 1 起：首个${un}编号为「${c.token}」（第 ${c.num} ${un}）`,
              category: CAT, severity: 'MAJOR', triage: 'error',
              detail: { kind: 'chapter', unit, expected: 1, actual: c.num },
            }),
          )
        }
      } else if (c.num !== prevChapter + 1) {
        const what = c.num === prevChapter ? `与上一${un}编号重复（仍为第 ${c.num} ${un}）` : c.num < prevChapter ? `编号回退（上一${un}为第 ${prevChapter} ${un}）` : `跳号：上一${un}为第 ${prevChapter} ${un}，缺少第 ${prevChapter + 1} ${un}`
        out.push(
          mkFinding({
            checkerId: CHECKER_ID, ruleId: 'C-NUMBERING', blockId: c.block.blockId, charStart: c.charStart, charEnd: c.charEnd, old,
            message: `${un}编号不连续：${what}`,
            category: CAT, severity: 'MAJOR', triage: 'error',
            detail: { kind: 'chapter', unit, expected: prevChapter + 1, actual: c.num },
          }),
        )
      }
      prevChapter = c.num
    }
  }

  // ---- 节编号（按章分组）----
  const chapterOfBlock = new Map<string, string>()
  for (const ch of Array.isArray(bm.chapters) ? bm.chapters : []) {
    for (const id of ch.blockIds ?? []) chapterOfBlock.set(id, ch.chapterId)
  }
  for (const b of blocks) if (!chapterOfBlock.has(b.blockId)) chapterOfBlock.set(b.blockId, b.chapterId)

  const sectionsByChapter = new Map<string, SectionRef[]>()
  for (const b of blocks) {
    if (b.type !== 'heading') continue
    const s = parseSectionHeading(b)
    if (!s) continue
    const chapterId = chapterOfBlock.get(b.blockId) ?? b.chapterId
    const list = sectionsByChapter.get(chapterId) ?? []
    list.push({ ...s, chapterId })
    sectionsByChapter.set(chapterId, list)
  }
  for (const list of sectionsByChapter.values()) {
    // 按「样式 × 层级 × 父编号」分组检查（中文序号 / 数字小节号 / 第X节 不混比；
    // 数字小节号同父下才比较兄弟：1.1 / 1.2 / 1.3 一组，1.1.1 / 1.1.2 一组，1.2.1 一组——互不比较）
    const groupKeys = new Map<string, SectionRef[]>()
    for (const s of list) {
      const key = s.style === 'dotted' ? `dotted|${s.depth}|${s.parent}` : `${s.style}|1|`
      const arr = groupKeys.get(key) ?? []
      arr.push(s)
      groupKeys.set(key, arr)
    }
    for (const seq of groupKeys.values()) {
      const style = seq[0]!.style
      const depth = seq[0]!.depth
      let prev: SectionRef | null = null
      for (const s of seq) {
        const old = (blocks.find((x) => x.blockId === s.blockId)?.text ?? '').slice(s.charStart, s.charEnd)
        if (old.length === 0) continue
        if (prev === null) {
          if (s.num !== 1) {
            const wanted = style === 'dotted' ? `${s.parent}.1` : '1'
            out.push(
              mkFinding({
                checkerId: CHECKER_ID, ruleId: 'C-NUMBERING', blockId: s.blockId, charStart: s.charStart, charEnd: s.charEnd, old,
                message: `节编号未从 1 起：「${s.token}」是该层级（${style === 'dotted' ? `${depth} 级号` : '节'}）首个编号标题，应为「${wanted}」`,
                category: CAT, severity: 'MAJOR', triage: 'error',
                detail: { kind: 'section', style, depth, parent: s.parent, expected: 1, actual: s.num },
              }),
            )
          }
        } else if (s.num !== prev.num + 1) {
          const lbl = (n: number) => (style === 'dotted' ? `${s.parent}.${n}` : `第 ${n} 节`)
          const what =
            s.num === prev.num
              ? `与上一条编号重复（仍为「${style === 'dotted' ? s.dottedToken : s.token}」）`
              : s.num < prev.num
                ? `编号回退（上一条为「${lbl(prev.num)}」）`
                : `跳号：上一条为「${lbl(prev.num)}」，缺少「${lbl(prev.num + 1)}」`
          out.push(
            mkFinding({
              checkerId: CHECKER_ID, ruleId: 'C-NUMBERING', blockId: s.blockId, charStart: s.charStart, charEnd: s.charEnd, old,
              message: `节编号不连续：${what}`,
              category: CAT, severity: 'MAJOR', triage: 'error',
              detail: { kind: 'section', style, depth, parent: s.parent, expected: prev.num + 1, actual: s.num },
            }),
          )
        }
        prev = s
      }
    }
  }

  // ---- 图 / 表 / 式 题注编号 ----
  const groups = new Map<string, CaptionRef[]>()
  for (const b of blocks) {
    if (b.type === 'heading' || b.type === 'reference' || b.type === 'table') continue
    const cap = parseCaption(b)
    if (!cap) continue
    const key = `${cap.kind}:${cap.prefix === null ? '' : cap.prefix}`
    const list = groups.get(key) ?? []
    list.push({ kind: cap.kind, prefix: cap.prefix, seq: cap.seq, blockId: b.blockId, token: cap.token, charStart: cap.charStart, charEnd: cap.charEnd })
    groups.set(key, list)
  }
  for (const list of groups.values()) {
    let prev: CaptionRef | null = null
    for (const c of list) {
      const block = blocks.find((x) => x.blockId === c.blockId)
      if (!block) continue
      const old = block.text.slice(c.charStart, c.charEnd)
      if (old.length === 0) continue
      const label = tokenLabel(c.kind, c.prefix, c.seq)
      if (prev === null) {
        if (c.seq !== 1) {
          const missing: string[] = []
          for (let k = 1; k < c.seq; k++) missing.push(tokenLabel(c.kind, c.prefix, k))
          out.push(
            mkFinding({
              checkerId: CHECKER_ID, ruleId: 'C-NUMBERING', blockId: c.blockId, charStart: c.charStart, charEnd: c.charEnd, old,
              message: `${KIND_ZH[c.kind]}编号未从 1 起：「${label}」是本书（本组）首个${KIND_ZH[c.kind]}编号，缺少 ${missing.join('、')}`,
              category: CAT, severity: 'MAJOR', triage: 'error',
              detail: { kind: c.kind, prefix: c.prefix, expected: 1, actual: c.seq, missing },
            }),
          )
        }
      } else if (c.seq !== prev.seq + 1) {
        const missing: string[] = []
        if (c.seq > prev.seq + 1) for (let k = prev.seq + 1; k < c.seq; k++) missing.push(tokenLabel(c.kind, c.prefix, k))
        const what =
          c.seq === prev.seq
            ? `编号重复：「${label}」已出现过`
            : c.seq < prev.seq
              ? `编号回退：上一条为「${tokenLabel(c.kind, c.prefix, prev.seq)}」`
              : `跳号：上一条为「${tokenLabel(c.kind, c.prefix, prev.seq)}」，缺少 ${missing.join('、')}`
        out.push(
          mkFinding({
            checkerId: CHECKER_ID, ruleId: 'C-NUMBERING', blockId: c.blockId, charStart: c.charStart, charEnd: c.charEnd, old,
            message: `${KIND_ZH[c.kind]}编号不连续：「${label}」${what}`,
            category: CAT, severity: 'MAJOR', triage: 'error',
            detail: { kind: c.kind, prefix: c.prefix, expected: prev.seq + 1, actual: c.seq, missing },
          }),
        )
      }
      prev = c
    }
  }

  return out
}

// ---------------------------------------------------------------- C-CROSSREF

interface CrossRefTargets {
  figs: Set<string>
  tables: Set<string>
  formulas: Set<string>
  sections: Set<string>
  chapters: Set<number>
  hasNumberedChapters: boolean
}

function collectCrossRefTargets(bm: BookMap): CrossRefTargets {
  const blocks = scannableBlocks(bm)
  const figs = new Set<string>()
  const tables = new Set<string>()
  const formulas = new Set<string>()
  const sections = new Set<string>()
  const chapters = new Set<number>()

  for (const b of blocks) {
    if (b.type === 'heading') {
      const ch = parseChapterNumber(b.text)
      if (ch !== null) chapters.add(ch)
      const s = parseSectionHeading(b)
      if (s) {
        // 数字小节号（含三级 1.1.1）：存完整 token（不做 major.num 截断，否则 1.1.1 会被误当 1.1 → 落空）
        if (s.style === 'dotted') sections.add(s.dottedToken)
        // 中文序号节（一、二、…）也要能对应「3.2 节」这类数字引用 → 用章号 + 节序号合成
        const chapNum = chapterNumberOfBlock(bm, b)
        if (chapNum !== null) {
          if (s.style === 'cn' || s.style === 'cnSection') sections.add(`${chapNum}.${s.num}`)
        }
      }
    }
  }
  for (const b of blocks) {
    if (b.type === 'heading' || b.type === 'reference' || b.type === 'table') continue
    const cap = parseCaption(b)
    if (!cap) continue
    const tok = cap.prefix === null ? String(cap.seq) : `${cap.prefix}-${cap.seq}`
    if (cap.kind === 'figure') figs.add(tok)
    else if (cap.kind === 'table') tables.add(tok)
    else formulas.add(tok)
  }
  // 章内数字小节号（3.2）也可能以非标题形式出现？不：只认标题。
  return { figs, tables, formulas, sections, chapters, hasNumberedChapters: chapters.size > 0 }
}

/** 该块所在章的章号：优先章标题解析值，其次按章序（1 起）。 */
function chapterNumberOfBlock(bm: BookMap, block: BookBlock): number | null {
  const chapters = Array.isArray(bm.chapters) ? bm.chapters : []
  for (let i = 0; i < chapters.length; i++) {
    const ch = chapters[i]!
    if (ch.chapterId === block.chapterId) {
      // 章首标题的编号
      const firstId = ch.blockIds?.[0]
      const first = firstId ? bm.blocks.find((x) => x.blockId === firstId) : undefined
      const n = first ? parseChapterNumber(first.text) : null
      if (n !== null) return n
      return i + 1
    }
  }
  return null
}

function targetExists(kind: '图' | '表' | '式', token: string, t: CrossRefTargets): boolean {
  const norm = normalizeNumberToken(token)
  if (kind === '图') return t.figs.has(norm)
  if (kind === '表') return t.tables.has(norm)
  return t.formulas.has(norm)
}

interface CrossRefMatch {
  kind: '图' | '表' | '式' | '节' | '章'
  token: string
  start: number
  end: number
  text: string
}

const CN_NUM = '[零〇一二三四五六七八九十百两0-9０-９]+'

/**
 * 参见动词前缀的「词边界」：前面必须是行首 / 非汉字（标点、空白、括号等），或一组常见承接字（另、又、还、再…）。
 * 这样「常见图 1-9」「所见 图 1-9」「据我们所见图 1-9」不会被当成「见 图 1-9」的参见。
 */
const CROSSREF_LEAD = '(?:^|([^\\u4e00-\\u9fff]|[另又还再也可请并及与和或]))'
const CROSSREF_VERB = '(?:参见|详见|参看|见|如(?:图)?)'

/** 在第 m 次 exec 的 match 里，去掉被前缀边界吃掉的 1 个引导字符后的起点。 */
function matchStartNoLead(m: RegExpExecArray): number {
  return m.index + (m[1] ? m[1].length : 0)
}

/** 在一段正文里找「见…图/表/式 N-M」「图 N-M 所示」「见 3.2 节」「见第 3 章」类参见。 */
function findCrossRefs(text: string): CrossRefMatch[] {
  const out: CrossRefMatch[] = []
  const seen = new Set<string>()
  interface Raw {
    kind: CrossRefMatch['kind']
    token: string
    start: number
    end: number
    text: string
    priority: number // 1 = 带「见」字 / 无见字但带「所示」等；数字越小越优先
  }
  const raws: Raw[] = []
  const push = (m: Raw) => raws.push(m)

  // 见表 2-3 / 如图 1-2 / 见图1 / 参见表 4-1 / 详见式(1-1)（「见」前须有词边界，见 CROSSREF_LEAD）
  const FIGTAB_RE = new RegExp(`${CROSSREF_LEAD}\\s*${CROSSREF_VERB}\\s*(图|表|式)\\s*[（(]?\\s*(\\d+(?:\\s*[-－–—.．]\\s*\\d+)?)`, 'g')
  for (let m = FIGTAB_RE.exec(text); m !== null; m = FIGTAB_RE.exec(text)) {
    const st = matchStartNoLead(m)
    push({ kind: m[2] as '图' | '表' | '式', token: m[3]!, start: st, end: m.index + m[0].length, text: text.slice(st, m.index + m[0].length), priority: 1 })
  }
  // 图 1-2 所示 / 表 4-1 可知（无「见」字的参见）
  const SUFFIX_RE = new RegExp(`(图|表|式)\\s*[（(]?\\s*(\\d+\\s*[-－–—.．]\\s*\\d+)\\s*[)）]?\\s*(?:所示|可知|可见|表明|显示)`, 'g')
  for (let m = SUFFIX_RE.exec(text); m !== null; m = SUFFIX_RE.exec(text)) {
    push({ kind: m[1] as '图' | '表' | '式', token: m[2]!, start: m.index, end: m.index + m[0].length, text: m[0], priority: 2 })
  }
  // 见 3.2 节 / 见 1.1.1 节 / 参见 2.1 节 / 详见第 3.2 节（多段 token 整串保留）
  const SEC_RE = new RegExp(`${CROSSREF_LEAD}\\s*(?:参见|详见|参看|见)\\s*第?\\s*(\\d{1,3}(?:\\s*\\.\\s*\\d{1,3}){1,3})\\s*节`, 'g')
  for (let m = SEC_RE.exec(text); m !== null; m = SEC_RE.exec(text)) {
    const st = matchStartNoLead(m)
    push({ kind: '节', token: m[2]!.replace(/\s+/g, ''), start: st, end: m.index + m[0].length, text: text.slice(st, m.index + m[0].length), priority: 1 })
  }
  // 见第 3 章 / 参见第 3 章
  const CH_RE = new RegExp(`${CROSSREF_LEAD}\\s*(?:参见|详见|参看|见)\\s*第\\s*(${CN_NUM})\\s*章`, 'g')
  for (let m = CH_RE.exec(text); m !== null; m = CH_RE.exec(text)) {
    const st = matchStartNoLead(m)
    push({ kind: '章', token: m[2]!, start: st, end: m.index + m[0].length, text: text.slice(st, m.index + m[0].length), priority: 1 })
  }
  // 重叠消解：同一位置只保留「优先级最高（数字小）+ 区间最长」的一条
  raws.sort((x, y) => x.start - y.start || x.priority - y.priority || y.end - x.end)
  for (const r of raws) {
    let overlaps = false
    for (const o of out) {
      if (r.start < o.end && o.start < r.end) {
        overlaps = true
        break
      }
    }
    if (overlaps) continue
    const key = `${r.kind}\u0000${r.token}\u0000${r.start}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ kind: r.kind, token: r.token, start: r.start, end: r.end, text: r.text })
  }
  out.sort((x, y) => x.start - y.start)
  return out
}

/**
 * 参见落空检查：正文「见表 2-3」「如图 1-2」「见 3.2 节」「见第 3 章」指向全书查无此号的编号 → C-CROSSREF。
 * 目标集合来自全书题注块（图 / 表 / 式）与标题块（章 / 节）。
 */
export function checkCrossrefs(bm: BookMap): MechFinding[] {
  const out: MechFinding[] = []
  const targets = collectCrossRefTargets(bm)
  const blocks = scannableBlocks(bm)
  for (const b of blocks) {
    if (b.type === 'reference' || b.type === 'heading' || b.type === 'table') continue
    if (parseCaption(b)) continue // 题注本身不是参见
    const matches = findCrossRefs(b.text)
    for (const m of matches) {
      let missing = false
      let targetLabel = ''
      if (m.kind === '节') {
        if (targets.sections.size === 0) continue // 全书没有任何带编号的节标题 → 不做节号参见判断（避免误报）
        missing = !targets.sections.has(m.token)
        targetLabel = `${m.token} 节`
      } else if (m.kind === '章') {
        if (!targets.hasNumberedChapters) continue // 全书无编号章标题 → 不做章号参见判断（避免误报）
        const n = parseCnOrArabicNumber(m.token)
        if (n === null) continue
        missing = !targets.chapters.has(n)
        targetLabel = `第 ${n} 章`
      } else {
        // 全书该类编号（图 / 表 / 式）一个题注都没有 → 不判「参见落空」（可能是未编号插图或不规范的泛称）
        const pool = m.kind === '图' ? targets.figs : m.kind === '表' ? targets.tables : targets.formulas
        if (pool.size === 0) continue
        missing = !targetExists(m.kind, m.token, targets)
        targetLabel = `${m.kind} ${normalizeNumberToken(m.token)}`
      }
      if (!missing) continue
      const old = b.text.slice(m.start, m.end)
      if (old.length === 0) continue
      out.push(
        mkFinding({
          checkerId: CHECKER_ID, ruleId: 'C-CROSSREF', blockId: b.blockId, charStart: m.start, charEnd: m.end, old,
          message: `参见落空：正文「${m.text.trim()}」指向的 ${targetLabel} 在全书中没有对应的编号题注（编号落空，请补题注或改引）`,
          category: CAT, severity: 'MAJOR', triage: 'error',
          detail: { targetKind: m.kind, target: targetLabel, normalized: m.kind === '节' || m.kind === '章' ? m.token : normalizeNumberToken(m.token) },
        }),
      )
    }
  }
  return out
}

/** numbering.ts 的统一入口：C-NUMBERING + C-CROSSREF。 */
export function checkNumberingAll(bm: BookMap): MechFinding[] {
  return [...checkNumbering(bm), ...checkCrossrefs(bm)]
}
