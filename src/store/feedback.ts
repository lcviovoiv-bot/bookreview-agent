/**
 * src/store/feedback.ts —— 反馈沉淀：actions / effective / changes → 白名单条目 + 词表候选 + 案例台账（B5 反馈环）。
 *
 * 口径（v1.7 §8 / §8A.4）：
 *  - 白名单键 = `ruleId + '|' + (lexiconEntry ?? '') + '|' + sha1(±20 字归一化上下文).slice(0,12)`，
 *    上下文取 comment.location.book.quoteSelector 的 prefix / exact / suffix 拼接后 NFKC + 压缩空白；
 *  - 白名单来源**仅 `dismiss` 动作**（且该 commentId 的 dismiss 未被 undo）；
 *  - `adopt` 且未 `edit` → cases 记 `adopted`（规则采纳计数，ruleId 维度）；
 *    `edited` → cases 记 `edited`（**不进白名单、不计采纳**）；`seen` → cases 记 `seen`；
 *  - 词表候选 = edited 的 old → new 文本对（去重，≤ 50 条）；
 *  - 只产出候选与台账，**由人审入库**（不改词库 / 规则源码）。
 *
 * 运行时：Node 24 原生 TS（仅可擦除语法），只用 node:* 内置模块。
 */
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'

import type { ActionRecord, EffectiveDocument, ReviewComment } from '../contracts.ts'
import type { ChangeRecord } from '../edit/types.ts'
import { appendJsonl, readJsonOr, writeJson } from '../util/json.ts'

export type WhitelistScope = 'bookid' | 'global'

export interface WhitelistEntry {
  /** `ruleId|lexiconEntry|ctxHash12` */
  key: string
  ruleId: string
  lexiconEntry: string
  scope: WhitelistScope
  createdAt: string
}

export interface WhitelistFile {
  bookId: string
  entries: WhitelistEntry[]
}

export interface LexiconCandidate {
  wrong: string
  right: string
  ruleId: string
  lexiconEntry: string
  commentId: string
  at: string
}

export interface CaseRecord {
  commentId: string
  ruleId: string
  lexiconEntry: string
  outcome: 'adopted' | 'edited' | 'dismissed' | 'seen'
  at: string
  /** edited 时的 old → new */
  wrong?: string
  right?: string
}

export interface IngestFeedbackInput {
  outDir: string
  actions: ActionRecord[]
  effective?: EffectiveDocument
  changes?: ChangeRecord[]
  stateDir?: string
}

export interface IngestFeedbackResult {
  whitelist: WhitelistEntry[]
  lexicon: LexiconCandidate[]
  cases: CaseRecord[]
  written: string[]
}

const MAX_LEXICON = 50
const CONTEXT_RADIUS = 20

/** 归一化上下文：prefix + exact + suffix 拼接 → NFKC → 压缩空白。 */
export function normalizeContext(c: Pick<ReviewComment, 'location'>): string {
  const q = c.location?.book?.quoteSelector
  const raw = [q?.prefix ?? '', q?.exact ?? '', q?.suffix ?? ''].join('')
  return raw.normalize('NFKC').replace(/\s+/g, ' ').trim()
}

/** ±20 字上下文指纹（sha1 前 12 位）。 */
export function contextHash(c: Pick<ReviewComment, 'location'>): string {
  return createHash('sha1').update(normalizeContext(c)).digest('hex').slice(0, 12)
}

/** 白名单键（稳定：同一 comment 的同一规则永远同键）。 */
export function whitelistKey(ruleId: string, lexiconEntry: string | undefined, ctxHash12: string): string {
  return `${ruleId}|${lexiconEntry ?? ''}|${ctxHash12}`
}

/** 被 undo 撤销的 actionId 集合。 */
function cancelledIds(actions: readonly ActionRecord[]): Set<string> {
  const cancelled = new Set<string>()
  for (const a of actions) {
    if (a.action === 'undo' && a.targetActionId) cancelled.add(a.targetActionId)
  }
  return cancelled
}

function readWhitelist(file: string, bookId: string): WhitelistFile {
  const raw = readJsonOr<WhitelistFile | null>(file, null)
  if (!raw || !Array.isArray(raw.entries)) return { bookId, entries: [] }
  return { bookId: raw.bookId ?? bookId, entries: raw.entries }
}

/**
 * 反馈沉淀入口。写 `outDir/whitelist.json`（合并已有）、`outDir/feedback-cases.jsonl`（append）、
 * `outDir/lexicon-candidates.json`；`stateDir` 若给出则额外写一份 `stateDir/whitelist.json`（跨书沉淀）。
 */
