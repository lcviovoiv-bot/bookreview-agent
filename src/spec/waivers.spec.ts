/**
 * src/spec/waivers.spec.ts —— v2.0 §3.6 第 4 条「结构化可过期豁免账本」的读取与校验。
 *
 * 账本文件：`spec/waivers.json`（唯一来源；本模块只读，不写）。
 * 每条豁免必须含：id / decision（docs/DECISIONS.md 的 D-0xx）/ subject / scope / reason /
 * expiresAt（失效里程碑，如 `B6-prod`）/ blocksWhenExpired。
 *
 * 到期判定：`expiresAt` 的里程碑序 <= `currentMilestone` 的序 → 已到期 → 门禁失败（自动失效）。
 * 这保证开发期妥协不会永久留存：里程碑推进即自动收紧。
 *
 * 约束：零外部依赖（只用 node:fs / node:path / node:url）；纯校验函数；只用可擦除 TS 语法。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 账本里的一条豁免。 */
export interface Waiver {
  readonly id: string
  /** 决策号（docs/DECISIONS.md，如 'D-054'） */
  readonly decision: string
  readonly subject: string
  readonly scope: string
  readonly reason: string
  /** 失效里程碑 id（必须在 milestones 里） */
  readonly expiresAt: string
  /** 到期后阻断什么 */
  readonly blocksWhenExpired: string
}

/** 里程碑声明（有序；序即时间序）。 */
export interface Milestone {
  readonly id: string
  readonly meaning: string
}

/** 账本文件形状。 */
export interface WaiverLedger {
  readonly schema: string
  readonly description: string
  /** 当前所处里程碑 */
  readonly currentMilestone: string
  readonly milestones: readonly Milestone[]
  readonly waivers: readonly Waiver[]
}

export const WAIVER_SCHEMA = 'bookreview/waivers/1'

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
export const WAIVERS_FILE = join(ROOT, 'spec', 'waivers.json')

export interface WaiverCheck {
  ok: boolean
  reasons: string[]
  /** 已到期的豁免 id（ok 时为空） */
  expired: string[]
}

/** 读账本（文件缺失 / JSON 非法 → 抛错，由调用方判定为门禁失败）。 */
export function loadWaiverLedger(file: string = WAIVERS_FILE): WaiverLedger {
  return JSON.parse(readFileSync(file, 'utf8')) as WaiverLedger
}

/** 里程碑序（未登记返回 -1）。 */
export function milestoneRank(ledger: WaiverLedger, id: string): number {
  return ledger.milestones.findIndex((m) => m.id === id)
}

/** 某豁免是否已到期（`expiresAt` 序 <= 当前里程碑序）。 */
export function isExpired(ledger: WaiverLedger, w: Waiver): boolean {
  const exp = milestoneRank(ledger, w.expiresAt)
  const cur = milestoneRank(ledger, ledger.currentMilestone)
  if (exp < 0 || cur < 0) return true // 未登记的里程碑一律按已到期（保守：宁可阻断）
  return exp <= cur
}

/**
 * 账本校验（ci-assert `waiver-not-expired` 与 tests/spec-contracts.test.ts 调用）。
 *
 * 判据：
 *  1. schema === 'bookreview/waivers/1'；
 *  2. milestones 非空、id 唯一；currentMilestone 在 milestones 里；
 *  3. waivers 每条字段齐备非空：id 唯一、decision 形如 `D-\d{3}`、subject / scope / reason /
 *     expiresAt / blocksWhenExpired 非空；
 *  4. 每条 expiresAt 在 milestones 里（否则按已到期处理 → 失败）；
 *  5. **无已到期豁免**（到期自动失效并阻断门禁）；
 *  6. 至少 1 条登记（空账本 = 没人在管豁免，视为门禁形同虚设）。
 */
export function checkWaivers(ledger: WaiverLedger = loadWaiverLedger()): WaiverCheck {
  const reasons: string[] = []
  const expired: string[] = []

  if (ledger.schema !== WAIVER_SCHEMA) reasons.push(`schema 应为 ${WAIVER_SCHEMA}，实测 ${String(ledger.schema)}`)

  const ms = Array.isArray(ledger.milestones) ? ledger.milestones : []
  if (ms.length === 0) reasons.push('milestones 为空')
  const msIds = ms.map((m) => m.id)
  if (new Set(msIds).size !== msIds.length) reasons.push(`milestones id 重复：${msIds.join(', ')}`)
  if (!msIds.includes(ledger.currentMilestone)) {
    reasons.push(`currentMilestone「${String(ledger.currentMilestone)}」不在 milestones 里`)
  }

  const ws = Array.isArray(ledger.waivers) ? ledger.waivers : []
  if (ws.length === 0) reasons.push('waivers 为空：豁免账本形同虚设')

  const ids = ws.map((w) => w.id)
  if (new Set(ids).size !== ids.length) reasons.push(`waiver id 重复：${ids.join(', ')}`)

  for (const w of ws) {
    const where = `豁免 ${w?.id ?? '(无 id)'}`
    if (typeof w?.id !== 'string' || w.id.trim() === '') { reasons.push(`${where}: 缺 id`); continue }
    if (!/^D-\d{3}$/.test(String(w.decision ?? ''))) reasons.push(`${where}: decision 应形如 D-0xx，实测 ${String(w.decision)}`)
    for (const f of ['subject', 'scope', 'reason', 'expiresAt', 'blocksWhenExpired'] as const) {
      const v = (w as unknown as Record<string, unknown>)[f]
      if (typeof v !== 'string' || v.trim() === '') reasons.push(`${where}: 缺 ${f}`)
    }
    if (!msIds.includes(w.expiresAt)) {
      reasons.push(`${where}: expiresAt「${String(w.expiresAt)}」不在 milestones 里（按已到期处理）`)
    }
    if (isExpired(ledger, w)) {
      expired.push(w.id)
      reasons.push(`${where}（${w.decision}）已于里程碑 ${w.expiresAt} 到期：必须修复或重新登记（阻断 ${w.blocksWhenExpired}）`)
    }
  }

  return { ok: reasons.length === 0, reasons, expired }
}
