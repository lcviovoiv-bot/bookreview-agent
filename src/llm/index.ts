/**
 * src/llm/index.ts —— llm 层统一出口（B0-01）。
 * 别的模块只从这里 import：LlmClient / chatJson / extractJson / repairJson / 续写工具 / doctor / LlmOptions…
 */
export { LlmClient, chatOnce, pickChoice, isResponseFormatError, isAuthError, DEFAULT_TIMEOUT_MS, DEFAULT_MAX_RETRIES, DEFAULT_RETRY_DELAY_MS, PrefixCacheTracker, prefixFirstMessages } from './client.ts'
export type { ChatOpts, ChatJsonOpts, ChatRoleOpts, ChatJsonRoleOpts, PrefixCacheStats } from './client.ts'
export type { LlmOptions, ChatMessage, ChatResult, ChatUsage, LlmStats } from './types.ts'
export { ModelRouter, MODEL_ROLES, defaultModelRouter, normalizeModelRole } from './router.ts'
export type { ModelRole, ModelEffort, RoleConfig, ModelRouterOptions } from './router.ts'
export { extractJson, repairJson, parseJsonLoose, jsonCandidates, stripFences } from './json-repair.ts'
export { CONTINUE_MAX, CONTINUE_TAIL_CHARS, CONTINUE_MIN_OVERLAP, CONTINUE_MEANINGFUL_MIN_LEN, tailOf, overlapLength, isMeaningfulOverlap, spliceContinue, buildContinueMessages } from './continue.ts'
export { runDoctor, Doctor, detectSource, numberFromError } from './doctor.ts'
export type { DoctorOpts } from './doctor.ts'
export {
  RUNTIME_FILE, RUNTIME_DEFAULTS, readRuntime, writeRuntime, normalizeRuntime, runtimePath,
  defaultRuntime, defaultContextBudget,
} from '../config/runtime.ts'
export type { RuntimeInfo, RuntimeSource, Arm, Precision, ContextBudget, ContextBudgetCut } from '../config/runtime.ts'
