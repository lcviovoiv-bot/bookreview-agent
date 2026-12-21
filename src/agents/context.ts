/**
 * agents/context.ts —— 单窗输入上下文包（B3-01；v1.7 §3「单窗输入预算表」、§4 P3「窗口上下文包」）。
 *
 * 预算表（字符上限；`WINDOW_BUDGET`）：
 *   窗口正文 7,500（上限 8,000） | 书卡 1,500 | 前后章卡 1,600（2×800） | 他章命中 top5 3,000（5×600）
 *   本章台账 800 | 机械层已知项 500 | 时政 top-k 3,200（8×400） | 提示词（系统+任务）1,500
 *   合计 ≈ 19,600
 *
 * 段上限（含段标题行）：
 *   - 窗口正文段：默认 7,500；若 win.charCount > 7,500（滑窗允到 8,000）则放宽到 8,000；第 3 顺位裁到 4,000。
 *   - 他章命中：整段 ≤3,000（默认 top5 每条约 600，含「（blockId）」前缀）；第 2 顺位 5→3 条且整段 ≤1,800。
 *   - 时政：整段 ≤3,200（默认 top8 每条约 400，含「[eventId] 日期 ｜生效 」前缀）；第 1 顺位 8→3 条、单条 ≤200。
 *   - 其余段各自吃到表里的上限即止（不超）。
 *
 * 固定裁剪顺序（只在合计 > 19,600 时触发；每次裁剪记入 `cuts` 与 `contextBudget`，level = 0..3）：
 *   1) 时政 top-k 8→3，单条 ≤400 → 裁后 ≤200（level 1）
 *   2) 他章命中 top5 5→3（3×600=1,800）（level 2）
 *   3) 窗口正文 8,000 → 4,000（level 3）
 *   4) 兜底（理论上到不了）：丢时政段 → 丢他章命中段 → 窗口再压到 2,000。
 *
 * 计数口径：**码点**（`[...str].length`），切片也按码点（不会切断代理对）。
 *   `used.<section>` = 该段（含段标题行）的码点数；`used.prompt` = WINDOW_BUDGET.prompt（1,500，提示词配额常数，
 *   不在本文件里）；`used.total = Σ sections + used.prompt`，恒 ≤ 19,600；且 `cpLen(text) === Σ sections`。
 *
 * `contextBudget` = { totalChars: 19600, level, cuts: ContextBudgetCut[] }，可直接写入 runtime.json.contextBudget
 * （src/config/runtime.ts 的 ContextBudget 类型）。`cuts: string[]` 同时给一份人读文案（如 'affairs:8->3'）。
 *
 * 运行时：Node 24 原生 TS（仅可擦除语法），只用 node:* 内置模块。
 */
import type { BookMap } from '../contracts.ts'
import { AFFAIRS, AFFAIRS_TOP_ENTRIES, WINDOW_BUDGET } from '../config/constants.ts'
import type { ContextBudget, ContextBudgetCut } from '../config/runtime.ts'
import type { Window } from './windows.ts'

// ---------------------------------------------------------------- 类型

/** M-K2N 时政条目（窗口注入用最小字段集；与 §3「带 eventId + date + effectiveFrom + 原文」一致）。 */
export interface AffairsItem {
  eventId: string
  date: string
  effectiveFrom: string
  exactText: string
  category?: string
  sourceUrl?: string
}

/** 他章命中原文片段（带块 ID）。 */
export interface OtherChapterHit {
  blockId: string
  text: string
}

export interface WindowContextInput {
  /** S2 书卡（文本） */
  bookCard?: string
  /** 各章章卡文本，键 = chapterId（ch01…）；只取本章前后两章 */
  chapterCards?: Record<string, string>
  /** 本章台账（文本摘要） */
  ledgerText?: string
  /** 本窗机械层已命中条目（「已知项」） */
  mechanicalKnown?: string
  /** 本章级时政 top-k（≤16 条；本函数再裁到 ≤8 条 / 单条 ≤400 字） */
  affairs?: AffairsItem[]
  /** 他章命中原文（top5；每条 ≤600 字） */
  otherChapterHits?: OtherChapterHit[]
}

/** 单窗预算实际用量（码点）。 */
export interface BudgetUsed {
  windowText: number
  bookCard: number
  neighborCards: number
  otherChapterHits: number
  chapterLedger: number
  mechanicalKnown: number
  affairs: number
  /** 提示词配额（常数 WINDOW_BUDGET.prompt = 1500；不计入 text 长度） */
  prompt: number
  /** Σ sections + prompt，恒 ≤ total */
  total: number
}

