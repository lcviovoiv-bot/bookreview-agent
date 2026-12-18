/**
 * src/mechanical/checkers/duplicate.ts —— 13 字 shingle + SimHash 跨段查重检查器（B2-02）。
 *
 * 口径（docs/CONTRACTS.md §3、docs/WBS.md B2-02、方案 v1.7 §4 P2「重复指纹」）：
 *  - 跨段完全相同 ≥50 字（归一：NFKC + 去全部空白后比较；偏移仍映射回原块文本）→ 报 suspected：
 *    checkerId 'duplicate'、ruleId 'C-DUPLICATE'、category 'duplicate'、triage 'suspected'、severity 'MINOR'。
 *    **primary 锚在后出现处**（block 序靠后者），secondAnchor 指向先出现处的原文 exact。
 *  - 13 字 shingle 倒排索引找候选块对（只有共享 shingle 的块对才比较；30 万字 < 2s）；
 *    同一 shingle 在另一块出现时向左右扩展成最大公共子串；长度 ≥50 才报。
 *  - 聚合去重：同一个后出现块 b 的同一处区间只报一次（取最早出现的 a 块作 secondAnchor）；
 *    被更长命中覆盖的短命中丢弃；同一块对只保留最长的一条。
 *  - SimHash（64 位）近似重复：块长 ≥200 字、64 位 SimHash 汉明距离 ≤3 且该块对无「完全相同 ≥50 字」命中时，
 *    以整块为锚报 suspected（detail.kind='simhash'）；只作辅助，不替代精确比对。
 *  - 确定性：shingle 哈希用 FNV-1a 双 32 位拼 64 位（无随机 salt）；同输入两次结果逐字段相同。
 *  - 边界：excluded 块 / reference 块 / 空白块不参与；同一块内部的重复不计（跨段才查）。
 */
import type { BookMap } from '../../contracts.ts'
import type { MechFinding } from '../types.ts'
import { mkFinding, scannableBlocks } from './common.ts'

const CHECKER_ID = 'duplicate'
const RULE_ID = 'C-DUPLICATE'
const CAT = 'duplicate'

export const SHINGLE_SIZE = 13
export const MIN_EXACT_CHARS = 50
export const SIMHASH_MIN_BLOCK_CHARS = 200
export const SIMHASH_MAX_HAMMING = 3

// ---------------------------------------------------------------- 归一 + 偏移映射

interface Norm {
  /** 归一文本（NFKC + 去空白） */
  s: string
  /** 归一文本每个 code unit 的 [rawStart, rawEnd)；长度 = s.length */
  start: number[]
  end: number[]
}

function normalizeWithMap(text: string): Norm {
  const out: string[] = []
  const start: number[] = []
  const end: number[] = []
  let i = 0
  for (const ch of text) {
    const n = ch.normalize('NFKC')
    for (const nc of n) {
      if (/\s/.test(nc)) continue
      out.push(nc)
      for (let k = 0; k < nc.length; k++) {
        start.push(i)
        end.push(i + ch.length)
      }
    }
    i += ch.length
  }
  return { s: out.join(''), start, end }
}

// ---------------------------------------------------------------- 哈希

