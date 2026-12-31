/**
 * src/agents/exhaustive-probe.ts —— v2.2 穷尽审读「未知 / 未决」探针（编辑视角，EX-03）。
 *
 * 目的：穷尽审读最怕的是「没找到 ≠ 没有」。本模块**不改稿、不加 LLM 调用**，只把
 * 已经发生的未完成/未覆盖事实折成「编辑还欠什么」的 unknowns 记录，写进 `exhaustive/unknowns.jsonl`。
 *
 * 三条来源（全部确定性、可核对）：
 *  1. 未完成窗口（unfinishedWindows，形如 `ch01-w01:r1`）：该窗该轮未跑 → unknown；
 *  2. 未完成通道（unfinishedChannels，形如 `C5:r2`）：该通道该轮未跑 → unknown；
 *  3. 覆盖不足块（coverage.insufficient / uncovered）：该块未达覆盖目标 → unknown（scope=block）。
 *
 * 输出条目形状（与 audit 的 `exhaustive-unknowns-disclosed` 对齐）：
 *   `{ disclosed: 1, scope, round, kind, detail }`；没有 unknown 时给一条 `{ disclosed: 0, scope:'full' }`。
 */
import type { Coverage } from './windows.ts'

export type ExhaustiveUnknownKind = 'unfinished_window' | 'unfinished_channel' | 'block_coverage' | 'none'

export interface ExhaustiveUnknownRecord {
  disclosed: number
  scope: string
  round: number
  kind: ExhaustiveUnknownKind
  detail: string
}

export interface ProbeInput {
  /** 未完成窗口，形如 `ch01-w01:r1`（非 exhaustive 旧模式无 this 前缀；调用方保证只传 exhaustive） */
  unfinishedWindows: readonly string[]
  /** 未完成通道，形如 `C5:r2` */
  unfinishedChannels: readonly string[]
  /** 覆盖账本（可选）：用于找覆盖不足/未覆盖的块 */
  coverage?: Coverage | null
  /** 最多列出多少块级 unknown（防 JSONL 过大；超出的聚合为一条 + 总数） */
  blockLimit?: number
}

const parseRound = (s: string): number => {
  const m = /:r(\d+)$/.exec(s)
  return m ? Number(m[1]) : 1
}

/** 从 exhaustive 运行事实推出「编辑还欠什么」的 unknowns（确定性、无 LLM）。 */
export function deriveExhaustiveUnknowns(input: ProbeInput): ExhaustiveUnknownRecord[] {
  const out: ExhaustiveUnknownRecord[] = []
  for (const w of input.unfinishedWindows ?? []) {
    if (typeof w !== 'string' || w === '') continue
    const round = parseRound(w)
    out.push({
      disclosed: 1,
      scope: w.replace(/:r\d+$/, ''),
      round,
      kind: 'unfinished_window',
      detail: `窗口 ${w} 未完成（该轮未评审）——未覆盖不等于无问题`,
    })
  }
  for (const ch of input.unfinishedChannels ?? []) {
    if (typeof ch !== 'string' || ch === '') continue
    const round = parseRound(ch)
    out.push({
      disclosed: 1,
      scope: ch.replace(/:r\d+$/, ''),
      round,
      kind: 'unfinished_channel',
      detail: `全书通道 ${ch} 未完成（该轮未跑）——未覆盖不等于无问题`,
    })
  }
  const cov = input.coverage
  if (cov && Array.isArray(cov.insufficient) && cov.insufficient.length > 0) {
    const limit = Math.max(1, Math.floor(input.blockLimit ?? 200))
    const shown = cov.insufficient.slice(0, limit)
    for (const blockId of shown) {
      out.push({
        disclosed: 1,
        scope: String(blockId),
        round: 1,
        kind: 'block_coverage',
        detail: `块 ${blockId} 覆盖不足（未达覆盖目标）——未覆盖不等于无问题`,
      })
    }
    if (cov.insufficient.length > shown.length) {
      out.push({
        disclosed: cov.insufficient.length - shown.length,
        scope: 'blocks:overflow',
        round: 1,
        kind: 'block_coverage',
        detail: `另有 ${cov.insufficient.length - shown.length} 个覆盖不足块未逐条列出（见 coverage.json 的 insufficient）`,
      })
    }
  }
  if (out.length === 0) {
    out.push({ disclosed: 0, scope: 'full', round: 0, kind: 'none', detail: '本轮无未完成窗口/通道/覆盖不足块（unknowns=0）' })
  }
  return out
}

/** unknowns 总数（含 disclosed 的条数） */
export function countExhaustiveUnknowns(records: readonly ExhaustiveUnknownRecord[]): number {
  return records.reduce((n, r) => n + Math.max(0, Number(r.disclosed) || 0), 0)
}
