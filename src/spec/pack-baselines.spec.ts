/**
 * src/spec/pack-baselines.spec.ts —— v2.0 §3.6「Spec-as-Code」注册表之四：K 包首版底线 + manifest profile 字段。
 *
 * 权威来源：
 *  - docs/plan/bookreview建设方案_大模型替代版_v1.7.md §5 / §9.2 B2D（首版底线）；
 *  - docs/DECISIONS.md D-054（M-K1 60,019 = place 30,000 + definition 30,000；M-K2 3,150 五类；
 *    M-K3 28,387 = 17,261 + 603 + 10,523 现行有效口径）；
 *  - 新版方案 docs/plan/bookreview_v2_upgrade_plan.md §3.6 第 1 条。
 *
 * ## 两条硬门
 *  1. **`prod-baseline` 不达底线 → 拒打包**：`assertPackBaselines(manifest, entries, 'prod-baseline')`
 *     任一 kind 计数低于底线即返回失败原因（打包 / CI / `eval/gate.ts --prod` 调用）。
 *  2. **运行期检出 `dev-mock` → 报告首页红框警示**：`packProfileWarning(manifest)` 返回警示文案；
 *     `eval/gate.ts --prod` 下 `dev-mock` 直接硬阻断（`assertProdProfile`）。
 *
 * ## profile 字段
 * `manifest.profile: 'dev-mock' | 'prod-baseline'`（`src/pack/types.ts` 新增可选字段，只增不改）。
 * 缺省视为 `dev-mock`（开发期安全默认：老包与 mock 包都不冒充生产基线）。
 *
 * 约束：零外部依赖；纯数据 + 纯函数；只用可擦除 TS 语法。
 */
import type { PackEntry, PackId, PackManifest } from '../pack/types.ts'

/** manifest.profile 的取值（冻结）。 */
export const PACK_PROFILES = ['dev-mock', 'prod-baseline'] as const
export type PackProfile = (typeof PACK_PROFILES)[number]

/** 缺省 profile：未声明即为开发期包（安全默认，不冒充生产基线）。 */
export const DEFAULT_PACK_PROFILE: PackProfile = 'dev-mock'

export function isPackProfile(v: unknown): v is PackProfile {
  return typeof v === 'string' && (PACK_PROFILES as readonly string[]).includes(v)
}

/** 读 manifest 的 profile（缺省 dev-mock）。 */
export function profileOf(manifest: Pick<PackManifest, 'profile'> | null | undefined): PackProfile {
  const p = manifest?.profile
  return isPackProfile(p) ? p : DEFAULT_PACK_PROFILE
}

/** 单条底线：某包某 kind 的最小条目数。 */
export interface PackBaseline {
  readonly packId: PackId
  readonly kind: string
  readonly min: number
  /** 口径出处 */
  readonly basis: string
  /** 计数口径：entries 里按 kind 计数；'status-现行有效' 表示还要满足 meta.status === '现行有效' */
  readonly filter?: 'status-现行有效'
}

/**
 * 首版底线注册表（D-054 / v1.7 §5、§9.2）。
 * M-K1 合计 60,019 = place 30,000 + definition 30,000；
 * M-K2 合计 3,150 = person 500 + position 300 + ordering 50 + org 2,000 + speech 300；
 * M-K3 现行有效 28,387 = 17,261 + 603 + 10,523；
 * M-K4 常用国标至少 4 条（开发期小样口径）。
 */
export const PACK_BASELINES: readonly PackBaseline[] = Object.freeze([
  { packId: 'M-K1', kind: 'place', min: 30_000, basis: 'v1.7 §9.2 B2D「M-K1 3 万地名」；D-054' },
  { packId: 'M-K1', kind: 'definition', min: 30_000, basis: 'v1.7 §9.2 B2D「辞书释义基线 ≥3 万词条」；D-054（non_authoritative）' },
  { packId: 'M-K2', kind: 'person', min: 500, basis: 'v1.7 §9.2「M-K2 五类名录：姓名 ≥500」' },
  { packId: 'M-K2', kind: 'position', min: 300, basis: 'v1.7 §9.2「M-K2 五类名录：职务 ≥300」' },
  { packId: 'M-K2', kind: 'ordering', min: 50, basis: 'v1.7 §9.2「M-K2 五类名录：排序 ≥50 组」' },
  { packId: 'M-K2', kind: 'org', min: 2_000, basis: 'v1.7 §9.2「M-K2 五类名录：全称 ≥2,000」' },
  { packId: 'M-K2', kind: 'speech', min: 300, basis: 'v1.7 §9.2「M-K2 五类名录：片段 ≥300」' },
  { packId: 'M-K3', kind: 'law', min: 28_387, filter: 'status-现行有效', basis: 'v1.7 §9.2 B2D「M-K3 ≈2.8 万件（17,261 + 603 + 10,523）」；D-054' },
  { packId: 'M-K4', kind: 'standard', min: 4, basis: 'D-054「M-K4 常用国标至少覆盖四个核心标准条目」' },
] as const satisfies readonly PackBaseline[])

