/**
 * src/mechanical/kb/shared.ts —— K 包字面检查器内部共用工具（纯函数；不对外契约）。
 *
 * 约定：
 *  - 所有偏移为块内 UTF-16 code unit、半开区间 [charStart, charEnd)，`old === block.text.slice(start, end)`。
 *  - 只扫「可扫描块」：text 非空且 `block.excluded === undefined`（引文块 / 古籍原文 / 代码块 / 文本框 /
 *    域代码 / 已有修订区不参与：它们不是书稿作者的表述）。
 *  - 同一 packId 多份 LoadedPack 时只取版本最高的一份（同版本取后构建 / 已审签者），避免重复命中。
 *  - 确定性：无随机 id、无 Date.now；所有排序都有全序键。
 */
import type { BookBlock, BookMap, Confidence, PackBasis, Severity } from '../../contracts.ts'
import type { LoadedPack, PackEntry } from '../../pack/types.ts'
import { isIsoDate } from '../../pack/validate.ts'
import { compareVersions } from '../../pack/version.ts'
import type { KbCtx, KbFinding, KbPassResult } from './types.ts'
import { KB_CATEGORY, KB_CHECKER_ID } from './types.ts'

// ---------------------------------------------------------------- packs

/** 单个 LoadedPack 的规范化只读视图。 */
export interface PackInfo {
  pack: LoadedPack
  packId: string
  version: string
  builtAt: string
  signedOff: boolean
  entries: PackEntry[]
}

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {}
}

/** 把 LoadedPack 读成 PackInfo（畸形输入返回 null，不抛）。 */
export function packInfo(raw: LoadedPack): PackInfo | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as unknown as Record<string, unknown>
  const m = asRecord(r.manifest)
  const packId = typeof m.packId === 'string' ? m.packId : typeof r.packId === 'string' ? r.packId : ''
  if (packId === '') return null
  const version = typeof m.version === 'string' ? m.version : typeof r.version === 'string' ? r.version : ''
  const builtAt = typeof m.builtAt === 'string' ? m.builtAt : ''
  const signedOff = r.signedOff === true
  const entries = Array.isArray(r.entries) ? (r.entries as PackEntry[]).filter((e) => e && typeof e === 'object') : []
  return { pack: raw, packId, version, builtAt, signedOff, entries }
}

function cmpPackInfo(a: PackInfo, b: PackInfo): number {
  if (a.version !== b.version) {
    try {
      return compareVersions(a.version, b.version)
    } catch {
      return a.version < b.version ? -1 : 1
    }
  }
  if (a.builtAt !== b.builtAt) return a.builtAt < b.builtAt ? -1 : 1
  if (a.signedOff !== b.signedOff) return a.signedOff ? 1 : -1
  return 0
}

/** 规范化 packs：按 packId 去重（版本最高者胜），按 packId 升序。 */
export function choosePacks(packs: LoadedPack[]): PackInfo[] {
  const byId = new Map<string, PackInfo>()
  const list = Array.isArray(packs) ? packs : []
  for (const raw of list) {
    const info = packInfo(raw)
    if (!info) continue
    const cur = byId.get(info.packId)
    if (!cur || cmpPackInfo(info, cur) > 0) byId.set(info.packId, info)
  }
  return [...byId.values()].sort((a, b) => (a.packId < b.packId ? -1 : a.packId > b.packId ? 1 : 0))
}

/** 条目按 entryId 升序（同 entryId 保持原序）。 */
export function sortedEntries(pack: PackInfo): PackEntry[] {
  return pack.entries
    .map((e, i) => ({ e, i }))
    .sort((a, b) => {
      const ea = String(a.e.entryId ?? '')
      const eb = String(b.e.entryId ?? '')
      if (ea !== eb) return ea < eb ? -1 : 1
      return a.i - b.i
    })
    .map((x) => x.e)
}

// ---------------------------------------------------------------- basis

