/**
 * src/spec/call-budget.spec.ts —— v2.0 §3.6「Spec-as-Code」注册表之一：调用预算公式代码化。
 *
 * 权威来源：docs/plan/bookreview建设方案_大模型替代版_v1.7.md §3「调用预算（唯一事实源，可逐项复算）」
 * 与「单窗输入预算表」；新版方案 docs/plan/bookreview_v2_upgrade_plan.md §3.6 第 1 条。
 *
 * 目的：把「328 / 492 / formatCallLimit:10 / parseRefCalls 不计入」从自然语言表格变成**可执行注册表**，
 * 并与 `src/config/constants.ts` 的 `CALL_BUDGET` / `FORMAT` / `WINDOW_BUDGET` 交叉校验——
 * **任一不一致即 `checkCallBudgetConsistency()` 判失败**（这是「方案↔代码一致性」门禁的第一道）。
 *
 * 口径（不得放宽）：
 *  - 基准 328 = 无重试、无补跑的下限，按 (N 章, W 窗) 逐项复算：
 *      S2 章卡 N + 书卡 1 + 三本台账 N + S4 每窗 7 × W + S5 章级归并 N + S6 通道 11（C1–C9，C1/C2 正逆双序）
 *      = 3N + 7W + 12；N=12 / W=40 → 36 + 280 + 12 = 328。
 *  - 重试与补跑单独记账，上限 = 基准 × 0.5 = 164；硬上限 = 基准 + 重试上限 = 基准 × 1.5 = 492（触顶停止并告警）。
 *  - `PARSE_REF`（脏题录，≤10/本）**不计入** 328/492 调用账（另计 `parseRefCalls`，写 audit.json）。
 *  - `FORMAT_SPEC` 白话草案调用（`formatCallLimit: 10`/需求单）**不计入** 328/492（另计 `formatCalls`）。
 *  - 单窗输入预算合计 19,600 字，裁剪顺序固定：时政 top-k 8→3 → 他章 top5 5→3 → 窗口 8,000→4,000。
 *
 * 约束：零外部依赖；纯数据 + 纯函数；只用可擦除 TS 语法（不 import 任何实现模块以外的东西）。
 */
import { CALL_BUDGET, FORMAT, WINDOW_BUDGET } from '../config/constants.ts'

/** 预算口径的基准样书（N 章 / W 窗），与方案 §3 表头「30 万字 / 12 章 / 40 窗」一致。 */
export const BUDGET_REFERENCE_BOOK = { chapters: 12, windows: 40 } as const

/** 调用账的一行：阶段 / 任务 / 次数公式 / 在参考书（N=12, W=40）下的合计。 */
export interface CallBudgetRow {
  /** 稳定 id */
  readonly id: string
  /** 流水线阶段（S2 / S4 / S5 / S6 / S7 …） */
  readonly stage: string
  /** 任务名（人读，与方案表一致） */
  readonly task: string
  /** 次数公式（人读） */
  readonly formula: string
  /** 按公式复算：给定 N / W 返回次数（纯函数；0 表示不随 N/W 变化或恒为 0） */
  readonly count: (n: number, w: number) => number
  /** 该行是否计入 328/492 调用账 */
  readonly counted: boolean
}

/**
 * 调用预算注册表（行序 = 方案 §3 表行序）。
 * `counted: false` 的行（PARSE_REF / LEARN / FORMAT_SPEC 草案）单独记账，不进基准 328。
 */
export const CALL_BUDGET_ROWS: readonly CallBudgetRow[] = Object.freeze([
  { id: 's2_chapter_card', stage: 'S2', task: '章卡', formula: 'N × 1', count: (n) => n, counted: true },
  { id: 's2_book_card', stage: 'S2', task: '书卡', formula: '1', count: () => 1, counted: true },
  { id: 's2_ledgers', stage: 'S2', task: '三本台账（术语/论断/交叉引用，三本合出一次）', formula: 'N × 1', count: (n) => n, counted: true },
  { id: 's4_window', stage: 'S4', task: '每窗 4 路 VERIFIER + 1 辩论 + 1 完备性 + 1 PROOF_BOOK', formula: '7 × W', count: (_n, w) => 7 * w, counted: true },
  { id: 's5_merge', stage: 'S5', task: '章级归并', formula: 'N × 1', count: (n) => n, counted: true },
  { id: 's6_channels', stage: 'S6', task: '全书通道 C1–C9（C1、C2 各正逆双序）', formula: '9 + 2', count: () => 11, counted: true },
  { id: 's7_final_check', stage: 'S7', task: '终检', formula: '程序', count: () => 0, counted: true },
  { id: 's3_parse_ref', stage: 'S3', task: 'PARSE_REF（脏题录）', formula: '≤ 10 / 本', count: () => 0, counted: false },
  { id: 's8_learn', stage: 'S8', task: 'LEARN（离线批处理）', formula: '按需', count: () => 0, counted: false },
] as const satisfies readonly CallBudgetRow[])

