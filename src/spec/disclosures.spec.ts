/**
 * src/spec/disclosures.spec.ts —— v2.0 §3.5「零 Optional 强必填 RequiredDisclosures」。
 *
 * 背景：M-2 根因是报告披露字段全为 Optional（ctx.baselineDisclosure?/outDir?/packsDir?），
 * 任一漏传就静默降级为「未提供」，tsc 不报错。本模块定义**强必填**披露契约，并提供
 * `resolveDisclosures(ctx)`：把可选的 ReportContext 收敛为强必填对象——缺失时自动从
 * outDir 产物读取（collectBaselineDisclosure），彻底读不到才填显式哨兵
 * NOT_PROVIDED = '未提供（非 mock 包）'（方案允许的非 mock 降级文案）。
 *
 * 用法：renderReport/renderReportHtml 内部只消费 RequiredDisclosures 类型，
 * 类型系统保证每个披露字段都非零 Optional；漏传由 resolveDisclosures 在运行时兜底并记 warning。
 */
import type { BaselineDisclosure } from '../report/baseline-disclosure.ts'

/** 非 mock 包/无产物时的显式降级文案（不是禁语；报告禁语仅「已核实/伪造/不存在」）。 */
export const NOT_PROVIDED = '未提供（非 mock 包）'

/** 合规披露强必填契约（v2.0 §3.5；去 ? 后漏传即编译错）。 */
export interface RequiredDisclosures {
  /** 替代版知识基线披露（永远非 undefined；不可用时 available=false 且各字段为哨兵） */
  readonly baseline: BaselineDisclosure
  /** 基准日（字符串） */
  readonly asOf: string
  /** 报告输出目录（空串表示无产物上下文） */
  readonly outDir: string
  /** 知识包目录（空串表示缺省） */
  readonly packsDir: string
  /** 是否在解析过程中发生降级（供 audit.json / warning 记录） */
  readonly degraded: boolean
}

/** 构造一个「完全未提供」的强必填披露对象（用于无产物上下文的测试/降级）。 */
export function emptyDisclosures(): RequiredDisclosures {
  const baseline: BaselineDisclosure = {
    available: false,
    asOf: NOT_PROVIDED,
    dataAsOf: NOT_PROVIDED,
    dataAsOfAgeDays: null,
    dataAsOfWarn: false,
    dataAsOfStale: false,
    packVersions: [],
    k2Five: [],
    k2PendingRatio: null,
    k2PendingText: NOT_PROVIDED,
    dictionaryEntries: 0,
    dictionaryPending: 0,
    dictionaryText: NOT_PROVIDED,
    entriesAfterAsOf: 0,
    retryCalls: 0,
    rerunCalls: 0,
    contextCuts: 0,
    contextCutChars: 0,
    contextBudgetText: NOT_PROVIDED,
    gaps: [],
    procurementAdvice: NOT_PROVIDED,
    warnings: [],
  }
  return { baseline, asOf: NOT_PROVIDED, outDir: '', packsDir: '', degraded: true }
}

/** 类型守卫：确认对象满足强必填契约（运行期自检；主要用于测试与 ci）。 */
export function isRequiredDisclosures(v: unknown): v is RequiredDisclosures {
  if (typeof v !== 'object' || v === null) return false
  const d = v as Partial<RequiredDisclosures>
  return !!d.baseline && typeof d.baseline === 'object'
    && typeof d.asOf === 'string' && typeof d.outDir === 'string'
    && typeof d.packsDir === 'string' && typeof d.degraded === 'boolean'
}
