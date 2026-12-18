/**
 * src/tools/diff-mine.ts —— 反馈挖掘：原稿 vs 定稿的 diff → 混淆对（wrong → right）候选（B5 反馈环）。
 *
 * 口径：
 *  - 逐行 LCS → 行内逐句 LCS → 句内逐字 LCS 三层收敛，只在「差异块」里找**替换对**；
 *  - 只收 wrong / right 长度都在 1–4 字符的替换（单字错、词形、标点级别），忽略纯空白差异；
 *  - 聚合 count，去重（wrong→right 唯一），按 count 降序、同 count 按字典序稳定排序（确定性）；
 *  - 只产出**候选**，由人审入库（本模块不改词库 / 规则源码）。
 *
 * 运行时：Node 24 原生 TS（仅可擦除语法），只用 node:* 内置模块。
 */
import { writeJson } from '../util/json.ts'

export interface ConfusionPair {
  wrong: string
  right: string
  count: number
}

interface DiffOp {
  kind: 'equal' | 'replace' | 'delete' | 'insert'
  old: string
  new: string
}

/** LCS 表规模上限（超出则不做句内逐字 diff，避免长句 O(n·m) 爆内存）。 */
const LCS_CELL_LIMIT = 4_000_000

function isBlank(s: string): boolean {
  return s.trim().length === 0
}

/** 归一化空白后的相等判断（纯空白差异不算改动）。 */
function sameIgnoringSpace(a: string, b: string): boolean {
  return a.replace(/\s+/g, '') === b.replace(/\s+/g, '')
}

/** 逐字 LCS diff（a / b 均为短串）。 */
function lcsOps(a: string, b: string): DiffOp[] {
  const n = a.length
  const m = b.length
  if (n === 0 && m === 0) return []
  if (n === 0) return [{ kind: 'insert', old: '', new: b }]
  if (m === 0) return [{ kind: 'delete', old: a, new: '' }]
  if (n * m > LCS_CELL_LIMIT) return [{ kind: 'replace', old: a, new: b }]

  const dp: Uint32Array[] = []
  for (let i = 0; i <= n; i++) dp.push(new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    const row = dp[i]!
    const next = dp[i + 1]!
    for (let j = m - 1; j >= 0; j--) {
      row[j] = a[i] === b[j] ? next[j + 1]! + 1 : Math.max(next[j]!, row[j + 1]!)
    }
  }

  const ops: DiffOp[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: 'equal', old: a[i]!, new: b[j]! })
      i++
      j++
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      ops.push({ kind: 'delete', old: a[i]!, new: '' })
      i++
    } else {
      ops.push({ kind: 'insert', old: '', new: b[j]! })
      j++
    }
  }
  while (i < n) { ops.push({ kind: 'delete', old: a[i++]!, new: '' }) }
  while (j < m) { ops.push({ kind: 'insert', old: '', new: b[j++]! }) }

  // 合并相邻的 delete / insert 为 replace（连续段）
  const merged: DiffOp[] = []
  let del = ''
  let ins = ''
  const flush = (): void => {
    if (del.length > 0 || ins.length > 0) {
      const kind = del.length > 0 && ins.length > 0 ? 'replace' : del.length > 0 ? 'delete' : 'insert'
      merged.push({ kind, old: del, new: ins })
      del = ''
      ins = ''
    }
  }
  for (const op of ops) {
    if (op.kind === 'equal') {
      flush()
      merged.push(op)
    } else if (op.kind === 'delete') del += op.old
    else ins += op.new
  }
  flush()
  return merged
}

/** 通用 LCS 对齐：返回 (i, j) 配对下标（equal 位置）与未配对区间，供上层逐块下钻。 */
function alignUnits(a: readonly string[], b: readonly string[]): { ai: number; bj: number }[] {
  const n = a.length
  const m = b.length
  if (n === 0 || m === 0 || n * m > LCS_CELL_LIMIT) return []
  const dp: Uint32Array[] = []
  for (let i = 0; i <= n; i++) dp.push(new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    const row = dp[i]!
    const next = dp[i + 1]!
    for (let j = m - 1; j >= 0; j--) {
      row[j] = a[i] === b[j] ? next[j + 1]! + 1 : Math.max(next[j]!, row[j + 1]!)
    }
  }
  const pairs: { ai: number; bj: number }[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) { pairs.push({ ai: i, bj: j }); i++; j++ }
    else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) i++
    else j++
  }
  return pairs
}

/** 把文本切成行（保留非空行；纯空白行丢弃）。 */
function toLines(text: string): string[] {
  return text.replace(/\r\n?/g, '\n').split('\n').map(l => l.trim()).filter(l => l.length > 0)
}

