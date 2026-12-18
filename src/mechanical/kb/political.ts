/**
 * src/mechanical/kb/political.ts —— M-K2 涉政最小集：领导人姓名 / 职务 / 机构·会议·文件全称 / 讲话片段（B2-04）。
 *
 * 依据：v1.7 §5（M-K2 五类覆盖口径）§7.1 定级表（涉政表述 / 重要讲话引文 → 确认后 BLOCKER）§7.2 矩阵。
 *
 * 只做**字面可判定**的逐字命中（不做语义判断，不做引文定位与错配）：
 *   kind 'person'   领导人姓名            → literal = entry.text（+ meta.aliases）
 *   kind 'position' 领导人职务            → literal = org+title（如「某大学校长」）/ meta.position / entry.text
 *                                           （同一 position 多条任职记录时按 asOf 择在位者，避免同一字面重复出多条）
 *   kind 'org'      机构 / 会议 / 文件全称 → literal = entry.text（+ meta.short / meta.aliases）
 *   kind 'speech'   讲话 / 文献片段（逐字）→ literal = entry.text
 *
 * 命中一律：origin 'rule_k'、confirmState 'pending'、triage 'suspected'、severity 'MAJOR'（pending 上限）、
 * confidence 'certain'、category 'compliance'、basis.pack 必带、confirmSeverity 'BLOCKER'（§7.1 定级表 M-K2 行）。
 * 按包规则：M-K2 的 effectiveFrom 必填；缺失 / 非法 → 跳过该条目并计 entriesMissingDate；
 * effectiveFrom > asOf 的条目不作为依据（「永不取晚于 asOf 的条目」）→ 计 entriesAfterAsOf。
 * 未审签包降级与 stale 降级统一在 index.ts 做（候选 → risk）。
 */
import type { BookMap } from '../../contracts.ts'
import type { PackEntry } from '../../pack/types.ts'
import { normalizePositionText } from '../../structure/claims.ts'
import {
  basisOf,
  countAfterAsOf,
  countMissingDate,
  dedupeStrings,
  effectiveFromOf,
  emptyPass,
  ruleKCandidate,
  scanLiterals,
  scannableBlocks,
  sortedEntries,
  supersedesOf,
} from './shared.ts'
import type { PackInfo } from './shared.ts'
import type { KbCtx, KbPassResult } from './types.ts'

