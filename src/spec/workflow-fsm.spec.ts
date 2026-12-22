/**
 * src/spec/workflow-fsm.spec.ts —— v2.0 §3.6「Spec-as-Code」注册表之五：单编辑工作流状态机。
 *
 * 权威来源：docs/plan/bookreview_v2_upgrade_plan.md §3.5 ③「导出与返稿复核 + 显式工作流状态机」
 * 与 §3.6 第 1 条；类型来源：`src/contracts.ts` 的 `ReviewStage` / `WorkflowState`。
 *
 * ## 范围收口（不得越界）
 * 新版方案**明确不引入多角色「三审三校」行政审批 / 签批流**。本注册表只描述
 * **单个责任编辑** 的直线流程 `upload → review → fix → format → export → recheck`，
 * 唯一硬门是 **`format` 必须在 `fix` 之后**（根治 M-6 / M-7 / M-8 的顺序失控）。
 *
 * ## 本文件只定义注册表与状态机常量
 * 运行期实现（`assertCanEnter` / `advanceStage` / IO 包装）在 `src/store/workflow.ts`（task-63 owner）。
 * 本注册表**不 import、不修改** `src/store/workflow.ts`——只与 `src/contracts.ts` 的类型对齐，
 * 并导出纯常量 + 纯校验函数，供 ci-assert（`spec-registry-consistency`）与测试使用。
 *
 * 约束：零外部依赖；纯数据 + 纯函数；只用可擦除 TS 语法。
 */
import type { RecheckRequest, ReviewStage, WorkflowState } from '../contracts.ts'

/** 单编辑直线流程的阶段序（冻结；`format` 可选且默认关闭，`recheck` 可重复）。 */
export const WORKFLOW_STAGES: readonly ReviewStage[] = Object.freeze([
  'upload', 'review', 'fix', 'format', 'export', 'recheck',
] as const satisfies readonly ReviewStage[])

/** `format` 支线默认关闭（v1.7 §8C / 红线 5）：未显式开启不得进入。 */
export const FORMAT_DEFAULT_ENABLED = false

/** 状态机拒绝原因码（冻结；与 `src/store/workflow.ts` 抛出的 `BrError` code 对齐）。 */
export const WORKFLOW_REJECT_CODES = Object.freeze([
  'FORMAT_BEFORE_FIX', // 未完成 fix 就进 format（唯一硬门顺序）
  'WORKFLOW_STAGE_ORDER', // 前置阶段未完成
  'WORKFLOW_FORMAT_DISABLED', // format 默认关闭，未显式开启
  'WORKFLOW_STAGE_UNKNOWN', // 未知阶段
  'RECHECK_REASON_REQUIRED', // 增量复核未填理由（R2-02）
  'RECHECK_SCOPE_INVALID', // scope=chapters 缺 chapterIds
  'DELIVERY_KIND_INVALID', // 未知交付物类型
] as const)
export type WorkflowRejectCode = (typeof WORKFLOW_REJECT_CODES)[number]

/** 阶段转移声明：进入 `to` 需要哪些前置阶段已完成。 */
export interface StageTransition {
  readonly to: ReviewStage
  /** 必须已完成的前置阶段（顺序即执行序） */
  readonly requires: readonly ReviewStage[]
  /** 是否必须 `fixDone === true`（format 的额外硬门） */
  readonly requiresFixDone: boolean
  /** 是否必须显式开启（format 支线默认关闭） */
  readonly requiresExplicitEnable: boolean
  /** 是否可重复进入（recheck 每次返稿都进一次） */
  readonly repeatable: boolean
}

/**
 * 状态机转移注册表。
 * - `fix` 必须在 `review` 之后；`format` **必须**在 `fix` 之后且 `fixDone`（硬门）；
 * - `export` 只需 `review` 完成（不强制 fix，但 `format` 不能在 `fix` 之前）；
 * - `recheck` 必须在 `export` 之后（返稿复核只能针对已交付的稿子），可重复。
 */
export const STAGE_TRANSITIONS: readonly StageTransition[] = Object.freeze([
  { to: 'upload', requires: [], requiresFixDone: false, requiresExplicitEnable: false, repeatable: false },
  { to: 'review', requires: ['upload'], requiresFixDone: false, requiresExplicitEnable: false, repeatable: false },
  { to: 'fix', requires: ['review'], requiresFixDone: false, requiresExplicitEnable: false, repeatable: false },
  { to: 'format', requires: ['fix'], requiresFixDone: true, requiresExplicitEnable: true, repeatable: false },
  { to: 'export', requires: ['review'], requiresFixDone: false, requiresExplicitEnable: false, repeatable: true },
  { to: 'recheck', requires: ['export'], requiresFixDone: false, requiresExplicitEnable: false, repeatable: true },
] as const satisfies readonly StageTransition[])

/** 硬门常量：`format` 的前置阶段（唯一必须锁死的顺序）。 */
export const FORMAT_REQUIRES: readonly ReviewStage[] = Object.freeze(['fix'] as const)

