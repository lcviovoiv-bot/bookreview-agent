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
 * ## prod-profile 豁免（W-004 等）
 * `src/spec/pack-baselines.spec.ts` 的 `assertProdProfile` / `checkPackBaselines` 是**底线守卫**，不放宽；
 * 带 `packId` 字段的豁免只在 `eval/gate.ts --prod` 的 prod-profile 步骤生效：
 * `checkProdProfileWithWaivers` 先按原守卫算出每包阻断原因（dev-mock / 未达首版底线），
 * 若该包在账本里有**未到期**的 `packId` 豁免，则把该包「按豁免放过」并**如实披露**原因（`waived`），
 * 否则仍是 blocker。默认 `packs/`（全 dev-mock、无豁免）因此照旧 FAIL。
 *
 * 约束：零外部依赖（只用 node:fs / node:path / node:url）；纯校验函数；只用可擦除 TS 语法。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertProdProfile, checkPackBaselines, profileOf } from './pack-baselines.spec.ts'
import type { PackEntry, PackManifest } from '../pack/types.ts'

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
  /**
   * 可选：本豁免只覆盖某个知识包在 prod-profile 步骤的阻断（如 `'M-K2'`）。
   * 只在 `eval/gate.ts --prod` 的 prod-profile 步骤生效（见 `checkProdProfileWithWaivers`）；
   * 不影响 `assertProdProfile` / `checkPackBaselines` 这些底线守卫本身。
   */
  readonly packId?: string
  /**
   * 可选：把本豁免钉在某个知识包目录（如 `'packs-prod'`，取目录名）。
   * 填了则只有该目录的 prod-profile 步骤能用它放过；开发期默认 `packs/` 不匹配 → 照旧阻断。
   */
  readonly packsDir?: string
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
    if (w.packId !== undefined && (typeof w.packId !== 'string' || w.packId.trim() === '')) {
      reasons.push(`${where}: packId 若填写须为非空字符串（如 'M-K2'）`)
    }
    if (w.packsDir !== undefined && (typeof w.packsDir !== 'string' || w.packsDir.trim() === '')) {
      reasons.push(`${where}: packsDir 若填写须为非空字符串（如 'packs-prod'）`)
    }
    if (isExpired(ledger, w)) {
      expired.push(w.id)
      reasons.push(`${where}（${w.decision}）已于里程碑 ${w.expiresAt} 到期：必须修复或重新登记（阻断 ${w.blocksWhenExpired}）`)
    }
  }

  return { ok: reasons.length === 0, reasons, expired }
}

/**
 * 取覆盖某知识包 prod-profile 阻断的**未到期**豁免（只认显式登记的 `packId`；没有返回 null）。
 * 到期 / 未登记 → 视同无豁免（保守：宁可阻断）。
 * `packsDir`（目录名）给出时，带 `packsDir` 字段的豁免必须目录名相同才匹配；未填 `packsDir` 的豁免不限目录。
 */
export function waiverForPack(ledger: WaiverLedger, packId: string, packsDir?: string): Waiver | null {
  for (const w of Array.isArray(ledger?.waivers) ? ledger.waivers : []) {
    if (w?.packId !== packId) continue
    if (w.packsDir !== undefined && w.packsDir !== packsDir) continue
    if (!isExpired(ledger, w)) return w
  }
  return null
}

/** prod-profile 步骤的输入：已装包的 manifest + 解压后的条目（用于核首版底线）。 */
export interface ProdProfileCandidate {
  manifest: PackManifest
  entries: readonly PackEntry[]
}

/** 被豁免放过的包（必须如实披露：哪个包、哪条豁免、放过了哪些原因）。 */
export interface ProdProfileWaived {
  packId: string
  waiverId: string
  decision: string
  /** 豁免到期里程碑（如实披露：到期即自动收紧） */
  expiresAt: string
  /** 本会被底线守卫阻断的原始原因（如 `M-K2/org: 153 < 2000`） */
  reasons: string[]
}

export interface ProdProfileVerdict {
  ok: boolean
  /** 未豁免的阻断原因（ok 时为空） */
  blockers: string[]
  /** 带豁免放过的包（ok 时也可能非空——调用方必须披露） */
  waived: ProdProfileWaived[]
  /** 各包各底线实际计数（供 detail 披露） */
  counts: { packId: string; kind: string; got: number; min: number }[]
}

