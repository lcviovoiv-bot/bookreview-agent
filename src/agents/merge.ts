/**
 * src/agents/merge.ts —— S5 章级归并（方案 §6 S5 / §3「S5 | 章级归并 | 12 章 × 1 | 12」）。
 *
 * ## 为什么需要
 * 方案 §6 S5 规定：每章 1 次 LLM 调用，做**去重、统一严重度、章评、回写章卡**，产出
 * `chapter-review/ch-XX.json`，并把台账增量写回（`stage: 'S5'`）。`src/agents/prompts/merge.md`
 * 早已落盘，但此前**从未被调用**——同锚点合并完全由 fuse 的程序聚类承担。
 * 缺的是方案明确要求的三件事：**章评（chapterComment）**、**章级 rejected.json**、
 * **台账 stage: 'S5' 增量**。
 *
 * ## 口径（不得越界）
 * 1. **只做章级归并，不改判**：S5 输出的候选仍要过 `candidateFromRaw` 的 quote 回定位，
 *    回定位失败进 unanchored；**不产 suggestedEdit**（改法由 S4 的候选带，S5 不新造替换文本——
 *    避免把 LLM 归并产物升级为可执行修改，撞红线 1）。
 * 2. **不吞凭证失效**：`isAuthError` 原样上抛，由 `run-review` 中止整轮（与 S4/S6 同口径）。
 * 3. **失败不阻断**：单章失败只记 warning + 该章 `failed`；调用数照记（调用账可复算）。
 * 4. **path 命名**：`chapter:<chapterId>:merge`——fuse 的 `pathLabel` 取末段 `merge`。
 *    **D-042 已定口径**：归并是对本章 S4 候选的**再陈述**，不是又一路独立审读，故
 *    `passes` / `agreed` / 「≥3 路」升级判定**只数独立路**（fuse 的 `isRestatementLabel('merge')`），
 *    `pathsYes` 仍保留 `merge` 留痕可核。实测：2 路 S4 + 1 路 merge → `suspected / single_pass / passes:2`。
 *    注意：merge 候选的 `evidence` 仍参与 `clusterHasReproducibleEvidence`（可复现证据那一半），
 *    且其 `suggestedSeverity` 仍参与 `strongestClaim`——这两条**未**按再陈述排除（见 D-043）。
 *
 * ## 产出
 *   `chapter-review/<chapterId>.json`：{ chapterId, title, calls, retries, failed, candidateCount,
 *   unanchoredCount, rejected, chapterComment, windows, mergedAt }
 *   `chapter-review/rejected.json`（仅当有 rejected）：按章汇总被否决的候选（方案 §6 S5「冲突以带锚点可复现者为准，记 rejected.json」）
 *
 * 运行时：Node 24 原生 TS（仅可擦除语法），只用 node:* 与仓内相对导入（带 .ts）。
 */
import type { BookMap, Chapter, ModelCandidate } from '../contracts.ts'
import type { LlmClient } from '../llm/index.ts'
import { isAuthError, prefixFirstMessages } from '../llm/index.ts'
import { errMsg } from '../util/errors.ts'
import { logger } from '../util/logger.ts'
import { candidateFromRaw, mapBounded } from './verifier.ts'
import { renderPromptSegments } from './prompts.ts'
import type { PromptSegments } from './prompts.ts'

/** S5 单章结果。 */
export interface ChapterMergeResult {
  chapterId: string
  title: string
  /** 回定位成功的候选（进 fuse） */
  candidates: ModelCandidate[]
  /** quote 回定位失败的候选 */
  unanchored: ModelCandidate[]
  /** 被模型否决的候选（原始 raw + 理由） */
  rejected: { raw: unknown; reason: string }[]
  /** 章评（模型给；空串表示模型没给） */
  chapterComment: string
  /** 实际发出的逻辑调用数（含重试尝试） */
  calls: number
  retries: number
  /** true = 本章归并失败（两次都失败 / 返回非对象） */
  failed: boolean
  warnings: string[]
  /** 本章参与归并的窗口 id */
  windows: string[]
}

