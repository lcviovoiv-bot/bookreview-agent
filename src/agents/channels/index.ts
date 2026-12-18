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
import type { LedgerStore } from '../../structure/ledger.ts'
import { errMsg } from '../../util/errors.ts'
import { logger } from '../../util/logger.ts'
import { CHANNEL_NAMES, CHANNEL_TASKS, renderPrompt } from '../prompts.ts'
import type { ChannelTask } from '../prompts.ts'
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
  /** bookContext 的字符上限（默认 60000；超了按章截断并在末尾注明） */
  maxBookChars?: number
  /** 失败重试次数（默认 1） */
  maxRetries?: number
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

/** 章正文（逐块原文，非 excluded）；`maxChars>0` 时硬截断。 */
function chapterBody(bm: BookMap, chapterId: string, maxChars: number): string {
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
    if (maxChars > 0 && n + piece.length > maxChars) {
      parts.push(`${piece.slice(0, Math.max(0, maxChars - n))}…（截断）`)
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

/** 组装 {{bookContext}}：书卡 → 目录 → 章卡 → 章正文（逐块 verbatim）→ 机械层命中（C9 用）。 */
export function buildBookContext(bm: BookMap, ctx: ChannelContext, maxChars = 60000): string {
  const chapters = (bm.chapters ?? []).slice()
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

  // 章正文（预算按章平均；剩余给前面的章）
  const budget = Math.max(0, maxChars - text.length)
  const per = chapters.length > 0 ? Math.floor(budget / chapters.length) : 0
  const body: string[] = []
  for (const c of chapters) {
    const cb = chapterBody(bm, c.chapterId, per)
    if (cb) body.push(`### ${c.chapterId} ${c.title}\n${cb}`)
  }
  if (body.length > 0) text += `\n\n## 章正文（逐块，〔blockId〕前缀）\n${body.join('\n')}`

  // 机械层命中（C9 / C5 可参照）
  const mf = ctx.mechanicalFindings ?? []
  if (mf.length > 0) {
    const lines = mf.slice(0, 80).map((f) => `- ${f.blockId} [${f.checkerId}/${f.ruleId ?? ''}] ${f.message}｜原：${f.old}${f.newText ? ` → ${f.newText}` : ''}`)
    text += `\n\n## 机械层命中（只读参照）\n${lines.join('\n')}`
  }
  return text
}

/** 台账摘要（C2 的 {{ledgerText}}）：三本各列前若干条，带 claimId / 锚点。 */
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
  const per = chapters.length > 0 ? Math.max(0, Math.floor(Math.max(0, maxChars - text.length) / chapters.length)) : 0
  const body: string[] = []
  for (const c of chapters) {
    const b = chapterBody(bm, c.chapterId, per)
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
  const maxChars = typeof opts.maxBookChars === 'number' && opts.maxBookChars > 0 ? Math.floor(opts.maxBookChars) : 60000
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
    const vars: Record<string, string | number> = {
      direction,
      bookContext: BIDIRECTIONAL.has(channel) ? orderChapters(bm, direction, maxChars, ctx) : buildBookContext(bm, ctx, maxChars),
    }
    if (channel === 'C2') vars.ledgerText = ledgerTextOf(ctx.ledger)
    if (channel === 'C5') vars.citationAudit = citationAuditText(ctx.citationAudit)
    const prompt = renderPrompt(channel, vars)

    let ok = false
    let value: unknown = undefined
    let lastErr = ''
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      calls += 1
      try {
        const r = await llm.chatJson<unknown>([{ role: 'user', content: prompt }], { temperature })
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

