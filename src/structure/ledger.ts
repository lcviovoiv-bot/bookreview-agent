/**
 * structure/ledger.ts —— 三本台账（terms / claims / crossRefs）的存储、增量追加去重与跨章机械比对（B1-02）。
 *
 * 依据：docs/plan/...v1.7 §4 P1「三本台账」/ §4 P3「台账增量写」/ §6 S2·S4·S5。
 *  - 三本台账由 S2 一次调用合出（terms[] / claims[] / crossRefs[]）；S4 各窗追加候选（stage: 'S4'）；
 *    S5 章级归并去重后增量写回（stage: 'S5'）。每次追加都按 claimId 去重：同 claimId 只保留首次。
 *  - 每条带 claimId 与 kind: 'mechanical' | 'interpretive'（跨章机械项与解释性项分列，供 C2 / C5 与报告 §4 追溯）。
 *  - 落盘：<runDir>/ledger/terms.json、ledger/claims.json、ledger/crossRefs.json（每份都是 LedgerEntry[]）。
 *    dir 传运行目录（out/<bookId>）或台账目录（路径末段为 `ledger`）均可，见 ledgerDirOf()。
 *  - 偏移口径同 docs/CONTRACTS.md §0：UTF-16 code unit、半开区间 [charStart, charEnd)、相对块原文 block.text。
 *  - 确定性：同输入两次运行产物逐字节相同（无随机 id、无时间戳；条目 JSON 键序固定，见 orderLedgerEntry）。
 *  - 运行时：Node 24 原生 TS（仅可擦除语法），只用 node:* 内置模块。
 */
import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { BookBlock, BookMap } from '../contracts.ts'
import { BrError, errMsg } from '../util/errors.ts'
import { shortHash } from '../util/hash.ts'
import { readJson, writeJson } from '../util/json.ts'
import { cmpKey } from '../util/text.ts'

// ------------------------------------------------------------------ types

/** 条目性质：mechanical = 跨章机械项（数字/日期/术语/人名的确定性比对）；interpretive = 解释性项（LLM 归并的语义候选）。 */
export type LedgerKind = 'mechanical' | 'interpretive'

/** 台账条目的产生阶段：S2 首版 / S4 窗口追加 / S5 章级归并回写。 */
export type LedgerStage = 'S2' | 'S4' | 'S5'

/** 旧三本台账的名字（默认行为与落盘兼容）。 */
export type LedgerBook = 'terms' | 'claims' | 'crossRefs'

/** v2.0 §3.4 四本强类型台账：实体/年表、表格数值、公式符号、承诺交叉引用。 */
export type TypedLedgerBook = 'entityTimeline' | 'metricTable' | 'symbolFormula' | 'promiseXref'

/** 三本旧台账 + 四本 v2.0 台账；v2.0 台账为显式 opt-in，不改变旧 createLedger() 行为。 */
export type LedgerBookV2 = LedgerBook | TypedLedgerBook

/** 默认仍是旧三本；调用方需要四本时用 `createLedgerV2()` / `LEDGER_BOOKS_V2`。 */
export const LEDGER_BOOKS: readonly LedgerBook[] = ['terms', 'claims', 'crossRefs']

/** v2.0 四本强类型台账名（EntityTimelineLedger / MetricTableLedger / SymbolFormulaLedger / PromiseXrefLedger）。 */
export const TYPED_LEDGER_BOOKS: readonly TypedLedgerBook[] = ['entityTimeline', 'metricTable', 'symbolFormula', 'promiseXref']
export const LEDGER_BOOKS_V2: readonly LedgerBookV2[] = [...LEDGER_BOOKS, ...TYPED_LEDGER_BOOKS]

/** 四本 v2.0 台账的中文标签与语义，供章卡回写 / C2 摘要使用。 */
export const TYPED_LEDGER_LABELS: Readonly<Record<TypedLedgerBook, string>> = {
  entityTimeline: '实体年表（人名/机构全简称+年代身份链）',
  metricTable: '表格数值（行列数值/合计与正文引用）',
  symbolFormula: '公式符号（变量/量纲/跨章查重与未定义）',
  promiseXref: '承诺交叉引用（详见第 X 章兑现核查）',
}
export const LEDGER_KINDS: readonly LedgerKind[] = ['mechanical', 'interpretive']
export const LEDGER_STAGES: readonly LedgerStage[] = ['S2', 'S4', 'S5']
/** 台账子目录名（<runDir>/ledger/）。 */
export const LEDGER_DIR_NAME = 'ledger'

/** 块内锚点（块 id + UTF-16 半开区间 [charStart, charEnd)）。 */
export interface LedgerAnchor {
  blockId: string
  charStart: number
  charEnd: number
}

