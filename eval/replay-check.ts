/**
 * eval/replay-check.ts —— 有效视图「独立第二实现」重放与比对（B4-03；v1.7 §8A.6 / §9.3 有效视图（独立复核）行）。
 *
 * 硬约束（任务卡 B4-03）：
 *  - **不 import 任何 src/store/***，也不 import src/store/effective.ts 的 `replay`；
 *  - 自己读 `review.json` + `actions.jsonl`（fs 读文本 + 自己的 JSON.parse，宽松截断），
 *    按 v1.7 §8A.4 语义从零重新折叠：adopt / dismiss / edit / batch_adopt / undo / override_severity /
 *    seen / mark_needs_fix、`offsetsAfter=null → stale 仅未处理条目`、确认后定级表；
 *  - 与磁盘上的 `review.effective.json` 逐字段比对 + 重建 canonical sha256 比对；
 *  - 运行时只用 node:* 内置模块（canonical / sha256 均本地实现，不借 src/util）。
 *
 * 用法（CLI）：
 *   node eval/replay-check.ts <outDir>
 *   → stdout 打印 JSON `{ ok, comparedFields, mismatches, sha256Match, ... }`，exit 0（ok）/ 1（不 ok）。
 *
 * 供测试 / 门禁 import：
 *   export function replayIndependently(reviewJson: unknown, actions: unknown[]): EffectiveDocument
 *   export function checkOutDir(outDir: string): ReplayCheckReport
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import type { EffectiveDocument, ReviewComment, ReviewDocument, Severity } from '../src/contracts.ts'

// ================================================================ 本地基础工具（不借 src/util）

/** 稳定键序的 canonical JSON（与 src/util/json.ts 同口径：键排序、忽略 undefined）。 */
function canonical(v: unknown): string | undefined {
  if (v === undefined) return undefined
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) return '[' + v.map(x => canonical(x) ?? 'null').join(',') + ']'
  const o = v as Record<string, unknown>
  const keys = Object.keys(o).filter(k => o[k] !== undefined).sort()
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonical(o[k])).join(',') + '}'
}

function sha256(s: string | Uint8Array): string {
  return createHash('sha256').update(s).digest('hex')
}

function clip(v: string, max = 120): string {
  return v.length > max ? v.slice(0, max - 1) + '…' : v
}

const SEV_ORDER: readonly Severity[] = ['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'SUGGESTION']
function sevRank(s: string): number {
  const i = (SEV_ORDER as readonly string[]).indexOf(s)
  return i < 0 ? SEV_ORDER.length : i
}

const KNOWN_ACTIONS: ReadonlySet<string> = new Set([
  'adopt', 'dismiss', 'edit', 'batch_adopt', 'undo', 'override_severity', 'seen', 'mark_needs_fix',
])

class ReplayError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(`${code}: ${message}`)
    this.code = code
  }
}

// ================================================================ §7.1 确认后定级表（独立实现）

const PACK_CONFIRM_SEVERITY: Readonly<Record<string, Severity>> = {
  'M-K2': 'BLOCKER',
  'M-K3': 'BLOCKER',
  'M-K2N': 'CRITICAL',
  'M-K1': 'MAJOR',
  'M-K4': 'MAJOR',
  'M-K5': 'MAJOR',
}

interface CommentBase {
  commentId: string
  origin: string
  actionPolicy: string
  triage: string
  severity: Severity
  ruleTag?: string
  confirmState?: string
  editorState: string
  confidence?: string
  summary?: string
  severityOverride?: Severity | null
  severityOverrideReason?: string | null
  basis?: { pack?: { packId?: string } ; [k: string]: unknown }
  location: {
    book: { blockId: string; charStart: number; charEnd: number; chapterId?: string; quoteSelector?: unknown }
    work?: { blockId: string; charStart: number; charEnd: number }
  }
  [k: string]: unknown
}

function isHintLegitQuote(c: { ruleTag?: string }): boolean {
  return c.ruleTag === 'banned_word_legit_quote'
}

/** PROOF_BOOK 长尾候选：origin ∈ {model, rule} 且 basis 非 pack 且 actionPolicy=confirm。 */
function isLongtail(c: CommentBase): boolean {
  return (c.origin === 'model' || c.origin === 'rule') && c.actionPolicy === 'confirm' && !(c.basis && c.basis.pack)
}