function fnv1a32(str: string, seed: number): number {
  let h = seed >>> 0
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

/** shingle → 64 位指纹（双 32 位 FNV-1a 拼接）。 */
function hash64(s: string): bigint {
  const hi = BigInt(fnv1a32(s, 0x811c9dc5))
  const lo = BigInt(fnv1a32(s, 0x9e3779b9))
  return (hi << 32n) | lo
}

/** 64 位 SimHash：对全部 13 字 shingle 的指纹按位加权求和取符号。 */
export function simhash64(shingles: string[]): bigint {
  const v = new Array<number>(64).fill(0)
  for (const sh of shingles) {
    const h = hash64(sh)
    for (let bit = 0; bit < 64; bit++) {
      const on = (h >> BigInt(bit)) & 1n
      v[bit]! += on === 1n ? 1 : -1
    }
  }
  let out = 0n
  for (let bit = 0; bit < 64; bit++) if (v[bit]! > 0) out |= 1n << BigInt(bit)
  return out
}

/** 两个 64 位 SimHash 的汉明距离。 */
export function hamming64(a: bigint, b: bigint): number {
  let x = a ^ b
  let n = 0
  while (x > 0n) {
    n += Number(x & 1n)
    x >>= 1n
  }
  return n
}

function shinglesOf(s: string): string[] {
  const out: string[] = []
  if (s.length < SHINGLE_SIZE) return out
  for (let i = 0; i + SHINGLE_SIZE <= s.length; i++) out.push(s.slice(i, i + SHINGLE_SIZE))
  return out
}

// ---------------------------------------------------------------- 精确重复

interface ExactHit {
  /** 归一坐标：先出现块（a）区间 [ai, ae) 与后出现块（b）区间 [bi, be) */
  ai: number
  ae: number
  bi: number
  be: number
  len: number
}

/**
 * 在一块 b 与「共享 shingle 的更早块」之间找最大公共子串（≥ MIN_EXACT_CHARS）。
 * 做法（种子-扩展）：一次性遍历 b 的 13 字 shingle 反查倒排索引，把命中 (bi, aIdx, ai) 按 aIdx 归桶；
 * 每桶按 (bi, ai) 排序后逐个做左右扩展；已命中区间覆盖的后续种子直接跳过（minNext 指针）。
 * 这样总工作量 = O(候选种子数 + 总扩展长度)，不会对每个候选 a 都重扫一遍 b（旧实现 30 万字 6s 的根因）。
 */
function exactRunsForB(
  b: Norm,
  bIdx: number,
  norms: Norm[],
  index: Map<string, Map<number, number[]>>,
): (ExactHit & { aIdx: number })[] {
  const n = b.s.length
  if (n < MIN_EXACT_CHARS) return []
  // 对 b 的每个 shingle 位置 bi：反查倒排索引里更早的候选块 aIdx（按 aIdx 升序、至多 MAX_CAND 个），
  // 位置 bi 只看「最早出现的几个候选块」——同区间取最早 a 是既有口径，取前几个保证不漏「最早 a 只有短匹配、
  // 后面的 a 才有长匹配」的情形；随后从 bi 开始向右扫，一旦有命中 ≥ MIN_EXACT_CHARS 就跳过整个命中区间
  // （coveredEnd）。这样「整本书近似同一段」的极端语料也只剩 O(n × L × MAX_CAND)，不再 O(n²)。）
  const MAX_CAND = 4
  const cands: (number[] | null)[] = new Array(n).fill(null)
  for (let bi = 0; bi + SHINGLE_SIZE <= n; bi++) {
    const perBlock = index.get(b.s.slice(bi, bi + SHINGLE_SIZE))
    if (!perBlock) continue
    let arr: number[] | null = null
    for (const aIdx of perBlock.keys()) {
      if (aIdx >= bIdx) continue
      if (!arr) arr = []
      if (arr.length >= MAX_CAND) break // perBlock 按块序插入 → 前几个即最早出现的候选块
      if (!arr.includes(aIdx)) arr.push(aIdx)
    }
    if (arr && arr.length > 1) arr.sort((x, y) => x - y)
    cands[bi] = arr
  }
  const out: (ExactHit & { aIdx: number })[] = []
  let coveredEnd = 0
  for (let bi = 0; bi + SHINGLE_SIZE <= n; bi++) {
    if (bi < coveredEnd) continue
    const arr = cands[bi]
    if (!arr) continue
    let best: (ExactHit & { aIdx: number }) | null = null
    for (const aIdx of arr) {
      const a = norms[aIdx]!
      const positions = index.get(b.s.slice(bi, bi + SHINGLE_SIZE))?.get(aIdx)
      if (!positions) continue
      // 该 a 在这个 shingle 的全部出现位里取最长扩展
      for (const ai of positions) {
        let aiL = ai
        let biL = bi
        while (aiL > 0 && biL > 0 && a.s[aiL - 1] === b.s[biL - 1]) {
          aiL--
          biL--
        }
        let aiR = ai + SHINGLE_SIZE
        let biR = bi + SHINGLE_SIZE
        while (aiR < a.s.length && biR < n && a.s[aiR] === b.s[biR]) {
          aiR++
          biR++
        }
        const len = aiR - aiL
        if (len < MIN_EXACT_CHARS) continue
        if (!best || len > best.len || (len === best.len && (aIdx < best.aIdx || (aIdx === best.aIdx && aiL < best.ai)))) {
          best = { ai: aiL, ae: aiR, bi: biL, be: biR, len, aIdx }
        }
      }
    }
    if (best) {
      out.push(best)
      coveredEnd = Math.max(coveredEnd, best.be)
    }
  }
  return out
}

/** 合并同一块 b 上的多个命中：重叠区间只留最长一条；相同区间保留最先（aIdx 最小）出现的 a。 */
function mergeRunsOnB(runs: (ExactHit & { aIdx: number })[]): (ExactHit & { aIdx: number })[] {
  if (runs.length <= 1) return runs
  runs.sort((x, y) => x.bi - y.bi || y.len - x.len || x.aIdx - y.aIdx)
  const kept: (ExactHit & { aIdx: number })[] = []
  for (const r of runs) {
    let skip = false
    for (const k of kept) {
      // 与已保留命中重叠（同区间 / 被覆盖）→ 丢
      if (r.bi < k.be && k.bi < r.be) {
        skip = true
        break
      }
    }
    if (!skip) kept.push(r)
  }
  return kept
}

/**
 * 查重入口：跨段完全相同 ≥50 字 → suspected（primary 后出现处）；SimHash 近似重复 → suspected。
 */
export function checkDuplicate(bm: BookMap): MechFinding[] {
  const out: MechFinding[] = []
  const blocks = scannableBlocks(bm).filter((b) => b.type !== 'reference' && b.type !== 'heading' && b.type !== 'table')

  const norms: Norm[] = blocks.map((b) => normalizeWithMap(b.text))
  // 全局 shingle 倒排索引：shingle → blockIdx → 起始位置[]
  const index = new Map<string, Map<number, number[]>>()
  for (let bi = 0; bi < norms.length; bi++) {
    const n = norms[bi]!
    if (n.s.length < MIN_EXACT_CHARS) continue
    for (let i = 0; i + SHINGLE_SIZE <= n.s.length; i++) {
      const sh = n.s.slice(i, i + SHINGLE_SIZE)
      let perBlock = index.get(sh)
      if (!perBlock) {
        perBlock = new Map()
        index.set(sh, perBlock)
      }
      let arr = perBlock.get(bi)
      if (!arr) {
        arr = []
        perBlock.set(bi, arr)
      }
      arr.push(i)
    }
  }

  // 逐块 b：一次性反查倒排索引里更早的候选块 a（只比有共同 shingle 的块对）→ 种子-扩展；
  // 所有候选 a 的命中合到 b 上统一去重（同区间只留一条，取最早 a）。
  const exactPairs = new Set<string>()
  for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
    const nb = norms[bIdx]!
    if (nb.s.length < MIN_EXACT_CHARS) continue
    const allRuns = exactRunsForB(nb, bIdx, norms, index)
    if (allRuns.length === 0) continue
    const bBlock = blocks[bIdx]!
    const kept = mergeRunsOnB(allRuns) // 兜底：极端情况下仍有重叠则按同口径合并
    for (const r of kept) {
      const aIdx = r.aIdx
      const aBlock = blocks[aIdx]!
      const na = norms[aIdx]!
      exactPairs.add(`${aIdx}:${bIdx}`)
      const rawStart = nb.start[r.bi]!
      const rawEnd = nb.end[r.be - 1]!
      const old = bBlock.text.slice(rawStart, rawEnd)
      if (old.length === 0) continue
      const aStart = na.start[r.ai]!
      const aEnd = na.end[r.ae - 1]!
      const aExact = aBlock.text.slice(aStart, aEnd) // bm 原文 slice（与 old 只可能在空白上有差异）
      out.push(
        mkFinding({
          checkerId: CHECKER_ID, ruleId: RULE_ID, blockId: bBlock.blockId, charStart: rawStart, charEnd: rawEnd, old,
          message: `重复段落：与 ${aBlock.blockId} 有 ${r.len} 字完全相同（≥${MIN_EXACT_CHARS} 字）`,
          category: CAT, severity: 'MINOR', triage: 'suspected',
          secondAnchor: { blockId: aBlock.blockId, exact: aExact },
          detail: {
            kind: 'exact',
            matchLength: r.len,
            firstBlockId: aBlock.blockId,
            firstCharStart: aStart,
            firstCharEnd: aEnd,
            rawEquals: aExact === old,
          },
        }),
      )
    }
  }

  // SimHash 近似重复（块长 ≥200 字；汉明距离 ≤3；已命中精确重复的块对不再报）
  const sims: { idx: number; h: bigint }[] = []
  for (let i = 0; i < norms.length; i++) {
    const n = norms[i]!
    if (n.s.length < SIMHASH_MIN_BLOCK_CHARS) continue
    sims.push({ idx: i, h: simhash64(shinglesOf(n.s)) })
  }
  for (let x = 0; x < sims.length; x++) {
    for (let y = x + 1; y < sims.length; y++) {
      const a = sims[x]!
      const b = sims[y]!
      if (exactPairs.has(`${a.idx}:${b.idx}`)) continue
      const ham = hamming64(a.h, b.h)
      if (ham > SIMHASH_MAX_HAMMING) continue
      const bBlock = blocks[b.idx]!
      const aBlock = blocks[a.idx]!
      if (bBlock.text.length === 0) continue
      out.push(
        mkFinding({
          checkerId: CHECKER_ID, ruleId: RULE_ID, blockId: bBlock.blockId, charStart: 0, charEnd: bBlock.text.length, old: bBlock.text,
          message: `疑似重复段落：与 ${aBlock.blockId} 的 13 字指纹高度相似（SimHash 汉明距离 ${ham}，≤${SIMHASH_MAX_HAMMING}）`,
          category: CAT, severity: 'MINOR', triage: 'suspected',
          secondAnchor: { blockId: aBlock.blockId, exact: aBlock.text },
          detail: { kind: 'simhash', hamming: ham, firstBlockId: aBlock.blockId },
        }),
      )
    }
  }

  return out
}