/** 取某阶段的转移声明（未知阶段返回 undefined）。 */
export function transitionOf(stage: ReviewStage): StageTransition | undefined {
  return STAGE_TRANSITIONS.find((t) => t.to === stage)
}

/** 是否为合法阶段名。 */
export function isReviewStage(v: unknown): v is ReviewStage {
  return typeof v === 'string' && (WORKFLOW_STAGES as readonly string[]).includes(v)
}

/**
 * 纯判定（**不抛**）：当前状态能否进入 `stage`。
 * 与 `src/store/workflow.ts` 的 `canEnter` 同口径的规格声明——注册表只做判定，不改实现。
 *
 * @param state 当前工作流状态
 * @param stage 目标阶段
 * @param opts.formatEnabled 是否显式开启 format（默认关闭）
 */
export function canEnterStage(
  state: WorkflowState,
  stage: ReviewStage,
  opts: { formatEnabled?: boolean } = {},
): { ok: true } | { ok: false; code: WorkflowRejectCode } {
  const t = transitionOf(stage)
  if (!t) return { ok: false, code: 'WORKFLOW_STAGE_UNKNOWN' }

  // 硬门先判：顺序错（format 在 fix 之前）是最该被拒的原因
  if (t.requiresFixDone && !state.fixDone) return { ok: false, code: 'FORMAT_BEFORE_FIX' }
  if (t.requiresExplicitEnable && opts.formatEnabled !== true) return { ok: false, code: 'WORKFLOW_FORMAT_DISABLED' }

  for (const pre of t.requires) {
    const done = state.completed.includes(pre) || state.currentStage === pre
    if (!done) return { ok: false, code: 'WORKFLOW_STAGE_ORDER' }
  }
  return { ok: true }
}

/** `format` 是否必须在 `fix` 之后（硬门常量；恒为 true——注册表被削弱即门禁失败）。 */
export const FORMAT_MUST_FOLLOW_FIX = true

