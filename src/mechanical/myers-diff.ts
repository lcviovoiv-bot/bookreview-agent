/**
 * src/mechanical/myers-diff.ts —— 字符级 Myers 最小编辑脚本与首个差异位置（v2.0 §3.3）。
 *
 * 纯函数、零第三方依赖、零 I/O：逐字对齐两段引文，返回最小编辑脚本（等长最优路径，
 * 删除优先于插入的确定性 tie-break）、首个差异位置与原文上下文，供下游 cite_suspect
 * 精准标注与相似度判定。proof.ts 接线由 lead 后续处理，本模块不依赖 agents。
 */

export type DiffOpKind = 'equal' | 'insert' | 'delete'

export interface DiffOp {
  kind: DiffOpKind
  /** 原文（a）位置；insert 时指向其后的 a 位置 */
  aStart: number
  aEnd: number
  /** 候选（b）位置；delete 时指向其后的 b 位置 */
  bStart: number
  bEnd: number
  text: string
}

export interface DiffContext {
  /** 首个差异在原文的 [start, end)；纯插入时 start === end */
  charStart: number
  charEnd: number
  /** 原文中差异前/后各 context 字（不含差异段） */
  before: string
  after: string
  /** 差异段原文（插入时为空） */
  oldText: string
  /** 差异段候选（删除时为空） */
  newText: string
}

export interface MyersDiffResult {
  /** 最小编辑脚本（相邻同 kind 已合并）；全部相等时只含 equal 段 */
  ops: DiffOp[]
  /** 首个差异位置 + 上下文；两段完全相同 → null */
  firstDifference: DiffContext | null
  /** 编辑距离（insert + delete 的字符数） */
  distance: number
  /** 2*equal/(len(a)+len(b))，完全相同为 1，空/空为 1 */
  similarity: number
  /** 相似度 ∈ [threshold, 1) 时为 true（v2.0 §3.3 cite_suspect 近邻闸门） */
  nearMatch: boolean
}

export interface DiffOptions {
  /** 上下文字数（clamp 到 0..1000；默认 12） */
  context?: number
  /** 相似度阈值（[0,1]；默认 0.78，v2.0 §3.3） */
  threshold?: number
}

/**
 * Myers 最小编辑脚本（LCS DP，O(N*M) 时间/空间）。逐字按码点比较，重复字符逐字对齐。
 * 用 Uint32Array 存 LCS 前缀长度，chains 存对应操作序列；同分时优先删除，
 * 保证脚本确定性。零依赖、零 I/O，适合引文长度（数十至数百字）。
 */
export function myersDiff(a: string, b: string, opts: DiffOptions = {}): MyersDiffResult {
  const left = [...a]
  const right = [...b]
  const n = left.length
  const m = right.length
  const width = m + 1
  // P0-6：仅保留 Uint32Array DP 表并反向回溯单条最优路径，避免 O(N*M*(N+M)) chains 数组驻留堆内存爆炸。
  const lcs = new Uint32Array((n + 1) * width)

  for (let i = 1; i <= n; i++) {
    const row = i * width
    const prevRow = (i - 1) * width
    for (let j = 1; j <= m; j++) {
      if (left[i - 1] === right[j - 1]) {
        lcs[row + j] = lcs[prevRow + j - 1]! + 1
      } else {
        const up = lcs[prevRow + j]!
        const leftVal = lcs[row + j - 1]!
        lcs[row + j] = up >= leftVal ? up : leftVal
      }
    }
  }

  // 从 (n, m) 反向回溯唯一最优路径（与原 up >= leftVal 确定性 tie-break 保持一致）。
  const revOps: DiffOp[] = []
  let i = n
  let j = m
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && left[i - 1] === right[j - 1]) {
      revOps.push({ kind: 'equal', aStart: i - 1, aEnd: i, bStart: j - 1, bEnd: j, text: left[i - 1]! })
      i--
      j--
    } else if (i > 0 && (j === 0 || lcs[(i - 1) * width + j]! >= lcs[i * width + (j - 1)]!)) {
      revOps.push({ kind: 'delete', aStart: i - 1, aEnd: i, bStart: j, bEnd: j, text: left[i - 1]! })
      i--
    } else {
      revOps.push({ kind: 'insert', aStart: i, aEnd: i, bStart: j - 1, bEnd: j, text: right[j - 1]! })
      j--
    }
  }
  revOps.reverse()

  const ops: DiffOp[] = []
  for (const op of revOps) {
    const last = ops[ops.length - 1]
    if (last && last.kind === op.kind && last.aEnd === op.aStart && last.bEnd === op.bStart) {
      last.aEnd = op.aEnd
      last.bEnd = op.bEnd
      last.text += op.text
    } else {
      ops.push(op)
    }
  }

  // 从合并后的脚本定位首个差异（equal 段跳过）。
  let firstDifference: DiffContext | null = null
  for (const op of ops) {
    if (op.kind === 'equal') continue
    const ctx = Math.max(0, Math.min(1000, Math.floor(opts.context ?? 12)))
    const start = Math.max(0, op.aStart - ctx)
    const end = Math.min(n, op.aEnd + ctx)
    firstDifference = {
      charStart: op.aStart,
      charEnd: op.aEnd,
      before: left.slice(start, op.aStart).join(''),
      after: left.slice(op.aEnd, end).join(''),
      oldText: left.slice(op.aStart, op.aEnd).join(''),
      newText: right.slice(op.bStart, op.bEnd).join(''),
    }
    break
  }

  const equal = lcs[n * width + m]!
  const distance = n + m - 2 * equal
  const similarity = n + m === 0 ? 1 : (2 * equal) / (n + m)
  const threshold = opts.threshold === undefined ? 0.78 : Math.max(0, Math.min(1, opts.threshold))
  const nearMatch = firstDifference !== null && similarity >= threshold
  return { ops, firstDifference, distance, similarity, nearMatch }
}

function appendOp(chains: DiffOp[], kind: DiffOpKind, aStart: number, aEnd: number, bStart: number, bEnd: number, text: string): DiffOp[] {
  return [...chains, { kind, aStart, aEnd, bStart, bEnd, text }]
}

/** 仅当相似度 ∈ [threshold, 1) 时返回 true（供 cite_suspect 精准命中闸门）。 */
export function isNearMatch(a: string, b: string, threshold = 0.78): boolean {
  const d = myersDiff(a, b, { threshold })
  return d.firstDifference !== null && d.similarity >= threshold
}

/** 首个差异前后各取 context 字，拼成一句可直接标红的片段（差异段用 caret 括起）。 */
export function firstDifferenceSnippet(a: string, b: string, context = 12): string {
  const d = myersDiff(a, b, { context })
  const f = d.firstDifference
  if (!f) return a
  const left = [...a]
  const start = Math.max(0, f.charStart - context)
  const end = Math.min(left.length, f.charEnd + context)
  return `${left.slice(start, f.charStart).join('')}«${f.oldText}»${f.newText ? `→${f.newText}` : ''}${left.slice(f.charEnd, end).join('')}`
}
