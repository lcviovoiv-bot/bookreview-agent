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
  source: 'docx' | 'epub' | 'pdf' | 'md' | 'txt'
  sourcePath: string
  sourceSha256: string
  bookId: string
  title: string
  chapters: Chapter[]
  blocks: BookBlock[]
  notes: string[]
}
