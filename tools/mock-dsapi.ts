/**
 * bookreview · mock-dsapi —— 本地假 dsapi（OpenAI 兼容），开发期 / 测试 / 门禁用的零依赖假端点。
 *
 * 协议（D-003）：每条提示词首行固定 `TASK: <NAME>`，所有提示词要求输出 JSON；mock 按它分派答案。
 *
 * 端点：
 *   GET  /v1/models              → { object:'list', data:[{ id: model, object:'model', ... }] }
 *   POST /v1/chat/completions    → OpenAI 风格 chat.completion（choices[0].message.content 是字符串）
 *   （也接受不带 /v1 前缀的路径）
 *
 * TASK 分派（prompt 文本 = 全部 messages 的文本拼接；按 D-003「首行固定 TASK: <NAME>」：先在
 *   messages[0].content 等每段文本里找**行锚定**的 `^TASK: <NAME>` 行（multiline、允许前置空白）；
 *   找不到才回退到任意位置的 `TASK: <NAME>`（不区分大小写）；正文里行内出现的 `task:` 不会劫持）：
 *   VERIFIER / VERIFIER_BOOK …   → { candidates: [...] }        候选池按 quote 命中 + task 归属过滤
 *   COMPLETENESS / COMPLETENESS_BOOK → { candidates: [...] }
 *   CHANNEL / CHANNEL_C3 / C3 …  → { candidates: [...] }
 *   PROOF / PROOF_BOOK           → { candidates: [...], claim_suspect: [...] }
 *   MERGE / MERGE_CHAPTER        → { candidates: [...], chapterComment: '', rejected: [] }
 *   DEBATE / DEBATE_BOOK         → { verdicts: [{ index, quote, blockId?, verdict:'upheld'|'rejected'|'unadjudicated', reason }] }
 *   CHAPTER_CARD                 → { chapterId, title, summary, keyClaims: [], structure: [], notes: '' }
 *   BOOK_CARD                    → { title, genre, thesis, summary, structure: [], keyTerms: [] }
 *   LEDGER                       → { terms: [], claims: [], crossRefs: [] }（三本合出）
 *   PARSE_REF                    → { author, title, year, journal, pages, type, provenance:'mock' }（空串）
 *   LEARN                        → { patch: [] }
 *   FORMAT_SPEC                  → { rules: [] }
 *   无 TASK 标记                  → 纯文本 'ok'（带 response_format 时为 JSON {"ok":true}）——供 doctor 探针
 *   认不出的 TASK                 → { error:'unknown_task', task: '<NAME>' }
 *   任何任务的答案都可用场景里的 `answers[<TASK 名> | <kind> | '*']` 整段覆盖（对象 → JSON；字符串 → 原样）。
 *
 * 候选池（场景 JSON，默认 `eval/fixtures/mock-candidates.json`，缺失/损坏 → 内置空表）：
 *   { schema, meta?, candidates?: MockCandidate[], claimSuspects?: MockCandidate[], answers?: {...} }
 *   - 选中条件：`candidate.quote` **原样出现**在 prompt 文本里（严格 includes，不做归一化）——这是唯一必要条件。
 *   - `candidate.task`（可选控制字段）：省略 / '' / '*' = 不限定，任何候选型任务都答；否则只答该 TASK 名或
 *     kind（同 kind 别名互认：VERIFIER ↔ VERIFIER_BOOK、PROOF ↔ PROOF_BOOK、CHANNEL_C3 ↔ C3）。
 *     task / debate / debateReason 是控制字段，不回显到响应里。
 *   - 见 tools/mock-scenario.ts 的类型与样例生成器。
 *
 * 请求约束：只支持非流式（`stream:true` → 400 `stream_unsupported`）；`HEAD /v1/models` 当 GET 处理（只回头）；
 *   请求体超过 maxBodyBytes（默认 64MB）→ 413 `payload_too_large`；客户端中途断连 → 记一条 status=0 的非 ok log。
 *   **不变量**：`calls === log.length`、`ok + errors === calls`（任何退出路径都恰好 finalize 一条 log）。
 *
 * 故障注入（优先级从高到低）：
 *   noJsonMode    请求带 `response_format` → 400 `{ error:{ code:'response_format_unsupported' } }`（不带则正常）
 *   failFirstN    最前面的 N 个 chat 请求 → 503 `{ error:{ code:'mock_failure' } }`
 *   slowMs        每个 chat 请求先延迟 slowMs 毫秒再应
 *   truncateOnce  第一个「带可识别 TASK 且正常应答」的 chat 请求 → 内容砍半、不是合法 JSON、finish_reason='length'
 *                 （只触发一次；无 TASK 的探针请求不消耗这一次）
 *
 * 续写（CONTRACTS §5 finish_reason=length → 续写拼接）：若请求 messages 里最后一条 assistant 消息的文本
 *   是本次完整答案的**严格前缀**，本次只回剩余部分（finish_reason='stop'，log.continued=true）。
 *   也就是说 truncateOnce 砍下的另一半，客户端原样带回来就能接到 —— 续写路径可端到端测。
 *
 * 记账：
 *   calls      收到的 chat 请求总数（成功 + 各类注入失败；1 个 HTTP 请求 = 1 次 call）
 *   log[]      每次 chat 请求一条：{ index, at, task, taskKind, model, temperature, jsonMode, status, ok,
 *                                   finishReason, candidates, fault, continued, durationMs, promptChars,
 *                                   messageCount, contentChars }
 *   stats      汇总：{ calls, requests, ok, errors, faults:{noJsonMode, failFirstN, truncateOnce, badRequest,
 *              payloadTooLarge, aborted, streamUnsupported}, byTask:{...} }
 *
 * 用法（库）：
 *   import { startMockDsapi } from './tools/mock-dsapi.ts'
 *   const mock = await startMockDsapi({ port: 0, scenarioPath: 'eval/fixtures/mock-candidates.json' })
 *   mock.baseUrl  // http://127.0.0.1:52613/v1
 *   await mock.close()
 *
 * 用法（CLI，stdout 第一行是 baseUrl，其余日志走 stderr；SIGINT/SIGTERM 优雅退出）：
 *   node tools/mock-dsapi.ts --port 0 [--scenario <file>] [--no-scenario] [--fail-first-n N]
 *                            [--truncate-once] [--no-json-mode] [--slow-ms N] [--model mock] [--quiet]
 *
 * 仅用 node:* 内置模块；可擦除 TS 语法（无 enum / namespace / 参数属性）。
 */

