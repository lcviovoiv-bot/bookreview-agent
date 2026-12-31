/**
 * src/report/types.ts —— 报告层输入上下文（ReportContext）与报告层自用类型。
 *
 * 报告层只吃 `ReviewDocument | EffectiveDocument` + 本文件的 `ReportContext`。
 * **不依赖 `src/fuse/*`**（B4-01 并行开发）：disagreement 记录按结构兼容声明（与 fuse 的
 * DisagreementRecord 同形，结构化类型可直接传入）。
 *
 * 全部字段可选：缺省时报告层用 doc 顶层字段 / doc.stats / 明示「未提供」兜底。
 */
import type { EffectiveDocument, ReviewComment, ReviewDocument } from '../contracts.ts'
import type { Coverage } from '../agents/windows.ts'
import type { CitationAudit, MechanicalCoverage } from '../mechanical/types.ts'
import type { QualityReport } from '../doc/quality.ts'
import type { BookCard, ChapterCard } from '../agents/cards.ts'

export type ReportDoc = ReviewDocument | EffectiveDocument

/** 与 `src/fuse/*` 的 DisagreementRecord 同形（结构化兼容；报告层不 import fuse）。 */
export interface ReportDisagreementRecord {
  disagreementId: string
  anchor: string
  commentId?: string
  pathsYes: string[]
  pathsNo: string[]
  outcome: 'downgraded' | 'upheld' | 'unadjudicated'
  at: string
}

export interface ReportPackVersion {
  packId: string
  version: string
  builtAt: string
  signedOff: boolean
}

/** 书稿画像（章节数 / 块数 / 字符数 / 体裁），报告 §1 用。 */
export interface ReportManuscriptProfile {
  chapterCount?: number
  blockCount?: number
  charCount?: number
  genre?: string
  language?: string
}

/** 方正 `etype` 对照覆盖（§9 用；缺省按方案 11/13 基线披露）。 */
export interface ReportEtypeCoverage {
  covered: number
  total: number
  /** 待补项名称（如 ['译文检查', '不规范名词']） */
  gaps: string[]
}

export interface ReportContext {
  /** Q0 质检（src/doc/quality.ts → QualityReport） */
  quality?: QualityReport | null
  /** 窗口覆盖账本（src/agents/windows.ts → Coverage） */
  coverage?: Coverage | null
  /** 机械层扫描覆盖（MechanicalCoverage） */
  mechanical?: MechanicalCoverage | null
  /** 引文 / 文献表审计（CitationAudit） */
  citationAudit?: CitationAudit | null
  /** disagreement 记录（§12 附录摘要） */
  disagreement?: ReportDisagreementRecord[] | null
  /** K 包版本与日期 */
  packVersions?: ReportPackVersion[] | null
  /** 任职链缺口 N */
  chainGaps?: number
  /** 职务声明未抽取 N */
  claimsNotExtracted?: number
  /** 未锚定候选数 */
  unanchored?: number
  /** 被否决（编辑判不修改）数；缺省按 editorState==='dismissed' 计 */
  rejected?: number
  /** 未确认候选（长尾）N 条；缺省取 EffectiveDocument.unconfirmedLongtail 或按字段计 */
  unconfirmedLongtail?: number
  /** 未完成通道（如 ['C5', 'C9']；含因调用账触顶未跑的通道） */
  unfinishedChannels?: string[] | null
  /** 未完成窗口（因调用账触顶未评审的 windowId） */
  unfinishedWindows?: string[] | null
  /** S5 章级归并未完成（失败 / 触顶 / 凭证失效）的章 id；§12.3 须披露 */
  unfinishedMergeChapters?: string[] | null
  /** 实际已评审窗口数 / 切片总窗口数（触顶时 < 总数；缺省视为全部已评审） */
  reviewedWindows?: number
  totalWindows?: number
  /** true = 因 LLM 端点凭证失效（401 / 403）提前中止；§12.3 须写明原因与续跑办法 */
  authAborted?: boolean
  /** true = 调用账触达硬上限（CALL_BUDGET.hardCap）；§12.3 须写明原因与降额/重跑建议 */
  hitCap?: boolean
  /** 本次调用账硬上限（供 §12.3 披露具体阈值） */
  hardCap?: number | null
  /** 章卡（章节结构摘要 / 章标题） */
  chapterCards?: Record<string, ChapterCard> | null
  /** 书卡（总体评估可选的摘要 / 主旨） */
  bookCard?: BookCard | null
  /** 书稿画像 */
  manuscript?: ReportManuscriptProfile | null
  /** `etype` 覆盖（缺省 11/13） */
  etype?: ReportEtypeCoverage | null
  /** 覆盖 doc 顶层字段（如有效视图重放后 asOf / dataAsOf 被重算时） */
  asOf?: string
  dataAsOf?: string | null
  asOfStale?: boolean
  staleAtReview?: boolean
  /** 替代版基线降级披露：从产物文件读取（collectBaselineDisclosure）；缺省时报告层尝试从 outDir 自动读取 */
  baselineDisclosure?: import('./baseline-disclosure.ts').BaselineDisclosure | null
  /** 运行时输出目录；有 baselineDisclosure 时可省略 */
  outDir?: string
  /** 知识包目录；缺省 packs/ */
  packsDir?: string
  /** 出版国标合规补丁结果（v2.0 §3.7；src/compliance/index.ts → runCompliance）。缺省时报告不渲染合规小节。 */
  compliance?: import('../compliance/types.ts').ComplianceResult | null
  /**
   * v2.2 穷尽审读（编辑视角，§13）。
   * 全部来自 `exhaustive-stats.json` / `coverage-audit.json`；缺省时（旧模式）不渲染 §13。
   * 编辑最关心的只有四件事：**一共审了多少、有没有漏、没锚定的有多少、还欠什么**。
   */
  exhaustive?: ExhaustiveReportSummary | null
}

/** 编辑视角的穷尽审读摘要（由 run-review 生成；数值与 exhaustive-stats.json 同源）。 */
export interface ExhaustiveReportSummary {
  rounds: number
  roundsDone?: number[]
  calls: { total: number; base: number; retry: number; rerun: number; hardCap: number | null; hitCap: boolean }
  chunk: { contextWindow: number; chunks: number; anyOverflow: boolean; needsChunks?: boolean; budgetLimit?: number }
  coverage: Array<{
    round: number; blocks: number; blocksWithCoverage: number; blocksWithPass4: number
    windows: number; windowsFinished: number; channelsFinished: number
  }>
  candidate: {
    total: number; kept: number; rejected: number; merged: number; unanchored: number; unknown: number
    rounds?: Array<{ round: number; raw: number; kept: number; rejected?: number; unanchored?: number; unknown?: number; merged?: number }>
  }
  /** 未锚定 / 被辩驳 / 未决的编辑处理提示（人话）。 */
  /** 覆盖/未完成类 unknown 数（来自 unknowns.jsonl，不是候选candidate） */
  unknowns?: number
  /** v2.2 §4.4 LLM 语义反问探针（每轮每窗）已问 / 已确认 / 未决 / 失败 */
  probe?: { questions?: number; probes: number; confirmedNoIssue: number; unknowns: number; failed: number }
  editorHints?: { unanchored: string; rejected: string; unknown: string }
}

/** 排序/分组用的最小公共形状。 */
export type CommentLike = ReviewComment