/** 确认后默认级别（§7.1 定级表；与 store 侧同口径的独立重写）。 */
function confirmSeverity(c: CommentBase): Severity {
  if (isHintLegitQuote(c)) return 'MINOR'
  const packId = c.basis?.pack?.packId
  if (c.origin === 'rule_k' || packId) {
    if (packId === 'M-K1') return c.ruleTag === 'era_mismatch' || c.ruleTag === 'place_admin_error' ? 'BLOCKER' : 'MAJOR'
    if (packId && PACK_CONFIRM_SEVERITY[packId]) return PACK_CONFIRM_SEVERITY[packId] as Severity
    return 'MAJOR'
  }
  if (c.actionPolicy === 'confirm') {
    if (isLongtail(c)) return c.severity === 'MAJOR' ? 'MAJOR' : 'MINOR'
    if (c.ruleTag === 'gbt7714_hard') return 'BLOCKER'
    return 'MAJOR'
  }
  return c.severity
}

// ================================================================ 独立折叠（§8A.4 语义）

interface WorkLoc { blockId: string; charStart: number; charEnd: number }

interface State {
  base: CommentBase
  initialTriage: string
  initialConfirmState: string | undefined
  editorState: string
  triage: string
  confirmState: string | undefined
  baseSeverity: Severity
  override: Severity | null
  overrideReason: string | null
  work: WorkLoc
  seen: boolean
}

type LooseAction = Record<string, unknown>

function requireSeq(actions: readonly LooseAction[]): void {
  let last = 0
  for (const a of actions) {
    const s = a.seq
    if (typeof s !== 'number' || !Number.isInteger(s) || s < 1) {
      throw new ReplayError('SEQ_GAP', `seq 非法：${String(s)}`)
    }
    if (s === last || s < last) throw new ReplayError('SEQ_DUP', `seq 重复或乱序：${s} 在 ${last} 之后`)
    if (s > last + 1) throw new ReplayError('SEQ_GAP', `seq 缺号：期望 ${last + 1}，实际 ${s}`)
    last = s
  }
}

function initState(c: CommentBase): State {
  const confirmState = c.confirmState ?? (c.actionPolicy === 'confirm' ? 'pending' : undefined)
  const book = c.location.book
  const work: WorkLoc = c.location.work
    ? { blockId: c.location.work.blockId, charStart: c.location.work.charStart, charEnd: c.location.work.charEnd }
    : { blockId: book.blockId, charStart: book.charStart, charEnd: book.charEnd }
  return {
    base: c,
    initialTriage: c.triage,
    initialConfirmState: confirmState,
    editorState: c.editorState,
    triage: c.triage,
    confirmState,
    baseSeverity: c.severity,
    override: c.severityOverride ?? null,
    overrideReason: c.severityOverrideReason ?? null,
    work,
    seen: false,
  }
}

function materialize(st: State): ReviewComment {
  const c = structuredClone(st.base) as unknown as ReviewComment
  c.editorState = st.editorState as ReviewComment['editorState']
  if (st.confirmState !== undefined) c.confirmState = st.confirmState as ReviewComment['confirmState']
  c.triage = st.triage as ReviewComment['triage']
  c.severity = st.override ?? st.baseSeverity
  if (st.override !== null) {
    c.severityOverride = st.override
    c.severityOverrideReason = st.overrideReason
  }
  c.location = {
    ...c.location,
    work: { blockId: st.work.blockId, charStart: st.work.charStart, charEnd: st.work.charEnd },
  }
  return c
}

/** 统计（按有效视图重算；与 contracts.ReviewStats 同形）。 */
function computeStats(comments: readonly ReviewComment[]): ReviewDocument['stats'] {
  const byTriage: Record<string, number> = { error: 0, suspected: 0, hint: 0, risk: 0 }
  const bySeverity: Record<string, number> = { BLOCKER: 0, CRITICAL: 0, MAJOR: 0, MINOR: 0, SUGGESTION: 0 }
  const byPolicy: Record<string, number> = { auto: 0, confirm: 0, advice: 0, risk: 0 }
  for (const c of comments) {
    if (c.triage in byTriage) byTriage[c.triage] += 1
    if (c.severity in bySeverity) bySeverity[c.severity] += 1
    if (c.actionPolicy in byPolicy) byPolicy[c.actionPolicy] += 1
  }
  return { total: comments.length, byTriage, bySeverity, byPolicy } as unknown as ReviewDocument['stats']
}

