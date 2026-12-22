/**
 * agents/cards.ts —— S2「卡片 + 台账」阶段（B3-01；v1.7 §6 S2、§4 P3、§3 调用账）。
 *
 * 调用账（每本 N 章）：
 *   - 每章 1 次 `CHAPTER_CARD`（N）
 *   - 全书 1 次 `BOOK_CARD`（1；输入 = 目录 + 各章章卡）
 *   - 每章 1 次 `LEDGER`（N）：三本台账（terms / claims / crossRefs）**一次合出**，不拆 3 次
 *   → 合计 N + 1 + N（12 章 → 25）。
 *
 * 解析与容错（不因模型字段缺失而抛）：
 *   - 用 `LlmClient.chatJson` 取 JSON；返回非对象 → 当空对象并记 warning；数组字段非数组 → 当空数组并记 warning。
 *   - 台账条目经 `structure/ledger.ts` 的 `appendEntries(ledger, 'S2', …)` 写入（claimId 去重、字段校验）：
 *     claimId 缺失 → `ledgerClaimId(seed)` 生成；kind 缺省 interpretive；text 为空 → 丢弃该条并记 warning；
 *     锚点非法（块不存在 / 区间越界 / 区间内原文 ≠ text）→ 去掉锚点（保留纯文本条目）并记 warning；
 *     只给 blockId 没给偏移 → 用 `structure/anchors.ts` 的 resolveQuote 在块内回定位，命中则补上偏移。
 *   - `chapterCards` 的键恒为 bm 的 chapterId（模型回填的 chapterId 仅用于一致性核对，不一致记 warning）。
 *
 * 续跑（opts.resume = CheckpointStore，通常带 resume:true）：
 *   - checkpoint 键：`S2/chapter-card/<chapterId>`、`S2/book-card`、`S2/ledger/<chapterId>`；
 *   - 命中 → 直接用落盘结果，不再调用模型（`skipped` +1）；未命中 → 调模型并落盘（`ran` +1）。
 *   - 日志（stderr）记 `skipped N / ran M`（v1.7 §9.2）；返回值同时带 skipped / ran / calls。
 *
 * 确定性：返回对象不含时间；同输入两次运行（非续跑）逐字段一致。
 * 运行时：Node 24 原生 TS（仅可擦除语法），只用 node:* 内置模块。
 */
import type { BookMap, Chapter } from '../contracts.ts'
import type { LlmClient, ChatMessage } from '../llm/index.ts'
import { prefixFirstMessages } from '../llm/index.ts'
import { BrError } from '../util/errors.ts'
import { logger } from '../util/logger.ts'
import { resolveQuote } from '../structure/anchors.ts'
import {
  appendEntries,
  createLedger,
  ledgerClaimId,
  type LedgerEntryInput,
  type LedgerKind,
  type LedgerStore,
} from '../structure/ledger.ts'
import { renderPromptSegments, splitPromptSegments } from './prompts.ts'
import type { PromptSegments } from './prompts.ts'
import { mapBounded } from './verifier.ts'

// ---------------------------------------------------------------- 类型

export interface ChapterCard {
  chapterId: string
  title: string
  summary: string
  keyClaims: string[]
  structure?: string[]
  notes?: string
}

export interface BookCard {
  title: string
  genre?: string
  thesis?: string
  summary?: string
  structure?: string[]
  keyTerms?: string[]
}

export interface CardsResult {
  bookCard: BookCard
  chapterCards: Record<string, ChapterCard>
  ledger: LedgerStore
  /** 本次实际发出的 S2 逻辑调用数（每个 chatJson 记 1；续跑命中不记） */
  calls: number
  /** 本次新增的台账条目数（三本合计） */
  ledgerAdded?: number
  /** 本次续跑跳过的调用数 */
  skipped?: number
  /** 本次实际执行的调用数（= calls） */
  ran?: number
  /** 解析容错记录（字段缺失 / 类型不符 / 台账条目丢弃等），不抛 */
  warnings?: string[]
}

