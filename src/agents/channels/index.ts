/**
 * src/agents/channels/index.ts —— S6 全书 9 通道（C1..C9）（B3-02；docs/CONTRACTS.md §6；v1.7 §6 S6）。
 *
 * 通道清单（与 src/agents/prompts/channels/c1..c9.md 一一对应，CHANNEL_NAMES 见 prompts.ts）：
 *   C1 结构、C2 跨章一致、C3 论证链、C4 概念、C5 引文、C6 事实、C7 证据、C8 作者问题、C9 图表数据。
 *
 * 调用账（v1.7 §3 调用清单表「S6 全书通道 C1–C9（C1、C2 各正逆双序）→ 9 + 2 = 11」）：
 *   - 每通道 1 次 `TASK: CHANNEL`（renderPrompt('C1'..'C9')，模板自动注入 {{channel}}='C1'..'C9'）；
 *   - C1、C2 各跑**正序 + 逆序**两次（direction = '正序' / '逆序'），并集去重 → 合计 11 次；
 *   - 通道失败：重试 1 次；仍失败 → 记 `failed[]`（不抛），`calls` 仍计入这 2 次尝试。
 *   `runAllChannels` 的 `calls` = 11（无故障时）；`baseCalls` 由 run-review 以 `calls - retries` 统计。
 *
 * 输入 ctx（task-32 的 ctx 形状）：
 *   { bookCard; chapterCards; ledger; citationAudit?; mechanicalFindings? }
 *   - `bookContext`（模板 {{bookContext}}）= 书卡 + 目录 + 各章章卡 + 各章正文（逐块原文，可回定位的 verbatim）；
 *   - C2 另给 {{ledgerText}}（三本台账摘要，按 claimId 可追溯）；
 *   - C5 另给 {{citationAudit}}（引文审计摘要 JSON）；
 *   - C9 的「机械结果文本」并入 bookContext 的【机械层命中】段。
 *
 * 候选：与 VERIFIER 同一套归一（clampTriage/clampSeverity/clampConfidence/evidence），并回定位：
 *   先 candidate.blockId 的块，再全书块（按 bookmap 顺序）逐个 resolveQuote → 失败丢弃 + warnings + unanchored[]。
 *   `path` = `channel:<C1..C9>`；`channel` = 'C1'..'C9'；C2 的 `secondQuote`/`secondBlockId` 回定位成功后
 *   写进 `basis.secondAnchor = { blockId, exact }`（并留在 evidence 里一条“另一处原文”）。
 *
 * 运行时：Node 24 原生 TS（仅可擦除语法），只用 node:* 与仓内相对导入（带 .ts）。
 */
import type { BookMap, ModelCandidate } from '../../contracts.ts'
import type { LlmClient } from '../../llm/index.ts'
import { isAuthError } from '../../llm/index.ts'
import type { CitationAudit, MechFinding } from '../../mechanical/types.ts'
import type { DatabaseSync } from 'node:sqlite'
import { ftsMatch } from '../../pack/index-sqlite.ts'
import type { LedgerStore, LedgerEntry } from '../../structure/ledger.ts'
import { TYPED_LEDGER_BOOKS, TYPED_LEDGER_LABELS } from '../../structure/ledger.ts'
import type { Window } from '../windows.ts'
import { errMsg } from '../../util/errors.ts'
import { logger } from '../../util/logger.ts'
import { CHANNEL_NAMES, CHANNEL_TASKS, renderPromptSegments } from '../prompts.ts'
import type { ChannelTask } from '../prompts.ts'
import { prefixFirstMessages } from '../../llm/index.ts'
import type { BookCard, ChapterCard } from '../cards.ts'
import { anchorQuote, candidateFromRaw, isRecord, strOf } from '../verifier.ts'

export { CHANNEL_TASKS, CHANNEL_NAMES }
export type { ChannelTask }

export interface ChannelContext {
  bookCard: BookCard
  chapterCards: Record<string, ChapterCard>
  ledger: LedgerStore
  citationAudit?: CitationAudit
  mechanicalFindings?: MechFinding[]
}

