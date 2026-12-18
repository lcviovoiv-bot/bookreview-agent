/**
 * src/mechanical/kb/affairs.ts —— M-K2N 时政增量包：谓词 P1 / P2 与 supersedes 旧版表述（B2-04）。
 *
 * 依据：v1.7 §5.1（程序裁决：只认两条谓词 P1 / P2；引述过滤收紧；exactText 只作依据展示）§7.1 定级表
 * （M-K2N P1 / P2 / supersedes 旧版表述 → 确认后 CRITICAL）、§7.2 矩阵。
 *
 * 只认结构化字段（appointments / formulations），**exactText 永不作为裁决输入**（仅 basis.refText 展示）。
 *
 * ── P1  holder(position, asOf) != manuscriptClaim ─────────────────────────────────────────────
 *  对每个 position（归一 = org·title，NFKC + 去空白）：
 *   1. 取 asOf 时点可用的 appointments（只取 entry.effectiveFrom ≤ asOf 的条目；validFrom > asOf 的不计）。
 *   2. **任职链可算前提**（全部满足才可计算）：
 *        · 记录按 validFrom 升序；首条 predecessor === null（无更早记录），其后每条 predecessor === 前一条 person；
 *        · 相邻两条 validTo === 下一条 validFrom（连续、不重叠、不留空档）；
 *        · asOf 时点在职者唯一：validFrom ≤ asOf 且 (validTo === null || asOf < validTo)，且必须是最末一条。
 *      任一不满足 → **不可算** → 不命中（不入 rule_k），只计 chainGaps（每个 position 计 1），
 *      交 LLM 提示进 risk 待核（本检查器不产出 finding）。
 *   3. 可算 → holder = 在职者 person；对每条 claims（claim.position 归一后 === position）：
 *        normalizePerson(claim.person) !== normalizePerson(holder.person) → P1 命中
 *        （ruleId 'KB-MK2N-P1'、ruleTag 'affairs_p1'、confirmSeverity 'CRITICAL'；
 *         锚点 = claim 的 blockId/charStart/charEnd，old === block.text.slice(charStart, charEnd)）。
 *      相同 → 不命中。
 *   4. **抽不到声明 ≠ 无问题**：可算的 position 在 claims 里没有对应 claim → 不命中 P1，
 *      但强制入 risk 待核（ruleId 'KB-MK2N-CLAIM-MISSING'，ruleTag 'claim_not_extracted'）并计 claimsNotExtracted。
 *      该 risk 项优先锚到稿件里该 position / 在职者姓名的首次出现；找不到则无锚点（blockId ''）。
 *
 * ── P2  oldPattern ∈ manuscript && asOf ≥ effectiveFrom ────────────────────────────────────
 *  对 formulations[{ oldPattern, newPattern, effectiveFrom, sourceEventId }]（entry.effectiveFrom ≤ asOf 且
 *  formulation.effectiveFrom ≤ asOf）：在可扫描块里找 oldPattern 的字面出现。
 *  **引述过滤（收紧，D-4）**：仅当 oldPattern
 *      · 位于引号内（“” 「」 『』 ""），或
 *      · **紧邻**一个引号区间（引号区间包住 oldPattern 或与 oldPattern 间距 ≤ QUOTE_ADJACENT_GAP），
 *        且该引号区间**紧贴**明确引述 / 否定标记短语（标记间距 ≤ QUOTE_ADJACENT_GAP，
 *        如「过去曾称『…』」「不再使用『…』」）
 *     → 不命中，只进 risk 待核（ruleId 'KB-MK2N-P2'、ruleTag 'affairs_p2_quoted'）并计 quoteFiltered；
 *  「原 / 以前 / 过去 / 曾」等高频词**单独出现不触发过滤**（标记必须是短语，且必须带引号）。
 *  窗口内「任意有引号 + 任意有标记」**不再**触发过滤（如
 *  「文件明确不再使用「高质量发展」，但以前常说又快又好发展。」→ 仍判 P2）。
 *  未过滤 → P2 命中（ruleId 'KB-MK2N-P2'、ruleTag 'affairs_p2_quote_old'、confirmSeverity 'CRITICAL'、
 *  newText = newPattern）。
 *
 * ── supersedes 旧版本表述 ────────────────────────────────────────────────────────────────────
 *  entry.meta.supersedes 指向被取代的旧条目（eventId / entryId）：
 *    旧版表述字面 = entry.meta.supersedesOldPattern / entry.meta.oldPattern，
 *    否则解析被取代条目 B：B.meta.oldPattern / B.meta.supersededText / B.meta.formulations[].oldPattern。
 *  命中 → ruleId 'KB-MK2N-SUPERSEDES'、ruleTag 'affairs_supersedes'、confirmSeverity 'CRITICAL'
 *  （同 CRITICAL；最终定级由裁决层按 §7.1 定级表定）。同样经引述过滤。
 *  无法解析旧版表述字面 → 跳过并 warn（不猜）。
 *
 * 未审签包（signedOff:false）/ 时政包 stale（dataAsOf 距评审日 > 14 天）的「不产出 rule_k，只进 risk 待核」
 * 由 index.ts 统一把 rule_k 候选降级为 risk（本模块照常产出候选）。
 */