/** 台账条目（三本共用同一形状；docs/WBS.md B1-02 / §4 P3「台账增量写」）。 */
export interface LedgerEntry {
  /** 台账条目稳定 id（同一条目多次追加/归并时保持不变，是去重键）。 */
  claimId: string
  kind: LedgerKind
  stage: LedgerStage
  /** 条目原文（术语本身 / 论断引文 / 交叉引用原句）。 */
  text: string
  /** 归一形式（跨章比对的分组键：同名键=术语/人名；缺省用 text）。 */
  normalized?: string
  /**
   * 跨章比对的「取值」（可选；缺省用 bm 中该区间的原文 slice）。
   * 例：claims 分册 normalized=person（同名键），value=position（取值：声明的职务）。
   */
  value?: string
  blockId?: string
  charStart?: number
  charEnd?: number
  chapterId?: string
  note?: string
  /**
   * 纯职称称谓标记（可选）：claims 分册里 P5-TITLE 的「张三教授指出」这类**无机构的称谓句**。
   * 这类锚点不写 value，且只与同为纯职称称谓的锚点互比（不参与和「张三，复旦大学教授」这类
   * 职务声明的跨章比对）—— 见 crossChapterMismatches 的分桶比对。
   */
  noCrossChapter?: boolean
  /** 同一术语/人名在全书其他位置的锚点。 */
  occurrences?: LedgerAnchor[]
}

export interface LedgerStore {
  terms: LedgerEntry[]
  claims: LedgerEntry[]
  crossRefs: LedgerEntry[]
  /** v2.0 四本强类型台账（显式 opt-in；旧调用方不传仍按三本处理）。 */
  entityTimeline?: LedgerEntry[]
  metricTable?: LedgerEntry[]
  symbolFormula?: LedgerEntry[]
  promiseXref?: LedgerEntry[]
}

/** 带四本 v2.0 强类型台账的存储（供需要四本的调用方使用）。 */
export interface LedgerStoreV2 extends LedgerStore {
  entityTimeline: LedgerEntry[]
  metricTable: LedgerEntry[]
  symbolFormula: LedgerEntry[]
  promiseXref: LedgerEntry[]
}

/** 追加输入：stage 由 appendEntries 的 stage 参数统一盖章（条目自带 stage 被忽略）。 */
export type LedgerEntryInput = Omit<LedgerEntry, 'stage'> & { stage?: LedgerStage }
/** 旧三本输入（保持既有调用方类型不变）。 */
export type LedgerInput = Partial<{ [K in LedgerBook]: LedgerEntryInput[] }>
/** v2.0 七本输入（旧三本 + 四本强类型）。 */
export type LedgerInputV2 = Partial<{ [K in LedgerBookV2]: LedgerEntryInput[] }>

export interface AppendResult {
  /** 本次真正新增的条目数（涉及的本合计）。 */
  added: number
  /** 因 claimId 已存在（或同批重复）而跳过的条目数。 */
  skipped: number
  byBook: Partial<Record<LedgerBookV2, number>>
}

/** 跨章机械比对的一处锚点。text 为 bm 中该区间的实际原文。 */
export interface MismatchAnchor {
  blockId: string
  charStart: number
  charEnd: number
  text: string
  chapterId: string
}

/** 跨章不一致：同名的数字/日期/术语/人名在不同章出现不同取值（供 mechanical/checkers/crosschapter.ts 用）。 */
export interface CrossChapterMismatch {
  /** 同名键（条目 normalized，缺省 text）。 */
  term: string
  a: MismatchAnchor
  b: MismatchAnchor
  /** 取自台账条目的 kind：mechanical / interpretive（两组分开比对，不混组）。 */
  kind: LedgerKind
  /** 来自哪本台账（旧三本或 v2.0 四本）。 */
  book: LedgerBookV2
}

export interface LedgerCompleteness {
  total: number
  complete: number
  /** complete / total；total === 0 时记 1（空台账视为 100% 齐备）。 */
  rate: number
  problems: { book: LedgerBookV2; index: number; claimId: string; missing: string[] }[]
}

/** 四本强类型台账的字段齐备性报告（C2 / 章卡回写用）。 */
export interface TypedLedgerCompleteness {
  books: Record<TypedLedgerBook, { total: number; complete: number; rate: number }>
  total: number
  complete: number
  rate: number
  problems: LedgerCompleteness['problems']
}

/** 章卡回写载荷：v2.0 §3.4 四本台账异常簇（由调用方在章卡生成处合入）。 */
export interface TypedLedgerCardExcerpt {
  book: TypedLedgerBook
  label: string
  chapterId: string
  entries: LedgerEntry[]
  completenessRate: number
}

// ------------------------------------------------------------------ helpers

/** 本 ledger 实际启用的本（旧三本；有四本字段时含 v2.0 四本）。 */
export function ledgerBooksOf(ledger: LedgerStore | null | undefined): readonly LedgerBookV2[] {
  if (!ledger || typeof ledger !== 'object') return LEDGER_BOOKS
  const has = (k: TypedLedgerBook): boolean => Array.isArray((ledger as Partial<LedgerStoreV2>)[k])
  return [...LEDGER_BOOKS, ...TYPED_LEDGER_BOOKS.filter(has)]
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0
}

