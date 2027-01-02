/**
 * src/llm/doctor.ts —— `doctor` 能力探测：本地 dsapi（OpenAI 兼容）→ RuntimeInfo（runtime.json 配方）。
 *
 * 契约（CONTRACTS §5）：
 *   export class Doctor { run(baseUrl, model, apiKey?): Promise<RuntimeInfo> }
 * 追加：export async function runDoctor(baseUrl, model, apiKey?, opts?): Promise<RuntimeInfo>
 *
 * 探测项（v1.7 §4 P1「local dsapi 接入」/ §10 风险「本地模型能力弱」）：
 *   1) GET  {baseUrl}/models                 → 模型存在性 + 元数据里的 contextWindow / maxOutputTokens（若有）
 *   2) POST {baseUrl}/chat/completions 探针   → 最小 chat 探针：测 jsonMode、reasoningEffort、maxOutputTokens 上限、
 *                                              contextWindow（元数据缺失时从报错文本里解析）、吞吐 throughputIn/Out
 * 任何探测失败都不抛：对应字段回退合理默认值，并往 info.warnings 里记一条（不缺字段、不抛异常）。
 * 另外导出 DEFAULT_RUNTIME_* 常量与 detectSource(baseUrl)：环回主机（127.0.0.1 / localhost / ::1）→ 'mock'，否则 'live'。
 */
import { BrError, errMsg } from '../util/errors.ts'
import { nowIso } from '../util/date.ts'
import { logger } from '../util/logger.ts'
import { defaultRuntime, type RuntimeInfo, type RuntimeSource } from '../config/runtime.ts'
import { stripUrlCredentials, redactUrlCredentialsInText } from '../util/url.ts'
import { THINKING_HIGH } from '../config/constants.ts'
import { pickChoice } from './client.ts'

export interface DoctorOpts {
  fetchImpl?: typeof fetch
  /** 单个探针的超时（ms），默认 20_000 */
  timeoutMs?: number
  /** 强制 source（缺省按 hostname 判：环回 → 'mock'，否则 'live'） */
  source?: RuntimeSource
  /** 默认吞吐探针要求输出的 token 数（max_tokens），默认 64 */
  throughputTokens?: number
  /** 关闭某些探测项（测试用） */
  disable?: { models?: boolean; json?: boolean; reasoning?: boolean; maxOutput?: boolean; context?: boolean; throughput?: boolean }
}

const DEFAULT_TIMEOUT_MS = 20_000

function stripSlash(s: string): string { return s.replace(/\/+$/, '') }

/** 由 baseUrl + 子路径构造端点 URL（用 URL 对象拼 pathname，baseUrl 带查询串时也正确）。 */
function endpointUrl(baseUrl: string, sub: string): string {
  const u = new URL(baseUrl)
  u.pathname = u.pathname.replace(/\/+$/, '') + sub
  u.hash = ''
  return u.toString()
}

/** 环回主机（本机 mock-dsapi）→ 'mock'；其它 → 'live'。 */
export function detectSource(baseUrl: string): RuntimeSource {
  try {
    const u = new URL(baseUrl)
    const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0.0.0.0') return 'mock'
    return 'live'
  } catch { return 'live' }
}

interface RawRes { status: number; text: string; json: unknown; ms: number }

function parseJsonSafe(text: string): unknown {
  try { return JSON.parse(text) as unknown } catch { return undefined }
}

async function req(
  fetchImpl: typeof fetch,
  url: string,
  init: { method?: string; body?: unknown; apiKey?: string; timeoutMs: number },
): Promise<RawRes> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), init.timeoutMs)
  const headers: Record<string, string> = { accept: 'application/json' }
  if (init.body !== undefined) headers['content-type'] = 'application/json'
  if (init.apiKey) headers.authorization = `Bearer ${init.apiKey}`
  const t0 = performance.now()
  try {
    const res = await fetchImpl(url, {
      method: init.method ?? 'GET',
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: ac.signal,
      // 不跟随重定向（与 client.ts 同口径）：3xx 交由调用方当探测失败处理，避免跳到未配置的主机/端口
      redirect: 'manual',
    })
    const text = await res.text()
    return { status: res.status, text, json: parseJsonSafe(text), ms: performance.now() - t0 }
  } finally {
    clearTimeout(timer)
  }
}