import type { BookMap } from '../../contracts.ts'
import { normalizePerson, normalizePositionText } from '../../structure/claims.ts'
import type { Claim } from '../../structure/claims.ts'
import type { PackEntry } from '../../pack/types.ts'
import {
  basisOf,
  countAfterAsOf,
  countMissingDate,
  dedupeStrings,
  effectiveFromOf,
  emptyPass,
  findOccurrences,
  riskItem,
  ruleKCandidate,
  scanLiterals,
  scannableBlocks,
  sortedEntries,
  supersedesOf,
  warnOnce,
} from './shared.ts'
import type { PackInfo, ScannableBlock } from './shared.ts'
import type { KbCtx, KbPassResult } from './types.ts'

const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const metaOf = (e: PackEntry): Record<string, unknown> => ((e.meta ?? {}) as Record<string, unknown>)

// ---------------------------------------------------------------- appointment / formulation shapes

/** 计算 holder 所需的最小 appointment 形状（holderOf 只读这几个字段；pack / entry 可选）。 */
export interface AppointmentLike {
  person: string
  /** 归一 position（org·title） */
  position: string
  org?: string
  title?: string
  validFrom: string
  /** null = 现任（无结束日） */
  validTo: string | null
  /** 前任人名；首任显式 null；undefined = 字段缺失（视为链缺口） */
  predecessor: string | null | undefined
}

export interface Appointment extends AppointmentLike {
  org: string
  title: string
  /** 来源条目 */
  entry: PackEntry
  pack: PackInfo
  entryEffectiveFrom: string
}

export interface Formulation {
  oldPattern: string
  newPattern: string
  effectiveFrom: string
  sourceEventId: string
  entry: PackEntry
  pack: PackInfo
  entryEffectiveFrom: string
}

export function appointmentsOf(pack: PackInfo, entry: PackEntry, entryEffectiveFrom: string): Appointment[] {
  const raw = metaOf(entry).appointments
  if (!Array.isArray(raw)) return []
  const out: Appointment[] = []
  for (const a of raw) {
    if (typeof a !== 'object' || a === null) continue
    const r = a as Record<string, unknown>
    const person = normalizePerson(str(r.person))
    const org = str(r.org)
    const title = str(r.title)
    const posRaw = str(r.position) || (org && title ? `${org}·${title}` : '')
    const position = normalizePositionText(posRaw)
    if (!person || !position) continue
    const validFrom = str(r.validFrom)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(validFrom)) continue
    const vt = r.validTo
    const validTo = typeof vt === 'string' && vt !== '' ? vt : null
    // predecessor：undefined = 字段缺失（链缺口）；null = 首任；非空串 = 前任人名
    const predecessor: string | null | undefined =
      r.predecessor === undefined
        ? undefined
        : r.predecessor === null
          ? null
          : normalizePerson(str(r.predecessor)) || undefined
    out.push({
      person,
      position,
      org,
      title,
      validFrom,
      validTo,
      predecessor,
      entry,
      pack,
      entryEffectiveFrom,
    })
  }
  return out
}