export interface ChannelOptions {
  /** 采样温度（默认 0：通道是全书通读，要稳定） */
  temperature?: number
  /** 只跑这些通道（缺省 = 全部 9 个） */
  only?: readonly string[]
  /**
   * bookContext 输入上限（默认 0 = 32k 微摘要模式；显式 number = 大上下文直读全书）。
   * v2.0：0 不再回退 60,000 硬截断。
   */
  maxBookChars?: number
  /** 微摘要模式目标预算（默认 32,000；由 opts.maxBookChars 显式 >0 时忽略）。 */
  microSummaryChars?: number
  /** 内存 FTS 索引（src/pack/index-sqlite.ts openIndexSqlite/buildIndexSqlite）；提供时按通道关键词精准调块。 */
  ftsDb?: DatabaseSync
  /** FTS 每章最多调回的原块数（默认 3）；映射 ftsMatch → entryId → bm.blocks[].blockId。 */
  ftsTopKPerChapter?: number
  /** FTS 查询串可由调用方按通道覆盖；缺省使用 C1..C9 固定关键词表。 */
  ftsQueryForChannel?: (channel: string) => string
  /** 失败重试次数（默认 1） */
  maxRetries?: number
  /** B-7：编辑额外要求（由 userPromptSection 格式化，追加到 dynamicTask 保持 Prefix-First） */
  userPrompt?: string
}

export interface ChannelRunResult {
  /** 该通道的成功候选（已回定位） */
  candidates: ModelCandidate[]
  /** 实际发出的逻辑调用数（含重试与正逆两向） */
  calls: number
  /** 其中重试次数 */
  retries: number
  warnings: string[]
  /** 回定位失败而丢弃的候选（形状完整） */
  unanchored: ModelCandidate[]
  /** true = 该通道两次都失败（进 failed[]） */
  failed: boolean
}

export interface AllChannelsResult {
  candidates: ModelCandidate[]
  /** 实际发出的逻辑调用数（无故障 = 11 = 9 通道 + C1/C2 各多 1 次） */
  calls: number
  retries: number
  /** 两次都失败的通道（如 ['C5']） */
  failed: string[]
  warnings: string[]
  unanchored: ModelCandidate[]
  /** 每通道明细（便于审计 / 测试） */
  perChannel?: { channel: string; calls: number; retries: number; candidates: number; failed: boolean }[]
}

// ---------------------------------------------------------------- bookContext

/**
 * 章正文（逐块原文，非 excluded）。
 * - `limit=0`：直读全书（v2.0 大上下文档，无 60,000 硬截断，每章完整原文）。
 * - `limit>0`：确定性按章均分预算，且对每章分别截取，保留章首（仅用于旧兼容路径；主入口默认走微摘要）。
 */
function chapterBody(bm: BookMap, chapterId: string, limit: number): string {
  const ch = (bm.chapters ?? []).find((c) => c && c.chapterId === chapterId)
  if (!ch) return ''
  const byId = new Map<string, string>()
  for (const b of bm.blocks ?? []) if (b && typeof b.blockId === 'string') byId.set(b.blockId, typeof b.text === 'string' ? b.text : '')
  const parts: string[] = []
  let n = 0
  for (const id of ch.blockIds ?? []) {
    const t = byId.get(id) ?? ''
    if (t.length === 0) continue
    const piece = `〔${id}〕${t}`
    if (limit > 0 && n + piece.length > limit) {
      const left = Math.max(0, limit - n)
      if (left > 0) parts.push(piece.slice(0, left))
      break
    }
    parts.push(piece)
    n += piece.length + 1
  }
  return parts.join('\n')
}

function bookCardText(bc: BookCard | undefined): string {
  if (!bc) return '（无书卡）'
  const bits: string[] = []
  if (bc.title) bits.push(`书名：${bc.title}`)
  if (bc.genre) bits.push(`体裁：${bc.genre}`)
  if (bc.thesis) bits.push(`主旨：${bc.thesis}`)
  if (bc.summary) bits.push(`摘要：${bc.summary}`)
  if (Array.isArray(bc.structure) && bc.structure.length > 0) bits.push(`结构：${bc.structure.join('；')}`)
  if (Array.isArray(bc.keyTerms) && bc.keyTerms.length > 0) bits.push(`术语：${bc.keyTerms.join('、')}`)
  return bits.join('\n') || '（书卡为空）'
}

function chapterCardText(cc: ChapterCard | undefined): string {
  if (!cc) return ''
  const bits: string[] = []
  if (cc.title) bits.push(`标题：${cc.title}`)
  if (cc.summary) bits.push(`摘要：${cc.summary}`)
  if (Array.isArray(cc.keyClaims) && cc.keyClaims.length > 0) bits.push(`要点：${cc.keyClaims.join('；')}`)
  if (Array.isArray(cc.structure) && cc.structure.length > 0) bits.push(`小节：${cc.structure.join('；')}`)
  if (cc.notes) bits.push(`备注：${cc.notes}`)
  return bits.join('\n')
}

