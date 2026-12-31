/**
 * tests/exhaustive-budget.test.ts —— v2.2 调用预算（§3.3 / §10.1）单元测试（EX-04）。
 *
 * 口径：
 *  - cap 模式保持旧 328/492（硬上限：显式 callBudgetHardCap>0 优先，否则 CALL_BUDGET.hardCap=492）。
 *  - unbounded（exhaustive）模式 hardCap=null、atCap 恒 false、hitCap 恒 false；调用次数不设上限。
 *  - 所有断言只打纯函数 / makeBudget 公开契约，不依赖任何模型与网络。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { CALL_BUDGET } from '../src/config/constants.ts'
import {
  budgetHardCap,
  budgetModeFor,
  isAtCap,
  makeBudget,
} from '../src/agents/budget.ts'

// ---------------------------------------------------------------- 1) 模式函数

test('budgetModeFor：exhaustive=true → unbounded；false → cap', () => {
  assert.equal(budgetModeFor(true), 'unbounded')
  assert.equal(budgetModeFor(false), 'cap')
})

test('budgetHardCap：cap 模式保持 492 显式覆盖优先；unbounded 恒 null', () => {
  assert.equal(CALL_BUDGET.hardCap, 492, '旧 cap 硬上限 492 不得变化')
  assert.equal(budgetHardCap('cap'), 492)
  assert.equal(budgetHardCap('cap', undefined), 492)
  assert.equal(budgetHardCap('cap', 1), 1, '显式 callBudgetHardCap=1 在 cap 模式生效')
  assert.equal(budgetHardCap('cap', 10.9), 10, '向下取整')
  // 非正/非法覆盖回退 492
  assert.equal(budgetHardCap('cap', 0), 492)
  assert.equal(budgetHardCap('cap', -5), 492)
  assert.equal(budgetHardCap('cap', Number.NaN), 492)
  // exhaustive：接受 callBudgetHardCap（不报错），但硬上限为 null
  assert.equal(budgetHardCap('unbounded', 1), null)
  assert.equal(budgetHardCap('unbounded', 492), null)
  assert.equal(budgetHardCap('unbounded'), null)
})

test('isAtCap：null, 已用多少次都不是上限；cap 492 时 499/492/493 才触顶', () => {
  assert.equal(isAtCap(null, 0), false)
  assert.equal(isAtCap(null, 1_000_000), false, 'unbounded 永不触顶')
  assert.equal(isAtCap(492, 0), false)
  assert.equal(isAtCap(492, 491), false)
  assert.equal(isAtCap(492, 492), true)
  assert.equal(isAtCap(492, 493), true)
  assert.equal(isAtCap(1, 0), false)
  assert.equal(isAtCap(1, 1), true)
})

// ---------------------------------------------------------------- 2) makeBudget：cap 模式

test('makeBudget：cap 模式默认 hardCap=492，used 累加，达到 492 后 hitCap 为 true', () => {
  const b = makeBudget()
  assert.equal(b.mode, 'cap')
  assert.equal(b.hardCap, CALL_BUDGET.hardCap)
  assert.equal(b.used(), 0)
  assert.equal(b.hitCap(), false)
  b.add(491)
  assert.equal(b.used(), 491)
  assert.equal(b.hitCap(), false)
  b.add(1)
  assert.equal(b.used(), 492)
  assert.equal(b.hitCap(), true, 'cap 模式 used>=hardCap 触发 hitCap')
  assert.equal(b.snapshot().hitCap, true)
  assert.equal(b.snapshot().hardCap, 492)
  assert.equal(b.snapshot().mode, 'cap')
})

test('makeBudget：cap 模式显式 hardCap=1 生效（旧语义：第 1 次调用后越限）', () => {
  const b = makeBudget({ hardCap: 1 })
  assert.equal(b.mode, 'cap')
  assert.equal(b.hardCap, 1)
  assert.equal(b.hitCap(), false)
  b.add(1)
  assert.equal(b.hitCap(), true)
  assert.equal(b.snapshot().hardCap, 1)
  assert.equal(b.snapshot().used, 1)
})

test('makeBudget：cap 模式重试/重跑同步计入 used，snapshot 分项对账', () => {
  const b = makeBudget({ base: 120, retries: 2, reruns: 1 })
  assert.equal(b.used(), 123)
  assert.equal(b.snapshot().base, 120)
  assert.equal(b.snapshot().retries, 2)
  assert.equal(b.snapshot().reruns, 1)
  b.add(3, 2)
  assert.equal(b.used(), 128)
  assert.equal(b.snapshot().base, 123)
  assert.equal(b.snapshot().retries, 4)
  assert.equal(b.hitCap(), false)
})

// ---------------------------------------------------------------- 3) makeBudget：unbounded（exhaustive）

test('makeBudget：unbounded 恒无硬上限、hitCap 永远 false，可无限累加', () => {
  for (const opts of [
    { mode: 'unbounded' as const },
    { exhaustive: true },
  ]) {
    const b = makeBudget(opts)
    assert.equal(b.mode, 'unbounded')
    assert.equal(b.hardCap, null)
    assert.equal(b.hitCap(), false)
    // 旧 hardCap 492 的 100 倍：不得提前止步
    for (let i = 0; i < 10; i++) b.add(5_000)
    assert.equal(b.used(), 50_000)
    assert.equal(b.hitCap(), false, 'unbounded 下 hitCap 恒 false')
    assert.equal(b.snapshot().hardCap, null)
    assert.equal(b.snapshot().hitCap, false)
    assert.equal(b.snapshot().mode, 'unbounded')
    assert.equal(b.snapshot().used, 50_000)
  }
})

test('makeBudget：unbounded 下即使传入 hardCap=1 也被忽略（callBudgetHardCap=1 不扣）', () => {
  const b = makeBudget({ mode: 'unbounded', hardCap: 1 })
  assert.equal(b.mode, 'unbounded')
  assert.equal(b.hardCap, null, 'unbounded 硬上限为 null，override 不生效')
  b.add(1)
  assert.equal(b.used(), 1)
  assert.equal(b.hitCap(), false, 'unbounded 不得因 used>=1 而 hitCap')
  b.add(10)
  assert.equal(b.used(), 11)
  assert.equal(b.hitCap(), false)
  const m = makeBudget({ exhaustive: true, hardCap: 1 })
  assert.equal(m.hardCap, null)
  m.add(3)
  assert.equal(m.hitCap(), false)
})

test('exhaustive 下 hardCapHardCap=1 被Budget 忽略：budgetHardCap(unbounded,1)=null 且 isAtCap 恒 false', () => {
  const mode = budgetModeFor(true)
  const hardCap = budgetHardCap(mode, 1)
  assert.equal(hardCap, null)
  for (const used of [0, 1, 2, 1000, 100_000]) {
    assert.equal(isAtCap(hardCap, used), false, `used=${used} 不得触顶`)
  }
  // 同样输入下 cap 模式会触顶 1 → 证明边界确实由 exhaustive 控制
  assert.equal(isAtCap(budgetHardCap('cap', 1), 1), true)
})
