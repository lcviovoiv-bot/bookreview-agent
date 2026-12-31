/**
 * src/agents/exhaustive-chunks.ts —— v2.2 EX-02：穷尽审读的上下文分块（纯函数，不写、不 React、不调 LLM）。
 *
 * 口径（plan v2.2 §3.4 / §10.3）：
 *  - 上下文预算按 **contextWindow（token）** 计：`budgetLimit = floor(contextWindow * 0.82)`；
 *    `contextWindow` 缺省 / 非正按 **32,000** 保守回退，不按 256,000 假设。
 *  - 占位开销 `promptHeadChars`（默认 2,000；系统提示 / 模板 / 书卡 / 目录 / 章卡 / 输出 / 机械误差起）
 *    先从预算中扣除；`budgetLimit` 与 `promptHeadChars` 的差值即单 chunk 正文字符预算。
 *  - 正文按 **chunkId 里的块顺序**（bm.blocks 顺序，含空块 / excluded 块；不丢块）整块连续打包；
 *    只有整块装不进单 chunk 预算时才按块切开（`split: true`，`splitBlockId` + `segments` 带
 *    `charStart/charEnd` 标注块内 UTF-16 区间），切点不劈开代理对。
 *  - 覆盖集：`chunks` 的 `blockIds` 并集 == `bm.blocks` 中全部 blockId（每个 blockId 至少一个 chunk）。
 *  - 确定性：同 BookMap + 同 opts 两次调用逐字段相同；chunkId 固定 `chunk-001`…（3 位，超过则自然增长）。
 *  - `overBudget` = 该 chunk 的 `chars + promptHeadChars > budgetLimit`；`anyOverflow` = 任一块 `overBudget`。
 *    正常切块下 anyOverflow=false；`exhaustive-stats.context.anyOverflow=true` 时审计判 fail。
 *
 * 运行时：Node 24 原生 TS（仅可擦除语法），仅 import 仓内类型与 token 估算。
 */
import type { BookMap, BookBlock } from '../contracts.ts'
import { estimateTokens } from '../config/tokens.ts'

/** 分块预算比例（v2.2 §3.4：contextWindow 的 0.82）。 */
export const EXHAUSTIVE_CONTEXT_BUDGET_RATIO = 0.82
/** contextWindow 缺省（保守回退，不假设 256k）。 */
export const DEFAULT_CONTEXT_WINDOW = 32_000
/** prompt / 占位开销的默认字符数（plan §10.3 的 2000）。 */
export const DEFAULT_PROMPT_HEAD_CHARS = 2_000
/** chunk manifest schema。 */
export const EXHAUSTIVE_CHUNKS_SCHEMA = 'bookreview/exhaustive-chunks/1'

export interface ChunkOptions {
  /** 上下文窗口（token）；缺省 / 非正按 32,000 回退。 */
  contextWindow?: number
  /** 预算比例；缺省 0.82（非法值回退 0.82）。 */
  budgetRatio?: number
  /** 提示 / 占位开销（字符）；缺省 2000。 */
  promptHeadChars?: number
  /** 可选：单 chunk 字符预算上限（exhaustive 的 maxBookChars 只作单 chunk 上限）。 */
  maxChunkChars?: number
}

/** 块内区间（UTF-16 半开区间 [charStart, charEnd)）。 */
export interface ChunkSegment {
  blockId: string
  charStart: number
  charEnd: number
}

export interface ExhaustiveChunk {
  /** chunk-001, chunk-002, …（1 起） */
  chunkId: string
  /** 1 起的块序号（与 chunkId 编号一致，便于测试 chunkIndex 对应 block 范围） */
  chunkIndex: number
  /** 本块总数 */
  totalChunks: number
  /** 本块覆盖的 blockId（按 bm.blocks 顺序去重） */
  blockIds: string[]
  /** 本块正文字符数（UTF-16 code unit；各 segment 之和） */
  chars: number
  /** chars 的别名（Table 口径） */
  charCount: number
  /** 本块覆盖的第一 / 最后一个 blockId（覆盖范围） */
  firstBlockId: string
  lastBlockId: string
  /** 本块覆盖的章节（按章顺序去重） */
  chapterIds: string[]
  /** 逐块区间（含被拆块的子区间；整块时为 charStart=0 / charEnd=text.length） */
  segments: ChunkSegment[]
  /** true = 本块是单块 split 出来的子块（单块 > chunk 预算） */
  split?: boolean
  /** 被拆开的块 id（仅 split 时） */
  splitBlockId?: string
  /** 本块被拆开的块列表（split 时与 splitBlockId 同） */
  splitBlocks?: string[]
  /** 本块正文的 token 上界估算（不含 prompt 链头） */
  requestTokenEstimate: number
  /** 本块字符 + promptHeadChars 是否超过 budgetLimit */
  overBudget: boolean
}

