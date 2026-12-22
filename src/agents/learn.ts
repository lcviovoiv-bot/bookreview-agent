/**
 * src/agents/learn.ts —— 反馈学习：编辑处置记录 → 可交人审的候选补丁（B5 反馈环）。
 *
 * 口径：
 *  - 无 llm → 纯统计降级（按 ruleId 统计 dismiss / adopt / edit 次数），calls = 0；
 *  - 有 llm → `renderPrompt('LEARN', …)`（首行 `TASK: LEARN`）+ `llm.chatJson(..., { temperature: 0 })`；
 *    返回 `{ candidates: [{kind, ruleId?, wrong?, right?, reason}] }`；解析失败 / 形状不符 → warnings + 统计降级；
 *  - 候选只写 `outDir/learn-candidates.jsonl`（append），**由人审入库**（红线 §7.6：词库与知识包只由人审入库）。
 *
 * 运行时：Node 24 原生 TS（仅可擦除语法），只用 node:* 内置模块。
 */
import { join, resolve } from 'node:path'

import type { ActionRecord } from '../contracts.ts'
import type { ChangeRecord } from '../edit/types.ts'
import type { LlmClient } from '../llm/index.ts'
import { prefixFirstMessages } from '../llm/index.ts'
import { appendJsonl } from '../util/json.ts'
import { renderPromptSegments } from './prompts.ts'

export type LearnKind = 'whitelist' | 'lexicon' | 'rule'

export interface LearnCandidate {
  kind: LearnKind
  ruleId?: string
  /** lexicon 候选：错 → 对 */
  wrong?: string
  right?: string
  /** 统计降级时的出现次数 */
  count?: number
  /** 建议动作（人读） */
  suggest?: string
  reason?: string
}

export interface RunLearnInput {
  outDir: string
  actions?: ActionRecord[]
  changes?: ChangeRecord[]
  llm?: LlmClient
  now?: Date
}

export interface RunLearnResult {
  candidates: LearnCandidate[]
  calls: number
  warnings: string[]
}

const KINDS: readonly LearnKind[] = ['whitelist', 'lexicon', 'rule']

function ruleIdOfAction(a: ActionRecord, ruleByComment: Map<string, string>): string {
  return (a.commentId && ruleByComment.get(a.commentId)) || a.basisRef || '(no-rule)'
}

/** 从 changes 反查 commentId → ruleId（actions 里没有 basis 时用）。 */
function ruleIndex(changes: readonly ChangeRecord[]): Map<string, string> {
  const m = new Map<string, string>()
  for (const c of changes) {
    if (c.commentId && c.ruleId) m.set(c.commentId, c.ruleId)
  }
  return m
}

