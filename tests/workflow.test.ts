/**
 * tests/workflow.test.ts —— v2.0 §3.5 ③「单编辑工作流状态机」验收。
 *
 * 权威依据：docs/plan/bookreview_v2_upgrade_plan.md §3.5（**不引入多角色三审审批流**，只锁 format/fix 顺序
 * 与返稿 recheck / 双交付物）。
 *
 * 覆盖：
 *  - format 必须在 fix 之后：未 fix 进 format → FORMAT_BEFORE_FIX（核心断言）；
 *  - format 支线默认关闭：fix 之后但未显式开启 → WORKFLOW_FORMAT_DISABLED；
 *  - 阶段前置：fix 需 review、export 需 review、recheck 需 export；
 *  - recheck：incremental 未填 reason → RECHECK_REASON_REQUIRED；scope=chapters 缺 chapterIds → RECHECK_SCOPE_INVALID；
 *  - delivery：internal / external 登记；非法 kind 拒绝；
 *  - IO：save/load 往返、缺文件 → null、损坏 JSON → null（不抛）、ensure 幂等、路径 = OutLayout.workflowState；
 *  - 纯函数无副作用：同一输入两次调用逐字段一致（version/updatedAt 由调用方 now 固定）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { DeliveryBundle, RecheckRequest, WorkflowState } from '../src/contracts.ts'
import { OutLayout, runPaths } from '../src/store/run-dir.ts'
import {
  FORMAT_DEFAULT_ENABLED,
  STAGE_ORDER,
  advanceStage,
  assertCanEnter,
  canEnter,
  describeWorkflow,
  ensureWorkflowState,
  initWorkflowState,
  loadWorkflowState,
  markFixDone,
  markFormatDone,
  registerDelivery,
  registerRecheck,
  saveWorkflowState,
  workflowStatePath,
} from '../src/store/workflow.ts'

const NOW = '2026-12-21T00:00:00.000Z'

function withDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'br-workflow-'))
  try {
    fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
}

/** 走完 upload → review（尚未 fix）。 */
function reviewed(): WorkflowState {
  let s = initWorkflowState('book-1', NOW)
  s = advanceStage(s, 'review', { now: NOW })
  return s
}

/** 走完 upload → review → fix。 */
function fixed(): WorkflowState {
  return markFixDone(advanceStage(reviewed(), 'fix', { now: NOW }), NOW)
}

// ---------------------------------------------------------------- 阶段序

test('阶段序 = 单编辑直线流程 upload→review→fix→format→export→recheck；format 默认关闭', () => {
  assert.deepEqual([...STAGE_ORDER], ['upload', 'review', 'fix', 'format', 'export', 'recheck'])
  assert.equal(FORMAT_DEFAULT_ENABLED, false)
})

test('initWorkflowState：初始为 upload、fixDone/formatDone=false、version=1', () => {
  const s = initWorkflowState('book-1', NOW)
  assert.equal(s.bookId, 'book-1')
  assert.equal(s.currentStage, 'upload')
  assert.deepEqual(s.completed, [])
  assert.equal(s.fixDone, false)
  assert.equal(s.formatDone, false)
  assert.deepEqual(s.rechecks, [])
  assert.deepEqual(s.deliveries, {})
  assert.equal(s.updatedAt, NOW)
  assert.equal(s.version, 1)
})

// ---------------------------------------------------------------- 硬门：format 必须在 fix 之后

test('format-before-fix 被状态机拒：未 fix 进 format → FORMAT_BEFORE_FIX', () => {
  const s = reviewed()
  assert.throws(() => assertCanEnter(s, 'format'), (e: any) => e.code === 'FORMAT_BEFORE_FIX')
  assert.throws(() => advanceStage(s, 'format', { now: NOW, formatEnabled: true }), (e: any) => e.code === 'FORMAT_BEFORE_FIX')
  assert.equal(canEnter(s, 'format', { formatEnabled: true }), false)
  // 即使绕过 advanceStage 直接 markFormatDone 也被拒
  assert.throws(() => markFormatDone(s, NOW), (e: any) => e.code === 'FORMAT_BEFORE_FIX')
  // 拒绝是无副作用的：原状态不被改写
  assert.equal(s.formatDone, false)
  assert.deepEqual(s.completed, ['upload', 'review'])
})

