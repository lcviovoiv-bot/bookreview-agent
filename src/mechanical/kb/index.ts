/**
 * src/mechanical/kb/index.ts —— K 包字面检查器总入口（B2-04）。
 *
 * `checkKb(bm, packs, opts)` → KbResult：
 *   {
 *     findings: KbFinding[]        // rule_k 候选（origin 'rule_k'、confirmState 'pending'、triage 'suspected'、≤ MAJOR）
 *     chainGaps: number            // 任职链缺口 N
 *     claimsNotExtracted: number   // 职务声明未抽取 N
 *     staleAtReview: boolean       // 时政包 dataAsOf 距评审日 > 14 天
 *     dataAsOf: string | null      // 时政包构建日（无 M-K2N → null）
 *     riskItems: KbFinding[]       // 只进待核清单的 risk 提示（origin 'model'、triage 'risk'）
 *     stats: KbStats
 *     warnings: string[]
 *   }
 *
 * 流程：
 *   1. 规范化 packs（同 packId 取版本最高者；按 packId 升序）→ 顺序跑 5 个子检查器：
 *      norms（M-K1 规范词/异形词/definition）→ era（M-K1 纪年/地名）→ political（M-K2）→ law（M-K3）→ affairs（M-K2N）。
 *   2. 时政包状态：dataAsOf = M-K2N 的 manifest.builtAt 的日期（YYYY-MM-DD）；无 M-K2N → null。
 *      daysSinceDataAsOf = effectiveNow − dataAsOf（天）；> 7 天 warn；> 14 天 staleAtReview = true。
 *      asOfStale = today(effectiveNow) − asOf > 90 天（提示「按 asOf 基准日口径复核」）。
 *   3. **未审签包（signedOff:false）只读不裁决 → 该包的全部 rule_k 候选降级为 risk 待核**（不改旧包命中）。
 *   4. **staleAtReview（>14 天）→ 涉政类（M-K2 / M-K2N）的 rule_k 候选强制降级为 risk 待核**（M-K3 / M-K1 不受影响）。
 *   5. 校验不变量：每条 finding 的偏移合法、`old === block.text.slice(charStart, charEnd)`（无锚点 risk 除外：
 *      blockId === '' 且 old === ''）、basis.pack 必带、rule_k 恒 confirmState pending + triage suspected + severity ≤ MAJOR。
 *   6. 确定性排序（packId → blockIndex → charStart → charEnd → ruleId → entryId → message）并做全量统计。
 *
 * 只做字面可判定项；引文定位与错配不在本检查器。
 */
import type { BookMap, Severity, Triage } from '../../contracts.ts'
import { AFFAIRS } from '../../config/constants.ts'
import { BrError } from '../../util/errors.ts'
import { daysBetween } from '../../util/date.ts'
import { extractClaims } from '../../structure/claims.ts'
import type { Claim } from '../../structure/claims.ts'
import type { LoadedPack } from '../../pack/types.ts'
import { checkAffairs } from './affairs.ts'
import { checkEra } from './era.ts'
import { checkLaw } from './law.ts'
import { checkNorms, normalizeConceptCandidates } from './norms.ts'
import { checkPolitical } from './political.ts'
import { choosePacks, downgradeToRisk, scannableBlocks, warnToList } from './shared.ts'
import type { PackInfo } from './shared.ts'
import type { KbCtx, KbCounters, KbFinding, KbOptions, KbPackInfo, KbResult, KbStats } from './types.ts'

export type {
  KbCounters,
  KbCtx,
  KbFinding,
  KbOptions,
  KbPackInfo,
  KbResult,
  KbStats,
} from './types.ts'
export { KB_CATEGORY, KB_CHECKER_ID } from './types.ts'
export { checkPolitical } from './political.ts'
export { checkLaw, articleNumber, articlesInBlock, attributeArticleToLaw, LAW_ARTICLE_WINDOW } from './law.ts'
export { checkNorms, DEFINITION_LABEL, NORM_KINDS, isNormKind, normalizeConceptCandidates, lookupDefinitionIds } from './norms.ts'
export type { DefinitionTrigger } from './norms.ts'
export { checkEra, convertedYear, statedYearNear, placeAdminConflict, ERA_CONTEXT_WINDOW } from './era.ts'
export {
  checkAffairs,
  holderOf,
  isQuoteFiltered,
  quotedRanges,
  appointmentsOf,
  formulationsOf,
  QUOTE_FILTER_WINDOW,
  QUOTE_ADJACENT_GAP,
} from './affairs.ts'
export { suppressOrgContainedInPositions } from './political.ts'
export type { Appointment, ChainState, Formulation } from './affairs.ts'