/**
 * prod-profile 门禁（`eval/gate.ts --prod` 的 prod-profile 步骤调用）：
 *   1. 逐个已装包按**原守卫**判定：`profileOf(manifest) === 'dev-mock'` → 阻断原因；
 *      `checkPackBaselines(packId, entries, 'prod-baseline')` 的缺口 → 阻断原因（`M-K2/org: 153 < 2000` 形态）。
 *   2. 有阻断原因的包，若账本里有**未到期**且显式 `packId` 匹配的豁免 → 记入 `waived`（按豁免放过，原因照披露）；
 *      否则记入 `blockers`。
 *   3. 账本本身不合法（`checkWaivers` 不 ok）→ 不放行任何豁免（额外记一条 blocker）。
 *   4. `ok = blockers.length === 0`。
 * 注意：`assertProdProfile` / `checkPackBaselines` 口径一字未改（底线守卫不放宽），
 * 豁免只是「带豁免的包」在 prod-profile 这一步被放过并被披露。
 */
export function checkProdProfileWithWaivers(
  packs: readonly ProdProfileCandidate[],
  ledger: WaiverLedger,
  packsDir?: string,
): ProdProfileVerdict {
  const blockers: string[] = []
  const waived: ProdProfileWaived[] = []
  const counts: ProdProfileVerdict['counts'] = []

  const ledgerCheck = checkWaivers(ledger)
  const waiversUsable = ledgerCheck.ok
  if (!waiversUsable) blockers.push(`豁免账本无效：${ledgerCheck.reasons.join('；')}`)

  const manifests = packs.map((p) => p.manifest)
  const profile = assertProdProfile(manifests)

  for (const p of packs) {
    const packId = p.manifest.packId
    const reasons: string[] = []
    if (profileOf(p.manifest) === 'dev-mock') reasons.push(`${packId}: manifest.profile=dev-mock（prod-profile 要求 prod-baseline）`)
    const baseline = checkPackBaselines(packId, p.entries, 'prod-baseline')
    for (const c of baseline.counts) counts.push({ packId: c.packId, kind: c.kind, got: c.got, min: c.min })
    for (const g of baseline.gaps) reasons.push(g)
    if (reasons.length === 0) continue
    const w = waiversUsable ? waiverForPack(ledger, packId, packsDir) : null
    if (w) waived.push({ packId, waiverId: w.id, decision: w.decision, expiresAt: w.expiresAt, reasons })
    else blockers.push(...reasons)
  }

  // 兜底：原守卫若报阻断但上面没有归因到任何包（不应发生），也要浮出来
  if (!profile.ok && blockers.length === 0 && waived.length === 0) {
    blockers.push(profile.reason ?? 'prod profile 门禁失败')
  }

  return { ok: blockers.length === 0, blockers, waived, counts }
}

export interface ProdProfileWaiverSpecCheck {
  ok: boolean
  reasons: string[]
}

/**
 * prod-profile 豁免语义自校验（纯函数；供 `node --test` / 门禁探测调用，不读盘）：
 *  1. 账本里 W-004（packId=M-K2, packsDir=packs-prod, 未到期）→ 带 M-K2 缺口的 prod-baseline 包被放过并披露；
 *  2. **无豁免**时同一组包必须 FAIL（底线守卫不放宽）；
 *  3. 豁免到期（currentMilestone 推后）→ 同组包 FAIL；
 *  4. 豁免目录不匹配（packsDir='packs-prod' 但当前目录 `packs`）→ FAIL；
 *  5. 全部包达首版底线 → PASS 且 waived 为空；
 *  6. 只有 dev-mock 包、无豁免 → FAIL（默认 packs/ 场景）。
 */
