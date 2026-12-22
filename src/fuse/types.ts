/**
 * src/fuse/types.ts —— 融合裁决层的对外输入/输出契约（B4-01）。
 *
 * 对外接口（task-33 冻结；B3-02 runReview 与 B4-02 报告都按此调用）：
 *   arbitrate(input: FuseInput): FuseOutput
 *   FuseOutput = { doc: ReviewDocument; disagreement: DisagreementRecord[]; unanchored: ModelCandidate[] }
 *
 * 口径：
 *  - `doc` 是 `review.json` 的评审快照（ReviewDocument；`editorState: 'open'`、`severityOverride: null`）。
 *  - `disagreement` 对应 `out/<bookId>/disagreement.json`（v1.7 §8B.6）：
 *    `{ disagreementId, anchor, commentId?, pathsYes[], pathsNo[], outcome, at }`。
 *  - `unanchored` 是未锚定候选（原样透传 `input.unanchored` + 本轮锚点校验失败的候选），
 *    对应 `unanchored.json`（不进 comments / 报告正文）。
 */
import type { BookMap, ModelCandidate, ReviewDocument } from '../contracts.ts'
import type { CitationAudit, MechanicalCoverage, MechFinding } from '../mechanical/types.ts'
import type { KbFinding } from '../mechanical/kb/types.ts'
import type { Coverage } from '../agents/windows.ts'
import type { AuthorityItem } from './cite-diff.ts'

/** 融合裁决入参（全部为确定性输入；无时间/随机依赖）。 */
export interface FuseInput {
  bm: BookMap
  /** runMechanical().findings（R-* 文本规则 + 5 个检查器） */
  mechanical: MechFinding[]
  /** checkKb().findings（rule_k 候选：origin 'rule_k' / confirmState 'pending' / triage 'suspected' / severity ≤ MAJOR） */
  kb?: KbFinding[]
  /** checkKb().riskItems（risk 待核：origin 'model' / triage 'risk'；可无锚点 blockId ''） */
  kbRisk?: KbFinding[]
  /** agents 层模型候选（已回定位；未回定位的请放 unanchored） */
  candidates: ModelCandidate[]
  /** 基准日 YYYY-MM-DD（文档顶层 asOf） */
  asOf: string
  /** 时政包构建日；无时政包为 null */
  dataAsOf?: string | null
  /** 时政包 dataAsOf 距评审日 > 14 天（stale） */
  staleAtReview?: boolean
  /** asOf 距评审日 > 90 天 */
  asOfStale?: boolean
  /** 引文审计（citation-audit.json；透传给报告层用，fuse 本身不消费） */
  citationAudit?: CitationAudit
  /** 覆盖账本 { coverage: agents/windows.Coverage; mechanical: MechanicalCoverage }（透传给报告层用） */
  coverage?: { coverage: Coverage; mechanical: MechanicalCoverage }
  bookTitle?: string
  bookId?: string
  /** 已丢弃的未锚定候选（原样带入输出） */
  unanchored?: ModelCandidate[]
  /** B-9：K 包权威原文条目（M-K2 / M-K3），供 cite_suspect 做 Myers 近邻逐字比对 */
  citeAuthorities?: AuthorityItem[]
}

/** disagreement.json 单条记录（v1.7 §8B.6）。 */
export interface DisagreementRecord {
  disagreementId: string
  /** 锚点标识：`<blockId>:<charStart>-<charEnd>` */
  anchor: string
  commentId?: string
  pathsYes: string[]
  pathsNo: string[]
  outcome: 'downgraded' | 'upheld' | 'unadjudicated'
  /** 时间字段（确定性：取 input.asOf） */
  at: string
}

/** 融合裁决输出。 */
export interface FuseOutput {
  doc: ReviewDocument
  disagreement: DisagreementRecord[]
  unanchored: ModelCandidate[]
}
