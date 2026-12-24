/**
 * src/agents/affairs.ts —— S2.5 章级时政检索 + S3.5 窗口时政裁剪（B1 / task-45；v1.7 §6 行 302/304/305）。
 *
 * 两个程序阶段，均 **0 次 LLM 调用**：
 *   buildChapterAffairs()：从 BookMap / BookCard / 章卡 / 台账抽关键词，按
 *     M-K2N > M-K2 > M-K3 > M-K1 > M-K4 检索已装载 K 包；按 effectiveFrom ≤ asOf 过滤、
 *     supersedes 在 asOf 时点解析、同事件晚者胜；每章 top-k ≤16；未审签包只读不裁决；
 *     预计算 P1 任职链缺口（holderOf 不可算的 position 计数）。
 *   buildWindowAffairs() / buildAllWindowAffairs()：按窗口正文关键词从本章 top-k 裁 ≤8 条，
 *     单条 exactText ≤400 字；章级/窗口无条目记 no-affairs；短于 400 字的孤窗并入相邻窗。
 *
 * 输出结构可直接写 chapter-affairs-context.json / window-affairs-context.json；
 * WindowAffairsEntry 与 agents/context.ts 的 AffairsItem 同形（eventId/date/effectiveFrom/原文）。
 *
 * 依赖只含 node:* 与仓内相对导入（.ts）；无时钟、无随机，同输入逐字段一致。
 */
import type { BookMap } from '../contracts.ts'
import { AFFAIRS } from '../config/constants.ts'
import { daysBetween } from '../util/date.ts'
import type { LoadedPack, PackEntry } from '../pack/types.ts'
import { choosePacks, effectiveFromOf, sortedEntries, supersedesOf } from '../mechanical/kb/shared.ts'
import type { PackInfo } from '../mechanical/kb/shared.ts'
import { appointmentsOf, holderOf } from '../mechanical/kb/affairs.ts'
import type { Claim } from '../structure/claims.ts'
import type { LedgerStore } from '../structure/ledger.ts'
import type { BookCard, ChapterCard, CardsResult } from './cards.ts'
import { cpLen } from './context.ts'
import type { AffairsItem } from './context.ts'
export type { AffairsItem } from './context.ts'
import type { Window } from './windows.ts'

// ---------------------------------------------------------------- 类型

export const AFFAIRS_PRIORITY = ['M-K2N', 'M-K2', 'M-K3', 'M-K1', 'M-K4'] as const

/** 章级上下文单条（字段直接可注入 S4：eventId / 日期 / effectiveFrom / 原文 / 来源包）。 */
export interface ChapterAffairsEntry extends AffairsItem {
  sourcePack: string
  sourceEntryId: string
  packVersion: string
  /** M-K1 / M-K4 无日期 → null；窗口注入时 effectiveFrom 用 '' 占位 */
  effectiveFromDate: string | null
  category?: string
  /** 未审签包条目：只读，仅作 LLM 提示，不参与任何裁决 */
  readOnly: boolean
  hintOnly: boolean
  keywords: string[]
}

export interface ChapterAffairsChapter {
  chapterId: string
  chapterTitle: string
  keywords: string[]
  entries: ChapterAffairsEntry[]
  /** 本章关键词命中但被 asOf 过滤掉的条目数 */
  ignoredAfterAsOf: number
  noAffairs: boolean
}

export interface ChapterAffairsContext {
  schema: 'bookreview/chapter-affairs-context/1'
  asOf: string
  /** 只用于 >7/>14 天时效判断的「当前日」，由调用方注入以保证确定性 */
  effectiveNow: string
  dataAsOf: string | null
  staleAtReview: boolean
  priority: readonly string[]
  chapters: ChapterAffairsChapter[]
  chainGaps: number
  chainGapPositions: string[]
  summary: {
    chapters: number
    entries: number
    noAffairsChapters: number
    ignoredAfterAsOf: number
    chainGaps: number
    unsignedPacks: string[]
  }
  warnings: string[]
}