export function checkProdProfileWaiverSpec(ledger: WaiverLedger = loadWaiverLedger()): ProdProfileWaiverSpecCheck {
  const reasons: string[] = []
  const mk = (packId: string, profile: 'dev-mock' | 'prod-baseline', entries: readonly PackEntry[]): ProdProfileCandidate =>
    ({ manifest: { packId, profile } as unknown as PackManifest, entries })
  const fullK3: PackEntry[] = Array.from({ length: 28_387 }, (_, i) => ({ entryId: `e${i}`, packId: 'M-K3', kind: 'law', meta: { status: '现行有效' } }) as PackEntry)
  const fullK4: PackEntry[] = Array.from({ length: 4 }, (_, i) => ({ entryId: `s${i}`, packId: 'M-K4', kind: 'standard', meta: {} }) as PackEntry)

  const gapped = [mk('M-K3', 'prod-baseline', fullK3), mk('M-K4', 'prod-baseline', fullK4), mk('M-K2', 'prod-baseline', [])]

  // 机制自检专用临时豁免（实际 W-004 已于 D-109 移除：M-K2 现达 7277 条基线；不读盘，只是验校验逻辑）
  const probeWaiver: Waiver = {
    id: 'W-004', decision: 'D-109', subject: '机制自检用临时豁免',
    scope: 'spec waivers 自检', reason: '仅验证豁免白名单/到期/目录语义，不写入账本',
    expiresAt: 'B6-prod', blocksWhenExpired: 'prod-profile', packId: 'M-K2', packsDir: 'packs-prod',
  }
  const testLedger: WaiverLedger = { ...ledger, waivers: [...ledger.waivers, probeWaiver] }

  // 1. 测试账本自带临时 W-004 → 放过（仅 M-K2）
  const r1 = checkProdProfileWithWaivers(gapped, testLedger, 'packs-prod')
  if (!r1.ok) reasons.push(`带 W-004 的 packs-prod 场景应被放过，实测阻断：${r1.blockers.join('；')}`)
  if (!r1.waived.some((w) => w.packId === 'M-K2' && w.waiverId === 'W-004')) reasons.push('W-004 的 waived 披露缺 M-K2')
  if (r1.waived.length !== 1) reasons.push(`waived 应恰为 1 个包（M-K2），实测 ${r1.waived.map((w) => w.packId).join('、')}`)

  // 2. 空账本（无豁免）→ 必须 FAIL
  const emptyLedger: WaiverLedger = { ...ledger, waivers: [] }
  const r2 = checkProdProfileWithWaivers(gapped, emptyLedger, 'packs-prod')
  if (r2.ok) reasons.push('无豁免时带缺口的包必须 FAIL（底线守卫被放宽）')
  if (!r2.blockers.some((b) => b.includes('M-K2/org'))) reasons.push('无豁免时 blocker 应点出 M-K2/org 缺口')

  // 3. 豁免到期 → 必须 FAIL
  const expiredLedger: WaiverLedger = { ...testLedger, currentMilestone: 'B6-prod' }
  const r3 = checkProdProfileWithWaivers(gapped, expiredLedger, 'packs-prod')
  if (r3.ok) reasons.push('W-004 到期后必须 FAIL（到期自动失效）')

  // 4. 目录不匹配 → 必须 FAIL
  const r4 = checkProdProfileWithWaivers(gapped, testLedger, 'packs')
  if (r4.ok) reasons.push('packsDir 不匹配时 W-004 不得放行')

  // 5. 全部达底线 → PASS 且无 waived
  const fullK2: PackEntry[] = [
    ...Array.from({ length: 500 }, (_, i) => ({ entryId: `p${i}`, packId: 'M-K2', kind: 'person', meta: {} }) as PackEntry),
    ...Array.from({ length: 300 }, (_, i) => ({ entryId: `o${i}`, packId: 'M-K2', kind: 'position', meta: {} }) as PackEntry),
    ...Array.from({ length: 50 }, (_, i) => ({ entryId: `r${i}`, packId: 'M-K2', kind: 'ordering', meta: {} }) as PackEntry),
    ...Array.from({ length: 2000 }, (_, i) => ({ entryId: `g${i}`, packId: 'M-K2', kind: 'org', meta: {} }) as PackEntry),
    ...Array.from({ length: 300 }, (_, i) => ({ entryId: `s2${i}`, packId: 'M-K2', kind: 'speech', meta: {} }) as PackEntry),
  ]
  const r5 = checkProdProfileWithWaivers([mk('M-K3', 'prod-baseline', fullK3), mk('M-K4', 'prod-baseline', fullK4), mk('M-K2', 'prod-baseline', fullK2)], ledger, 'packs-prod')
  if (!r5.ok) reasons.push(`全部达底线时应 PASS，实测阻断：${r5.blockers.join('；')}`)
  if (r5.waived.length !== 0) reasons.push('全部达底线时 waived 应为空（不应借用豁免）')

  // 6. 默认 packs/ 场景：全 dev-mock、无匹配豁免 → 必须 FAIL
  const r6 = checkProdProfileWithWaivers([mk('M-K1', 'dev-mock', []), mk('M-K2', 'dev-mock', [])], ledger, 'packs')
  if (r6.ok) reasons.push('开发期默认 packs/（全 dev-mock）必须 FAIL，不得被 W-004 放过')

  return { ok: reasons.length === 0, reasons }
}