/** 初始状态（`upload` 阶段，尚未完成任何阶段；纯函数，now 由调用方给）。 */
export function initialState(bookId: string, now: string): WorkflowState {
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

/** 返稿复核（recheck）请求校验：增量复核的未改项豁免须填理由（R2-02）。 */
export function validateRecheckRequest(req: RecheckRequest): { ok: true } | { ok: false; code: WorkflowRejectCode } {
  if (req.mode === 'incremental' && !(typeof req.reason === 'string' && req.reason.trim() !== '')) {
    return { ok: false, code: 'RECHECK_REASON_REQUIRED' }
  }
  if (req.scope === 'chapters' && !(Array.isArray(req.chapterIds) && req.chapterIds.length > 0)) {
    return { ok: false, code: 'RECHECK_SCOPE_INVALID' }
  }
  return { ok: true }
}

export interface WorkflowSpecCheck {
  ok: boolean
  reasons: string[]
}

/**
 * 注册表 ↔ `src/contracts.ts` 类型一致性校验（ci-assert `spec-registry-consistency` 调用）。
 * 判据：
 *  1. 阶段序恰为 6 个且与 `ReviewStage` 联合类型一一对应（用 `satisfies` 在编译期锁，运行时再核对长度与顺序）；
 *  2. 每个阶段恰有一条转移声明；
 *  3. **`format` 的前置必须是 `fix` 且 `requiresFixDone: true`**（锁死 §3.5 ③ 硬门）；
 *  4. `format` 默认关闭（`FORMAT_DEFAULT_ENABLED === false` 且 `requiresExplicitEnable: true`）；
 *  5. `recheck` 必须在 `export` 之后且可重复；
 *  6. 纯判定自测：`fixDone=false` 时进 `format` 必被拒（FORMAT_BEFORE_FIX）；`fixDone=true` 但未开启 format 仍被拒；
 *     完整顺序 upload→review→fix→(format)→export→recheck 走得通；
 *  7. 不得出现任何多角色审批 / 签核阶段（阶段名里不含 审/签/批/核 类的「三审三校」角色阶段）。
 */
export function checkWorkflowSpec(): WorkflowSpecCheck {
  const reasons: string[] = []

  const expected: readonly ReviewStage[] = ['upload', 'review', 'fix', 'format', 'export', 'recheck']
  if (WORKFLOW_STAGES.length !== expected.length) reasons.push(`阶段数应为 ${expected.length}，实测 ${WORKFLOW_STAGES.length}`)
  for (let i = 0; i < expected.length; i++) {
    if (WORKFLOW_STAGES[i] !== expected[i]) {
      reasons.push(`阶段序第 ${i + 1} 位应为 ${expected[i]}，实测 ${String(WORKFLOW_STAGES[i])}`)
      break
    }
  }

  for (const stage of WORKFLOW_STAGES) {
    const ts = STAGE_TRANSITIONS.filter((t) => t.to === stage)
    if (ts.length !== 1) reasons.push(`阶段 ${stage} 的转移声明应恰为 1 条，实测 ${ts.length}`)
  }

  const fmt = transitionOf('format')
  if (!fmt) reasons.push('缺 format 转移声明')
  else {
    if (fmt.requires.length !== 1 || fmt.requires[0] !== 'fix') {
      reasons.push(`format 的前置必须恰为 [fix]，实测 [${fmt.requires.join(', ')}]`)
    }
    if (fmt.requiresFixDone !== true) reasons.push('format 必须 requiresFixDone=true（锁死 format 在 fix 之后）')
    if (fmt.requiresExplicitEnable !== true) reasons.push('format 必须 requiresExplicitEnable=true（默认关闭）')
  }
  if (FORMAT_DEFAULT_ENABLED !== false) reasons.push('format 支线必须默认关闭')
  if (FORMAT_MUST_FOLLOW_FIX !== true) reasons.push('FORMAT_MUST_FOLLOW_FIX 必须恒为 true')
  if (FORMAT_REQUIRES.length !== 1 || FORMAT_REQUIRES[0] !== 'fix') reasons.push('FORMAT_REQUIRES 必须恰为 [fix]')

  const recheck = transitionOf('recheck')
  if (!recheck) reasons.push('缺 recheck 转移声明')
  else {
    if (!recheck.requires.includes('export')) reasons.push('recheck 必须以 export 为前置')
    if (recheck.repeatable !== true) reasons.push('recheck 必须可重复进入（多次返稿）')
  }

  // 多角色审批 / 签批流不得回潮（新版 §3.5 明确不做）
  const banned = ['初审', '复审', '终审', '三审', '签批', '审批', '核准', '会签']
  for (const stage of WORKFLOW_STAGES) {
    for (const w of banned) if (String(stage).includes(w)) reasons.push(`阶段名 ${String(stage)} 含多角色审批语义「${w}」（新版 §3.5 不做三审签批流）`)
  }

  // 纯判定自测
  const now = '2026-01-01T00:00:00.000Z'
  const s0 = initialState('book', now)

  const toFormat = canEnterStage(s0, 'format', { formatEnabled: true })
  if (toFormat.ok) reasons.push('fixDone=false 时进 format 必须被拒（FORMAT_BEFORE_FIX）')
  else if (toFormat.code !== 'FORMAT_BEFORE_FIX') reasons.push(`fixDone=false 时应报 FORMAT_BEFORE_FIX，实测 ${toFormat.code}`)

  const unknown = canEnterStage(s0, 'nope' as ReviewStage)
  if (unknown.ok || unknown.code !== 'WORKFLOW_STAGE_UNKNOWN') reasons.push('未知阶段必须报 WORKFLOW_STAGE_UNKNOWN')

  const toReview = canEnterStage(s0, 'review')
  if (!toReview.ok) reasons.push(`初始状态进 review 应允许，实测 ${toReview.code}`)

  const sFix: WorkflowState = { ...s0, currentStage: 'fix', completed: ['upload', 'review', 'fix'], fixDone: true }
  const fmtDisabled = canEnterStage(sFix, 'format')
  if (fmtDisabled.ok) reasons.push('未显式开启 format 时必须被拒（WORKFLOW_FORMAT_DISABLED）')
  else if (fmtDisabled.code !== 'WORKFLOW_FORMAT_DISABLED') reasons.push(`未开启 format 应报 WORKFLOW_FORMAT_DISABLED，实测 ${fmtDisabled.code}`)

  const fmtEnabled = canEnterStage(sFix, 'format', { formatEnabled: true })
  if (!fmtEnabled.ok) reasons.push(`fixDone=true 且已开启 format 时应允许，实测 ${fmtEnabled.code}`)

  const sExport: WorkflowState = { ...sFix, currentStage: 'export', completed: ['upload', 'review', 'fix', 'export'] }
  const toRecheck = canEnterStage(sExport, 'recheck')
  if (!toRecheck.ok) reasons.push(`export 之后应允许 recheck，实测 ${toRecheck.code}`)
  const recheckTooEarly = canEnterStage(sFix, 'recheck')
  if (recheckTooEarly.ok) reasons.push('export 之前不得进入 recheck')

  const badReq = validateRecheckRequest({ scope: 'all', mode: 'incremental' })
  if (badReq.ok) reasons.push('增量复核未填理由必须被拒（RECHECK_REASON_REQUIRED）')
  const goodReq = validateRecheckRequest({ scope: 'all', mode: 'incremental', reason: '作者仅改了第二章' })
  if (!goodReq.ok) reasons.push('填了理由的增量复核应通过')
  const badScope = validateRecheckRequest({ scope: 'chapters', mode: 'full' })
  if (badScope.ok) reasons.push('scope=chapters 缺 chapterIds 必须被拒（RECHECK_SCOPE_INVALID）')

  return { ok: reasons.length === 0, reasons }
}