function isStage(v: unknown): v is LedgerStage {
  return v === 'S2' || v === 'S4' || v === 'S5'
}

function isKind(v: unknown): v is LedgerKind {
  return v === 'mechanical' || v === 'interpretive'
}

/** 由 blockId 推 chapterId（`ch01.b001` → `ch01`）；不符合块 id 规则返回 undefined。 */
export function chapterIdOfBlockId(blockId: string): string | undefined {
  const i = typeof blockId === 'string' ? blockId.indexOf('.b') : -1
  return i > 0 ? blockId.slice(0, i) : undefined
}

/** 台账条目确定性 id（供调用方从内容生成 claimId）：`led-<hash8>`。 */
export function ledgerClaimId(seed: string): string {
  return `led-${shortHash(seed, 8)}`
}

/**
 * 固定键序的条目拷贝（写盘 / 比较用，保证 JSON 逐字节确定）。
 * 已知字段按固定顺序排：claimId, kind, stage, text, normalized, value, blockId, charStart, charEnd,
 * chapterId, note, occurrences；调用方的**额外字段原样保留**（排在已知字段之后，按字典序），不丢。
 */
export function orderLedgerEntry(e: LedgerEntry): LedgerEntry {
  const known = new Set(['claimId', 'kind', 'stage', 'text', 'normalized', 'value', 'blockId', 'charStart', 'charEnd', 'chapterId', 'note', 'noCrossChapter', 'occurrences'])
  const out: Record<string, unknown> = {}
  out.claimId = e.claimId
  out.kind = e.kind
  out.stage = e.stage
  out.text = e.text
  if (e.normalized !== undefined) out.normalized = e.normalized
  if (e.value !== undefined) out.value = e.value
  if (e.blockId !== undefined) out.blockId = e.blockId
  if (e.charStart !== undefined) out.charStart = e.charStart
  if (e.charEnd !== undefined) out.charEnd = e.charEnd
  if (e.chapterId !== undefined) out.chapterId = e.chapterId
  if (e.note !== undefined) out.note = e.note
  if (e.noCrossChapter !== undefined) out.noCrossChapter = e.noCrossChapter
  if (e.occurrences !== undefined) {
    out.occurrences = e.occurrences.map((o) => ({ blockId: o.blockId, charStart: o.charStart, charEnd: o.charEnd }))
  }
  const extras = Object.keys(e as unknown as Record<string, unknown>)
    .filter((k) => !known.has(k) && (e as unknown as Record<string, unknown>)[k] !== undefined)
    .sort()
  for (const k of extras) out[k] = (e as unknown as Record<string, unknown>)[k]
  return out as unknown as LedgerEntry
}

/**
 * 字段齐备性检查：返回缺失 / 非法字段名列表（空数组 = 齐备）。
 * 必填：claimId、kind、stage、text；锚点三件套要么都不给，要么 blockId + 合法半开区间 [charStart, charEnd)。
 */
export function missingLedgerFields(e: Partial<LedgerEntry> | null | undefined): string[] {
  const miss: string[] = []
  if (!e || typeof e !== 'object') return ['entry']
  if (!nonEmptyString(e.claimId)) miss.push('claimId')
  if (!isKind(e.kind)) miss.push('kind')
  if (!isStage(e.stage)) miss.push('stage')
  if (!nonEmptyString(e.text)) miss.push('text')
  if (e.value !== undefined && typeof e.value !== 'string') miss.push('value')
  if (e.normalized !== undefined && typeof e.normalized !== 'string') miss.push('normalized')
  if (e.noCrossChapter !== undefined && typeof e.noCrossChapter !== 'boolean') miss.push('noCrossChapter')

  const hasB = e.blockId !== undefined
  const hasS = e.charStart !== undefined
  const hasE = e.charEnd !== undefined
  if (hasB && !nonEmptyString(e.blockId)) miss.push('blockId')
  if ((hasS || hasE) && !hasB) miss.push('blockId')
  if (hasS !== hasE) miss.push(hasS ? 'charEnd' : 'charStart')
  if (hasS && hasE) {
    const s = e.charStart as number
    const t = e.charEnd as number
    if (!Number.isInteger(s) || !Number.isInteger(t) || s < 0 || t <= s) miss.push('charRange')
  }
  if (e.occurrences !== undefined) {
    if (!Array.isArray(e.occurrences)) miss.push('occurrences')
    else {
      for (const o of e.occurrences) {
        if (
          !o ||
          typeof o !== 'object' ||
          !nonEmptyString(o.blockId) ||
          !Number.isInteger(o.charStart) ||
          !Number.isInteger(o.charEnd) ||
          (o.charStart as number) < 0 ||
          (o.charEnd as number) <= (o.charStart as number)
        ) {
          miss.push('occurrences')
          break
        }
      }
    }
  }
  return miss
}