export function formulationsOf(entry: PackEntry): RawFormulation[] {
  const raw = metaOf(entry).formulations
  if (!Array.isArray(raw)) return []
  const out: RawFormulation[] = []
  for (const f of raw) {
    if (typeof f !== 'object' || f === null) continue
    const r = f as Record<string, unknown>
    const oldPattern = str(r.oldPattern)
    const effectiveFrom = str(r.effectiveFrom)
    if (oldPattern === '' || !/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom)) continue
    out.push({
      oldPattern,
      newPattern: str(r.newPattern),
      effectiveFrom,
      sourceEventId: str(r.sourceEventId),
    })
  }
  return out
}

interface RawFormulation {
  oldPattern: string
  newPattern: string
  effectiveFrom: string
  sourceEventId: string
}

// ---------------------------------------------------------------- P1 chain computation

export type ChainState<T extends AppointmentLike = AppointmentLike> =
  | { status: 'no-data' }
  | { status: 'gap'; reason: string }
  | { status: 'ok'; holder: T; chainLength: number }

/**
 * 计算 position 在 asOf 时点的任职链是否可算；可算返回 holder。
 * 口径见文件头「P1 任职链可算前提」。
 */
export function holderOf<T extends AppointmentLike = AppointmentLike>(records: T[], asOf: string): ChainState<T> {
  if (records.length === 0) return { status: 'no-data' }
  const chain = records.filter((r) => r.validFrom <= asOf)
  if (chain.length === 0) return { status: 'no-data' }
  chain.sort((a, b) =>
    (a.validFrom < b.validFrom ? -1 : a.validFrom > b.validFrom ? 1 : 0) ||
    (a.person < b.person ? -1 : a.person > b.person ? 1 : 0))

  for (let i = 0; i < chain.length; i++) {
    const r = chain[i]!
    if (r.predecessor === undefined) return { status: 'gap', reason: `${r.person} 的 appointment 缺 predecessor 字段` }
    if (i === 0) {
      if (r.predecessor !== null) {
        return { status: 'gap', reason: `首位记录（${r.person}，${r.validFrom}）predecessor=${r.predecessor}，但包内无更早记录` }
      }
    } else {
      const prev = chain[i - 1]!
      if (prev.validTo === null) {
        return { status: 'gap', reason: `${prev.person} 无 validTo（现任）却存在更晚记录 ${r.person}（${r.validFrom}）` }
      }
      if (prev.validTo !== r.validFrom) {
        return { status: 'gap', reason: `${prev.person}.validTo=${prev.validTo} 与 ${r.person}.validFrom=${r.validFrom} 不连续` }
      }
      if (r.predecessor !== prev.person) {
        return { status: 'gap', reason: `${r.person}.predecessor=${r.predecessor} 与上一条记录 ${prev.person} 不一致` }
      }
    }
  }

  // asOf 时点在职者：validFrom ≤ asOf < validTo（或 validTo === null），必须唯一且为链末条
  const active = chain.filter((r) => r.validTo === null || asOf < r.validTo)
  if (active.length !== 1) return { status: 'gap', reason: `asOf=${asOf} 时点在任记录数 = ${active.length}（应为 1）` }
  const last = chain[chain.length - 1]!
  const holder = active[0]!
  if (holder !== last) {
    return { status: 'gap', reason: `asOf 时点在职者 ${holder.person} 不是任职链末条 ${last.person}（链在 asOf 后仍延续）` }
  }
  return { status: 'ok', holder, chainLength: chain.length }
}