import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import {
  emptyScenario,
  isRecord,
  loadScenarioFile,
  normalizeScenario,
  normalizeTaskName,
  selectCandidates,
  selectClaimSuspects,
  selectDebateVerdicts,
  taskKindOf,
  findTaskMarkerInMessages,
} from './mock-scenario.ts'
import type { MockCandidate, MockScenario, MockTaskKind } from './mock-scenario.ts'
import { isMainModule as isEntryModule } from '../src/util/platform.ts'

// ---------------------------------------------------------------- 类型

export interface MockDsapiOptions {
  /** 监听端口；0（默认）= 自动分配 */
  port?: number
  /** 监听地址，默认 127.0.0.1（只绑本机） */
  host?: string
  /** 场景 JSON 路径；缺省 `<repo>/eval/fixtures/mock-candidates.json`；传 null = 不读文件（内置空表） */
  scenarioPath?: string | null
  /** 内联场景（对象或裸候选数组），优先于 scenarioPath */
  scenario?: unknown
  /** 前 N 个 chat 请求返回 503 */
  failFirstN?: number
  /** 第一个带 TASK 的正常应答砍半（finish_reason='length'），只一次 */
  truncateOnce?: boolean
  /** 请求带 response_format 时返回 400（模拟不支持 JSON 模式） */
  noJsonMode?: boolean
  /** 每个 chat 请求的人为延迟（毫秒） */
  slowMs?: number
  /** /v1/models 暴露的模型 id，默认 'mock' */
  model?: string
  /** 请求体上限（字节），默认 64MB；超限 → 413 payload_too_large */
  maxBodyBytes?: number
  /** 不在 stderr 打请求日志 */
  quiet?: boolean
}

export interface MockCallLog {
  index: number
  at: string
  task: string | null
  taskKind: MockTaskKind
  model: string | null
  temperature: number | null
  jsonMode: boolean
  status: number
  ok: boolean
  finishReason: string | null
  candidates: number
  fault: string | null
  /** true = 这是对已发半截输出的续写请求（messages 里最后一条 assistant 内容是本次完整答案的严格前缀） */
  continued: boolean
  durationMs: number
  promptChars: number
  messageCount: number
  contentChars: number
}

export interface MockDsapiStats {
  calls: number
  requests: number
  ok: number
  errors: number
  faults: MockDsapiFaults
  byTask: Record<string, number>
}

export interface MockDsapiFaults {
  noJsonMode: number
  failFirstN: number
  truncateOnce: number
  badRequest: number
  /** 请求体超过 MAX_BODY_BYTES → 413 */
  payloadTooLarge: number
  /** 客户端中途断连（请求体没读完）→ 记一条非 ok 的 log（status 0） */
  aborted: number
  /** stream:true → 400 stream_unsupported */
  streamUnsupported: number
}

export interface MockDsapiScenarioInfo {
  path: string
  loaded: boolean
  reason?: string
  candidates: number
  claimSuspects: number
  answers: string[]
}

export interface MockDsapiHandle {
  /** 形如 http://127.0.0.1:52613/v1（可直接作为 LLM 客户端的 baseUrl） */
  baseUrl: string
  host: string
  port: number
  /** 收到的 chat 请求总数（实时） */
  readonly calls: number
  /** 每次 chat 请求一条日志（实时数组） */
  readonly log: MockCallLog[]
  readonly stats: MockDsapiStats
  scenario: MockDsapiScenarioInfo
  close(): Promise<void>
}

