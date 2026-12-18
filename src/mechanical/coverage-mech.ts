/**
 * src/mechanical/coverage-mech.ts —— 机械层扫描覆盖账本（coverage-mechanical.json，B2-02）。
 *
 * 口径（docs/CONTRACTS.md §3、方案 v1.7 §9.3「锚点 / 覆盖 / 对齐」）：
 *  - 机械层覆盖：100% 块扫描；`coverage-mechanical.json` 的块数 == `bookmap.json` 的块数。
 *  - runMechanicalCoverage(bm, findings, errors, scannedBlockIds?) →
 *      { scannedBlocks, totalBlocks, scannedRatio, errors, failedCheckers }
 *    · totalBlocks   = bm.blocks.length（BookMap 全部块，含 excluded 块）；
 *    · scannedBlocks = 本轮扫描实际覆盖的块数（缺省 = 全部块；调用方可传 scannedBlockIds 精确指定）；
 *    · scannedRatio  = totalBlocks === 0 ? 1 : scannedBlocks / totalBlocks（0–1，保留全精度）；
 *    · errors        = MechError[]（原样透传，供首页「未完成」披露）；
 *    · failedCheckers = errors 的 checkerId 去重列表（M6：有检查器抛错的项标「未完成」）。
 *  - `MechanicalCoverageDetail` 在冻结的 `MechanicalCoverage` 上只增 `failedCheckers` 字段（结构子类型，
 *    可赋给 `MechanicalCoverage`）；`coverageComplete` 要求 errors 为空（有检查器失败就不算 100% 完成）。
 *  - 纯函数、确定性、不写盘。
 */
import type { BookMap } from '../contracts.ts'
import type { MechanicalCoverage, MechError } from './types.ts'

/** MechanicalCoverage + failedCheckers（在冻结类型上只增可选字段，可赋值给 MechanicalCoverage）。 */
export interface MechanicalCoverageDetail extends MechanicalCoverage {
  /** 本轮抛错的检查器 id（去重、保持首次出现序）；空数组 = 全部检查器正常完成。 */
  failedCheckers: string[]
}

/**
 * 计算机械层覆盖账本。
 * @param bm BookMap
 * @param findings 本轮机械层 findings（仅透传统计输入，不参与块数计算）
 * @param errors 本轮检查器异常列表
 * @param scannedBlockIds 可选：本轮实际扫描过的 blockId 集合（缺省视为全部块都被扫描）
 */
export function runMechanicalCoverage(
  bm: BookMap,
  findings: readonly unknown[] = [],
  errors: readonly MechError[] = [],
  scannedBlockIds?: Iterable<string>,
): MechanicalCoverageDetail {
  const all = Array.isArray(bm?.blocks) ? bm.blocks : []
  const totalBlocks = all.length
  let scannedBlocks: number
  if (scannedBlockIds !== undefined) {
    const scanned = new Set<string>()
    for (const id of scannedBlockIds) if (typeof id === 'string') scanned.add(id)
    // 只计 bm 里真实存在的块
    let n = 0
    for (const b of all) if (b && scanned.has(b.blockId)) n++
    scannedBlocks = n
  } else {
    // 缺省：runMechanical 对全部块都跑了一遍规则扫描（excluded 块显式跳过规则，但仍在覆盖账本内）
    scannedBlocks = totalBlocks
  }
  const scannedRatio = totalBlocks === 0 ? 1 : scannedBlocks / totalBlocks
  void findings
  const failed: string[] = []
  const seen = new Set<string>()
  for (const e of errors) {
    const id = String(e?.checkerId ?? '')
    if (!seen.has(id)) {
      seen.add(id)
      failed.push(id)
    }
  }
  return {
    scannedBlocks,
    totalBlocks,
    scannedRatio,
    errors: errors.map((e) => ({ checkerId: String(e.checkerId), message: String(e.message) })),
    failedCheckers: failed,
  }
}

/**
 * 覆盖账本是否满足「100% 块扫描」验收：scannedBlocks === totalBlocks 且没有检查器抛错
 * （errors 为空 / failedCheckers 为空——有检查器失败的运行标「未完成」，不算覆盖完成）。
 */
export function coverageComplete(c: MechanicalCoverage): boolean {
  const failed = (c as Partial<MechanicalCoverageDetail>).failedCheckers
  const hasFailed = Array.isArray(failed) ? failed.length > 0 : false
  if (hasFailed) return false
  if (Array.isArray(c.errors) && c.errors.length > 0) return false
  return c.totalBlocks === 0 || c.scannedBlocks === c.totalBlocks
}