/** 计入 328/492 调用账的行（冻结子集）。 */
export const COUNTED_ROWS: readonly CallBudgetRow[] = CALL_BUDGET_ROWS.filter((r) => r.counted)

/** 基准合计 = 计入行的复算和（N=12 / W=40 → 328）。 */
export function baseCallsFor(chapters: number, windows: number): number {
  let sum = 0
  for (const r of COUNTED_ROWS) sum += Math.max(0, r.count(chapters, windows))
  return sum
}

/** 参考书（30 万字 / 12 章 / 40 窗）的基准调用数；方案口径 = 328。 */
export const BASE_CALLS = baseCallsFor(BUDGET_REFERENCE_BOOK.chapters, BUDGET_REFERENCE_BOOK.windows)

/** 重试与补跑上限 = 基准 × 0.5（单路失败重试 1 次 + 降路补跑队列）。 */
export const RETRY_CAP = Math.floor(BASE_CALLS * 0.5)

/** 硬上限 = 基准 + 重试上限 = 基准 × 1.5（触顶停止新增调用并告警）。 */
export const HARD_CAP = BASE_CALLS + RETRY_CAP

/** 不计入 328/492 的另记账本（各自独立上限）。 */
export interface UncountedLedger {
  readonly id: 'parseRefCalls' | 'formatCalls'
  readonly meaning: string
  /** 该账本自身的上限（parseRefCalls ≤10/本；formatCalls = formatCallLimit:10/需求单） */
  readonly limit: number
  /** 账本落点（产物 / 字段），供 audit 披露核对 */
  readonly reportedIn: string
}

export const UNCOUNTED_LEDGERS: readonly UncountedLedger[] = Object.freeze([
  { id: 'parseRefCalls', meaning: 'PARSE_REF 脏题录抽取调用（另计，不进 328/492）', limit: 10, reportedIn: 'audit.json.parseRefCalls / runtime.json.parseRefCalls' },
  { id: 'formatCalls', meaning: 'FORMAT_SPEC 白话草案调用（另计，不进 328/492）', limit: FORMAT.formatCallLimit, reportedIn: 'audit.json.formatCalls / format/draft-calls.json' },
] as const satisfies readonly UncountedLedger[])

/** 单窗输入预算的一行（与方案 §3「单窗输入预算表」逐行一致）。 */
export interface WindowBudgetRow {
  readonly id: string
  readonly name: string
  /** 字数上限 */
  readonly chars: number
  /** 裁剪顺位（0 = 不裁；1 = 第一顺位…） */
  readonly trimRank: number
  /** 裁剪后的字数（不裁的行省略） */
  readonly trimmedChars?: number
}

/** 单窗输入预算注册表；`total` 必须等于各行之和（19,600）。 */
export const WINDOW_BUDGET_ROWS: readonly WindowBudgetRow[] = Object.freeze([
  { id: 'windowText', name: '窗口正文', chars: WINDOW_BUDGET.windowText, trimRank: 3, trimmedChars: WINDOW_BUDGET.windowTextMin },
  { id: 'bookCard', name: '书卡', chars: WINDOW_BUDGET.bookCard, trimRank: 0 },
  { id: 'neighborCards', name: '前后章卡（2 × 800）', chars: WINDOW_BUDGET.neighborCards, trimRank: 0 },
  { id: 'otherChapterHits', name: '他章命中原文 top5（5 × 600）', chars: WINDOW_BUDGET.otherChapterHits, trimRank: 2, trimmedChars: WINDOW_BUDGET.otherChapterHitsTrimmed },
  { id: 'chapterLedger', name: '本章台账', chars: WINDOW_BUDGET.chapterLedger, trimRank: 0 },
  { id: 'mechanicalKnown', name: '机械层已知项', chars: WINDOW_BUDGET.mechanicalKnown, trimRank: 0 },
  { id: 'affairsTopK', name: '时政 top-k（8 × 400）', chars: WINDOW_BUDGET.affairsTopK, trimRank: 1, trimmedChars: WINDOW_BUDGET.affairsTopKTrimmed },
  { id: 'prompt', name: '提示词（系统 + 任务）', chars: WINDOW_BUDGET.prompt, trimRank: 0 },
] as const satisfies readonly WindowBudgetRow[])

/** 单窗预算合计（注册表复算值；方案口径 ≈19,600）。 */
export const WINDOW_BUDGET_TOTAL = WINDOW_BUDGET_ROWS.reduce((s, r) => s + r.chars, 0)