const SEV_ORDER: Severity[] = ['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'SUGGESTION']

function emptyCounters(): KbCounters {
  return { entriesMissingDate: 0, entriesAfterAsOf: 0, quoteFiltered: 0, unanchoredRisk: 0, entriesEmptyLiteral: 0 }
}

function emptyByTriage(): Record<Triage, number> {
  return { error: 0, suspected: 0, hint: 0, risk: 0 }
}

function emptyBySeverity(): Record<Severity, number> {
  return { BLOCKER: 0, CRITICAL: 0, MAJOR: 0, MINOR: 0, SUGGESTION: 0 }
}

/** 规范化 asOf：非法 / 缺省 → ''（不抛）。 */
function normDate(v: unknown): string {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : ''
}

/** dataAsOf：M-K2N 的 manifest.builtAt 的日期部分（YYYY-MM-DD）；无 M-K2N → null。 */
function dataAsOfOf(packs: PackInfo[]): string | null {
  for (const p of packs) {
    if (p.packId !== 'M-K2N') continue
    const d = p.builtAt.slice(0, 10)
    if (/^\d{4}-\d{2}-\d{2}$/.test(d)) return d
    return null
  }
  return null
}

/** 涉政类包（stale 时强制降为 risk 待核）。 */
const POLITICAL_PACKS: readonly string[] = ['M-K2', 'M-K2N']

export interface DataFreshnessResult {
  /** 规范化后的日期（YYYY-MM-DD）；缺包 / 非法 → null */
  packDataAsOf: string | null
  reviewAsOf: string | null
  effectiveNow: string
  /** effectiveNow − dataAsOf（天）；无法计算 → null */
  daysSinceDataAsOf: number | null
  /** >7 天：报告首页告警 */
  warn: boolean
  /** >14 天：stale，涉政结论强制降为 risk 待核 */
  stale: boolean
  /** effectiveNow − asOf（天）；无法计算 → null */
  daysSinceAsOf: number | null
  /** asOf 距今 >90 天：按历史基准日口径复核 */
  asOfStale: boolean
  warnings: string[]
}

/**
 * 显式的数据新鲜度口径（m-4；v1.7 §5.1「dataAsOf / asOf 分开显示」）。
 *
 * `effectiveNow` 必须是真实评审日（YYYY-MM-DD），**不得取历史 `--as-of`**；本函数强制校验并抛
 * `BrError('KB_DATA_FRESHNESS')`，防止把历史基准日当成「今天」而掩盖时政包超期。
 * `packDataAsOf` 取 M-K2N 的 builtAt 日期；无时政包时为 null（不告警 stale）。
 */
export function checkDataFreshness(packDataAsOf: string | null | undefined, reviewAsOf: string | null | undefined, effectiveNow: string): DataFreshnessResult {
  const norm = (v: unknown): string | null => {
    if (typeof v !== 'string') return null
    const d = v.slice(0, 10)
    return /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d + 'T00:00:00Z')) ? d : null
  }
  const now = norm(effectiveNow)
  if (now === null) throw new BrError('KB_DATA_FRESHNESS', `effectiveNow must be a valid YYYY-MM-DD review date (got ${String(effectiveNow)})`)
  const pack = norm(packDataAsOf)
  const asOf = norm(reviewAsOf)
  const warnings: string[] = []
  let daysSinceDataAsOf: number | null = null
  let stale = false
  let warn = false
  if (pack !== null) {
    const n = daysBetween(pack, now)
    if (Number.isFinite(n)) {
      daysSinceDataAsOf = n
      stale = n > AFFAIRS.staleDays
      warn = n > AFFAIRS.warnDays
      if (stale) warnings.push(`M-K2N 时政包已 ${n} 天未更新（>${AFFAIRS.staleDays} 天）→ stale=true，涉政类结论强制降为 risk 待核`)
      else if (warn) warnings.push(`M-K2N 时政包已 ${n} 天未更新（>${AFFAIRS.warnDays} 天）→ 报告首页告警`)
    }
  } else {
    warnings.push('未提供 M-K2N 时政包 → 时政谓词 P1 / P2 未运行，dataAsOf=null')
  }
  let daysSinceAsOf: number | null = null
  let asOfStale = false
  if (asOf !== null) {
    const n = daysBetween(asOf, now)
    if (Number.isFinite(n)) {
      daysSinceAsOf = n
      asOfStale = n > AFFAIRS.asOfWarnDays
      if (asOfStale) warnings.push(`asOf ${asOf} 距今 ${n} 天（>${AFFAIRS.asOfWarnDays} 天）→ 按 asOf 基准日口径复核，非现行口径`)
    }
  }
  return { packDataAsOf: pack, reviewAsOf: asOf, effectiveNow: now, daysSinceDataAsOf, warn, stale, daysSinceAsOf, asOfStale, warnings }
}