// ---------------------------------------------------------------- 常量与小工具

const MOCK_CREATED = 1700000000
const DEFAULT_MODEL = 'mock'
const MAX_BODY_BYTES = 64 * 1024 * 1024
const DEFAULT_SCENARIO_URL = new URL('../eval/fixtures/mock-candidates.json', import.meta.url)
const KNOWN_KINDS: readonly MockTaskKind[] = [
  'VERIFIER', 'DEBATE', 'COMPLETENESS', 'PROOF', 'CHANNEL',
  'CHAPTER_CARD', 'BOOK_CARD', 'LEDGER', 'MERGE', 'PARSE_REF', 'LEARN', 'FORMAT_SPEC', 'PROBE',
]

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

function messageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const p of content) {
      if (typeof p === 'string') parts.push(p)
      else if (isRecord(p) && typeof p.text === 'string') parts.push(p.text)
    }
    return parts.join('\n')
  }
  return ''
}

function promptFromBody(body: Record<string, unknown> | null): { text: string; texts: string[]; messageCount: number } {
  if (!body || !Array.isArray(body.messages)) return { text: '', texts: [], messageCount: 0 }
  const parts: string[] = []
  for (const m of body.messages) {
    if (isRecord(m)) parts.push(messageText(m.content))
    else if (typeof m === 'string') parts.push(m)
  }
  return { text: parts.join('\n'), texts: parts, messageCount: body.messages.length }
}

function estimateTokens(chars: number): number {
  return Math.max(1, Math.ceil(chars / 1.5))
}

function firstChapterId(promptText: string): string {
  // 优先显式的 `chapterId: chNN` / `chapterId=chNN`；否则退回任意 `chNN` 词元（2 位以上）
  const strict = /chapter_id\s*[:=]\s*["'`]?(ch\d{2,})/i.exec(promptText) ?? /chapterId\s*[:=]\s*["'`]?(ch\d{2,})/i.exec(promptText)
  if (strict) return strict[1].toLowerCase()
  const loose = /\bch\d{2,}\b/i.exec(promptText)
  return loose ? loose[0].toLowerCase() : ''
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

/** 把 cut 往回挪 1，确保不把代理对劈开（截在代理对中间会产出孤立代理）。 */
function safeCut(content: string, cut: number): number {
  let c = Math.max(1, Math.min(cut, content.length - 1))
  if (c > 0 && c < content.length && isHighSurrogate(content.charCodeAt(c - 1))) c -= 1
  return Math.max(1, c)
}

/** 把 JSON 文本砍半（保证不是合法 JSON、且不劈开代理对）；用于 truncateOnce。 */
function truncateContent(content: string): string {
  if (content.length <= 2) return content.slice(0, 1)
  const cut = safeCut(content, Math.floor(content.length / 2))
  let text = content.slice(0, cut)
  try {
    JSON.parse(text)
    text = content.slice(0, safeCut(content, cut - 1)) // 恰好仍是合法 JSON → 再砍一个字符
  } catch {
    // 预期路径：非法 JSON
  }
  return text
}

/**
 * 续写检测：取 messages 里最后一条 assistant 消息的文本；若它是本次完整答案的**严格前缀**（非空、更短），
 * 说明调用方在走「finish_reason=length → 续写拼接」（CONTRACTS §5），本次只回剩余部分。
 */
function continuationPrefix(body: Record<string, unknown> | null, full: string): string {
  if (!body || !Array.isArray(body.messages)) return ''
  let lastAssistant = ''
  for (const m of body.messages) {
    if (isRecord(m) && m.role === 'assistant') lastAssistant = messageText(m.content)
  }
  if (!lastAssistant) return ''
  if (lastAssistant.length >= full.length) return ''
  return full.startsWith(lastAssistant) ? lastAssistant : ''
}

function errorPayload(message: string, type: string, code: string): Record<string, unknown> {
  return { error: { message, type, param: null, code } }
}

// ---------------------------------------------------------------- 答案构造

interface BuiltAnswer {
  answer: unknown
}

function countCandidates(answer: unknown): number {
  if (!isRecord(answer)) return 0
  if (Array.isArray(answer.candidates)) return answer.candidates.length
  if (Array.isArray(answer.verdicts)) return answer.verdicts.length
  return 0
}

function lookupAnswerOverride(scenario: MockScenario, taskName: string | null, kind: MockTaskKind): unknown {
  const answers = isRecord(scenario.answers) ? scenario.answers : {}
  const keys = [normalizeTaskName(taskName), kind, '*'].filter((k): k is string => typeof k === 'string' && k.length > 0)
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(answers, k) && answers[k] !== undefined) return answers[k]
  }
  return undefined
}