test('format 支线默认关闭：fix 之后但未显式开启 → WORKFLOW_FORMAT_DISABLED', () => {
  const s = fixed()
  assert.equal(s.fixDone, true)
  assert.throws(() => assertCanEnter(s, 'format'), (e: any) => e.code === 'WORKFLOW_FORMAT_DISABLED')
  assert.throws(() => advanceStage(s, 'format', { now: NOW }), (e: any) => e.code === 'WORKFLOW_FORMAT_DISABLED')
  // 显式开启后放行
  assert.doesNotThrow(() => assertCanEnter(s, 'format', { formatEnabled: true }))
  const next = advanceStage(s, 'format', { now: NOW, formatEnabled: true })
  assert.equal(next.currentStage, 'format')
  assert.equal(next.formatDone, true)
  assert.ok(next.completed.includes('format'))
})

test('markFormatDone：fix 之后可用；重复调用幂等（completed 不重复）', () => {
  const s = fixed()
  const a = markFormatDone(s, NOW)
  const b = markFormatDone(a, NOW)
  assert.equal(a.formatDone, true)
  assert.equal(b.completed.filter(x => x === 'format').length, 1)
})

// ---------------------------------------------------------------- 阶段前置

test('阶段前置：fix 需 review；export 需 review；recheck 需 export', () => {
  const s0 = initWorkflowState('book-1', NOW)
  assert.throws(() => assertCanEnter(s0, 'fix'), (e: any) => e.code === 'WORKFLOW_STAGE_ORDER')
  assert.throws(() => assertCanEnter(s0, 'export'), (e: any) => e.code === 'WORKFLOW_STAGE_ORDER')
  assert.throws(() => assertCanEnter(s0, 'recheck'), (e: any) => e.code === 'WORKFLOW_STAGE_ORDER')
  assert.doesNotThrow(() => assertCanEnter(s0, 'review'))
  assert.doesNotThrow(() => assertCanEnter(s0, 'upload'))

  const s = reviewed()
  assert.doesNotThrow(() => assertCanEnter(s, 'fix'))
  assert.doesNotThrow(() => assertCanEnter(s, 'export'))
  // export 之前不能 recheck（返稿复核只能针对已交付的稿子）
  assert.throws(() => assertCanEnter(s, 'recheck'), (e: any) => e.code === 'WORKFLOW_STAGE_ORDER')

  const exported = advanceStage(s, 'export', { now: NOW })
  assert.doesNotThrow(() => assertCanEnter(exported, 'recheck'))
})

test('未知阶段被拒：WORKFLOW_STAGE_UNKNOWN', () => {
  const s = reviewed()
  assert.throws(() => assertCanEnter(s, 'approve' as never), (e: any) => e.code === 'WORKFLOW_STAGE_UNKNOWN')
})

test('advanceStage：推进时把上一阶段补记进 completed；version 递增；纯函数（不改入参）', () => {
  const s0 = reviewed()
  const snapshot = JSON.stringify(s0)
  const s1 = advanceStage(s0, 'fix', { now: NOW })
  assert.equal(JSON.stringify(s0), snapshot, '入参不得被改写')
  assert.deepEqual(s1.completed, ['upload', 'review', 'fix'])
  assert.equal(s1.currentStage, 'fix')
  assert.equal(s1.fixDone, true)
  assert.ok(s1.version > s0.version)
  // 同 now 下两次调用逐字段一致（确定性）
  assert.deepEqual(advanceStage(s0, 'fix', { now: NOW }), s1)
})

// ---------------------------------------------------------------- recheck