export interface ExhaustiveChunkPlan {
  contextWindow: number
  budgetRatio: number
  /** floor(contextWindow * budgetRatio) */
  budgetLimit: number
  promptHeadChars: number
  /** 单 chunk 可用的正文字符预算（budgetLimit - promptHeadChars，至少 1） */
  chunkBudgetChars: number
  totalChars: number
  /** 全书是否装不进一次上下文（totalChars + promptHeadChars > budgetLimit） */
  needsChunks: boolean
  direct: boolean
  chunks: ExhaustiveChunk[]
  chunkCount: number
  /** 全部 blockId（bm.blocks 顺序；去重） */
  allBlockIds: string[]
  /** 全部 ids 的并集（= allBlockIds） */
  blockIds: string[]
  /** 全部块 id 的并集（= allBlockIds；plan §3.4 的 chunkBlockIds 口径） */
  chunkBlockIds: string[]
  /** 被拆开的块 id 列表 */
  splitBlockIds: string[]
  anyOverflow: boolean
}

export interface ExhaustiveChunksManifest {
  schema: typeof EXHAUSTIVE_CHUNKS_SCHEMA
  mode: 'exhaustive'
  contextWindow: number
  budgetRatio: number
  budgetLimit: number
  promptHeadChars: number
  totalChars: number
  needsChunks: boolean
  chunkCount: number
  anyOverflow: boolean
  /** 被拆开的块 id（单块 > 单 chunk 预算时会被拆；需保证 split 后仍覆盖原块） */
  splitBlockIds: string[]
  chunks: ExhaustiveChunk[]
}

// ---------------------------------------------------------------- 数值工具

/** 规范化 contextWindow：缺省 / 非正按 32000；下限 1024（plan §10.3）。 */
export function normalizeContextWindow(raw: unknown): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : 0
  if (n <= 0) return DEFAULT_CONTEXT_WINDOW
  return Math.max(1024, n)
}

/** 规范化预算比例。 */
export function normalizeBudgetRatio(raw: unknown): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? raw : EXHAUSTIVE_CONTEXT_BUDGET_RATIO
  if (!(n > 0 && n < 1)) return EXHAUSTIVE_CONTEXT_BUDGET_RATIO
  return n
}

/** 预算口径（可独立测试）：budgetLimit = floor(contextWindow * ratio)。 */
export function contextBudgetLimit(contextWindow: number, budgetRatio = EXHAUSTIVE_CONTEXT_BUDGET_RATIO): number {
  return Math.max(1, Math.floor(normalizeContextWindow(contextWindow) * normalizeBudgetRatio(budgetRatio)))
}

/**
 * 若 idx 落在代理对中间（前一个 code unit 是高代理），回退 1；保证不劈开代理对。
 * 若切点就退到 0（块首即代理对，且预算只有 1），则至少保留 1 个码点（前进到 2），避免死循环。
 */
function safeCut(text: string, start: number, end: number): number {
  let e = end
  if (e > start && e < text.length) {
    const c = text.charCodeAt(e - 1)
    if (c >= 0xd800 && c <= 0xdbff) {
      e = e - 1 > start ? e - 1 : e + 1
    }
  }
  if (e <= start) e = Math.min(text.length, start + 1)
  return Math.min(text.length, e)
}

interface RawChunk {
  segments: ChunkSegment[]
  splitBlockIds: string[]
}

// ---------------------------------------------------------------- 核心分块

/**
 * 按 contextWindow 把 BookMap 的全部块切成 chunks（确定性纯函数）。
 *
 * - 所有 chunk 的 blockIds 并集 = 全部 bm.blocks 的 blockId（含空文本 / excluded 块）。
 * - 单块超过单 chunk 成本预算时按块切子块（split:true，splitBlockId 标记），不会丢原文。
 * - 不返回 null 参数异常；库输入为空书时 chunks=[]（调用方按需要发 1 次空上下文请求）。
 */