export interface RunCardsOptions {
  /** --resume 检查点（CheckpointStore；其 resume 标志由调用方设置） */
  resume?: CheckpointStoreLike
  /** 单章送入提示词的最大字符数（默认 0 = 不截断） */
  maxChapterChars?: number
  /**
   * v2.0 DAG 并发（M-14）：章卡 / 台账的**通道内**有界并发度。缺省 1 = 纯串行（既有行为逐字节不变）。
   * 并发只影响「发出顺序 / 墙钟」，结果合并仍严格按 `bm.chapters` 序（章卡对象、台账 appendEntries 顺序、
   * warnings 顺序都与串行一致），调用账（calls / skipped / ran）口径不变。
   */
  concurrency?: number
}

/** 只需 CheckpointStore 的 run/load/save 子集（便于测试注入）。 */
export interface CheckpointStoreLike {
  resume?: boolean
  load(key: string): { hit: true; value: unknown } | { hit: false }
  save(key: string, value: unknown): unknown
  run<T>(key: string, fn: () => T | Promise<T>): Promise<T>
}

// ---------------------------------------------------------------- 小工具

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

/** 字符串数组容错：数组 → 过滤出字符串；字符串 → [string]；其它 → null（记 warning）。 */
function strArray(v: unknown, field: string, warnings: string[]): string[] | null {
  if (v === undefined || v === null) return null
  if (Array.isArray(v)) {
    const out: string[] = []
    for (const x of v) {
      if (typeof x === 'string' && x.trim().length > 0) out.push(x)
      else if (x !== null && x !== undefined && typeof x !== 'string') warnings.push(`${field}: 非字符串元素已忽略`)
    }
    return out
  }
  if (typeof v === 'string') {
    warnings.push(`${field}: 期望数组，收到字符串（按单元素数组处理）`)
    return v.trim().length > 0 ? [v] : []
  }
  warnings.push(`${field}: 期望数组，收到 ${typeof v}（按空数组处理）`)
  return null
}

/** 章正文：非 excluded 且非空块，以 '\n' 连接；maxChars>0 时截断。 */
export function chapterTextFor(bm: BookMap, chapter: Chapter, maxChars = 0): string {
  const byId = new Map<string, { text: string; excluded?: string }>()
  for (const b of bm.blocks ?? []) if (b && typeof b.blockId === 'string') byId.set(b.blockId, b)
  const parts: string[] = []
  for (const id of chapter.blockIds ?? []) {
    const b = byId.get(id)
    if (!b || b.excluded) continue
    const t = typeof b.text === 'string' ? b.text : ''
    if (t.length > 0) parts.push(t)
  }
  let text = parts.join('\n')
  if (maxChars > 0 && text.length > maxChars) text = text.slice(0, maxChars)
  return text
}

/**
 * 一次逻辑调用 = Prefix-First 三段式消息（v2.0 §3.2.1；首行 `TASK: <NAME>` 契约不变，D-003）。
 * system = 静态总宪章（同任务键逐字节稳定）；shared = 本窗大段稳定上下文；task = 本窗动态指令。
 * shared / task 为空时省略该条。
 */
export function promptMessages(prompt: string | PromptSegments): ChatMessage[] {
  return prefixFirstMessages(typeof prompt === 'string' ? splitPromptSegments(prompt) : prompt)
}

function emptyChapterCard(chapterId: string, title: string): ChapterCard {
  return { chapterId, title, summary: '', keyClaims: [] }
}

// ---------------------------------------------------------------- 响应归一化

