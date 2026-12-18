/**
 * store/actions.ts —— `actions.jsonl` 的追加 / 读取 / 校验（B1-01）。
 *
 * 依据：v1.7 §8A.4（`actions.jsonl` = 面板唯一写入口，append-only；schema 见下）、§7.0 两层文件、
 *       docs/CONTRACTS.md §8（`appendAction`, `nextSeq`, `validateAction`, `applyAction`（增量））。
 *
 * schema（ActionRecord，冻结在 src/contracts.ts）：
 *   { actionId, seq, commentId?, action, actor, at, batchId?, anchor?, before?, after?, offsetsAfter?,
 *     targetActionId?, reason?, severityOverride?, basisRef?, source: 'ui' | 'cli' }
 *
 * 约定：
 *  - `appendAction(file, partial)`：自动 `seq = nextSeq(file)`、`actionId = act-<seq>-<hash8>`、`at` 默认 nowIso；
 *    `actor` / `source` 缺省分别取 `'editor'` / `'ui'`（CLI 批量由调用方显式传 `source: 'cli'`）；
 *    追加前用 `validateAction` 校验，非法即 BrError('ACTION_INVALID')，不写盘。
 *  - `readActions(file)`：严格——坏 JSON / 非 ActionRecord / seq 不连续 → BrError（`ACTIONS_CORRUPT` / `SEQ_GAP` / `SEQ_DUP`）。
 *  - `readActionsLenient(file)`：末行截断 / 坏行 → 截断到最后一个合法 JSON，原文件备份为 `actions.corrupt-<ts>.jsonl`，
 *    返回 `{ actions, warning }`（无损坏时 `warning: null`）；调用方把 warning 写进 `audit.json`。
 *  - `validateAction`：纯字段校验（不读盘）。「`seen` 仅 risk」需要快照才能判定，由 `effective.replay` 在重放时强制。
 */
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import type { ActionRecord, EffectiveDocument, Severity, WorkLocation } from '../contracts.ts'
import { SEVERITIES } from '../contracts.ts'
import { nowIso, stamp } from '../util/date.ts'
import { BrError } from '../util/errors.ts'
import { shortHash } from '../util/hash.ts'
import { canonical } from '../util/json.ts'
import { applyOne } from './effective.ts'

export const ACTION_KINDS: readonly string[] = ['adopt', 'dismiss', 'edit', 'batch_adopt', 'undo', 'override_severity', 'seen', 'mark_needs_fix']
export const ACTION_SOURCES: readonly string[] = ['ui', 'cli']

/** `offsetsAfter` 的运行时可接受形状：WorkLocation，或 `null`（该条锚点失效 → effective 派生 stale，F1）。 */
export type OffsetsAfter = Record<string, WorkLocation | null>

/**
 * appendAction 的入参：除了自增的 `seq` / `actionId` 与可缺省的 `at` / `actor` / `source`，其余同 ActionRecord；
 * 另有两处「只加可选」的兼容放宽（不改冻结契约）：`commentIds?: string[]`、`offsetsAfter?: OffsetsAfter`。
 */
export type ActionInput = Omit<ActionRecord, 'actionId' | 'seq' | 'at' | 'actor' | 'source' | 'offsetsAfter'> & {
  actionId?: string
  seq?: number
  at?: string
  actor?: string
  source?: ActionRecord['source']
  /** `batch_adopt` 可带的多条目清单（扩展可选字段；`commentId` 仍可单条给出）。 */
  commentIds?: string[]
  offsetsAfter?: OffsetsAfter
}

export interface ValidationResult {
  ok: boolean
  errors: string[]
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0
}

function isEditSide(v: unknown): v is { blockId: string; charStart: number; charEnd: number; text: string } {
  if (!v || typeof v !== 'object') return false
  const s = v as Record<string, unknown>
  return isNonEmptyString(s.blockId) && typeof s.charStart === 'number' && Number.isInteger(s.charStart) && s.charStart >= 0
    && typeof s.charEnd === 'number' && Number.isInteger(s.charEnd) && s.charEnd >= 0 && s.charEnd >= s.charStart
    && typeof s.text === 'string'
}

