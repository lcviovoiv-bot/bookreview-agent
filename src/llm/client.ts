/**
 * src/llm/client.ts —— OpenAI 兼容 LLM 客户端（零依赖；CONTRACTS §5）。
 *
 * 契约（docs/CONTRACTS.md §5）：
 *   class LlmClient {
 *     constructor(opts: LlmOptions)
 *     chat(messages, o?: { temperature?, json?, maxTokens? }): Promise<ChatResult>
 *     chatJson<T>(messages, o?: { temperature? }): Promise<{ value: T; result: ChatResult }>
 *     readonly stats: { calls: number; retries: number; reruns: number }
 *   }
 *
 * 行为口径：
 *  - URL 白名单：只允许 http(s)，且主机（hostname:port）必须等于构造时 baseUrl 的主机；
 *    其它 URL 一律抛 BrError('LLM_URL_REJECTED')。chat 的 o.url（可选，绝对 URL 或 / 开头路径）也过同一道校验。
 *  - json 模式：body 带 `response_format: { type: 'json_object' }`；端点回 400 **且响应体像 response_format 相关**
 *    （见 isResponseFormatError）→ 去掉 response_format 重试，并在本 client 上记住「不支持 json 模式」（后续请求不再发），
 *    本次重试记 stats.retries。其它 400（如 context_length_exceeded）不降级，直接抛 LLM_HTTP。
 *  - chatJson：先严格 extractJson（围栏 / 前后废话剥离）；失败走 repairJson；仍失败 → 同一请求重跑，
 *    最多 2 次（共 3 次尝试），每次重跑记 stats.reruns（并发一条纠偏 user 消息）。
 *    只接受顶层为对象或数组的解析结果（拒绝纯文本误抽）；finish_reason 仍为 'length'（续写已达上限 4 次）时
 *    输出不完整，一律不接受（含 repairJson 的半截对象）→ 走重跑 / 最终抛 LLM_JSON_INVALID。
 *  - finish_reason === 'length' → 续写拼接：把已产出内容作为 assistant 消息回传 + 带末尾 300 字的续写指令，
 *    最多 4 次（continue.ts 的 CONTINUE_MAX），spliceContinue 做重合去重（含「重头重说」判定）。续写计入 calls，不计 retries。
 *  - 重定向：fetch 一律 `redirect: 'manual'`，3xx 一律抛 BrError('LLM_HTTP')，不跟随、不对 Location 再发请求。
 *  - 超时（AbortController）/ 网络错误 / 429 / 5xx → 重试 maxRetries 次（默认 2），指数退避（retryDelayMs 起）；
 *    每次重试记 stats.retries。其它 4xx 直接抛 BrError('LLM_HTTP')。
 *  - **401 / 403 → BrError('LLM_AUTH')，不重试**：凭证失效重试不会变好；专用错误码让上层立刻中止整轮
 *    （`isAuthError`），而不是把剩余窗口 / 通道逐个降级耗完。
 *  - stats.calls 每次真实 HTTP 请求 +1（含重试、续写、json 降级）；stats.retries = HTTP 级重试；stats.reruns = json 重跑。
 *  - 确定性：不带随机数；不写日志到 stdout（warn 走 logger → stderr）。
 */
import { createHash } from 'node:crypto'

import { BrError, errMsg } from '../util/errors.ts'
import { logger } from '../util/logger.ts'
import { stripUrlCredentials } from '../util/url.ts'
import type { ChatMessage, ChatResult, ChatUsage, LlmOptions, LlmStats } from './types.ts'
import { CONTINUE_MAX, buildContinueMessages, spliceContinue } from './continue.ts'
import { extractJson, repairJson } from './json-repair.ts'
import { ModelRouter, normalizeModelRole } from './router.ts'
import type { ModelRole, RoleConfig } from './router.ts'

export type { ChatMessage, ChatResult, ChatUsage, LlmOptions, LlmStats }

export const DEFAULT_TIMEOUT_MS = 180_000
export const DEFAULT_MAX_RETRIES = 2
export const DEFAULT_RETRY_DELAY_MS = 400

export interface ChatOpts {
  temperature?: number
  json?: boolean
  maxTokens?: number
  /** 可选：绝对 URL 或 / 开头路径（仍受主机白名单约束）；缺省 = {baseUrl}/chat/completions */
  url?: string
  /** v2.0：显式模型覆盖（role 入口会自动设置；直接 chat 不传时行为不变）。 */
  model?: string
  /** v2.0：推理档位（role 入口会自动设置；直接 chat 不传时行为不变）。 */
  effort?: string
}