function buildAnswer(
  taskName: string | null,
  promptText: string,
  scenario: MockScenario,
  wantsJson: boolean,
): BuiltAnswer {
  const kind = taskKindOf(taskName ?? '')
  if (kind === 'NONE') {
    return { answer: wantsJson ? { ok: true } : 'ok' }
  }
  const override = lookupAnswerOverride(scenario, taskName, kind)
  if (override !== undefined) return { answer: override }

  switch (kind) {
    case 'VERIFIER':
    case 'COMPLETENESS':
    case 'CHANNEL':
      return { answer: { candidates: selectCandidates(scenario, promptText, taskName) } }
    case 'PROOF':
      return {
        answer: {
          candidates: selectCandidates(scenario, promptText, taskName),
          claim_suspect: selectClaimSuspects(scenario, promptText),
        },
      }
    case 'MERGE':
      return {
        answer: { candidates: selectCandidates(scenario, promptText, taskName), chapterComment: '', rejected: [] },
      }
    case 'DEBATE':
      return { answer: { verdicts: selectDebateVerdicts(scenario, promptText) } }
    case 'CHAPTER_CARD':
      return {
        answer: { chapterId: firstChapterId(promptText), title: '', summary: '', keyClaims: [], structure: [], notes: '' },
      }
    case 'BOOK_CARD':
      return {
        answer: { title: '', genre: '', thesis: '', summary: '', structure: [], keyTerms: [] },
      }
    case 'LEDGER':
      return { answer: { terms: [], claims: [], crossRefs: [] } }
    case 'PARSE_REF':
      return {
        answer: { author: '', title: '', year: '', journal: '', pages: '', type: '', provenance: 'mock' },
      }
    case 'LEARN':
      return { answer: { patch: [] } }
    case 'FORMAT_SPEC':
      return { answer: { rules: [] } }
    case 'PROBE':
      return {
        answer: {
          questions: [
            { id: 'q1', answer: 'mock：本窗未发现。' },
            { id: 'q2', answer: 'mock：已检查隐性遗漏。' },
            { id: 'q3', answer: 'mock：已结合整窗上下文。' },
            { id: 'q4', answer: 'mock：未逐句套模板。' },
            { id: 'q5', answer: 'mock：未把不确定。' },
            { id: 'q6', answer: 'mock：篇法层面未见可改进空间。' },
          ],
          confirmed_no_issue: true,
          reason: 'mock：6 个反问均确认无问题',
          unknowns: [],
        },
      }
    default:
      return { answer: { error: 'unknown_task', task: taskName ?? '' } }
  }
}

// ---------------------------------------------------------------- 服务