function shortNote(c: ReviewComment): string {
  const s = String(c.summary ?? '').replace(/\s+/g, ' ').trim()
  return `${c.severity} · ${s.length > 80 ? s.slice(0, 79) + '…' : s}`
}

/** §8B.2 Verdict 四档（未修 = editorState ∈ {open, stale} 且 triage === 'error'）。 */
function computeVerdict(comments: readonly ReviewComment[]): ReviewDocument['verdict'] {
  const unprocessed = comments.filter(c => (c.editorState === 'open' || c.editorState === 'stale') && c.triage === 'error')
  const blockers = unprocessed.filter(c => c.severity === 'BLOCKER').length
  const criticals = unprocessed.filter(c => c.severity === 'CRITICAL').length
  let level: ReviewDocument['verdict']['level']
  if (blockers >= 4 || criticals >= 10) level = '需重构'
  else if (blockers >= 1 || criticals >= 6) level = '大修'
  else if (criticals >= 1) level = '小修'
  else level = '可进入编校'
  const sorted = unprocessed.slice().sort((a, b) => sevRank(a.severity) - sevRank(b.severity) || (a.commentId < b.commentId ? -1 : a.commentId > b.commentId ? 1 : 0))
  const key = sorted.slice(0, 3)
  const basis = key.map(c => ({ commentId: c.commentId, note: shortNote(c) }))
  let confidence: ReviewDocument['verdict']['confidence']
  if (basis.length < 3) confidence = '低'
  else confidence = key.every(c => c.confidence === 'multi_pass') ? '高' : '中'
  return { level, confidence, basis }
}

function countUnconfirmedLongtail(comments: readonly ReviewComment[]): number {
  let n = 0
  for (const c of comments) {
    if (!isLongtail(c as unknown as CommentBase)) continue
    if ((c.confirmState ?? 'pending') === 'pending') n += 1
  }
  return n
}

/** 解析 undo：返回被撤销（视作未发生）的 action 下标集合。 */
function cancelledByUndo(actions: readonly LooseAction[]): Set<number> {
  const byId = new Map<string, number>()
  for (let i = 0; i < actions.length; i++) {
    const id = actions[i]!.actionId
    if (typeof id === 'string' && id) byId.set(id, i)
  }
  const cancelled = new Set<number>()
  const cancelBatch = (batchId: unknown, before: number): void => {
    if (typeof batchId !== 'string' || !batchId) return
    for (let j = 0; j < before; j++) {
      const x = actions[j]!
      if (x.action !== 'undo' && x.batchId === batchId) cancelled.add(j)
    }
  }
  for (let i = 0; i < actions.length; i++) {
    const a = actions[i]!
    if (a.action !== 'undo') continue
    const target = a.targetActionId
    if (typeof target !== 'string' || !target) throw new ReplayError('UNDO_TARGET_MISSING', `undo seq=${String(a.seq)} 缺 targetActionId`)
    const ti = byId.get(target)
    if (ti === undefined) throw new ReplayError('UNDO_TARGET_NOT_FOUND', `undo seq=${String(a.seq)} 目标 ${target} 不存在`)
    if (ti >= i) throw new ReplayError('UNDO_TARGET_INVALID', `undo seq=${String(a.seq)} 只能撤销之前的动作`)
    const t = actions[ti]!
    if (t.action === 'undo') throw new ReplayError('UNDO_TARGET_INVALID', `undo 不能撤销另一条 undo`)
    cancelled.add(ti)
    if (t.action === 'batch_adopt') cancelBatch(t.batchId, i)
    else if (t.batchId) cancelBatch(t.batchId, i)
    cancelBatch(a.batchId, i)
  }
  return cancelled
}

interface FoldState {
  states: Map<string, State>
  order: string[]
  seen: Record<string, boolean>
}