export function ingestFeedback(input: IngestFeedbackInput): IngestFeedbackResult {
  const outDir = resolve(input.outDir)
  const effective = input.effective
  const bookId = effective?.bookId ?? 'unknown'
  const actions = input.actions ?? []
  const cancelled = cancelledIds(actions)

  const byId = new Map<string, ReviewComment>()
  for (const c of effective?.comments ?? []) byId.set(c.commentId, c)

  const live = actions.filter(a => !cancelled.has(a.actionId))

  // ---- 每个 commentId 的最终处置（按 seq 取最后一条有效动作） ----
  const finalAction = new Map<string, ActionRecord>()
  for (const a of live) {
    if (!a.commentId) continue
    if (a.action === 'adopt' || a.action === 'dismiss' || a.action === 'edit' || a.action === 'seen') {
      finalAction.set(a.commentId, a)
    }
  }
  const editedIds = new Set(live.filter(a => a.action === 'edit' && a.commentId).map(a => a.commentId as string))
  const dismissedIds = new Set(live.filter(a => a.action === 'dismiss' && a.commentId).map(a => a.commentId as string))

  const cases: CaseRecord[] = []
  const whitelist: WhitelistEntry[] = []
  const lexicon: LexiconCandidate[] = []
  const lexSeen = new Set<string>()

  // ---- 白名单：仅 dismiss（且该 commentId 未被 undo 掉 dismiss） ----
  for (const a of live) {
    if (a.action !== 'dismiss' || !a.commentId) continue
    if (editedIds.has(a.commentId)) continue
    const c = byId.get(a.commentId)
    if (!c) continue
    const ruleId = c.basis?.ruleId ?? ''
    const lexiconEntry = c.basis?.lexiconEntry ?? ''
    whitelist.push({
      key: whitelistKey(ruleId, lexiconEntry, contextHash(c)),
      ruleId,
      lexiconEntry,
      scope: 'bookid',
      createdAt: a.at,
    })
  }

  // ---- 案例台账 + 词表候选 ----
  for (const [cid, a] of finalAction) {
    const c = byId.get(cid)
    const ruleId = c?.basis?.ruleId ?? ''
    const lexiconEntry = c?.basis?.lexiconEntry ?? ''
    const at = a.at
    if (a.action === 'edit') {
      const wrong = a.before?.text ?? ''
      const right = a.after?.text ?? ''
      cases.push({ commentId: cid, ruleId, lexiconEntry, outcome: 'edited', at, wrong, right })
      const k = `${wrong}\u0000${right}`
      if (wrong && right && wrong !== right && !lexSeen.has(k) && lexicon.length < MAX_LEXICON) {
        lexSeen.add(k)
        lexicon.push({ wrong, right, ruleId, lexiconEntry, commentId: cid, at })
      }
      continue
    }
    if (a.action === 'dismiss') {
      cases.push({ commentId: cid, ruleId, lexiconEntry, outcome: 'dismissed', at })
      continue
    }
    if (a.action === 'seen') {
      cases.push({ commentId: cid, ruleId, lexiconEntry, outcome: 'seen', at })
      continue
    }
    if (a.action === 'adopt') {
      // adopt 且未 edit → 规则采纳计数；edited 不计采纳
      if (editedIds.has(cid) || dismissedIds.has(cid)) continue
      cases.push({ commentId: cid, ruleId, lexiconEntry, outcome: 'adopted', at })
    }
  }

  // ---- 落盘 ----
  const written: string[] = []
  const wlFile = join(outDir, 'whitelist.json')
  const existing = readWhitelist(wlFile, bookId)
  const merged = new Map<string, WhitelistEntry>()
  for (const e of existing.entries) merged.set(e.key, e)
  for (const e of whitelist) if (!merged.has(e.key)) merged.set(e.key, e)
  const mergedList = [...merged.values()].sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0))
  writeJson(wlFile, { bookId, entries: mergedList } satisfies WhitelistFile)
  written.push(wlFile)

  const casesFile = join(outDir, 'feedback-cases.jsonl')
  for (const rec of cases) appendJsonl(casesFile, rec)
  written.push(casesFile)

  const lexFile = join(outDir, 'lexicon-candidates.json')
  writeJson(lexFile, { bookId, count: lexicon.length, candidates: lexicon })
  written.push(lexFile)

  if (input.stateDir) {
    const stateFile = join(resolve(input.stateDir), 'whitelist.json')
    const stateExisting = readWhitelist(stateFile, bookId)
    const stateMerged = new Map<string, WhitelistEntry>()
    for (const e of stateExisting.entries) stateMerged.set(e.key, e)
    for (const e of whitelist) if (!stateMerged.has(e.key)) stateMerged.set(e.key, e)
    writeJson(stateFile, {
      bookId,
      entries: [...stateMerged.values()].sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0)),
    } satisfies WhitelistFile)
    written.push(stateFile)
  }

  return { whitelist: mergedList, lexicon, cases, written }
}

/** 规则维度的采纳计数（供 learn / 报告使用）。 */
export function adoptionCounts(cases: readonly CaseRecord[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const c of cases) {
    if (c.outcome !== 'adopted') continue
    const k = c.ruleId || '(no-rule)'
    out[k] = (out[k] ?? 0) + 1
  }
  return out
}