/** 需要非空 effectiveFrom 的包（v1.7 §7.0：M-K2 / M-K2N / M-K3 必填；M-K1 / M-K4 为 null）。 */
export const PACKS_REQUIRING_EFFECTIVE_FROM: readonly string[] = ['M-K2', 'M-K2N', 'M-K3']

/**
 * 条目的 effectiveFrom（按包校验）：
 *  - M-K1 / M-K4 → 恒 null（即使 meta 里写了日期也按契约置 null）；
 *  - M-K2 / M-K2N / M-K3 → meta.effectiveFrom（M-K2 可回退 meta.validFrom），必须是合法 YYYY-MM-DD；
 *    缺失 / 非法 → `{ ok:false }`（调用方计 entriesMissingDate 并跳过该条目，不出命中）。
 */
export type EffectiveFromCheck = { ok: true; value: string | null } | { ok: false; value: null }

export function effectiveFromOf(packId: string, entry: PackEntry): EffectiveFromCheck {
  if (packId === 'M-K1' || packId === 'M-K4') return { ok: true, value: null }
  const meta = asRecord(entry.meta)
  let v: unknown = meta.effectiveFrom
  if ((v === undefined || v === null || v === '') && packId === 'M-K2') v = meta.validFrom
  if (typeof v === 'string' && isIsoDate(v)) return { ok: true, value: v }
  return { ok: false, value: null }
}

/** 条目的 supersedes（meta.supersedes 为字符串 → 原样；否则 null）。 */
export function supersedesOf(entry: PackEntry): string | null {
  const meta = asRecord(entry.meta)
  return typeof meta.supersedes === 'string' && meta.supersedes.trim() !== '' ? meta.supersedes : null
}

/** basis.pack.refText：条目正文（text）→ 对照（pattern）→ entryId。 */
export function refTextOf(entry: PackEntry): string {
  if (typeof entry.text === 'string' && entry.text !== '') return entry.text
  if (typeof entry.pattern === 'string' && entry.pattern !== '') return entry.pattern
  return String(entry.entryId ?? '')
}

/** 构造 basis.pack（必带；字段序固定）。 */
export function basisOf(pack: PackInfo, entry: PackEntry, effectiveFrom: string | null, supersedes: string | null = null): PackBasis {
  return {
    packId: pack.packId,
    packVersion: pack.version,
    entryId: String(entry.entryId ?? ''),
    refText: refTextOf(entry),
    effectiveFrom,
    packBuiltAt: pack.builtAt,
    supersedes: supersedes ?? null,
  }
}

// ---------------------------------------------------------------- blocks

export interface ScannableBlock {
  index: number
  block: BookBlock
}

/** 可扫描块（text 非空 && excluded === undefined）与跳过计数。 */
export function scannableBlocks(bm: BookMap): { list: ScannableBlock[]; skipped: number } {
  const list: ScannableBlock[] = []
  let skipped = 0
  const blocks = bm && Array.isArray(bm.blocks) ? bm.blocks : []
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]
    if (!b || typeof b.text !== 'string' || b.text.length === 0) continue
    if (b.excluded !== undefined) {
      skipped++
      continue
    }
    list.push({ index: i, block: b })
  }
  return { list, skipped }
}

/** 块 id → 块（用于 claims 锚点校验）。 */
export function blockIndex(bm: BookMap): Map<string, BookBlock> {
  const m = new Map<string, BookBlock>()
  const blocks = bm && Array.isArray(bm.blocks) ? bm.blocks : []
  for (const b of blocks) if (b && typeof b.blockId === 'string' && !m.has(b.blockId)) m.set(b.blockId, b)
  return m
}

// ---------------------------------------------------------------- literals

/** literal 在 text 中的全部出现（同一 literal 不重叠：每次 +literal.length）。 */
export function findOccurrences(text: string, literal: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = []
  if (typeof text !== 'string' || typeof literal !== 'string' || literal.length === 0) return out
  let from = 0
  for (;;) {
    const i = text.indexOf(literal, from)
    if (i < 0) break
    out.push({ start: i, end: i + literal.length })
    from = i + literal.length
  }
  return out
}

