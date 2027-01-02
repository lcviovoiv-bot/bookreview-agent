/**
 * src/store/workflow.ts —— 单编辑工作流状态机（v2.0 §3.5 ③「显式工作流状态机」）。
 *
 * 权威依据：docs/plan/bookreview_v2_upgrade_plan.md §3.5。
 *
 * ## 范围收口（不得越界）
 * 新版方案 **明确不引入多角色「三审三校」行政审批 / 签批流**：本模块 100% 只服务
 * **单个责任编辑** 的直线流程 `upload → review → fix → format → export → recheck`。
 * 这里没有「初审 / 复审 / 终审」角色、没有签核、没有审批；`workflow-state.json` 只锁两件事：
 *   ① **`format` 必须在 `fix` 之后**（根治 M-6 / M-7 / M-8 的顺序失控）；
 *   ② 返稿复核（`recheck`）与内外双交付物（`DeliveryBundle`）的登记。
 *
 * ## 语义
 *  - 纯函数（`assertCanEnter` / `advanceStage` / `markFixDone` / `markFormatDone` /
 *    `registerRecheck` / `registerDelivery`）不碰磁盘、不读时间（`now` 由调用方给，默认 `nowIso()`）；
 *  - IO 包装（`loadWorkflowState` / `saveWorkflowState` / `ensureWorkflowState`）只读写
 *    `OutLayout.workflowState`（`workflow-state.json`），路径唯一来源是 `store/run-dir.ts`；
 *  - 状态文件缺失 / 损坏时 `loadWorkflowState` 返回 `null`（调用方用 `ensureWorkflowState` 初始化），
 *    损坏**不抛**——工作台不能因为一个状态文件写坏而打不开；但**状态机违规一律抛 `BrError`**。
 *
 * ## 硬门（唯一会抛的业务规则）
 *  - `FORMAT_BEFORE_FIX`：未完成 `fix` 就进 `format`；
 *  - `WORKFLOW_STAGE_ORDER`：`fix` 必须在 `review` 之后、`export` 必须在 `review` 之后、
 *    `recheck` 必须在 `export` 之后（返稿复核只能针对已交付的稿子）；
 *  - `WORKFLOW_FORMAT_DISABLED`：`format` 支线默认关闭（v1.7 §8C），未显式开启不得进入。
 */
import { existsSync } from 'node:fs'

import type { DeliveryBundle, RecheckRequest, ReviewStage, WorkflowState } from '../contracts.ts'
import { BrError } from '../util/errors.ts'
import { nowIso } from '../util/date.ts'
import { readJson, writeJson } from '../util/json.ts'
import { OutLayout, runPaths } from './run-dir.ts'

/** 单编辑直线流程的阶段序（`format` 可选、`recheck` 可重复）。 */
export const STAGE_ORDER: readonly ReviewStage[] = ['upload', 'review', 'fix', 'format', 'export', 'recheck']

/** 各阶段的前置阶段（`upload` 无前置）。 */
const STAGE_PREREQ: Readonly<Record<ReviewStage, readonly ReviewStage[]>> = {
  upload: [],
  review: ['upload'],
  fix: ['review'],
  format: ['fix'],
  export: ['review'],
  recheck: ['export'],
}

/** `format` 支线默认关闭（v1.7 §8C / 红线 5）；只有显式 `formatEnabled: true` 才允许进入。 */
export const FORMAT_DEFAULT_ENABLED = false

// ---------------------------------------------------------------- 纯函数

/** 初始状态（`upload` 阶段，尚未完成任何阶段）。 */
export function initWorkflowState(bookId: string, now: string = nowIso()): WorkflowState {
  return {
    bookId,
    currentStage: 'upload',
    completed: [],
    fixDone: false,
    formatDone: false,
    rechecks: [],
    deliveries: {},
    updatedAt: now,
    version: 1,
  }
}

function done(state: WorkflowState, stage: ReviewStage): boolean {
  return state.completed.includes(stage)
}

/**
 * 进入 `stage` 是否允许；不允许则抛 `BrError`（**这是本模块唯一的拒绝口径**）。
 *
 * @param opts.formatEnabled 是否显式开启 `format` 支线（默认关闭）
 */