/** 本次组文生效的字符上限（裁剪后取实际生效档位）。 */
export interface WindowBudget {
  windowText: number
  bookCard: number
  neighborCards: number
  otherChapterHits: number
  chapterLedger: number
  mechanicalKnown: number
  /** 时政条目数上限（条目口径，默认 AFFAIRS_TOP_ENTRIES = 8）。 */
  affairsEntries: number
  /** 时政整段字符预算（字符口径，默认 WINDOW_BUDGET.affairsTopK = 3,200）。 */
  affairsTopK: number
  affairsEntryMaxChars: number
  prompt: number
  total: number
}

export interface WindowContext {
  windowId: string
  chapterId: string
  /** 拼好的上下文正文（各段以 '\n\n【段名】\n' 起头；段落互不重叠、顺序固定） */
  text: string
  used: BudgetUsed
  /** 人读裁剪记录：'affairs:8->3'、'affairs:entry:400->200'、'hits:5->3'、'window:8000->4000' … */
  cuts: string[]
  budget: WindowBudget
  /** 写入 runtime.json.contextBudget 的对象形式 */
  contextBudget: { totalChars: number; level: number; cuts: ContextBudgetCut[] }
  /** 实际注入的时政 eventId（按注入顺序） */
  affairsUsed: string[]
  /** 实际注入的章卡 chapterId（前章、后章；无则该章卡段为空） */
  chapterCardsUsed: string[]
}

export interface WindowContextOptions {
  /** 总预算（默认 WINDOW_BUDGET.total = 19600） */
  total?: number
  /** 提示词配额（默认 WINDOW_BUDGET.prompt = 1500） */
  prompt?: number
  /** 强制从第 N 级开始（调用方已知上下文窗口很小，如 16k → 3）：会先执行前面各级裁剪 */
  startLevel?: number
}

/** buildOtherChapterHits 的可选参数（全部有确定性默认值）。 */
export interface OtherChapterHitsOptions {
  /** 命中条数上限（默认 5）。 */
  topK?: number
  /** 单条原文字符上限（默认 600，码点）。 */
  maxCharsPerHit?: number
  /** 从本窗正文抽取的关键词上限（默认 200，口径同 affairs.ts addTextKeywords）。 */
  keywordLimit?: number
}

// ---------------------------------------------------------------- 码点工具

/** 码点长度（[...s].length）。 */
export function cpLen(s: string): number {
  let n = 0
  for (const _ of s) n++
  return n
}

/** 按码点切片（不切断代理对）。 */
export function cpSlice(s: string, max: number): string {
  if (max <= 0) return ''
  if (s.length <= max) return s // UTF-16 长度 ≤ max 时码点数必 ≤ max
  let out = ''
  let n = 0
  for (const ch of s) {
    if (n >= max) break
    out += ch
    n++
  }
  return out
}

function cpTruncate(s: unknown, max: number): string {
  const t = typeof s === 'string' ? s : ''
  return cpLen(t) <= max ? t : cpSlice(t, max)
}

/**
 * 复用 affairs.ts 的关键词抽取口径：NFKC 后按非字/数切断，取 2–16 字片与 2–8 字滑窗，
 * 按长度降序、字典序升序取前 limit 个。纯函数，0 次 LLM。
 */
function addTextKeywords(out: Set<string>, text: unknown, limit = 80): void {
  const s = typeof text === 'string' ? text.normalize('NFKC') : ''
  if (s === '') return
  const chunks = s.split(/[^\p{L}\p{N}·]+/u).filter((c) => c.length >= 2)
  const scored: string[] = []
  for (const chunk of chunks) {
    if (chunk.length <= 16) scored.push(chunk)
    for (let size = Math.min(8, chunk.length); size >= 2; size--) {
      for (let i = 0; i + size <= chunk.length; i++) scored.push(chunk.slice(i, i + size))
    }
  }
  const uniq = [...new Set(scored)].filter((k) => k.length >= 2 && k.length <= 16)
  uniq.sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0))
  for (const k of uniq.slice(0, limit)) out.add(k)
}

