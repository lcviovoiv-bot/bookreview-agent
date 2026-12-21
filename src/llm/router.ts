/**
 * src/llm/router.ts —— v2.0 Phase 1 五角色 ModelRouter（零依赖）。
 *
 * 任务口径（task-53）：五个**任务角色槽位** EXTRACT / VERIFIER / DEBATE / PROOF / CHANNEL；
 * 每槽位可配 model / temperature / effort；默认全部复用构造时同一个 dsapi 端点与模型
 * （模式 A「本地单端点」），不引入任何外部服务。
 *
 * 与 v2.0 §3.2 五个认知角色的对应关系（cognitiveRole 只是标注，不改变本文件的最小调度口径）：
 *   EXTRACT  → readonly_sanitizer （采编源 /脏题录抽取，temp 0）
 *   VERIFIER → parallel_worker    （四路正交透镜，同一端点多套 prompt）
 *   DEBATE   → planner_reviewer   （终裁，temp 0）
 *   PROOF    → fast_router        （PROOF_BOOK 候选，temp 0.3）
 *   CHANNEL  → orchestrator_merger（C1..C9 全书通道，temp 0）
 *
 * 本模块只保存配置，不发起 HTTP；实际请求由 LlmClient.chatForRole/chatJsonForRole 消费。
 * 兼容约束：LlmClient.chat / chatJson 原签名与行为完全不变（v1.7 调用账不漂移）。
 */
import { PROFILE } from '../config/constants.ts'

export const MODEL_ROLES = ['EXTRACT', 'VERIFIER', 'DEBATE', 'PROOF', 'CHANNEL'] as const
export type ModelRole = (typeof MODEL_ROLES)[number]

/** 推理深度档位：仅作为请求体 `reasoning_effort` 透传；端点不支持时由上层 doctor 降级。 */
export type ModelEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | string

export interface RoleConfig {
  /** 该角色使用的模型名；默认与 LlmClient 构造时的 model 一致（单端点零障碍）。 */
  model: string
  /** 采样温度；默认沿用 v1.7 PROFILE（VERIFIER 0.7 / PROOF 0.3 / 其余 0）。 */
  temperature: number
  /** 推理档位；v2.0 模式 A 只作为元数据，端点拒绝时由 doctor/客户端降级。 */
  effort?: ModelEffort
  /** v2.0 §3.2 认知角色标注（不改变调度行为）。 */
  cognitiveRole: string
}

export interface ModelRouterOptions {
  /** 默认模型；LlmClient 会传入自己的 opts.model。 */
  model?: string
  /** 逐角色覆盖（只覆盖给出的字段）。 */
  roles?: Partial<Record<ModelRole, Partial<RoleConfig>>>
}

const DEFAULTS: Record<ModelRole, Omit<RoleConfig, 'model'>> = {
  EXTRACT: { temperature: 0, effort: 'low', cognitiveRole: 'readonly_sanitizer' },
  VERIFIER: { temperature: PROFILE.verifierTemperature, effort: 'medium', cognitiveRole: 'parallel_worker' },
  DEBATE: { temperature: PROFILE.debateTemperature, effort: 'high', cognitiveRole: 'planner_reviewer' },
  PROOF: { temperature: PROFILE.proofTemperature, effort: 'medium', cognitiveRole: 'fast_router' },
  CHANNEL: { temperature: 0, effort: 'medium', cognitiveRole: 'orchestrator_merger' },
}

function isRole(v: unknown): v is ModelRole {
  return typeof v === 'string' && (MODEL_ROLES as readonly string[]).includes(v)
}

/** 归一化角色名：接受大小写与连字符/下划线变体（如 'parallel_worker' → VERIFIER）。 */
export function normalizeModelRole(v: unknown): ModelRole | null {
  if (isRole(v)) return v
  if (typeof v !== 'string') return null
  const s = v.trim().toUpperCase().replace(/[\s-]+/g, '_')
  if (isRole(s)) return s
  const aliases: Record<string, ModelRole> = {
    READONLY_SANITIZER: 'EXTRACT', PARSE_REF: 'EXTRACT', EXTRACTION: 'EXTRACT',
    PARALLEL_WORKER: 'VERIFIER', LENS: 'VERIFIER', VERIFY: 'VERIFIER',
    PLANNER_REVIEWER: 'DEBATE', ARBITER: 'DEBATE',
    FAST_ROUTER: 'PROOF', PROOF_BOOK: 'PROOF',
    ORCHESTRATOR_MERGER: 'CHANNEL', CHANNELS: 'CHANNEL',
  }
  return aliases[s] ?? null
}

export class ModelRouter {
  private readonly defaultModel: string
  private readonly overrides: Partial<Record<ModelRole, Partial<RoleConfig>>>

  constructor(opts: ModelRouterOptions = {}) {
    this.defaultModel = typeof opts.model === 'string' && opts.model !== '' ? opts.model : 'mock'
    this.overrides = { ...(opts.roles ?? {}) }
  }

  /** 某角色的完整配置（含默认模型 + 逐角色覆盖）。 */
  config(role: ModelRole): RoleConfig {
    const base = DEFAULTS[role]
    const ov = this.overrides[role] ?? {}
    return {
      model: typeof ov.model === 'string' && ov.model !== '' ? ov.model : this.defaultModel,
      temperature: typeof ov.temperature === 'number' && Number.isFinite(ov.temperature) ? ov.temperature : base.temperature,
      ...(ov.effort !== undefined ? { effort: ov.effort } : base.effort !== undefined ? { effort: base.effort } : {}),
      cognitiveRole: typeof ov.cognitiveRole === 'string' && ov.cognitiveRole !== '' ? ov.cognitiveRole : base.cognitiveRole,
    }
  }

  /** 所有角色配置（顺序 = MODEL_ROLES），便于 doctor / 测试核对。 */
  all(): Record<ModelRole, RoleConfig> {
    return Object.fromEntries(MODEL_ROLES.map((r) => [r, this.config(r)])) as Record<ModelRole, RoleConfig>
  }
}

/** 默认 router（模式 A：单 dsapi、单模型；仅温度/推理档位按角色分层）。 */
export function defaultModelRouter(model = 'mock'): ModelRouter {
  return new ModelRouter({ model })
}