/** 窗口上下文单条：与 AffairsItem 同形，另带匹配词与裁剪标记。 */
export interface WindowAffairsEntry extends AffairsItem {
  sourcePack: string
  sourceEntryId: string
  category?: string
  readOnly: boolean
  hintOnly: boolean
  matched: string[]
  /** exactText 是否由 400 字上限裁短 */
  truncated: boolean
}

export interface WindowAffairsRecord {
  windowId: string
  chapterId: string
  entries: WindowAffairsEntry[]
  noAffairs: boolean
  /** 本窗关键词并入的邻窗（短于 AFFAIRS.entryMaxChars 的孤窗） */
  orphanMergedFrom?: string[]
}

export interface WindowAffairsContext {
  schema: 'bookreview/window-affairs-context/1'
  asOf: string
  windows: WindowAffairsRecord[]
  summary: {
    totalWindows: number
    noAffairsWindows: number
    entries: number
    orphanMerges: number
  }
}

export interface BuildChapterAffairsInput {
  bm: BookMap
  cards?: CardsResult | null
  ledger?: LedgerStore | null
  claims?: readonly Claim[]
  packs: readonly LoadedPack[]
  asOf: string
  /** 缺省 = asOf（builder 保持纯函数；run-review 显式传今天） */
  effectiveNow?: string
  /** 章级 top-k，缺省 AFFAIRS.chapterTopK（16），硬上限 16 */
  chapterTopK?: number
}

export interface BuildWindowAffairsInput {
  /** 章级上下文对象或 chapters 数组（两种形态都接受，便于调用方传参） */
  chapters?: ChapterAffairsContext | readonly ChapterAffairsChapter[]
  window: Window
  /** 显式条目；不给则从 chapters 里按 window.chapterId 取 */
  entries?: readonly (ChapterAffairsEntry | WindowAffairsEntry)[]
  /** 孤窗并入时附带的正文关键词来源 */
  extraTexts?: readonly string[]
  /** 窗口 top-k，缺省 AFFAIRS.windowTopK（8），硬上限 8 */
  windowTopK?: number
  /** 单条字数上限，缺省 AFFAIRS.entryMaxChars（400） */
  entryMaxChars?: number
}

export interface BuildAllWindowAffairsInput {
  chapterContext: ChapterAffairsContext | null
  windows: readonly Window[]
  /** 缺省从 chapterContext 取 */
  entriesByChapter?: Readonly<Record<string, readonly ChapterAffairsEntry[]>>
}

// ---------------------------------------------------------------- 小工具

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const recordOf = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {})

function normDate(v: unknown): string {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : ''
}

function priorityOf(packId: string): number {
  const i = (AFFAIRS_PRIORITY as readonly string[]).indexOf(packId)
  return i < 0 ? AFFAIRS_PRIORITY.length : i
}

function truncateChars(s: string, max: number): string {
  if (max <= 0) return ''
  let out = ''
  let n = 0
  for (const ch of s) {
    if (n >= max) break
    out += ch
    n++
  }
  return out
}

const lexCmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/**
 * 从任意文本抽确定性关键词：先按非字/数切断，再取 2–16 字片与 2–8 字滑窗。
 *
 * 输出 = 「去重后的片按（长度降序, 字典序升序）取前 `limit` 个」。
 * 实现按长度分桶（长度 16→2 依次填充，每桶内只在需要截断时字典序排序），
 * 与「全量收集 → 全量排序 → 切片」逐项相同（task-76 性能：避免每个条目都生成再排序几十万个子串）。
 */
