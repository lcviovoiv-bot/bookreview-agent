/**
 * src/format/plan.ts —— 格式调整计划的汇总与产物落盘（B5F）。
 *
 * 产物（outDir/format/）：plan.json / coverage.json / conflicts.json / rules.json / needs-review.json。
 * 只用 src/util/json.ts 的 writeJson（确定性键序由写入内容决定；无时间戳、无随机数）。
 */
import { join } from 'node:path'
import { writeJson } from '../util/json.ts'
import type { CompiledRequest } from './rules.ts'
import type { FormatPlanItem, FormatScanResult } from './scan.ts'

/** 计划汇总：byRule 计数必须与明细条数一致（由同一遍遍历得出）。 */
export function summarizePlan(plan: readonly FormatPlanItem[]): { byRule: Record<string, number>; totalHits: number; affectedBlocks: number } {
  const byRule: Record<string, number> = {}
  const blocks = new Set<string>()
  for (const item of plan) {
    byRule[item.ruleId] = (byRule[item.ruleId] ?? 0) + 1
    blocks.add(item.blockId)
  }
  return { byRule, totalHits: plan.length, affectedBlocks: blocks.size }
}

/** 写 5 个产物（含 K 包区间强制冲突），返回写出的相对路径（相对 outDir）。 */
export function writePlanArtifacts(outDir: string, requestId: string, scan: FormatScanResult, compiled: CompiledRequest): string[] {
  const summary = summarizePlan(scan.plan)
  const dir = join(outDir, 'format')

  const planJson = {
    requestId,
    generatedFrom: 'scan' as const,
    rules: compiled.rules,
    items: scan.plan,
    summary: {
      ...summary,
      skippedConflicts: scan.conflicts.length,
      needsReview: scan.needsReview.length,
    },
  }

  writeJson(join(dir, 'plan.json'), planJson)
  writeJson(join(dir, 'coverage.json'), { requestId, ...scan.coverage })
  writeJson(join(dir, 'conflicts.json'), { requestId, conflicts: scan.conflicts })
  writeJson(join(dir, 'rules.json'), { requestId, outputMode: compiled.outputMode, rules: compiled.rules, overrides: compiled.overrides, warnings: compiled.warnings })
  writeJson(join(dir, 'needs-review.json'), { requestId, needsReview: scan.needsReview })

  return ['format/plan.json', 'format/coverage.json', 'format/conflicts.json', 'format/rules.json', 'format/needs-review.json']
}