/** 把一行切成句（按中英文句末标点与分号切；标点留在前句）。 */
function toSentences(line: string): string[] {
  const out: string[] = []
  let cur = ''
  for (const ch of line) {
    cur += ch
    if ('。！？；;.!?'.includes(ch)) {
      if (cur.trim().length > 0) out.push(cur)
      cur = ''
    }
  }
  if (cur.trim().length > 0) out.push(cur)
  return out
}

function addPair(acc: Map<string, ConfusionPair>, wrongIn: string, rightIn: string): void {
  let wrong = wrongIn
  let right = rightIn
  // 忽略纯空白差异：两侧各自去掉空白后再比，长度与内容都相同 → 纯空白差异，不算错对
  const w = wrong.replace(/\s+/g, '')
  const r = right.replace(/\s+/g, '')
  if (w === r) return
  if (w.length < 1 || w.length > 4) return
  if (r.length < 1 || r.length > 4) return
  wrong = w
  right = r
  const key = `${wrong}\u0000${right}`
  const hit = acc.get(key)
  if (hit) hit.count += 1
  else acc.set(key, { wrong, right, count: 1 })
}

/** 两个对齐单元之间的差异 → 候选对（逐字 diff，替换块长度 1–4 才收）。 */
function harvestTextPair(acc: Map<string, ConfusionPair>, a: string, b: string): void {
  if (a === b || sameIgnoringSpace(a, b)) return
  // 先剥掉公共前后缀，剩下的才是真正的改动区
  let p = 0
  const maxP = Math.min(a.length, b.length)
  while (p < maxP && a[p] === b[p]) p++
  let s = 0
  while (s < maxP - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++
  const ra = a.slice(p, a.length - s)
  const rb = b.slice(p, b.length - s)
  if (ra.length === 0 && rb.length === 0) return
  for (const op of lcsOps(ra, rb)) {
    if (op.kind !== 'replace') continue
    addPair(acc, op.old, op.new)
  }
}

/** 两组单元（行 / 句）之间的差异块 → 逐对下钻。 */
function harvestUnitPairs(
  acc: Map<string, ConfusionPair>,
  a: readonly string[],
  b: readonly string[],
  split: (s: string) => string[],
): void {
  const pairs = alignUnits(a, b)
  let ai = 0
  let bj = 0
  const drill = (aSeg: readonly string[], bSeg: readonly string[]): void => {
    // 差异块内逐句再对齐一次；仍差异的句子对再逐字 diff
    const sa: string[] = []
    const sb: string[] = []
    for (const x of aSeg) sa.push(...split(x))
    for (const x of bSeg) sb.push(...split(x))
    if (sa.length === 0 && sb.length === 0) return
    const sp = alignUnits(sa, sb)
    if (sp.length === 0) {
      // 整块无对齐：按位置逐一配对（不做交叉乘积，避免同一改动被重复计数）
      const n = Math.min(sa.length, sb.length)
      for (let k = 0; k < n; k++) harvestTextPair(acc, sa[k]!, sb[k]!)
      return
    }
    let i = 0
    let j = 0
    for (const pr of sp) {
      const n = Math.min(pr.ai - i, pr.bj - j)
      for (let k = 0; k < n; k++) harvestTextPair(acc, sa[i + k]!, sb[j + k]!)
      i = pr.ai + 1
      j = pr.bj + 1
    }
    const rest = Math.min(sa.length - i, sb.length - j)
    for (let k = 0; k < rest; k++) harvestTextPair(acc, sa[i + k]!, sb[j + k]!)
  }
  for (const pr of pairs) {
    if (pr.ai > ai || pr.bj > bj) drill(a.slice(ai, pr.ai), b.slice(bj, pr.bj))
    ai = pr.ai + 1
    bj = pr.bj + 1
  }
  if (ai < a.length || bj < b.length) drill(a.slice(ai), b.slice(bj))
}

/**
 * 原稿 → 定稿 的混淆对候选。
 * 返回：{wrong, right, count}[]，wrong/right 长度均 1–4，去重，按 count 降序（同 count 字典序，确定性）。
 */
export function mineConfusionPairs(originalText: string, finalText: string): ConfusionPair[] {
  const acc = new Map<string, ConfusionPair>()
  const aLines = toLines(originalText ?? '')
  const bLines = toLines(finalText ?? '')
  if (aLines.length === 0 && bLines.length === 0) return []
  harvestUnitPairs(acc, aLines, bLines, toSentences)
  return [...acc.values()].sort((x, y) =>
    y.count - x.count
    || (x.wrong < y.wrong ? -1 : x.wrong > y.wrong ? 1 : 0)
    || (x.right < y.right ? -1 : x.right > y.right ? 1 : 0),
  )
}

/** 写出挖掘结果（JSON：`{ schema, pairs }`；pairs 为空也写文件，便于调用方如实披露「无候选」）。 */
export function writeDiffMine(outPath: string, pairs: readonly ConfusionPair[]): string {
  writeJson(outPath, { schema: 'bookreview/diff-mine/1', count: pairs.length, pairs: [...pairs] })
  return outPath
}