export interface ChatJsonOpts {
  temperature?: number
  maxTokens?: number
  url?: string
  /** v2.0：显式模型覆盖（role 入口会自动设置）。 */
  model?: string
  /** v2.0：推理档位（role 入口会自动设置）。 */
  effort?: string
}

/** v2.0 Phase 1：按角色选择配置的可选入口；不传 role 时完全走 v1.7 行为。 */
export interface ChatRoleOpts extends ChatOpts {
  role?: ModelRole | string
  /** 显式覆盖角色的温度（高于 router 配置）。 */
  temperature?: number
}

export interface ChatJsonRoleOpts extends ChatJsonOpts {
  role?: ModelRole | string
  temperature?: number
}

function stripTrailingSlash(s: string): string {
  return s.replace(/\/+$/, '')
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599)
}

/**
 * 错误是否「凭证失效 / 无权访问」（LLM_AUTH）。
 * 上层用它决定**立刻中止整轮**（不再逐窗 / 逐通道重试），而不是把它当普通失败降级。
 */
export function isAuthError(e: unknown): boolean {
  // 鸭子类型而非 instanceof：错误可能跨模块边界（cli.ts 用 pathToFileURL 动态 import），
  // instanceof 在跨 realm / 重复实例下会漏判；code 是稳定契约。
  if (!e || typeof e !== 'object') return false
  return (e as { code?: unknown }).code === 'LLM_AUTH'
}

/**
 * 400 响应体是否「像 response_format / json 模式相关」的报错。
 * 只有这类 400 才触发「去掉 response_format 重试 + 粘性关闭 json 模式」；其它 400（如 context_length_exceeded）不降级。
 */