/** 台账齐备率（字段齐备率 100%）；自动覆盖 ledger 实际启用的本（三本 / 七本）。 */
export function ledgerCompleteness(ledger: LedgerStore): LedgerCompleteness {
  let total = 0
  let complete = 0
  const problems: LedgerCompleteness['problems'] = []
  for (const book of ledgerBooksOf(ledger)) {
    const list = (ledger as Partial<LedgerStoreV2>)?.[book] ?? []
    for (let i = 0; i < list.length; i++) {
      total++
      const e = list[i] as LedgerEntry
      const missing = missingLedgerFields(e)
      if (missing.length === 0) complete++
      else problems.push({ book, index: i, claimId: typeof e?.claimId === 'string' ? e.claimId : '', missing })
    }
  }
  return { total, complete, rate: total === 0 ? 1 : complete / total, problems }
}

/** v2.0 四本强类型台账单独的齐备率（未启用的本按空=100%）。 */
export function typedLedgerCompleteness(ledger: LedgerStore | null | undefined): TypedLedgerCompleteness {
  const books = {} as TypedLedgerCompleteness['books']
  let total = 0
  let complete = 0
  const problems: LedgerCompleteness['problems'] = []
  for (const book of TYPED_LEDGER_BOOKS) {
    const list = Array.isArray((ledger as Partial<LedgerStoreV2> | null | undefined)?.[book]) ? (ledger as LedgerStoreV2)[book] : []
    let bookTotal = 0
    let bookComplete = 0
    for (let i = 0; i < list.length; i++) {
      bookTotal++
      total++
      const e = list[i] as LedgerEntry
      const missing = missingLedgerFields(e)
      if (missing.length === 0) {
        bookComplete++
        complete++
      } else {
        problems.push({ book, index: i, claimId: typeof e?.claimId === 'string' ? e.claimId : '', missing })
      }
    }
    books[book] = { total: bookTotal, complete: bookComplete, rate: bookTotal === 0 ? 1 : bookComplete / bookTotal }
  }
  return { books, total, complete, rate: total === 0 ? 1 : complete / total, problems }
}

/**
 * 四本台账按章摘录（供章卡回写 / S6 C2 异常簇；确定性，不修改 ledger）。
 * 只取指定 chapterId 的条目（无 chapterId 的裸文本条目也归入该章，便于 LLM 首版回写）。
 */
export function typedLedgerCardExcerpt(
  ledger: LedgerStore | null | undefined,
  chapterId: string,
  opts: { maxEntriesPerBook?: number } = {},
): TypedLedgerCardExcerpt[] {
  const cap = Math.max(0, Math.floor(opts.maxEntriesPerBook ?? 20))
  if (cap === 0 || !ledger) return []
  const completeness = typedLedgerCompleteness(ledger)
  const out: TypedLedgerCardExcerpt[] = []
  for (const book of TYPED_LEDGER_BOOKS) {
    const list = (ledger as Partial<LedgerStoreV2> | null | undefined)?.[book]
    if (!Array.isArray(list)) continue
    const entries = list
      .filter((e) => !!e && typeof e === 'object' && (!e.chapterId || e.chapterId === chapterId))
      .slice(0, cap)
      .map(orderLedgerEntry)
    out.push({ book, label: TYPED_LEDGER_LABELS[book], chapterId, entries, completenessRate: completeness.books[book].rate })
  }
  return out
}

/** 把四本台账摘录格式化成章卡可追加的只读文本（run-review 章卡生成处由 lead 接线）。 */
export function typedLedgerCardText(
  ledger: LedgerStore | null | undefined,
  chapterId: string,
  opts: { maxEntriesPerBook?: number } = {},
): string {
  const excerpts = typedLedgerCardExcerpt(ledger, chapterId, opts)
  if (excerpts.length === 0) return ''
  const lines: string[] = ['## 四本强类型台账（只读，回写章卡用）']
  for (const x of excerpts) {
    lines.push(`### ${x.book}｜${x.label}（${x.entries.length} 条，齐备率 ${Math.round(x.completenessRate * 100)}%）`)
    for (const e of x.entries) {
      const at = e.blockId ? ` @${e.blockId}${e.charStart !== undefined ? `:${e.charStart}-${e.charEnd ?? ''}` : ''}` : ''
      lines.push(`- [${e.claimId}] ${e.kind}/${e.stage} ${e.text}${e.value ? ` ⇒ ${e.value}` : ''}${e.note ? `（${e.note}）` : ''}${at}`)
    }
  }
  return lines.join('\n')
}

// ------------------------------------------------------------------ create / clone / append / merge

/** 空台账（默认三本各一个独立空数组，保持旧行为）。 */
export function createLedger(): LedgerStore {
  return { terms: [], claims: [], crossRefs: [] }
}

/** 空台账（v2.0：三本旧台账 + 四本强类型台账，七个独立空数组）。 */
export function createLedgerV2(): LedgerStoreV2 {
  const out = createLedger() as LedgerStoreV2
  for (const book of TYPED_LEDGER_BOOKS) out[book] = []
  return out
}

