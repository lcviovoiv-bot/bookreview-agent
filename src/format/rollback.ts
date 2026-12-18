/**
 * src/format/rollback.ts —— 格式调整支线的回滚（B5F；v1.7 §8C.3 / P1-5）。
 *
 * 口径：
 *  - 回滚 = 作废该批输出文件（`<output>.reverted`，已存在则先删旧）＋ `format/changes.jsonl` **属于该批**
 *    的条目原地重写加 `revertedAt` ＋ `format/run.json` 该批记录加 `revertedAt`；**不涉及原稿**（原稿从未被覆盖）。
 *  - 「属于该批」按 change 的 **`batchSeq`**（= run.json 该批的 `batchSeq`，单调递增）判定（rev-b5fc D2）；
 *    时间戳 `batchAt` 只作旧账本兜底——两批 `at` 相同时按时间戳会连更早一批一起标（rev-b5fd 缺陷 1）。
 *    同 requestId 的更早批次仍有效，其 changes 不得被标 reverted。旧账本（无 `batchSeq` / `batchAt`）按 requestId
 *    兜底全标，并在 problems 留痕。
 *  - 链式批次（后一批的 input === 本批 output）**只允许逆序回滚**：存在未 reverted 的后续批次 → BrError('FORMAT_ROLLBACK_ORDER')。
 *    同一 requestId 连续多批时，每次调用只回滚**最近一批**（逆序），调用方按批依次回滚。
 *  - 本文件只做记录比较与文件改名，不含任何体例判定。
 */
import { existsSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { readJson, readJsonl, writeJson, writeText } from '../util/json.ts'
import { BrError } from '../util/errors.ts'
import type { FormatRunRecord } from './apply.ts'

interface RunFile { records?: FormatRunRecord[] }
interface ChangeLine { requestId?: string; revertedAt?: string; batchAt?: string; batchSeq?: number; [k: string]: unknown }

export function rollbackFormat(outDir: string, requestId: string): { ok: boolean; reverted: number; problems: string[] } {
  const fmtDir = join(outDir, 'format')
  const runFile = join(fmtDir, 'run.json')
  const changesFile = join(fmtDir, 'changes.jsonl')
  const problems: string[] = []

  const run = existsSync(runFile) ? readJson<RunFile>(runFile) : {}
  const records: FormatRunRecord[] = Array.isArray(run.records) ? run.records : []
  const targets = records.filter((r) => r && r.requestId === requestId && r.revertedAt === undefined)
  if (targets.length === 0) {
    return { ok: false, reverted: 0, problems: [`format/run.json 中没有 requestId=${requestId} 的未回滚批次`] }
  }
  // 同一 requestId 可能有多批（链式）：每次只回滚**最近一批**（逆序）。
  const target = targets[targets.length - 1]!

  // 链式批次只允许逆序回滚：任何未 reverted 的后续批次（input === 本批 output）都必须先回滚。
  for (const r of records) {
    if (!r || r.revertedAt !== undefined || r === target) continue
    if (typeof r.input === 'string' && r.input === target.output) {
      throw new BrError('FORMAT_ROLLBACK_ORDER', `先回滚后续批次 ${r.requestId}`)
    }
  }

  const at = new Date().toISOString()

  // 1) 作废输出文件
  if (typeof target.output === 'string' && target.output.length > 0 && existsSync(target.output)) {
    const dead = `${target.output}.reverted`
    if (existsSync(dead)) rmSync(dead, { force: true })
    renameSync(target.output, dead)
  } else {
    problems.push(`输出文件已不存在（可能已被作废）：${target.output}`)
  }

  // 2) changes.jsonl：**只标记属于本批**且尚未 reverted 的条目（读全量 → 过滤 → 写回）。
  //    批次键优先 `batchSeq`（target 有 batchSeq 且 change 也有 → 按 seq 比）；否则退回 `batchAt`（target.at）；
  //    两者都没有（旧账本）→ 整 requestId 标记并留痕。
  let reverted = 0
  if (existsSync(changesFile)) {
    const lines = readJsonl<ChangeLine>(changesFile)
    const hasSeq = typeof target.batchSeq === 'number'
    const mine0 = (l: ChangeLine): boolean => {
      if (!l || l.requestId !== requestId || l.revertedAt !== undefined) return false
      if (hasSeq) {
        if (typeof l.batchSeq === 'number') return l.batchSeq === target.batchSeq
        // 旧记录没有 batchSeq：只有时间戳可比
        return typeof l.batchAt === 'string' && l.batchAt === target.at
      }
      if (typeof l.batchAt === 'string') return l.batchAt === target.at
      return true
    }
    const legacy = lines.filter((l) => l && l.requestId === requestId && l.revertedAt === undefined &&
      typeof l.batchSeq !== 'number' && typeof l.batchAt !== 'string')
    if (legacy.length > 0) {
      problems.push(`format/changes.jsonl 有 ${legacy.length} 条该 requestId 的旧记录缺 batchSeq / batchAt，无法按批区分 → 只能整 requestId 标记`)
    }
    const out: string[] = []
    for (const line of lines) {
      const mine = mine0(line) || (legacy.length > 0 && line && line.requestId === requestId && line.revertedAt === undefined &&
        typeof line.batchSeq !== 'number' && typeof line.batchAt !== 'string')
      if (mine) {
        reverted++
        out.push(JSON.stringify({ ...line, revertedAt: at }))
      } else {
        out.push(JSON.stringify(line))
      }
    }
    writeText(changesFile, out.length > 0 ? out.join('\n') + '\n' : '')
  }

  // 3) run.json 记录加 revertedAt
  target.revertedAt = at
  writeJson(runFile, { records })

  return { ok: problems.length === 0, reverted, problems }
}
