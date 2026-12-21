/**
 * src/fuse/verdict.ts —— 兼容入口（WBS B4-01 的 `fuse/verdict.ts` 文件名）。
 *
 * 实现全部在 `src/fuse/triage.ts`（定级表 / 调级 / Verdict / stats 同一文件）；
 * 本文件只做再导出，便于按 WBS / CONTRACTS 的旧路径 `import { computeVerdict, defaultConfirmSeverity,
 * canOverrideSeverity } from '../fuse/verdict.ts'` 引用（store/effective.ts 的 D-014 注入点提到该路径）。
 */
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