function normalizeChapterCard(raw: unknown, chapter: Chapter, warnings: string[]): ChapterCard {
  const o = isRecord(raw) ? raw : {}
  if (!isRecord(raw)) warnings.push(`CHAPTER_CARD ${chapter.chapterId}: 返回不是 JSON 对象（按空卡处理）`)
  const gotId = str(o.chapterId).trim()
  if (gotId && gotId !== chapter.chapterId) {
    warnings.push(`CHAPTER_CARD ${chapter.chapterId}: 模型回填 chapterId=${gotId} 与请求不一致（以 ${chapter.chapterId} 为准）`)
  }
  const title = str(o.title).trim().length > 0 ? str(o.title) : chapter.title
  const summary = str(o.summary)
  if (!summary.trim()) warnings.push(`CHAPTER_CARD ${chapter.chapterId}: 缺 summary`)
  let keyClaims = strArray(o.keyClaims, `CHAPTER_CARD ${chapter.chapterId}.keyClaims`, warnings)
  if (keyClaims === null) {
    if (o.keyClaims === undefined || o.keyClaims === null) warnings.push(`CHAPTER_CARD ${chapter.chapterId}: 缺 keyClaims`)
    keyClaims = []
  }
  const structure = strArray(o.structure, `CHAPTER_CARD ${chapter.chapterId}.structure`, warnings)
  const notes = typeof o.notes === 'string' ? o.notes : undefined
  const card: ChapterCard = { chapterId: chapter.chapterId, title, summary, keyClaims }
  if (structure !== null) card.structure = structure
  if (notes !== undefined) card.notes = notes
  return card
}

function normalizeBookCard(raw: unknown, bm: BookMap, warnings: string[]): BookCard {
  const o = isRecord(raw) ? raw : {}
  if (!isRecord(raw)) warnings.push('BOOK_CARD: 返回不是 JSON 对象（按空卡处理）')
  const title = str(o.title).trim().length > 0 ? str(o.title) : bm.title
  const card: BookCard = { title }
  const genre = str(o.genre)
  if (genre.trim()) card.genre = genre
  const thesis = str(o.thesis)
  if (thesis.trim()) card.thesis = thesis
  const summary = str(o.summary)
  if (summary.trim()) card.summary = summary
  const structure = strArray(o.structure, 'BOOK_CARD.structure', warnings)
  if (structure !== null) card.structure = structure
  const keyTerms = strArray(o.keyTerms, 'BOOK_CARD.keyTerms', warnings)
  if (keyTerms !== null) card.keyTerms = keyTerms
  return card
}

// ---------------------------------------------------------------- 台账条目归一化