function stateOf(fs: FoldState, a: LooseAction): State {
  const cid = a.commentId
  if (typeof cid !== 'string' || !cid) throw new ReplayError('ACTION_INVALID', `${String(a.action)} seq=${String(a.seq)} 缺 commentId`)
  const st = fs.states.get(cid)
  if (!st) throw new ReplayError('COMMENT_NOT_FOUND', `${String(a.action)} seq=${String(a.seq)} 引用不存在 commentId=${cid}`)
  return st
}

function applyOffsets(fs: FoldState, offsets: unknown): void {
  if (!offsets || typeof offsets !== 'object') return
  const rec = offsets as Record<string, unknown>
  for (const cid of Object.keys(rec)) {
    const st = fs.states.get(cid)
    const loc = rec[cid] as (WorkLoc | null | undefined)
    if (!st) continue
    if (loc === null) {
      // 锚点失效：仅未处理（open / stale）条目置 stale；已处理条目保持原 editorState
      if (st.editorState === 'open' || st.editorState === 'stale') st.editorState = 'stale'
      continue
    }
    if (!loc || typeof loc !== 'object') continue
    st.work = { blockId: loc.blockId, charStart: loc.charStart, charEnd: loc.charEnd }
  }
}

function doAdopt(fs: FoldState, st: State): void {
  const c = st.base
  if (c.actionPolicy === 'auto') {
    st.editorState = 'adopted'
  } else if (c.actionPolicy === 'confirm') {
    if (isHintLegitQuote(c)) return // hint 禁用词合理引用行：adopt 视为 no-op
    st.confirmState = 'confirmed'
    st.triage = 'error'
    st.baseSeverity = confirmSeverity(c)
    st.editorState = 'adopted'
  }
}

function doBatchAdopt(fs: FoldState, a: LooseAction): void {
  const ids: string[] = Array.isArray(a.commentIds) && a.commentIds.length > 0
    ? (a.commentIds as string[]).slice()
    : (typeof a.commentId === 'string' ? [a.commentId] : [])
  if (ids.length === 0) throw new ReplayError('ACTION_INVALID', `batch_adopt seq=${String(a.seq)} 缺 commentId / commentIds`)
  if (typeof a.batchId !== 'string' || !a.batchId) throw new ReplayError('ACTION_INVALID', `batch_adopt seq=${String(a.seq)} 必带 batchId`)
  for (const id of ids) {
    const st = fs.states.get(id)
    if (!st) throw new ReplayError('COMMENT_NOT_FOUND', `batch_adopt seq=${String(a.seq)} 引用不存在 commentId=${id}`)
    if (st.base.actionPolicy !== 'auto') {
      throw new ReplayError('BATCH_FORBIDDEN', `batch_adopt seq=${String(a.seq)} 只允许 A 类（${id} 的 actionPolicy=${st.base.actionPolicy}）`)
    }
  }
  for (const id of ids) doAdopt(fs, fs.states.get(id)!)
  applyOffsets(fs, a.offsetsAfter)
}

function doDismiss(fs: FoldState, st: State, a: LooseAction): void {
  const c = st.base
  if (c.actionPolicy === 'risk') throw new ReplayError('ACTION_INVALID', `dismiss seq=${String(a.seq)} 不适用于 risk 待核条目`)
  if (st.confirmState === 'confirmed' || st.editorState === 'adopted') {
    throw new ReplayError('DISMISS_FORBIDDEN', `dismiss seq=${String(a.seq)}：已确认/已采纳条目不得 dismiss`)
  }
  st.editorState = 'dismissed'
  if (c.actionPolicy === 'confirm' || st.initialConfirmState !== undefined) st.confirmState = 'rejected'
}

function doEdit(fs: FoldState, a: LooseAction): void {
  const cid = typeof a.commentId === 'string' && a.commentId ? a.commentId : undefined
  const offsets = (a.offsetsAfter && typeof a.offsetsAfter === 'object') ? a.offsetsAfter as Record<string, unknown> : undefined
  const ownKey = !!cid && !!offsets && Object.prototype.hasOwnProperty.call(offsets, cid)
  const ownInvalidated = ownKey && offsets![cid] === null
  if (cid) {
    const st = fs.states.get(cid)
    if (!st) throw new ReplayError('COMMENT_NOT_FOUND', `edit seq=${String(a.seq)} 引用不存在 commentId=${cid}`)
    if (st.base.actionPolicy === 'risk') throw new ReplayError('ACTION_INVALID', `edit seq=${String(a.seq)} 不适用于 risk 待核条目`)
  }
  applyOffsets(fs, offsets)
  if (cid) {
    const st = fs.states.get(cid)!
    if (!ownInvalidated) st.editorState = 'edited'
    if (!ownKey && a.after && typeof a.after === 'object') {
      const after = a.after as WorkLoc
      st.work = { blockId: after.blockId, charStart: after.charStart, charEnd: after.charEnd }
    }
  } else if (!a.anchor) {
    throw new ReplayError('ACTION_INVALID', `edit seq=${String(a.seq)} 无 commentId 时必须带 anchor`)
  }
}