export async function startMockDsapi(opts: MockDsapiOptions = {}): Promise<MockDsapiHandle> {
  const hostRaw = typeof opts.host === 'string' ? opts.host.trim() : ''
  const host = hostRaw === '' ? '127.0.0.1' : hostRaw
  const wantPort = typeof opts.port === 'number' && Number.isFinite(opts.port) ? opts.port : 0
  const modelId = opts.model ?? DEFAULT_MODEL
  const failFirstN = Math.max(0, Math.floor(opts.failFirstN ?? 0))
  const slowMs = Math.max(0, Math.floor(opts.slowMs ?? 0))
  const noJsonMode = opts.noJsonMode === true
  const truncateOnce = opts.truncateOnce === true
  const quiet = opts.quiet === true
  const maxBodyBytes = typeof opts.maxBodyBytes === 'number' && Number.isFinite(opts.maxBodyBytes) && opts.maxBodyBytes > 0 ? Math.floor(opts.maxBodyBytes) : MAX_BODY_BYTES

  // ---- 场景
  let scenario: MockScenario
  let info: MockDsapiScenarioInfo
  if (opts.scenario !== undefined) {
    scenario = normalizeScenario(opts.scenario)
    info = { path: '<inline>', loaded: true, candidates: scenario.candidates?.length ?? 0, claimSuspects: scenario.claimSuspects?.length ?? 0, answers: Object.keys(scenario.answers ?? {}) }
  } else if (opts.scenarioPath === null) {
    scenario = emptyScenario()
    info = { path: '', loaded: false, reason: 'disabled', candidates: 0, claimSuspects: 0, answers: [] }
  } else {
    const p = opts.scenarioPath ?? fileURLToPath(DEFAULT_SCENARIO_URL)
    const r = loadScenarioFile(p)
    scenario = r.scenario
    info = { path: r.path, loaded: r.loaded, candidates: scenario.candidates?.length ?? 0, claimSuspects: scenario.claimSuspects?.length ?? 0, answers: Object.keys(scenario.answers ?? {}) }
    if (r.reason) info.reason = r.reason
  }

  // ---- 状态
  const state = {
    requests: 0,
    chatRequests: 0,
    ok: 0,
    errors: 0,
    failedInjected: 0,
    truncated: false,
    faults: { noJsonMode: 0, failFirstN: 0, truncateOnce: 0, badRequest: 0, payloadTooLarge: 0, aborted: 0, streamUnsupported: 0 } as MockDsapiFaults,
    byTask: {} as Record<string, number>,
  }
  const log: MockCallLog[] = []

  function stderrLine(s: string): void {
    if (!quiet) process.stderr.write(s + '\n')
  }

  // ---- HTTP 帮助函数
  function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
    const text = JSON.stringify(body)
    const headers: Record<string, string | number> = {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      ...(extraHeaders ?? {}),
    }
    try {
      if (res.writableEnded || res.destroyed) return
      res.writeHead(status, headers)
      res.end(text)
    } catch {
      // 响应已不可写（客户端已断连）→ 忽略；记账仍由 finish 完成
    }
  }

  /** 无 body 的 JSON 响应（HEAD 用）：只发头。 */
  function sendJsonHead(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
    const text = JSON.stringify(body)
    try {
      if (res.writableEnded || res.destroyed) return
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(text),
        ...(extraHeaders ?? {}),
      })
      res.end()
    } catch {
      // 忽略
    }
  }

  type BodyRead = { ok: true; text: string } | { ok: false; kind: 'tooLarge' | 'aborted'; message: string }

  /** 读请求体：超限 → { kind:'tooLarge' }（不销毁，交由上层回 413 后再 destroy）；断连 → { kind:'aborted' }。 */
  function readBody(req: IncomingMessage): Promise<BodyRead> {
    return new Promise((resolveRead) => {
      const chunks: Buffer[] = []
      let size = 0
      let settled = false
      const done = (r: BodyRead): void => {
        if (settled) return
        settled = true
        resolveRead(r)
      }
      req.on('data', (c: Buffer) => {
        if (settled) return
        size += c.length
        if (size > maxBodyBytes) {
          done({ ok: false, kind: 'tooLarge', message: `request body exceeds ${maxBodyBytes} bytes` })
          try {
            req.pause()
          } catch {
            // 忽略
          }
          return
        }
        chunks.push(c)
      })
      req.on('end', () => done({ ok: true, text: Buffer.concat(chunks).toString('utf8') }))
      req.on('error', (e) => done({ ok: false, kind: 'aborted', message: errText(e) }))
      req.on('aborted', () => done({ ok: false, kind: 'aborted', message: 'client aborted the request' }))
      req.on('close', () => {
        if (!(req as { complete?: boolean }).complete) done({ ok: false, kind: 'aborted', message: 'client closed before request ended' })
      })
    })
  }

  function routeOf(rawUrl: string | undefined): string {
    let pathname = '/'
    try {
      pathname = new URL(rawUrl ?? '/', 'http://mock.local').pathname
    } catch {
      pathname = '/'
    }
    let p = pathname.replace(/\/+$/, '') || '/'
    if (p === '/v1') p = '/'
    else if (p.startsWith('/v1/')) p = p.slice(3)
    return p
  }

  // ---- 请求处理
  async function handleChat(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const t0 = performance.now()
    state.chatRequests++
    const index = state.chatRequests

    // 先占位一条 log（保证任何退出路径都恰好写一条：calls == log.length、ok + errors == calls）
    const entry: MockCallLog = {
      index,
      at: new Date().toISOString(),
      task: null,
      taskKind: 'NONE',
      model: null,
      temperature: null,
      jsonMode: false,
      status: 0,
      ok: false,
      finishReason: null,
      candidates: 0,
      fault: null,
      continued: false,
      durationMs: 0,
      promptChars: 0,
      messageCount: 0,
      contentChars: 0,
    }
    let finalized = false

    function finalize(
      status: number,
      payload: unknown,
      extra?: { finishReason?: string | null; candidates?: number; fault?: string | null; contentChars?: number; headers?: Record<string, string>; noBody?: boolean },
    ): void {
      if (finalized) return
      finalized = true
      entry.status = status
      entry.ok = status === 200
      entry.finishReason = extra?.finishReason ?? null
      entry.candidates = extra?.candidates ?? 0
      entry.fault = extra?.fault ?? null
      entry.contentChars = extra?.contentChars ?? 0
      entry.durationMs = Math.round(performance.now() - t0)
      log.push(entry)
      if (entry.ok) state.ok++
      else state.errors++
      const taskKey = entry.task ?? '(none)'
      state.byTask[taskKey] = (state.byTask[taskKey] ?? 0) + 1
      stderrLine(
        `[mock-dsapi] #${index} ${status} task=${entry.task ?? '-'} temp=${entry.temperature ?? '-'} model=${entry.model ?? '-'}` +
          (entry.fault ? ` fault=${entry.fault}` : '') + ` candidates=${entry.candidates}`,
      )
      if (payload === undefined) return // 断连：无响应可写
      if (extra?.noBody) sendJsonHead(res, status, payload, extra?.headers)
      else sendJson(res, status, payload, extra?.headers)
    }

    try {
      await processChatRequest()
    } catch (e) {
      // 任何未预期异常都必须落到一条非 ok 的 log（保持 calls == log.length、ok + errors == calls）
      finalize(500, errorPayload(`mock-dsapi internal error: ${errText(e)}`, 'server_error', 'mock_internal'), { fault: 'internal' })
    }

    async function processChatRequest(): Promise<void> {
      const read = await readBody(req)

      if (!read.ok) {
        if (read.kind === 'tooLarge') {
          state.faults.payloadTooLarge++
          finalize(413, errorPayload(read.message, 'invalid_request_error', 'payload_too_large'), {
            fault: 'payloadTooLarge',
            headers: { connection: 'close' },
          })
          // 回完 413 再断开（避免客户端继续灌数据）
          try {
            res.once('finish', () => {
              try {
                req.destroy()
              } catch {
                // 忽略
              }
            })
            if (res.writableEnded) req.destroy()
          } catch {
            // 忽略
          }
        } else {
          // 客户端中途断连：无响应可写，仍记一条非 ok 的 log（status 0）保持不变量
          state.faults.aborted++
          finalize(0, undefined, { fault: 'aborted' })
        }
        return
      }

      let body: Record<string, unknown> | null = null
      let bodyError = ''
      try {
        const parsed: unknown = JSON.parse(read.text)
        if (isRecord(parsed)) body = parsed
        else bodyError = 'request body must be a JSON object'
      } catch (e) {
        bodyError = `invalid JSON body: ${errText(e)}`
      }

      const { text: promptText, texts: promptTexts, messageCount } = promptFromBody(body)
      const taskName = body === null ? null : findTaskMarkerInMessages(promptTexts)
      const kind = taskKindOf(taskName ?? '')
      const model = body && typeof body.model === 'string' ? body.model : null
      const temperature = body && typeof body.temperature === 'number' ? body.temperature : null
      const wantsJson = body !== null && body.response_format !== undefined && body.response_format !== null
      const wantsStream = body !== null && body.stream === true

      entry.task = taskName
      entry.taskKind = kind
      entry.model = model
      entry.temperature = temperature
      entry.jsonMode = wantsJson
      entry.promptChars = promptText.length
      entry.messageCount = messageCount

      if (slowMs > 0) await sleep(slowMs)

      if (body === null) {
        state.faults.badRequest++
        finalize(400, errorPayload(bodyError || 'invalid request body', 'invalid_request_error', 'invalid_body'))
        return
      }
      if (!Array.isArray(body.messages)) {
        state.faults.badRequest++
        finalize(400, errorPayload('missing required field: messages', 'invalid_request_error', 'missing_messages'))
        return
      }

      // 流式不支持：明确拒绝（mock 永远回完整 JSON，不实现 SSE）
      if (wantsStream) {
        state.faults.streamUnsupported++
        finalize(400, errorPayload('stream=true is not supported by mock-dsapi (non-streaming JSON only)', 'invalid_request_error', 'stream_unsupported'), { fault: 'streamUnsupported' })
        return
      }

      // 故障注入 1：不支持 JSON 模式
      if (noJsonMode && wantsJson) {
        state.faults.noJsonMode++
        finalize(400, errorPayload('response_format is not supported by this model (mock noJsonMode)', 'invalid_request_error', 'response_format_unsupported'), { fault: 'noJsonMode' })
        return
      }

      // 故障注入 2：前 N 个请求失败
      if (state.failedInjected < failFirstN) {
        state.failedInjected++
        state.faults.failFirstN++
        finalize(503, errorPayload('mock injected failure (failFirstN)', 'server_error', 'mock_failure'), { fault: 'failFirstN' })
        return
      }

      // 正常应答
      const built = buildAnswer(taskName, promptText, scenario, wantsJson)
      const isKnownTask = KNOWN_KINDS.includes(kind)
      const full: string = typeof built.answer === 'string' ? built.answer : JSON.stringify(built.answer)
      let content = full
      let finishReason = 'stop'
      let fault: string | null = null
      let candidates = countCandidates(built.answer)

      // 续写：调用方把上一轮的半截输出作为 assistant 消息带回来 → 只回剩余部分（finish_reason=stop）
      const prefix = continuationPrefix(body, full)
      if (prefix) {
        content = full.slice(prefix.length)
        entry.continued = true
      } else if (isKnownTask && truncateOnce && !state.truncated) {
        // 故障注入 3：首个带 TASK 的正常应答砍半（半截 JSON + finish_reason=length）
        state.truncated = true
        state.faults.truncateOnce++
        content = truncateContent(full)
        finishReason = 'length'
        fault = 'truncateOnce'
        candidates = 0
      }

      const promptChars = promptText.length
      const payload = {
        id: `chatcmpl-mock-${index}`,
        object: 'chat.completion',
        created: MOCK_CREATED,
        model: model ?? modelId,
        system_fingerprint: 'mock-dsapi',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content },
            finish_reason: finishReason,
            logprobs: null,
          },
        ],
        usage: {
          prompt_tokens: estimateTokens(promptChars),
          completion_tokens: estimateTokens(content.length),
          total_tokens: estimateTokens(promptChars) + estimateTokens(content.length),
        },
      }
      finalize(200, payload, { finishReason, candidates, fault, contentChars: content.length })
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    state.requests++
    const method = (req.method ?? 'GET').toUpperCase()
    const route = routeOf(req.url)
    const head = method === 'HEAD'
    const reply = (status: number, body: unknown, extraHeaders?: Record<string, string>): void => {
      if (head) sendJsonHead(res, status, body, extraHeaders)
      else sendJson(res, status, body, extraHeaders)
    }

    if (route === '/models') {
      // HEAD 当 GET 处理（探活用，只回头）
      if (method !== 'GET' && !head) {
        reply(405, errorPayload('method not allowed', 'invalid_request_error', 'method_not_allowed'), { allow: 'GET' })
        return
      }
      reply(200, {
        object: 'list',
        data: [{ id: modelId, object: 'model', created: MOCK_CREATED, owned_by: 'mock' }],
      })
      return
    }

    if (route === '/chat/completions') {
      if (method !== 'POST') {
        reply(405, errorPayload('method not allowed', 'invalid_request_error', 'method_not_allowed'), { allow: 'POST' })
        return
      }
      await handleChat(req, res)
      return
    }

    if (route === '/' || route === '/health') {
      reply(200, { status: 'ok', service: 'mock-dsapi', model: modelId })
      return
    }

    reply(404, errorPayload(`not found: ${route}`, 'invalid_request_error', 'not_found'))
  }

  // ---- 起服务
  const server: Server = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      try {
        if (!res.headersSent) sendJson(res, 500, errorPayload(`mock-dsapi internal error: ${errText(e)}`, 'server_error', 'mock_internal'))
        else res.end()
      } catch {
        // 响应已不可写，忽略
      }
    })
  })

  await new Promise<void>((res, rej) => {
    const onError = (e: Error): void => {
      server.removeListener('listening', onListening)
      rej(e)
    }
    const onListening = (): void => {
      server.removeListener('error', onError)
      res()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(wantPort, host)
  })

  const addr = server.address()
  const port = typeof addr === 'object' && addr !== null ? addr.port : wantPort
  const hostPart = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  const baseUrl = `http://${hostPart}:${port}/v1`

  let closed = false
  function close(): Promise<void> {
    if (closed) return Promise.resolve()
    closed = true
    return new Promise<void>((res, rej) => {
      try {
        server.closeIdleConnections?.()
        server.closeAllConnections?.()
      } catch {
        // 忽略：尽力而为
      }
      server.close((err) => {
        if (err) rej(err)
        else res()
      })
    })
  }

  stderrLine(
    `[mock-dsapi] listening ${baseUrl} model=${modelId} scenario=${info.path || '(none)'} loaded=${info.loaded}` +
      ` candidates=${info.candidates} failFirstN=${failFirstN} truncateOnce=${truncateOnce} noJsonMode=${noJsonMode} slowMs=${slowMs}`,
  )

  const handle_: MockDsapiHandle = {
    baseUrl,
    host,
    port,
    get calls() {
      return state.chatRequests
    },
    log,
    get stats(): MockDsapiStats {
      return {
        calls: state.chatRequests,
        requests: state.requests,
        ok: state.ok,
        errors: state.errors,
        faults: { ...state.faults },
        byTask: { ...state.byTask },
      }
    },
    scenario: info,
    close,
  }
  return handle_
}

