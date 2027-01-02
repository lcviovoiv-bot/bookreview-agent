/**
 * bookreview v1.7 —— 冻结共享契约（single source of truth for cross-module types）。
 * 规则：字段只可新增可选字段，不得改名 / 改枚举 / 改必填性；改动必须先经 lead 并在 docs/DECISIONS.md 记 D-xxx。
 * 依据：整合方案 v1.0 §4.1 + 建设方案 v1.7 §7.0 / §7.2 / §8A.5 / §8B。
 */

export const SCHEMA_VERSION = 'bookreview/1.7' as const

// ---------------------------------------------------------------- enums
export type Origin = 'rule' | 'mechanical' | 'model' | 'both' | 'rule_k'
export type Lane = 'proofreading' | 'review'
export type Triage = 'error' | 'suspected' | 'hint' | 'risk'
export type Severity = 'BLOCKER' | 'CRITICAL' | 'MAJOR' | 'MINOR' | 'SUGGESTION'
export type Confidence = 'certain' | 'multi_pass' | 'single_pass' | 'human'
export type ActionPolicy = 'auto' | 'confirm' | 'advice' | 'risk'
export type EditorState = 'open' | 'adopted' | 'dismissed' | 'edited' | 'stale'
export type ConfirmState = 'pending' | 'confirmed' | 'rejected'
export type VerdictLevel = '可进入编校' | '小修' | '大修' | '需重构'
export type VerdictConfidence = '高' | '中' | '低'