const META_ALIASES = (entry: PackEntry): string[] => {
  const m = (entry.meta ?? {}) as Record<string, unknown>
  const out: string[] = []
  for (const k of ['aliases', 'alias', 'short', 'full']) {
    const v = m[k]
    if (typeof v === 'string' && v !== '') out.push(v)
    else if (Array.isArray(v)) for (const x of v) if (typeof x === 'string' && x !== '') out.push(x)
  }
  return out
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

function isActiveAt(validFrom: string, validTo: string | null, asOf: string): boolean {
  if (!validFrom || validFrom > asOf) return false
  if (validTo !== null && asOf >= validTo) return false
  return true
}

/**
 * 扫一个 literal 集合，对每个（去重、不重叠）命中构造 rule_k 候选。
 * 返回命中数。
 */
function emitLiteralHits(
  bm: BookMap,
  lits: string[],
  build: (hit: { start: number; end: number; literal: string }, blockId: string, text: string) => void,
): void {
  if (lits.length === 0) return
  for (const { block } of scannableBlocks(bm).list) {
    for (const hit of scanLiterals(block.text, lits)) {
      build({ start: hit.start, end: hit.end, literal: hit.literal }, block.blockId, block.text)
    }
  }
}

// ---------------------------------------------------------------- person

function checkPerson(bm: BookMap, pack: PackInfo, entry: PackEntry, ef: string | null, ctx: KbCtx, out: KbPassResult): void {
  const lits = dedupeStrings([str(entry.text), ...META_ALIASES(entry)])
  if (lits.length === 0) return
  const basis = basisOf(pack, entry, ef, supersedesOf(entry))
  emitLiteralHits(bm, lits, (hit, blockId, text) => {
    out.candidates.push(ruleKCandidate({
      packId: 'M-K2',
      basis,
      ruleId: 'KB-MK2-PERSON',
      ruleTag: 'person_mention',
      blockId,
      charStart: hit.start,
      charEnd: hit.end,
      old: text.slice(hit.start, hit.end),
      message: `领导干部姓名命中 M-K2 名录「${hit.literal}」（生效 ${ef ?? '—'}）；涉政表述须编辑确认后才可定级。`,
      confirmSeverity: 'BLOCKER',
    }))
  })
  void ctx
}

// ---------------------------------------------------------------- position

interface PositionGroup {
  key: string
  literals: string[]
  entries: { entry: PackEntry; ef: string; person: string; validFrom: string; validTo: string | null }[]
}

function collectPosition(litSet: Map<string, PositionGroup>, entry: PackEntry, ef: string): void {
  const m = (entry.meta ?? {}) as Record<string, unknown>
  const org = str(m.org)
  const title = str(m.title)
  const rawPos = str(m.position) || (org && title ? `${org}·${title}` : '')
  const key = normalizePositionText(rawPos || str(entry.text))
  if (key === '') return
  let g = litSet.get(key)
  if (!g) {
    g = { key, literals: [], entries: [] }
    litSet.set(key, g)
  }
  const lits: string[] = []
  if (org && title) {
    lits.push(`${org}${title}`)
    lits.push(`${org}·${title}`)
  }
  const txt = str(entry.text)
  if (txt !== '' && !txt.includes('·')) lits.push(txt)
  for (const l of lits) if (!g.literals.includes(l)) g.literals.push(l)
  g.entries.push({
    entry,
    ef,
    person: str(m.person),
    validFrom: str(m.validFrom) || ef,
    validTo: typeof m.validTo === 'string' && m.validTo !== '' ? m.validTo : null,
  })
}

function checkPositions(bm: BookMap, pack: PackInfo, groups: PositionGroup[], ctx: KbCtx, out: KbPassResult): void {
  for (const g of groups) {
    if (g.literals.length === 0) continue
    // 按 asOf 择在位者：validFrom ≤ asOf < validTo（validTo null = 现任）；多条取 validFrom 最晚者
    const holders = g.entries.filter((e) => isActiveAt(e.validFrom, e.validTo, ctx.asOf))
    let chosen: PositionGroup['entries'][number] | undefined
    if (holders.length > 0) {
      chosen = holders.slice().sort((a, b) =>
        (a.validFrom < b.validFrom ? 1 : a.validFrom > b.validFrom ? -1 : 0) ||
        (a.entry.entryId < b.entry.entryId ? -1 : a.entry.entryId > b.entry.entryId ? 1 : 0))[0]
    } else {
      // 无在位记录：取 validFrom ≤ asOf 中最晚者（仍可作为「名录记载」的提示）
      const past = g.entries.filter((e) => e.validFrom <= ctx.asOf)
      if (past.length > 0) {
        chosen = past.slice().sort((a, b) =>
          (a.validFrom < b.validFrom ? 1 : a.validFrom > b.validFrom ? -1 : 0) ||
          (a.entry.entryId < b.entry.entryId ? -1 : a.entry.entryId > b.entry.entryId ? 1 : 0))[0]
      }
    }
    if (!chosen) continue
    const basis = basisOf(pack, chosen.entry, chosen.ef, supersedesOf(chosen.entry))
    const person = chosen.person
    const span = chosen.validTo !== null ? `${chosen.validFrom} 至 ${chosen.validTo}` : `${chosen.validFrom} 起`
    emitLiteralHits(bm, g.literals, (hit, blockId, text) => {
      out.candidates.push(ruleKCandidate({
        packId: 'M-K2',
        basis,
        ruleId: 'KB-MK2-POSITION',
        ruleTag: 'position_mention',
        blockId,
        charStart: hit.start,
        charEnd: hit.end,
        old: text.slice(hit.start, hit.end),
        message: `领导干部职务表述命中 M-K2 名录「${hit.literal}」：名录记载 ${person || '（未记姓名）'}（${span}）；涉政表述须编辑确认后才可定级。`,
        confirmSeverity: 'BLOCKER',
        note: `position=${g.key}${holders.length > 1 ? `；asOf 时点有 ${holders.length} 条在位记录，按 validFrom 取最晚者` : ''}`,
      }))
    })
  }
}

// ---------------------------------------------------------------- org / speech

function checkOrg(bm: BookMap, pack: PackInfo, entry: PackEntry, ef: string | null, ctx: KbCtx, out: KbPassResult): void {
  const lits = dedupeStrings([str(entry.text), str(entry.pattern), ...META_ALIASES(entry)])
  if (lits.length === 0) return
  const basis = basisOf(pack, entry, ef, supersedesOf(entry))
  emitLiteralHits(bm, lits, (hit, blockId, text) => {
    out.candidates.push(ruleKCandidate({
      packId: 'M-K2',
      basis,
      ruleId: 'KB-MK2-ORG',
      ruleTag: 'org_fullname',
      blockId,
      charStart: hit.start,
      charEnd: hit.end,
      old: text.slice(hit.start, hit.end),
      message: `机构 / 会议 / 文件全称命中 M-K2 名录「${hit.literal}」（生效 ${ef ?? '—'}）；须编辑确认全称与简称用法。`,
      confirmSeverity: 'BLOCKER',
    }))
  })
  void ctx
}

function checkSpeech(bm: BookMap, pack: PackInfo, entry: PackEntry, ef: string | null, ctx: KbCtx, out: KbPassResult): void {
  const lit = str(entry.text)
  if (lit === '') return
  const m = (entry.meta ?? {}) as Record<string, unknown>
  const src = str(m.source) || str(m.origin) || ''
  const basis = basisOf(pack, entry, ef, supersedesOf(entry))
  emitLiteralHits(bm, [lit], (hit, blockId, text) => {
    out.candidates.push(ruleKCandidate({
      packId: 'M-K2',
      basis,
      ruleId: 'KB-MK2-SPEECH',
      ruleTag: 'speech_quote',
      blockId,
      charStart: hit.start,
      charEnd: hit.end,
      old: text.slice(hit.start, hit.end),
      message: `重要讲话 / 文献片段逐字命中 M-K2 名录「${hit.literal}」${src ? `（出处：${src}）` : ''}；须编辑确认引文与出处。`,
      confirmSeverity: 'BLOCKER',
    }))
  })
  void ctx
}

// ---------------------------------------------------------------- entry

/** M-K2 涉政字面检查：返回 rule_k 候选（未审签 / stale 的降级由 index 统一做）。 */
export function checkPolitical(bm: BookMap, packs: PackInfo[], ctx: KbCtx): KbPassResult {
  const out = emptyPass()
  for (const pack of packs) {
    if (pack.packId !== 'M-K2') continue
    const positionGroups = new Map<string, PositionGroup>()
    for (const entry of sortedEntries(pack)) {
      const kind = str(entry.kind)
      if (kind !== 'person' && kind !== 'position' && kind !== 'org' && kind !== 'speech') continue
      const ef = effectiveFromOf('M-K2', entry)
      if (!ef.ok || ef.value === null) {
        countMissingDate(ctx, 'M-K2', entry)
        continue
      }
      if (ef.value > ctx.asOf) {
        countAfterAsOf(ctx)
        continue
      }
      if (kind === 'person') checkPerson(bm, pack, entry, ef.value, ctx, out)
      else if (kind === 'position') collectPosition(positionGroups, entry, ef.value)
      else if (kind === 'org') checkOrg(bm, pack, entry, ef.value, ctx, out)
      else if (kind === 'speech') checkSpeech(bm, pack, entry, ef.value, ctx, out)
    }
    const groups = [...positionGroups.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    const before = out.candidates.length
    checkPositions(bm, pack, groups, ctx, out)
    // D-7：position 命中后，对同块、被 position 区间包含的 org 命中做抑制（避免「某大学」与「某大学校长」重叠出两条）。
    suppressOrgContainedInPositions(out, before)
  }
  return out
}

/**
 * D-7：org 命中若在同一块内被某条 position 命中区间**包含**（如 org「某大学」被 position「某大学校长」包住）→ 抑制。
 * 同一条 candidate 可能被多条 position 覆盖；只要有一条覆盖就抑制。原地修改 out.candidates。
 */
export function suppressOrgContainedInPositions(out: KbPassResult, fromIndex = 0): void {
  const positions: { blockId: string; start: number; end: number }[] = []
  for (let i = fromIndex; i < out.candidates.length; i++) {
    const f = out.candidates[i]!
    if (f.ruleId === 'KB-MK2-POSITION') positions.push({ blockId: f.blockId, start: f.charStart, end: f.charEnd })
  }
  if (positions.length === 0) return
  let w = 0
  for (let i = 0; i < out.candidates.length; i++) {
    const f = out.candidates[i]!
    const covered = f.ruleId === 'KB-MK2-ORG' && positions.some((p) =>
      p.blockId === f.blockId && p.start <= f.charStart && f.charEnd <= p.end)
    if (!covered) out.candidates[w++] = f
  }
  out.candidates.length = w
}