function isWorkLocation(v: unknown): boolean {
  if (!v || typeof v !== 'object') return false
  const s = v as Record<string, unknown>
  return isNonEmptyString(s.blockId) && typeof s.charStart === 'number' && Number.isInteger(s.charStart) && s.charStart >= 0
    && typeof s.charEnd === 'number' && Number.isInteger(s.charEnd) && s.charEnd >= s.charStart
}

/** 字段级校验（纯函数）：返回全部错误，不抛错。 */
export function validateAction(a: unknown): ValidationResult {
  const errors: string[] = []
  if (!a || typeof a !== 'object' || Array.isArray(a)) return { ok: false, errors: ['action 必须是对象'] }
  const r = a as Record<string, unknown>

  if (!isNonEmptyString(r.actionId)) errors.push('actionId 必填（非空字符串）')
  if (typeof r.seq !== 'number' || !Number.isInteger(r.seq) || r.seq < 1) errors.push('seq 必须是从 1 起的整数')
  if (!ACTION_KINDS.includes(String(r.action))) errors.push(`action 非法：${String(r.action)}（只允许 ${ACTION_KINDS.join(' / ')}）`)
  if (!isNonEmptyString(r.actor)) errors.push('actor 必填')
  if (!isNonEmptyString(r.at)) errors.push('at 必填（ISO 时间串）')
  if (!ACTION_SOURCES.includes(String(r.source))) errors.push(`source 非法：${String(r.source)}（只允许 ui / cli）`)
  if (r.commentId !== undefined && !isNonEmptyString(r.commentId)) errors.push('commentId 若给出必须是非空字符串')

  const kind = String(r.action)
  if (r.commentIds !== undefined) {
    if (!Array.isArray(r.commentIds) || r.commentIds.some(x => !isNonEmptyString(x))) errors.push('commentIds 若给出必须是非空字符串数组')
  }
  const hasComment = isNonEmptyString(r.commentId) || (Array.isArray(r.commentIds) && r.commentIds.length > 0)
  if (kind === 'adopt' || kind === 'dismiss' || kind === 'override_severity' || kind === 'seen' || kind === 'mark_needs_fix') {
    if (!isNonEmptyString(r.commentId)) errors.push(`${kind} 必带 commentId`)
  }
  if (kind === 'edit') {
    if (!isEditSide(r.before)) errors.push('edit 必带 before { blockId, charStart, charEnd, text }')
    if (!isEditSide(r.after)) errors.push('edit 必带 after { blockId, charStart, charEnd, text }')
    if (isEditSide(r.before) && isEditSide(r.after) && r.before.blockId !== r.after.blockId) errors.push('edit 只允许块内编辑：before.blockId 必须等于 after.blockId')
    if (!isNonEmptyString(r.commentId) && !(r.anchor && typeof r.anchor === 'object' && isNonEmptyString((r.anchor as Record<string, unknown>).blockId))) {
      errors.push('edit 无 commentId 时必须带 anchor { blockId, charStart, charEnd, quoteSelector }')
    }
  }
  // offsetsAfter：edit / adopt / batch_adopt 可带（F1）。值 = WorkLocation 或 **null**（该条锚点失效 → effective 派生
  // editorState='stale'，§8A.2）；写读两侧同一口径：这里放行 null，readActions/readActionsLenient 亦不判损坏。
  if (r.offsetsAfter !== undefined && (kind === 'edit' || kind === 'adopt' || kind === 'batch_adopt')) {
    if (!r.offsetsAfter || typeof r.offsetsAfter !== 'object' || Array.isArray(r.offsetsAfter)) {
      errors.push('offsetsAfter 必须是 { [commentId]: WorkLocation | null }')
    } else {
      for (const k of Object.keys(r.offsetsAfter as Record<string, unknown>)) {
        const v = (r.offsetsAfter as Record<string, unknown>)[k]
        if (v !== null && !isWorkLocation(v)) errors.push(`offsetsAfter[${k}] 不是合法的 WorkLocation（或其锚点失效标记 null）`)
      }
    }
  }
  if (kind === 'undo') {
    if (!isNonEmptyString(r.targetActionId)) errors.push('undo 必带 targetActionId')
  }
  if (kind === 'override_severity') {
    if (typeof r.severityOverride !== 'string' || !SEVERITIES.includes(r.severityOverride as Severity)) {
      errors.push(`override_severity 必带 severityOverride（${SEVERITIES.join(' / ')}）`)
    }
    if (!isNonEmptyString(r.reason)) errors.push('override_severity 必带 reason')
  }
  if (kind === 'batch_adopt') {
    if (!isNonEmptyString(r.batchId)) errors.push('batch_adopt 必带 batchId')
    if (!hasComment) errors.push('batch_adopt 必带 commentId 或 commentIds')
  }
  if (kind === 'seen' && !isNonEmptyString(r.commentId)) errors.push('seen 必带 commentId')
  return { ok: errors.length === 0, errors }
}