function doOverride(fs: FoldState, st: State, a: LooseAction): void {
  const next = a.severityOverride
  if (typeof next !== 'string' || !(SEV_ORDER as readonly string[]).includes(next)) {
    throw new ReplayError('ACTION_INVALID', `override_severity seq=${String(a.seq)} 必带合法 severityOverride`)
  }
  if (typeof a.reason !== 'string' || !a.reason.trim()) throw new ReplayError('ACTION_INVALID', `override_severity seq=${String(a.seq)} 必带 reason`)
  const view = materialize(st)
  const confirmed = view.editorState === 'adopted' || view.confirmState === 'confirmed'
  if (!confirmed) throw new ReplayError('OVERRIDE_FORBIDDEN', `override_severity seq=${String(a.seq)}：条目尚未确认`)
  if (isHintLegitQuote(st.base)) throw new ReplayError('OVERRIDE_FORBIDDEN', `override_severity seq=${String(a.seq)}：初始 hint 行禁止调级`)
  if (st.base.actionPolicy === 'auto') throw new ReplayError('OVERRIDE_FORBIDDEN', `override_severity seq=${String(a.seq)}：A 类不适用 severityOverride`)
  if (isLongtail(st.base)) {
    if (next !== 'MINOR' && next !== 'MAJOR') throw new ReplayError('OVERRIDE_FORBIDDEN', `override_severity seq=${String(a.seq)}：长尾候选仅允许 MINOR ↔ MAJOR`)
  } else {
    const d = sevRank(next) - sevRank(st.baseSeverity)
    if (Math.abs(d) > 1) throw new ReplayError('OVERRIDE_FORBIDDEN', `override_severity seq=${String(a.seq)}：最多相对 ${st.baseSeverity} 调 1 级`)
  }
  st.override = next as Severity
  st.overrideReason = a.reason
}

function doSeen(fs: FoldState, st: State, a: LooseAction): void {
  if (st.base.triage !== 'risk') throw new ReplayError('SEEN_INVALID', `seen seq=${String(a.seq)} 仅适用于 triage=risk 条目`)
  st.seen = true
  fs.seen[st.base.commentId] = true
}

function doMarkNeedsFix(st: State, a: LooseAction): void {
  if (!(st.base.origin === 'rule_k' && isHintLegitQuote(st.base) && st.initialTriage === 'hint')) {
    throw new ReplayError('MARK_NEEDS_FIX_INVALID', `mark_needs_fix seq=${String(a.seq)} 仅适用于初始 hint 的禁用词合理引用行`)
  }
  if (st.editorState !== 'open' || st.confirmState !== 'pending') {
    throw new ReplayError('MARK_NEEDS_FIX_INVALID', `mark_needs_fix seq=${String(a.seq)}：仅 open + pending 可改为需修改`)
  }
  st.confirmState = 'confirmed'
  st.triage = 'error'
  st.baseSeverity = 'MINOR'
}

/**
 * 独立第二实现：`review.json` + `actions.jsonl` → EffectiveDocument（与 src/store/effective.ts 的 replay 无代码共享）。
 * 纯函数；不修改入参。
 */