test('registerRecheck：incremental 未填 reason → RECHECK_REASON_REQUIRED；填了才放行', () => {
  const s = advanceStage(reviewed(), 'export', { now: NOW })
  const noReason: RecheckRequest = { scope: 'all', mode: 'incremental' }
  assert.throws(() => registerRecheck(s, noReason, NOW), (e: any) => e.code === 'RECHECK_REASON_REQUIRED')
  const blank: RecheckRequest = { scope: 'all', mode: 'incremental', reason: '   ' }
  assert.throws(() => registerRecheck(s, blank, NOW), (e: any) => e.code === 'RECHECK_REASON_REQUIRED')

  const ok: RecheckRequest = { scope: 'all', mode: 'incremental', reason: '第 3、7 章已按退改清单修改，其余未改' }
  const next = registerRecheck(s, ok, NOW)
  assert.equal(next.rechecks.length, 1)
  assert.equal(next.rechecks[0]!.reason, ok.reason)
  assert.equal(next.currentStage, 'recheck')
  // full 模式不需要 reason
  const full = registerRecheck(s, { scope: 'all', mode: 'full' }, NOW)
  assert.equal(full.rechecks.length, 1)
})

test('registerRecheck：scope=chapters 缺 chapterIds → RECHECK_SCOPE_INVALID', () => {
  const s = advanceStage(reviewed(), 'export', { now: NOW })
  assert.throws(
    () => registerRecheck(s, { scope: 'chapters', mode: 'full' }, NOW),
    (e: any) => e.code === 'RECHECK_SCOPE_INVALID',
  )
  assert.throws(
    () => registerRecheck(s, { scope: 'chapters', mode: 'full', chapterIds: [] }, NOW),
    (e: any) => e.code === 'RECHECK_SCOPE_INVALID',
  )
  const next = registerRecheck(s, { scope: 'chapters', mode: 'full', chapterIds: ['ch03', 'ch07'] }, NOW)
  assert.deepEqual(next.rechecks[0]!.chapterIds, ['ch03', 'ch07'])
})

test('registerRecheck 可重复：多次返稿逐条累加（不覆盖）', () => {
  let s = advanceStage(reviewed(), 'export', { now: NOW })
  s = registerRecheck(s, { scope: 'all', mode: 'full' }, NOW)
  s = registerRecheck(s, { scope: 'chapters', mode: 'incremental', chapterIds: ['ch01'], reason: '只改了第一章' }, NOW)
  assert.equal(s.rechecks.length, 2)
  assert.equal(s.rechecks[0]!.mode, 'full')
  assert.equal(s.rechecks[1]!.mode, 'incremental')
})

// ---------------------------------------------------------------- delivery

test('registerDelivery：internal / external 各登记一条；非法 kind 被拒', () => {
  const s = reviewed()
  const internal: DeliveryBundle = { kind: 'internal', generatedAt: NOW, artifacts: ['report.md', 'audit.json'], includesInternal: true }
  const external: DeliveryBundle = { kind: 'external', generatedAt: NOW, artifacts: ['author-report.md'], includesInternal: false }
  const a = registerDelivery(s, internal, NOW)
  const b = registerDelivery(a, external, NOW)
  assert.equal(b.deliveries.internal!.includesInternal, true)
  assert.equal(b.deliveries.external!.includesInternal, false)
  assert.deepEqual(b.deliveries.internal!.artifacts, ['report.md', 'audit.json'])
  assert.throws(() => registerDelivery(s, { ...internal, kind: 'both' as never }, NOW), (e: any) => e.code === 'DELIVERY_KIND_INVALID')
  // 同 kind 后写覆盖前写
  const c = registerDelivery(b, { ...external, artifacts: ['author-report.md', 'author-list.md'] }, NOW)
  assert.deepEqual(c.deliveries.external!.artifacts, ['author-report.md', 'author-list.md'])
})

// ---------------------------------------------------------------- IO