/**
 * 从本窗正文抽确定性关键词，在其他章（排除本章）的 blocks 中检索命中，返回 top5 原文片段。
 * 每条 ≤600 码点，带 blockId；按「命中数降序 → 块序升序」确定性排序；0 次 LLM。
 */
export function buildOtherChapterHits(
  bm: BookMap,
  win: Window,
  opts: OtherChapterHitsOptions = {},
): OtherChapterHit[] {
  const topK = Math.max(0, Math.floor(opts.topK ?? 5))
  const maxChars = Math.max(1, Math.floor(opts.maxCharsPerHit ?? 600))
  const keywordLimit = Math.max(0, Math.floor(opts.keywordLimit ?? 200))
  if (topK === 0) return []

  const keywords = new Set<string>()
  addTextKeywords(keywords, win.text, keywordLimit)
  if (keywords.size === 0) return []

  const hits: { hit: OtherChapterHit; count: number; order: number }[] = []
  const blocks = Array.isArray(bm?.blocks) ? bm.blocks : []
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!
    if (!block || block.chapterId === win.chapterId || block.excluded) continue
    if (typeof block.text !== 'string' || block.text.trim().length === 0) continue
    const text = block.text.normalize('NFKC')
    let count = 0
    for (const kw of keywords) if (text.includes(kw)) count++
    if (count === 0) continue
    hits.push({
      hit: { blockId: block.blockId, text: cpSlice(block.text.trim(), maxChars) },
      count,
      order: i,
    })
  }
  hits.sort((a, b) => b.count - a.count || a.order - b.order)
  return hits.slice(0, topK).map((x) => x.hit)
}

// ---------------------------------------------------------------- 段落装配

const LABELS = {
  bookCard: '【书卡】',
  neighborCards: '【前后章卡】',
  chapterLedger: '【本章台账】',
  mechanicalKnown: '【机械层已知项】',
  otherChapterHits: '【他章命中】',
  affairs: '【本窗时政】',
  windowText: '【窗口正文】',
} as const

interface Section { key: keyof BudgetUsed | 'affairs'; text: string; chars: number }

/** 段标题 + 正文，整段码点数 ≤ cap。cap 不足容纳标题时直接丢正文（保留空段）。 */
function fitSection(label: string, body: string, cap: number): string {
  const b = typeof body === 'string' ? body.trim() : ''
  if (b.length === 0 || cap <= 0) return ''
  const head = `\n\n${label}\n`
  const headLen = cpLen(head)
  if (cap <= headLen) return ''
  const room = cap - headLen
  return head + cpTruncate(b, room)
}

/** 段落上限（默认档位）：与 §3 表一致。 */
function capsOf(): WindowBudget {
  return {
    windowText: WINDOW_BUDGET.windowTextMax, // 8,000（§3 表「窗口正文 7,500（上限 8,000）」：段上限取 8,000）
    bookCard: WINDOW_BUDGET.bookCard,
    neighborCards: WINDOW_BUDGET.neighborCards,
    otherChapterHits: WINDOW_BUDGET.otherChapterHits,
    chapterLedger: WINDOW_BUDGET.chapterLedger,
    mechanicalKnown: WINDOW_BUDGET.mechanicalKnown,
    affairsEntries: AFFAIRS_TOP_ENTRIES,
    affairsTopK: WINDOW_BUDGET.affairsTopK,
    affairsEntryMaxChars: AFFAIRS.entryMaxChars,
    prompt: WINDOW_BUDGET.prompt,
    total: WINDOW_BUDGET.total,
  }
}