export function computeChunks(bm: BookMap, opts: ChunkOptions = {}): ExhaustiveChunkPlan {
  const contextWindow = normalizeContextWindow(opts.contextWindow)
  const budgetRatio = normalizeBudgetRatio(opts.budgetRatio)
  const budgetLimit = Math.max(1, Math.floor(contextWindow * budgetRatio))

  // 请求头：确认为非负且不超过 0.82 预算的一半（极小 contextWindow 时保证正文仍有可用空间）。
  const requestedHead = typeof opts.promptHeadChars === 'number' && Number.isFinite(opts.promptHeadChars)
    ? Math.max(0, Math.floor(opts.promptHeadChars))
    : DEFAULT_PROMPT_HEAD_CHARS
  const promptHeadChars = Math.min(requestedHead, Math.floor(budgetLimit / 2))

  let chunkBudgetChars = Math.max(1, budgetLimit - promptHeadChars)
  const maxChunk = typeof opts.maxChunkChars === 'number' && Number.isFinite(opts.maxChunkChars) && opts.maxChunkChars > 0
    ? Math.floor(opts.maxChunkChars)
    : 0
  if (maxChunk > 0) chunkBudgetChars = Math.min(chunkBudgetChars, maxChunk)

  const rawBlocks = Array.isArray(bm?.blocks) ? bm.blocks : []
  const byId = new Map<string, BookBlock>()
  const orderedBlockIds: string[] = []
  for (const b of rawBlocks) {
    if (!b || typeof b.blockId !== 'string') continue
    if (!byId.has(b.blockId)) orderedBlockIds.push(b.blockId)
    byId.set(b.blockId, b)
  }
  let totalChars = 0
  for (const id of orderedBlockIds) {
    const t = byId.get(id)?.text
    totalChars += typeof t === 'string' ? t.length : 0
  }

  const rawChunks: RawChunk[] = []
  let current: ChunkSegment[] | null = null
  let currentChars = 0

  const flush = (): void => {
    if (current && current.length > 0) rawChunks.push({ segments: current, splitBlockIds: [] })
    current = null
    currentChars = 0
  }
  const pushRaw = (segments: ChunkSegment[], splitBlockIds: string[] = []): void => {
    rawChunks.push({ segments, splitBlockIds })
  }
  const splitBlock = (id: string, text: string): void => {
    let i = 0
    while (i < text.length) {
      let end = Math.min(text.length, i + chunkBudgetChars)
      if (end < text.length) end = safeCut(text, i, end)
      pushRaw([{ blockId: id, charStart: i, charEnd: end }], [id])
      i = end
    }
  }

  for (const id of orderedBlockIds) {
    const text = typeof byId.get(id)?.text === 'string' ? (byId.get(id)!.text as string) : ''
    const len = text.length
    if (len === 0) {
      // 空块也保留在覆盖集里：与当前块；若尚无当前块则当前块由空块起（后续非空块可继续）。
      if (!current) current = []
      current.push({ blockId: id, charStart: 0, charEnd: 0 })
      continue
    }
    if (len > chunkBudgetChars) {
      // 单块装不进当前预算：先把当前块收尾，再按块切成若干子块（不与其他块混装）。
      flush()
      splitBlock(id, text)
      continue
    }
    if (current && currentChars + len <= chunkBudgetChars) {
      current.push({ blockId: id, charStart: 0, charEnd: len })
      currentChars += len
      continue
    }
    // 当前块放不下整块：先收尾，再以新块。
    flush()
    current = [{ blockId: id, charStart: 0, charEnd: len }]
    currentChars = len
  }
  flush()

  const totalChunks = rawChunks.length
  const splitBlockIds: string[] = []
  const chunks: ExhaustiveChunk[] = rawChunks.map((rc, idx) => {
    const blockIds: string[] = []
    const chapterIds: string[] = []
    const segments: ChunkSegment[] = []
    let chars = 0
    let split = false
    for (const seg of rc.segments) {
      const b = byId.get(seg.blockId)
      const text = typeof b?.text === 'string' ? b.text : ''
      const s = Math.max(0, Math.min(text.length, seg.charStart))
      const e = Math.max(s, Math.min(text.length, seg.charEnd))
      segments.push({ blockId: seg.blockId, charStart: s, charEnd: e })
      chars += e - s
      if (!blockIds.includes(seg.blockId)) blockIds.push(seg.blockId)
      if (s > 0 || e < text.length) {
        split = true
        if (!splitBlockIds.includes(seg.blockId)) splitBlockIds.push(seg.blockId)
      }
      if (b && typeof b.chapterId === 'string' && b.chapterId !== '' && !chapterIds.includes(b.chapterId)) chapterIds.push(b.chapterId)
    }
    if (rc.splitBlockIds.length > 0) split = true
    // 正文 token 上界：按块区间原文（每块前加 〔id〕 前缀，较保守）。空块为空串。
    const bodyText = segments.map((seg) => {
      const b = byId.get(seg.blockId)
      const text = typeof b?.text === 'string' ? b.text : ''
      return `〔${seg.blockId}〕${text.slice(seg.charStart, seg.charEnd)}`
    }).join('\n')
    const tokenEstimate = estimateTokens(bodyText).tokens
    const chunkId = `chunk-${String(idx + 1).padStart(3, '0')}`
    const ch: ExhaustiveChunk = {
      chunkId,
      chunkIndex: idx + 1,
      totalChunks,
      blockIds,
      chars,
      charCount: chars,
      firstBlockId: blockIds[0] ?? '',
      lastBlockId: blockIds[blockIds.length - 1] ?? '',
      chapterIds,
      segments,
      requestTokenEstimate: tokenEstimate,
      overBudget: chars + promptHeadChars > budgetLimit,
    }
    if (split) {
      ch.split = true
      const uniqSplit = [...new Set(rc.splitBlockIds)]
      if (uniqSplit.length > 0) {
        ch.splitBlockId = uniqSplit[0]
        ch.splitBlocks = uniqSplit
      }
    }
    return ch
  })

  const needsChunks = totalChars + promptHeadChars > budgetLimit
  const anyOverflow = chunks.some((c) => c.overBudget)
  return {
    contextWindow,
    budgetRatio,
    budgetLimit,
    promptHeadChars,
    chunkBudgetChars,
    totalChars,
    needsChunks,
    direct: !needsChunks,
    chunks,
    chunkCount: chunks.length,
    allBlockIds: orderedBlockIds.slice(),
    blockIds: orderedBlockIds.slice(),
    chunkBlockIds: orderedBlockIds.slice(),
    splitBlockIds,
    anyOverflow,
  }
}