/** 从任意报错文本里抠出「上下文长度 / 最大 token」数字（OpenAI 兼容端点常见措辞）。 */
export function numberFromError(text: string, kind: 'context' | 'output'): number | null {
  const pats: Record<'context' | 'output', RegExp[]> = {
    context: [
      /(?:maximum context length|max(?:imum)? (?:context|model) (?:length|window)|context (?:length|window)|max_model_len)[^\d]{0,40}(\d{3,7})/i,
      /(?:context|窗口)[^\d]{0,20}(\d{3,7})\s*(?:tokens?|个字|字符)/i,
      /(\d{3,7})\s*(?:tokens?)?\s*(?:of )?(?:context|上下文)/i,
    ],
    output: [
      /(?:max(?:imum)? (?:output|completion|new) tokens?|max_tokens|max_output_tokens)[^\d]{0,40}(\d{2,7})/i,
      /(?:最多|最大)[^\d]{0,10}(\d{2,7})\s*(?:tokens?|token|个字|字符)/i,
    ],
  }
  for (const re of pats[kind]) {
    const m = re.exec(text)
    if (m) {
      const n = Number(m[1])
      if (Number.isFinite(n) && n > 0) return n
    }
  }
  return null
}

interface ModelMeta { found: boolean; contextWindow: number | null; maxOutputTokens: number | null; rawCount: number }

function readModelMeta(json: unknown, model: string): ModelMeta {
  const empty: ModelMeta = { found: false, contextWindow: null, maxOutputTokens: null, rawCount: 0 }
  if (!json || typeof json !== 'object') return empty
  const list = Array.isArray(json) ? json : Array.isArray((json as { data?: unknown }).data) ? (json as { data: unknown[] }).data : []
  const items = list.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object')
  empty.rawCount = items.length
  // rev-b0-01 #5：只有 id / name 精确匹配才采信元数据（不再「只有一个就认」）
  const hit = items.find(x => x.id === model || x.name === model || x.model === model)
  if (!hit) return empty
  const pick = (...keys: string[]): number | null => {
    for (const k of keys) {
      const v = hit[k]
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v
    }
    return null
  }
  return {
    found: true,
    contextWindow: pick('contextWindow', 'context_window', 'context_length', 'contextLength', 'max_context_length', 'max_model_len', 'max_input_tokens', 'n_ctx'),
    maxOutputTokens: pick('maxOutputTokens', 'max_output_tokens', 'max_completion_tokens', 'max_tokens'),
    rawCount: items.length,
  }
}

function tokenEstimate(text: string): number {
  // 粗估：中文 1 字 ≈ 1 token，英文/数字 1 token ≈ 4 字符；取保守值。
  let cjk = 0
  for (const ch of text) if (ch.charCodeAt(0) > 0x2e7f) cjk++
  return Math.max(1, Math.round(cjk + (text.length - cjk) / 4))
}

function tokensOf(usage: unknown, text: string): { p: number; c: number } {
  if (usage && typeof usage === 'object') {
    const u = usage as Record<string, unknown>
    const p = typeof u.prompt_tokens === 'number' ? u.prompt_tokens : undefined
    const c = typeof u.completion_tokens === 'number' ? u.completion_tokens : undefined
    if (p !== undefined || c !== undefined) return { p: p ?? tokenEstimate(''), c: c ?? tokenEstimate(text) }
  }
  return { p: 0, c: tokenEstimate(text) }
}

/**
 * 运行 doctor：探测 → 归一化 RuntimeInfo。
 * 永不抛（任何异常都被 catch 成 warnings 并回退默认值）。
 */