/** 深拷贝台账（条目与 occurrences 都是新对象；ledger 实际含哪些本就拷贝哪些本）。 */
export function cloneLedger(ledger: LedgerStore): LedgerStore {
  const out = ledgerBooksOf(ledger).includes('entityTimeline') ? (createLedgerV2() as LedgerStore) : createLedger()
  for (const book of ledgerBooksOf(ledger)) {
    const list = (ledger as Partial<LedgerStoreV2>)?.[book] ?? []
    ;(out as Partial<LedgerStoreV2>)[book] = list.map(orderLedgerEntry)
  }
  return out
}

/** 追加输入校验阶段收集的条目（含 chapterId 补齐后）。 */
interface PreparedEntry { book: LedgerBookV2; cand: LedgerEntry }

/**
 * 增量追加（原地修改 ledger）：把 incoming 的条目依 stage 追加进台账。
 *  - 默认三本（terms/claims/crossRefs）保持旧行为；ledger 已达六/七本形状时，v2.0 四本也参与。
 *  - 每条目的 stage 统一盖为参数 stage（S2 / S4 / S5）——同一条目首次进入时是哪个阶段，就以哪个阶段为准。
 *  - 按 claimId 去重（每本内）：同 claimId 只保留首次；已存在则跳过（不改写原条目）。
 *  - **先校验、后写入**：任何一本任一条目缺字段 / 锚点区间非法 → 整批拒绝，
 *    抛 BrError('LEDGER_ENTRY_INVALID')，所有本长度都不变（不脏写）。未知字段原样保留。
 *  - blockId 形如 `ch01.b001` 且未给 chapterId 时自动补 chapterId。
 * 返回 { added, skipped, byBook }（byBook 含被处理的本）；只要新增数的调用方用 appendEntries()。
 */
export function appendEntriesDetailed(ledger: LedgerStore, stage: LedgerStage, incoming: LedgerInput | LedgerInputV2 | null | undefined): AppendResult {
  if (!isStage(stage)) throw new BrError('LEDGER_STAGE_INVALID', `unknown ledger stage: ${String(stage)}`)
  if (!ledger || typeof ledger !== 'object') throw new BrError('LEDGER_INVALID', 'ledger must be a LedgerStore')

  const books = ledgerBooksOf(ledger)
  const incomingV2 = incoming as LedgerInputV2 | null | undefined

  // 阶段 1：校验（全部通过才进入写入阶段）
  const prepared: PreparedEntry[] = []
  for (const book of books) {
    const list = incomingV2?.[book]
    if (list === undefined || list === null) continue
    if (!Array.isArray(list)) throw new BrError('LEDGER_INPUT_INVALID', `ledger input.${book} must be an array`)
    for (let i = 0; i < list.length; i++) {
      const raw = list[i] as LedgerEntryInput | undefined
      if (!raw || typeof raw !== 'object') {
        throw new BrError('LEDGER_ENTRY_INVALID', `ledger ${book}[${i}] is not an object`)
      }
      const cand: LedgerEntry = { ...(raw as LedgerEntry), stage }
      if (cand.chapterId === undefined && typeof cand.blockId === 'string') {
        const ch = chapterIdOfBlockId(cand.blockId)
        if (ch) cand.chapterId = ch
      }
      const missing = missingLedgerFields(cand)
      if (missing.length > 0) {
        throw new BrError(
          'LEDGER_ENTRY_INVALID',
          `ledger ${book}[${i}] missing/invalid fields: ${missing.join(', ')} (claimId=${String(raw.claimId ?? '')})`,
        )
      }
      prepared.push({ book, cand })
    }
  }

  // 阶段 2：统一写入（先按每本现有 claimId 建 seen 集，再逐条去重 push）
  const byBook: Partial<Record<LedgerBookV2, number>> = { terms: 0, claims: 0, crossRefs: 0 }
  const seenByBook = new Map<LedgerBookV2, Set<string>>()
  for (const book of books) {
    if (!Array.isArray((ledger as Partial<LedgerStoreV2>)[book])) (ledger as Partial<LedgerStoreV2>)[book] = []
    if (!(book in byBook)) byBook[book] = 0
    const seen = new Set<string>()
    for (const e of (ledger as Partial<LedgerStoreV2>)[book] ?? []) if (typeof e?.claimId === 'string') seen.add(e.claimId)
    seenByBook.set(book, seen)
  }
  let skipped = 0
  for (const { book, cand } of prepared) {
    const seen = seenByBook.get(book)!
    if (seen.has(cand.claimId)) {
      skipped++
      continue
    }
    ;((ledger as Partial<LedgerStoreV2>)[book] as LedgerEntry[]).push(orderLedgerEntry(cand))
    seen.add(cand.claimId)
    byBook[book] = (byBook[book] ?? 0) + 1
  }
  const added = books.reduce((a, book) => a + (byBook[book] ?? 0), 0)
  return { added, skipped, byBook }
}

