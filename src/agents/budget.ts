/**
 * 调用账预算（v2.2 Exhaustive 升级 / §3.3）。
 *
 * 只计调用次数，不计算 token。exhaustive 模式（unbounded）永不因 hardCap 停下；
 * 旧模式（cap）保持 328/492 的既有语义。
 */
import { CALL_BUDGET } from '../config/constants.ts'

export type BudgetMode = 'cap' | 'unbounded'

export interface CallBudgetReport {
  mode: BudgetMode
  hardCap: number | null
  hitCap: boolean
  used: number
  base: number
  retries: number
  reruns: number
  byStage: Record<string, number>
  byRound?: Record<number, number>
}

export function budgetModeFor(exhaustive: boolean): BudgetMode {
  return exhaustive ? 'unbounded' : 'cap'
}

/** cap 模式：显式硬上限 > 0 优先，否则 CALL_BUDGET.hardCap；unbounded：恒为 null。 */
export function budgetHardCap(mode: BudgetMode, override?: number): number | null {
  if (mode === 'unbounded') return null
  return typeof override === 'number' && override > 0 ? Math.floor(override) : CALL_BUDGET.hardCap
}

/** 是否触顶：unbounded（hardCap=null）恒为 false。 */
export function isAtCap(hardCap: number | null, used: number): boolean {
  return hardCap !== null && used >= hardCap
}

export interface CallBudget {
  mode: BudgetMode
  hardCap: number | null
  hitCap(): boolean
  used(): number
  add(base: number, retries?: number): void
  snapshot(): CallBudgetReport
}

export interface CallBudgetOptions {
  mode?: BudgetMode
  /** 等价于 mode:'unbounded'（mode 未给时生效） */
  exhaustive?: boolean
  /** cap 模式的覆盖硬上限；>0 缺省用 CALL_BUDGET.hardCap=492 */
  hardCap?: number
  used?: number
  base?: number
  retries?: number
  reruns?: number
  byStage?: Record<string, number>
}

/** 构造调用账（v2.2 §3.3 / §10.1）：cap 模式 492 硬上限；unbounded 恒不触顶。 */
export function makeBudget(opts: CallBudgetOptions = {}): CallBudget {
  const mode: BudgetMode = opts.mode ?? (opts.exhaustive === true ? 'unbounded' : 'cap')
  const hardCap = budgetHardCap(mode, opts.hardCap)
  let base = opts.base ?? (typeof opts.used === 'number' ? opts.used : 0)
  let retries = opts.retries ?? 0
  let reruns = opts.reruns ?? 0
  const byStage: Record<string, number> = { ...(opts.byStage ?? {}) }
  const used = (): number => base + retries + reruns
  return {
    mode,
    hardCap,
    hitCap: () => isAtCap(hardCap, used()),
    used,
    add(n: number, r = 0) {
      base += Math.max(0, n)
      retries += Math.max(0, r)
    },
    snapshot() {
      const u = used()
      return {
        mode,
        hardCap,
        hitCap: isAtCap(hardCap, u),
        used: u,
        base,
        retries,
        reruns,
        byStage: { ...byStage },
      }
    },
  }
}