export async function runDoctor(rawBaseUrl: string, model: string, apiKey?: string, opts: DoctorOpts = {}): Promise<RuntimeInfo> {
  // D-117（F-07）：baseUrl 的 userinfo（http://user:pass@host）不得落进 runtime.json / 日志 / 报错文本；
  // 同时 Node fetch 不接受带 credentials 的 URL → 统一剥掉后探测（认证走 Authorization 头）。
  const baseUrl = stripUrlCredentials(rawBaseUrl)
  const info = defaultRuntime(baseUrl, model)
  const warnings: string[] = []
  // rev-cli #9：端点是否至少有一次 chat 探针拿到 2xx（结构化 probeOk，供 cmdDoctor 判退出码）
  let probeOk = false
  info.source = opts.source ?? detectSource(baseUrl)
  const dis = opts.disable ?? {}
  let fetchImpl: typeof fetch | undefined
  try {
    fetchImpl = opts.fetchImpl ?? globalThis.fetch
    if (typeof fetchImpl !== 'function') throw new Error('当前运行时不提供 fetch')
    const doFetch: typeof fetch = fetchImpl
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const base = stripSlash(baseUrl)
    if (!/^https?:\/\//i.test(base)) throw new BrError('DOCTOR_BAD_BASE_URL', `baseUrl 必须是 http(s)：${baseUrl}`)
    let modelsUrl = ''
    let chatUrl = ''
    try {
      modelsUrl = endpointUrl(baseUrl, '/models')
      chatUrl = endpointUrl(baseUrl, '/chat/completions')
    } catch {
      modelsUrl = `${base}/models`
      chatUrl = `${base}/chat/completions`
    }
    const auth = apiKey

    // ---- 1) GET /models
    let meta: ModelMeta = { found: false, contextWindow: null, maxOutputTokens: null, rawCount: 0 }
    if (!dis.models) {
      try {
        const r = await req(doFetch, modelsUrl, { apiKey: auth, timeoutMs })
        if (r.status >= 200 && r.status < 300) {
          meta = readModelMeta(r.json, model)
          if (!meta.found && meta.rawCount > 0) warnings.push(`/models 未列出模型 ${model}（共 ${meta.rawCount} 个），继续按该模型探测`)
        } else {
          warnings.push(`GET /models 返回 HTTP ${r.status}，模型元数据不可用（回退默认值）`)
        }
      } catch (e) {
        warnings.push(`GET /models 失败（${errMsg(e)}），模型元数据不可用（回退默认值）`)
      }
    }
    if (meta.contextWindow !== null) info.contextWindow = meta.contextWindow
    if (meta.maxOutputTokens !== null) info.maxOutputTokens = meta.maxOutputTokens
    let contextKnown = meta.contextWindow !== null
    let maxOutKnown = meta.maxOutputTokens !== null

    // 探针公共函数：发一条最小 chat。
    // rev-cli #9：记录端点是否至少有一次 chat 2xx（结构化 probeOk），cmdDoctor 不再扫中文 warning 文本。
    const probeChat = async (extra: Record<string, unknown>, content: string, maxTokens: number): Promise<RawRes> => {
      const r = await req(doFetch, chatUrl, {
        method: 'POST', apiKey: auth, timeoutMs,
        body: { model, messages: [{ role: 'user', content }], max_tokens: maxTokens, stream: false, ...extra },
      })
      if (r.status >= 200 && r.status < 300) probeOk = true
      return r
    }

    // ---- 2) jsonMode 探针（response_format）
    if (!dis.json) {
      try {
        const r = await probeChat({ response_format: { type: 'json_object' }, temperature: 0 }, '请只输出一个 JSON 对象：{"ok":true}', 32)
        if (r.status >= 200 && r.status < 300) {
          info.jsonMode = true
        } else if (r.status === 400 || r.status === 422) {
          info.jsonMode = false
          warnings.push(`端点不接受 response_format（HTTP ${r.status}）→ jsonMode=false（走围栏抽取 + 修复）`)
        } else {
          info.jsonMode = false
          warnings.push(`jsonMode 探针返回 HTTP ${r.status} → 回退 jsonMode=false`)
        }
      } catch (e) {
        warnings.push(`jsonMode 探针失败（${errMsg(e)}）→ 回退 jsonMode=false`)
      }
    }

    // ---- 3) reasoningEffort 探针（v1.7 §4 行 166：优先 THINKING_HIGH 档 = 'high'，端点不支持时按阶梯降级并记录 warning）
    const efforts: readonly string[] = THINKING_HIGH.preferredEfforts
    if (!dis.reasoning) {
      try {
        let accepted: string | null = null
        for (let i = 0; i < efforts.length; i++) {
          const eff = efforts[i]!
          const r = await probeChat({ reasoning_effort: eff, temperature: 0 }, '回复：好', 16)
          if (r.status >= 200 && r.status < 300) { accepted = eff; break }
          if (r.status !== 400 && r.status !== 422) break // 其它错误不继续试
        }
        info.reasoningEffort = accepted
        if (accepted === null) {
          warnings.push('端点不接受 reasoning_effort（THINKING_HIGH 优先档 high 及各降级档均被拒）→ reasoningEffort=null（请求不发送该参数；按 4 路独立 + 输出上限拉满补偿，不降 PROFILE）')
        } else if (accepted !== efforts[0]) {
          warnings.push(`端点不支持 THINKING_HIGH 优先档「${efforts[0]}」→ reasoningEffort 降级为「${accepted}」（不降 PROFILE、不截断）`)
        }
      } catch (e) {
        warnings.push(`reasoningEffort 探针失败（${errMsg(e)}）→ reasoningEffort=null（THINKING_HIGH 优先档未能确认）`)
      }
    }

    // ---- 4) maxOutputTokens 探针（试大值，被拒则按报错数字或逐档回退）
    if (!dis.maxOutput) {
      try {
        if (!maxOutKnown) {
          const ladder = [8192, 4096, 2048]
          let got: number | null = null
          for (const n of ladder) {
            const r = await probeChat({ temperature: 0 }, '回复两个字：好', n)
            if (r.status >= 200 && r.status < 300) { got = n; break }
            if (r.status === 400 || r.status === 422) {
              const parsed = numberFromError(r.text, 'output')
              if (parsed !== null && parsed < n) { got = parsed; break }
              continue
            }
            warnings.push(`maxOutputTokens 探针返回 HTTP ${r.status} → 回退默认值`)
            break
          }
          if (got !== null) { info.maxOutputTokens = got; maxOutKnown = true }
          else warnings.push('maxOutputTokens 未能探到上限 → 回退默认值')
        }
      } catch (e) {
        warnings.push(`maxOutputTokens 探针失败（${errMsg(e)}）→ 回退默认值`)
      }
    }

    // ---- 5) contextWindow 探针（元数据缺失时从报错文本解析；再不行回退默认）
    if (!dis.context && !contextKnown) {
      try {
        const r = await probeChat({ temperature: 0 }, '回复：好', 8)
        const fromErr = r.status >= 400 ? numberFromError(r.text, 'context') : null
        if (fromErr !== null) { info.contextWindow = fromErr; contextKnown = true }
        else warnings.push('contextWindow 未从 /models 元数据或报错文本获得 → 回退默认值（可能需按 32k 预算裁剪）')
      } catch (e) {
        warnings.push(`contextWindow 探针失败（${errMsg(e)}）→ 回退默认值`)
      }
    }

    // ---- 6) 吞吐探针（测 prefill / decode 吞吐，单位 token/s）
    if (!dis.throughput) {
      try {
        const want = Math.max(8, opts.throughputTokens ?? 64)
        const promptText = '请用中文写一段约 100 字的说明，介绍什么是图书审读。'
        const r = await probeChat({ temperature: 0 }, promptText, want)
        if (r.status >= 200 && r.status < 300) {
          const choice = pickChoice(r.json)
          const content = choice?.content ?? ''
          const usage = (r.json as { usage?: unknown } | undefined)?.usage
          const { p, c } = tokensOf(usage, content)
          const sec = Math.max(r.ms / 1000, 0.001)
          const outTok = c > 0 ? c : tokenEstimate(content)
          const inTok = p > 0 ? p : tokenEstimate(promptText) + 20
          info.throughputOut = Math.round((outTok / sec) * 10) / 10
          info.throughputIn = Math.round((inTok / sec) * 10) / 10
          if (info.throughputOut <= 0) warnings.push('吞吐探针未返回可用 token 计数 → throughput 记 0')
        } else {
          warnings.push(`吞吐探针返回 HTTP ${r.status} → throughputIn/Out 记 0`)
        }
      } catch (e) {
        warnings.push(`吞吐探针失败（${errMsg(e)}）→ throughputIn/Out 记 0`)
      }
    }
  } catch (e) {
    warnings.push(`doctor 探测整体失败（${errMsg(e)}），全部字段回退默认值`)
  }
  info.probedAt = nowIso()
  info.probeOk = probeOk
  const safeWarnings = warnings.map(redactUrlCredentialsInText)
  if (safeWarnings.length > 0) {
    info.warnings = safeWarnings
    for (const w of safeWarnings) logger.warn(`doctor: ${w}`)
  }
  return info
}

/** 契约类：`new Doctor(opts?)` → `doctor.run(baseUrl, model, apiKey?)` → RuntimeInfo。 */
export class Doctor {
  private readonly opts: DoctorOpts
  constructor(opts: DoctorOpts = {}) { this.opts = opts }
  async run(baseUrl: string, model: string, apiKey?: string): Promise<RuntimeInfo> {
    return runDoctor(baseUrl, model, apiKey, this.opts)
  }
}

export { defaultRuntime }