export const SEVERITIES: readonly Severity[] = ['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'SUGGESTION']
export const TRIAGES: readonly Triage[] = ['error', 'suspected', 'hint', 'risk']
export const ACTION_POLICIES: readonly ActionPolicy[] = ['auto', 'confirm', 'advice', 'risk']

// ---------------------------------------------------------------- location
export interface QuoteSelector { exact: string; prefix: string; suffix: string }

export interface BookLocation {
  chapterId: string
  blockId: string
  /** 块内字符偏移（UTF-16 code unit，半开区间 [charStart, charEnd)），以块原文 block.text 为准 */
  charStart: number
  charEnd: number
  quoteSelector: QuoteSelector
}

export interface WorkLocation { blockId: string; charStart: number; charEnd: number }

export interface Location {
  book: BookLocation
  work?: WorkLocation
}

// ---------------------------------------------------------------- basis
export interface PackBasis {
  packId: string
  packVersion: string
  entryId: string
  refText: string
  /** M-K2 / M-K2N / M-K3 必填（ISO 日期或可比较日期串）；M-K1 / M-K4 为 null */
  effectiveFrom: string | null
  packBuiltAt: string
  supersedes?: string | null
}

export interface Basis {
  ruleId?: string
  lexiconEntry?: string
  ledgerRef?: string
  pack?: PackBasis
  secondAnchor?: { blockId: string; exact: string }
}

export interface Evidence { claim: string; support: string }

export interface SuggestedEdit {
  kind: 'replace' | 'insert' | 'delete'
  text: string
  note?: string
}

export interface SourceInfo {
  passes?: number
  agreed?: number
  /** D-117：窗口级独立审读路数（不含通道候选 / 无 path 候选）——≥3 路升级还须 ≥2 路窗口级 */
  windowPasses?: number
  debate?: 'upheld' | 'rejected' | 'unadjudicated'
  channel?: string
}

// ---------------------------------------------------------------- comment
export interface ReviewComment {
  commentId: string
  origin: Origin
  lane: Lane
  triage: Triage
  severity: Severity
  category: string
  confidence: Confidence
  summary: string
  bodyMarkdown: string
  location: Location
  evidence: Evidence[]
  basis: Basis
  /** A/B 类才有替换文本；C 类 / risk 为 null */
  suggestedEdit: SuggestedEdit | null
  /** C 类专用一句话修改方向 */
  advice?: string | null
  actionPolicy: ActionPolicy
  /** 仅 actionPolicy=confirm 的条目必填；其它可省略 */
  confirmState?: ConfirmState
  /** 仅 review.effective.json 派生；快照中为 open（risk 不适用） */
  editorState: EditorState
  severityOverride?: Severity | null
  severityOverrideReason?: string | null
  /** 面向作者的说明，MINOR 及以上必填（≤120 字、无内部术语） */
  authorNote?: string | null
  relatedCommentIds?: string[]
  source?: SourceInfo
  /** rule_k 禁用词合理引用行（初始 triage=hint）的标记 */
  ruleTag?: string
}

// ---------------------------------------------------------------- document
export interface Verdict {
  level: VerdictLevel
  confidence: VerdictConfidence
  basis: { commentId: string; note: string }[]
}

export interface ReviewDocument {
  schemaVersion: string
  bookId: string
  bookTitle: string
  /** 基准日（YYYY-MM-DD） */
  asOf: string
  /** 时政包构建日；无时政包为 null */
  dataAsOf: string | null
  staleAtReview: boolean
  asOfStale: boolean
  verdict: Verdict
  comments: ReviewComment[]
  stats: ReviewStats
  /** v2.2 exhaustive 运行元数据（旧模式缺省；只增加，不改变旧字段语义） */
  run?: {
    mode: 'standard' | 'exhaustive'
    budget: { mode: 'cap' | 'unbounded'; hardCap: number | null; billing: string }
    rounds?: number
  }
  /** v2.2 exhaustive 候选账摘要（全量明细在 outDir/exhaustive/*.jsonl；不把巨大 raw 塞进 review.json） */
  exhaustive?: {
    rounds: number
    rawCandidates: number
    rejectedCandidates: number
    unanchoredCandidates: number
    unknowns: number
    chunks: number
    /** v2.2 §4.4：LLM 语义反问计数（每轮每窗 5 问） */
    probe?: { probes: number; confirmedNoIssue: number; unknowns: number; failed: number }
  }
}

export interface ReviewStats {
  total: number
  byTriage: Record<Triage, number>
  bySeverity: Record<Severity, number>
  byPolicy: Record<ActionPolicy, number>
}

/** review.effective.json = 快照 + actions.jsonl 重放结果 */
export interface EffectiveDocument extends ReviewDocument {
  effectiveOf: string
  appliedActions: number
  seen?: Record<string, boolean>
  unconfirmedLongtail?: number
  addedByActions?: Record<string, number>
}

// ---------------------------------------------------------------- actions
export type ActionKind = 'adopt' | 'dismiss' | 'edit' | 'batch_adopt' | 'undo' | 'override_severity' | 'seen' | 'mark_needs_fix'

export interface EditAnchor { blockId: string; charStart: number; charEnd: number; quoteSelector: QuoteSelector }
export interface EditSide { blockId: string; charStart: number; charEnd: number; text: string }

export interface ActionRecord {
  actionId: string
  seq: number
  commentId?: string
  action: ActionKind
  actor: string
  at: string
  batchId?: string
  anchor?: EditAnchor
  before?: EditSide | null
  after?: EditSide | null
  offsetsAfter?: Record<string, WorkLocation>
  targetActionId?: string
  reason?: string
  severityOverride?: Severity
  basisRef?: string
  source: 'ui' | 'cli'
}

// ---------------------------------------------------------------- bookmap
export type BlockType =
  | 'heading' | 'paragraph' | 'table' | 'figure_caption' | 'footnote'
  | 'reference' | 'header' | 'footer' | 'comment' | 'quote' | 'classic' | 'code'

export interface BookBlock {
  blockId: string
  chapterId: string
  type: BlockType
  text: string
  /** 在整本书全文中的起始偏移（仅用于统计/排序，定位一律用 blockId + 块内偏移） */
  bookStart: number
  bookEnd: number
  headingLevel?: number
  /** docx 写回定位：原始段落索引（0 起），非 docx 来源为 undefined */
  docxParagraph?: number
  /** 受保护 / 默认排除（引文块、古籍原文、代码块、文本框、域代码、已有修订区） */
  excluded?: 'quote' | 'classic' | 'code' | 'textbox' | 'field' | 'revision'
}

export interface Chapter { chapterId: string; title: string; blockIds: string[]; charCount: number }

export interface BookMap {
  schemaVersion: string
  source: 'docx' | 'doc' | 'epub' | 'pdf' | 'md' | 'txt' | 'tex'
  sourcePath: string
  sourceSha256: string
  bookId: string
  title: string
  chapters: Chapter[]
  blocks: BookBlock[]
  notes: string[]
}

// ---------------------------------------------------------------- model candidates (agents → fuse)
/** 未裁决的模型候选（agents 层产出，fuse 层裁决）。 */
export interface ModelCandidate {
  /** 来源路径：'window:ch01-w01:verifier#1' | 'window:ch01-w01:debate' | 'window:ch01-w01:completeness' | 'window:ch01-w01:proof' | 'channel:C1' | ... */
  path: string
  /** 逐字引文（必须经 anchors.resolveQuote 回定位成功才进 fuse） */
  quote: string
  /** 回定位后的块与偏移（未回定位成功前可缺省） */
  blockId?: string
  charStart?: number
  charEnd?: number
  summary: string
  bodyMarkdown: string
  category: string
  suggestedTriage: 'error' | 'suspected' | 'hint' | 'risk'
  suggestedSeverity: Severity
  confidence: Confidence
  evidence: Evidence[]
  suggestedEdit?: SuggestedEdit | null
  advice?: string | null
  authorNote?: string | null
  relatedCommentIds?: string[]
  /** proof 候选类型：typo | collocation | punct_ctx | concept | cite_suspect；以及 claim_suspect */
  candidateType?: string
  /** 辩论结果（仅 debate 合并后候选带） */
  debate?: 'upheld' | 'rejected' | 'unadjudicated'
  /** 是否有至少一路可复现证据（机械可复现） */
  reproducibleEvidence?: boolean
  /** PROOF_BOOK 的 confidence（0..1） */
  score?: number
  /** 原始任务/通道标识 */
  channel?: string
  /** 依据（可选，来自模型给出的规则/词表/台账引用） */
  basis?: Basis
  /** 候选的 ruleTag（如禁止词合理引用） */
  ruleTag?: string
  /** v2.2 exhaustive：独立轮次（1/2）；旧模式缺省 */
  round?: 1 | 2
  /** v2.2 exhaustive：通道正/逆方向（旧模式） */
  direction?: '正序' | '逆序'
}

// ---------------------------------------------------------------- v2.0 Phase 2 单编辑工作流状态机 / 双交付物
// 依据 docs/plan/bookreview_v2_upgrade_plan.md §3.5：**不引入多角色三审三校行政审批/签批流**，
// 100% 聚焦单个责任编辑对整部书稿的审查。workflow-state.json 只锁 format/fix 顺序与返稿 recheck。
/** 工作流阶段（单编辑直线流程：上传→审读→改稿→导出→返稿复核） */
export type ReviewStage = 'upload' | 'review' | 'fix' | 'format' | 'export' | 'recheck'
/** 返稿重跑（recheck）请求：对作者返稿后的稿件重新执行审读，产出增量意见（R2-02，省 70%+ 调用） */
export interface RecheckRequest {
  /** 上次导出（退改清单）的产物快照 hash */
  fromExportSha?: string
  /** 重新审读的范围：all 或指定 chapterIds */
  scope: 'all' | 'chapters'
  chapterIds?: string[]
  /** 仅检新增/改动（增量）或全量 */
  mode: 'incremental' | 'full'
  /** 未改项豁免须填理由（R2-02） */
  reason?: string
}
/** 工作流状态（写入 workflow-state.json，OutLayout 键 workflowState）——锁死 format 必须在 fix 之后 */
export interface WorkflowState {
  bookId: string
  currentStage: ReviewStage
  /** 已完成阶段（顺序即执行序） */
  completed: ReviewStage[]
  /** 是否已执行 fix（format 前置硬门：format 只能在 fix 之后） */
  fixDone: boolean
  /** 是否已执行 format（默认关闭） */
  formatDone: boolean
  /** 返稿复核登记（recheck） */
  rechecks: RecheckRequest[]
  /** 内交付物 / 外交付物的生成记录 */
  deliveries: { internal?: DeliveryBundle; external?: DeliveryBundle }
  updatedAt: string
  version: number
}
/** 交付物束（内外双交付物） */
export interface DeliveryBundle {
  kind: 'internal' | 'external'
  generatedAt: string
  /** 相对 out 目录的产物文件清单 */
  artifacts: string[]
  /** 该交付物是否包含内部信息（内交付含审计/错误明细，外交付只含对外稿） */
  includesInternal: boolean
  sha256?: string
}
