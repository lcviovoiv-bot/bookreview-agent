/**
 * src/agents/recheck.ts —— 作者返稿增量复核（v2.0 §3.5 ③「返稿复核」，落地 R2-02，省 70%+ 调用）。
 *
 * 权威依据：docs/plan/bookreview_v2_upgrade_plan.md §3.5 ③：
 *   「支持作者返稿增量核查 `bookreview recheck`（落地 R2-02，省 70%+ 调用，未改项豁免须填理由）」。
 *
 * ## 本模块做什么 / 不做什么
 * **做**（纯程序、零外联、不调 LLM）：
 *   1. `diffBookMaps(oldBm, newBm)`：按章比对返稿前后的 BookMap，产出**改动章 / 未改章**（确定性）；
 *   2. `planRecheck(oldBm, newBm, request)`：把 `RecheckRequest`（mode/scope/chapterIds/reason）解析成
 *      可执行计划——哪些章重审、哪些章豁免（附理由）、预计调用数与**节省比例**；
 *   3. `runRecheck(input)`：把计划落成「只审改动章」的 run-review 调用（注入 `run` 以便测试 / CLI 复用），
 *      并把这次复核登记进 `workflow-state.json`（`registerRecheck`）。
 * **不做**：不做三审审批、不签核、不改 `review.json`、不联网、不覆盖原稿。
 * 真正的 LLM 审读仍由 `src/agents/run-review.ts` 承担；本模块只负责**范围裁剪与登记**。
 *
 * ## 口径
 *  - 章改动判定（确定性）：章标题变化、块数变化、任一块 `text` 变化、任一块 id 变化 → 视为改动；
 *    块序变化也算改动（顺序影响审读）。
 *  - `mode: 'full'` → 全量重审（所有章）；
 *    `mode: 'incremental'` → 只审改动章；**未改项豁免必须填 `reason`**（否则 `RECHECK_REASON_REQUIRED`）；
 *  - `scope: 'chapters'` + `chapterIds` → 只在给定章集合内判定（给定章之外的章既不重审也不豁免）；
 *  - 节省比例 = 1 − 重审章数 / 全书章数（章粒度上界；实际调用节省 ≥ 该比例的窗口占比）。
 *
 * ## 红线
 *  - 不覆盖原稿：复核产物写 `outDir`（调用方给，默认返稿目录），**不写原稿路径**；
 *  - 豁免必须留痕：`exemptions` 逐条带 `reason`（与 `registerRecheck` 同一口径）；
 *  - 不下结论：这里只产出「重审 / 豁免」的范围计划，不对稿件内容做任何判断。
 */
import type { BookBlock, BookMap, RecheckRequest, WorkflowState } from '../contracts.ts'
import { BrError } from '../util/errors.ts'
import { nowIso } from '../util/date.ts'
import { loadWorkflowState, registerRecheck, saveWorkflowState } from '../store/workflow.ts'

/** 一个章的改动判定结果。 */
export interface ChapterDiff {
  chapterId: string
  title: string
  changed: boolean
  /** 判定依据（确定性；changed=false 时为 '未改动'） */
  reason: string
  oldBlocks: number
  newBlocks: number
}

/** 返稿前后的全书差异。 */
export interface BookDiff {
  changedChapters: string[]
  unchangedChapters: string[]
  /** 新增章（返稿新增）/ 删除章（返稿删掉） */
  addedChapters: string[]
  removedChapters: string[]
  chapters: ChapterDiff[]
}

/** 一条豁免记录（未改项豁免须带理由）。 */
export interface RecheckExemption {
  chapterId: string
  title: string
  reason: string
}

/** 复核计划。 */
export interface RecheckPlan {
  mode: 'incremental' | 'full'
  scope: 'all' | 'chapters'
  /** 本次要重审的章（升序，保持 bookmap 章序） */
  reviewChapterIds: string[]
  /** 本次豁免的章（未改 / 不在 scope 内），逐条带理由 */
  exemptions: RecheckExemption[]
  /** 全书章数（返稿后的新 BookMap） */
  totalChapters: number
  /** 预计节省比例（0..1；full 恒为 0） */
  savedRatio: number
  diff: BookDiff
}