export function assertCanEnter(
  state: WorkflowState,
  stage: ReviewStage,
  opts: { formatEnabled?: boolean } = {},
): void {
  if (!STAGE_ORDER.includes(stage)) throw new BrError('WORKFLOW_STAGE_UNKNOWN', `未知阶段：${String(stage)}`)
  // D-117（F-15）：直线流程不允许回退到更早阶段，也不允许重新进入已完成的阶段（recheck 可重复进入）。
  // 旧实现只查前置 → `review→fix→upload`、`export` 之后回 `review` 都被放行（阶段可任意倒退/跳级）。
  const curIdx = STAGE_ORDER.indexOf(state.currentStage)
  const tgtIdx = STAGE_ORDER.indexOf(stage)
  if (curIdx >= 0 && tgtIdx >= 0 && state.currentStage !== stage) {
    if (tgtIdx < curIdx) throw new BrError('WORKFLOW_STAGE_ORDER', `阶段不可回退：当前 ${state.currentStage}，请求进入 ${stage}`)
    if (stage !== 'recheck' && done(state, stage)) throw new BrError('WORKFLOW_STAGE_ORDER', `阶段 ${stage} 已完成，不得重复进入（当前 ${state.currentStage}）`)
  }
  if (stage === 'format') {
    // 硬门：format 必须在 fix 之后（§3.5 ③）。先判 fix，再判开关——顺序错是最该被拒的原因。
    if (!state.fixDone || !done(state, 'fix')) {
      throw new BrError('FORMAT_BEFORE_FIX', 'format 必须在 fix 之后：请先完成改稿（fix）再进入格式调整')
    }
    if (opts.formatEnabled !== true) {
      throw new BrError('WORKFLOW_FORMAT_DISABLED', 'format 支线默认关闭：需显式开启（formatEnabled=true）才能进入')
    }
    return
  }
  for (const pre of STAGE_PREREQ[stage]) {
    if (pre === 'fix') {
      if (!state.fixDone) throw new BrError('WORKFLOW_STAGE_ORDER', `${stage} 必须在 fix 之后`)
      continue
    }
    if (!done(state, pre) && state.currentStage !== pre) {
      throw new BrError('WORKFLOW_STAGE_ORDER', `${stage} 必须在 ${pre} 之后（当前已完成：${state.completed.join(' → ') || '无'}）`)
    }
  }
}

/** 进入 `stage` 是否允许（不抛；给 UI 做按钮置灰用）。 */
export function canEnter(state: WorkflowState, stage: ReviewStage, opts: { formatEnabled?: boolean } = {}): boolean {
  try {
    assertCanEnter(state, stage, opts)
    return true
  } catch {
    return false
  }
}

function bump(state: WorkflowState, now: string): WorkflowState {
  return { ...state, updatedAt: now, version: (state.version ?? 0) + 1 }
}

/**
 * 推进到 `stage`：校验前置 → 把 `currentStage` 记入 `completed`（去重、保持首次完成序）→ 置 `fixDone` /
 * `formatDone`。`recheck` 可重复进入（每次都记一条 `RecheckRequest` 由 `registerRecheck` 负责）。
 */
export function advanceStage(
  state: WorkflowState,
  stage: ReviewStage,
  opts: { formatEnabled?: boolean; now?: string } = {},
): WorkflowState {
  assertCanEnter(state, stage, opts)
  const now = opts.now ?? nowIso()
  const completed: ReviewStage[] = state.completed.slice()
  // 进入新阶段时，上一阶段若尚未记完成则补记（直线流程：currentStage 视为已完成）
  if (!completed.includes(state.currentStage)) completed.push(state.currentStage)
  if (!completed.includes(stage)) completed.push(stage)
  const next: WorkflowState = {
    ...state,
    currentStage: stage,
    completed,
    fixDone: state.fixDone || stage === 'fix',
    formatDone: state.formatDone || stage === 'format',
  }
  return bump(next, now)
}

function withStage(state: WorkflowState, stage: ReviewStage, now: string): WorkflowState {
  const completed: ReviewStage[] = state.completed.includes(stage) ? state.completed.slice() : [...state.completed, stage]
  return bump({ ...state, completed }, now)
}

/** 显式标记 `fix` 已完成（供 `fix` / `export --format` 之类的调用方在跑完改稿后登记）。 */
export function markFixDone(state: WorkflowState, now: string = nowIso()): WorkflowState {
  const next = withStage(state, 'fix', now)
  return { ...next, fixDone: true, currentStage: state.currentStage === 'upload' ? 'fix' : state.currentStage }
}