function addTextKeywords(out: Set<string>, text: unknown, limit = 80): void {
  const s = typeof text === 'string' ? text.normalize('NFKC') : ''
  if (s === '' || limit <= 0) return
  const chunks: string[] = []
  let maxLen = 0
  // 等价于 `s.split(/[^\p{L}\p{N}·]+/u).filter(c => c.length >= 2)`：取长度 ≥2 的连续字/数/· 段
  for (const chunk of s.match(/[\p{L}\p{N}·]{2,}/gu) ?? []) {
    chunks.push(chunk)
    if (chunk.length > maxLen) maxLen = chunk.length
  }
  if (chunks.length === 0) return
  let budget = limit
  const take = (bucket: Set<string>): void => {
    if (bucket.size <= budget) {
      for (const k of bucket) out.add(k)
      budget -= bucket.size
      return
    }
    const arr = [...bucket].sort(lexCmp)
    for (let i = 0; i < budget; i++) out.add(arr[i]!)
    budget = 0
  }
  // 9–16 字：只可能是整段（chunk）本身
  for (let len = Math.min(16, maxLen); len >= 9 && budget > 0; len--) {
    let bucket: Set<string> | null = null
    for (const chunk of chunks) if (chunk.length === len) (bucket ??= new Set()).add(chunk)
    if (bucket) take(bucket)
  }
  // 2–8 字：chunk 的滑窗片（整段本身也含在滑窗里）
  for (let len = Math.min(8, maxLen); len >= 2 && budget > 0; len--) {
    let bucket: Set<string> | null = null
    for (const chunk of chunks) {
      if (chunk.length < len) continue
      const set = (bucket ??= new Set())
      for (let i = 0; i + len <= chunk.length; i++) set.add(chunk.slice(i, i + len))
    }
    if (bucket) take(bucket)
  }
}

/** 集合 → 旧实现返回值（长度降序, 字典序升序, 前 limit 个）。 */
function sortedTopKeywords(set: Set<string>, limit = 80): string[] {
  return [...set].sort((a, b) => b.length - a.length || lexCmp(a, b)).slice(0, limit)
}

/**
 * 条目关键词（集合形态）：结构化 meta 优先（人名 / 机构 / 会议 / 文件号 / 新旧提法），正文兜底。
 * 与旧实现 `keywordsOfEntry` 的返回数组逐项相同 —— 只是在 80 个上限处即截断（截断后集合 == 旧数组
 * 的成员，仅次序未排）；排序推迟到真正写出 `keywords` 字段时做（`sortedTopKeywords`），
 * 章级检索全程只按集合用（倒排索引 / 命中计数不依赖次序）→ 省掉每条目一次 80 项排序。
 */
function keywordSetOfEntry(entry: PackEntry, pack: PackInfo): Set<string> {
  const m = recordOf(entry.meta)
  const out = new Set<string>()
  for (const key of ['entityRefs', 'keywords', 'topic', 'subject'] as const) {
    const v = m[key]
    if (Array.isArray(v)) for (const x of v) addTextKeywords(out, x, 12)
    else addTextKeywords(out, v, 12)
  }
  for (const key of [
    'eventId', 'date', 'category', 'person', 'org', 'title', 'position', 'oldPattern', 'newPattern',
    'lawName', 'docNo', 'article', 'source', 'supersedesOldPattern', 'supersededText', 'title',
  ] as const) addTextKeywords(out, m[key], 12)
  const appts = m.appointments
  if (Array.isArray(appts)) {
    for (const a of appts) {
      const r = recordOf(a)
      for (const key of ['person', 'org', 'title', 'position'] as const) addTextKeywords(out, r[key], 12)
    }
  }
  const forms = m.formulations
  if (Array.isArray(forms)) {
    for (const f of forms) {
      const r = recordOf(f)
      for (const key of ['oldPattern', 'newPattern', 'sourceEventId'] as const) addTextKeywords(out, r[key], 12)
    }
  }
  addTextKeywords(out, entry.text, 60)
  addTextKeywords(out, entry.pattern, 30)
  addTextKeywords(out, pack.packId === 'M-K1' || pack.packId === 'M-K4' ? `${pack.packId} ${entry.entryId}` : '', 8)
  return out.size > 80 ? new Set(sortedTopKeywords(out, 80)) : out
}