/** 去重（保序）。 */
export function dedupeStrings(list: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const s of list) if (typeof s === 'string' && s !== '' && !seen.has(s)) { seen.add(s); out.push(s) }
  return out
}

/**
 * 在一段文本里扫多个 literal，返回去重、互不重叠的命中区间（包含抑制：先到先得，长的在前）。
 * 排序键：(start, -length, literal)。
 */
export function scanLiterals(text: string, literals: string[]): { start: number; end: number; literal: string }[] {
  const raw: { start: number; end: number; literal: string }[] = []
  for (const lit of literals) {
    for (const o of findOccurrences(text, lit)) raw.push({ start: o.start, end: o.end, literal: lit })
  }
  raw.sort((a, b) => a.start - b.start || b.end - a.end || (a.literal < b.literal ? -1 : a.literal > b.literal ? 1 : 0))
  const kept: { start: number; end: number; literal: string }[] = []
  for (const h of raw) {
    let overlaps = false
    for (const k of kept) if (h.start < k.end && k.start < h.end) { overlaps = true; break }
    if (!overlaps) kept.push(h)
  }
  return kept
}

// ---------------------------------------------------------------- finding builders

/** rule_k 候选的输入（内部）。 */
export interface CandidateInput {
  packId: string
  basis: PackBasis
  ruleId: string
  ruleTag?: string
  blockId: string
  charStart: number
  charEnd: number
  old: string
  newText?: string
  message: string
  /** pending 上限 severity：默认 'MAJOR'（红线：rule_k 未确认前最高 MAJOR） */
  severity?: Severity
  /** 默认 'certain'（辞书 definition 基线为 'single_pass'） */
  confidence?: Confidence
  /** 确认后按 §7.1 定级表的默认 severity（必填：rule_k 候选） */
  confirmSeverity: Severity
  note?: string
}

/** rule_k 命中候选（origin 'rule_k'、confirmState 'pending'、triage 'suspected'）。 */
export function ruleKCandidate(x: CandidateInput): KbFinding {
  const f: KbFinding = {
    checkerId: KB_CHECKER_ID,
    origin: 'rule_k',
    packId: x.packId,
    basis: x.basis,
    ...(x.ruleTag !== undefined ? { ruleTag: x.ruleTag } : {}),
    ruleId: x.ruleId,
    blockId: x.blockId,
    charStart: x.charStart,
    charEnd: x.charEnd,
    old: x.old,
    ...(x.newText !== undefined && x.newText !== x.old ? { newText: x.newText } : {}),
    message: x.message,
    category: KB_CATEGORY,
    triage: 'suspected',
    severity: x.severity ?? 'MAJOR',
    confidence: x.confidence ?? 'certain',
    confirmState: 'pending',
    confirmSeverity: x.confirmSeverity,
    ...(x.note !== undefined ? { note: x.note } : {}),
  }
  return f
}

/** 非权威辞书释义候选输入（不进确认 / 替换路径）。 */
export interface AdviceCandidateInput {
  packId: string
  basis: PackBasis
  ruleId: string
  ruleTag?: string
  blockId: string
  charStart: number
  charEnd: number
  old: string
  message: string
  /** 仅可降到 SUGGESTION，默认 MINOR（§7.2 辞书 definition 行）。 */
  severity?: Severity
  confidence?: Confidence
  note?: string
}

/**
 * 非权威辞书释义候选（origin 'rule' / triage 'suspected' / severity ≤ MINOR / actionPolicy 由仲裁层按 ruleTag 定 advice）：
 * 无 confirmState / confirmSeverity / newText；确认路径不得把它升 error 或交给系统替换。
 */