/** 组装某一档位下各段文本（纯函数）。 */
function assemble(
  win: Window,
  input: WindowContextInput,
  budget: WindowBudget,
  chapterIds: { prev?: string; next?: string },
): { sections: Section[]; affairsUsed: string[]; chapterCardsUsed: string[] } {
  const sections: Section[] = []

  const bookCard = fitSection(LABELS.bookCard, input.bookCard ?? '', budget.bookCard)
  sections.push({ key: 'bookCard', text: bookCard, chars: cpLen(bookCard) })

  // 前后章卡：段头 + 两个子段（每子段 ≤ half = 800），整段（含段头）≤ budget.neighborCards（1,600）
  const chapterCardsUsed: string[] = []
  const nHead = `\n\n${LABELS.neighborCards}\n`
  let nRoom = budget.neighborCards - cpLen(nHead)
  let neighbor = nRoom > 0 ? nHead : ''
  const half = Math.floor(budget.neighborCards / 2)
  for (const cid of [chapterIds.prev, chapterIds.next]) {
    if (!cid || nRoom <= 0) continue
    const card = input.chapterCards?.[cid]
    if (typeof card !== 'string' || card.trim().length === 0) continue
    const sub = `〔${cid} 章卡〕\n${card.trim()}`
    const budgetForCard = Math.min(half, nRoom)
    const piece = cpLen(sub) <= budgetForCard ? sub : cpSlice(sub, budgetForCard)
    if (piece.length === 0) continue
    chapterCardsUsed.push(cid)
    neighbor += piece
    nRoom -= cpLen(piece)
  }
  // 段头后面没有子段内容 → 整段留空（不输出空标题）
  const neighborText = chapterCardsUsed.length > 0 ? neighbor : ''
  sections.push({ key: 'neighborCards', text: neighborText, chars: cpLen(neighborText) })

  const ledger = fitSection(LABELS.chapterLedger, input.ledgerText ?? '', budget.chapterLedger)
  sections.push({ key: 'chapterLedger', text: ledger, chars: cpLen(ledger) })

  const mech = fitSection(LABELS.mechanicalKnown, input.mechanicalKnown ?? '', budget.mechanicalKnown)
  sections.push({ key: 'mechanicalKnown', text: mech, chars: cpLen(mech) })

  // 他章命中：top-k（默认 5）、每条 ≤600 字；整段 ≤ budget.otherChapterHits
  const hitsAll = (Array.isArray(input.otherChapterHits) ? input.otherChapterHits : []).filter(
    (h): h is OtherChapterHit => !!h && typeof h.text === 'string' && h.text.trim().length > 0,
  )
  const hitCount = Math.min(hitsAll.length, 5)
  const perHit = Math.min(600, hitCount > 0 ? Math.floor(budget.otherChapterHits / hitCount) : 600)
  let hitsBody = ''
  for (let i = 0; i < hitCount; i++) {
    const h = hitsAll[i]!
    const id = typeof h.blockId === 'string' && h.blockId.length > 0 ? h.blockId : '(no-blockId)'
    const head = `（${id}）`
    // 每条（含块 ID 前缀）≤ perHit 字
    hitsBody += `${hitsBody ? '\n' : ''}${head}${cpTruncate(h.text.trim(), Math.max(0, perHit - cpLen(head)))}`
  }
  const hits = fitSection(LABELS.otherChapterHits, hitsBody, budget.otherChapterHits)
  sections.push({ key: 'otherChapterHits', text: hits, chars: cpLen(hits) })

  // 时政：条目数上限与整段字符预算是两个不同量纲，分别用 affairsEntries / affairsTopK
  const items = (Array.isArray(input.affairs) ? input.affairs : []).filter(
    (a): a is AffairsItem => !!a && typeof a.exactText === 'string' && a.exactText.trim().length > 0,
  )
  const n = Math.min(items.length, budget.affairsEntries)
  const affairsUsed = items.slice(0, n).map((a) => (typeof a.eventId === 'string' ? a.eventId : ''))
  let affBody = ''
  for (let i = 0; i < n; i++) {
    const a = items[i]!
    const head = `[${a.eventId ?? ''}] 日期 ${a.date ?? ''}｜生效 ${a.effectiveFrom ?? ''}｜`
    // 每条（含 eventId/日期/生效前缀）≤ affairsEntryMaxChars 字（400；第 1 顺位裁后 ≤200）
    const room = Math.max(0, budget.affairsEntryMaxChars - cpLen(head))
    affBody += `${affBody ? '\n' : ''}${head}${cpTruncate(a.exactText.trim(), room)}`
  }
  const aff = fitSection(LABELS.affairs, affBody, budget.affairsTopK)
  sections.push({ key: 'affairs', text: aff, chars: cpLen(aff) })

  // 窗口正文：cap = budget.windowText（8000 或裁剪后的 4000）；标题带 windowId / 章号 / 第几窗
  const winHead = `${win.windowId}（${win.chapterId}，第 ${win.index} 窗，${win.charCount} 字）\n`
  const winText = cpTruncate(typeof win.text === 'string' ? win.text : '', Math.max(0, budget.windowText - cpLen(winHead)))
  const winSection = fitSection(LABELS.windowText, winHead + winText, budget.windowText)
  sections.push({ key: 'windowText', text: winSection, chars: cpLen(winSection) })

  return { sections, affairsUsed, chapterCardsUsed }
}