/** 读取文件全部记录（缺文件 → []），不校验、不截断。仅 `readActions*` 内部使用。 */
function readLines(file: string): string[] {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n')
}

interface ScanResult {
  lines: string[]
  kept: ActionRecord[]
  /** 第一条「不合法」的行号（0 起）；-1 = 全文件合法。 */
  badLine: number
  badReason: string
}

/**
 * 只读扫描（不写盘）：逐行「JSON 合法 + validateAction 通过 + seq 从 1 起连续」直到第一处不合法即停（F6：seq 也校验）。
 * `readActionsLenient` 与 `nextSeq(path)` 共用（F7：nextSeq 不得有磁盘副作用）。
 */
function scanActionsFile(file: string): ScanResult {
  const raw = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const lines = raw.split('\n')
  const kept: ActionRecord[] = []
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i]!.trim()
    if (!t) continue
    let rec: unknown
    try {
      rec = JSON.parse(t)
    } catch {
      return { lines, kept, badLine: i, badReason: 'invalid JSON' }
    }
    const v = validateAction(rec)
    if (!v.ok) return { lines, kept, badLine: i, badReason: `invalid ActionRecord (${v.errors.join('; ')})` }
    const r = rec as ActionRecord
    const expected = kept.length + 1
    if (r.seq !== expected) {
      return { lines, kept, badLine: i, badReason: `seq not contiguous (expected ${expected}, got ${r.seq})` }
    }
    kept.push(r)
  }
  return { lines, kept, badLine: -1, badReason: '' }
}

/**
 * 当前应写入的下一个 seq：最后一条合法记录的 seq + 1（空文件 → 1）。**只读、无副作用**（F7）：
 * 不重写文件、不建备份、不创建目录。
 */
export function nextSeq(actions: readonly Pick<ActionRecord, 'seq'>[] | string): number {
  const list: readonly Pick<ActionRecord, 'seq'>[] = typeof actions === 'string' ? scanActionsFile(actions).kept : actions
  const last = list.length ? list[list.length - 1]!.seq : 0
  return (typeof last === 'number' && Number.isInteger(last) ? last : 0) + 1
}

/**
 * 追加一条动作到 `actions.jsonl`（append-only；自动 seq / actionId / at）。
 * 返回写入的完整 ActionRecord；非法字段抛 BrError('ACTION_INVALID') 且不写盘。
 */
export function appendAction(file: string, partial: ActionInput): ActionRecord {
  const existing = readActionsLenient(file)
  const seq = nextSeq(existing.actions)
  const at = partial.at ?? nowIso()
  const actor = partial.actor ?? 'editor'
  const source = partial.source ?? 'ui'
  const draft: Record<string, unknown> = { ...partial, seq, at, actor, source }
  draft.actionId = ''
  // actionId = act-<seq>-<hash8>：hash 取「除 actionId 外」的 canonical 内容（含 at、seq → 同输入确定）
  const hash8 = shortHash(canonical(draft), 8)
  const full = { ...draft, actionId: `act-${seq}-${hash8}` } as unknown as ActionRecord
  const v = validateAction(full)
  if (!v.ok) throw new BrError('ACTION_INVALID', `action 非法：${v.errors.join('；')}`)
  mkdirSync(dirname(file), { recursive: true })
  // F7：前一条没有以换行结尾（手写 / 截断残留）时先补一个换行，避免把新记录粘到上一行写坏
  let prefix = ''
  if (existsSync(file)) {
    const raw = readFileSync(file, 'utf8')
    if (raw.length > 0 && !raw.endsWith('\n')) prefix = '\n'
  }
  appendFileSync(file, prefix + JSON.stringify(full) + '\n', 'utf8')
  return full
}

