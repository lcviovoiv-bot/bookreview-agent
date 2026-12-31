/**
 * src/fuse/index.ts —— 融合裁决层 barrel（B4-01）。
 *
 * 对外唯一入口：
 *   `arbitrate(input: FuseInput): FuseOutput`
 *     FuseInput  = { bm, mechanical, kb?, kbRisk?, candidates, asOf, dataAsOf?, staleAtReview?, asOfStale?,
 *                    citationAudit?, coverage?, bookTitle?, bookId?, unanchored? }
 *     FuseOutput = { doc: ReviewDocument; disagreement: DisagreementRecord[]; unanchored: ModelCandidate[] }
 *
 * 也导出定级表 / 调级 / Verdict / stats / 矩阵常量 / 聚类辅助（供 store、report、audit、测试复用）。
 */
export { arbitrate, buildAuthorNote, isPlaceholderEditText } from './arbitrate.ts'
export type { AuthorNoteSource } from './arbitrate.ts'
export type { DisagreementRecord, FuseInput, FuseOutput } from './types.ts'
export {
  MATRIX,
  LONGTAIL_TYPES,
  HINT_LEGIT_QUOTE_TAG,
  REF_LLM_TAG,
  DEFINITION_ADVICE_TAG,
  GBT7714_HARD_TAG,
  severityRank,
  strongerSeverity,
  weakerSeverity,
  clampMaxSeverity,
  isSeverityValue,
  isConfidenceValue,
  isLongtailCandidate,
  isLongtailComment,
  isHintLegitQuote,
  matrixRow,
} from './matrix.ts'
export type { MatrixRow, MatrixRowId, LongtailType } from './matrix.ts'
export { clusterByAnchor, spansOverlap, spansEqual, clusterRange } from './cluster.ts'
export type { AnchorSpan, AnchorCluster } from './cluster.ts'
export {
  defaultConfirmSeverity,
  canOverrideSeverity,
  computeVerdict,
  computeStats,
  isUnprocessedError,
  isDefinitionAdvice,
  DEFINITION_RULE_TAGS,
} from './triage.ts'
export type { OverrideCheck } from './triage.ts'