/** 取每章首部确定性摘要（标题 / 章卡要点 / 章内正文块开头），不调用 LLM，覆盖 100% 章节。
 *
 *  v2.0 §3.4.1 修复（latechapter 0/16 根因）：「章首」此前取**第一个非空块**，在 docx/md 书里
 *  第一个块就是 `heading` 标题块（正文一个字都不进 prompt）。现在**跳过 heading / header / footer**，
 *  取章内前 `BODY_BLOCKS_IN_MICRO` 个正文块各前 `BODY_CHARS_PER_BLOCK` 字，保证每章正文都有代表内容。
 */
export function chapterMicroSummary(bm: BookMap, ctx: ChannelContext, chapterId: string, maxChars = 360): string {
  const cap = Math.max(1, Math.floor(maxChars))
  const ch = (bm.chapters ?? []).find((c) => c && c.chapterId === chapterId)
  const bits: string[] = []
  if (ch?.title) bits.push(`标题：${ch.title}`)
  const card = ctx.chapterCards?.[chapterId]
  if (card?.summary) bits.push(`章卡摘要：${card.summary}`)
  if (Array.isArray(card?.keyClaims) && card.keyClaims.length > 0) bits.push(`要点：${card.keyClaims.slice(0, 5).join('；')}`)
  const byId = new Map<string, { text: string; type: string }>()
  for (const b of bm.blocks ?? []) {
    if (b && typeof b.blockId === 'string') {
      byId.set(b.blockId, { text: typeof b.text === 'string' ? b.text : '', type: String((b as { type?: unknown }).type ?? '') })
    }
  }
  // 跳过版式块（标题 / 页眉页脚），取章内前若干**正文**块；正文块不存在时回退到首个非空块（兼容只有标题的短章）
  const SKIP = new Set(['heading', 'header', 'footer'])
  const bodyBlocks: string[] = []
  let fallbackFirst = ''
  for (const id of ch?.blockIds ?? []) {
    const b = byId.get(id)
    if (!b) continue
    const t = b.text.trim()
    if (t.length === 0) continue
    if (!fallbackFirst) fallbackFirst = t
    if (SKIP.has(b.type)) continue
    bodyBlocks.push(t.replace(/\s+/g, ' '))
    if (bodyBlocks.length >= BODY_BLOCKS_IN_MICRO) break
  }
  const picked = bodyBlocks.length > 0 ? bodyBlocks : (fallbackFirst ? [fallbackFirst.replace(/\s+/g, ' ')] : [])
  for (const t of picked) bits.push(`章首：${t.slice(0, BODY_CHARS_PER_BLOCK)}`)
  const text = bits.join('\n')
  return text.length <= cap ? text : `${text.slice(0, Math.max(0, cap - 1))}…`
}

/** 微摘要里每章取几个正文块、每块取多少字（合计 ≤ 360 字符预算）。 */
export const BODY_BLOCKS_IN_MICRO = 2
export const BODY_CHARS_PER_BLOCK = 150

/** 四本强类型台账（v2.0 §3.4）正文摘要；未启用时为空串。 */
export function typedLedgerTextOf(ledger: LedgerStore | undefined, maxLinesPerBook = 40): string {
  if (!ledger) return ''
  const hasTyped = TYPED_LEDGER_BOOKS.some((book) => Array.isArray((ledger as Partial<LedgerStore>)[book]))
  if (!hasTyped) return ''
  const lines: string[] = []
  for (const book of TYPED_LEDGER_BOOKS) {
    const arr = (ledger as Partial<LedgerStore>)[book] ?? []
    lines.push(`## ${book}（${TYPED_LEDGER_LABELS[book]}；${arr.length} 条）`)
    for (const e of (arr as LedgerEntry[]).slice(0, Math.max(0, maxLinesPerBook))) {
      const at = e.blockId ? ` @${e.blockId}${e.charStart !== undefined ? `:${e.charStart}-${e.charEnd ?? ''}` : ''}` : ''
      lines.push(`- [${e.claimId}] ${e.kind}/${e.stage} ${e.text}${e.value ? ` ⇒ ${e.value}` : ''}${e.note ? `（${e.note}）` : ''}${at}`)
    }
  }
  return lines.join('\n')
}

/** C1..C9 默认 FTS 关键词（v2.0 S6 精准调块）；可由 opts.ftsQueryForChannel 覆盖。 */
export const CHANNEL_FTS_QUERIES: Readonly<Record<string, string>> = {
  C1: '"结构" OR "章节" OR "小节" OR "标题"',
  C2: '"一致" OR "矛盾" OR "术语" OR "数值"',
  C3: '"论证" OR "因果" OR "因此" OR "结论"',
  C4: '"概念" OR "定义" OR "术语" OR "解释"',
  C5: '"引文" OR "引用" OR "文献" OR "出处" OR "作者" OR "题录" OR "页码"',
  C6: '"数据" OR "年份" OR "数字" OR "事实" OR "样本" OR "模型" OR "拟合"',
  C7: '"证据" OR "样本" OR "实验" OR "方法" OR "方差" OR "检验" OR "显著" OR "统计"',
  C8: '"问题" OR "争议" OR "局限" OR "不足" OR "备注" OR "修订"',
  C9: '"表格" OR "图" OR "公式" OR "变量" OR "单位" OR "坐标轴" OR "图题"',
}

