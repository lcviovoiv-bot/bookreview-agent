/**
 * src/mechanical/kb/types.ts —— K 包字面检查器（B2-04）共享类型。
 *
 * 依据：docs/CONTRACTS.md §3「K 包字面检查器」、v1.7 §5 / §5.1 / §7.0 / §7.1 / §7.2、task-19。
 *
 * 口径（与红线一致）：
 *  - `KbFinding` 有两档，靠 `origin` 区分：
 *      · rule_k 命中（`origin: 'rule_k'`）→ 只是「候选」：`confirmState: 'pending'`、`triage: 'suspected'`、
 *        `severity` ≤ `'MAJOR'`（pending 上限）、`confidence` 多为 `'certain'`（辞书 definition 基线为 `'single_pass'`）。
 *        确认后的 §7.1 定级表默认级别放 `confirmSeverity`（fuse 的 defaultConfirmSeverity 可直接采用）；
 *        未确认前不得进结论、不得被执行。
 *      · risk 待核（`origin: 'model'`）→ `triage: 'risk'`、`confidence: 'human'`、`severity: 'SUGGESTION'`、
 *        无 `confirmState`；只进待核清单（未审签包 / 时政包 stale / P2 引述过滤 / 任职链缺口 / 职务声明未抽取）。
 *  - 偏移一律 UTF-16 code unit、半开区间 [charStart, charEnd)、相对**块原文 block.text**；
 *    凡有锚点的条目恒满足 `old === block.text.slice(charStart, charEnd)`。
 *  - `basis` 必带（`PackBasis`）：packId / packVersion / entryId / refText / effectiveFrom / packBuiltAt / supersedes。
 *    `effectiveFrom` 按包：M-K2 / M-K2N / M-K3 **非空**；M-K1 / M-K4 **为 null**。
 *  - 只做字面可判定项；引文定位与错配不在本检查器。
 */
import type { Confidence, PackBasis, Severity, Triage } from '../../contracts.ts'
import type { Claim } from '../../structure/claims.ts'

/** 检查器 id（CONTRACTS §3：checkerId）。 */
export const KB_CHECKER_ID = 'kb' as const
/** K 命中的 category（涉政 / 法规 / 规范 / 辞书统一归 compliance）。 */
export const KB_CATEGORY = 'compliance' as const

/** 命中来源档位：rule = 非确认候选（辞书释义）；rule_k = 程序谓词 / 逐字命中候选；model = 只进待核清单的 risk 提示。 */
export type KbOrigin = 'rule' | 'rule_k' | 'model'
/** K 检查器只产出这两档 triage。 */
export type KbTriage = Extract<Triage, 'suspected' | 'risk'>

/**
 * K 包字面检查器发现项（KbFinding）。
 * rule_k 命中与 risk 待核共用此形状（risk 项：origin 'model'、triage 'risk'、无 confirmState / confirmSeverity）。
 */
export interface KbFinding {
  checkerId: 'kb'
  origin: KbOrigin
  /** 命中条目的包 id（'M-K1'|'M-K2'|'M-K2N'|'M-K3'|'M-K4'） */
  packId: string
  /** K 条目依据（必带） */
  basis: PackBasis
  /** 机器可判的规则标签：'era_mismatch' | 'place_admin_error' | 'definition_non_authoritative' | 'supersedes' | ... */
  ruleTag?: string
  /** 检查项 id（如 'KB-MK2-PERSON' | 'KB-MK3-LAW-ARTICLE' | 'KB-MK2N-P1' | 'KB-MK2N-P2' ...） */
  ruleId?: string
  blockId: string
  /** 块内 UTF-16 偏移，半开区间 [charStart, charEnd) */
  charStart: number
  charEnd: number
  /** 恒等于 block.text.slice(charStart, charEnd)（无锚点 risk 项为空串） */
  old: string
  /** 有明确推荐写法时才给（rule_k 未确认前不得被执行） */
  newText?: string
  message: string
  category: string
  triage: KbTriage
  severity: Severity
  confidence: Confidence
  /** rule_k 命中恒为 'pending'；risk 项无此字段 */
  confirmState?: 'pending'
  /**
   * 确认后按 §7.1 定级表的默认 severity（rule_k 命中必给）：
   *  M-K2 → BLOCKER；M-K3 → BLOCKER；M-K2N P1/P2/supersedes → CRITICAL；M-K1 → MAJOR
   *  （era_mismatch / place_admin_error → BLOCKER）；definition → MINOR。
   *  pending 期间 `severity` 恒 ≤ MAJOR（红线 3）。
   */
  confirmSeverity?: Severity
  /** 附注（引述过滤 / 未审签 / stale / 任职链缺口 / 未抽取等说明） */
  note?: string
}