test('save / load 往返；路径 = OutLayout.workflowState；缺文件 → null', () => {
  withDir((dir) => {
    assert.equal(workflowStatePath(dir), runPaths(dir).workflowState)
    assert.equal(loadWorkflowState(dir), null, '缺文件 → null')

    const s = registerDelivery(fixed(), { kind: 'internal', generatedAt: NOW, artifacts: ['report.md'], includesInternal: true }, NOW)
    const file = saveWorkflowState(dir, s)
    assert.equal(file, join(dir, OutLayout.workflowState))
    const back = loadWorkflowState(dir)
    assert.ok(back)
    assert.deepEqual(back, s)
  })
})

test('ensureWorkflowState：幂等（已存在则不覆盖）；首次初始化落盘', () => {
  withDir((dir) => {
    const a = ensureWorkflowState(dir, 'book-1')
    assert.equal(a.bookId, 'book-1')
    assert.equal(a.currentStage, 'upload')
    const b = ensureWorkflowState(dir, 'book-2')
    assert.equal(b.bookId, 'book-1', '已存在则不覆盖')
    const c = advanceStage(b, 'review', { now: NOW })
    saveWorkflowState(dir, c)
    assert.equal(loadWorkflowState(dir)!.currentStage, 'review')
  })
})

test('损坏 / 非对象的 workflow-state.json → null（不抛：坏状态文件不能挡住工作台）', () => {
  withDir((dir) => {
    const file = workflowStatePath(dir)
    writeFileSync(file, '{ not json', 'utf8')
    assert.equal(loadWorkflowState(dir), null)
    writeFileSync(file, '[]', 'utf8')
    assert.equal(loadWorkflowState(dir), null)
    writeFileSync(file, '"x"', 'utf8')
    assert.equal(loadWorkflowState(dir), null)
  })
})

test('load：非法字段被归一化（未知阶段 → upload；completed 过滤非法项；fixDone 严格 true）', () => {
  withDir((dir) => {
    writeFileSync(workflowStatePath(dir), JSON.stringify({
      bookId: 'book-1',
      currentStage: 'approve',     // 非法阶段（且是三审审批词，本项目不存在）
      completed: ['upload', 'review', 'approve'],
      fixDone: 'yes',              // 非 boolean → false
      formatDone: 1,
      rechecks: 'nope',
      deliveries: null,
      updatedAt: 42,
      version: 'x',
    }), 'utf8')
    const s = loadWorkflowState(dir)!
    assert.equal(s.currentStage, 'upload')
    assert.deepEqual(s.completed, ['upload', 'review'])
    assert.equal(s.fixDone, false)
    assert.equal(s.formatDone, false)
    assert.deepEqual(s.rechecks, [])
    assert.deepEqual(s.deliveries, {})
    assert.equal(s.updatedAt, '')
    assert.equal(s.version, 1)
  })
})

test('describeWorkflow：确定性摘要（含阶段 / fix / format / 交付物 / 返稿次数）', () => {
  let s = advanceStage(reviewed(), 'export', { now: NOW })
  const a = describeWorkflow(s)
  assert.ok(a.includes('export') && a.includes('fix 未完成') && a.includes('交付物 无'))
  s = registerDelivery(registerRecheck(s, { scope: 'all', mode: 'full' }, NOW),
    { kind: 'external', generatedAt: NOW, artifacts: [], includesInternal: false }, NOW)
  const b = describeWorkflow(s)
  assert.ok(b.includes('返稿复核 1 次') && b.includes('external'))
  assert.equal(describeWorkflow(s), b)
})

test('写盘产物是合法 JSON 对象（供审计脚本读取）', () => {
  withDir((dir) => {
    saveWorkflowState(dir, fixed())
    const raw = JSON.parse(readFileSync(workflowStatePath(dir), 'utf8'))
    assert.equal(raw.fixDone, true)
    assert.equal(raw.currentStage, 'fix')
    assert.equal(typeof raw.version, 'number')
  })
})