function totalOf(sections: Section[], prompt: number): number {
  let n = prompt
  for (const s of sections) n += s.chars
  return n
}

function budgetUsed(sections: Section[], prompt: number): BudgetUsed {
  const get = (k: string): number => sections.find((s) => s.key === k)?.chars ?? 0
  const used: BudgetUsed = {
    windowText: get('windowText'),
    bookCard: get('bookCard'),
    neighborCards: get('neighborCards'),
    otherChapterHits: get('otherChapterHits'),
    chapterLedger: get('chapterLedger'),
    mechanicalKnown: get('mechanicalKnown'),
    affairs: get('affairs'),
    prompt,
    total: 0,
  }
  used.total = used.windowText + used.bookCard + used.neighborCards + used.otherChapterHits + used.chapterLedger + used.mechanicalKnown + used.affairs + used.prompt
  return used
}

// ---------------------------------------------------------------- 对外 API

/**
 * 组单窗上下文（见文件头预算表与固定裁剪顺序）。纯函数：不改 bm / win / input。
 * 返回 `text`（拼接后的上下文正文）与 `used / cuts / budget / contextBudget` 账目。
 */
export function buildWindowContext(bm: BookMap, win: Window, input: WindowContextInput = {}, opts: WindowContextOptions = {}): WindowContext {
  const total = typeof opts.total === 'number' && opts.total > 0 ? opts.total : WINDOW_BUDGET.total
  const prompt = typeof opts.prompt === 'number' && opts.prompt >= 0 ? opts.prompt : WINDOW_BUDGET.prompt

  // 前后章：按 bm.chapters 的顺序定位本章
  const chapters = Array.isArray(bm?.chapters) ? bm.chapters : []
  const idx = chapters.findIndex((c) => c && c.chapterId === win.chapterId)
  const chapterIds: { prev?: string; next?: string } = {}
  if (idx >= 0) {
    if (idx > 0) chapterIds.prev = chapters[idx - 1]!.chapterId
    if (idx + 1 < chapters.length) chapterIds.next = chapters[idx + 1]!.chapterId
  }

  const caps = capsOf()
  caps.total = total
  caps.prompt = prompt
  // 窗口段：名义上限 7,500（§3 表）；窗口正文本身超过 7,500 字时放宽到硬上限 8,000
  caps.windowText = win.charCount > WINDOW_BUDGET.windowText ? WINDOW_BUDGET.windowTextMax : WINDOW_BUDGET.windowText
  let level = 0
  const cuts: string[] = []
  const cutRecords: ContextBudgetCut[] = []

  let cur: WindowBudget = { ...caps }
  let built = assemble(win, input, cur, chapterIds)
  const over = (): boolean => totalOf(built.sections, prompt) > total

  // ---- 裁剪 1：时政 top-k 8→3，单条 400→200
  const cut1 = (): boolean => {
    const before = built.sections.find((s) => s.key === 'affairs')?.chars ?? 0
    const next: WindowBudget = { ...cur, affairsEntries: 3, affairsEntryMaxChars: WINDOW_BUDGET.affairsAfterTrim }
    const b2 = assemble(win, input, next, chapterIds)
    const after = b2.sections.find((s) => s.key === 'affairs')?.chars ?? 0
    if (after >= before) return false
    cur = next
    built = b2
    level = Math.max(level, 1)
    cuts.push(`affairs:${AFFAIRS.windowTopK}->3`, `affairs:entry:${AFFAIRS.entryMaxChars}->${WINDOW_BUDGET.affairsAfterTrim}`)
    cutRecords.push({ step: 'affairs:top-k', from: AFFAIRS.windowTopK, to: 3 }, { step: 'affairs:entry', from: AFFAIRS.entryMaxChars, to: WINDOW_BUDGET.affairsAfterTrim })
    return true
  }
  // ---- 裁剪 2：他章命中 5→3（3×600=1,800）
  const cut2 = (): boolean => {
    const before = built.sections.find((s) => s.key === 'otherChapterHits')?.chars ?? 0
    const next: WindowBudget = { ...cur, otherChapterHits: WINDOW_BUDGET.otherChapterHitsTrimmed }
    const b2 = assemble(win, input, next, chapterIds)
    const after = b2.sections.find((s) => s.key === 'otherChapterHits')?.chars ?? 0
    if (after >= before) return false
    cur = next
    built = b2
    level = Math.max(level, 2)
    cuts.push('hits:5->3')
    cutRecords.push({ step: 'otherChapterHits', from: 5, to: 3 })
    return true
  }
  // ---- 裁剪 3：窗口正文 8,000 → 4,000
  const cut3 = (): boolean => {
    const before = built.sections.find((s) => s.key === 'windowText')?.chars ?? 0
    const next: WindowBudget = { ...cur, windowText: WINDOW_BUDGET.windowTextMin }
    const b2 = assemble(win, input, next, chapterIds)
    const after = b2.sections.find((s) => s.key === 'windowText')?.chars ?? 0
    if (after >= before) return false
    cur = next
    built = b2
    level = Math.max(level, 3)
    cuts.push(`window:${WINDOW_BUDGET.windowTextMax}->${WINDOW_BUDGET.windowTextMin}`)
    cutRecords.push({ step: 'windowText', from: WINDOW_BUDGET.windowTextMax, to: WINDOW_BUDGET.windowTextMin })
    return true
  }
  // ---- 兜底（理论上到不了）：丢时政段 → 丢他章命中段 → 窗口压到 2,000
  const cut4 = (): boolean => {
    if (over()) {
      const next: WindowBudget = { ...cur, affairsEntries: 0, affairsTopK: 0, affairsEntryMaxChars: 0 }
      const b2 = assemble(win, input, next, chapterIds)
      if (totalOf(b2.sections, prompt) < totalOf(built.sections, prompt)) {
        cur = next
        built = b2
        cuts.push('affairs:0')
        cutRecords.push({ step: 'affairs:top-k', from: AFFAIRS.windowTopK, to: 0 })
        return true
      }
    }
    if (over()) {
      const next: WindowBudget = { ...cur, otherChapterHits: 0 }
      const b2 = assemble(win, input, next, chapterIds)
      if (totalOf(b2.sections, prompt) < totalOf(built.sections, prompt)) {
        cur = next
        built = b2
        cuts.push('hits:0')
        cutRecords.push({ step: 'otherChapterHits', from: 5, to: 0 })
        return true
      }
    }
    if (over()) {
      const prevWin = cur.windowText
      const next: WindowBudget = { ...cur, windowText: 2000 }
      const b2 = assemble(win, input, next, chapterIds)
      if (totalOf(b2.sections, prompt) < totalOf(built.sections, prompt)) {
        cur = next
        built = b2
        cuts.push('window:2000')
        cutRecords.push({ step: 'windowText', from: prevWin, to: 2000 })
        return true
      }
    }
    return false
  }

  // 调用方指定起始档位（如 16k 上下文强制 ≤3 条时政）：先执行到该档
  if (opts.startLevel && opts.startLevel >= 1) cut1()
  if (opts.startLevel && opts.startLevel >= 2) cut2()
  if (opts.startLevel && opts.startLevel >= 3) cut3()

  for (let guard = 0; guard < 12 && over(); guard++) {
    const applied = cut1() || cut2() || cut3() || cut4()
    if (!applied) break
  }

  const text = built.sections.map((s) => s.text).join('')
  const used = budgetUsed(built.sections, prompt)

  return {
    windowId: win.windowId,
    chapterId: win.chapterId,
    text,
    used,
    cuts,
    budget: cur,
    contextBudget: { totalChars: total, level, cuts: cutRecords },
    affairsUsed: built.affairsUsed,
    chapterCardsUsed: built.chapterCardsUsed,
  }
}

/** 把本次裁剪记录并入上一份 runtime.json.contextBudget（level 取较大者、cuts 追加）。 */
export function mergeContextBudget(prev: ContextBudget | null | undefined, next: { totalChars: number; level: number; cuts: ContextBudgetCut[] }): ContextBudget {
  const baseCuts: ContextBudgetCut[] = Array.isArray(prev?.cuts) ? prev!.cuts : []
  return {
    totalChars: next.totalChars,
    level: Math.max(typeof prev?.level === 'number' ? prev!.level : 0, next.level),
    cuts: [...baseCuts, ...next.cuts],
  }
}

/** 空裁剪（默认档位，未触发任何裁剪）的 contextBudget。 */
export function zeroContextBudget(): { totalChars: number; level: number; cuts: ContextBudgetCut[] } {
  return { totalChars: WINDOW_BUDGET.total, level: 0, cuts: [] }
}