/**
 * 校验并过滤一批 rule_k 候选（不变量自检）：
 *  - blockId 必须在 bm 中存在；偏移合法；old === text.slice(start, end)；
 *  - rule_k 必须 confirmState pending / triage suspected / severity ≤ MAJOR / basis 完整（packId/packVersion/entryId/refText/packBuiltAt）。
 * 不合者静默丢弃并记 warnings（防御：绝不产出坏锚点）。
 */
export function validateCandidates(cands: KbFinding[], bm: BookMap, warnings: string[]): KbFinding[] {
  const texts = new Map<string, string>()
  for (const b of bm && Array.isArray(bm.blocks) ? bm.blocks : []) {
    if (b && typeof b.blockId === 'string' && typeof b.text === 'string') texts.set(b.blockId, b.text)
  }
  const out: KbFinding[] = []
  for (const f of cands) {
    const text = texts.get(f.blockId)
    let bad: string | null = null
    if (text === undefined) bad = `blockId ${JSON.stringify(f.blockId)} 找不到`
    else if (!Number.isInteger(f.charStart) || !Number.isInteger(f.charEnd) || f.charStart < 0 || f.charEnd > text.length || f.charEnd <= f.charStart) bad = `偏移非法 [${f.charStart},${f.charEnd})`
    else if (f.old !== text.slice(f.charStart, f.charEnd)) bad = 'old !== block.text.slice(charStart,charEnd)'
    else if (SEV_ORDER.indexOf(f.severity) < SEV_ORDER.indexOf('MAJOR')) bad = `pending 上限被突破（severity=${f.severity}）`
    else if (f.basis === null || typeof f.basis !== 'object') bad = 'basis 缺失'
    else if (typeof f.basis.packId !== 'string' || f.basis.packId === '') bad = 'basis.packId 缺失'
    else if (typeof f.basis.entryId !== 'string' || f.basis.entryId === '') bad = 'basis.entryId 缺失'
    else if (typeof f.basis.packVersion !== 'string' || f.basis.packVersion === '') bad = 'basis.packVersion 缺失'
    else if (typeof f.basis.packBuiltAt !== 'string' || f.basis.packBuiltAt === '') bad = 'basis.packBuiltAt 缺失'
    else if (typeof f.basis.refText !== 'string' || f.basis.refText === '') bad = 'basis.refText 缺失'
    else if (['M-K2', 'M-K2N', 'M-K3'].includes(f.basis.packId) && (typeof f.basis.effectiveFrom !== 'string' || f.basis.effectiveFrom === '')) bad = `${f.basis.packId} 的 basis.effectiveFrom 必须非空`
    else if (['M-K1', 'M-K4'].includes(f.basis.packId) && f.basis.effectiveFrom !== null) bad = `${f.basis.packId} 的 basis.effectiveFrom 必须为 null`
    if (bad !== null) {
      const msg = `kb: 丢弃非法命中（${bad}）entry=${f.basis?.entryId ?? '?'} block=${f.blockId}`
      if (!warnings.includes(msg)) warnings.push(msg)
      continue
    }
    out.push(f)
  }
  return out
}