/** 增量追加，返回新增条目数（同 claimId 只保留首次；原地修改 ledger）。 */
export function appendEntries(ledger: LedgerStore, stage: LedgerStage, incoming: LedgerInput | LedgerInputV2 | null | undefined): number {
  return appendEntriesDetailed(ledger, stage, incoming).added
}

/**
 * 合并两本台账（纯函数，不改入参）：按本序、先 a 后 b，逐本按 claimId 去重，同 claimId 保留首次（a 的版本）。
 */
export function mergeLedger(a: LedgerStore, b: LedgerStore): LedgerStore {
  const books = [...new Set([...ledgerBooksOf(a), ...ledgerBooksOf(b)])]
  const out = (books.some((x) => TYPED_LEDGER_BOOKS.includes(x as TypedLedgerBook)) ? createLedgerV2() : createLedger()) as LedgerStore
  for (const book of books) {
    const seen = new Set<string>()
    const dst: LedgerEntry[] = []
    for (const src of [a, b]) {
      for (const e of ((src as Partial<LedgerStoreV2> | null | undefined)?.[book] ?? [])) {
        if (!e || typeof e !== 'object') continue
        if (seen.has(e.claimId)) continue
        seen.add(e.claimId)
        dst.push(orderLedgerEntry(e))
      }
    }
    ;(out as Partial<LedgerStoreV2>)[book] = dst
  }
  return out
}

// ------------------------------------------------------------------ persistence

/** 台账目录：dir 末段已是 `ledger` 则原样用，否则 <dir>/ledger。 */
export function ledgerDirOf(dir: string): string {
  return basename(dir) === LEDGER_DIR_NAME ? dir : join(dir, LEDGER_DIR_NAME)
}

/** 台账文件路径：默认三本；传 `mode:'v2'` 时含四本 v2.0 强类型台账。 */
export function ledgerFilePaths(dir: string, mode: 'legacy' | 'v2' = 'legacy'): Partial<Record<LedgerBookV2, string>> {
  const d = ledgerDirOf(dir)
  const books: readonly LedgerBookV2[] = mode === 'v2' ? LEDGER_BOOKS_V2 : LEDGER_BOOKS
  const paths: Partial<Record<LedgerBookV2, string>> = {}
  for (const book of books) paths[book] = join(d, `${book}.json`)
  return paths
}

/**
 * 写盘：默认写三份旧台账（保持字节级兼容）；`mode:'v2'` 写旧三本 + 四本 v2.0 台账。
 * 写前校验字段齐备性；落盘前按 claimId 去重（保留首次）；确定性同输入逐字节相同。
 */
export function saveLedger(dir: string, ledger: LedgerStore, mode: 'legacy' | 'v2' = 'legacy'): Partial<Record<LedgerBookV2, string>> {
  const files = ledgerFilePaths(dir, mode)
  const books = Object.keys(files) as LedgerBookV2[]
  const ordered: Partial<Record<LedgerBookV2, LedgerEntry[]>> = {}
  for (const book of books) {
    const list = ((ledger as Partial<LedgerStoreV2> | null | undefined)?.[book] ?? []) as LedgerEntry[]
    const seen = new Set<string>()
    const dst: LedgerEntry[] = []
    for (let i = 0; i < list.length; i++) {
      const e = list[i] as LedgerEntry
      const missing = missingLedgerFields(e)
      if (missing.length > 0) {
        throw new BrError('LEDGER_ENTRY_INVALID', `ledger ${book}[${i}] missing/invalid fields: ${missing.join(', ')}`)
      }
      if (seen.has(e.claimId)) continue
      seen.add(e.claimId)
      dst.push(orderLedgerEntry(e))
    }
    ordered[book] = dst
  }
  for (const book of books) writeJson(files[book]!, ordered[book]!)
  return files
}

function entriesOfFile(raw: unknown, path: string): unknown[] {
  if (Array.isArray(raw)) return raw
  if (raw && typeof raw === 'object' && Array.isArray((raw as { entries?: unknown }).entries)) {
    return (raw as { entries: unknown[] }).entries
  }
  throw new BrError('LEDGER_CORRUPT', `ledger file shape invalid (expect LedgerEntry[]): ${path}`)
}