/**
 * 冻结的合计口径（D-054；用于自校验）。
 * 合计 = 该包**条目总数**口径：`底线之和 + 非底线 kind 的条目数`。
 * M-K1 60,019 = place 30,000 + definition 30,000 + 非底线 19（typo_pair 9 + norm_word 6 + era 4）。
 */
export const PACK_BASELINE_TOTALS: Readonly<Partial<Record<PackId, number>>> = Object.freeze({
  'M-K1': 60_019,
  'M-K2': 3_150,
  'M-K3': 28_387,
  'M-K4': 4,
})

/**
 * 合计口径里的**非底线 kind** 条目数（D-054 合计含它们；方案未给这些 kind 的首版底线，故只登记计数、不设门槛）。
 * 自校验要求：各包 `底线之和 + 非底线计数 === 冻结合计`。
 */
export const PACK_NON_BASELINE_ENTRIES: Readonly<Partial<Record<PackId, number>>> = Object.freeze({
  'M-K1': 19, // typo_pair 9 + norm_word 6 + era 4（tools/build-mock-packs.ts mockK1Entries）
})

export interface BaselineResult {
  ok: boolean
  /** 缺口列表（`M-K1/place: 12 < 30000` 形态）；ok 时为空 */
  gaps: string[]
  /** 各底线的实际计数（供报告 / 打包日志披露） */
  counts: { packId: PackId; kind: string; got: number; min: number }[]
}

/** 统计一个包内某 kind 的条目数（按 filter 口径）。 */
export function countKind(entries: readonly PackEntry[], kind: string, filter?: PackBaseline['filter']): number {
  let n = 0
  for (const e of entries) {
    if (!e || typeof e !== 'object' || e.kind !== kind) continue
    if (filter === 'status-现行有效') {
      const status = (e.meta as Record<string, unknown> | undefined)?.['status']
      if (status !== '现行有效') continue
    }
    n++
  }
  return n
}

/**
 * 校验一个包的条目是否达首版底线。
 * `profile === 'prod-baseline'` 时**不达底线即失败**（拒打包）；`dev-mock` 时也返回缺口（仅供披露，不阻断）。
 */
export function checkPackBaselines(
  packId: PackId,
  entries: readonly PackEntry[],
  profile: PackProfile = DEFAULT_PACK_PROFILE,
): BaselineResult {
  const rows = PACK_BASELINES.filter((b) => b.packId === packId)
  const counts: BaselineResult['counts'] = []
  const gaps: string[] = []
  for (const b of rows) {
    const got = countKind(entries, b.kind, b.filter)
    counts.push({ packId: b.packId, kind: b.kind, got, min: b.min })
    if (got < b.min) gaps.push(`${b.packId}/${b.kind}${b.filter ? `(${b.filter})` : ''}: ${got} < ${b.min}`)
  }
  // prod-baseline：缺口即失败；dev-mock：缺口只披露，不阻断（开发期 mock 包允许低于底线）
  const ok = profile === 'prod-baseline' ? gaps.length === 0 : true
  return { ok, gaps, counts }
}

/**
 * 打包 / CI 门禁：按 manifest.profile 判定是否拒打包。
 * - `prod-baseline` 不达底线 → 拒（返回 ok:false + gaps）；
 * - `dev-mock` → 放行，但在 warnings 里留下「开发期包，不得用于生产交付」记录；
 * - profile 非法（非 'dev-mock' / 'prod-baseline'）→ 拒。
 */