function chapterTextOf(bm: BookMap, chapterId: string, card: ChapterCard | undefined, ledger: LedgerStore | null, bookCard: BookCard | null): string {
  const docs: (string | undefined)[] = []
  const chapter = (bm.chapters ?? []).find((c) => c && c.chapterId === chapterId)
  const ids = new Set(chapter?.blockIds ?? [])
  for (const b of bm.blocks ?? []) {
    if (!b || typeof b.text !== 'string' || b.excluded) continue
    if (ids.size > 0 ? ids.has(b.blockId) : b.chapterId === chapterId) docs.push(b.text)
  }
  docs.push(chapter?.title, card?.title, card?.summary)
  if (Array.isArray(card?.keyClaims)) docs.push(card!.keyClaims!.join('\n'))
  if (Array.isArray(card?.structure)) docs.push(card!.structure!.join('\n'))
  docs.push(card?.notes, bookCard?.title, bookCard?.thesis, bookCard?.summary)
  if (ledger) {
    for (const book of ['terms', 'claims', 'crossRefs'] as const) {
      for (const e of ledger[book] ?? []) {
        if (e.chapterId !== chapterId && !(typeof e.blockId === 'string' && e.blockId.startsWith(`${chapterId}.`))) continue
        docs.push(e.text, typeof e.value === 'string' ? e.value : '')
      }
    }
  }
  return docs.filter((x): x is string => typeof x === 'string' && x.length > 0).join('\n')
}

interface Candidate {
  pack: PackInfo
  entry: PackEntry
  /** 关键词集合（= 旧实现 keywords 数组的成员，次序未排；写出时 sortedTopKeywords 排序） */
  keywords: Set<string>
  effectiveFrom: string | null
  readOnly: boolean
}

function eventKeyOf(entry: PackEntry): string {
  const m = recordOf(entry.meta)
  const eventId = str(m.eventId)
  return eventId !== '' ? `event:${eventId}` : `entry:${entry.packId}:${str(entry.entryId)}`
}

function countChainGaps(packs: readonly PackInfo[], asOf: string): { total: number; positions: string[] } {
  const byPos = new Map<string, ReturnType<typeof appointmentsOf>>()
  for (const pack of packs) {
    if (pack.packId !== 'M-K2N') continue
    for (const entry of sortedEntries(pack)) {
      const ef = effectiveFromOf(pack.packId, entry)
      if (!ef.ok || ef.value === null || ef.value > asOf) continue
      for (const a of appointmentsOf(pack, entry, ef.value)) {
        const arr = byPos.get(a.position) ?? []
        arr.push(a)
        byPos.set(a.position, arr)
      }
    }
  }
  const positions: string[] = []
  for (const [pos, appts] of byPos) {
    if (holderOf(appts, asOf).status !== 'ok') positions.push(pos)
  }
  positions.sort()
  return { total: positions.length, positions }
}

// ---------------------------------------------------------------- S2.5

/**
 * 章级时政检索（0 次调用）。纯函数：不读时钟、不写文件、不改入参。
 */