/** 读盘：默认三本；`mode:'v2'` 额外读四本强类型台账。缺文件 → 该本为空数组；损坏/形状不对/条目缺字段 → BrError('LEDGER_CORRUPT')。 */
export function loadLedger(dir: string, mode: 'legacy' | 'v2' = 'legacy'): LedgerStore {
  const paths = ledgerFilePaths(dir, mode)
  const books = Object.keys(paths) as LedgerBookV2[]
  const out = mode === 'v2' ? (createLedgerV2() as LedgerStore) : createLedger()
  for (const book of books) {
    const p = paths[book]!
    if (!existsSync(p)) continue
    let raw: unknown
    try {
      raw = readJson(p)
    } catch (e) {
      throw new BrError('LEDGER_CORRUPT', `ledger file is not valid JSON: ${p}: ${errMsg(e)}`)
    }
    const list = entriesOfFile(raw, p)
    const seen = new Set<string>()
    const dst: LedgerEntry[] = []
    for (let i = 0; i < list.length; i++) {
      const e = list[i] as LedgerEntry
      const missing = missingLedgerFields(e)
      if (missing.length > 0) {
        throw new BrError('LEDGER_CORRUPT', `ledger ${book}[${i}] in ${p} missing/invalid fields: ${missing.join(', ')}`)
      }
      if (seen.has(e.claimId)) continue
      seen.add(e.claimId)
      dst.push(orderLedgerEntry(e))
    }
    ;(out as Partial<LedgerStoreV2>)[book] = dst
  }
  return out
}

// ------------------------------------------------------------------ lookup / cross-chapter

/**
 * 在台账中按术语查找条目：与 `normalized`（缺省 text）或 `text` 经 cmpKey（NFKC + 空白折叠）比较相等即命中。
 * 顺序：terms → claims → crossRefs（传 book 可限定）；返回首条命中，无命中返回 undefined。
 */
export function findTerm(ledger: LedgerStore, text: string, book?: LedgerBookV2): LedgerEntry | undefined {
  if (!ledger || typeof text !== 'string') return undefined
  const key = cmpKey(text)
  if (!key) return undefined
  const books: readonly LedgerBookV2[] = book ? [book] : ledgerBooksOf(ledger)
  for (const b of books) {
    for (const e of ((ledger as Partial<LedgerStoreV2>)[b] ?? [])) {
      if (!e || typeof e !== 'object') continue
      if (typeof e.normalized === 'string' && cmpKey(e.normalized) === key) return e
      if (typeof e.text === 'string' && cmpKey(e.text) === key) return e
    }
  }
  return undefined
}

interface RankedAnchor extends MismatchAnchor {
  rank: number
  order: number
  /** 比对取值（条目 value 原文；缺省用 text 原文 slice）。 */
  value: string
  /** 条目显式标了 noCrossChapter（纯职称称谓桶：只在同为纯职称称谓的锚点间互比）。 */
  noCrossChapter: boolean
}

/** 取值比对键：NFKC + 去全部空白（「3 页」与「3页」视为同值，不误报）。 */
export function mismatchValueKey(v: string): string {
  return cmpKey(String(v ?? '')).replace(/\s+/g, '')
}

/**
 * 跨章机械比对（纯函数，确定性）：
 *  - 分组键 = 台账本 × 条目 kind × cmpKey(条目 normalized ?? text)（同名键：术语 / 数字 / 日期 / 人名）。
 *  - 每条条目取其锚点（blockId+charStart+charEnd；只给 blockId 则视作整块）及 occurrences[] 的全部锚点；
 *    锚点在 bm 中找不到块或区间非法 → 忽略该锚点。
 *  - 每个锚点的「取值」= 条目 value（若有）否则 bm 中该区间的实际原文 block.text.slice(charStart, charEnd)；
 *    取值比对键 = mismatchValueKey（NFKC + 去全部空白）——「3 页」与「3页」同值不报。
 *  - 分桶比对：`noCrossChapter: true` 的锚点（claims 分册 P5 纯职称称谓「张三教授」）自成一桶、只与同为 P5 的
 *    称谓互比；其余锚点一桶，取值 = `entry.value ?? bm slice`（terms 本 ch01 有 value、ch02 无 value 时照常比）。
 *  - 每章取首个锚点（按章序、块序、charStart）作代表；各章代表取值不同 → 以首个章的代表为 a，
 *    逐个与后续取值不同的章代表 b 组成一对（每对一条 CrossChapterMismatch）。同章内的不同取值不算跨章。
 *  - term = 该组首个条目的 normalized（缺省 text）；a.text / b.text 恒为 bm 原文 slice。
 * 供 mechanical/checkers/crosschapter.ts 直接消费。
 */