/** 裁剪顺序（只读；顺位 1→2→3）。 */
export const TRIM_ORDER: readonly string[] = WINDOW_BUDGET_ROWS
  .filter((r) => r.trimRank > 0)
  .slice()
  .sort((a, b) => a.trimRank - b.trimRank)
  .map((r) => r.id)

export interface ConsistencyResult {
  ok: boolean
  /** 不一致项（人读；空数组表示一致） */
  reasons: string[]
}

/**
 * 与 `src/config/constants.ts` 的交叉校验（ci-assert `spec-registry-consistency` 调用）。
 * 判据（任一不符 → 失败）：
 *  1. 参考书基准复算 = 328，且 = `CALL_BUDGET.base`；
 *  2. 重试上限 = 基准 × 0.5 = 164，且 = `CALL_BUDGET.retryCap`；
 *  3. 硬上限 = 基准 + 重试上限 = 492，且 = `CALL_BUDGET.hardCap`；
 *  4. `formatCallLimit === 10`，且 FORMAT_SPEC 账本上限与 `FORMAT.formatCallLimit` 一致；
 *  5. `parseRefCalls` 账本存在且标记不计入 328/492（`counted: false`）；
 *  6. 单窗预算合计 = `WINDOW_BUDGET.total`，且窗口正文上限 / 最小值与常量一致。
 */
export function checkCallBudgetConsistency(): ConsistencyResult {
  const reasons: string[] = []

  const base = baseCallsFor(BUDGET_REFERENCE_BOOK.chapters, BUDGET_REFERENCE_BOOK.windows)
  if (base !== 328) reasons.push(`基准调用复算应为 328（3N + 7W + 12，N=12/W=40），实测 ${base}`)
  if (base !== CALL_BUDGET.base) reasons.push(`注册表基准 ${base} 与 constants.CALL_BUDGET.base ${CALL_BUDGET.base} 不一致`)

  const retryCap = Math.floor(base * 0.5)
  if (retryCap !== 164) reasons.push(`重试上限应为基础 ×0.5 = 164，实测 ${retryCap}`)
  if (retryCap !== CALL_BUDGET.retryCap) reasons.push(`注册表重试上限 ${retryCap} 与 constants.CALL_BUDGET.retryCap ${CALL_BUDGET.retryCap} 不一致`)

  const hardCap = base + retryCap
  if (hardCap !== 492) reasons.push(`硬上限应为基础 + 重试上限 = 492，实测 ${hardCap}`)
  if (hardCap !== CALL_BUDGET.hardCap) reasons.push(`注册表硬上限 ${hardCap} 与 constants.CALL_BUDGET.hardCap ${CALL_BUDGET.hardCap} 不一致`)

  if (FORMAT.formatCallLimit !== 10) reasons.push(`FORMAT_SPEC 草案上限应为 10，实测 ${FORMAT.formatCallLimit}`)
  const fmt = UNCOUNTED_LEDGERS.find((l) => l.id === 'formatCalls')
  if (!fmt) reasons.push('缺 formatCalls 另记账本')
  else if (fmt.limit !== FORMAT.formatCallLimit) reasons.push(`formatCalls 账本上限 ${fmt.limit} 与 constants.FORMAT.formatCallLimit ${FORMAT.formatCallLimit} 不一致`)

  const parseRef = UNCOUNTED_LEDGERS.find((l) => l.id === 'parseRefCalls')
  if (!parseRef) reasons.push('缺 parseRefCalls 另记账本')
  if (CALL_BUDGET_ROWS.find((r) => r.id === 's3_parse_ref')?.counted !== false) {
    reasons.push('PARSE_REF 行必须标记 counted:false（不计入 328/492）')
  }

  if (WINDOW_BUDGET_TOTAL !== WINDOW_BUDGET.total) {
    reasons.push(`单窗预算合计复算 ${WINDOW_BUDGET_TOTAL} 与 constants.WINDOW_BUDGET.total ${WINDOW_BUDGET.total} 不一致`)
  }
  const win = WINDOW_BUDGET_ROWS.find((r) => r.id === 'windowText')
  if (!win || win.chars !== WINDOW_BUDGET.windowText || win.trimmedChars !== WINDOW_BUDGET.windowTextMin) {
    reasons.push('窗口正文预算与 constants.WINDOW_BUDGET.windowText / windowTextMin 不一致')
  }
  if (win && win.chars > WINDOW_BUDGET.windowTextMax) reasons.push('窗口正文预算不得超过 windowTextMax')

  const ranks = WINDOW_BUDGET_ROWS.filter((r) => r.trimRank > 0).map((r) => r.trimRank)
  if (ranks.join(',') !== '3,2,1' && ranks.slice().sort((a, b) => a - b).join(',') !== '1,2,3') {
    reasons.push(`裁剪顺位应恰为 1/2/3 三级，实测 ${ranks.join(',')}`)
  }

  return { ok: reasons.length === 0, reasons }
}