/** 模型返回的一条台账条目 → LedgerEntryInput；非法返回 null（并记 warning）。 */
function toLedgerEntry(
  raw: unknown,
  book: 'terms' | 'claims' | 'crossRefs',
  chapter: Chapter,
  bm: BookMap,
  warnings: string[],
): LedgerEntryInput | null {
  const tag = `LEDGER ${chapter.chapterId}.${book}`
  if (!isRecord(raw)) {
    warnings.push(`${tag}: 条目不是对象，已丢弃`)
    return null
  }
  const text = str(raw.text).trim().length > 0 ? str(raw.text) : ''
  if (!text) {
    warnings.push(`${tag}: 条目缺 text，已丢弃`)
    return null
  }
  const normalized = typeof raw.normalized === 'string' && raw.normalized.trim().length > 0 ? raw.normalized : undefined
  const kind: LedgerKind = raw.kind === 'mechanical' ? 'mechanical' : 'interpretive'
  if (raw.kind !== 'mechanical' && raw.kind !== 'interpretive') {
    warnings.push(`${tag}: kind=${String(raw.kind)} 非法，按 interpretive 处理`)
  }
  const seed = `${book}\u0000${chapter.chapterId}\u0000${text}\u0000${normalized ?? ''}`
  const claimId = typeof raw.claimId === 'string' && raw.claimId.trim().length > 0 ? raw.claimId.trim() : ledgerClaimId(seed)

  const entry: LedgerEntryInput = {
    claimId,
    kind,
    text,
    chapterId: chapter.chapterId,
  }
  if (normalized !== undefined) entry.normalized = normalized
  if (typeof raw.value === 'string' && raw.value.length > 0) entry.value = raw.value
  if (typeof raw.note === 'string' && raw.note.length > 0) entry.note = raw.note

  // 锚点：blockId + [charStart, charEnd)（UTF-16，半开区间，相对 block.text）
  const blockId = str(raw.blockId).trim()
  if (blockId) {
    const block = (bm.blocks ?? []).find((b) => b && b.blockId === blockId)
    if (!block) {
      warnings.push(`${tag}: blockId=${blockId} 不存在，已去掉锚点`)
    } else if (block.chapterId && block.chapterId !== chapter.chapterId) {
      // 本章台账只能挂本章的块：跨章块号视为模型笔误，去掉锚点（保留纯文本条目）
      warnings.push(`${tag}: blockId=${blockId} 属于 ${block.chapterId} 而非本章 ${chapter.chapterId}，已去掉锚点`)
    } else {
      const textLen = block.text.length
      let s: number | undefined = typeof raw.charStart === 'number' && Number.isInteger(raw.charStart) ? raw.charStart : undefined
      let e: number | undefined = typeof raw.charEnd === 'number' && Number.isInteger(raw.charEnd) ? raw.charEnd : undefined
      if (s === undefined && e === undefined) {
        // 只给了 blockId：用 resolveQuote 在块内回定位 text
        const hit = resolveQuote(block.text, text)
        if (hit) { s = hit.start; e = hit.end }
        else warnings.push(`${tag}: 块 ${blockId} 内找不到 text 原文，已去掉锚点`)
      } else if (s === undefined || e === undefined) {
        warnings.push(`${tag}: 偏移只给了一半（blockId=${blockId}），已去掉锚点`)
        s = undefined; e = undefined
      }
      let ok = false
      if (s !== undefined && e !== undefined) {
        if (s >= 0 && e > s && e <= textLen && block.text.slice(s, e) === text) ok = true
        else if (s >= 0 && e > s && e <= textLen) warnings.push(`${tag}: 区间 [${s},${e}) 内原文与 text 不一致，已去掉锚点`)
        else warnings.push(`${tag}: 区间 [${s},${e}) 越界（块长 ${textLen}），已去掉锚点`)
      }
      if (ok && s !== undefined && e !== undefined) {
        entry.blockId = blockId
        entry.charStart = s
        entry.charEnd = e
        entry.chapterId = block.chapterId || chapter.chapterId
      }
    }
  }

  // occurrences：合法三条目才算锚点（非法整组丢弃，不抛）
  if (raw.occurrences !== undefined && raw.occurrences !== null) {
    const occ: { blockId: string; charStart: number; charEnd: number }[] = []
    if (Array.isArray(raw.occurrences)) {
      for (const o of raw.occurrences) {
        if (!isRecord(o)) continue
        const bid = str(o.blockId).trim()
        const os = o.charStart
        const oe = o.charEnd
        if (typeof bid !== 'string' || !bid) continue
        if (typeof os !== 'number' || typeof oe !== 'number') continue
        if (!Number.isInteger(os) || !Number.isInteger(oe) || os < 0 || oe <= os) continue
        const b = (bm.blocks ?? []).find((x) => x && x.blockId === bid)
        if (!b || oe > b.text.length) continue
        occ.push({ blockId: bid, charStart: os, charEnd: oe })
      }
    } else {
      warnings.push(`${tag}: occurrences 不是数组，已忽略`)
    }
    if (occ.length > 0) entry.occurrences = occ
  }
  return entry
}

/** 模型返回的 LEDGER 响应 → 三本台账的待追加条目（容错，不抛）。 */
function normalizeLedgerResponse(
  raw: unknown,
  chapter: Chapter,
  bm: BookMap,
  warnings: string[],
): { terms: LedgerEntryInput[]; claims: LedgerEntryInput[]; crossRefs: LedgerEntryInput[] } {
  const o = isRecord(raw) ? raw : {}
  if (!isRecord(raw)) warnings.push(`LEDGER ${chapter.chapterId}: 返回不是 JSON 对象（按空台账处理）`)
  const out = { terms: [] as LedgerEntryInput[], claims: [] as LedgerEntryInput[], crossRefs: [] as LedgerEntryInput[] }
  for (const book of ['terms', 'claims', 'crossRefs'] as const) {
    const list = o[book]
    if (list === undefined || list === null) {
      warnings.push(`LEDGER ${chapter.chapterId}: 缺 ${book}（按空数组处理）`)
      continue
    }
    if (!Array.isArray(list)) {
      warnings.push(`LEDGER ${chapter.chapterId}: ${book} 不是数组（按空数组处理）`)
      continue
    }
    for (const item of list) {
      const e = toLedgerEntry(item, book, chapter, bm, warnings)
      if (e) out[book].push(e)
    }
  }
  return out
}