export function replayIndependently(reviewJson: unknown, actions: unknown[]): EffectiveDocument {
  const snapshot = structuredClone(reviewJson) as ReviewDocument
  if (!snapshot || !Array.isArray(snapshot.comments)) throw new ReplayError('SNAPSHOT_INVALID', 'review 快照缺 comments 数组')
  const acts = structuredClone(Array.isArray(actions) ? actions : []) as LooseAction[]
  requireSeq(acts)

  const fs: FoldState = { states: new Map(), order: [], seen: {} }
  for (const c of snapshot.comments as unknown as CommentBase[]) {
    if (!c || typeof c.commentId !== 'string') throw new ReplayError('SNAPSHOT_INVALID', '快照存在无 commentId 的条目')
    fs.states.set(c.commentId, initState(c))
    fs.order.push(c.commentId)
  }

  const cancelled = cancelledByUndo(acts)
  let applied = 0

  for (let i = 0; i < acts.length; i++) {
    const a = acts[i]!
    if (!a || typeof a !== 'object' || !KNOWN_ACTIONS.has(String(a.action))) {
      throw new ReplayError('ACTION_INVALID', `actions[${i}] 未知 action=${String(a && a.action)}`)
    }
    if (a.action === 'undo' || cancelled.has(i)) continue
    applied += 1
    switch (a.action) {
      case 'adopt': {
        doAdopt(fs, stateOf(fs, a))
        applyOffsets(fs, a.offsetsAfter)
        break
      }
      case 'batch_adopt': doBatchAdopt(fs, a); break
      case 'dismiss': doDismiss(fs, stateOf(fs, a), a); break
      case 'edit': doEdit(fs, a); break
      case 'override_severity': doOverride(fs, stateOf(fs, a), a); break
      case 'seen': doSeen(fs, stateOf(fs, a), a); break
      case 'mark_needs_fix': doMarkNeedsFix(stateOf(fs, a), a); break
      default: throw new ReplayError('ACTION_INVALID', `未知 action=${String(a.action)}`)
    }
  }

  const comments = fs.order.map(id => materialize(fs.states.get(id)!))
  const out = structuredClone(snapshot) as unknown as EffectiveDocument
  out.comments = comments
  out.stats = computeStats(comments)
  out.effectiveOf = sha256(canonical(snapshot) ?? '')
  out.appliedActions = applied
  out.seen = { ...fs.seen }
  out.unconfirmedLongtail = countUnconfirmedLongtail(comments)
  out.verdict = computeVerdict(comments)
  return out
}

// ================================================================ 比对

interface CompareSink {
  count: number
  mismatches: string[]
}

/** 深度逐字段比对（键集合取并集，忽略值为 undefined 的键）。`a` = 独立重放，`b` = 磁盘 effective。 */
function deepCompare(a: unknown, b: unknown, path: string, sink: CompareSink, maxMismatch = 200): void {
  if (a === b) { sink.count += 1; return }
  const aIsObj = a !== null && typeof a === 'object'
  const bIsObj = b !== null && typeof b === 'object'
  if (!aIsObj || !bIsObj) {
    if (canonical(a) === canonical(b)) { sink.count += 1; return }
    if (sink.mismatches.length < maxMismatch) {
      sink.mismatches.push(`${path}: 磁盘=${clip(String(canonical(b)), 120)}，重放=${clip(String(canonical(a)), 120)}`)
    }
    return
  }
  if (Array.isArray(a) !== Array.isArray(b)) {
    sink.mismatches.push(`${path}: 类型不一致（磁盘=${Array.isArray(b) ? 'array' : 'object'}，重放=${Array.isArray(a) ? 'array' : 'object'}）`)
    return
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) {
      sink.mismatches.push(`${path}.length: 磁盘=${b.length}，重放=${a.length}`)
    }
    const n = Math.max(a.length, b.length)
    for (let i = 0; i < n; i++) {
      if (i >= a.length || i >= b.length) { sink.count += 1; continue }
      deepCompare(a[i], b[i], `${path}[${i}]`, sink, maxMismatch)
    }
    return
  }
  const ao = a as Record<string, unknown>
  const bo = b as Record<string, unknown>
  const keys = Array.from(new Set([...Object.keys(ao), ...Object.keys(bo)])).sort()
  for (const k of keys) {
    const av = ao[k]
    const bv = bo[k]
    if (av === undefined && bv === undefined) continue
    deepCompare(av, bv, path ? `${path}.${k}` : k, sink, maxMismatch)
  }
}

function stripWork(c: unknown): unknown {
  const o = structuredClone(c) as Record<string, unknown>
  if (o && typeof o === 'object' && o.location && typeof o.location === 'object') {
    const loc = { ...(o.location as Record<string, unknown>) }
    delete loc.work
    o.location = loc
  }
  return o
}