/** 严格读取：坏 JSON / 非 ActionRecord / seq 不连续 → BrError。缺文件 → []。 */
export function readActions(file: string): ActionRecord[] {
  const lines = readLines(file)
  const out: ActionRecord[] = []
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i]!.trim()
    if (!t) continue
    let rec: unknown
    try {
      rec = JSON.parse(t)
    } catch (e) {
      throw new BrError('ACTIONS_CORRUPT', `${basename(file)} 第 ${i + 1} 行不是合法 JSON`, e)
    }
    const v = validateAction(rec)
    if (!v.ok) throw new BrError('ACTIONS_CORRUPT', `${basename(file)} 第 ${i + 1} 行不是合法 ActionRecord：${v.errors.join('；')}`)
    out.push(rec as ActionRecord)
  }
  checkSeq(out)
  return out
}

function checkSeq(actions: readonly ActionRecord[]): void {
  let last = 0
  for (const a of actions) {
    if (a.seq === last || a.seq < last) throw new BrError('SEQ_DUP', `actions seq 重复或乱序：${a.seq} 出现在 ${last} 之后（actionId=${a.actionId}）`)
    if (a.seq > last + 1) throw new BrError('SEQ_GAP', `actions seq 缺号：期望 ${last + 1}，实际 ${a.seq}（actionId=${a.actionId}）`)
    last = a.seq
  }
}

export interface LenientResult {
  actions: ActionRecord[]
  warning: string | null
  /** 被截断的行数（0 = 无损坏）；备份文件路径（无损坏为 null）。 */
  droppedLines: number
  backupFile: string | null
}

/**
 * 宽松读取（v1.7 §8A.4：末行截断或损坏 → 截断到最后一条合法 JSON、原文件备份为 `actions.corrupt-<ts>.jsonl`、告警）。
 *  - 缺文件 → `{ actions: [], warning: null }`；
 *  - 第 i 行起损坏（JSON 语法错 / 非 ActionRecord / seq 不连续）→ 保留前 i-1 条合法记录，重写文件（原子），备份原文件；
 *  - `offsetsAfter[cid] === null`（锚点失效标记）是合法值，不视为损坏（F1）；
 *  - `warning` 文案：`actions.jsonl: dropped N line(s) from line i (corrupt); backup → actions.corrupt-<ts>.jsonl`；
 *  - `warning` 非 null 时调用方应写入 `audit.json`。
 */
export function readActionsLenient(file: string): LenientResult {
  if (!existsSync(file)) return { actions: [], warning: null, droppedLines: 0, backupFile: null }
  const scanned = scanActionsFile(file)
  const { lines, kept, badLine, badReason } = scanned
  if (badLine < 0) return { actions: kept, warning: null, droppedLines: 0, backupFile: null }

  // 损坏恢复：备份原文件 → 截断写回（原子：写 tmp 再 rename）
  const ts = stamp()
  const dir = dirname(file)
  const base = basename(file).replace(/\.jsonl$/i, '')
  let backup = join(dir, `${base}.corrupt-${ts}.jsonl`)
  for (let n = 1; existsSync(backup); n++) backup = join(dir, `${base}.corrupt-${ts}-${n}.jsonl`)
  copyFileSync(file, backup)
  const keptText = kept.map(a => JSON.stringify(a)).join('\n') + (kept.length ? '\n' : '')
  // 原子替换（写 tmp → rename），与 util/json.writeJson 同法
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, keptText, 'utf8')
  renameSync(tmp, file)

  const droppedLines = lines.slice(badLine).filter(l => l.trim().length > 0).length
  const warning = `${basename(file)}: dropped ${droppedLines} line(s) from line ${badLine + 1} (${badReason}); backup → ${basename(backup)}`
  return { actions: kept, warning, droppedLines, backupFile: backup }
}

/**
 * 增量入口（docs/CONTRACTS.md §8 把 `applyAction` 记在 actions.ts 名下）：
 * 等价于 `effective.applyOne(effective, action)` —— 与全量 `replay(snapshot, [...actions, action])` 逐字段一致。
 */
export function applyAction(effective: EffectiveDocument, action: ActionRecord): EffectiveDocument {
  return applyOne(effective, action)
}