// ---------------------------------------------------------------- 主流程

interface LedgerBatch { terms: LedgerEntryInput[]; claims: LedgerEntryInput[]; crossRefs: LedgerEntryInput[] }

/**
 * 跑 S2：章卡 × N → 书卡 × 1 → 三本台账 × N。返回归一化结果、台账与调用账。
 * 见文件头（调用账、容错、续跑）。
 */
export async function runCards(llm: LlmClient, bm: BookMap, opts: RunCardsOptions = {}): Promise<CardsResult> {
  const cp = opts.resume
  const maxChars = typeof opts.maxChapterChars === 'number' && opts.maxChapterChars > 0 ? opts.maxChapterChars : 0
  // v2.0 DAG 并发（M-14）：缺省 1 = 纯串行（既有行为不变）；run-review 传 6。
  const concurrency = typeof opts.concurrency === 'number' && opts.concurrency > 0 ? Math.floor(opts.concurrency) : 1
  const warnings: string[] = []
  const chapters: Chapter[] = (bm.chapters ?? []).filter((c): c is Chapter => !!c && typeof c.chapterId === 'string')
  let ran = 0
  let skipped = 0

  /** 跑或复用一次逻辑调用：命中 checkpoint 时 skipped+1，否则调用并 ran+1（cp.run 已计 stats）。 */
  async function callOnce<T>(key: string, fn: () => Promise<T>): Promise<T> {
    if (cp) {
      const before = typeof cp.resume === 'boolean' ? cp.resume : false
      if (before) {
        const hit = cp.load(key)
        if (hit.hit) {
          skipped += 1
          return hit.value as T
        }
      }
      const v = await fn()
      cp.save(key, v)
      ran += 1
      return v
    }
    ran += 1
    return await fn()
  }

  // 凭证已失效（粘性标记）：立刻停止，不再逐章循环（client 也会短路，但这里省掉无谓循环）
  const authDead = (): boolean => (llm as { authFailed?: boolean }).authFailed === true

  // ---- 1) 章卡 × N
  const chapterCards: Record<string, ChapterCard> = {}
  // 并发下 alerts 按章各自收集，mapBounded 返回后再按章序并入 warnings（与串行顺序一致 → 产物确定性）
  const cardWarns: string[][] = chapters.map(() => [])
  const chapterCardResults = await mapBounded(chapters, concurrency, async (ch, idx) => {
    if (authDead()) throw new BrError('LLM_AUTH', 'LLM 端点凭证已失效，中止 S2')
    const key = `S2/chapter-card/${ch.chapterId}`
    const card = await callOnce<ChapterCard>(key, async () => {
      const prompt = renderPromptSegments('chapter-card', {
        chapterId: ch.chapterId,
        chapterTitle: ch.title,
        chapterText: chapterTextFor(bm, ch, maxChars),
      })
      const { value } = await llm.chatJson<unknown>(promptMessages(prompt), { temperature: 0 })
      return normalizeChapterCard(value, ch, cardWarns[idx]!)
    })
    // 续跑命中时 value 是上次归一化后的章卡；仍做一次对象完整性兜底
    return isRecord(card)
      ? {
          chapterId: ch.chapterId,
          title: typeof card.title === 'string' && card.title ? card.title : ch.title,
          summary: typeof card.summary === 'string' ? card.summary : '',
          keyClaims: Array.isArray(card.keyClaims) ? card.keyClaims.filter((x): x is string => typeof x === 'string') : [],
          ...(Array.isArray(card.structure) ? { structure: card.structure.filter((x): x is string => typeof x === 'string') } : {}),
          ...(typeof card.notes === 'string' ? { notes: card.notes } : {}),
        }
      : emptyChapterCard(ch.chapterId, ch.title)
  })
  // 章卡对象按 bm.chapters 序写入（键序确定）；warnings 按章序并入
  for (let i = 0; i < chapters.length; i++) chapterCards[chapters[i]!.chapterId] = chapterCardResults[i]!
  for (const w of cardWarns) warnings.push(...w)

  // ---- 2) 书卡 × 1（输入 = 目录 + 各章章卡）
  const toc = chapters.map((c) => `${c.chapterId} ${c.title}（${c.charCount} 字）`).join('\n')
  const cardsJson = JSON.stringify(chapters.map((c) => chapterCards[c.chapterId]))
  if (authDead()) throw new BrError('LLM_AUTH', 'LLM 端点凭证已失效，中止 S2')
  const bookCardRaw = await callOnce<BookCard>('S2/book-card', async () => {
    const prompt = renderPromptSegments('book-card', {
      bookTitle: bm.title,
      toc,
      chapterCards: cardsJson,
    })
    const { value } = await llm.chatJson<unknown>(promptMessages(prompt), { temperature: 0 })
    return normalizeBookCard(value, bm, warnings)
  })
  const bookCard: BookCard = isRecord(bookCardRaw)
    ? {
        title: typeof bookCardRaw.title === 'string' && bookCardRaw.title ? bookCardRaw.title : bm.title,
        ...(typeof bookCardRaw.genre === 'string' ? { genre: bookCardRaw.genre } : {}),
        ...(typeof bookCardRaw.thesis === 'string' ? { thesis: bookCardRaw.thesis } : {}),
        ...(typeof bookCardRaw.summary === 'string' ? { summary: bookCardRaw.summary } : {}),
        ...(Array.isArray(bookCardRaw.structure) ? { structure: bookCardRaw.structure.filter((x): x is string => typeof x === 'string') } : {}),
        ...(Array.isArray(bookCardRaw.keyTerms) ? { keyTerms: bookCardRaw.keyTerms.filter((x): x is string => typeof x === 'string') } : {}),
      }
    : { title: bm.title }

  // ---- 3) 三本台账 × N（每章 1 次，三本合出）
  const ledger: LedgerStore = createLedger()
  let ledgerAdded = 0
  const ledgerWarns: string[][] = chapters.map(() => [])
  const ledgerBatches = await mapBounded(chapters, concurrency, async (ch, idx) => {
    if (authDead()) throw new BrError('LLM_AUTH', 'LLM 端点凭证已失效，中止 S2')
    const key = `S2/ledger/${ch.chapterId}`
    const batch = await callOnce<LedgerBatch>(key, async () => {
      const prompt = renderPromptSegments('ledger', {
        chapterId: ch.chapterId,
        chapterTitle: ch.title,
        chapterText: chapterTextFor(bm, ch, maxChars),
      })
      const { value } = await llm.chatJson<unknown>(promptMessages(prompt), { temperature: 0 })
      return normalizeLedgerResponse(value, ch, bm, ledgerWarns[idx]!)
    })
    return isRecord(batch)
      ? {
          terms: Array.isArray(batch.terms) ? batch.terms : [],
          claims: Array.isArray(batch.claims) ? batch.claims : [],
          crossRefs: Array.isArray(batch.crossRefs) ? batch.crossRefs : [],
        }
      : { terms: [], claims: [], crossRefs: [] }
  })
  // 台账按章序逐章 appendEntries（去重「首次出现优先」的语义与串行完全一致），warnings 按章序并入
  for (let i = 0; i < chapters.length; i++) {
    const ch = chapters[i]!
    const b = ledgerBatches[i]!
    warnings.push(...ledgerWarns[i]!)
    try {
      ledgerAdded += appendEntries(ledger, 'S2', b)
    } catch (e) {
      // 续跑读回的旧条目若已不合当前校验（例如人工改坏），记 warning 逐本追加，不整批丢
      warnings.push(`LEDGER ${ch.chapterId}: appendEntries 整批失败（${e instanceof Error ? e.message : String(e)}），改逐本重试`)
      for (const book of ['terms', 'claims', 'crossRefs'] as const) {
        try {
          ledgerAdded += appendEntries(ledger, 'S2', { [book]: b[book] })
        } catch {
          warnings.push(`LEDGER ${ch.chapterId}.${book}: 条目非法，整本丢弃`)
        }
      }
    }
  }

  const calls = ran
  logger.info(`S2 cards: skipped ${skipped} / ran ${ran}`)

  return {
    bookCard,
    chapterCards,
    ledger,
    calls,
    ledgerAdded,
    skipped,
    ran,
    warnings,
  }
}