// ---------------------------------------------------------------- CLI

const USAGE = [
  '用法: node tools/mock-dsapi.ts [选项]',
  '',
  '  起一个本地 OpenAI 兼容假端点（mock-dsapi）。stdout 第一行打印 baseUrl，其余日志走 stderr。',
  '',
  '  --port <n>          监听端口（默认 0 = 自动分配）',
  '  --host <h>          监听地址（默认 127.0.0.1）',
  '  --model <id>        /v1/models 暴露的模型 id（默认 mock）',
  '  --scenario <file>   场景 JSON（默认 eval/fixtures/mock-candidates.json，缺失用内置空表）',
  '  --no-scenario       不读任何场景文件（内置空表）',
  '  --fail-first-n <n>  前 n 个 chat 请求返回 503',
  '  --truncate-once     第一个带 TASK 的正常应答砍半（finish_reason=length）',
  '  --no-json-mode      请求带 response_format 时返回 400',
  '  --slow-ms <n>       每个 chat 请求延迟 n 毫秒',
  '  --quiet             不往 stderr 打请求日志',
  '  --help, -h          显示帮助',
].join('\n')

export function parseMockCliArgs(argv: string[]): { opts: MockDsapiOptions; help: boolean; error?: string } {
  const opts: MockDsapiOptions = {}
  let error: string | undefined
  for (let i = 0; i < argv.length && !error; i++) {
    const a = argv[i]
    // 取选项值：越界 / 下一个以 `--` 开头 → 报错（不再静默吃成空串）
    const takeValue = (flag: string): string | null => {
      const v = argv[i + 1]
      if (v === undefined || v.startsWith('--')) {
        error = `${flag} 缺少参数值`
        return null
      }
      i++
      return v
    }
    const assign = (name: 'port' | 'host' | 'model' | 'scenarioPath' | 'failFirstN' | 'slowMs', raw: string): void => {
      if (error) return
      if (name === 'port' || name === 'failFirstN' || name === 'slowMs') {
        const n = Number(raw)
        if (raw.trim() === '' || !Number.isInteger(n) || n < 0) {
          error = `--${name === 'failFirstN' ? 'fail-first-n' : name === 'slowMs' ? 'slow-ms' : 'port'} 需要非负整数，收到 ${JSON.stringify(raw)}`
          return
        }
        if (name === 'port') {
          if (n > 65535) {
            error = `--port 超出范围: ${n}`
            return
          }
          opts.port = n
          return
        }
        opts[name] = n
        return
      }
      if (name === 'scenarioPath') {
        if (raw === '') {
          error = '--scenario 需要非空路径（要不读场景请用 --no-scenario）'
          return
        }
        opts.scenarioPath = raw
        return
      }
      if (name === 'host') {
        opts.host = raw.trim() === '' ? '127.0.0.1' : raw
        return
      }
      if (raw.trim() === '') {
        error = '--model 需要非空值'
        return
      }
      opts.model = raw
    }

    if (a === '--help' || a === '-h') return { opts, help: true }
    else if (a === '--port') { const v = takeValue('--port'); if (v !== null) assign('port', v) }
    else if (a.startsWith('--port=')) assign('port', a.slice('--port='.length))
    else if (a === '--host') { const v = takeValue('--host'); if (v !== null) assign('host', v) }
    else if (a.startsWith('--host=')) assign('host', a.slice('--host='.length))
    else if (a === '--model') { const v = takeValue('--model'); if (v !== null) assign('model', v) }
    else if (a.startsWith('--model=')) assign('model', a.slice('--model='.length))
    else if (a === '--scenario') { const v = takeValue('--scenario'); if (v !== null) assign('scenarioPath', v) }
    else if (a.startsWith('--scenario=')) assign('scenarioPath', a.slice('--scenario='.length))
    else if (a === '--no-scenario') opts.scenarioPath = null
    else if (a === '--fail-first-n') { const v = takeValue('--fail-first-n'); if (v !== null) assign('failFirstN', v) }
    else if (a.startsWith('--fail-first-n=')) assign('failFirstN', a.slice('--fail-first-n='.length))
    else if (a === '--truncate-once') opts.truncateOnce = true
    else if (a === '--no-json-mode') opts.noJsonMode = true
    else if (a === '--slow-ms') { const v = takeValue('--slow-ms'); if (v !== null) assign('slowMs', v) }
    else if (a.startsWith('--slow-ms=')) assign('slowMs', a.slice('--slow-ms='.length))
    else if (a === '--quiet') opts.quiet = true
    else error = `未知参数 ${a}`
  }
  if (error) return { opts, help: false, error }
  return { opts, help: false }
}