/** 显式标记 `format` 已完成（**必须** `fixDone`，否则抛 `FORMAT_BEFORE_FIX`）。 */
export function markFormatDone(state: WorkflowState, now: string = nowIso()): WorkflowState {
  if (!state.fixDone) throw new BrError('FORMAT_BEFORE_FIX', 'format 必须在 fix 之后：fixDone=false')
  return { ...withStage(state, 'format', now), formatDone: true }
}

/**
 * 登记一次返稿复核（`recheck`）。未改项豁免须填理由（R2-02）：
 * `mode==='incremental'` 且未给 `reason` → 抛 `RECHECK_REASON_REQUIRED`。
 */
export function registerRecheck(state: WorkflowState, req: RecheckRequest, now: string = nowIso()): WorkflowState {
  if (req.mode === 'incremental' && !(typeof req.reason === 'string' && req.reason.trim())) {
    throw new BrError('RECHECK_REASON_REQUIRED', '增量复核（incremental）的未改项豁免必须填写理由（reason）')
  }
  if (req.scope === 'chapters' && !(Array.isArray(req.chapterIds) && req.chapterIds.length > 0)) {
    throw new BrError('RECHECK_SCOPE_INVALID', 'scope=chapters 时必须给出 chapterIds')
  }
  const next = advanceStage(state, 'recheck', { now })
  return bump({ ...next, rechecks: [...next.rechecks, { ...req }] }, now)
}

/** 登记内 / 外交付物（`DeliveryBundle`）。 */
export function registerDelivery(state: WorkflowState, bundle: DeliveryBundle, now: string = nowIso()): WorkflowState {
  if (bundle.kind !== 'internal' && bundle.kind !== 'external') {
    throw new BrError('DELIVERY_KIND_INVALID', `未知交付物类型：${String(bundle.kind)}`)
  }
  const deliveries = { ...state.deliveries, [bundle.kind]: { ...bundle } }
  return bump({ ...state, deliveries }, now)
}

// ---------------------------------------------------------------- IO

/** `workflow-state.json` 的绝对路径（唯一来源：`OutLayout.workflowState`）。 */
export function workflowStatePath(outDir: string): string {
  return runPaths(outDir).workflowState
}

/** 读状态；文件缺失 / 不是对象 / 字段非法 → `null`（不抛：坏状态文件不能挡住工作台）。 */
export function loadWorkflowState(outDir: string): WorkflowState | null {
  const file = workflowStatePath(outDir)
  if (!existsSync(file)) return null
  let raw: unknown
  try {
    raw = readJson(file)
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  const completed = Array.isArray(o.completed) ? o.completed.filter((s): s is ReviewStage => STAGE_ORDER.includes(s as ReviewStage)) : []
  const currentStage = STAGE_ORDER.includes(o.currentStage as ReviewStage) ? (o.currentStage as ReviewStage) : 'upload'
  return {
    bookId: typeof o.bookId === 'string' ? o.bookId : '',
    currentStage,
    completed,
    fixDone: o.fixDone === true,
    formatDone: o.formatDone === true,
    rechecks: Array.isArray(o.rechecks) ? (o.rechecks as RecheckRequest[]) : [],
    deliveries: (o.deliveries && typeof o.deliveries === 'object' ? o.deliveries : {}) as WorkflowState['deliveries'],
    updatedAt: typeof o.updatedAt === 'string' ? o.updatedAt : '',
    version: typeof o.version === 'number' && Number.isFinite(o.version) ? o.version : 1,
  }
}

/** 写状态（原子写；`writeJson` 负责 tmp + rename）。 */
export function saveWorkflowState(outDir: string, state: WorkflowState): string {
  const file = workflowStatePath(outDir)
  writeJson(file, state)
  return file
}

/** 读状态；不存在则初始化并落盘（幂等）。 */
export function ensureWorkflowState(outDir: string, bookId: string): WorkflowState {
  const cur = loadWorkflowState(outDir)
  if (cur) return cur
  const init = initWorkflowState(bookId)
  saveWorkflowState(outDir, init)
  return init
}

/** 供 UI / 审计用的一句话状态摘要（确定性）。 */
export function describeWorkflow(state: WorkflowState): string {
  const stage = state.currentStage
  const fix = state.fixDone ? 'fix 已完成' : 'fix 未完成'
  const fmt = state.formatDone ? 'format 已完成' : 'format 未执行'
  const del = ['internal', 'external'].filter(k => state.deliveries[k as 'internal' | 'external']).join('+') || '无'
  return `阶段 ${stage} · ${fix} · ${fmt} · 交付物 ${del} · 返稿复核 ${state.rechecks.length} 次`
}