export function buildChapterAffairs(input: BuildChapterAffairsInput): ChapterAffairsContext {
  const asOf = normDate(input.asOf)
  const effectiveNow = normDate(input.effectiveNow) || asOf
  const warnings: string[] = []
  const packs = choosePacks(Array.isArray(input.packs) ? [...input.packs] : [])
  const chapterTopK = Math.max(0, Math.min(AFFAIRS.chapterTopK, Math.floor(input.chapterTopK ?? AFFAIRS.chapterTopK)))
  const chapters = Array.isArray(input.bm?.chapters) ? input.bm.chapters : []

  // 时政包时效（只做提示，不阻断）
  let dataAsOf: string | null = null
  let staleAtReview = false
  for (const p of packs) {
    if (p.packId !== 'M-K2N') continue
    dataAsOf = normDate(p.builtAt.slice(0, 10))
    if (dataAsOf !== '' && effectiveNow !== '') {
      const days = daysBetween(dataAsOf, effectiveNow)
      if (Number.isFinite(days) && days > AFFAIRS.staleDays) staleAtReview = true
      else if (Number.isFinite(days) && days > AFFAIRS.warnDays) warnings.push(`M-K2N dataAsOf ${dataAsOf} 距 ${effectiveNow} ${days} 天（>${AFFAIRS.warnDays} 天）`)
      if (staleAtReview) warnings.push(`M-K2N dataAsOf ${dataAsOf} 距 ${effectiveNow} ${days} 天（>${AFFAIRS.staleDays} 天）→ 时政结论须待核`)
    }
    if (!p.signedOff) warnings.push(`知识包 ${p.packId} 未审签（signedOff:false）→ 只读不裁决，仅作提示`)
  }
  for (const p of packs) {
    if (p.packId !== 'M-K2N' && !p.signedOff) warnings.push(`知识包 ${p.packId} 未审签（signedOff:false）→ 只读不裁决，仅作提示`)
  }

  // supersedes 在 asOf 时点解析：只有已生效的「新条目」才能让旧条目退出检索
  const superseded = new Set<string>()
  for (const pack of packs) {
    for (const entry of sortedEntries(pack)) {
      const ef = effectiveFromOf(pack.packId, entry)
      if (!ef.ok || ef.value === null || ef.value > asOf) continue
      const sup = supersedesOf(entry)
      if (sup) superseded.add(sup)
    }
  }
  const isSuperseded = (entry: PackEntry): boolean => {
    if (superseded.size === 0) return false
    const m = recordOf(entry.meta)
    const ids = [str(entry.entryId), str(m.eventId)]
    for (const id of ids) {
      if (id !== '' && superseded.has(id)) return true
      if (ids.some((x) => x !== '' && superseded.has(x))) return true
    }
    for (const target of superseded) {
      if (str(entry.entryId).endsWith(`:${target}`)) return true
      if (str(m.eventId) === target) return true
    }
    return false
  }

  // 收集当前可用条目；同事件按 effectiveFrom 晚者胜（同日按包优先级）
  const byKey = new Map<string, Candidate>()
  let ignoredAfterAsOf = 0
  for (const pack of packs) {
    for (const entry of sortedEntries(pack)) {
      const ef = effectiveFromOf(pack.packId, entry)
      if (!ef.ok) {
        warnings.push(`${pack.packId} ${str(entry.entryId)}: 缺合法 effectiveFrom，章级检索跳过`)
        continue
      }
      if (ef.value !== null && ef.value > asOf) {
        ignoredAfterAsOf++
        continue
      }
      if (isSuperseded(entry)) continue
      const cand: Candidate = {
        pack,
        entry,
        keywords: keywordSetOfEntry(entry, pack),
        effectiveFrom: ef.value,
        readOnly: !pack.signedOff,
      }
      const key = eventKeyOf(entry)
      const prev = byKey.get(key)
      if (!prev) {
        byKey.set(key, cand)
        continue
      }
      const prevEf = prev.effectiveFrom ?? ''
      const nowEf = cand.effectiveFrom ?? ''
      if (nowEf > prevEf || (nowEf === prevEf && priorityOf(pack.packId) < priorityOf(prev.pack.packId))) {
        byKey.set(key, cand)
      }
    }
  }
  const cmpDate = (a: string, b: string): number => (a === b ? 0 : a < b ? 1 : -1)
  const candidates = [...byKey.values()].sort((a, b) =>
    priorityOf(a.pack.packId) - priorityOf(b.pack.packId) ||
    cmpDate(a.effectiveFrom ?? '', b.effectiveFrom ?? '') ||
    (str(a.entry.entryId) < str(b.entry.entryId) ? -1 : str(a.entry.entryId) > str(b.entry.entryId) ? 1 : 0),
  )

  const bookCard = input.cards?.bookCard ?? null
  const chain = countChainGaps(packs, asOf)

  // ---- 倒排索引（task-76 性能）：keyword → 候选下标，整本只建一次 ----
  // 判定口径不变：原实现逐条 `c.keywords.filter(k => chapterText.includes(k))` 是 O(章 × 条目 × 关键词)
  // 的字面扫描（30 万字带包 386 s）。等价改写：
  //   1) hitKeywords(章) = { k ∈ 索引词 : k 是 chapterText 的子串 } —— 按索引里实际出现的词长枚举子串，
  //      再 `inverted.has(s)` 精确判定（不是模糊匹配：命中即 `chapterText.includes(k)` 为真，反之必然 false）。
  //   2) 命中条目的 matches 数 = 该条关键词里落在 hitKeywords 的个数（每条关键词唯一，逐条 +1 即计数）。
  //   3) 未命中 hitKeywords 的条目 matches 必为 0，与原 `.filter(x => x.matches.length > 0)` 完全一致。
  const inverted = new Map<string, number[]>()
  for (let ci = 0; ci < candidates.length; ci++) {
    for (const k of candidates[ci]!.keywords) {
      const arr = inverted.get(k)
      if (arr) arr.push(ci)
      else inverted.set(k, [ci])
    }
  }
  const keywordLens: number[] = []
  {
    const seen = new Set<number>()
    for (const k of inverted.keys()) {
      if (!seen.has(k.length)) { seen.add(k.length); keywordLens.push(k.length) }
    }
    keywordLens.sort((a, b) => a - b)
  }
  const hitCount = new Int32Array(candidates.length)
  const touched: number[] = []
  const chapterResults: ChapterAffairsChapter[] = []
  for (const ch of chapters) {
    const chapterText = chapterTextOf(input.bm, ch.chapterId, input.cards?.chapterCards?.[ch.chapterId], input.ledger ?? null, bookCard)
    const chapterKeywords = new Set<string>()
    for (const kw of addTextKeywordsToSet(chapterText, 200)) chapterKeywords.add(kw)

    // 本章文本里逐字出现、且确为某候选关键词的词（枚举词长 + 哈希查表）
    const hitKeywords = new Set<string>()
    for (let i = 0; i < chapterText.length; i++) {
      for (const L of keywordLens) {
        if (i + L > chapterText.length) break
        const s = chapterText.slice(i, i + L)
        if (inverted.has(s)) hitKeywords.add(s)
      }
    }
    // 命中计数（只碰命中词的倒排表条目）
    touched.length = 0
    for (const k of hitKeywords) {
      const arr = inverted.get(k)
      if (!arr) continue
      for (const ci of arr) {
        if (hitCount[ci] === 0) touched.push(ci)
        hitCount[ci]!++
      }
    }
    // 原实现是 `candidates.map(...).filter(matches 非空).sort(...)`；这里只对命中候选（touched）做同一
    // 比较。按候选原序（touched 升序）取出 → 稳定排序下同键同序，与全量排序结果逐项一致。
    touched.sort((a, b) => a - b)
    const scored = touched
      .map((ci) => ({ c: candidates[ci]!, matches: hitCount[ci]! }))
      .sort((a, b) =>
        priorityOf(a.c.pack.packId) - priorityOf(b.c.pack.packId) ||
        b.matches - a.matches ||
        cmpDate(a.c.effectiveFrom ?? '', b.c.effectiveFrom ?? '') ||
        (str(a.c.entry.entryId) < str(b.c.entry.entryId) ? -1 : str(a.c.entry.entryId) > str(b.c.entry.entryId) ? 1 : 0),
      )
      .slice(0, chapterTopK)
    for (const ci of touched) hitCount[ci] = 0
    const entries: ChapterAffairsEntry[] = scored.map(({ c }) => {
      const m = recordOf(c.entry.meta)
      const date = normDate(m.date) || c.effectiveFrom || ''
      const exactText = truncateChars(str(c.entry.text) || str(c.entry.pattern) || str(c.entry.entryId), AFFAIRS.entryMaxChars)
      const category = str(m.category) || undefined
      return {
        eventId: str(m.eventId) || str(c.entry.entryId),
        date,
        effectiveFrom: c.effectiveFrom ?? '',
        effectiveFromDate: c.effectiveFrom,
        exactText,
        ...(category ? { category } : {}),
        sourcePack: c.pack.packId,
        sourceEntryId: str(c.entry.entryId),
        packVersion: c.pack.version,
        readOnly: c.readOnly,
        hintOnly: c.readOnly,
        keywords: sortedTopKeywords(c.keywords, 80),
      }
    })
    chapterResults.push({
      chapterId: ch.chapterId,
      chapterTitle: ch.title,
      keywords: [...chapterKeywords].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0)).slice(0, 100),
      entries,
      ignoredAfterAsOf,
      noAffairs: entries.length === 0,
    })
  }

  const unsigned = packs.filter((p) => !p.signedOff).map((p) => p.packId).sort()
  const totalEntries = chapterResults.reduce((n, c) => n + c.entries.length, 0)
  return {
    schema: 'bookreview/chapter-affairs-context/1',
    asOf,
    effectiveNow,
    dataAsOf,
    staleAtReview,
    priority: AFFAIRS_PRIORITY,
    chapters: chapterResults,
    chainGaps: chain.total,
    chainGapPositions: chain.positions,
    summary: {
      chapters: chapterResults.length,
      entries: totalEntries,
      noAffairsChapters: chapterResults.filter((c) => c.noAffairs).length,
      ignoredAfterAsOf,
      chainGaps: chain.total,
      unsignedPacks: unsigned,
    },
    warnings,
  }
}