/** 复核执行结果。 */
export interface RecheckResult extends RecheckPlan {
  bookId: string
  outDir: string
  /** 实际执行了重审的章数 */
  reviewedChapters: number
  /** 注入 / 缺省的 run-review 返回值（未执行时为 null） */
  runResult: Record<string, unknown> | null
  /** 登记后的工作流状态（未落盘时为 null） */
  workflow: WorkflowState | null
  at: string
}

// ---------------------------------------------------------------- 差异

function blockKey(b: BookBlock): string {
  return `${b.blockId}\u0000${b.type}\u0000${b.excluded ?? ''}\u0000${b.headingLevel ?? ''}\u0000${b.text ?? ''}`
}

/** 单个章的确定性改动判定（纯函数）。 */
export function diffChapter(oldCh: { chapterId: string; title: string; blockIds: string[] } | undefined,
  newCh: { chapterId: string; title: string; blockIds: string[] },
  oldBlocks: readonly BookBlock[],
  newBlocks: readonly BookBlock[]): ChapterDiff {
  const base: ChapterDiff = {
    chapterId: newCh.chapterId,
    title: newCh.title ?? '',
    changed: false,
    reason: '未改动',
    oldBlocks: oldBlocks.length,
    newBlocks: newBlocks.length,
  }
  if (!oldCh) return { ...base, changed: true, reason: '返稿新增章' }
  if ((oldCh.title ?? '') !== (newCh.title ?? '')) return { ...base, changed: true, reason: '章标题变化' }
  if (oldBlocks.length !== newBlocks.length) return { ...base, changed: true, reason: `块数变化 ${oldBlocks.length} → ${newBlocks.length}` }
  for (let i = 0; i < newBlocks.length; i += 1) {
    const a = oldBlocks[i]!
    const b = newBlocks[i]!
    if (blockKey(a) !== blockKey(b)) {
      const why = a.blockId !== b.blockId ? `块 id 变化 ${a.blockId} → ${b.blockId}`
        : (a.text ?? '') !== (b.text ?? '') ? `块 ${b.blockId} 文本变化`
        : `块 ${b.blockId} 属性变化`
      return { ...base, changed: true, reason: why }
    }
  }
  return base
}

function blocksOf(bm: BookMap, chapterId: string): BookBlock[] {
  const ch = bm.chapters.find(c => c.chapterId === chapterId)
  const ids = ch?.blockIds ?? []
  const byId = new Map(bm.blocks.map(b => [b.blockId, b] as const))
  const out: BookBlock[] = []
  for (const id of ids) {
    const b = byId.get(id)
    if (b) out.push(b)
  }
  return out
}

/** 返稿前后两本 BookMap 的全书差异（纯函数、确定性）。 */
export function diffBookMaps(oldBm: BookMap, newBm: BookMap): BookDiff {
  const oldById = new Map(oldBm.chapters.map(c => [c.chapterId, c] as const))
  const newById = new Map(newBm.chapters.map(c => [c.chapterId, c] as const))
  const chapters: ChapterDiff[] = []
  for (const ch of newBm.chapters) {
    const old = oldById.get(ch.chapterId)
    chapters.push(diffChapter(old, ch, old ? blocksOf(oldBm, ch.chapterId) : [], blocksOf(newBm, ch.chapterId)))
  }
  const removedChapters = oldBm.chapters.filter(c => !newById.has(c.chapterId)).map(c => c.chapterId)
  const addedChapters = chapters.filter(c => c.reason === '返稿新增章').map(c => c.chapterId)
  return {
    changedChapters: chapters.filter(c => c.changed).map(c => c.chapterId),
    unchangedChapters: chapters.filter(c => !c.changed).map(c => c.chapterId),
    addedChapters,
    removedChapters,
    chapters,
  }
}