/** 确定性切片：按码点截断，避免半个代理对。 */
function cpSliceText(s: string, n: number): string {
  return [...s].slice(0, Math.max(0, n)).join('')
}

/** 从 FTS 命中 entryId 反查 bm blockId；命中 entryId 本身是 blockId 时直接使用。 */
/** 把 `CHANNEL_FTS_QUERIES` 的 FTS5 语法查询（如 `"表格" OR "图" OR "公式"`）拆成若干词组。
 *  注：`ftsMatch` 会把查询当作**字面短语**（`"…"`），整串送进去必然 0 命中 —— 必须先拆 OR 再逐词查、取并集。 */
function splitChannelFtsTerms(query: string): string[] {
  const parts = query.split(/\s+OR\s+/i).map((x) => x.trim().replace(/^"|"$/g, '')).filter((x) => x.length > 0)
  return parts.length > 0 ? parts : [query.trim()]
}

function resolveFtsBlockIds(db: DatabaseSync, query: string, bm: BookMap, topK: number): string[] {
  if (!query || topK <= 0) return []
  let ids: string[] = []
  try {
    const terms = splitChannelFtsTerms(query)
    const seenIds = new Set<string>()
    for (const t of terms) {
      const got = ftsMatchFromDb(db, t) ?? []
      for (const id of got) if (!seenIds.has(id)) { seenIds.add(id); ids.push(id) }
    }
  } catch {
    return []
  }
  const known = new Map<string, string>()
  for (const b of bm.blocks ?? []) {
    if (b && typeof b.blockId === 'string') known.set(b.blockId, b.blockId)
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const id of ids) {
    const bid = known.get(id) ?? (known.has(id.replace(/^block:/, '')) ? id.replace(/^block:/, '') : id)
    if (!known.has(bid) || seen.has(bid)) continue
    seen.add(bid)
    out.push(bid)
    if (out.length >= topK) break
  }
  return out
}

/** FTS 查询（默认直接用 pack/index-sqlite.ts 的 ftsMatch；测试可注入自定义实现）。 */
let ftsMatchFn: ((db: DatabaseSync, query: string) => string[] | null | undefined) | null = null
function ftsMatchFromDb(db: DatabaseSync, query: string): string[] {
  const custom = ftsMatchFn?.(db, query)
  if (Array.isArray(custom)) return custom
  return ftsMatch(db, query)
}

export function registerChannelFtsMatch(fn: ((db: DatabaseSync, query: string) => string[] | null | undefined) | null): void {
  ftsMatchFn = typeof fn === 'function' ? fn : null
}

/** ±600 字只读光环：按 window.startOffsetInChapter 取前后各 600 字，返回可定位片段。 */
export function expandWindowHalo(
  bm: BookMap,
  win: Window,
  radius = 600,
): { before: { blockId: string; text: string }[]; after: { blockId: string; text: string }[] } {
  const r = Math.max(0, Math.floor(radius))
  const empty: { before: { blockId: string; text: string }[]; after: { blockId: string; text: string }[] } = { before: [], after: [] }
  if (!bm || !win || r === 0) return empty
  const ch = (bm.chapters ?? []).find((c) => c && c.chapterId === win.chapterId)
  if (!ch) return empty
  const flat: { blockId: string; text: string; start: number; end: number }[] = []
  for (const id of ch.blockIds ?? []) {
    const b = (bm.blocks ?? []).find((x) => x && x.blockId === id)
    if (!b || typeof b.text !== 'string' || b.excluded) continue
    const start = flat.length === 0 ? 0 : flat[flat.length - 1]!.end + 1
    flat.push({ blockId: b.blockId, text: b.text, start, end: start + b.text.length })
  }
  const winStart = Math.max(0, Math.floor(win.startOffsetInChapter ?? 0))
  const winEnd = winStart + Math.max(0, Math.floor(win.charCount ?? win.text?.length ?? 0))
  const beforeRemaining = { n: r }
  const afterRemaining = { n: r }
  const before: { blockId: string; text: string }[] = []
  const after: { blockId: string; text: string }[] = []
  for (const seg of flat) {
    if (seg.end <= winStart) {
      const lo = Math.max(0, seg.end - Math.min(beforeRemaining.n, seg.text.length))
      const text = seg.text.slice(lo)
      if (text) {
        before.push({ blockId: seg.blockId, text })
        beforeRemaining.n -= text.length
      }
    } else if (seg.start >= winEnd) {
      const hi = Math.min(seg.text.length, afterRemaining.n)
      const text = seg.text.slice(0, hi)
      if (text) {
        after.push({ blockId: seg.blockId, text })
        afterRemaining.n -= text.length
      }
    } else {
      // 跨窗边界块：只取窗外那一段，并计入 ±600 总预算
      if (seg.start < winStart) {
        const start = Math.max(0, winStart - seg.start - Math.min(beforeRemaining.n, winStart - seg.start))
        const text = seg.text.slice(start, Math.min(seg.text.length, winStart - seg.start))
        if (text) {
          before.push({ blockId: seg.blockId, text })
          beforeRemaining.n -= text.length
        }
      }
      if (seg.end > winEnd) {
        const off = Math.max(0, winEnd - seg.start)
        const hi = Math.min(seg.text.length, off + Math.min(afterRemaining.n, seg.text.length - off))
        const text = seg.text.slice(off, hi)
        if (text) {
          after.push({ blockId: seg.blockId, text })
          afterRemaining.n -= text.length
        }
      }
    }
    if (beforeRemaining.n <= 0 && afterRemaining.n <= 0) break
  }
  return { before, after }
}