/** 生成 `exhaustive-chunks.json` 的 manifest（chunkId / blockIds / chars / requestTokenEstimate 等）。 */
export function chunksToManifest(plan: ExhaustiveChunkPlan): ExhaustiveChunksManifest {
  return {
    schema: EXHAUSTIVE_CHUNKS_SCHEMA,
    mode: 'exhaustive',
    contextWindow: plan.contextWindow,
    budgetRatio: plan.budgetRatio,
    budgetLimit: plan.budgetLimit,
    promptHeadChars: plan.promptHeadChars,
    totalChars: plan.totalChars,
    needsChunks: plan.needsChunks,
    chunkCount: plan.chunks.length,
    anyOverflow: plan.anyOverflow,
    splitBlockIds: plan.splitBlockIds.slice(),
    chunks: plan.chunks,
  }
}

/**
 * 覆盖校验：chunk 的 blockIds 并集是否覆盖 bm.blocks 的全部 blockId，且每个 block 至少在一个 chunk。
 * 返回 { ok, true, missing, extra }（用于测试 / 审计自检）。
 */
export function verifyChunkCoverage(
  bm: BookMap,
  plan: ExhaustiveChunkPlan,
): { ok: boolean; missing: string[]; extra: string[]; covered: string[] } {
  const all: string[] = []
  const seen = new Set<string>()
  for (const b of bm?.blocks ?? []) {
    if (b && typeof b.blockId === 'string' && !seen.has(b.blockId)) {
      seen.add(b.blockId)
      all.push(b.blockId)
    }
  }
  const covered = new Set<string>()
  for (const ch of plan.chunks) for (const id of ch.blockIds) covered.add(id)
  const missing = all.filter((id) => !covered.has(id))
  const extra = [...covered].filter((id) => !seen.has(id))
  return { ok: missing.length === 0 && extra.length === 0, missing, extra, covered: [...covered] }
}
