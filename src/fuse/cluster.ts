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
 * @param items 待聚类的锚定条目（必须已带合法 blockId / charStart / charEnd；未锚定条目由调用方另行处理）
 * @param exactOf 取某区间对应原文（用于「exact 相同」判定）；缺省时只按区间重叠判定
 * @returns 簇列表（顺序 = 簇首个成员的出现顺序）
 */
export function clusterByAnchor<T extends AnchorSpan>(
  items: readonly T[],
  exactOf?: (blockId: string, charStart: number, charEnd: number) => string | undefined,
): AnchorCluster<T>[] {
  const clusters: AnchorCluster<T>[] = []
  for (const it of items) {
    if (!it || typeof it.blockId !== 'string' || it.blockId.length === 0) continue
    if (!Number.isInteger(it.charStart) || !Number.isInteger(it.charEnd)) continue
    let hit: AnchorCluster<T> | null = null
    for (const cl of clusters) {
      if (cl.blockId !== it.blockId) continue
      let match = false
      for (const m of cl.items) {
        if (spansOverlap(m, it)) { match = true; break }
        if (exactOf) {
          const a = exactOf(m.blockId, m.charStart, m.charEnd)
          const b = exactOf(it.blockId, it.charStart, it.charEnd)
          if (typeof a === 'string' && a.length > 0 && a === b) { match = true; break }
        }
      }
      if (match) { hit = cl; break }
    }
    if (hit) hit.items.push(it)
    else clusters.push({ blockId: it.blockId, charStart: it.charStart, charEnd: it.charEnd, items: [it] })
  }
  return clusters
}