// ---------------------------------------------------------------- quote filter (P2 引述过滤)

const QUOTE_PAIRS: Record<string, string> = {
  '“': '”',
  '「': '」',
  '『': '』',
  '"': '"',
}

const CLOSERS: Record<string, string> = { '”': '“', '」': '「', '』': '『', '"': '"' }

/** 块内引号内容区间（含嵌套；“” 「」 『』 "" 四种）。 */
export function quotedRanges(text: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = []
  const stack: { ch: string; at: number }[] = []
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    const top = stack[stack.length - 1]
    if (top && QUOTE_PAIRS[top.ch] === ch) {
      stack.pop()
      if (i > top.at + 1) out.push({ start: top.at + 1, end: i })
      continue
    }
    // 跨层闭合（嵌套里出现别种的闭合引号）：找到栈内最近的同种开引号并闭合它
    const opener = CLOSERS[ch]
    if (opener !== undefined && opener !== ch) {
      let k = stack.length - 1
      while (k >= 0 && stack[k]!.ch !== opener) k--
      if (k >= 0) {
        const o = stack[k]!
        stack.length = k
        if (i > o.at + 1) out.push({ start: o.at + 1, end: i })
      }
      continue
    }
    if (Object.prototype.hasOwnProperty.call(QUOTE_PAIRS, ch)) stack.push({ ch, at: i })
  }
  return out
}

function inQuotedRanges(ranges: { start: number; end: number }[], start: number, end: number): boolean {
  for (const r of ranges) if (r.start <= start && end <= r.end) return true
  return false
}

/** 引号区间（不含引号本身）与 [start, end) 之间的间隔字数；引号字符本身不计入间隔。 */
function quoteGap(text: string, q: { start: number; end: number }, start: number, end: number): number {
  if (q.end <= start) {
    let s = text.slice(q.end, start)
    if (s.length > 0 && CLOSERS[s[0]!] !== undefined) s = s.slice(1)
    return s.length
  }
  if (q.start >= end) {
    let s = text.slice(end, q.start)
    if (s.length > 0 && QUOTE_PAIRS[s[s.length - 1]!] !== undefined) s = s.slice(0, -1)
    return s.length
  }
  return 0
}

/**
 * 明确引述 / 否定标记**短语**。注意：不让「原 / 以前 / 过去 / 曾」等高频词单独进入（v1.7 收紧口径）。
 */
const QUOTE_MARKERS =
  /(?:过去曾称|曾称|曾用|旧称|原称|以前称|曾有|被称为|被称作|称之为|所谓|不再使用|不再沿用|不再提|不再采用|停止使用|弃用|废止使用|误称为|错称|旧提法|原提法|旧表述)/

/** 引述过滤旧窗口半径（± 字）——D-4 起不再用于「任意引号 + 任意标记」判定，保留导出兼容。 */
export const QUOTE_FILTER_WINDOW = 20

/** 引号区间与 oldPattern / 标记短语之间的最大间距（字）。D-4：必须「紧邻」。 */
export const QUOTE_ADJACENT_GAP = 2

/** 标记短语与区间 [start, end) 的最小间距（≤ gap 视为紧贴）；无则 null。 */
function markerGap(text: string, start: number, end: number, re: RegExp): number | null {
  let best: number | null = null
  const g = new RegExp(re.source, 'g')
  let m: RegExpExecArray | null
  while ((m = g.exec(text)) !== null) {
    if (m[0].length === 0) { g.lastIndex++; continue }
    const ms = m.index
    const me = m.index + m[0].length
    const gap = me <= start ? start - me : ms >= end ? ms - end : 0
    if (gap <= QUOTE_ADJACENT_GAP && (best === null || gap < best)) best = gap
  }
  return best
}