// ================================================================ out 目录检查

export interface ReplayCheckReport {
  ok: boolean
  outDir: string
  mode: 'full' | 'empty-actions' | 'none'
  reason?: string
  comparedFields: number
  mismatches: string[]
  sha256Match: boolean
  replayedSha256?: string
  effectiveSha256?: string
  actions: number
  droppedActionLines: number
  warnings: string[]
}

function readActionsOwn(file: string): { actions: LooseAction[]; dropped: number; warning: string | null } {
  if (!existsSync(file)) return { actions: [], dropped: 0, warning: null }
  const raw = readFileSync(file, 'utf8')
  const lines = raw.split('\n')
  const out: LooseAction[] = []
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i]!.trim()
    if (!t) continue
    let rec: unknown
    try {
      rec = JSON.parse(t)
    } catch {
      return { actions: out, dropped: lines.slice(i).filter(l => l.trim()).length, warning: `actions.jsonl 第 ${i + 1} 行起损坏/截断，已按前 ${out.length} 条重放` }
    }
    const o = rec as Record<string, unknown>
    if (!o || typeof o !== 'object' || Array.isArray(o) || typeof o.action !== 'string' || !KNOWN_ACTIONS.has(o.action) || typeof o.seq !== 'number') {
      return { actions: out, dropped: lines.slice(i).filter(l => l.trim()).length, warning: `actions.jsonl 第 ${i + 1} 行不是合法动作记录，已按前 ${out.length} 条重放` }
    }
    out.push(o)
  }
  return { actions: out, dropped: 0, warning: null }
}