function addTextKeywordsToSet(text: string, limit: number): Set<string> {
  const out = new Set<string>()
  addTextKeywords(out, text, limit)
  return out
}

// ---------------------------------------------------------------- S3.5

function entriesFromChapters(chapters: BuildWindowAffairsInput['chapters'], chapterId: string): readonly ChapterAffairsEntry[] {
  if (!chapters) return []
  if (Array.isArray(chapters)) return chapters.find((c) => c.chapterId === chapterId)?.entries ?? []
  const ctx = chapters as ChapterAffairsContext
  if (Array.isArray(ctx.chapters)) return ctx.chapters.find((c) => c.chapterId === chapterId)?.entries ?? []
  return []
}

function windowEntryOf(e: ChapterAffairsEntry | WindowAffairsEntry, matched: string[], maxChars: number): WindowAffairsEntry {
  const exactText = str('exactText' in e ? e.exactText : '').slice(0, maxChars)
  const truncated = cpLen(str('exactText' in e ? e.exactText : '')) > maxChars
  const sourcePack = str(e.sourcePack)
  const sourceEntryId = str(e.sourceEntryId)
  return {
    eventId: str(e.eventId),
    date: str(e.date),
    effectiveFrom: str(e.effectiveFrom),
    exactText: truncateChars(exactText, maxChars),
    ...(e.category ? { category: e.category } : {}),
    sourcePack,
    sourceEntryId,
    readOnly: e.readOnly === true,
    hintOnly: e.hintOnly === true,
    matched,
    truncated,
  }
}

