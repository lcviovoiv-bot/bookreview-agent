/**
 * src/format/rollback.ts —— 格式调整支线的回滚（B5F；v1.7 §8C.3 / P1-5）。
 *
 * 口径：
 *  - 回滚 = 作废该批输出文件（`<output>.reverted`，已存在则先删旧）＋ `format/changes.jsonl` 该 requestId
 *    全部条目原地重写加 `revertedAt` ＋ `format/run.json` 记录加 `revertedAt`；**不涉及原稿**（原稿从未被覆盖）。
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
interface ChangeLine { requestId?: string; revertedAt?: string; [k: string]: unknown }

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

  // 2) changes.jsonl：该 requestId 尚未 reverted 的条目原地重写并加 revertedAt（读全量 → 过滤 → 写回）
  let reverted = 0
  if (existsSync(changesFile)) {
    const lines = readJsonl<ChangeLine>(changesFile)
    const out: string[] = []
    for (const line of lines) {
      if (line && line.requestId === requestId && line.revertedAt === undefined) {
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
