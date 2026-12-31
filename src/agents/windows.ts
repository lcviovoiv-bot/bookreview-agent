/**
 * agents/windows.ts —— S3.5 切片（滑窗）+ 块级覆盖账本（B3-01；CONTRACTS §6、v1.7 §6 S3.5、§3）。
 *
 * 口径（全部确定性：同 BookMap 两次调用结果逐字段相同；无随机 id、无时间）：
 *  - 窗口**不跨章**：windowId = `${chapterId}-w${两位章内序号}`（如 ch01-w01）；index 章内 1 起。
 *  - 每章把「非 excluded 且非空」的块按章序以 '\n' 连接成一段扁平文本 `flat`（章内偏移 = flat 的 UTF-16 偏移）；
 *    块原文一个字都不改（quote 回定位依赖原文逐字出现）。
 *  - 切分点优先落在**节边界**（本章除首块外的 heading 块起点）且使窗口落在 [minChars, maxChars] 内；
 *    其次落在块边界；两者都没有才在 maxChars 处切开（该块标 split，blockIds 会在两窗重复出现）。
 *  - 单块 > maxChars（8,000）→ 按 8,000 切块（不拆代理对），块可跨窗（split:true）。
 *  - 短于 orphanMin（400）的尾部孤块并进邻窗（不单独占一窗）；「短于 minChars 的窗」只在
 *    「本章本来就是短章」或「章尾余量」时出现（块粒度下无法再合，合了会超 maxChars）。
 *  - 无目录：bm.chapters.length === 1 且扁平文本 > maxChars → 固定 maxChars（8,000）字窗（fixed:true, noToc:true）。
 *  - excluded 块（quote/classic/code/textbox/field/revision）不进任何窗；覆盖账本把它们列进 `excluded`。
 *
 * 覆盖账本 buildCoverage：
 *  - 每窗有 4 路独立审读（PROFILE.verifiers = 4）→ 块 coveredBy = passesPerWindow × 包含它的窗数；
 *    「coveredBy 目标 4」即「至少被 1 个窗覆盖」。目标值可经 opts.coveredByTarget / passesPerWindow 覆盖（测试用）。
 *  - uncovered = 非 excluded 且 0 窗覆盖；insufficient = 非 excluded 且 coveredBy < 目标（含 uncovered）；
 *    excluded = [{blockId, reason}]（reason = block.excluded 的取值）。
 *
 * 计数单位：UTF-16 code unit（= String.prototype.length），与 CONTRACTS §0 的偏移单位一致。
 * 运行时：Node 24 原生 TS（仅可擦除语法），只用 node:* 内置模块。
 */
import type { BookBlock, BookMap, Chapter } from '../contracts.ts'
import { PROFILE, WINDOW } from '../config/constants.ts'

// v2.2 EX-02：穷尽审读的上下文分块（纯函数）。仅新增导出；sliceWindows 的默认行为 / 签名不变。
export {
  computeChunks,
  chunksToManifest,
  verifyChunkCoverage,
  contextBudgetLimit,
  normalizeContextWindow,
  normalizeBudgetRatio,
  EXHAUSTIVE_CONTEXT_BUDGET_RATIO,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_PROMPT_HEAD_CHARS,
  EXHAUSTIVE_CHUNKS_SCHEMA,
} from './exhaustive-chunks.ts'
export type {
  ChunkOptions,
  ChunkSegment,
  ExhaustiveChunk,
  ExhaustiveChunkPlan,
  ExhaustiveChunksManifest,
} from './exhaustive-chunks.ts'

// ---------------------------------------------------------------- 类型

/** 窗口内的一个片段：块 id + 该块内的 UTF-16 半开区间 [charStart, charEnd)。 */
export interface WindowSegment {
  blockId: string
  charStart: number
  charEnd: number
}

export interface Window {
  /** `ch01-w01`（章 id + 两位章内序号） */
  windowId: string
  chapterId: string
  /** 章内序号，1 起 */
  index: number
  /** 本窗涉及的块 id（按出现顺序去重；跨窗被切开的块会在多个窗里重复出现） */
  blockIds: string[]
  /** 本窗正文的字符数（UTF-16 code unit）= text.length */
  charCount: number
  /** 本窗正文（块原文以 '\n' 连接；被切开的块只含切片原文） */
  text: string
  /** 本窗起点在本章扁平文本中的 UTF-16 偏移（见文件头） */
  startOffsetInChapter: number
  /** 逐段定位（下游回定位 / 渲染标注用） */
  segments: WindowSegment[]
  /** true = 有块在本窗被切开（blockId 会与相邻窗重复） */
  split?: boolean
  /** 被切开的块 id（去重，按顺序） */
  splitBlocks?: string[]
  /** true = 本窗起点落在节边界（或上一窗在节边界收尾） */
  sectionAligned?: boolean
  /** true = 无目录固定窗（8,000 字切） */
  fixed?: boolean
  /** true = 全书无目录（单章且 > 8,000 字）走的固定窗分支 */
  noToc?: boolean
}

