/**
 * src/mechanical/types.ts —— B2 确定性层共享类型（纯类型 + 冻结枚举常量；实现见 rules/、lexicon.ts、checkers/）。
 *
 * 契约来源：docs/CONTRACTS.md §3（冻结）。
 * 约定：
 *  - 偏移一律 UTF-16 code unit、半开区间 [charStart, charEnd)，相对**块原文 block.text**。
 *  - 所有规则命中必须满足 `old === text.slice(charStart, charEnd)`。
 *  - `newText === old` 表示「无可用替换文本」（仅提示，如 R-LEXICON-BANNED）；其余规则 newText 必与 old 不同。
 *  - 本文件只放类型与常量；不得 import 任何实现模块（避免环）。
 */
import type { Confidence, Severity, Triage } from '../contracts.ts'

export type { Confidence, Severity, Triage }

// ---------------------------------------------------------------- 规则层（CONTRACTS §3）

/** 单条规则命中（块内偏移）。 */
export interface RuleHit {
  ruleId: string
  /** 块内 UTF-16 偏移，半开区间 [charStart, charEnd) */
  charStart: number
  charEnd: number
  /** 必等于 text.slice(charStart, charEnd) */
  old: string
  /** 建议替换文本；=== old 表示无替换建议（仅提示） */
  newText: string
  message: string
  category: string
  /** 以下为可选扩展（CONTRACTS 允许新增可选字段） */
  severity?: Severity
  confidence?: Confidence
  /** 建议的 triage（裁决层可覆盖；R-LEXICON-BANNED 固定 'hint'） */
  triage?: Triage
  /** 如 'banned_word_legit_quote' */
  ruleTag?: string
  basisRef?: string
  detail?: Record<string, unknown>
}

/**
 * 规则参数（自由键值；各规则在 describe().params 里声明自己认哪些键）。
 * 通用键（所有规则都认）：
 *   exclude?: string[]    — 字面排除（命中区间与任一出现区间相交 → 丢弃；等同 format 的 params.exclude[]）
 *   blockType?: string    — 可选上下文：调用方（index.ts / format scan）传块类型（'reference' / 'table' …）；
 *                           R-PUNCT-WIDTH 遇 blockType='reference' 整块让位给 R-REF-GBT7714；
 *                           R-SPACE-REDUNDANT 遇 blockType='table' 跳过。
 */
export interface RuleParams {
  [k: string]: unknown
}

/** describe() 的返回：参数名列表 + 默认排除项（供 `format --list-rules` 打印）。 */
export interface RuleDescribe {
  params: string[]
  defaultExclude: string[]
}

/** 确定性文本规则：纯函数，只针对单个块文本。 */
export interface TextRule {
  ruleId: string
  nameZh: string
  category: string
  scan(text: string, params?: RuleParams): RuleHit[]
  describe(): RuleDescribe
}

// ---------------------------------------------------------------- 审校 R-* / 格式 F-* 冻结清单

export const REVIEW_RULE_IDS = [
  'R-QUOTE-CURLY',
  'R-BRACKET-HALF2FULL',
  'R-ELLIPSIS',
  'R-DASH',
  'R-PUNCT-WIDTH',
  'R-SPACE-CJK-LATIN',
  'R-SPACE-REDUNDANT',
  'R-NUM-THOUSAND',
  'R-UNIT-SPACE',
  'R-SEQ-STYLE',
  'R-DATE-FORMAT',
  'R-REF-GBT7714',
  'R-LITERAL-PAIR',
  'R-TYPO-PAIR',
  'R-LEXICON-BANNED',
  'R-HALF-FULL-ALNUM',
] as const
export type ReviewRuleId = (typeof REVIEW_RULE_IDS)[number]

export const FORMAT_RULE_IDS = [
  'F-QUOTE-CURLY',
  'F-BRACKET-HALF2FULL',
  'F-ELLIPSIS',
  'F-DASH',
  'F-PUNCT-WIDTH',
  'F-SPACE-CJK-LATIN',
  'F-SPACE-REDUNDANT',
  'F-NUM-THOUSAND',
  'F-UNIT-SPACE',
  'F-SEQ-STYLE',
  'F-DATE-FORMAT',
  'F-REF-GBT7714',
  'F-LITERAL-PAIR',
] as const
export type FormatRuleId = (typeof FORMAT_RULE_IDS)[number]

// ---------------------------------------------------------------- 机械层汇总（CONTRACTS §3）