/**
 * P2 引述过滤（D-4 收紧）：
 *   1. oldPattern 位于引号区间内 → true；
 *   2. 否则，存在一个**紧邻 oldPattern**（间距 ≤ QUOTE_ADJACENT_GAP）的引号区间，且该引号区间
 *      **紧贴**引述 / 否定标记短语（间距 ≤ QUOTE_ADJACENT_GAP）→ true；
 *   3. 窗口内「任意有引号 + 任意有标记」→ false（不再触发过滤）。
 */
export function isQuoteFiltered(text: string, start: number, end: number, ranges?: { start: number; end: number }[]): boolean {
  const qr = ranges ?? quotedRanges(text)
  if (inQuotedRanges(qr, start, end)) return true
  for (const q of qr) {
    if (quoteGap(text, q, start, end) > QUOTE_ADJACENT_GAP) continue
    if (markerGap(text, q.start, q.end, QUOTE_MARKERS) !== null) return true
    // 标记紧贴 oldPattern 本身（引号与标记分居 oldPattern 两侧时也算）
    if (markerGap(text, start, end, QUOTE_MARKERS) !== null) return true
  }
  return false
}

// ---------------------------------------------------------------- helpers

function blockMapOf(bm: BookMap): Map<string, string> {
  const m = new Map<string, string>()
  for (const b of bm && Array.isArray(bm.blocks) ? bm.blocks : []) {
    if (b && typeof b.blockId === 'string' && typeof b.text === 'string') m.set(b.blockId, b.text)
  }
  return m
}

/** 为一个 position 找 risk 锚点：优先「org·title」「org+title」「title」「在职者姓名」首位出现的块。 */
function anchorOfPosition(
  blocks: ScannableBlock[],
  holder: Appointment,
  pos: string,
): { blockId: string; start: number; end: number; old: string } | null {
  const lits = dedupeStrings([
    holder.org && holder.title ? `${holder.org}${holder.title}` : '',
    holder.org && holder.title ? `${holder.org}·${holder.title}` : '',
    holder.title,
    holder.person,
  ])
  for (const lit of lits) {
    for (const { block } of blocks) {
      const occ = findOccurrences(block.text, lit)
      if (occ.length > 0) {
        const o = occ[0]!
        return { blockId: block.blockId, start: o.start, end: o.end, old: block.text.slice(o.start, o.end) }
      }
    }
  }
  return null
}

// ---------------------------------------------------------------- P1

