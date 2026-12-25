/**
 * src/llm/types.ts —— llm 层共享类型（CONTRACTS §5 的 TS 类型真源）。
 * 契约签名（CONTRACTS §5）：
 *   LlmOptions, ChatMessage, ChatResult, LlmStats
 * 追加（只增）：LlmStats = LlmClient['stats'] 的具名类型。
 */

export interface LlmOptions {
  baseUrl: string
  model: string
  apiKey?: string
  /** 单次 HTTP 请求超时（ms），默认 180_000（client.ts 的 DEFAULT_TIMEOUT_MS） */
  timeoutMs?: number
  /** 超时 / 网络错误 / 429 / 5xx 的重试次数（不含首次请求），默认 2 */
  maxRetries?: number
  /** 可注入的 fetch（测试 / 代理用）；默认 globalThis.fetch */
  fetchImpl?: typeof fetch
  /** 追加可选：HTTP 级重试的退避基数（ms），第 n 次退避 = base * 2^(n-1)；默认 400 */
  retryDelayMs?: number
  /** 追加可选：chatJson 解析失败后的重跑次数（默认 2，共 3 次尝试） */
  jsonReruns?: number
  /**
   * 追加可选（rev-cli #5）：运行期 doctor 探到的 reasoning_effort 档位（`runtime.reasoningEffort`）。
   *  - 显式 `null` → 端点不接受 reasoning_effort → chatForRole/chatJsonForRole **不发** effort 字段
   *    （此前 roleConfig 的 DEFAULTS 里 effort 恒有值 → 每次 doc 探到 null 也照样发 → 首次必 400 多花一次）；
   *  - 缺省 / string → 沿用 router 的 per-role 默认 effort（现状不变）。
   */
  reasoningEffort?: string | null
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface ChatUsage {
  promptTokens?: number
  completionTokens?: number
}

export interface ChatResult {
  content: string
  reasoningContent?: string
  finishReason?: string
  usage?: ChatUsage
  /** 本次 chat 实际发出的 HTTP 请求数（含重试 / 续写） */
  calls: number
  /** 本次 chat 的续写次数（0..4） */
  continued: number
  /**
   * 追加可选（rev-b0-01b D-1）：true = 输出被判为「被长度截断而不完整」——
   * finish_reason 仍为 'length'（续写 4 次仍截断），或 length 截断后后续续写轮没带来任何新内容
   * （空串 / 只复述已有内容）。此时 chatJson 不接受 repairJson 补出来的半截对象。
   */
  truncated?: boolean
}

export interface LlmStats {
  /** 真实发出的 HTTP 请求数——**拿到 Response 才 +1**（含重试 / 续写 / 探测）。连接被拒 / 超时 / DNS 失败不计。 */
  calls: number
  /** 重试次数（超时 / 网络错误 / 5xx / 429；不含 json 模式降级与续写） */
  retries: number
  /** 重跑次数（json 解析失败后的重试；不含续写） */
  reruns: number
  /**
   * 未发出 HTTP 的失败次数（连接被拒 / 超时 / DNS 失败 / abort）。
   * 与 `calls` 分开记（rev-b0-01c 缺陷 1）：原先在 `fetchImpl` 之前就 `calls++`，
   * 端点不可达也会让 `audit.json.realHttpCalls` 虚高。
   */
  failed: number
}