/** buildCoverage 的 opts（都可不传，默认取 constants）。 */
export interface CoverageOptions {
  /** coveredBy 目标（默认 WINDOW.coveredByTarget = 4） */
  coveredByTarget?: number
  /** 每个窗给该块贡献的覆盖次数（默认 PROFILE.verifiers = 4：一窗 4 路独立审读） */
  passesPerWindow?: number
}

export interface CoverageBlock {
  blockId: string
  coveredBy: number
  /** 包含该块的 windowId（按窗口顺序） */
  windows: string[]
}

export interface CoverageExcluded {
  blockId: string
  reason: string
}

export interface CoverageSummary {
  totalBlocks: number
  excludedBlocks: number
  /** 非 excluded 块数（应被评审的块） */
  evaluatedBlocks: number
  /** coveredBy >= 目标 的块数 */
  coveredBlocks: number
  uncoveredBlocks: number
  insufficientBlocks: number
  /** coveredBlocks / evaluatedBlocks（evaluatedBlocks=0 时记 1） */
  coveredRatio: number
}

/**
 * 连续「评审不充分」区段：按**书稿顺序**把 `insufficient` 的块聚成连续段。
 *
 * 措辞纪律（借鉴 MIT 仓库 lcviovoiv-bot/deepreview 的 coverageStatement）：
 * **「未产生批注」≠「未审阅」≠「无问题」**。本仓的 `insufficient` 是**覆盖次数不足**
 * （coveredBy < 目标），因此只能说「覆盖不充分」，绝不能说「未审阅」或「无问题」。
 */
export interface InsufficientSegment {
  /** 区段首块 / 末块（bookmap 顺序） */
  firstBlockId: string
  lastBlockId: string
  /** 区段内的块数 */
  blockCount: number
  /** 区段占应评审块的比例（0–1） */
  share: number
}

export interface Coverage {
  blocks: CoverageBlock[]
  uncovered: string[]
  insufficient: string[]
  excluded: CoverageExcluded[]
  coveredByTarget: number
  passesPerWindow: number
  summary: CoverageSummary
  /** 连续「评审不充分」区段（按书稿顺序；可为空） */
  insufficientSegments?: InsufficientSegment[]
}

// ---------------------------------------------------------------- 内部工具

interface BlockRange { block: BookBlock; start: number; end: number }

interface ChapterFlat {
  chapterId: string
  flat: string
  ranges: BlockRange[]
}

function chapterBlocksOf(bm: BookMap, chapter: Chapter): BookBlock[] {
  const byId = new Map<string, BookBlock>()
  for (const b of bm.blocks ?? []) if (b && typeof b.blockId === 'string') byId.set(b.blockId, b)
  const out: BookBlock[] = []
  for (const id of chapter.blockIds ?? []) {
    const b = byId.get(id)
    if (b) out.push(b)
  }
  // 章节 blockIds 漏掉的块（畸形 bm）：按章过滤补在后面，保持 bm.blocks 顺序
  if (out.length === 0) for (const b of bm.blocks ?? []) if (b && b.chapterId === chapter.chapterId) out.push(b)
  return out
}

/** 本章扁平文本：非 excluded 且非空的块以 '\n' 连接；记每块的 [start,end)。 */
function flattenChapter(bm: BookMap, chapter: Chapter): ChapterFlat {
  const blocks = chapterBlocksOf(bm, chapter)
  const parts: string[] = []
  const ranges: BlockRange[] = []
  let cursor = 0
  for (const block of blocks) {
    if (!block || block.excluded) continue
    const text = typeof block.text === 'string' ? block.text : ''
    if (text.length === 0) continue
    if (parts.length > 0) cursor += 1 // '\n' 分隔符
    const start = cursor
    parts.push(text)
    cursor += text.length
    ranges.push({ block, start, end: cursor })
  }
  return { chapterId: chapter.chapterId, flat: parts.join('\n'), ranges }
}