// ---------------------------------------------------------------- 计划

function normalizeRequest(req: RecheckRequest): RecheckRequest {
  if (!req || typeof req !== 'object') throw new BrError('RECHECK_REQUEST_INVALID', 'recheck 请求必须是对象')
  if (req.mode !== 'incremental' && req.mode !== 'full') throw new BrError('RECHECK_MODE_INVALID', `mode 只允许 'incremental' | 'full'，收到 ${String(req.mode)}`)
  if (req.scope !== 'all' && req.scope !== 'chapters') throw new BrError('RECHECK_SCOPE_INVALID', `scope 只允许 'all' | 'chapters'，收到 ${String(req.scope)}`)
  if (req.scope === 'chapters') {
    const ids = Array.isArray(req.chapterIds) ? req.chapterIds.filter((x): x is string => typeof x === 'string' && x !== '') : []
    if (ids.length === 0) throw new BrError('RECHECK_SCOPE_INVALID', 'scope=chapters 时必须给出 chapterIds')
    return { ...req, chapterIds: [...new Set(ids)] }
  }
  return { ...req }
}

/**
 * 由差异 + 请求生成复核计划（纯函数）。
 *
 * @throws RECHECK_REASON_REQUIRED  incremental 模式存在豁免章但未填 reason
 * @throws RECHECK_SCOPE_INVALID    scope=chapters 给的章在返稿 BookMap 里全都不存在
 */
export function planRecheck(oldBm: BookMap, newBm: BookMap, request: RecheckRequest): RecheckPlan {
  const req = normalizeRequest(request)
  const diff = diffBookMaps(oldBm, newBm)
  const total = newBm.chapters.length
  const inScope = (id: string): boolean => req.scope === 'all' || (req.chapterIds ?? []).includes(id)
  const titles = new Map(newBm.chapters.map(c => [c.chapterId, c.title ?? ''] as const))
  const reasonText = typeof req.reason === 'string' ? req.reason.trim() : ''

  if (req.mode === 'full') {
    const review = newBm.chapters.filter(c => inScope(c.chapterId)).map(c => c.chapterId)
    if (review.length === 0) throw new BrError('RECHECK_SCOPE_INVALID', 'scope=chapters 给出的章在返稿中都不存在')
    return { mode: 'full', scope: req.scope, reviewChapterIds: review, exemptions: [], totalChapters: total, savedRatio: 0, diff }
  }

  const review: string[] = []
  const exemptions: RecheckExemption[] = []
  for (const c of diff.chapters) {
    if (!inScope(c.chapterId)) continue
    if (c.changed) { review.push(c.chapterId); continue }
    exemptions.push({ chapterId: c.chapterId, title: titles.get(c.chapterId) ?? c.title, reason: reasonText })
  }
  if (review.length === 0 && exemptions.length === 0) {
    throw new BrError('RECHECK_SCOPE_INVALID', 'scope=chapters 给出的章在返稿中都不存在')
  }
  if (exemptions.length > 0 && reasonText === '') {
    throw new BrError('RECHECK_REASON_REQUIRED', `增量复核有 ${exemptions.length} 章未改并被豁免，必须填写 reason（未改项豁免须填理由）`)
  }
  const savedRatio = total > 0 ? Math.max(0, 1 - review.length / total) : 0
  return { mode: 'incremental', scope: req.scope, reviewChapterIds: review, exemptions, totalChapters: total, savedRatio, diff }
}

// ---------------------------------------------------------------- 执行

export interface RecheckInput {
  oldBm: BookMap
  newBm: BookMap
  /** 复核产物目录（**不得**是原稿路径；本模块不写原稿） */
  outDir: string
  request: RecheckRequest
  /** 返稿文件路径（透传给 run-review；缺省不执行只出计划） */
  docPath?: string
  baseUrl?: string
  model?: string
  apiKey?: string
  asOf?: string
  arm?: 'A' | 'A+' | 'B'
  precision?: 'accurate' | 'recall'
  packsDir?: string
  /**
   * 实际执行重审的注入点（缺省动态 import `../agents/run-review.ts` 的 `runReview`）。
   * 传入 `null` → 只出计划不执行（`planOnly`）。
   */
  run?: ((o: Record<string, unknown>) => Promise<Record<string, unknown>>) | null
  /** 是否把这次复核登记进 `workflow-state.json`（缺省 true；登记失败不阻断复核本身） */
  registerWorkflow?: boolean
  now?: string
}