function p1(pack: PackInfo, appts: Appointment[], claims: Claim[], ctx: KbCtx, out: KbPassResult, blocks: ScannableBlock[], blockTextById: Map<string, string>): void {
  void pack
  const byPos = new Map<string, Appointment[]>()
  for (const a of appts) {
    const arr = byPos.get(a.position)
    if (arr) arr.push(a)
    else byPos.set(a.position, [a])
  }
  const positions = [...byPos.keys()].sort()
  const claimsByPos = new Map<string, Claim[]>()
  for (const c of claims) {
    const p = normalizePositionText(c?.position)
    if (p === '') continue
    const arr = claimsByPos.get(p)
    if (arr) arr.push(c)
    else claimsByPos.set(p, [c])
  }

  for (const pos of positions) {
    const recs = byPos.get(pos)!
    const matchedClaims = claimsByPos.get(pos) ?? []
    const state = holderOf(recs, ctx.asOf)

    // 两个计数器彼此独立：
    //  · chainGaps：该 position 的 appointments 构不成可算任职链（gap 或 no-data 都不可算 → 不命中，只计数；D-5：no-data 也计）
    //  · claimsNotExtracted：该 position 有 appointments 但 claims 无对应声明（不判 P1，强制 risk 待核）
    if (state.status !== 'ok') out.chainGaps = (out.chainGaps ?? 0) + 1
    if (state.status === 'no-data') {
      warnOnce(ctx, `M-K2N position「${pos}」在 asOf ${ctx.asOf} 无可算任职链（no-data）→ 计 chainGaps，不判 P1`)
    }

    if (matchedClaims.length === 0) {
      out.claimsNotExtracted = (out.claimsNotExtracted ?? 0) + 1
      const rep = repAppointment(recs, ctx.asOf)
      const basis = basisOf(rep.pack, rep.entry, rep.entryEffectiveFrom, supersedesOf(rep.entry))
      const anchor = anchorOfPosition(blocks, rep, pos)
      const head = `职务声明未抽取：M-K2N 包内 position「${pos}」有 appointments（asOf ${ctx.asOf} 记 ${rep.person}）但 claims 中无对应职务声明 → 不判 P1，强制入待核清单，请人工核对稿件。`
      if (anchor) {
        out.risk.push(riskItem({
          packId: 'M-K2N',
          basis,
          ruleId: 'KB-MK2N-CLAIM-MISSING',
          ruleTag: 'claim_not_extracted',
          blockId: anchor.blockId,
          charStart: anchor.start,
          charEnd: anchor.end,
          old: anchor.old,
          message: head,
          note: `claimsNotExtracted；position=${pos}`,
        }))
      } else {
        ctx.counters.unanchoredRisk++
        out.risk.push(riskItem({
          packId: 'M-K2N',
          basis,
          ruleId: 'KB-MK2N-CLAIM-MISSING',
          ruleTag: 'claim_not_extracted',
          blockId: '',
          charStart: 0,
          charEnd: 0,
          old: '',
          message: head,
          note: `claimsNotExtracted；position=${pos}；无锚点`,
        }))
      }
      continue
    }

    // 任职链不可算（gap / 无 asOf 可用记录）→ 不命中（不入 rule_k）
    if (state.status !== 'ok') continue

    // C) 可算 → P1: holder(position, asOf) != manuscriptClaim
    const holder = state.holder
    for (const c of matchedClaims) {
      const text = blockTextById.get(c.blockId)
      if (text === undefined) {
        ctx.counters.unanchoredRisk++
        continue
      }
      const cs = c.charStart
      const ce = c.charEnd
      if (!Number.isInteger(cs) || !Number.isInteger(ce) || cs < 0 || ce > text.length || ce <= cs) {
        ctx.counters.unanchoredRisk++
        continue
      }
      const old = text.slice(cs, ce)
      if (normalizePerson(c.person) === holder.person) continue
      const basis = basisOf(holder.pack, holder.entry, holder.entryEffectiveFrom, supersedesOf(holder.entry))
      out.candidates.push(ruleKCandidate({
        packId: 'M-K2N',
        basis,
        ruleId: 'KB-MK2N-P1',
        ruleTag: 'affairs_p1',
        blockId: c.blockId,
        charStart: cs,
        charEnd: ce,
        old,
        message: `P1 任职不一致：稿件称 ${c.person} 任 ${pos}（「${c.asOfQuote || old}」），但 M-K2N 包记载 asOf ${ctx.asOf} 时点在职者为 ${holder.person}（validFrom ${holder.validFrom}，predecessor ${holder.predecessor === null ? 'null' : String(holder.predecessor)}）；须编辑确认。`,
        confirmSeverity: 'CRITICAL',
        note: `position=${pos}；holder=${holder.person}；claim=${c.claimId}`,
      }))
    }
  }
}

/** 为一个 position 选「代表 appointment」用于 risk 锚点与 basis：asOf 在职者 → 最近已生效者 → 排序首条。 */
function repAppointment(recs: Appointment[], asOf: string): Appointment {
  const active = recs.filter((r) => r.validFrom <= asOf && (r.validTo === null || asOf < r.validTo))
  const pool = active.length > 0 ? active : recs.filter((r) => r.validFrom <= asOf)
  const use = (pool.length > 0 ? pool : recs).slice().sort((a, b) =>
    (a.validFrom < b.validFrom ? 1 : a.validFrom > b.validFrom ? -1 : 0) ||
    (a.entry.entryId < b.entry.entryId ? -1 : a.entry.entryId > b.entry.entryId ? 1 : 0) ||
    (a.person < b.person ? -1 : a.person > b.person ? 1 : 0))
  return use[0]!
}