/** 对 out 目录做独立重放复核（`review.json` + `actions.jsonl` vs `review.effective.json`）。 */
export function checkOutDir(outDirRaw: string): ReplayCheckReport {
  const outDir = resolve(outDirRaw)
  const base: ReplayCheckReport = {
    ok: false,
    outDir,
    mode: 'none',
    comparedFields: 0,
    mismatches: [],
    sha256Match: false,
    actions: 0,
    droppedActionLines: 0,
    warnings: [],
  }
  const reviewFile = join(outDir, 'review.json')
  const effectiveFile = join(outDir, 'review.effective.json')
  const actionsFile = join(outDir, 'actions.jsonl')

  if (!existsSync(reviewFile)) return { ...base, reason: `review.json 不存在：${reviewFile}` }
  let snapshot: unknown
  try {
    snapshot = JSON.parse(readFileSync(reviewFile, 'utf8'))
  } catch (e) {
    return { ...base, reason: `review.json 不是合法 JSON：${e instanceof Error ? e.message : String(e)}` }
  }
  if (!existsSync(effectiveFile)) return { ...base, reason: `review.effective.json 不存在：${effectiveFile}` }
  let disk: unknown
  try {
    disk = JSON.parse(readFileSync(effectiveFile, 'utf8'))
  } catch (e) {
    return { ...base, reason: `review.effective.json 不是合法 JSON：${e instanceof Error ? e.message : String(e)}` }
  }

  const read = readActionsOwn(actionsFile)
  base.actions = read.actions.length
  base.droppedActionLines = read.dropped
  if (read.warning) base.warnings.push(read.warning)

  let replayed: EffectiveDocument
  try {
    replayed = replayIndependently(snapshot, read.actions)
  } catch (e) {
    return { ...base, reason: `独立重放失败：${e instanceof Error ? e.message : String(e)}` }
  }

  const replayedSha = sha256(canonical(replayed) ?? '')
  const expectedSha = sha256(canonical(snapshot) ?? '')
  const diskSha = sha256(canonical(disk) ?? '')
  base.replayedSha256 = replayedSha
  base.effectiveSha256 = diskSha

  const sink: CompareSink = { count: 0, mismatches: [] }

  if (read.actions.length === 0) {
    // 空 actions：effective ≡ snapshot（字段级弱比较：appliedActions 0、seen 空、location.work 存在）
    base.mode = 'empty-actions'
    const d = disk as Record<string, unknown>
    if (d.appliedActions !== 0) sink.mismatches.push(`appliedActions: 应为 0，实际 ${String(d.appliedActions)}`)
    else sink.count += 1
    const seen = d.seen
    if (seen && typeof seen === 'object' && Object.keys(seen as object).length > 0) sink.mismatches.push(`seen: 应为空，实际 ${clip(JSON.stringify(seen), 80)}`)
    else sink.count += 1
    const dComments = Array.isArray(d.comments) ? (d.comments as Record<string, unknown>[]) : []
    const sComments = Array.isArray((snapshot as ReviewDocument).comments) ? (snapshot as ReviewDocument).comments : []
    if (dComments.length !== sComments.length) sink.mismatches.push(`comments.length: 磁盘=${dComments.length}，快照=${sComments.length}`)
    for (let i = 0; i < dComments.length; i++) {
      const w = dComments[i]!.location as { work?: { blockId?: unknown; charStart?: unknown; charEnd?: unknown } } | undefined
      const hasWork = !!w && !!w.work && typeof w.work.blockId === 'string' && typeof w.work.charStart === 'number' && typeof w.work.charEnd === 'number'
      if (!hasWork) sink.mismatches.push(`comments[${i}].location.work: 缺失或非法`)
      else sink.count += 1
    }
    const derived = new Set(['effectiveOf', 'appliedActions', 'seen', 'unconfirmedLongtail', 'addedByActions', 'verdict', 'stats'])
    const s = snapshot as Record<string, unknown>
    for (const k of Object.keys(s)) {
      if (derived.has(k)) continue
      if (k === 'comments') {
        for (let i = 0; i < Math.min(dComments.length, sComments.length); i++) {
          deepCompare(stripWork(sComments[i]), stripWork(dComments[i]), `comments[${i}]`, sink, 50)
        }
        continue
      }
      deepCompare(s[k], d[k], k, sink, 50)
    }
  } else {
    base.mode = 'full'
    deepCompare(replayed, disk, '', sink)
    // effectiveOf 必须等于快照 canonical sha256
    if (replayed.effectiveOf !== expectedSha) base.warnings.push('replayed.effectiveOf 与快照 canonical sha256 不一致（内部错误）')
    const diskEffOf = (disk as { effectiveOf?: unknown }).effectiveOf
    if (diskEffOf !== undefined && diskEffOf !== expectedSha) {
      base.mismatches.push(`effectiveOf: 应为快照 canonical sha256 ${expectedSha}，磁盘=${String(diskEffOf)}`)
    }
  }

  base.comparedFields = sink.count
  base.mismatches = sink.mismatches
  base.sha256Match = replayedSha === diskSha
  base.ok = base.mismatches.length === 0 && base.sha256Match
  if (!base.sha256Match && base.mismatches.length === 0) {
    base.mismatches.push(`canonical sha256 不一致：磁盘=${diskSha}，重放=${replayedSha}`)
  }
  return base
}

// ================================================================ CLI

/** argv = 用户参数（不含 node 与脚本路径）：`[outDir]`。 */
function main(argv: readonly string[]): number {
  const outDir = argv[0]
  if (!outDir) {
    process.stdout.write(JSON.stringify({ ok: false, reason: '用法：node eval/replay-check.ts <outDir>' }, null, 2) + '\n')
    return 1
  }
  const report = checkOutDir(outDir)
  process.stdout.write(JSON.stringify({
    ok: report.ok,
    reason: report.reason,
    mode: report.mode,
    comparedFields: report.comparedFields,
    mismatches: report.mismatches,
    sha256Match: report.sha256Match,
    replayedSha256: report.replayedSha256,
    effectiveSha256: report.effectiveSha256,
    actions: report.actions,
    droppedActionLines: report.droppedActionLines,
    warnings: report.warnings,
  }, null, 2) + '\n')
  return report.ok ? 0 : 1
}

// 入口判断（内联版：本文件是「独立第二实现」，不允许 import src/ 的非 contracts 模块）
const isEntry = (() => {
  const a = process.argv[1]
  if (!a) return false
  try { return pathToFileURL(realpathSync(a)).href === import.meta.url }
  catch { try { return pathToFileURL(a).href === import.meta.url } catch { return false } }
})()
if (isEntry) {
  process.exitCode = main(process.argv.slice(2))
}

export { canonical as canonicalJson }