/** 单窗裁剪（0 次调用）。 */
export function buildWindowAffairs(input: BuildWindowAffairsInput): WindowAffairsRecord {
  const window = input.window
  const topK = Math.max(0, Math.min(AFFAIRS.windowTopK, Math.floor(input.windowTopK ?? AFFAIRS.windowTopK)))
  const maxChars = Math.max(1, Math.floor(input.entryMaxChars ?? AFFAIRS.entryMaxChars))
  const sources = input.entries ?? entriesFromChapters(input.chapters, window.chapterId)
  const textParts = [window.text ?? '', ...(input.extraTexts ?? [])].filter((s) => typeof s === 'string' && s.length > 0)
  const windowText = textParts.join('\n')

  const scored = sources
    .map((e) => {
      const kws: readonly string[] = 'keywords' in e && Array.isArray(e.keywords) ? e.keywords : []
      const matched = kws.filter((k: unknown) => typeof k === 'string' && k.length >= 2 && windowText.includes(k))
      if (matched.length === 0 && windowText.includes(str(e.exactText))) matched.push(str(e.exactText))
      return { e, matched }
    })
    .filter((x) => x.matched.length > 0)
    .sort((a, b) =>
      b.matched.length - a.matched.length ||
      priorityOf(a.e.sourcePack) - priorityOf(b.e.sourcePack) ||
      (b.e.effectiveFrom < a.e.effectiveFrom ? -1 : b.e.effectiveFrom > a.e.effectiveFrom ? 1 : 0) ||
      (a.e.eventId < b.e.eventId ? -1 : a.e.eventId > b.e.eventId ? 1 : 0),
    )
    .slice(0, topK)

  return {
    windowId: window.windowId,
    chapterId: window.chapterId,
    entries: scored.map(({ e, matched }) => windowEntryOf(e, matched, maxChars)),
    noAffairs: scored.length === 0,
  }
}

