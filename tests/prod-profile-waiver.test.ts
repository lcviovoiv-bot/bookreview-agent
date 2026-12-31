/**
 * tests/prod-profile-waiver.test.ts —— task-74：`eval/gate.ts --prod` 的 prod-profile 豁免语义。
 *
 * 口径（不得放宽底线守卫）：
 *  - `assertProdProfile` / `checkPackBaselines` 一字未改：dev-mock 或未达首版底线 → 原样阻断；
 *  - 2026-12-31（D-109）：M-K2 已补齐五类 2,777 条（> 3,150 底线）并升 `prod-baseline`，原 W-004
 *    豁免已从 `spec/waivers.json` 移除；本测试保留**临时探针豁免**的语义验证（冻结到期/目录/放行规则）；
 *  - 无豁免 / 豁免到期 / 目录不匹配 / 默认 packs（全 dev-mock）→ 仍然 FAIL。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  checkProdProfileWaiverSpec, checkProdProfileWithWaivers, checkWaivers, loadWaiverLedger, waiverForPack,
} from '../src/spec/waivers.spec.ts'
import type { ProdProfileCandidate, Waiver, WaiverLedger } from '../src/spec/waivers.spec.ts'
import type { PackEntry, PackManifest } from '../src/pack/types.ts'

function mk(packId: string, profile: 'dev-mock' | 'prod-baseline', entries: readonly PackEntry[]): ProdProfileCandidate {
  return { manifest: { packId, profile } as unknown as PackManifest, entries }
}

/** 仅供机制验证的临时探针豁免（不写入真实账本）。 */
function probeLedger(): WaiverLedger {
  const ledger = loadWaiverLedger()
  const probe: Waiver = {
    id: 'W-004', decision: 'D-109', subject: '机制自检用临时豁免',
    scope: 'tests/prod-profile-waiver.test.ts', reason: '仅验证禁用/到期/目录失效语义，不写入账本',
    expiresAt: 'B6-prod', blocksWhenExpired: 'prod-profile', packId: 'M-K2', packsDir: 'packs-prod',
  }
  return { ...ledger, waivers: [...ledger.waivers, probe] }
}

test('waivers：W-004 已移除（M-K2 达标，不再依赖豁免）', () => {
  const ledger = loadWaiverLedger()
  assert.equal(ledger.waivers.find((x) => x.id === 'W-004'), undefined)
  assert.equal(checkWaivers(ledger).ok, true, checkWaivers(ledger).reasons.join('；'))
  assert.equal(waiverForPack(ledger, 'M-K2', 'packs-prod'), null)
  assert.equal(waiverForPack(ledger, 'M-K2', 'packs'), null)
})

test('waivers：豁免到期 → 自动失效（临时探针）', () => {
  const ledger = probeLedger()
  const expired: WaiverLedger = { ...ledger, currentMilestone: 'B6-prod' }
  assert.equal(waiverForPack(expired, 'M-K2', 'packs-prod'), null)
  const gapped = [mk('M-K2', 'dev-mock', [])]
  assert.equal(checkProdProfileWithWaivers(gapped, expired, 'packs-prod').ok, false)
})

test('waivers：prod-profile 豁免语义六条自校验（无豁免/到期/目录不匹配 → FAIL；达底线 → PASS）', () => {
  const r = checkProdProfileWaiverSpec(loadWaiverLedger())
  assert.equal(r.ok, true, r.reasons.join('；'))
})

test('waivers：临时豁免放过 M-K2 但如实披露缺口，不掩盖其它包；M-K1 无豁免必须阻断', () => {
  const ledger = probeLedger()
  const k4: PackEntry[] = Array.from({ length: 4 }, (_, i) => ({ entryId: `s${i}`, packId: 'M-K4', kind: 'standard', meta: {} }) as PackEntry)
  const k3: PackEntry[] = Array.from({ length: 28_387 }, (_, i) => ({ entryId: `l${i}`, packId: 'M-K3', kind: 'law', meta: { status: '现行有效' } }) as PackEntry)
  const k2: PackEntry[] = Array.from({ length: 153 }, (_, i) => ({ entryId: `o${i}`, packId: 'M-K2', kind: 'org', meta: {} }) as PackEntry)
  const r = checkProdProfileWithWaivers([mk('M-K3', 'prod-baseline', k3), mk('M-K4', 'prod-baseline', k4), mk('M-K2', 'dev-mock', k2)], ledger, 'packs-prod')
  assert.equal(r.ok, true, r.blockers.join('；'))
  assert.equal(r.waived.length, 1)
  assert.equal(r.waived[0]!.waiverId, 'W-004')
  assert.ok(r.waived[0]!.reasons.some((x) => x.includes('M-K2/org: 153 < 2000')))
  assert.ok(r.waived[0]!.reasons.some((x) => x.includes('dev-mock')))
  // 若同时有一个未达底线的 M-K1（无豁免）→ 必须阻断
  const k1: PackEntry[] = Array.from({ length: 10 }, (_, i) => ({ entryId: `p${i}`, packId: 'M-K1', kind: 'place', meta: {} }) as PackEntry)
  const bad = checkProdProfileWithWaivers([mk('M-K1', 'prod-baseline', k1), mk('M-K2', 'dev-mock', k2)], ledger, 'packs-prod')
  assert.equal(bad.ok, false)
  assert.ok(bad.blockers.some((b) => b.includes('M-K1/place')))
})
