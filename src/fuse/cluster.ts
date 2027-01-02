/**
 * src/fuse/cluster.ts —— 同锚点聚类（B4-01，v1.7 §7.2 / 整合方案 v1.0 §6 S5）。
 *
 * 口径：
 *  - 同一 blockId 且（区间重叠 或 原文 exact 相同）→ 同簇（同锚点）。
 *  - 聚类只做「同锚点」的分组（纯函数、确定性：输出顺序 = 首个成员的出现顺序）。
 *  - 上游 `arbitrate` 用簇决定：≥3 路同锚点阈值、`origin: both`（机械/规则与模型同锚点合并）、
 *    `rule_k` 优先（同区间既有 rule_k 又有长尾候选 → rule_k 胜出）。
 *  - 合并 evidence / relatedCommentIds 由 arbitrate 在出稿时做（见 arbitrate.ts）。
 *
 * 本文件不依赖任何实现模块（只 import type），零 node:* 依赖，纯函数。
 */

/** 锚点区间（块内 UTF-16 半开区间 [charStart, charEnd)）。 */
export interface AnchorSpan {
  blockId: string
  charStart: number
  charEnd: number
}

/** 一个同锚点簇：items 按出现顺序；blockId/charStart/charEnd 取首个成员的锚点。 */
export interface AnchorCluster<T extends AnchorSpan> {
  blockId: string
  charStart: number
  charEnd: number
  items: T[]
}

/** 两个区间是否重叠（同块且交集非空；相邻不算重叠）。 */
export function spansOverlap(a: AnchorSpan, b: AnchorSpan): boolean {
  if (!a || !b) return false
  if (a.blockId !== b.blockId) return false
  return a.charStart < b.charEnd && b.charStart < a.charEnd
}

/** 两个区间是否完全相同（同块同起止）。 */
export function spansEqual(a: AnchorSpan, b: AnchorSpan): boolean {
  return a.blockId === b.blockId && a.charStart === b.charStart && a.charEnd === b.charEnd
}

/** 簇的合并区间（min 起 / max 止；用于 anchor 文本 / 展示，不改变成员自身锚点）。 */
export function clusterRange<T extends AnchorSpan>(cl: AnchorCluster<T>): { blockId: string; charStart: number; charEnd: number } {
  let s = Number.POSITIVE_INFINITY
  let e = Number.NEGATIVE_INFINITY
  for (const it of cl.items) {
    if (it.charStart < s) s = it.charStart
    if (it.charEnd > e) e = it.charEnd
  }
  if (!Number.isFinite(s) || !Number.isFinite(e)) return { blockId: cl.blockId, charStart: cl.charStart, charEnd: cl.charEnd }
  return { blockId: cl.blockId, charStart: s, charEnd: e }
}

/**
 * 同锚点聚类：`blockId + 区间重叠 或 exact 相同 → 同簇`。
 *
 * D-117（F-09 修复）：区间重叠关系不具传递闭包（A 与 B 重叠、B 与 C 重叠、A 与 C 不重叠），
 * 旧实现「逐项找第一个相交的已有簇」会让**候选数组顺序**决定簇的成员（同内容不同排列 → 不同裁决）。
 * 现改为**并查集**：先对同块区间按起点排序做线性连通分量合并（重叠），再对 exact 相同的分组合并，
 * 最后按「首个成员原序」输出簇、簇内成员保持原输入顺序 —— 聚类结果对输入排列不敏感（同集合 ⇒ 同分组）。
 *
 * @param items 待聚类的锚定条目（必须已带合法 blockId / charStart / charEnd；未锚定条目由调用方另行处理）
 * @param exactOf 取某区间对应原文（用于「exact 相同」判定）；缺省时只按区间重叠判定
 * @returns 簇列表（顺序 = 簇首个成员的出现顺序）
 */
export function clusterByAnchor<T extends AnchorSpan>(
  items: readonly T[],
  exactOf?: (blockId: string, charStart: number, charEnd: number) => string | undefined,
): AnchorCluster<T>[] {
  const valid: T[] = []
  for (const it of items) {
    if (!it || typeof it.blockId !== 'string' || it.blockId.length === 0) continue
    if (!Number.isInteger(it.charStart) || !Number.isInteger(it.charEnd)) continue
    valid.push(it)
  }
  const n = valid.length
  if (n === 0) return []
  const parent: number[] = Array.from({ length: n }, (_, i) => i)
  const find = (x: number): number => {
    let r = x
    while (parent[r] !== r) r = parent[r]!
    while (parent[x] !== r) {
      const nx = parent[x]!
      parent[x] = r
      x = nx
    }
    return r
  }
  const union = (a: number, b: number): void => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb)
  }
  // 1) 区间重叠（同块）：按起点排序后线性求连通分量（等价于「任意重叠链」闭包）
  const byBlock = new Map<string, number[]>()
  for (let i = 0; i < n; i++) {
    const b = valid[i]!.blockId
    const arr = byBlock.get(b)
    if (arr) arr.push(i)
    else byBlock.set(b, [i])
  }
  for (const idxs of byBlock.values()) {
    idxs.sort((a, b) => {
      const ia = valid[a]!
      const ib = valid[b]!
      return ia.charStart - ib.charStart || ia.charEnd - ib.charEnd || a - b
    })
    let root = -1
    let maxEnd = -1
    for (const i of idxs) {
      const it = valid[i]!
      if (root >= 0 && it.charStart < maxEnd) {
        union(root, i)
      } else {
        root = i
        maxEnd = it.charEnd
      }
      if (it.charEnd > maxEnd) maxEnd = it.charEnd
    }
  }
  // 2) exact 相同（同块）：同样并为一簇（跨区间/相邻但内容相同的锚点）
  if (exactOf) {
    const byExact = new Map<string, number[]>()
    for (let i = 0; i < n; i++) {
      const it = valid[i]!
      const a = exactOf(it.blockId, it.charStart, it.charEnd)
      if (typeof a === 'string' && a.length > 0) {
        const k = `${it.blockId}\u0000${a}`
        const arr = byExact.get(k)
        if (arr) arr.push(i)
        else byExact.set(k, [i])
      }
    }
    for (const arr of byExact.values()) {
      for (let k = 1; k < arr.length; k++) union(arr[0]!, arr[k]!)
    }
  }
  // 3) 输出：按首个成员原序；簇内成员保持原输入顺序；簇锚点取首个成员
  const clusters: AnchorCluster<T>[] = []
  const rootToCluster = new Map<number, AnchorCluster<T>>()
  for (let i = 0; i < n; i++) {
    const r = find(i)
    let cl = rootToCluster.get(r)
    if (!cl) {
      const it = valid[i]!
      cl = { blockId: it.blockId, charStart: it.charStart, charEnd: it.charEnd, items: [] }
      rootToCluster.set(r, cl)
      clusters.push(cl)
    }
    cl.items.push(valid[i]!)
  }
  return clusters
}