export async function runMockCli(argv: string[]): Promise<number> {
  const parsed = parseMockCliArgs(argv)
  if (parsed.help) {
    process.stdout.write(USAGE + '\n')
    return 0
  }
  if (parsed.error) {
    process.stderr.write(`mock-dsapi: ${parsed.error}\n${USAGE}\n`)
    return 2
  }
  const handle = await startMockDsapi(parsed.opts)
  process.stdout.write(handle.baseUrl + '\n')
  return await new Promise<number>((resolveCode) => {
    let stopping = false
    const stop = (): void => {
      if (stopping) return
      stopping = true
      handle.close().then(
        () => resolveCode(0),
        () => resolveCode(0),
      )
    }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    // Windows 无 POSIX 信号：父进程 child.kill('SIGTERM') 直接 TerminateProcess（exit code=null），
    // 不会触发上面的 SIGTERM 处理器。stdin 行指令 SIGTERM 提供跨平台优雅关闭通道。
    process.stdin.on('data', (chunk: Buffer) => {
      if (chunk.toString('utf8').split(/\r?\n/).some((line) => line.trim() === 'SIGTERM')) stop()
    })
    process.stdin.unref()
  })
}


function isMainModule(): boolean {
  return isEntryModule(import.meta.url)
}

if (isMainModule()) {
  runMockCli(process.argv.slice(2)).then(
    (code) => {
      if (code !== 0) process.exitCode = code
    },
    (e: unknown) => {
      process.stderr.write(`mock-dsapi: 启动失败: ${errText(e)}\n`)
      process.exitCode = 1
    },
  )
}

// 显式导出候选类型，便于测试 / 调用方写场景时复用（不参与运行时）
export type { MockCandidate, MockScenario, MockTaskKind }