/** checkKb 的入参。 */
export interface KbOptions {
  /** 基准日 YYYY-MM-DD（必填；asOf 时点解析 effectiveFrom / supersedes） */
  asOf: string
  /** 职务声明（claims.json；缺省时内部调用 structure/claims.ts 的 extractClaims(bm)） */
  claims?: Claim[]
  /** 评审日 YYYY-MM-DD（算 dataAsOf 天数用；缺省 = asOf）。不得取 Date.now（确定性）。 */
  effectiveNow?: string
}

/** 跨检查器共享的计数器（由 checkKb 汇总进 stats）。 */
export interface KbCounters {
  /** M-K2 / M-K2N / M-K3 条目缺 effectiveFrom（按包必填）→ 跳过不出命中 */
  entriesMissingDate: number
  /** effectiveFrom > asOf（晚于基准日）被忽略的条目数 */
  entriesAfterAsOf: number
  /** P2 引述过滤命中（改入 risk 待核）的次数 */
  quoteFiltered: number
  /** 找不到字面锚点的 risk 项数（blockId === ''） */
  unanchoredRisk: number
  /** 无字面可匹配文本的条目数（空 text） */
  entriesEmptyLiteral: number
}

/** 检查器运行上下文（checkKb 组装后传给各子检查器）。 */
export interface KbCtx {
  asOf: string
  effectiveNow: string
  claims: Claim[]
  /** 非致命警告（缺失日期 / 无时政包 / 超期等），一并进 KbResult.warnings */
  warnings: string[]
  counters: KbCounters
}

/** stats 里的包信息（确定性、可序列化）。 */
export interface KbPackInfo {
  packId: string
  version: string
  builtAt: string
  signedOff: boolean
  entries: number
}

/** checkKb 的统计块（KbResult.stats）。 */
export interface KbStats {
  asOf: string
  effectiveNow: string
  dataAsOf: string | null
  daysSinceDataAsOf: number | null
  staleAtReview: boolean
  asOfStale: boolean
  blocksScanned: number
  blocksSkipped: number
  packs: KbPackInfo[]
  ruleK: number
  risk: number
  downgraded: number
  chainGaps: number
  claimsNotExtracted: number
  quoteFiltered: number
  unanchoredRisk: number
  entriesMissingDate: number
  entriesAfterAsOf: number
  entriesEmptyLiteral: number
  byRuleId: Record<string, number>
  byPack: Record<string, number>
  /** findings（rule_k 候选）的 triage 分布（全为 suspected；risk 项在 riskItems，不在此） */
  byTriage: Record<Triage, number>
  /** findings（rule_k 候选）的 pending severity 分布（≤ MAJOR，含 MINOR） */
  bySeverity: Record<Severity, number>
  warnings: string[]
}

/** checkKb 的返回值。 */
export interface KbResult {
  /** rule_k 命中候选（origin:'rule_k'，confirmState:'pending'，triage:'suspected'，severity ≤ MAJOR） */
  findings: KbFinding[]
  /** 任职链缺口 N（无法计算 holder(position, asOf) 的 position 数） */
  chainGaps: number
  /** 职务声明未抽取 N（包内有该 position 的 appointments 但 claims 无对应声明） */
  claimsNotExtracted: number
  /** 时政包 dataAsOf 距评审日 > 14 天（涉政类强制 risk 待核） */
  staleAtReview: boolean
  /** 时政包（M-K2N）构建日 YYYY-MM-DD；无时政包为 null */
  dataAsOf: string | null
  /** 只进待核清单的 risk 提示（origin:'model'，triage:'risk'） */
  riskItems: KbFinding[]
  stats: KbStats
  /** 非致命警告（>7 天告警 / stale / 缺日期 / 无时政包等） */
  warnings: string[]
}

/** 单个子检查器的返回值（index 汇总；rule_k 候选在 index 里统一按未审签 / stale 降级）。 */
export interface KbPassResult {
  /** rule_k 候选（origin 'rule_k'、confirmState 'pending'、triage 'suspected'、severity ≤ MAJOR） */
  candidates: KbFinding[]
  /** 已是 risk 待核（origin 'model'），不再参与降级 */
  risk: KbFinding[]
  /** 本 pass 新发现的「任职链缺口 N」 */
  chainGaps?: number
  /** 本 pass 新发现的「职务声明未抽取 N」 */
  claimsNotExtracted?: number
}