/** 确定性排序：packId → blockIndex → charStart → charEnd → ruleId → entryId → message。 */
function sortFindings(list: KbFinding[], bm: BookMap): KbFinding[] {
  const order = new Map<string, number>()
  for (const b of bm && Array.isArray(bm.blocks) ? bm.blocks : []) {
    if (b && typeof b.blockId === 'string' && !order.has(b.blockId)) order.set(b.blockId, order.size)
  }
  const key = (f: KbFinding): string => [
    f.packId,
    String(order.get(f.blockId) ?? -1).padStart(8, '0'),
    String(f.charStart).padStart(8, '0'),
    String(f.charEnd).padStart(8, '0'),
    f.ruleId ?? '',
    f.basis.entryId,
    f.message,
  ].join('\u0001')
  return list
    .map((f) => ({ f, k: key(f) }))
    .sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0))
    .map((x) => x.f)
}

/**
 * K 包字面检查器总入口。
 * 纯函数、确定性：同输入两次调用（JSON.stringify）逐字节相同；不读时钟、不读环境。
 */
export function checkKb(bm: BookMap, packs: LoadedPack[], opts: KbOptions): KbResult {
  const asOf = normDate(opts?.asOf)
  const warnings: string[] = []
  const counters = emptyCounters()
  if (asOf === '') warnToList(warnings, 'checkKb: 未给合法 asOf（YYYY-MM-DD）→ 所有带 effectiveFrom 的条目都视为晚于基准日而跳过')

  // 1) 规范化 packs + 时政包时效（m-4：显式 checkDataFreshness；effectiveNow 不回退到历史 asOf）
  const packInfos = choosePacks(Array.isArray(packs) ? packs : [])
  const dataAsOf = dataAsOfOf(packInfos)
  const effectiveNow = normDate(opts?.effectiveNow) || asOf
  const freshness = checkDataFreshness(dataAsOf, asOf, effectiveNow)
  for (const w of freshness.warnings) warnToList(warnings, w)
  const daysSinceDataAsOf = freshness.daysSinceDataAsOf
  const staleAtReview = freshness.stale
  const asOfStale = freshness.asOfStale
  for (const p of packInfos) {
    if (p.packId === 'M-K2N' && !p.signedOff) warnToList(warnings, 'M-K2N 未审签（signedOff:false）→ 只读不裁决：该包 rule_k 全部降为 risk 待核')
  }

  // 2) claims：未给则规则抽取
  const claims: Claim[] = Array.isArray(opts?.claims) ? opts.claims : extractClaims(bm)

  const ctx: KbCtx = { asOf, effectiveNow, claims, warnings, counters }
  const { skipped: blocksSkipped } = scannableBlocks(bm)

  // 3) 顺序跑 5 个子检查器
  //    辞书 definition 按需点查（task-65 / 炸弹#6）：S4/PROOF 报出的 concept 候选词经 opts.conceptCandidates 传入，
  //    未给则只按显式定义句式触发（types.ts 冻结，扩展字段在此就地读取，不改共享契约）。
  const conceptCandidates = normalizeConceptCandidates((opts as KbOptions & { conceptCandidates?: unknown })?.conceptCandidates)
  const passes = [
    checkNorms(bm, packInfos, ctx, conceptCandidates),
    checkEra(bm, packInfos, ctx),
    checkPolitical(bm, packInfos, ctx),
    checkLaw(bm, packInfos, ctx),
    checkAffairs(bm, packInfos, ctx),
  ]

  let candidates: KbFinding[] = []
  const risk: KbFinding[] = []
  let chainGaps = 0
  let claimsNotExtracted = 0
  for (const p of passes) {
    candidates.push(...p.candidates)
    risk.push(...p.risk)
    chainGaps += p.chainGaps ?? 0
    claimsNotExtracted += p.claimsNotExtracted ?? 0
  }

  // 4) 未审签包 → 降级；stale → 涉政类降级
  const signedOffById = new Map<string, boolean>()
  for (const p of packInfos) signedOffById.set(p.packId, p.signedOff)
  const findings: KbFinding[] = []
  let downgraded = 0
  for (const f of candidates) {
    const signed = signedOffById.get(f.basis.packId) ?? signedOffById.get(f.packId) ?? true
    if (!signed) {
      risk.push(downgradeToRisk(f, `包 ${f.packId} 未审签（signedOff:false）→ 只读不裁决，降为 risk 待核`))
      downgraded++
      continue
    }
    if (staleAtReview && POLITICAL_PACKS.includes(f.packId)) {
      risk.push(downgradeToRisk(f, `时政包 stale（dataAsOf ${dataAsOf ?? ''} 距评审日 ${daysSinceDataAsOf ?? '?'} 天）→ 涉政类强制降为 risk 待核`))
      downgraded++
      continue
    }
    findings.push(f)
  }

  // 5) 不变量自检
  const safeFindings = validateCandidates(findings, bm, warnings)
  const safeRisk = risk.filter((f) => {
    if (f.blockId === '') {
      if (f.old !== '') return false
      return true
    }
    const text = (bm && Array.isArray(bm.blocks) ? bm.blocks : []).find((b) => b && b.blockId === f.blockId)?.text
    if (typeof text !== 'string') return false
    if (!Number.isInteger(f.charStart) || !Number.isInteger(f.charEnd) || f.charStart < 0 || f.charEnd > text.length || f.charEnd <= f.charStart) return false
    return f.old === text.slice(f.charStart, f.charEnd)
  })

  // 6) 确定性排序 + 统计
  const sortedFindings = sortFindings(safeFindings, bm)
  const sortedRisk = sortFindings(safeRisk, bm)

  const byRuleId: Record<string, number> = {}
  const byPack: Record<string, number> = {}
  const byTriage = emptyByTriage()
  const bySeverity = emptyBySeverity()
  for (const f of sortedFindings) {
    byRuleId[f.ruleId ?? '?'] = (byRuleId[f.ruleId ?? '?'] ?? 0) + 1
    byPack[f.packId] = (byPack[f.packId] ?? 0) + 1
    byTriage[f.triage]++
    bySeverity[f.severity]++
  }
  const byRuleIdSorted: Record<string, number> = {}
  for (const k of Object.keys(byRuleId).sort()) byRuleIdSorted[k] = byRuleId[k]!
  const byPackSorted: Record<string, number> = {}
  for (const k of Object.keys(byPack).sort()) byPackSorted[k] = byPack[k]!

  let blocksScanned = 0
  for (const b of bm && Array.isArray(bm.blocks) ? bm.blocks : []) {
    if (b && typeof b.text === 'string' && b.text.length > 0 && b.excluded === undefined) blocksScanned++
  }

  const packsInfo: KbPackInfo[] = packInfos.map((p) => ({
    packId: p.packId,
    version: p.version,
    builtAt: p.builtAt,
    signedOff: p.signedOff,
    entries: p.entries.length,
  }))

  const stats: KbStats = {
    asOf,
    effectiveNow,
    dataAsOf,
    daysSinceDataAsOf,
    staleAtReview,
    asOfStale,
    blocksScanned,
    blocksSkipped,
    packs: packsInfo,
    ruleK: sortedFindings.length,
    risk: sortedRisk.length,
    downgraded,
    chainGaps,
    claimsNotExtracted,
    quoteFiltered: counters.quoteFiltered,
    unanchoredRisk: counters.unanchoredRisk,
    entriesMissingDate: counters.entriesMissingDate,
    entriesAfterAsOf: counters.entriesAfterAsOf,
    entriesEmptyLiteral: counters.entriesEmptyLiteral,
    byRuleId: byRuleIdSorted,
    byPack: byPackSorted,
    byTriage,
    bySeverity,
    warnings: [...warnings],
  }

  return {
    findings: sortedFindings,
    chainGaps,
    claimsNotExtracted,
    staleAtReview,
    dataAsOf,
    riskItems: sortedRisk,
    stats,
    warnings: [...warnings],
  }
}

/** 便捷：只取 findings（CONTRACTS §3 的 `checkKb(bookmap, packs)` 形态）。 */
export function checkKbFindings(bm: BookMap, packs: LoadedPack[], opts: KbOptions): KbFinding[] {
  return checkKb(bm, packs, opts).findings
}

/** 便捷：合并 findings + riskItems（供调用方一次消费）。 */
export function allKbItems(r: KbResult): KbFinding[] {
  return [...r.findings, ...r.riskItems]
}