/** 全书窗口裁剪；短于 400 字的孤窗正文并入同章相邻窗。 */
export function buildAllWindowAffairs(input: BuildAllWindowAffairsInput): WindowAffairsContext {
  const windows = Array.isArray(input.windows) ? [...input.windows] : []
  const ctx = input.chapterContext
  const byChapter = input.entriesByChapter ?? (ctx
    ? Object.fromEntries(ctx.chapters.map((c) => [c.chapterId, c.entries as readonly ChapterAffairsEntry[]]))
    : {})

  // 孤窗：sliceWindows 已尽量合并；若仍出现 <400 字窗口，把其关键词并入同章上一窗（无上一窗则下一窗）。
  const extra = new Map<string, string[]>()
  const orphanOf = new Map<string, string>()
  for (let i = 0; i < windows.length; i++) {
    const w = windows[i]!
    if ((w.charCount ?? str(w.text).length) >= AFFAIRS.entryMaxChars) continue
    let neighbor: Window | undefined
    for (let j = i - 1; j >= 0; j--) {
      if (windows[j]!.chapterId === w.chapterId) { neighbor = windows[j]; break }
    }
    if (!neighbor) {
      for (let j = i + 1; j < windows.length; j++) {
        if (windows[j]!.chapterId === w.chapterId) { neighbor = windows[j]; break }
      }
    }
    if (!neighbor) continue
    const arr = extra.get(neighbor.windowId) ?? []
    arr.push(str(w.text))
    extra.set(neighbor.windowId, arr)
    orphanOf.set(w.windowId, neighbor.windowId)
  }

  const records: WindowAffairsRecord[] = []
  for (const w of windows) {
    const record = buildWindowAffairs({
      chapters: ctx ?? undefined,
      window: w,
      entries: byChapter[w.chapterId] ?? [],
      extraTexts: extra.get(w.windowId) ?? [],
    })
    const merged = [...(extra.get(w.windowId) ?? [])]
    const orphans = windows.filter((x) => orphanOf.get(x.windowId) === w.windowId).map((x) => x.windowId)
    if (orphans.length > 0) record.orphanMergedFrom = orphans
    void merged
    records.push(record)
  }
  const noAffairsWindows = records.filter((r) => r.noAffairs).length
  return {
    schema: 'bookreview/window-affairs-context/1',
    asOf: ctx?.asOf ?? '',
    windows: records,
    summary: {
      totalWindows: records.length,
      noAffairsWindows,
      entries: records.reduce((n, r) => n + r.entries.length, 0),
      orphanMerges: orphanOf.size,
    },
  }
}