export function isResponseFormatError(text: string): boolean {
  const t = (text ?? '').toLowerCase()
  if (t === '') return false
  // 1) 直接点到 response_format；json_object / json mode / json schema 须与「不支持 / 未知 / 非法」同现
  //    （D-117 F-16：旧正则把任意 400 里的 "json object" 都当 response_format 问题 → 粘性关闭 JSON 模式。
  //     如 "maximum context length ... expected a json object"、"request body is a json_object but invalid" 不应命中。）
  if (/response[_\s-]?format/.test(t)) return true
  if (/no\s+json[\s_-]?mode|without\s+json[\s_-]?mode/.test(t)) return true
  // r2 #6：否定词表补全（doesn't support / isn't supported / unavailable / not enabled / disabled），并认 json output mode
  if (/json[\s_-]+(?:output[\s_-]+)?(?:object|mode|schema)/.test(t)
    && /(?:not\s+supported|does\s+not\s+support|doesn'?t\s+support|isn'?t\s+supported|unsupported|unknown|unrecognized|not\s+allowed|not\s+available|unavailable|not\s+enabled|disabled)/.test(t)) return true
  // 2) 「未知/非法参数」类：字段名必须紧跟 response_format / json_object 一类
  //    （`Invalid parameter: temperature ...`、`Unrecognized request argument supplied: reasoning_effort` 等不命中）
  if (/(?:unknown|unrecognized|unexpected|extra|invalid|unsupported|not\s+supported)\s+(?:request\s+)?(?:parameter|argument|field|key|option|property)\s*[:=]?\s*["'`]?(?:response[_\s-]?format|json[_\s-]?(?:object|mode|schema)|responseformat)/.test(t)) return true
  return false
}

export function isReasoningEffortError(text: string): boolean {
  const t = (text ?? '').toLowerCase()
  if (t === '') return false
  return /reasoning[_\s-]?effort/.test(t)
}

/** 顶层须为对象或数组（JSON 容器），拒绝纯文本误抽出来的标量。 */
function isJsonContainer(v: unknown): v is Record<string, unknown> | unknown[] {
  return typeof v === 'object' && v !== null
}

interface RawReply { status: number; text: string }

interface ChoiceResult {
  content: string
  reasoningContent?: string
  finishReason?: string
  usage?: ChatUsage
}

/** 从 /chat/completions 响应体里取 choices[0] 的消息。宽容兼容 OpenAI 变体（content 为分段数组等）。 */
export function pickChoice(json: unknown): ChoiceResult | null {
  if (!json || typeof json !== 'object') return null
  const choices = (json as { choices?: unknown }).choices
  if (!Array.isArray(choices) || choices.length === 0) return null
  const c0 = choices[0] as Record<string, unknown>
  const msg = (c0.message ?? {}) as Record<string, unknown>
  let content = ''
  const raw = msg.content
  if (typeof raw === 'string') content = raw
  else if (Array.isArray(raw)) {
    for (const part of raw) {
      if (typeof part === 'string') content += part
      else if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') content += (part as { text: string }).text
    }
  }
  const reasoningContent = typeof msg.reasoning_content === 'string' ? msg.reasoning_content
    : typeof msg.reasoning === 'string' ? msg.reasoning : undefined
  const finishReason = typeof c0.finish_reason === 'string' ? c0.finish_reason : undefined
  const u = (json as { usage?: unknown }).usage
  let usage: ChatUsage | undefined
  if (u && typeof u === 'object') {
    const ur = u as Record<string, unknown>
    usage = {
      promptTokens: typeof ur.prompt_tokens === 'number' ? ur.prompt_tokens : undefined,
      completionTokens: typeof ur.completion_tokens === 'number' ? ur.completion_tokens : undefined,
    }
    if (usage.promptTokens === undefined && usage.completionTokens === undefined) usage = undefined
  }
  return { content, reasoningContent, finishReason, usage }
}

/**
 * v2.0 Prefix-First（§3.2.1）：KV-Cache / Prefix Cache 命中率的**本地可度量代理**。
 *
 * 口径（纯本地、确定性、无需端点回报 usage）：
 *   一次逻辑调用的「缓存前缀」= 该次 messages 里 **system 段 + shared 段**（跨调用稳定的部分）。
 *   按 (system, shared) 的 sha256 归组：同一前缀的第 1 次调用必须完整 Prefill（记 uniquePrefixBytes），
 *   之后的每次调用其前缀字节全部可复用（记 reusablePrefixBytes）。
 *   reuseRatio = reusablePrefixBytes / (uniquePrefixBytes + reusablePrefixBytes)
 *              = 重复 Prefill 字节中被缓存消除的比例（0..1；单次调用无复用 → 0）。
 *
 * 注意：这是「**结构上可命中**」的口径（Prefix-First 接线后前缀逐字节一致 → 本地 vLLM/SGLang/DeepSeek
 * 的 RadixAttention / 显式 Context Caching 必然命中）。它是可门禁验证的确定性指标，
 * 不等价于端点实际回报的 cached_tokens（真机另由 promptTokens 实测）。
 */
export interface PrefixCacheStats {
  /** 统计过的逻辑调用数（三段式消息的调用才计入） */
  calls: number
  /** 其中带非空 shared 段的调用数 */
  sharedCalls: number
  /** 首次出现、必须完整 Prefill 的前缀字节数（system+shared，去重） */
  uniquePrefixBytes: number
  /** 重复出现、**可被 KV-Cache 复用**的前缀字节数 */
  reusablePrefixBytes: number
  /** 所有调用的前缀字节数总和（= unique + reusable） */
  totalPrefixBytes: number
  /** reusable / total（0..1；total=0 → 0）。Phase 1 验收「KV-Cache 命中 ≥80%」即此值 */
  reuseRatio: number
  /** 出现过的不同前缀（system+shared 组合）个数 */
  distinctPrefixes: number
}

/** 追踪器：按前缀内容分组累计。零依赖、纯内存、无随机、无时钟。 */
export class PrefixCacheTracker {
  private readonly seen = new Set<string>()
  private readonly s: PrefixCacheStats = {
    calls: 0, sharedCalls: 0, uniquePrefixBytes: 0, reusablePrefixBytes: 0,
    totalPrefixBytes: 0, reuseRatio: 0, distinctPrefixes: 0,
  }

  /** 记一次逻辑调用；prefix = 该次消息里跨调用稳定的字节（system + shared）。 */
  record(prefix: string, hasShared: boolean): void {
    const bytes = Buffer.byteLength(prefix, 'utf8')
    this.s.calls += 1
    if (hasShared) this.s.sharedCalls += 1
    this.s.totalPrefixBytes += bytes
    const key = createHash('sha256').update(prefix).digest('hex')
    if (this.seen.has(key)) this.s.reusablePrefixBytes += bytes
    else { this.seen.add(key); this.s.uniquePrefixBytes += bytes }
    this.s.distinctPrefixes = this.seen.size
    this.s.reuseRatio = this.s.totalPrefixBytes > 0
      ? Math.round((this.s.reusablePrefixBytes / this.s.totalPrefixBytes) * 10000) / 10000
      : 0
  }

  /** 当前统计快照（副本）。 */
  snapshot(): PrefixCacheStats { return { ...this.s } }

  /** 清零（测试 / 复用 client 跑下一本时）。 */
  reset(): void {
    this.seen.clear()
    this.s.calls = 0; this.s.sharedCalls = 0
    this.s.uniquePrefixBytes = 0; this.s.reusablePrefixBytes = 0
    this.s.totalPrefixBytes = 0; this.s.reuseRatio = 0; this.s.distinctPrefixes = 0
  }
}

/**
 * Prefix-First 三段式 → messages（v2.0 §3.2.1）。
 *
 * `[system, shared?, task?]`：system 恒在（首行 `TASK:` 契约不变，mock-dsapi 逐段行锚定仍认）；
 * shared / task 为空串时省略该条（不塞空消息，省 token）。
 * 返回的 messages 拼起来仍是同一批字节（system+shared+task 的行多重集 = 原整串）。
 */
export function prefixFirstMessages(seg: { system: string; shared: string; task: string }): ChatMessage[] {
  const out: ChatMessage[] = [{ role: 'system', content: seg.system }]
  if (seg.shared !== '') out.push({ role: 'user', content: seg.shared })
  if (seg.task !== '') out.push({ role: 'user', content: seg.task })
  return out
}

export class LlmClient {
  readonly stats: LlmStats = { calls: 0, retries: 0, reruns: 0, failed: 0 }
  /** 端点是否接受 response_format（json 模式）；收到一次 400 后置 false（本 client 粘性记忆）。 */
  jsonModeSupported = true
  reasoningEffortSupported = true
  /**
   * 端点是否已判定凭证失效（收到过一次 401 / 403）。粘性记忆：置 true 后**后续请求直接抛 LLM_AUTH，不再发 HTTP**
   * —— 一轮 review 有上百次调用，凭证失效后继续发只会把调用账耗完并逐窗降级。
   */
  authFailed = false

  private readonly base: URL
  private readonly baseUrl: string
  private readonly model: string
  private readonly apiKey: string | undefined
  private readonly timeoutMs: number
  private readonly maxRetries: number
  private readonly retryDelayMs: number
  private readonly jsonReruns: number
  private readonly fetchImpl: typeof fetch
  /** v2.0 Phase 1：五角色配置；默认全部指向构造时的同一 dsapi/model（单端点零障碍）。 */
  readonly router: ModelRouter
  /**
   * v2.0 Prefix-First：三段式消息的前缀复用统计（KV-Cache 命中可度量）。
   * 由 `chat()` 自动累计：前缀 = messages 里 role==='system' 的内容 + 紧随其后的第一条 user 内容
   * （即 shared 段）；后续 user / assistant 消息（task 段、续写、json 纠偏）不进前缀。
   */
  private readonly prefixTracker = new PrefixCacheTracker()

  /** 前缀复用统计快照（sharedBytes 口径见 PrefixCacheStats）。 */
  get prefixCache(): PrefixCacheStats { return this.prefixTracker.snapshot() }

  /** 清零前缀统计（复用同一 client 跑下一本时）。 */
  resetPrefixCache(): void { this.prefixTracker.reset() }

  /**
   * 从 messages 提取「跨调用稳定前缀」：system 段 + 紧随其后的第一条 user（shared 段）。
   * 只有 messages[0].role==='system'（Prefix-First 三段式）才计入；单条 user 消息的旧式调用
   * 返回 null，不污染统计。
   */
  private static stablePrefixOf(messages: ChatMessage[]): { prefix: string; hasShared: boolean } | null {
    const first = messages[0]
    if (!first || first.role !== 'system') return null
    const second = messages[1]
    const hasShared = messages.length >= 3 && !!second && second.role === 'user' && second.content !== ''
    const prefix = hasShared ? `${first.content}\n${second!.content}` : first.content
    return { prefix, hasShared }
  }

  constructor(opts: LlmOptions) {
    if (!opts || typeof opts.baseUrl !== 'string' || opts.baseUrl.trim() === '') {
      throw new BrError('LLM_BAD_BASE_URL', 'LlmClient: baseUrl 必填')
    }
    // D-117（F-07）：baseUrl 的 userinfo 不透传——Node fetch 会拒绝带 credentials 的 URL；
    // 这里剥掉后再构造请求 URL，认证仍走 Authorization 头。
    const cleanBase = stripUrlCredentials(opts.baseUrl)
    let u: URL
    try { u = new URL(cleanBase) } catch { throw new BrError('LLM_BAD_BASE_URL', `LlmClient: baseUrl 不是合法 URL：${opts.baseUrl}`) }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      throw new BrError('LLM_BAD_BASE_URL', `LlmClient: baseUrl 只允许 http(s)：${opts.baseUrl}`)
    }
    u.username = ''
    u.password = ''
    this.base = u
    this.baseUrl = stripTrailingSlash(cleanBase)
    this.model = opts.model
    this.apiKey = opts.apiKey
    this.timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS
    this.maxRetries = typeof opts.maxRetries === 'number' && opts.maxRetries >= 0 ? Math.floor(opts.maxRetries) : DEFAULT_MAX_RETRIES
    this.retryDelayMs = typeof opts.retryDelayMs === 'number' && opts.retryDelayMs >= 0 ? opts.retryDelayMs : DEFAULT_RETRY_DELAY_MS
    this.jsonReruns = typeof opts.jsonReruns === 'number' && opts.jsonReruns >= 0 ? Math.floor(opts.jsonReruns) : 2
    // rev-cli #5：doctor 探到 reasoningEffort === null → 整客户端不发 effort（否则每次都会 400 一次再降级）
    if (opts.reasoningEffort === null) this.reasoningEffortSupported = false
    const envEffort = (process.env.BOOKREVIEW_REASONING_EFFORT ?? '').trim().toLowerCase()
    if (!process.env.NODE_TEST_CONTEXT && (envEffort === 'null' || envEffort === 'none' || envEffort === 'off' || envEffort === '0')) {
      this.reasoningEffortSupported = false
    }
    const f = opts.fetchImpl ?? globalThis.fetch
    if (typeof f !== 'function') throw new BrError('LLM_NO_FETCH', 'LlmClient: 当前运行时不提供 fetch，且未注入 fetchImpl')
    this.fetchImpl = f
    this.router = new ModelRouter({ model: this.model })
  }

  /** 角色配置（默认同一 dsapi；逐角色 model/temperature/effort 可覆盖）。 */
  roleConfig(role: ModelRole | string): RoleConfig {
    const normalized = normalizeModelRole(role)
    if (!normalized) throw new BrError('LLM_BAD_ROLE', `未知模型角色：${String(role)}`)
    return this.router.config(normalized)
  }

  /** 构造时的配置（只读副本，供 doctor / 调用方检查）。 */
  get config(): { baseUrl: string; model: string; timeoutMs: number; maxRetries: number } {
    return { baseUrl: this.baseUrl, model: this.model, timeoutMs: this.timeoutMs, maxRetries: this.maxRetries }
  }

  /**
   * URL 白名单：只允许 http(s) 且主机（hostname:port）等于构造时 baseUrl 的主机。
   * 相对路径（/ 开头）按 baseUrl 的 origin 解析。其它一律抛 BrError('LLM_URL_REJECTED')。
   */
  guardUrl(input: string | URL): URL {
    const raw = typeof input === 'string' ? input : input.toString()
    let u: URL
    try { u = new URL(raw, this.base) } catch { throw new BrError('LLM_URL_REJECTED', `拒绝访问非法 URL：${raw}`) }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      throw new BrError('LLM_URL_REJECTED', `拒绝访问非 http(s) URL：${raw}`)
    }
    if (u.host !== this.base.host || u.protocol !== this.base.protocol) {
      throw new BrError('LLM_URL_REJECTED', `拒绝访问非配置主机/协议的 URL：${raw}（仅允许 ${this.base.protocol}//${this.base.host}）`)
    }
    if (u.username !== '' || u.password !== '') {
      throw new BrError('LLM_URL_REJECTED', `拒绝带 userinfo 的请求 URL：${raw}`)
    }
    return u
  }

  /** {baseUrl}/chat/completions 的完整 URL（过白名单）。 */
  chatUrl(override?: string): URL {
    if (override !== undefined && override !== '') return this.guardUrl(override)
    // 用 URL 对象拼 pathname（rev-b0-01 #6）：baseUrl 带查询串时不能字符串拼接
    const u = new URL(this.base.href)
    u.pathname = u.pathname.replace(/\/+$/, '') + '/chat/completions'
    u.hash = ''
    return this.guardUrl(u)
  }

  /** 单次 HTTP 请求（带超时 + 计数）。不重试；重试逻辑在 requestChat。 */
  private async postOnce(url: URL, body: unknown): Promise<RawReply> {
    const ac = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; ac.abort() }, this.timeoutMs)
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' }
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`
    // 记账口径（rev-b0-01c 缺陷 1）：
    //   - 拿到 Response      → `calls++`（HTTP 往返完成）
    //   - 超时（abort）      → `calls++`（请求**已发出**，只是没等到响应）
    //   - 网络错误（连接被拒 / DNS 失败 / TLS 握手失败）→ **不计 calls**，记 `failed++`（根本没发出 HTTP）
    // 原先一律在 fetchImpl 之前 `calls++`，端点不可达也会让 `audit.json.realHttpCalls` 虚高。
    let counted = false
    try {
      // redirect:'manual'（rev-b0-01 #1）：不跟随重定向，避免 302/307 绕过主机白名单
      const res = await this.fetchImpl(url.toString(), { method: 'POST', headers, body: JSON.stringify(body), signal: ac.signal, redirect: 'manual' })
      const text = await res.text()
      this.stats.calls++
      counted = true
      return { status: res.status, text }
    } catch (e) {
      if (timedOut) {
        // 超时：请求已发出但未收到响应 → 仍算 1 次真实 HTTP
        this.stats.calls++
        counted = true
        throw new BrError('LLM_TIMEOUT', `LLM 请求超时（${this.timeoutMs}ms）：${url.pathname}`, e)
      }
      throw new BrError('LLM_NETWORK', `LLM 网络错误：${errMsg(e)}`, e)
    } finally {
      clearTimeout(timer)
      if (!counted) this.stats.failed++
    }
  }

  /**
   * 一次逻辑 chat 请求（含 HTTP 级重试与 json 模式 400 降级）。不含续写。
   * 返回的 calls = 本次逻辑请求实际发出的 HTTP 数（已含在 stats.calls 里）。
   */
  private async requestChat(messages: ChatMessage[], opts: { temperature?: number; json: boolean; maxTokens?: number; url?: URL; model?: string; effort?: string }): Promise<ChoiceResult & { calls: number }> {
    // 凭证已失效：不再发 HTTP（省调用账、避免逐窗降级）
    if (this.authFailed) {
      throw new BrError('LLM_AUTH', 'LLM 端点凭证已失效（此前收到 401 / 403），本次请求未发出')
    }
    const url = opts.url ?? this.chatUrl()
    const body: Record<string, unknown> = { model: opts.model ?? this.model, messages, stream: false }
    if (typeof opts.temperature === 'number') body.temperature = opts.temperature
    if (typeof opts.maxTokens === 'number') body.max_tokens = opts.maxTokens
    if (typeof opts.effort === 'string' && opts.effort !== '' && this.reasoningEffortSupported) body.reasoning_effort = opts.effort
    if (opts.json && this.jsonModeSupported) body.response_format = { type: 'json_object' }
    let attempt = 0
    let calls = 0
    for (;;) {
      calls++
      let reply: RawReply
      try {
        reply = await this.postOnce(url, body)
      } catch (e) {
        // 超时 / 网络错误：可重试
        if (attempt < this.maxRetries) {
          attempt++
          this.stats.retries++
          await sleep(this.retryDelayMs * 2 ** (attempt - 1))
          continue
        }
        throw e
      }
      if (reply.status >= 200 && reply.status < 300) {
        let parsed: unknown
        try { parsed = JSON.parse(reply.text) } catch {
          throw new BrError('LLM_BAD_RESPONSE', `LLM 响应不是合法 JSON（HTTP ${reply.status}）：${reply.text.slice(0, 200)}`)
        }
        const choice = pickChoice(parsed)
        if (!choice) throw new BrError('LLM_BAD_RESPONSE', `LLM 响应缺少 choices[0]：${reply.text.slice(0, 200)}`)
        return { ...choice, calls }
      }
      // 401 / 403：凭证失效或无权访问。**不重试**（重试不会变好），并抛专用错误码 LLM_AUTH，
      // 让上层能立刻中止整轮而不是逐窗降级（借鉴 MIT 仓库 lcviovoiv-bot/deepreview 的 AUTH_HOLD：
      // 上游凭证失效时 LRO 仍在跑，判失败会让用户白丢一次长审阅——本仓对应「不把 120 次调用逐窗耗完」）。
      if (reply.status === 401 || reply.status === 403) {
        this.authFailed = true
        throw new BrError('LLM_AUTH', `LLM 端点凭证无效或无权访问（HTTP ${reply.status}）：${reply.text.slice(0, 200)}`)
      }
      // 3xx（重定向）一律当错误：不跟随、不对 Location 再发请求、不重试
      if (reply.status >= 300 && reply.status < 400) {
        throw new BrError('LLM_HTTP', `LLM 端点返回重定向 HTTP ${reply.status}（不跟随；拒绝跳转到其它主机/端口）：${reply.text.slice(0, 160)}`)
      }
      // 400 + 带了 response_format + 报错文本像 response_format 相关 → 去 response_format 重试一次，并记住端点不支持 json 模式
      if (reply.status === 400 && body.response_format !== undefined && isResponseFormatError(reply.text)) {
        delete body.response_format
        this.jsonModeSupported = false
        this.stats.retries++
        logger.warn(`LLM 端点拒绝 response_format（HTTP 400），已降级为普通 JSON 文本模式重试：${reply.text.slice(0, 160)}`)
        continue
      }
      // P0-5：400 + 带了 reasoning_effort + 报错提及 reasoning_effort → 去 reasoning_effort 重试一次，并记住端点不支持
      if (reply.status === 400 && body.reasoning_effort !== undefined && isReasoningEffortError(reply.text)) {
        delete body.reasoning_effort
        this.reasoningEffortSupported = false
        this.stats.retries++
        logger.warn(`LLM 端点拒绝 reasoning_effort（HTTP 400），已自动降级去掉该参数重试：${reply.text.slice(0, 160)}`)
        continue
      }
      if (isRetryableStatus(reply.status) && attempt < this.maxRetries) {
        attempt++
        this.stats.retries++
        await sleep(this.retryDelayMs * 2 ** (attempt - 1))
        continue
      }
      throw new BrError('LLM_HTTP', `LLM HTTP ${reply.status}：${reply.text.slice(0, 300)}`)
    }
  }

  /**
   * chat：一次逻辑对话（含 json 降级、HTTP 重试、length 续写拼接）。
   * 返回 content = 拼接后的全文；calls = 本次发出的 HTTP 请求数；continued = 续写次数（0..4）。
   */
  async chat(messages: ChatMessage[], o: ChatOpts = {}): Promise<ChatResult> {
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new BrError('LLM_BAD_INPUT', 'chat: messages 不能为空')
    }
    // v2.0 Prefix-First：记一次前缀复用统计。口径 = **每次实际重发前缀的 chat 请求**都记一笔
    // （含 chatJson 的 json 重跑、续写轮）——它们同样会把同一前缀再送一遍，也同样命中缓存。
    const sp = LlmClient.stablePrefixOf(messages)
    if (sp) this.prefixTracker.record(sp.prefix, sp.hasShared)
    const url = this.chatUrl(o.url)
    let msgs = messages
    let accumulated = ''
    let continued = 0
    let calls = 0
   let reasoning = ''
   let finishReason: string | undefined
    let truncated = false
   let promptTokens: number | undefined
   let completionTokens: number | undefined
    for (;;) {
      const r = await this.requestChat(msgs, {
        temperature: o.temperature,
        json: o.json === true,
        maxTokens: o.maxTokens,
        url,
        model: o.model,
        effort: o.effort,
      })
      calls += r.calls
      const before = accumulated
      accumulated = continued === 0 ? r.content : spliceContinue(accumulated, r.content)
      const grew = accumulated.length > before.length
      if (r.reasoningContent) reasoning += r.reasoningContent
      finishReason = r.finishReason
      if (r.usage) {
        if (typeof r.usage.promptTokens === 'number') promptTokens = (promptTokens ?? 0) + r.usage.promptTokens
        if (typeof r.usage.completionTokens === 'number') completionTokens = (completionTokens ?? 0) + r.usage.completionTokens
      }
      if (r.finishReason === 'length') {
        truncated = true
        if (continued < CONTINUE_MAX) {
          continued++
          msgs = buildContinueMessages(messages, accumulated, { round: continued, json: o.json === true && this.jsonModeSupported })
          logger.info(`LLM 输出被长度截断（finish_reason=length），续写第 ${continued}/${CONTINUE_MAX} 次`)
          continue
        }
        break
      }
      // rev-b0-01b D-1：上一轮是 length 截断，本轮续写却「没带来新内容」（空串 / 只复述已有内容，
      // spliceContinue 返回 prev）→ 即便本轮回 stop，输出仍不完整：最终 finishReason 保持 'length'。
      if (truncated && !grew) {
        finishReason = 'length'
        break
      }
      if (grew) truncated = false
      break
    }
    const usage: ChatUsage | undefined = promptTokens === undefined && completionTokens === undefined
      ? undefined
      : { promptTokens, completionTokens }
    const out: ChatResult = { content: accumulated, finishReason, usage, calls, continued }
    if (reasoning !== '') out.reasoningContent = reasoning
    if (truncated) out.truncated = true
    return out
  }

  /**
   * chatJson：要求模型输出 JSON。严格抽取（围栏 / 前后废话）→ 失败走 repairJson → 仍失败重跑，
   * 最多重跑 jsonReruns 次（默认 2，共 3 次尝试）；重跑记 stats.reruns。耗尽后抛 BrError('LLM_JSON_INVALID')。
   * 校验：顶层须为对象或数组；finishReason 仍为 'length'（续写 4 次后仍被截断）的输出不可信，不接受。
   */
  async chatJson<T = unknown>(messages: ChatMessage[], o: ChatJsonOpts = {}): Promise<{ value: T; result: ChatResult }> {
    let reruns = 0
    for (;;) {
      const attemptMessages: ChatMessage[] = reruns === 0 ? messages : [
        ...messages,
        { role: 'user', content: '你上一次的输出无法解析为合法 JSON。请重新输出：只输出一个合法的 JSON 对象（或数组），不要输出 markdown 围栏，不要任何解释文字。' },
      ]
      const result = await this.chat(attemptMessages, {
        temperature: o.temperature,
        json: true,
        maxTokens: o.maxTokens,
        url: o.url,
        model: o.model,
        effort: o.effort,
      })
      // 续写已达上限仍 length → 输出可能被截断（半截 JSON）：只认严格 parse 通过的完整 JSON，
      // 绝不接受 repairJson 补出来的「半截对象」（rev-b0-01 #2b）
      // rev-b0-01b D-1：末轮 stop 但续写没带来新内容时 chat 已把 finishReason 保持 'length' 并置 truncated
      const truncated = result.finishReason === 'length' || result.truncated === true
      let value: unknown = undefined
      let accepted = false
      const strict = extractJson(result.content)
      // D-117（F-06）：finishReason 仍为 length（续写 4 次后仍截断）→ 输出不可信：即使恰好是合法 JSON 也不接受。
      // 旧实现 strict 分支不看 truncated → 半截但「看起来合法」的 JSON（如 {"candidates":[]} 缺项）被静默当成功。
      if (!truncated && strict !== null) { value = strict; accepted = true }
      else if (!truncated) {
        const repaired = repairJson(result.content)
        if (repaired !== null) {
          try { value = JSON.parse(repaired) as unknown; accepted = true } catch { accepted = false }
        }
      }
      // 顶层须为对象或数组：纯文本里误抽出来的标量（数字 / 字符串）不算 JSON 结果
      if (accepted && !isJsonContainer(value)) accepted = false
      if (accepted) return { value: value as T, result }
      if (reruns >= this.jsonReruns) {
        throw new BrError('LLM_JSON_INVALID', truncated
          ? `续写已达上限（${CONTINUE_MAX} 次）仍被长度截断，输出不完整无法作为 JSON 接受（已重跑 ${reruns} 次）：${result.content.slice(0, 200)}`
          : `模型输出无法解析为 JSON（已重跑 ${reruns} 次）：${result.content.slice(0, 200)}`)
      }
      reruns++
      this.stats.reruns++
      logger.warn(truncated
        ? `LLM 输出续写 ${CONTINUE_MAX} 次后仍被长度截断（输出不完整），重跑第 ${reruns}/${this.jsonReruns} 次`
        : `LLM 输出不是合法 JSON，重跑第 ${reruns}/${this.jsonReruns} 次`)
    }
  }

  /**
   * v2.0 角色入口：按 ModelRouter 的角色配置（model/temperature/effort）发起 chat。
   * 显式传入的 temperature 优先；未传 role 时退化为普通 chat（保持 v1.7 行为）。
   */
  async chatForRole(messages: ChatMessage[], o: ChatRoleOpts = {}): Promise<ChatResult> {
    const role = normalizeModelRole(o.role)
    if (!role) return this.chat(messages, o)
    const cfg = this.roleConfig(role)
    return this.chat(messages, {
      ...o,
      temperature: typeof o.temperature === 'number' ? o.temperature : cfg.temperature,
      model: cfg.model,
      effort: cfg.effort,
    })
  }

  /** v2.0 角色入口：按角色配置发起 chatJson（解析/重跑/记账口径与 chatJson 完全相同）。 */
  async chatJsonForRole<T = unknown>(messages: ChatMessage[], o: ChatJsonRoleOpts = {}): Promise<{ value: T; result: ChatResult }> {
    const role = normalizeModelRole(o.role)
    if (!role) return this.chatJson<T>(messages, o)
    const cfg = this.roleConfig(role)
    return this.chatJson<T>(messages, {
      ...o,
      temperature: typeof o.temperature === 'number' ? o.temperature : cfg.temperature,
      model: cfg.model,
      effort: cfg.effort,
    })
  }
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>(resolve => setTimeout(resolve, ms))
}

/** 便捷函数：一次性 chat（不复用 client）。 */
export async function chatOnce(opts: LlmOptions, messages: ChatMessage[], o: ChatOpts = {}): Promise<ChatResult> {
  return new LlmClient(opts).chat(messages, o)
}