/** 纯统计降级：按 ruleId 统计 dismiss / adopt / edit。 */
function statisticalCandidates(actions: readonly ActionRecord[], changes: readonly ChangeRecord[]): LearnCandidate[] {
  const ruleByComment = ruleIndex(changes)
  const stats = new Map<string, { dismiss: number; adopt: number; edit: number }>()
  const bump = (ruleId: string, k: 'dismiss' | 'adopt' | 'edit'): void => {
    const cur = stats.get(ruleId) ?? { dismiss: 0, adopt: 0, edit: 0 }
    cur[k] += 1
    stats.set(ruleId, cur)
  }
  const cancelled = new Set(actions.filter(a => a.action === 'undo' && a.targetActionId).map(a => a.targetActionId as string))
  const editedIds = new Set<string>()
  for (const a of actions) {
    if (cancelled.has(a.actionId)) continue
    if (a.action === 'edit' && a.commentId) editedIds.add(a.commentId)
  }
  for (const a of actions) {
    if (cancelled.has(a.actionId)) continue
    if (a.action === 'dismiss') bump(ruleIdOfAction(a, ruleByComment), 'dismiss')
    else if (a.action === 'adopt') bump(ruleIdOfAction(a, ruleByComment), 'adopt')
    else if (a.action === 'edit') bump(ruleIdOfAction(a, ruleByComment), 'edit')
  }

  const out: LearnCandidate[] = []
  for (const [ruleId, s] of [...stats.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1))) {
    if (s.dismiss > 0) {
      out.push({
        kind: 'whitelist',
        ruleId,
        count: s.dismiss,
        suggest: `该规则被驳回 ${s.dismiss} 次，建议人审是否加白名单`,
        reason: `dismiss×${s.dismiss}`,
      })
    }
    if (s.edit > 0) {
      out.push({
        kind: 'lexicon',
        ruleId,
        count: s.edit,
        suggest: `该规则被手改 ${s.edit} 次，建议人审补词表/混淆对`,
        reason: `edit×${s.edit}`,
      })
    }
    if (s.adopt > 0) {
      out.push({
        kind: 'rule',
        ruleId,
        count: s.adopt,
        suggest: `该规则被采纳 ${s.adopt} 次（${[...editedIds].length} 条手改不计入），可作为规则有效性的正面证据`,
        reason: `adopt×${s.adopt}`,
      })
    }
  }
  return out
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** 把模型返回（`{candidates:[...]}` 或 `{patch:[...]}`）归一成 LearnCandidate[]；形状不符返回 null。 */
function parseCandidates(value: unknown): LearnCandidate[] | null {
  if (!isRecord(value)) return null
  const raw = value.candidates ?? value.patch
  if (!Array.isArray(raw)) return null
  const out: LearnCandidate[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const kind = String(item.kind ?? '') as LearnKind
    if (!KINDS.includes(kind)) continue
    const c: LearnCandidate = { kind }
    if (typeof item.ruleId === 'string' && item.ruleId) c.ruleId = item.ruleId
    if (typeof item.key === 'string' && item.key && c.ruleId === undefined) c.ruleId = item.key
    if (typeof item.wrong === 'string') c.wrong = item.wrong
    else if (typeof item.value === 'string' && kind === 'lexicon') c.right = item.value
    if (typeof item.right === 'string') c.right = item.right
    if (typeof item.reason === 'string') c.reason = item.reason
    if (typeof item.count === 'number' && Number.isFinite(item.count)) c.count = item.count
    if (typeof item.suggest === 'string') c.suggest = item.suggest
    out.push(c)
  }
  return out
}

/**
 * 学习入口。始终写 `outDir/learn-candidates.jsonl`（append）；返回候选、LLM 调用次数与告警。
 */
export async function runLearn(input: RunLearnInput): Promise<RunLearnResult> {
  const actions = input.actions ?? []
  const changes = input.changes ?? []
  const warnings: string[] = []
  let candidates: LearnCandidate[] | null = null
  let calls = 0

  if (input.llm) {
    try {
      const feedback = JSON.stringify({
        actions: actions.map(a => ({
          action: a.action,
          commentId: a.commentId ?? '',
          ruleId: a.basisRef ?? '',
          at: a.at,
          before: a.before?.text ?? null,
          after: a.after?.text ?? null,
        })),
        changes: changes.map(c => ({
          commentId: c.commentId,
          channel: c.channel,
          ruleId: c.ruleId ?? '',
          lexiconEntry: c.lexiconEntry ?? '',
          old: c.old,
          new: c.new,
        })),
      })
      const prompt = renderPromptSegments('LEARN', {
        feedback,
        actions: JSON.stringify(actions),
        changes: JSON.stringify(changes),
      })
      const res = await input.llm.chatJson<unknown>(prefixFirstMessages(prompt), { temperature: 0 })
      calls = res?.result?.calls ?? 1
      const parsed = parseCandidates(res?.value)
      if (parsed === null) {
        warnings.push('LEARN 返回形状不符（缺 candidates 数组），降级为统计候选')
      } else {
        candidates = parsed
      }
    } catch (e) {
      warnings.push(`LEARN 调用失败，降级为统计候选：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  if (candidates === null) candidates = statisticalCandidates(actions, changes)

  const file = join(resolve(input.outDir), 'learn-candidates.jsonl')
  const at = (input.now ?? new Date()).toISOString()
  for (const c of candidates) appendJsonl(file, { ...c, at })
  if (candidates.length === 0) appendJsonl(file, { kind: 'rule', count: 0, suggest: '无候选（无可用反馈记录）', at })

  return { candidates, calls, warnings }
}