/**
 * 执行返稿复核：出计划 →（可选）只对改动章跑 run-review → 登记 workflow-state。
 *
 * 「只审改动章」通过给 `runReview` 传 `chapterIds` 实现；run-review 未支持该参数时，
 * 计划与豁免清单仍如实产出（`reviewedChapters` 记 0），**不假装审过**。
 */
export async function runRecheck(input: RecheckInput): Promise<RecheckResult> {
  const plan = planRecheck(input.oldBm, input.newBm, input.request)
  const at = input.now ?? nowIso()
  let runResult: Record<string, unknown> | null = null
  let reviewedChapters = 0

  // P1-1：未传自定义 run 且未传 docPath 时只出计划不执行（不调 parseDocument(undefined) 崩溃）
  if (input.run !== null && plan.reviewChapterIds.length > 0 && (typeof input.run === 'function' || Boolean(input.docPath))) {
    const exec = input.run ?? (async (o: Record<string, unknown>) => {
      const mod = (await import('./run-review.ts')) as unknown as {
        runReview: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>
      }
      return await mod.runReview(o)
    })
    runResult = await exec({
      ...(input.docPath ? { docPath: input.docPath } : {}),
      outDir: input.outDir,
      ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.apiKey ? { apiKey: input.apiKey } : {}),
      ...(input.asOf ? { asOf: input.asOf } : {}),
      ...(input.arm ? { arm: input.arm } : {}),
      ...(input.precision ? { precision: input.precision } : {}),
      ...(input.packsDir ? { packsDir: input.packsDir } : {}),
      // 增量复核的范围：只审改动章（run-review 已支持按 chapterIds 裁剪）
      chapterIds: plan.reviewChapterIds,
    })
    // P1-1：根据 runResult 真实完成态扣减未完成章节（401 中止 / 未完成窗不假装审过）
    const authAborted = Boolean((runResult as { authAborted?: unknown })?.authAborted)
    const unfinWins = Array.isArray((runResult as { unfinishedWindows?: unknown })?.unfinishedWindows)
      ? ((runResult as { unfinishedWindows: string[] }).unfinishedWindows)
      : []
    if (authAborted) {
      reviewedChapters = 0
    } else if (unfinWins.length > 0) {
      const incompleteCh = new Set(unfinWins.map((w) => String(w).replace(/-w\d+$/, '')))
      reviewedChapters = plan.reviewChapterIds.filter((ch) => !incompleteCh.has(ch)).length
    } else {
      reviewedChapters = plan.reviewChapterIds.length
    }
  }

  let workflow: WorkflowState | null = null
  if (input.registerWorkflow !== false) {
    try {
      const cur = loadWorkflowState(input.outDir)
      if (cur) {
        const reason = typeof input.request.reason === 'string' && input.request.reason.trim()
          ? input.request.reason.trim()
          : plan.exemptions.length > 0 ? plan.exemptions[0]!.reason : undefined
        const next = registerRecheck(cur, {
          ...input.request,
          ...(reason ? { reason } : {}),
          ...(input.request.scope === 'chapters' ? { chapterIds: input.request.chapterIds } : {}),
        }, at)
        saveWorkflowState(input.outDir, next)
        workflow = next
      }
    } catch {
      // 状态机拒绝（例如未 export 就 recheck）：不阻断复核本身，workflow 保持 null 由调用方披露
      workflow = null
    }
  }

  return {
    ...plan,
    bookId: input.newBm.bookId,
    outDir: input.outDir,
    reviewedChapters,
    runResult,
    workflow,
    at,
  }
}