/**
 * 机械层统一发现项（规则命中由 rules → MechFinding 转换；检查器直接产出）。
 * 由 B2-02（checkers / index.ts）消费，供 B4 裁决层读。
 */
export interface MechFinding {
  checkerId: string
  ruleId?: string
  blockId: string
  charStart: number
  charEnd: number
  old: string
  newText?: string
  message: string
  category: string
  severity: Severity
  triage: Triage
  confidence: Confidence
  ruleTag?: string
  basisRef?: string
  secondAnchor?: { blockId: string; exact: string }
  detail?: Record<string, unknown>
}

/** 检查器异常记录（单个检查器抛错不阻断其它检查器）。 */
export interface MechError {
  checkerId: string
  message: string
}

/** 机械层扫描覆盖账本（coverage-mechanical.json）。 */
export interface MechanicalCoverage {
  scannedBlocks: number
  totalBlocks: number
  scannedRatio: number
  errors: MechError[]
}

/** 题录字段来源：正则优先；解析失败走 PARSE_REF（llm）。含 llm 字段的题录不得定 error/BLOCKER。 */
export type RefProvenance = 'regex' | 'llm'

/** 一条参考文献题录（机械解析结果）。 */
export interface RefEntry {
  /** 文献序号（[1] → 1）；无序号时为 -1 */
  id: number
  /** 原始题录文本 */
  raw: string
  authors: string[]
  title: string
  /** 文献类型标识：M/J/D/C/N/P/R/S/G/Z/EB/OL ... */
  docType?: string
  place?: string
  publisher?: string
  year?: string
  journal?: string
  volume?: string
  issue?: string
  pages?: string
  url?: string
  blockId?: string
  charStart?: number
  charEnd?: number
  /** 整条题录的来源（任一字段 llm → 'llm'） */
  provenance: RefProvenance
  /** 逐字段来源（用于「含 llm 字段的题录」判定） */
  fieldsProvenance?: Record<string, RefProvenance>
  /** 是否自引（第一作者与本书作者一致） */
  selfCitation?: boolean
  authorKey?: string
}

/** 引文审计结果（citation-audit.json）。 */
export interface CitationAudit {
  entries: RefEntry[]
  citedIds: number[]
  missingRefs: number[]
  uncited: number[]
  duplicates: string[][]
  selfCitationRatio: number
  selfCitationFlag: boolean
}

/** runMechanical 的返回值（mechanical-findings.json 及其伴随产物）。 */
export interface MechResult {
  findings: MechFinding[]
  citationAudit: CitationAudit
  coverage: MechanicalCoverage
  errors: MechError[]
}

/** runMechanical 的可选入参（ledger 用 unknown 避免与 structure/ledger.ts 耦合；由调用方传 LedgerStore）。 */
export interface MechRunOptions {
  ledger?: unknown
  refs?: RefEntry[]
}

// ---------------------------------------------------------------- 词库（lexicon/*.tsv）

/** 混淆对 / 异形词。wrong → right。 */
export interface TypoPair {
  wrong: string
  right: string
  reason: string
  /** confusion = 混淆对表；heteronym = 异形词（推荐词形）；custom = 社内词库 */
  kind: 'confusion' | 'heteronym' | 'custom'
  source?: string
}

/** 规范词：banned = 禁用；caution = 慎用。 */
export interface BannedWordEntry {
  word: string
  kind: 'banned' | 'caution'
  reason: string
  source?: string
}

/**
 * 单位表条目。
 * space 约定（GB 3100）：'space' = 数值与单位符号之间留一空格（10 km、20 ℃）；
 * 'none' = 不留空格（50%、30°）；'thin' = 留窄空格（U+2009）。
 */
export interface UnitEntry {
  symbol: string
  name: string
  space: 'space' | 'none' | 'thin'
  /** 推荐书写形态（如 '°C' → '℃'）；无则省略 */
  canonical?: string
  note?: string
  source?: string
}

/** loadLexicon() 的返回值。 */
export interface Lexicon {
  typoPairs: TypoPair[]
  bannedWords: BannedWordEntry[]
  units: UnitEntry[]
  /** 实际读到的词库文件（绝对路径） */
  sources: string[]
  /** 读词库时的非致命警告（缺文件 / 坏行） */
  warnings: string[]
}

/** lexicon.ts 的查询返回项。 */
export interface TypoHit {
  pair: TypoPair
  charStart: number
  charEnd: number
  /** 2 字词条命中（易撞正常词，规则层降为 hint，不自动改） */
  short?: boolean
}

export interface BannedHit {
  entry: BannedWordEntry
  charStart: number
  charEnd: number
}