/** 若 idx 落在代理对中间（前一个 code unit 是高代理），回退 1，保证不劈开代理对。 */
function safeIndex(s: string, idx: number): number {
  if (idx <= 0 || idx >= s.length) return idx
  const c = s.charCodeAt(idx - 1)
  if (c >= 0xd800 && c <= 0xdbff) return idx - 1
  return idx
}

function segmentsOf(ranges: BlockRange[], start: number, end: number): WindowSegment[] {
  const out: WindowSegment[] = []
  for (const r of ranges) {
    if (r.end <= start) continue
    if (r.start >= end) break
    const s = Math.max(start, r.start)
    const e = Math.min(end, r.end)
    if (e > s) out.push({ blockId: r.block.blockId, charStart: s - r.start, charEnd: e - r.start })
  }
  return out
}

function isSectionHeading(block: BookBlock, isFirstBlockOfChapter: boolean): boolean {
  if (isFirstBlockOfChapter) return false
  if (block.type !== 'heading') return false
  if (block.headingLevel === undefined) return true
  return block.headingLevel >= 2
}

/** 章内「块边界」与「节边界」位置（flat 偏移）。 */
interface Boundaries {
  /** 全部块起点（含被切开块的分片起点），升序 */
  blockStarts: number[]
  /** 节（heading）块起点，升序 */
  sectionStarts: number[]
}

function boundariesOf(flat: ChapterFlat): Boundaries {
  const blockStarts: number[] = []
  const sectionStarts: number[] = []
  const maxChars = WINDOW.maxChars
  for (let i = 0; i < flat.ranges.length; i++) {
    const r = flat.ranges[i]!
    blockStarts.push(r.start)
    if (isSectionHeading(r.block, i === 0)) sectionStarts.push(r.start)
    // 单块 > maxChars：按 maxChars 切片，片与片的边界也是合法切点
    if (r.end - r.start > maxChars) {
      let p = r.start + maxChars
      while (p < r.end) {
        const q = safeIndex(flat.flat, p)
        if (q > r.start) blockStarts.push(q)
        p = q + maxChars
      }
    }
  }
  blockStarts.sort((a, b) => a - b)
  sectionStarts.sort((a, b) => a - b)
  return { blockStarts, sectionStarts }
}

/** 在 (lo, hi] 区间里取「最新一个 ≤ hi 且 ≥ lo」的边界；没有返回 -1。 */
function latestBoundaryIn(list: number[], lo: number, hi: number): number {
  let best = -1
  for (const v of list) {
    if (v > hi) break
    if (v >= lo) best = v
  }
  return best
}

function makeWindow(
  chapterId: string,
  index: number,
  flat: ChapterFlat,
  start: number,
  end: number,
  flags: { sectionAligned?: boolean; fixed?: boolean; noToc?: boolean },
): Window {
  const text = flat.flat.slice(start, end)
  const segments = segmentsOf(flat.ranges, start, end)
  const blockIds: string[] = []
  const splitBlocks: string[] = []
  for (const seg of segments) {
    if (!blockIds.includes(seg.blockId)) blockIds.push(seg.blockId)
    const r = flat.ranges.find((x) => x.block.blockId === seg.blockId)
    const whole = r ? r.end - r.start : 0
    if (whole > 0 && (seg.charStart > 0 || seg.charEnd < whole) && !splitBlocks.includes(seg.blockId)) splitBlocks.push(seg.blockId)
  }
  const w: Window = {
    windowId: `${chapterId}-w${String(index).padStart(2, '0')}`,
    chapterId,
    index,
    blockIds,
    charCount: text.length,
    text,
    startOffsetInChapter: start,
    segments,
  }
  if (splitBlocks.length > 0) {
    w.split = true
    w.splitBlocks = splitBlocks
  }
  if (flags.sectionAligned) w.sectionAligned = true
  if (flags.fixed) w.fixed = true
  if (flags.noToc) w.noToc = true
  return w
}

// ---------------------------------------------------------------- 单章切片

/** 无目录固定窗：按 maxChars 硬切（不拆代理对）。 */
function fixedWindows(flat: ChapterFlat): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = []
  const maxChars = WINDOW.maxChars
  let pos = 0
  while (pos < flat.flat.length) {
    let end = Math.min(flat.flat.length, pos + maxChars)
    if (end < flat.flat.length) end = Math.max(pos + 1, safeIndex(flat.flat, end))
    out.push({ start: pos, end })
    pos = end
  }
  return out
}

