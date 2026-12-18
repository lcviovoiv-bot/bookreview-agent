/**
 * src/mechanical/checkers/duplicate.ts —— 13 字 shingle + SimHash 跨段查重检查器（B2-02）。
 *
 * 口径（docs/CONTRACTS.md §3、docs/WBS.md B2-02、方案 v1.7 §4 P2「重复指纹」）：
 *  - 跨段完全相同 ≥50 字（归一：NFKC + 去全部空白后比较；偏移仍映射回原块文本）→ 报 suspected：
 *    checkerId 'duplicate'、ruleId 'C-DUPLICATE'、category 'duplicate'、triage 'suspected'、severity 'MINOR'。
 *    **primary 锚在后出现处**（block 序靠后者），secondAnchor 指向先出现处的原文 exact。
 *  - 13 字 shingle 指纹建索引；同一 shingle 在另一块出现时向左右扩展成最大公共子串；长度 ≥50 才报。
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
 * 找两块之间的最大公共子串（经 shingle 索引定位 + 左右扩展），长度 ≥ minLen 的按最长去重。
 * 返回按 (bi, 长度降序) 排序的列表，相邻重叠命中合并。
 */
function commonRuns(a: Norm, b: Norm, index: Map<string, Map<number, number[]>>): ExactHit[] {
  // index[shingle][blockIdx] = 起始位置列表（只索引了 a 的 shingles？不：全局索引，查 b 的每个 shingle）
  const raw: ExactHit[] = []
  const seen = new Set<string>()
  for (let bi = 0; bi + SHINGLE_SIZE <= b.s.length; bi++) {
    const sh = b.s.slice(bi, bi + SHINGLE_SIZE)
    const perBlock = index.get(sh)
    if (!perBlock) continue
    for (const ai0 of perBlock.values()) {
      for (const ai of ai0) {
        // 向左扩展到最大
        let aiL = ai
        let biL = bi
        while (aiL > 0 && biL > 0 && a.s[aiL - 1] === b.s[biL - 1]) {
          aiL--
          biL--
        }
        // 向右扩展到最大
        let aiR = ai + SHINGLE_SIZE
        let biR = bi + SHINGLE_SIZE
        while (aiR < a.s.length && biR < b.s.length && a.s[aiR] === b.s[biR]) {
          aiR++
          biR++
        }
        const len = aiR - aiL
        if (len < MIN_EXACT_CHARS) continue
        const key = `${aiL}:${biL}:${len}`
        if (seen.has(key)) continue
        seen.add(key)
        raw.push({ ai: aiL, ae: aiR, bi: biL, be: biR, len })
      }
    }
  }
  if (raw.length === 0) return []
  // 按后出现块的位置排序，同起点取最长；合并被更长命中完全覆盖的短命中
  raw.sort((x, y) => x.bi - y.bi || y.len - x.len || x.ai - y.ai)
  const out: ExactHit[] = []
  for (const h of raw) {
    const covered = out.some((o) => h.bi >= o.bi && h.be <= o.be && h.ai - o.ai === h.bi - o.bi)
    if (!covered) out.push(h)
  }
  return out
}

/**
 * 查重入口：跨段完全相同 ≥50 字 → suspected（primary 后出现处）；SimHash 近似重复 → suspected。
 */
export function checkDuplicate(bm: BookMap): MechFinding[] {
  const out: MechFinding[] = []
  const blocks = scannableBlocks(bm).filter((b) => b.type !== 'reference' && b.type !== 'heading' && b.type !== 'table')

  const norms: Norm[] = blocks.map((b) => normalizeWithMap(b.text))
  // 全局 shingle 索引：shingle → blockIdx → 起始位置[]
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

  // 逐块对扫描（只查 b 相对更早的块 a）——对每块 b 取其 shingles 反查索引里更早的块
  const exactPairs = new Set<string>()
  for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
    const nb = norms[bIdx]!
    if (nb.s.length < MIN_EXACT_CHARS) continue
    // 该块涉及的更早块集合
    const earlier = new Set<number>()
    for (let i = 0; i + SHINGLE_SIZE <= nb.s.length; i++) {
      const perBlock = index.get(nb.s.slice(i, i + SHINGLE_SIZE))
      if (!perBlock) continue
      for (const aIdx of perBlock.keys()) {
        if (aIdx < bIdx) earlier.add(aIdx)
      }
    }
    if (earlier.size === 0) continue
    const bBlock = blocks[bIdx]!
    for (const aIdx of [...earlier].sort((x, y) => x - y)) {
      const aBlock = blocks[aIdx]!
      const na = norms[aIdx]!
      // 仅用 a 的 shingles 建局部索引以做公共子串扩展
      const local = new Map<string, Map<number, number[]>>()
      for (let i = 0; i + SHINGLE_SIZE <= na.s.length; i++) {
        const sh = na.s.slice(i, i + SHINGLE_SIZE)
        let perBlock = local.get(sh)
        if (!perBlock) {
          perBlock = new Map()
          local.set(sh, perBlock)
        }
        let arr = perBlock.get(0)
        if (!arr) {
          arr = []
          perBlock.set(0, arr)
        }
        arr.push(i)
      }
      const runs = commonRuns(na, nb, local)
      if (runs.length === 0) continue
      exactPairs.add(`${aIdx}:${bIdx}`)
      for (const r of runs) {
        const rawStart = nb.start[r.bi]!
        const rawEnd = nb.end[r.be - 1]!
        const old = bBlock.text.slice(rawStart, rawEnd)
        if (old.length === 0) continue
        const aStart = na.start[r.ai]!
        const aEnd = na.end[r.ae - 1]!
        const aExact = aBlock.text.slice(aStart, aEnd)
        out.push(
          mkFinding({
            checkerId: CHECKER_ID, ruleId: RULE_ID, blockId: bBlock.blockId, charStart: rawStart, charEnd: rawEnd, old,
            message: `重复段落：与 ${aBlock.blockId} 有 ${r.len} 字完全相同（≥${MIN_EXACT_CHARS} 字）`,
            category: CAT, severity: 'MINOR', triage: 'suspected',
            secondAnchor: { blockId: aBlock.blockId, exact: aExact },
            detail: { kind: 'exact', matchLength: r.len, firstBlockId: aBlock.blockId, firstCharStart: aStart, firstCharEnd: aEnd },
          }),
        )
      }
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