// ---------------------------------------------------------------- P2

function p2(pack: PackInfo, f: Formulation, blocks: ScannableBlock[], ctx: KbCtx, out: KbPassResult): void {
  if (ctx.asOf < f.effectiveFrom) return
  const lits = [f.oldPattern]
  for (const { block } of blocks) {
    const ranges = quotedRanges(block.text)
    for (const hit of scanLiterals(block.text, lits)) {
      const old = block.text.slice(hit.start, hit.end)
      const basis = basisOf(pack, f.entry, f.entryEffectiveFrom, supersedesOf(f.entry))
      if (isQuoteFiltered(block.text, hit.start, hit.end, ranges)) {
        ctx.counters.quoteFiltered++
        out.risk.push(riskItem({
          packId: 'M-K2N',
          basis,
          ruleId: 'KB-MK2N-P2',
          ruleTag: 'affairs_p2_quoted',
          blockId: block.blockId,
          charStart: hit.start,
          charEnd: hit.end,
          old,
          message: `旧提法「${old}」出现在引述 / 否定语境（引述过滤命中）→ 不判 P2，只进待核清单；新口径「${f.newPattern}」自 ${f.effectiveFrom} 生效。`,
          note: `quoteFiltered；formulation.effectiveFrom=${f.effectiveFrom}；sourceEventId=${f.sourceEventId}`,
        }))
        continue
      }
      out.candidates.push(ruleKCandidate({
        packId: 'M-K2N',
        basis,
        ruleId: 'KB-MK2N-P2',
        ruleTag: 'affairs_p2_quote_old',
        blockId: block.blockId,
        charStart: hit.start,
        charEnd: hit.end,
        old,
        ...(f.newPattern !== '' ? { newText: f.newPattern } : {}),
        message: `P2 旧提法：新口径「${f.newPattern}」自 ${f.effectiveFrom} 起生效，稿件仍用旧提法「${old}」（sourceEventId=${f.sourceEventId}）；须编辑确认。`,
        confirmSeverity: 'CRITICAL',
        note: `formulation.effectiveFrom=${f.effectiveFrom}；sourceEventId=${f.sourceEventId}`,
      }))
    }
  }
}

// ---------------------------------------------------------------- supersedes

function supersedesLiterals(entry: PackEntry, packs: PackInfo[]): { literals: string[]; newPattern: string } {
  const m = metaOf(entry)
  const direct = dedupeStrings([str(m.supersedesOldPattern), str(m.oldPattern)])
  const sup = str(m.supersedes)
  let newPattern = str(m.newPattern)
  if (sup !== '') {
    for (const p of packs) {
      if (p.packId !== 'M-K2N') continue
      for (const e of p.entries) {
        const em = metaOf(e)
        const eid = str(e.entryId)
        const ev = str(em.eventId)
        if (eid === sup || ev === sup || eid.endsWith(`:${sup}`)) {
          direct.push(str(em.oldPattern), str(em.supersededText))
          const fs = em.formulations
          if (Array.isArray(fs)) {
            for (const f of fs) {
              if (typeof f !== 'object' || f === null) continue
              const r = f as Record<string, unknown>
              const op = str(r.oldPattern)
              if (op !== '') {
                direct.push(op)
                if (newPattern === '' && str(r.newPattern) !== '') newPattern = str(r.newPattern)
              }
            }
          }
        }
      }
    }
  }
  return { literals: dedupeStrings(direct), newPattern }
}