export function assertPackBaselines(manifest: PackManifest, entries: readonly PackEntry[]): BaselineResult & { warnings: string[]; profile: PackProfile } {
  const raw = (manifest as unknown as Record<string, unknown>).profile
  const warnings: string[] = []
  if (raw !== undefined && !isPackProfile(raw)) {
    return {
      ok: false,
      gaps: [`manifest.profile 非法：${String(raw)}（应为 ${PACK_PROFILES.join(' | ')}）`],
      counts: [],
      warnings,
      profile: DEFAULT_PACK_PROFILE,
    }
  }
  const profile = profileOf(manifest)
  const r = checkPackBaselines(manifest.packId, entries, profile)
  if (profile === 'dev-mock') {
    warnings.push(`知识包 ${manifest.packId} 为 dev-mock（开发期合成数据，非权威）：不得用于生产交付`)
    if (r.gaps.length > 0) warnings.push(`dev-mock 未达首版底线（不阻断）：${r.gaps.join('；')}`)
  }
  return { ...r, warnings, profile }
}

/** 运行期检出 dev-mock 时的报告首页红框警示文案（确定性；无包时返回 null）。 */
export function packProfileWarning(manifests: readonly PackManifest[]): string | null {
  const mocks = manifests.filter((m) => profileOf(m) === 'dev-mock').map((m) => m.packId)
  if (mocks.length === 0) return null
  return `知识包为开发期 mock 数据（dev-mock）：${mocks.join('、')}。条目为程序化合成、非权威，未达首版底线，仅用于机制验证，不得作为生产交付依据。`
}

/** 生产门禁（`eval/gate.ts --prod`）：任何 dev-mock 包 → 硬阻断。 */
export function assertProdProfile(manifests: readonly PackManifest[]): { ok: boolean; reason?: string } {
  const mocks = manifests.filter((m) => profileOf(m) === 'dev-mock')
  if (mocks.length === 0) return { ok: true }
  return { ok: false, reason: `生产门禁阻断：存在 dev-mock 知识包 ${mocks.map((m) => m.packId).join('、')}（须全部为 prod-baseline 且达首版底线）` }
}

export interface BaselineSpecCheck {
  ok: boolean
  reasons: string[]
}

/**
 * 注册表自校验（ci-assert `spec-registry-consistency` 调用）：底线数字必须与 D-054 / v1.7 §9.2 的合计口径一致。
 * 判据：
 *  1. 同一 packId 的各 kind 底线之和 = 冻结合计（M-K1 60,019 / M-K2 3,150 / M-K3 28,387 / M-K4 4）；
 *  2. 每个包至少 1 条底线；
 *  3. `PACK_PROFILES` 恰为两项且缺省为 dev-mock；
 *  4. 空条目集在 prod-baseline 下必须判失败（门禁真的在拦）。
 */
export function checkPackBaselinesSpec(): BaselineSpecCheck {
  const reasons: string[] = []

  const packs = [...new Set(PACK_BASELINES.map((b) => b.packId))]
  for (const packId of packs) {
    const rows = PACK_BASELINES.filter((b) => b.packId === packId)
    const sum = rows.reduce((s, b) => s + b.min, 0) + (PACK_NON_BASELINE_ENTRIES[packId] ?? 0)
    const want = PACK_BASELINE_TOTALS[packId]
    if (want === undefined) reasons.push(`包 ${packId} 缺冻结合计`)
    else if (sum !== want) reasons.push(`包 ${packId} 底线之和 ${sum}（含非底线 kind ${PACK_NON_BASELINE_ENTRIES[packId] ?? 0}）与冻结合计 ${want} 不一致`)
  }
  for (const packId of Object.keys(PACK_BASELINE_TOTALS) as PackId[]) {
    if (!packs.includes(packId)) reasons.push(`包 ${packId} 无任何底线登记`)
  }

  if (PACK_PROFILES.length !== 2 || PACK_PROFILES[0] !== 'dev-mock' || PACK_PROFILES[1] !== 'prod-baseline') {
    reasons.push(`PACK_PROFILES 应为 ['dev-mock','prod-baseline']，实测 ${PACK_PROFILES.join(',')}`)
  }
  if (DEFAULT_PACK_PROFILE !== 'dev-mock') reasons.push('缺省 profile 必须是 dev-mock（安全默认）')

  const empty = checkPackBaselines('M-K1', [], 'prod-baseline')
  if (empty.ok) reasons.push('prod-baseline 下空条目集必须判失败（门禁失效）')
  const emptyMock = checkPackBaselines('M-K1', [], 'dev-mock')
  if (!emptyMock.ok) reasons.push('dev-mock 下缺口不应阻断（开发期包允许低于底线）')

  const bad = assertPackBaselines({ profile: 'prod' } as unknown as PackManifest, [])
  if (bad.ok) reasons.push('非法 profile 必须被 assertPackBaselines 拒绝')

  return { ok: reasons.length === 0, reasons }
}