/** 滑窗切分（节边界优先 → 块边界 → maxChars 硬切；尾部孤块并进前一窗）。 */
function slidingWindows(flat: ChapterFlat): { start: number; end: number; sectionAligned: boolean }[] {
  const { minChars, maxChars, orphanMin } = WINDOW
  const total = flat.flat.length
  const bounds = boundariesOf(flat)
  const out: { start: number; end: number; sectionAligned: boolean }[] = []
  let pos = 0
  while (pos < total) {
    if (total - pos <= maxChars) {
      out.push({ start: pos, end: total, sectionAligned: bounds.sectionStarts.includes(pos) })
      break
    }
    const lo = pos + minChars
    const hi = pos + maxChars
    // 1) 节边界优先
    let cut = latestBoundaryIn(bounds.sectionStarts, lo, hi)
    let aligned = cut > 0
    // 2) 其次块边界
    if (cut < 0) cut = latestBoundaryIn(bounds.blockStarts, lo, hi)
    // 3) 都没有：maxChars 处硬切（会把块切开）
    if (cut < 0) cut = safeIndex(flat.flat, hi)
    if (cut <= pos) cut = safeIndex(flat.flat, hi)
    // 4) 不留下 < orphanMin 的字尾巴：把切点前移
    if (total - cut < orphanMin) {
      const maxCut = total - orphanMin
      let alt = latestBoundaryIn(bounds.sectionStarts, lo, Math.min(hi, maxCut))
      if (alt < 0) alt = latestBoundaryIn(bounds.blockStarts, lo, Math.min(hi, maxCut))
      if (alt > pos) {
        cut = alt
      } else if (Math.min(hi, maxCut) > pos && Math.min(hi, maxCut) >= lo) {
        cut = safeIndex(flat.flat, Math.min(hi, maxCut))
      }
    }
    out.push({ start: pos, end: cut, sectionAligned: aligned || bounds.sectionStarts.includes(cut) })
    pos = cut
  }
  return out
}

/** 短于 400 的「孤立窗」并进邻窗：先试「合并不超 maxChars」，仍为孤块（< orphanMin）则无条件并入。 */
function mergeOrphans(wins: { start: number; end: number; sectionAligned: boolean }[]): void {
  const { minChars, maxChars, orphanMin } = WINDOW
  let changed = true
  while (changed && wins.length > 1) {
    changed = false
    for (let k = 0; k < wins.length; k++) {
      const w = wins[k]!
      const len = w.end - w.start
      if (len >= minChars) continue
      // 先并后一窗（仍是同一章，章尾除外）
      if (k + 1 < wins.length && wins[k + 1]!.end - w.start <= maxChars) {
        w.end = wins[k + 1]!.end
        wins.splice(k + 1, 1)
        changed = true
        break
      }
      // 再并前一窗
      if (k > 0 && w.end - wins[k - 1]!.start <= maxChars) {
        wins[k - 1]!.end = w.end
        wins.splice(k, 1)
        changed = true
        break
      }
      // 仍为孤块（< orphanMin）：无条件并入邻窗（允许略超 maxChars，最多 +orphanMin）
      if (len < orphanMin) {
        if (k > 0) {
          wins[k - 1]!.end = w.end
          wins.splice(k, 1)
        } else {
          w.end = wins[1]!.end
          wins.splice(1, 1)
        }
        changed = true
        break
      }
    }
  }
}

/** 单章 → 窗口区间（已含孤儿合并）。 */
function chapterWindowRanges(flat: ChapterFlat, noToc: boolean): { start: number; end: number; sectionAligned: boolean; fixed?: boolean; noToc?: boolean }[] {
  if (flat.flat.length === 0) return []
  if (noToc) {
    return fixedWindows(flat).map((w) => ({ ...w, sectionAligned: false, fixed: true, noToc: true }))
  }
  const wins = slidingWindows(flat)
  mergeOrphans(wins)
  return wins
}

// ---------------------------------------------------------------- 对外 API

/**
 * 全书切片：每章 0..n 个窗口（空章 0 个）。见文件头口径。
 * 不修改 bm；确定性（同输入逐字段相同）。
 */