function supersedesHits(pack: PackInfo, entry: PackEntry, ef: string | null, packs: PackInfo[], blocks: ScannableBlock[], ctx: KbCtx, out: KbPassResult): void {
  if (ef === null) return
  const { literals, newPattern } = supersedesLiterals(entry, packs)
  if (literals.length === 0) {
    warnOnce(ctx, `M-K2N ${String(entry.entryId ?? '')}: supersedes=${str(metaOf(entry).supersedes)} 无法解析旧版表述字面 → 跳过`)
    return
  }
  for (const { block } of blocks) {
    const ranges = quotedRanges(block.text)
    for (const hit of scanLiterals(block.text, literals)) {
      const old = block.text.slice(hit.start, hit.end)
      const basis = basisOf(pack, entry, ef, supersedesOf(entry))
      if (isQuoteFiltered(block.text, hit.start, hit.end, ranges)) {
        ctx.counters.quoteFiltered++
        out.risk.push(riskItem({
          packId: 'M-K2N',
          basis,
          ruleId: 'KB-MK2N-SUPERSEDES',
          ruleTag: 'affairs_supersedes_quoted',
          blockId: block.blockId,
          charStart: hit.start,
          charEnd: hit.end,
          old,
          message: `已被取代的旧版表述「${old}」出现在引述 / 否定语境（引述过滤命中）→ 不判 supersedes 命中，只进待核清单。`,
          note: `quoteFiltered；supersedes=${supersedesOf(entry) ?? ''}`,
        }))
        continue
      }
      out.candidates.push(ruleKCandidate({
        packId: 'M-K2N',
        basis,
        ruleId: 'KB-MK2N-SUPERSEDES',
        ruleTag: 'affairs_supersedes',
        blockId: block.blockId,
        charStart: hit.start,
        charEnd: hit.end,
        old,
        ...(newPattern !== '' ? { newText: newPattern } : {}),
        message: `旧版本表述「${old}」已被 M-K2N 条目 ${String(entry.entryId ?? '')}（eventId=${str(metaOf(entry).eventId)}）取代${newPattern !== '' ? `，新表述为「${newPattern}」` : ''}；须编辑确认。`,
        confirmSeverity: 'CRITICAL',
        note: `supersedes=${supersedesOf(entry) ?? ''}`,
      }))
    }
  }
}

// ---------------------------------------------------------------- entry

/** M-K2N 时政检查：返回 rule_k 候选 + risk 项 + 计数。 */
export function checkAffairs(bm: BookMap, packs: PackInfo[], ctx: KbCtx): KbPassResult {
  const out = emptyPass()
  const blocks = scannableBlocks(bm).list

  for (const pack of packs) {
    if (pack.packId !== 'M-K2N') continue

    // 收集 asOf 时点可用条目（entry.effectiveFrom ≤ asOf）
    const appts: Appointment[] = []
    const forms: Formulation[] = []
    const entries: { entry: PackEntry; ef: string }[] = []
    for (const entry of sortedEntries(pack)) {
      if (str(entry.kind) !== 'affairs') continue
      const efr = effectiveFromOf('M-K2N', entry)
      if (!efr.ok || efr.value === null) {
        countMissingDate(ctx, 'M-K2N', entry)
        continue
      }
      const ef = efr.value
      if (ef > ctx.asOf) {
        countAfterAsOf(ctx)
        continue
      }
      entries.push({ entry, ef })
      for (const a of appointmentsOf(pack, entry, ef)) appts.push(a)
      for (const f of formulationsOf(entry)) {
        forms.push({ ...f, entry, pack, entryEffectiveFrom: ef })
      }
    }

    p1(pack, appts, ctx.claims, ctx, out, blocks, blockMapOf(bm))

    for (const f of forms) p2(pack, f, blocks, ctx, out)

    for (const { entry, ef } of entries) {
      if (str(metaOf(entry).supersedes) !== '' || str(metaOf(entry).supersedesOldPattern) !== '') {
        supersedesHits(pack, entry, ef, packs, blocks, ctx, out)
      }
    }
  }
  return out
}