export interface RunMergeOptions {
  /** 单章失败后的重试次数（默认 1，与 S4/S6 一致） */
  maxRetries?: number
  /** 温度（缺省 0：归并是收敛任务，不要发散） */
  temperature?: number
  /**
   * v2.0 Phase 1（DAG 并发）：**章间**有界并发度。缺省 1 = 纯串行（既有行为逐字节不变）。
   * 并发只改变发出顺序 / 墙钟：结果数组、`onChapter` / `saveChapter` 回调顺序、warnings 汇总
   * 一律仍按 `bm.chapters` 序（与串行一致 → 产物确定性）。调用账（calls / retries）口径不变。
   */
  concurrency?: number
  /** 逐章检查点读取（命中则复用，**不发调用**）；返回 null 表示未命中 */
  loadChapter?: (chapterId: string) => ChapterMergeResult | null
  /** 逐章检查点写入（调用方负责存盘与 skipped/ran 记账） */
  saveChapter?: (chapterId: string, result: ChapterMergeResult) => void
  /** 每章完成即回调（成功 / 失败都调；供调用方在后续抛错时仍能落已完成章的产物） */
  onChapter?: (result: ChapterMergeResult) => void
}

export interface MergeResult {
  chapters: ChapterMergeResult[]
  calls: number
  retries: number
  /** 失败的章 id */
  failed: string[]
  warnings: string[]
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function strOf(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

/**
 * 单章归并的 prompt 输入：`{{chapterId}}` / `{{chapterTitle}}` / `{{mechanicalKnown}}` / `{{windowCandidates}}`。
 * `windowCandidates` 是本章各窗候选的 JSON 数组（只带 S5 需要的字段，避免 prompt 爆炸）。
 */
function buildPrompt(chapter: Chapter, mechText: string, chapterCandidates: readonly ModelCandidate[]): PromptSegments {
  const slim = chapterCandidates.map((c, i) => ({
    index: i,
    blockId: c.blockId ?? '',
    quote: c.quote,
    summary: c.summary,
    category: c.category,
    suggestedTriage: c.suggestedTriage,
    suggestedSeverity: c.suggestedSeverity,
    path: c.path,
  }))
  return renderPromptSegments('merge', {
    chapterId: chapter.chapterId,
    chapterTitle: chapter.title,
    mechanicalKnown: mechText,
    windowCandidates: JSON.stringify(slim),
  })
}

/**
 * S5 主入口：按章归并。
 *
 * @param llm        LlmClient（凭证失效时抛 LLM_AUTH，调用方负责中止整轮）
 * @param bm         BookMap（用于 quote 回定位）
 * @param candidates S4 全部候选（按 `blockId` 的章前缀分章）
 * @param windows    窗口列表（用于把候选归到章、以及记录本章参与归并的窗口）
 * @param mechText   机械层已知项文本（按章给；调用方传 `chapterId → text`）
 */
export async function runChapterMerge(
  llm: LlmClient,
  bm: BookMap,
  candidates: readonly ModelCandidate[],
  windows: readonly { windowId: string; chapterId: string; blockIds: string[] }[],
  mechTextByChapter: Readonly<Record<string, string>>,
  opts: RunMergeOptions = {},
): Promise<MergeResult> {
  const maxRetries = typeof opts.maxRetries === 'number' && opts.maxRetries >= 0 ? Math.floor(opts.maxRetries) : 1
  const temperature = typeof opts.temperature === 'number' ? opts.temperature : 0
  // v2.0 Phase 1（DAG 并发）：缺省 1 = 纯串行（既有行为不变）；run-review 传 6。
  const concurrency = typeof opts.concurrency === 'number' && opts.concurrency > 0 ? Math.floor(opts.concurrency) : 1
  const warnings: string[] = []
  const chapters: ChapterMergeResult[] = []
  let totalCalls = 0
  let totalRetries = 0
  const failed: string[] = []

  const byChapter = new Map<string, ModelCandidate[]>()
  for (const c of candidates) {
    const cid = chapterIdOfBlock(bm, c.blockId)
    if (cid === null) continue
    const arr = byChapter.get(cid)
    if (arr) arr.push(c)
    else byChapter.set(cid, [c])
  }
  const windowsByChapter = new Map<string, string[]>()
  for (const w of windows) {
    const arr = windowsByChapter.get(w.chapterId)
    if (arr) arr.push(w.windowId)
    else windowsByChapter.set(w.chapterId, [w.windowId])
  }

  /** 单章归并：只做调用与解析，**不**触碰 chapters / failed / 回调（由外层按章序统一做，并发下顺序确定）。 */
  const mergeOne = async (chapter: Chapter): Promise<{ res: ChapterMergeResult; cached: boolean; empty: boolean }> => {
    const chapterCandidates = byChapter.get(chapter.chapterId) ?? []
    const chapterWindows = windowsByChapter.get(chapter.chapterId) ?? []
    // 本章**没有任何窗口被评审**（触顶 / 凭证失效导致 S4 未跑完）→ 不发调用：
    // 没东西可归并，且把未评审的章报成「已归并」会掩盖覆盖缺口。
    if (chapterWindows.length === 0) {
      const empty: ChapterMergeResult = {
        chapterId: chapter.chapterId, title: chapter.title, candidates: [], unanchored: [], rejected: [],
        chapterComment: '', calls: 0, retries: 0, failed: false, warnings: [], windows: [],
      }
      return { res: empty, cached: false, empty: true }
    }
    // 本章有窗口但候选为空（窗口被评审过、确实没报问题）→ 仍发 1 次归并：
    // 方案 §3 的「12 章 × 1」是按章计的固定口径，章评（chapterComment）也要靠它产出。
    if (chapterCandidates.length === 0) {
      logger.info(`S5 ${chapter.chapterId}: 本章无候选，仍按章发 1 次归并（取章评）`)
    }

    // 检查点命中 → 复用（不发调用）
    const cached = opts.loadChapter?.(chapter.chapterId) ?? null
    if (cached !== null) {
      return { res: cached, cached: true, empty: false }
    }

    const prompt = buildPrompt(chapter, mechTextByChapter[chapter.chapterId] ?? '', chapterCandidates)
    let calls = 0
    let retries = 0
    let value: unknown = undefined
    let ok = false
    let lastErr = ''
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      // 凭证已失效（粘性）：不再计数、不再重试，直接上抛
      if ((llm as { authFailed?: boolean }).authFailed === true) {
        throw Object.assign(new Error('LLM 端点凭证已失效，中止 S5'), { code: 'LLM_AUTH' })
      }
      calls += 1
      try {
        const r = await llm.chatJson<unknown>(prefixFirstMessages(prompt), { temperature })
        value = r.value
        ok = true
        break
      } catch (e) {
        // 401 / 403：原样上抛（不吞成 failed），否则该章会被记成「已归并」（同 rev-dr D-1 的教训）
        if (isAuthError(e)) throw e
        lastErr = errMsg(e)
        if (attempt < maxRetries) retries += 1
      }
    }
    const res: ChapterMergeResult = {
      chapterId: chapter.chapterId, title: chapter.title, candidates: [], unanchored: [], rejected: [],
      chapterComment: '', calls, retries, failed: !ok, warnings: [], windows: chapterWindows,
    }
    if (!ok) {
      res.warnings.push(`S5 ${chapter.chapterId} 归并失败（已重试 ${retries} 次）: ${lastErr || 'unknown'}`)
      return { res, cached: false, empty: false }
    }
    if (!isRecord(value)) {
      res.failed = true
      res.warnings.push(`S5 ${chapter.chapterId} 返回不是 JSON 对象`)
      return { res, cached: false, empty: false }
    }

    res.chapterComment = strOf(value.chapterComment).trim()

    // 归并后的候选：过同一道 quote 回定位闸门；**不带 suggestedEdit**（S5 不新造替换文本）
    const rawList = Array.isArray(value.candidates) ? value.candidates : []
    const searchIds = chapter.blockIds ?? []
    for (const raw of rawList) {
      const r = candidateFromRaw(bm, raw, {
        path: `chapter:${chapter.chapterId}:merge`,
        searchBlockIds: searchIds,
      })
      // **S5 不新造替换文本**（红线 1：确定性终判只由程序做，LLM 只出候选）：
      // 归并是「去重 / 统一严重度 / 章评」，改法由 S4 的候选带。模型若给了 suggestedEdit 一律丢弃，
      // 否则它会被 fuse 当成可执行修改（fix 会执行 A 类）。
      if (r.candidate) res.candidates.push({ ...r.candidate, suggestedEdit: null })
      else if (r.unanchored) res.unanchored.push({ ...r.unanchored, suggestedEdit: null })
      if (r.warning) res.warnings.push(r.warning)
    }

    // rejected：模型否决的候选（按 index 指回本章输入；index 越界则丢弃并记 warning）
    const rejList = Array.isArray(value.rejected) ? value.rejected : []
    for (const r of rejList) {
      if (!isRecord(r)) continue
      const idx = typeof r.index === 'number' ? r.index : Number(r.index)
      const reason = strOf(r.reason).trim()
      if (!Number.isInteger(idx) || idx < 0 || idx >= chapterCandidates.length) {
        res.warnings.push(`S5 ${chapter.chapterId} rejected.index 越界（${String(r.index)}），已忽略`)
        continue
      }
      res.rejected.push({ raw: chapterCandidates[idx]!, reason: reason || '（模型未给理由）' })
    }

    return { res, cached: false, empty: false }
  }

  // 章间有界并发（默认 1 = 串行）：mapBounded 保留输入序；所有回调 / 汇总在返回后按章序做，
  // 所以 chapters / failed / warnings / 磁盘产物与串行完全一致。
  // 凭证失效**不**在 worker 里直接抛（否则已完成章的产物会随 mapBounded 短路一起丢）：
  // 记为 'auth' 标记 → 按章序先落已完成章 → 最后再上抛 LLM_AUTH（与串行「已完成的照常落盘」一致）。
  type Outcome = { kind: 'result'; res: ChapterMergeResult; cached: boolean; empty: boolean } | { kind: 'auth' } | { kind: 'notrun' }
  const authDead = (): boolean => (llm as { authFailed?: boolean }).authFailed === true
  const mergeResults = await mapBounded<Chapter, Outcome>(bm.chapters ?? [], concurrency, async (chapter) => {
    if (authDead()) return { kind: 'auth' }
    try {
      const r = await mergeOne(chapter)
      return { kind: 'result', ...r }
    } catch (e) {
      if (isAuthError(e)) return { kind: 'auth' }
      throw e
    }
  })
  let authHit = false
  for (const oc of mergeResults) {
    if (oc.kind !== 'result') { authHit = true; continue }
    const { res, cached, empty } = oc
    chapters.push(res)
    if (cached || empty) {
      // 命中检查点 / 本章无窗口：复用上次结果，不发调用、不重落检查点
      // （口径同串行：命中检查点的章**不计入**本次 calls / retries）
      opts.onChapter?.(res)
      continue
    }
    totalCalls += res.calls
    totalRetries += res.retries
    if (res.failed) failed.push(res.chapterId)
    // 失败 / 返回非对象的章**不落检查点**（--resume 要能重跑），也不回调 onChapter（与串行一致）
    if (res.failed) continue
    opts.saveChapter?.(res.chapterId, res)
    opts.onChapter?.(res)
  }
  if (authHit) {
    // 原样上抛 LLM_AUTH（不吞成 failed），由 run-review 中止整轮并记未完成章
    throw Object.assign(new Error('LLM 端点凭证已失效，中止 S5'), { code: 'LLM_AUTH' })
  }

  if (failed.length > 0) logger.warn(`S5 章级归并：${failed.length} 章失败（${failed.join(', ')}）`)
  warnings.push(...chapters.flatMap((c) => c.warnings))
  return { chapters, calls: totalCalls, retries: totalRetries, failed, warnings }
}

/** 由候选的 blockId 反查所属章（`ch03.b007` → `ch03`）；查不到返回 null。 */
export function chapterIdOfBlock(bm: BookMap, blockId: string | undefined): string | null {
  if (typeof blockId !== 'string' || blockId.length === 0) return null
  const block = (bm.blocks ?? []).find((b) => b.blockId === blockId)
  if (block && typeof block.chapterId === 'string') return block.chapterId
  const i = blockId.indexOf('.')
  return i > 0 ? blockId.slice(0, i) : null
}