function microHead(bm: BookMap, ctx: ChannelContext, opts: ChannelOptions): string {
  const chapters = (bm.chapters ?? []).slice()
  const head: string[] = []
  head.push('## 书卡', bookCardText(ctx.bookCard))
  head.push('## 目录（100% 覆盖）')
  head.push(chapters.map((c) => `${c.chapterId} ${c.title}（${c.charCount} 字）`).join('\n') || '（无章节）')
  head.push('## 四本强类型台账', typedLedgerTextOf(ctx.ledger))
  const cardBlocks: string[] = []
  for (const c of chapters) {
    const t = chapterCardText(ctx.chapterCards?.[c.chapterId])
    if (t) cardBlocks.push(`### ${c.chapterId}\n${t}`)
  }
  if (cardBlocks.length > 0) head.push('## 章卡', cardBlocks.join('\n'))
  return head.join('\n\n')
}

/** 组装 {{bookContext}}：书卡 → 目录 → 章卡 → 章正文（逐块 verbatim）→ 机械层命中（C9 用）。 */
export function buildBookContext(bm: BookMap, ctx: ChannelContext, maxChars = 0, opts: ChannelOptions = {}): string {
  const chapters = (bm.chapters ?? []).slice()
  if (maxChars === 0) {
    // v2.0 默认：32k 微摘要 + 四本台账 + FTS 精准调块；100% 章节覆盖，无 60,000 字前部盲截。
    const cap = Math.max(1, Math.floor(opts.microSummaryChars ?? 32000))
    let text = microHead(bm, ctx, opts)
    text += '\n\n## 全书微摘要（确定性，100% 章节覆盖）'
    const summaries: string[] = []
    for (const c of chapters) {
      let s = `### ${c.chapterId} ${c.title}\n${chapterMicroSummary(bm, ctx, c.chapterId)}`
      if (opts.ftsDb) {
        const q = opts.ftsQueryForChannel?.(channelOf(opts)) ?? CHANNEL_FTS_QUERIES[channelOf(opts)] ?? '术语 数据'
        const chapterBlockIds = new Set(c.blockIds ?? [])
        const allIds = resolveFtsBlockIds(opts.ftsDb, q, bm, Math.max(0, Math.floor((opts.ftsTopKPerChapter ?? 3) * 10)))
        const ids = allIds.filter((id) => chapterBlockIds.has(id)).slice(0, Math.max(0, Math.floor(opts.ftsTopKPerChapter ?? 3)))
        const byId = new Map<string, string>()
        for (const b of bm.blocks ?? []) if (b && typeof b.blockId === 'string') byId.set(b.blockId, typeof b.text === 'string' ? b.text : '')
        const hits = ids.map((id) => `〔${id}〕${cpSliceText(byId.get(id) ?? '', 600)}`)
        if (hits.length > 0) s += `\n关联原块（FTS）：\n${hits.join('\n')}`
      }
      summaries.push(s)
    }
    text += `\n${summaries.join('\n')}`
    text = cpSliceText(text, cap)
    return appendMechanicalFindings(text, ctx.mechanicalFindings)
  }

  // 大上下文显式 number：直读全书（章正文完整 verbatim，无按章截断）。
  const head: string[] = []
  head.push('## 书卡', bookCardText(ctx.bookCard))
  head.push('## 目录')
  head.push(chapters.map((c) => `${c.chapterId} ${c.title}（${c.charCount} 字）`).join('\n') || '（无章节）')
  const cardBlocks: string[] = []
  for (const c of chapters) {
    const t = chapterCardText(ctx.chapterCards?.[c.chapterId])
    if (t) cardBlocks.push(`### ${c.chapterId}\n${t}`)
  }
  if (cardBlocks.length > 0) head.push('## 章卡', cardBlocks.join('\n'))
  let text = head.join('\n\n')
  const body: string[] = []
  for (const c of chapters) {
    const cb = chapterBody(bm, c.chapterId, 0)
    if (cb) body.push(`### ${c.chapterId} ${c.title}\n${cb}`)
  }
  if (body.length > 0) text += `\n\n## 章正文（逐块，〔blockId〕前缀；大上下文完整直读）\n${body.join('\n')}`
  return appendMechanicalFindings(text, ctx.mechanicalFindings)
}