export function adviceCandidate(x: AdviceCandidateInput): KbFinding {
  const raw = x.severity ?? 'MINOR'
  return {
    checkerId: KB_CHECKER_ID,
    origin: 'rule',
    packId: x.packId,
    basis: x.basis,
    ...(x.ruleTag !== undefined ? { ruleTag: x.ruleTag } : {}),
    ruleId: x.ruleId,
    blockId: x.blockId,
    charStart: x.charStart,
    charEnd: x.charEnd,
    old: x.old,
    message: x.message,
    category: KB_CATEGORY,
    triage: 'suspected',
    severity: severityRankValue(raw) >= severityRankValue('MINOR') ? raw : 'MINOR',
    confidence: x.confidence ?? 'single_pass',
    ...(x.note !== undefined ? { note: x.note } : {}),
  }
}

function severityRankValue(s: Severity): number {
  const order: readonly Severity[] = ['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'SUGGESTION']
  const i = order.indexOf(s)
  return i < 0 ? order.length : i
}

/** risk 待核项输入（内部）。 */
export interface RiskInput {
  packId: string
  basis: PackBasis
  ruleId: string
  ruleTag?: string
  blockId: string
  charStart: number
  charEnd: number
  old: string
  message: string
  note?: string
}

/** risk 待核（origin 'model'、triage 'risk'、confidence 'human'、severity 'SUGGESTION'，无 confirmState）。 */
export function riskItem(x: RiskInput): KbFinding {
  return {
    checkerId: KB_CHECKER_ID,
    origin: 'model',
    packId: x.packId,
    basis: x.basis,
    ...(x.ruleTag !== undefined ? { ruleTag: x.ruleTag } : {}),
    ruleId: x.ruleId,
    blockId: x.blockId,
    charStart: x.charStart,
    charEnd: x.charEnd,
    old: x.old,
    message: x.message,
    category: KB_CATEGORY,
    triage: 'risk',
    severity: 'SUGGESTION',
    confidence: 'human',
    ...(x.note !== undefined ? { note: x.note } : {}),
  }
}

/** 把 rule_k 候选降级为 risk 待核（未审签包 / 时政包 stale）：去 confirmState / confirmSeverity / newText。 */
export function downgradeToRisk(f: KbFinding, reason: string): KbFinding {
  const out: KbFinding = {
    checkerId: KB_CHECKER_ID,
    origin: 'model',
    packId: f.packId,
    basis: f.basis,
    ...(f.ruleTag !== undefined ? { ruleTag: f.ruleTag } : {}),
    ...(f.ruleId !== undefined ? { ruleId: f.ruleId } : {}),
    blockId: f.blockId,
    charStart: f.charStart,
    charEnd: f.charEnd,
    old: f.old,
    message: f.message,
    category: f.category,
    triage: 'risk',
    severity: 'SUGGESTION',
    confidence: 'human',
    note: f.note !== undefined ? `${f.note}；${reason}` : reason,
  }
  return out
}

export type { KbPassResult }

/** 空 pass。 */
export function emptyPass(): KbPassResult {
  return { candidates: [], risk: [] }
}

/** 记一条「缺 effectiveFrom」并按包校验跳过（由调用方在 continue 前调用）。 */
export function countMissingDate(ctx: KbCtx, packId: string, entry: PackEntry): void {
  ctx.counters.entriesMissingDate++
  const msg = `${packId} 条目 ${String(entry.entryId ?? '?')} 缺合法 effectiveFrom（该包必填）→ 已跳过，不出命中`
  if (!ctx.warnings.includes(msg)) ctx.warnings.push(msg)
}

/** 记一条「effectiveFrom 晚于基准日」被忽略（不作为依据：「永不取晚于 asOf 的条目」）。 */
export function countAfterAsOf(ctx: KbCtx): void {
  ctx.counters.entriesAfterAsOf++
}

/** 记一条「条目无可匹配字面」。 */
export function countEmptyLiteral(ctx: KbCtx): void {
  ctx.counters.entriesEmptyLiteral++
}

/** 往 ctx.warnings 里加一条（去重）。 */
export function warnOnce(ctx: KbCtx, msg: string): void {
  if (!ctx.warnings.includes(msg)) ctx.warnings.push(msg)
}

/** 往任意 warnings 数组里加一条（去重）。 */
export function warnToList(list: string[], msg: string): void {
  if (!list.includes(msg)) list.push(msg)
}