export function sliceWindows(bm: BookMap): Window[] {
  const out: Window[] = []
  const chapters = Array.isArray(bm?.chapters) ? bm.chapters : []
  const flats = chapters.map((c) => flattenChapter(bm, c))
  const totalChars = flats.reduce((a, f) => a + f.flat.length, 0)
  const noToc = chapters.length === 1 && totalChars > WINDOW.maxChars
  for (const flat of flats) {
    const ranges = chapterWindowRanges(flat, noToc)
    let index = 0
    for (const r of ranges) {
      index += 1
      out.push(makeWindow(flat.chapterId, index, flat, r.start, r.end, {
        sectionAligned: r.sectionAligned,
        fixed: r.fixed,
        noToc: r.noToc,
      }))
    }
  }
  return out
}

/**
 * 块级覆盖账本（见文件头口径）。
 * coveredBy = passesPerWindow × 包含该块的窗口数（默认 4 × 窗数）；excluded 块 coveredBy 记 0 并列 `excluded`。
 */
export function buildCoverage(bm: BookMap, windows: Window[], opts: CoverageOptions = {}): Coverage {
  const coveredByTarget = typeof opts.coveredByTarget === 'number' ? opts.coveredByTarget : WINDOW.coveredByTarget
  const passesPerWindow = typeof opts.passesPerWindow === 'number' ? opts.passesPerWindow : PROFILE.verifiers

  const winIdsByBlock = new Map<string, string[]>()
  for (const w of windows ?? []) {
    if (!w || typeof w.windowId !== 'string') continue
    const seen = new Set<string>()
    for (const id of w.blockIds ?? []) {
      if (seen.has(id)) continue
      seen.add(id)
      const arr = winIdsByBlock.get(id)
      if (arr) arr.push(w.windowId)
      else winIdsByBlock.set(id, [w.windowId])
    }
  }

  const blocks: CoverageBlock[] = []
  const uncovered: string[] = []
  const insufficient: string[] = []
  const excluded: CoverageExcluded[] = []
  let coveredBlocks = 0
  let evaluatedBlocks = 0

  for (const b of bm?.blocks ?? []) {
    if (!b || typeof b.blockId !== 'string') continue
    const wins = b.excluded ? [] : (winIdsByBlock.get(b.blockId) ?? [])
    const coveredBy = wins.length * passesPerWindow
    blocks.push({ blockId: b.blockId, coveredBy, windows: wins })
    if (b.excluded) {
      excluded.push({ blockId: b.blockId, reason: b.excluded })
      continue
    }
    evaluatedBlocks += 1
    if (wins.length === 0) uncovered.push(b.blockId)
    if (coveredBy < coveredByTarget) insufficient.push(b.blockId)
    else coveredBlocks += 1
  }

  const summary: CoverageSummary = {
    totalBlocks: blocks.length,
    excludedBlocks: excluded.length,
    evaluatedBlocks,
    coveredBlocks,
    uncoveredBlocks: uncovered.length,
    insufficientBlocks: insufficient.length,
    coveredRatio: evaluatedBlocks === 0 ? 1 : coveredBlocks / evaluatedBlocks,
  }
  return {
    blocks, uncovered, insufficient, excluded, coveredByTarget, passesPerWindow, summary,
    insufficientSegments: insufficientSegmentsOf(bm, insufficient, evaluatedBlocks),
  }
}

/**
 * 把 `insufficient` 的块按 **bookmap 块序**聚成连续区段。
 * 段内允许夹杂 excluded 块（它们不参与评审，不打断「连续」）；段长 ≥ `minLen`（默认 3）才报。
 */
export function insufficientSegmentsOf(
  bm: BookMap,
  insufficient: readonly string[],
  evaluatedBlocks: number,
  minLen = 3,
): InsufficientSegment[] {
  const bad = new Set(insufficient)
  if (bad.size === 0) return []
  const out: InsufficientSegment[] = []
  let start: string | null = null
  let last: string | null = null
  let count = 0
  const flush = (): void => {
    if (start !== null && last !== null && count >= minLen) {
      out.push({ firstBlockId: start, lastBlockId: last, blockCount: count, share: evaluatedBlocks > 0 ? count / evaluatedBlocks : 0 })
    }
    start = null
    last = null
    count = 0
  }
  for (const b of bm?.blocks ?? []) {
    if (!b || typeof b.blockId !== 'string') continue
    if (b.excluded) continue // 不打断连续性
    if (bad.has(b.blockId)) {
      if (start === null) start = b.blockId
      last = b.blockId
      count += 1
    } else {
      flush()
    }
  }
  flush()
  return out
}

/** 覆盖账本的已覆盖比例（`coveredBy ≥ 目标` 的块 / 非 excluded 块）；空书记 1。 */
export function coverageRatio(cov: Coverage): number {
  return cov.summary.coveredRatio
}