export function crossChapterMismatches(ledger: LedgerStore, bm: BookMap): CrossChapterMismatch[] {
  if (!ledger || !bm) return []
  const blocks = new Map<string, BookBlock>()
  const blockOrder = new Map<string, number>()
  const allBlocks = Array.isArray(bm.blocks) ? bm.blocks : []
  for (let i = 0; i < allBlocks.length; i++) {
    const b = allBlocks[i]!
    if (!b || typeof b.blockId !== 'string') continue
    blocks.set(b.blockId, b)
    blockOrder.set(b.blockId, i)
  }
  const chapterRank = new Map<string, number>()
  const chapters = Array.isArray(bm.chapters) ? bm.chapters : []
  for (let i = 0; i < chapters.length; i++) {
    const c = chapters[i]!
    if (c && typeof c.chapterId === 'string' && !chapterRank.has(c.chapterId)) chapterRank.set(c.chapterId, i)
  }
  const fallbackRank = chapters.length

  interface Group {
    term: string
    kind: LedgerKind
    anchors: Map<string, RankedAnchor>
  }

  const out: CrossChapterMismatch[] = []

  for (const book of ledgerBooksOf(ledger)) {
    const entries = (ledger as Partial<LedgerStoreV2>)?.[book] ?? []
    const groups = new Map<string, Group>()

    for (const e of entries) {
      if (!e || typeof e !== 'object') continue
      const kind: LedgerKind = e.kind === 'mechanical' ? 'mechanical' : 'interpretive'
      const term = typeof e.normalized === 'string' && e.normalized.trim().length > 0 ? e.normalized : e.text
      const key = typeof term === 'string' ? cmpKey(term) : ''
      if (!key) continue
      const gkey = `${book}\u0000${kind}\u0000${key}`
      let g = groups.get(gkey)
      if (!g) {
        g = { term, kind, anchors: new Map() }
        groups.set(gkey, g)
      }
      const cand: { blockId: string; charStart?: number; charEnd?: number }[] = []
      if (typeof e.blockId === 'string' && e.blockId.length > 0) {
        cand.push({ blockId: e.blockId, charStart: e.charStart, charEnd: e.charEnd })
      }
      for (const o of e.occurrences ?? []) {
        if (o && typeof o.blockId === 'string' && o.blockId.length > 0) {
          cand.push({ blockId: o.blockId, charStart: o.charStart, charEnd: o.charEnd })
        }
      }
      for (const c of cand) {
        const b = blocks.get(c.blockId)
        if (!b) continue
        const start = c.charStart === undefined ? 0 : c.charStart
        const end = c.charEnd === undefined ? b.text.length : c.charEnd
        if (
          !Number.isInteger(start) ||
          !Number.isInteger(end) ||
          start < 0 ||
          end > b.text.length ||
          end <= start
        ) {
          continue
        }
        const slice0 = b.text.slice(start, end)
        const value0 = typeof e.value === 'string' && e.value.length > 0 ? e.value : slice0
        const aid = `${c.blockId}:${start}:${end}\u0000${value0}`
        if (g.anchors.has(aid)) continue
        const chapterId = b.chapterId
        const rank = chapterRank.has(chapterId) ? chapterRank.get(chapterId)! : fallbackRank
        const order = (blockOrder.get(c.blockId) ?? Number.MAX_SAFE_INTEGER) * 1e6 + start
        const slice = b.text.slice(start, end)
        const value = typeof e.value === 'string' && e.value.length > 0 ? e.value : slice
        g.anchors.set(aid, {
          blockId: c.blockId,
          charStart: start,
          charEnd: end,
          text: slice,
          chapterId,
          rank,
          order,
          value,
          noCrossChapter: e.noCrossChapter === true,
        })
      }
    }

    for (const g of groups.values()) {
      // 取值可比性（分桶）：
      //  桶 A（普通锚点，entry.value ?? bm slice）：术语 / 数字 / 日期 / 带机构或不带机构的职务声明（P1–P4）；
      //  桶 B（noCrossChapter=true，纯职称称谓 P5「张三教授指出」，无 value → slice）：
      //      只与同为 P5 的称谓互比，不参与和桶 A 的比对（「张三教授」不能与「张三，复旦大学教授」互比）。
      // 两桶各自按章取代表比对；桶内 < 2 个章代表 → 不出。terms 本 ch01 有 value、ch02 无 value 时仍照常比 slice。
      const all = [...g.anchors.values()]
      const buckets = [all.filter((a) => !a.noCrossChapter), all.filter((a) => a.noCrossChapter)]
      for (const bucket of buckets) {
        const sorted = bucket.sort(
          (x, y) =>
            x.rank - y.rank ||
            x.order - y.order ||
            x.charStart - y.charStart ||
            x.charEnd - y.charEnd ||
            (x.blockId < y.blockId ? -1 : x.blockId > y.blockId ? 1 : 0),
        )
        // 每章取首个锚点为代表（sorted 已按章序+块序+偏移排序）
        const reps: RankedAnchor[] = []
        const seenChapter = new Set<string>()
        for (const a of sorted) {
          if (seenChapter.has(a.chapterId)) continue
          seenChapter.add(a.chapterId)
          reps.push(a)
        }
        if (reps.length < 2) continue
        const base = reps[0]!
        const baseValue = mismatchValueKey(base.value)
        for (let i = 1; i < reps.length; i++) {
          const r = reps[i]!
          if (mismatchValueKey(r.value) === baseValue) continue
          out.push({
            term: g.term,
            a: { blockId: base.blockId, charStart: base.charStart, charEnd: base.charEnd, text: base.text, chapterId: base.chapterId },
            b: { blockId: r.blockId, charStart: r.charStart, charEnd: r.charEnd, text: r.text, chapterId: r.chapterId },
            kind: g.kind,
            book,
          })
        }
      }
    }
  }

  return out
}