function channelOf(opts: ChannelOptions): string {
  return typeof (opts as ChannelOptions & { channel?: string }).channel === 'string'
    ? (opts as ChannelOptions & { channel?: string }).channel!
    : 'C2'
}

function appendMechanicalFindings(text: string, mf: MechFinding[] | undefined): string {
  const findings = mf ?? []
  if (findings.length === 0) return text
  const lines = findings.map((f) => `- ${f.blockId} [${f.checkerId}/${f.ruleId ?? ''}] ${f.message}｜原：${f.old}${f.newText ? ` → ${f.newText}` : ''}`)
  return `${text}\n\n## 机械层命中（只读参照）\n${lines.join('\n')}`
}

/** 台账摘要（C2 的 {{ledgerText}}）：三本各列前若干条，带 claimId / 锚点；四本启用时并列追加。 */
export function ledgerTextOf(ledger: LedgerStore | undefined, maxLines = 200): string {
  if (!ledger) return '（无台账）'
  const lines: string[] = []
  for (const book of ['terms', 'claims', 'crossRefs'] as const) {
    const arr = Array.isArray(ledger[book]) ? ledger[book] : []
    lines.push(`## ${book}（${arr.length} 条）`)
    for (const e of arr.slice(0, maxLines)) {
      const at = e.blockId ? ` @${e.blockId}${e.charStart !== undefined ? `:${e.charStart}-${e.charEnd}` : ''}` : ''
      lines.push(`- [${e.claimId}] ${e.kind}/${e.stage} ${e.text}${e.value ? ` ⇒ ${e.value}` : ''}${at}`)
    }
  }
  const typed = typedLedgerTextOf(ledger, Math.max(1, Math.floor(maxLines / 4)))
  if (typed) lines.push(typed)
  return lines.join('\n')
}

/** 引文审计摘要（C5 的 {{citationAudit}}）。 */
export function citationAuditText(audit: CitationAudit | undefined): string {
  if (!audit) return '（无引文审计）'
  const brief = {
    entries: Array.isArray(audit.entries) ? audit.entries.slice(0, 60) : [],
    citedIds: audit.citedIds ?? [],
    missingRefs: audit.missingRefs ?? [],
    uncited: audit.uncited ?? [],
    duplicates: audit.duplicates ?? [],
    selfCitationRatio: audit.selfCitationRatio ?? 0,
    selfCitationFlag: audit.selfCitationFlag ?? false,
  }
  return JSON.stringify(brief)
}

// ---------------------------------------------------------------- 单通道

/** 正/逆序的章序列。正序 = 章 1..N（原文顺序）；逆序 = 章 N..1。 */
function orderChapters(bm: BookMap, direction: '正序' | '逆序', maxChars: number, ctx: ChannelContext): string {
  const chapters = (bm.chapters ?? []).slice()
  if (direction === '逆序') chapters.reverse()
  const head = [`## 书卡`, bookCardText(ctx.bookCard), '', '## 目录（' + direction + '）']
  head.push(chapters.map((c) => `${c.chapterId} ${c.title}（${c.charCount} 字）`).join('\n'))
  const cards: string[] = []
  for (const c of chapters) {
    const t = chapterCardText(ctx.chapterCards?.[c.chapterId])
    if (t) cards.push(`### ${c.chapterId}\n${t}`)
  }
  if (cards.length > 0) head.push('', '## 章卡', cards.join('\n'))
  let text = head.join('\n')
  if (maxChars === 0) {
    // C1/C2 微摘要模式：与 buildBookContext 同一套 100% 覆盖视图，按方向重排摘要。
    text += '\n\n## 全书微摘要（确定性，100% 章节覆盖）\n'
    text += chapters.map((c) => `### ${c.chapterId} ${c.title}\n${chapterMicroSummary(bm, ctx, c.chapterId)}`).join('\n')
    text += `\n\n${typedLedgerTextOf(ctx.ledger)}`
    return text
  }
  // 大上下文显式 number：逐章完整直读。
  const body: string[] = []
  for (const c of chapters) {
    const b = chapterBody(bm, c.chapterId, 0)
    if (b) body.push(`### ${c.chapterId} ${c.title}\n${b}`)
  }
  if (body.length > 0) text += `\n\n## 章正文（逐块，〔blockId〕前缀）\n${body.join('\n')}`
  return text
}

/** 全书块 id（按 bm.blocks 顺序）——通道候选回定位的搜索域。 */
function allBlockIds(bm: BookMap): string[] {
  return (bm.blocks ?? []).filter((b) => b && typeof b.blockId === 'string').map((b) => b.blockId)
}

function channelNorm(n: string): string {
  const s = String(n ?? '').trim().toUpperCase()
  return s.startsWith('C') && s.length <= 3 ? s : s
}

const BIDIRECTIONAL: ReadonlySet<string> = new Set(['C1', 'C2'])

/**
 * 单通道的完整结果（含 calls / retries / warnings / unanchored / failed）。
 * 正常 1 次调用；C1/C2 为 2 次（正序 + 逆序，并集去重）。
 */
export async function runChannelDetailed(
  n: ChannelTask | string,
  llm: LlmClient,
  bm: BookMap,
  ctx: ChannelContext,
  opts: ChannelOptions = {},
): Promise<ChannelRunResult> {
  const channel = channelNorm(n) as ChannelTask
  const maxRetries = typeof opts.maxRetries === 'number' && opts.maxRetries >= 0 ? Math.floor(opts.maxRetries) : 1
  const maxChars = typeof opts.maxBookChars === 'number' && opts.maxBookChars > 0 ? Math.floor(opts.maxBookChars) : 0
  const temperature = typeof opts.temperature === 'number' ? opts.temperature : 0
  const warnings: string[] = []
  const unanchored: ModelCandidate[] = []
  let calls = 0
  let retries = 0

  const directions: ('正序' | '逆序')[] = BIDIRECTIONAL.has(channel) ? ['正序', '逆序'] : ['正序']
  const searchIds = allBlockIds(bm)
  const seen = new Map<string, ModelCandidate>()
  let anyOk = false

  for (const direction of directions) {
    const promptOpts: ChannelOptions = { ...opts, channel } as ChannelOptions & { channel?: string }
    const vars: Record<string, string | number> = {
      direction,
      bookContext: BIDIRECTIONAL.has(channel)
        ? orderChapters(bm, direction, maxChars, ctx)
        : buildBookContext(bm, ctx, maxChars, promptOpts),
    }
    if (channel === 'C2') vars.ledgerText = ledgerTextOf(ctx.ledger)
    if (channel === 'C5') vars.citationAudit = citationAuditText(ctx.citationAudit)
    const prompt = renderPromptSegments(channel, vars)
    if (typeof opts.userPrompt === 'string' && opts.userPrompt.trim() !== '') {
      const up = opts.userPrompt.trim()
      const ruleIdx = prompt.task.indexOf('## 输出规则')
      prompt.task = ruleIdx >= 0
        ? `${prompt.task.slice(0, ruleIdx)}${up}\n\n${prompt.task.slice(ruleIdx)}`
        : (prompt.task ? `${prompt.task}\n\n${up}` : up)
    }

    let ok = false
    let value: unknown = undefined
    let lastErr = ''
    // v2.0 Prefix-First（§3.2.1）：三段式 [system, shared?, task?]；首行 TASK: CHANNEL 契约不变。
    const messages = prefixFirstMessages(prompt)
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      calls += 1
      try {
        const r = await llm.chatJson<unknown>(messages, { temperature })
        value = r.value
        ok = true
        break
      } catch (e) {
        // 凭证失效：原样上抛（不吞成 failed），否则该通道会被记成「已跑」（rev-dr D-1）
        if (isAuthError(e)) throw e
        lastErr = errMsg(e)
        if (attempt < maxRetries) retries += 1
      }
    }
    if (!ok) {
      warnings.push(`${channel}（${direction}）失败（已重试 ${retries} 次）: ${lastErr || 'unknown'}`)
      continue
    }
    anyOk = true
    const rawList = isRecord(value) && Array.isArray(value.candidates) ? value.candidates : []
    for (const raw of rawList) {
      const r = candidateFromRaw(bm, raw, {
        path: `channel:${channel}`,
        searchBlockIds: searchIds,
        defaultCategory: channel === 'C1' ? 'structure' : channel === 'C2' ? 'consistency' : 'logic',
        defaultTriage: 'suspected',
        defaultSeverity: 'MINOR',
        extra: { channel },
      })
      if (r.unanchored) unanchored.push(r.unanchored)
      if (r.warning) warnings.push(r.warning)
      if (!r.candidate) continue
      const c = r.candidate
      // C2 的第二处原文（secondQuote → basis.secondAnchor）
      const rawRec = isRecord(raw) ? raw : {}
      const secondQuote = strOf(rawRec.secondQuote)
      if (secondQuote.length > 0) {
        const hit2 = anchorQuote(bm, rawRec.secondBlockId, secondQuote, searchIds)
        if (hit2) {
          c.basis = { ...(c.basis ?? {}), secondAnchor: { blockId: hit2.blockId, exact: secondQuote } }
          if (!c.evidence.some((e) => e.support === secondQuote)) {
            c.evidence = [...c.evidence, { claim: '另一处原文', support: secondQuote }]
          }
        } else {
          warnings.push(`${channel}: secondQuote 回定位失败（已保留主锚点）: ${secondQuote.slice(0, 40)}`)
        }
      }
      // 并集去重：同锚点（blockId:charStart-charEnd）合并 evidence / 保留先到者
      const k = `${c.blockId}:${c.charStart}-${c.charEnd}`
      const prev = seen.get(k)
      if (prev) {
        const have = new Set(prev.evidence.map((e) => `${e.claim}\u0000${e.support}`))
        for (const e of c.evidence) if (!have.has(`${e.claim}\u0000${e.support}`)) prev.evidence.push(e)
        continue
      }
      seen.set(k, c)
    }
  }

  const candidates = [...seen.values()]
  const failed = !anyOk
  if (failed) logger.warn(`S6 channel ${channel}: failed`)
  return { candidates, calls, retries, warnings, unanchored, failed }
}

/**
 * 单通道入口（task-32 约定）：返回该通道的 ModelCandidate[]。
 * 需要 calls / retries / warnings 时用 `runChannelDetailed`。
 */
export async function runChannel(
  n: ChannelTask | string,
  llm: LlmClient,
  bm: BookMap,
  ctx: ChannelContext,
  opts: ChannelOptions = {},
): Promise<ModelCandidate[]> {
  const r = await runChannelDetailed(n, llm, bm, ctx, opts)
  for (const w of r.warnings) logger.warn(w)
  return r.candidates
}

/**
 * 全部 9 通道（C1/C2 正逆双序）：无故障时 calls = 11 = 9 + 2。
 * 任一通道两次都失败 → 进 `failed[]`（不抛）。
 */
export async function runAllChannels(
  llm: LlmClient,
  bm: BookMap,
  ctx: ChannelContext,
  opts: ChannelOptions = {},
): Promise<AllChannelsResult> {
  const only = Array.isArray(opts.only) && opts.only.length > 0 ? new Set(opts.only.map((s) => channelNorm(s))) : null
  const list = (CHANNEL_TASKS as readonly ChannelTask[]).filter((c) => (only ? only.has(c) : true))
  const candidates: ModelCandidate[] = []
  const failed: string[] = []
  const warnings: string[] = []
  const unanchored: ModelCandidate[] = []
  const perChannel: { channel: string; calls: number; retries: number; candidates: number; failed: boolean }[] = []
  let calls = 0
  let retries = 0

  for (const ch of list) {
    let r: ChannelRunResult
    try {
      r = await runChannelDetailed(ch, llm, bm, ctx, opts)
    } catch (e) {
      // 兜底：任何未预期异常都按「该通道未完成」，不打断其它通道
      warnings.push(`${ch}: 通道异常: ${errMsg(e)}`)
      failed.push(ch)
      perChannel.push({ channel: ch, calls: 0, retries: 0, candidates: 0, failed: true })
      continue
    }
    calls += r.calls
    retries += r.retries
    warnings.push(...r.warnings)
    unanchored.push(...r.unanchored)
    candidates.push(...r.candidates)
    if (r.failed) failed.push(ch)
    perChannel.push({ channel: ch, calls: r.calls, retries: r.retries, candidates: r.candidates.length, failed: r.failed })
  }

  logger.info(`S6 channels: ${list.length} 通道 / calls ${calls} / failed ${failed.length}`)
  return { candidates, calls, retries, failed, warnings, unanchored, perChannel }
}

