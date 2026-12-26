/**
 * tests/llm.test.ts —— B0-01 验收：LLM 层（LlmClient / json-repair / continue / doctor / runtime.json）。
 *
 * 全部用 node:http 起本地桩（127.0.0.1 随机端口），不连外网、不用第三方依赖。
 * 覆盖：正常 JSON、400 去 json 重试（粘性记忆）、围栏 / 废话 / 尾逗号 / 单引号的 JSON 修复、
 *       chatJson 解析失败重跑 ≤2 次、finish_reason=length 续写拼接（含重合去重 + 最多 4 次）、
 *       超时重试 / 网络错误重试 / 重试耗尽、非配置主机（含换端口 / 非 http(s)）被拒、
 *       doctor 探测（成功与全失败回退、不抛）、runtime.json 读写与归一化。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LlmClient, isResponseFormatError, DEFAULT_TIMEOUT_MS } from '../src/llm/client.ts'
import { extractJson, repairJson, parseJsonLoose, stripFences } from '../src/llm/json-repair.ts'
import {
  CONTINUE_MAX, CONTINUE_TAIL_CHARS, CONTINUE_MEANINGFUL_MIN_LEN, tailOf, overlapLength, isMeaningfulOverlap, spliceContinue, buildContinueMessages,
} from '../src/llm/continue.ts'
import { runDoctor, Doctor, detectSource, numberFromError } from '../src/llm/doctor.ts'
import {
  readRuntime, writeRuntime, normalizeRuntime, runtimePath, defaultRuntime, defaultContextBudget, RUNTIME_FILE,
} from '../src/config/runtime.ts'
import type { RuntimeInfo } from '../src/config/runtime.ts'
import type { ChatMessage } from '../src/llm/types.ts'
import { BrError } from '../src/util/errors.ts'

// ---------------------------------------------------------------- 本地桩

interface StubRequest { method: string; url: string; headers: Record<string, string | string[] | undefined>; body: any; text: string }
interface StubReply { status?: number; json?: unknown; text?: string; delayMs?: number; destroy?: boolean }
interface StubReplyHeaders { headers?: Record<string, string> }
type Handler = (req: StubRequest) => StubReply | Promise<StubReply>
interface StubHandle { origin: string; baseUrl: string; requests: StubRequest[]; close(): Promise<void> }

function sleep(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)) }

async function startStub(handler: Handler): Promise<StubHandle> {
  const requests: StubRequest[] = []
  const server = createServer((inc: IncomingMessage, out: ServerResponse) => {
    const chunks: Buffer[] = []
    inc.on('data', (c: Buffer) => chunks.push(c))
    inc.on('end', () => {
      void (async () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let body: any = null
        try { body = text ? JSON.parse(text) : null } catch { body = null }
        const req: StubRequest = { method: inc.method ?? 'GET', url: inc.url ?? '/', headers: inc.headers, body, text }
        requests.push(req)
        let reply: StubReply
        try { reply = await handler(req) } catch (e) { reply = { status: 500, json: { error: { message: String(e) } } } }
        if (reply.delayMs && reply.delayMs > 0) await sleep(reply.delayMs)
        try {
          if (reply.destroy) { out.destroy(); return }
          if (out.writableEnded || out.destroyed) return
          const status = reply.status ?? 200
          const payload = reply.text !== undefined ? reply.text : JSON.stringify(reply.json ?? {})
          out.writeHead(status, { 'content-type': 'application/json', ...((reply as StubReplyHeaders).headers ?? {}) })
          out.end(payload)
        } catch { /* 客户端已中止：忽略 */ }
      })()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0
  let closed = false
  const close = (): Promise<void> => {
    if (closed) return Promise.resolve()
    closed = true
    return new Promise<void>((resolve) => {
      try { server.closeAllConnections?.() } catch { /* noop */ }
      server.close(() => resolve())
    })
  }
  const origin = `http://127.0.0.1:${port}`
  return { origin, baseUrl: `${origin}/v1`, requests, close }
}

async function withStub<T>(handler: Handler, fn: (stub: StubHandle) => Promise<T>): Promise<T> {
  const stub = await startStub(handler)
  try { return await fn(stub) } finally { await stub.close() }
}

/** OpenAI 风格 chat.completion 响应体。 */
function completion(content: string, o: { finishReason?: string; reasoning?: string; promptTokens?: number; completionTokens?: number; rawUsage?: boolean } = {}): Record<string, unknown> {
  const message: Record<string, unknown> = { role: 'assistant', content }
  if (o.reasoning !== undefined) message.reasoning_content = o.reasoning
  const out: Record<string, unknown> = {
    id: 'chatcmpl-stub',
    object: 'chat.completion',
    model: 'stub-model',
    choices: [{ index: 0, message, finish_reason: o.finishReason ?? 'stop' }],
  }
  if (o.rawUsage !== true) out.usage = { prompt_tokens: o.promptTokens ?? 10, completion_tokens: o.completionTokens ?? 10 }
  return out
}

function isModelsPath(url: string): boolean { return url.replace(/\/+$/, '').endsWith('/models') }

function assertBrCode(sync: () => unknown, code: string): void {
  assert.throws(sync, (e: unknown) => {
    assert.ok(e instanceof BrError, `期望 BrError，实际 ${String(e)}`)
    assert.equal((e as BrError).code, code)
    return true
  })
}

async function assertRejectsCode(p: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof BrError, `期望 BrError，实际 ${String(e)}`)
    assert.equal((e as BrError).code, code)
    return true
  })
}

const MSG: ChatMessage[] = [{ role: 'user', content: '请审读这一段。' }]

// ---------------------------------------------------------------- json-repair：extractJson

test('extractJson：围栏 JSON / 前后废话剥离 / 嵌套与字符串内括号', () => {
  assert.deepEqual(extractJson('{"a":1,"b":"x"}'), { a: 1, b: 'x' })
  assert.deepEqual(extractJson('```json\n{"a": 1}\n```'), { a: 1 })
  assert.deepEqual(extractJson('```\n[1, 2, 3]\n```'), [1, 2, 3])
  // 前后废话
  assert.deepEqual(extractJson('好的，以下是结果：\n{"ok": true, "items": [1, 2]}\n以上，希望有帮助。'), { ok: true, items: [1, 2] })
  // 字符串里的括号 / 转义引号不能打乱平衡扫描
  assert.deepEqual(extractJson('prefix {"s": "a } b ] c \\" still", "n": {"deep": [1, {"k": "}"}]}} suffix'), { s: 'a } b ] c " still', n: { deep: [1, { k: '}' }] } })
  // 多个片段：取第一个可解析的
  assert.deepEqual(extractJson('提示 {不是 json} 然后 {"real": 1}'), { real: 1 })
  // 顶层数组 + 围栏外的废话
  assert.deepEqual(extractJson('结果如下：\n```json\n[{"id": 1}, {"id": 2}]\n```\n完毕'), [{ id: 1 }, { id: 2 }])
  // 非 JSON
  assert.equal(extractJson('这不是 JSON，只是一段文字。'), null)
  assert.equal(extractJson(''), null)
  assert.equal(extractJson('   '), null)
  // extractJson 严格：非法形态返回 null（修复归 repairJson）
  assert.equal(extractJson('{"a": 1,}'), null)
  assert.equal(extractJson("{'a': 1}"), null)
})

test('stripFences：闭合围栏与未闭合围栏（截断输出）', () => {
  assert.deepEqual(stripFences('x\n```json\n{"a":1}\n```\ny'), ['{"a":1}\n'])
  const open = stripFences('x\n```json\n{"a": 1, "b": "cut off')
  assert.equal(open.length, 1)
  assert.ok(open[0]!.includes('"cut off'))
})

// ---------------------------------------------------------------- json-repair：repairJson

test('repairJson：尾逗号 / 单引号 / 未加引号的键 / 注释 / Python 字面量 / 弯引号', () => {
  const cases: Array<[string, unknown]> = [
    ['{"a": 1, "b": [1, 2,],}', { a: 1, b: [1, 2] }],
    ["{'a': 1, 'b': 'x',}", { a: 1, b: 'x' }],
    ['{a: 1, b: "x", c: [1, 2,]}', { a: 1, b: 'x', c: [1, 2] }],
    ['{\n  // 注释\n  "a": 1, /* 块注释 */\n  "b": 2\n}', { a: 1, b: 2 }],
    ['{"ok": True, "missing": None, "no": False}', { ok: true, missing: null, no: false }],
    ['{“a”: 1, “b”: “中文”}', { a: 1, b: '中文' }],
    ['```json\n{"a": 1, "b": 2,}\n```', { a: 1, b: 2 }],
  ]
  for (const [input, want] of cases) {
    const fixed = repairJson(input)
    assert.ok(fixed !== null, `应可修复：${input}`)
    assert.deepEqual(JSON.parse(fixed!), want, `修复结果不符：${input}`)
  }
  // 完全不是 JSON → null
  assert.equal(repairJson('完全不是 JSON'), null)
  assert.equal(repairJson(''), null)
  // 合法输入原样返回（不重序列化）
  assert.equal(repairJson('{"a":1}'), '{"a":1}')
})

test('repairJson：截断输出补全（未闭合括号 / 半截字符串 / 半截成员）', () => {
  const t1 = repairJson('{"a": 1, "b": [1, 2, {"c": "trunc')
  assert.ok(t1 !== null)
  assert.deepEqual(JSON.parse(t1!), { a: 1, b: [1, 2, { c: 'trunc' }] })

  const t2 = repairJson('```json\n{"findings": [{"id": "f1", "msg": "ok"}, {"id": "f2", "msg": "cut')
  assert.ok(t2 !== null)
  const v2 = JSON.parse(t2!) as { findings: unknown[] }
  assert.equal(v2.findings.length, 2)

  // 半截成员（key 后面没值）→ 丢弃或置 null，但不抛
  const t3 = repairJson('{"a": 1, "b": ')
  assert.ok(t3 !== null)
  assert.deepEqual(JSON.parse(t3!), { a: 1, b: null })
})

test('parseJsonLoose：严格失败走后修复，并标 repaired', () => {
  const strict = parseJsonLoose('{"a":1}')
  assert.ok(strict && strict.repaired === false)
  const loose = parseJsonLoose("{'a': 10, 'b': [1,2,],}")
  assert.ok(loose && loose.repaired === true)
  assert.deepEqual(loose!.value, { a: 10, b: [1, 2] })
  assert.equal(parseJsonLoose('no json here'), null)
})

// ---------------------------------------------------------------- continue 纯函数

test('continue：tailOf 取末尾 300 字', () => {
  assert.equal(tailOf('abc', 3), 'abc')
  assert.equal(tailOf('abcdef', 3), 'def')
  const long = '甲'.repeat(500) + '乙'.repeat(300)
  const t = tailOf(long)
  assert.equal(t.length, CONTINUE_TAIL_CHARS)
  assert.equal(t, '乙'.repeat(300))
})

test('continue：overlapLength / spliceContinue 去重对齐', () => {
  assert.equal(overlapLength('hello world', 'world peace'), 5)
  assert.equal(spliceContinue('hello world', 'world peace'), 'hello world peace')
  // 无重合 → 直接拼
  assert.equal(spliceContinue('abc', 'xyz'), 'abcxyz')
  // 模型重说了一整段 → 整段去重
  const prev = '{"items":[{"id":1},{"id":2}'
  const next = '{"items":[{"id":1},{"id":2},{"id":3}]}'
  assert.equal(spliceContinue(prev, next), next)
  // 续写为空 → 原样
  assert.equal(spliceContinue('abc', ''), 'abc')
  assert.equal(spliceContinue('', 'abc'), 'abc')
})

test('continue：buildContinueMessages 带上已产出末尾 300 字 + 续写指令', () => {
  const accumulated = 'X'.repeat(1000) + 'TAIL_CHARACTERS_END'
  const msgs = buildContinueMessages(MSG, accumulated, { round: 1, json: true })
  assert.equal(msgs.length, MSG.length + 2)
  assert.equal(msgs[msgs.length - 2]!.role, 'assistant')
  assert.equal(msgs[msgs.length - 2]!.content, accumulated)
  const instr = msgs[msgs.length - 1]!
  assert.equal(instr.role, 'user')
  assert.ok(instr.content.includes(tailOf(accumulated, CONTINUE_TAIL_CHARS)))
  assert.ok(instr.content.includes('TAIL_CHARACTERS_END'))
  // 非 JSON 模式提示词里不出现「围栏」字样
  const plain = buildContinueMessages(MSG, 'abc', { json: false })
  assert.ok(!plain[plain.length - 1]!.content.includes('围栏'))
})

// ---------------------------------------------------------------- client：正常 JSON 调用

test('client：正常 chat（POST {baseUrl}/chat/completions、鉴权头、温度、max_tokens、json 模式）', async () => {
  await withStub(() => ({ json: completion('{"ok":true}') }), async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', apiKey: 'sk-test', retryDelayMs: 1 })
    const r = await client.chat([{ role: 'system', content: '你是审读员。' }, ...MSG], { temperature: 0.3, json: true, maxTokens: 128 })
    assert.equal(r.content, '{"ok":true}')
    assert.equal(r.finishReason, 'stop')
    assert.equal(r.calls, 1)
    assert.equal(r.continued, 0)
    assert.deepEqual(r.usage, { promptTokens: 10, completionTokens: 10 })
    // 口径（rev-b0-01c 缺陷 1）：calls = 真实发出的 HTTP（拿到 Response 或超时）；
    // 连接被拒 / DNS 失败不发 HTTP → 记 failed，不计 calls。
    assert.deepEqual(client.stats, { calls: 1, retries: 0, reruns: 0, failed: 0 })

    assert.equal(stub.requests.length, 1)
    const req = stub.requests[0]!
    assert.equal(req.method, 'POST')
    assert.equal(req.url, '/v1/chat/completions')
    assert.equal(req.headers.authorization, 'Bearer sk-test')
    assert.equal(req.body.model, 'stub-model')
    assert.equal(req.body.temperature, 0.3)
    assert.equal(req.body.max_tokens, 128)
    assert.deepEqual(req.body.response_format, { type: 'json_object' })
    assert.equal(req.body.messages.length, 2)
    assert.equal(req.body.messages[0].role, 'system')
    assert.equal(req.body.stream, false)
  })
})

test('client：非 json 调用不带 response_format；无 apiKey 不带 authorization；reasoning_content 透传', async () => {
  await withStub(() => ({ json: completion('纯文本', { reasoning: '思考过程' }) }), async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    const r = await client.chat(MSG)
    assert.equal(r.content, '纯文本')
    assert.equal(r.reasoningContent, '思考过程')
    const req = stub.requests[0]!
    assert.equal(req.body.response_format, undefined)
    assert.equal(req.body.temperature, undefined)
    assert.equal(req.body.max_tokens, undefined)
    assert.equal(req.headers.authorization, undefined)
  })
})

test('client：chat 空 messages 抛 LLM_BAD_INPUT；坏 baseUrl 构造期抛 LLM_BAD_BASE_URL', async () => {
  assertBrCode(() => new LlmClient({ baseUrl: 'not a url', model: 'm' }), 'LLM_BAD_BASE_URL')
  assertBrCode(() => new LlmClient({ baseUrl: 'ftp://127.0.0.1:1/v1', model: 'm' }), 'LLM_BAD_BASE_URL')
  assertBrCode(() => new LlmClient({ baseUrl: '', model: 'm' }), 'LLM_BAD_BASE_URL')
  const client = new LlmClient({ baseUrl: 'http://127.0.0.1:1/v1', model: 'm' })
  await assertRejectsCode(client.chat([]), 'LLM_BAD_INPUT')
})

// ---------------------------------------------------------------- client：json 模式 400 → 去 response_format 重试

test('client：json 模式 400 → 去掉 response_format 重试（calls=2、retries=1），之后粘性不再发送', async () => {
  await withStub((req) => {
    if (req.body && req.body.response_format !== undefined) {
      return { status: 400, json: { error: { message: 'response_format is not supported by this model', type: 'invalid_request_error', code: 'response_format_unsupported' } } }
    }
    return { json: completion('{"ok":true}') }
  }, async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    const r = await client.chat(MSG, { json: true })
    assert.equal(r.content, '{"ok":true}')
    assert.equal(client.stats.calls, 2)
    assert.equal(client.stats.retries, 1)
    assert.equal(client.jsonModeSupported, false)
    assert.equal(stub.requests.length, 2)
    assert.deepEqual(stub.requests[0]!.body.response_format, { type: 'json_object' })
    assert.equal(stub.requests[1]!.body.response_format, undefined)
    // 第二次 chat：不再发送 response_format，也不再多算 retries
    const r2 = await client.chat(MSG, { json: true })
    assert.equal(r2.content, '{"ok":true}')
    assert.equal(client.stats.calls, 3)
    assert.equal(client.stats.retries, 1)
    assert.equal(stub.requests[2]!.body.response_format, undefined)
  })
})

test('client：chatJson 在 400 降级后仍能取到 JSON（值 + result）', async () => {
  await withStub((req) => {
    if (req.body && req.body.response_format !== undefined) return { status: 400, json: { error: { message: 'no json mode' } } }
    return { json: completion('{"candidates":[{"quote":"甲"}]}') }
  }, async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    const { value, result } = await client.chatJson<{ candidates: { quote: string }[] }>(MSG)
    assert.equal(value.candidates[0]!.quote, '甲')
    assert.equal(result.calls, 2) // 400 + 降级后的 1 次（result.calls = 该次 chat 实际发出的 HTTP 数）
    assert.equal(client.stats.calls, 2)
    assert.equal(client.stats.retries, 1)
    assert.equal(client.stats.reruns, 0)
  })
})

// ---------------------------------------------------------------- client：chatJson 围栏 / 修复 / 重跑

test('chatJson：围栏 + 前后废话的 JSON 直接抽取成功（reruns=0）', async () => {
  await withStub(() => ({
    json: completion('好的，审读结论如下：\n```json\n{"candidates":[{"quote":"第一句"}],"note":"含 } 与 ] 的字符串"}\n```\n以上。'),
  }), async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    const { value, result } = await client.chatJson<{ candidates: { quote: string }[]; note: string }>(MSG)
    assert.equal(value.candidates[0]!.quote, '第一句')
    assert.equal(value.note, '含 } 与 ] 的字符串')
    assert.equal(result.content.includes('```'), true)
    assert.equal(client.stats.calls, 1)
    assert.equal(client.stats.reruns, 0)
  })
})

test('chatJson：围栏 + 尾逗号 + 单引号的坏 JSON 走 repairJson 修复成功', async () => {
  await withStub(() => ({ json: completion("```json\n{'candidates': [{'quote': '甲',},], 'total': 1,}\n```") }), async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    const { value } = await client.chatJson<{ candidates: { quote: string }[]; total: number }>(MSG)
    assert.equal(value.total, 1)
    assert.equal(value.candidates[0]!.quote, '甲')
    assert.equal(client.stats.reruns, 0) // 修复成功不算重跑
    assert.equal(client.stats.calls, 1)
  })
})

test('chatJson：截断的 JSON 修复成功（length 续写之后仍可解析）', async () => {
  const full = '{"candidates":[{"quote":"甲乙丙丁戊己庚辛壬癸子丑寅卯"}],"total":1}'
  const half = Math.floor(full.length / 2)
  let n = 0
  await withStub((req) => {
    n++
    if (n === 1) return { json: completion(full.slice(0, half), { finishReason: 'length' }) }
    // 续写：把剩余部分补齐（模拟模型继续输出）
    const lastAssistant = [...(req.body.messages as ChatMessage[])].reverse().find(m => m.role === 'assistant')?.content ?? ''
    return { json: completion(full.slice(lastAssistant.length), { finishReason: 'stop' }) }
  }, async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    const { value, result } = await client.chatJson<{ candidates: { quote: string }[]; total: number }>(MSG)
    assert.equal(value.candidates[0]!.quote, '甲乙丙丁戊己庚辛壬癸子丑寅卯')
    assert.equal(value.total, 1)
    assert.equal(result.continued, 1)
    assert.equal(client.stats.calls, 2)
    assert.equal(client.stats.reruns, 0)
  })
})

test('chatJson：解析失败 → 重跑（带纠偏消息）最多 2 次；第 3 次成功则 reruns=2、calls=3', async () => {
  let n = 0
  await withStub(() => {
    n++
    if (n === 1) return { json: completion('抱歉，我无法给出 JSON。') }
    if (n === 2) return { json: completion('还是不行，只是文字。') }
    return { json: completion('{"ok":true,"n":3}') }
  }, async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    const { value } = await client.chatJson<{ ok: boolean; n: number }>(MSG)
    assert.deepEqual(value, { ok: true, n: 3 })
    assert.equal(client.stats.reruns, 2)
    assert.equal(client.stats.calls, 3)
    assert.equal(stub.requests.length, 3)
    // 重跑请求带一条纠偏 user 消息
    assert.equal(stub.requests[1]!.body.messages.length, MSG.length + 1)
    assert.equal(stub.requests[1]!.body.messages[MSG.length].role, 'user')
    assert.ok(String(stub.requests[1]!.body.messages[MSG.length].content).includes('JSON'))
  })
})

test('chatJson：一直无法解析 → 重跑 2 次后抛 LLM_JSON_INVALID（calls=3、reruns=2）', async () => {
  await withStub(() => ({ json: completion('完全没有 JSON 的文字。') }), async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    await assertRejectsCode(client.chatJson(MSG), 'LLM_JSON_INVALID')
    assert.equal(client.stats.calls, 3)
    assert.equal(client.stats.reruns, 2)
    assert.equal(stub.requests.length, 3)
  })
})

// ---------------------------------------------------------------- client：finish_reason=length 续写拼接

test('client：finish_reason=length → 续写拼接（带末尾 300 字，continued=1、calls=2）', async () => {
  const full = '{"items":[1,2,3,4,5,6,7,8,9,10],"summary":"完毕"}'
  const cut = 20
  let n = 0
  await withStub((req) => {
    n++
    if (n === 1) return { json: completion(full.slice(0, cut), { finishReason: 'length' }) }
    // 续写请求：messages 里带 assistant 半截输出 + 带末尾 300 字的续写指令
    const msgs = req.body.messages as ChatMessage[]
    const last = msgs[msgs.length - 2]!
    assert.equal(last.role, 'assistant')
    assert.equal(last.content, full.slice(0, cut))
    assert.ok(msgs[msgs.length - 1]!.content.includes(full.slice(0, cut)))
    return { json: completion(full.slice(cut), { finishReason: 'stop' }) }
  }, async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    const r = await client.chat(MSG, { json: true })
    assert.equal(r.content, full)
    assert.equal(r.continued, 1)
    assert.equal(r.calls, 2)
    assert.equal(r.finishReason, 'stop')
    assert.equal(client.stats.calls, 2)
    assert.equal(client.stats.retries, 0)
    assert.equal(stub.requests.length, 2)
  })
})

test('client：续写重合部分去重（模型复述断点前的字符）', async () => {
  let n = 0
  await withStub(() => {
    n++
    if (n === 1) return { json: completion('第一段内容：甲乙丙丁戊己庚辛', { finishReason: 'length' }) }
    return { json: completion('戊己庚辛壬癸子丑', { finishReason: 'stop' }) } // 前 4 字与已产出结尾重合
  }, async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    const r = await client.chat(MSG)
    assert.equal(r.content, '第一段内容：甲乙丙丁戊己庚辛壬癸子丑')
    assert.equal(r.continued, 1)
    assert.equal(r.calls, 2)
  })
})

test('client：续写最多 4 次（一直 length 时 calls=5、continued=4 后停止并保留 finishReason=length）', async () => {
  await withStub(() => ({ json: completion('甲乙丙丁戊己庚辛壬癸', { finishReason: 'length' }) }), async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    const r = await client.chat(MSG)
    assert.equal(r.continued, CONTINUE_MAX)
    assert.equal(r.continued, 4)
    assert.equal(r.calls, 5)
    assert.equal(r.finishReason, 'length')
    assert.equal(stub.requests.length, 5)
    assert.equal(client.stats.calls, 5)
    assert.equal(client.stats.retries, 0) // 续写不算重试
  })
})

// ---------------------------------------------------------------- client：超时 / 网络错误重试

test('client：超时 → 重试（stats.retries=1、calls=2）；续写后超时同样可重试', async () => {
  let n = 0
  await withStub(() => {
    n++
    if (n === 1) return { json: completion('迟到'), delayMs: 400 }
    return { json: completion('{"ok":true}') }
  }, async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', timeoutMs: 60, maxRetries: 2, retryDelayMs: 1 })
    const r = await client.chat(MSG, { json: true })
    assert.equal(r.content, '{"ok":true}')
    assert.equal(client.stats.calls, 2)
    assert.equal(client.stats.retries, 1)
    assert.equal(stub.requests.length, 2)
  })
})

test('client：持续超时 → 重试 maxRetries 次后抛 LLM_TIMEOUT（calls=maxRetries+1）', async () => {
  await withStub(() => ({ json: completion('永远迟到'), delayMs: 400 }), async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', timeoutMs: 40, maxRetries: 1, retryDelayMs: 1 })
    await assertRejectsCode(client.chat(MSG), 'LLM_TIMEOUT')
    assert.equal(client.stats.calls, 2)
    assert.equal(client.stats.retries, 1)
    assert.equal(stub.requests.length, 2)
  })
})

test('client：503 可重试（failFirstN 类故障）；400（非 json 模式原因）不重试直接抛 LLM_HTTP', async () => {
  let n = 0
  await withStub(() => {
    n++
    if (n <= 2) return { status: 503, json: { error: { message: 'mock injected failure' } } }
    return { json: completion('ok') }
  }, async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', maxRetries: 2, retryDelayMs: 1 })
    const r = await client.chat(MSG)
    assert.equal(r.content, 'ok')
    assert.equal(client.stats.calls, 3)
    assert.equal(client.stats.retries, 2)

  })
  await withStub(() => ({ status: 400, json: { error: { message: 'invalid request' } } }), async (stub400) => {
    const c3 = new LlmClient({ baseUrl: stub400.baseUrl, model: 'stub-model', maxRetries: 3, retryDelayMs: 1 })
    await assertRejectsCode(c3.chat(MSG, { json: false }), 'LLM_HTTP')
    assert.equal(c3.stats.calls, 1) // 400 不重试
    assert.equal(c3.stats.retries, 0)
  })
})

test('client：网络错误（fetch 抛 TypeError）重试 maxRetries 次后成功；耗尽抛 LLM_NETWORK', async () => {
  const realFetch = globalThis.fetch
  const msgs: ChatMessage[] = [{ role: 'user', content: 'hi' }]
  await withStub(() => ({ json: completion('ok') }), async (stub) => {
    let n = 0
    const flaky: typeof fetch = async (input: any, init?: any) => {
      n++
      if (n <= 2) throw new TypeError('fetch failed: ECONNREFUSED')
      return realFetch(input, init)
    }
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', maxRetries: 3, retryDelayMs: 1, fetchImpl: flaky })
    const r = await client.chat(msgs)
    assert.equal(r.content, 'ok')
    // ECONNREFUSED = 连接被拒，**没有发出 HTTP** → 不计 calls，记 failed（rev-b0-01c 缺陷 1）。
    // 只有第 3 次（真正拿到 Response）计 1 次 calls。
    assert.equal(client.stats.calls, 1, '只有真正发出的 HTTP 才计 calls')
    assert.equal(client.stats.failed, 2, '连接被拒的 2 次记 failed')
    assert.equal(client.stats.retries, 2)

    let m = 0
    const dead: typeof fetch = async () => { m++; throw new TypeError('fetch failed: ECONNREFUSED') }
    const c2 = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', maxRetries: 1, retryDelayMs: 1, fetchImpl: dead })
    await assertRejectsCode(c2.chat(msgs), 'LLM_NETWORK')
    assert.equal(c2.stats.calls, 0, '全部连接被拒 → 没有发出任何 HTTP')
    assert.equal(c2.stats.failed, 2, '2 次尝试都记 failed')
    assert.equal(c2.stats.retries, 1)
    assert.equal(m, 2, '实际尝试次数不变（仍重试 maxRetries 次）')
  })
})

// ---------------------------------------------------------------- client：URL 白名单（只允许配置的 baseUrl 主机）

test('client：URL 白名单 —— 非配置主机 / 换端口 / 非 http(s) 一律 LLM_URL_REJECTED，且不发请求', async () => {
  await withStub(() => ({ json: completion('ok') }), async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    // 同步守卫
    assertBrCode(() => client.guardUrl('http://evil.example.com/v1/chat/completions'), 'LLM_URL_REJECTED')
    assertBrCode(() => client.guardUrl('https://127.0.0.1:1/v1/chat/completions'), 'LLM_URL_REJECTED') // 同主机换端口也拒
    assertBrCode(() => client.guardUrl('file:///etc/passwd'), 'LLM_URL_REJECTED')
    assertBrCode(() => client.guardUrl('ftp://127.0.0.1/v1/chat/completions'), 'LLM_URL_REJECTED')
    assertBrCode(() => client.guardUrl('http://127.0.0.1.evil.com/v1/chat/completions'), 'LLM_URL_REJECTED')
    // chat 的 url 覆盖也过同一道校验，且不发 HTTP
    await assertRejectsCode(client.chat(MSG, { url: 'http://evil.example.com/v1/chat/completions' }), 'LLM_URL_REJECTED')
    await assertRejectsCode(client.chatJson(MSG, { url: 'http://evil.example.com/v1/chat/completions' }), 'LLM_URL_REJECTED')
    assert.equal(stub.requests.length, 0)
    assert.equal(client.stats.calls, 0)
    // 同主机的相对路径允许
    const ok = await client.chat(MSG, { url: '/v1/chat/completions' })
    assert.equal(ok.content, 'ok')
    assert.equal(stub.requests.length, 1)
    assert.equal(stub.requests[0]!.url, '/v1/chat/completions')
  })
})

// ---------------------------------------------------------------- doctor

test('detectSource：环回 → mock；其它 → live', () => {
  assert.equal(detectSource('http://127.0.0.1:8080/v1'), 'mock')
  assert.equal(detectSource('http://localhost:8080/v1'), 'mock')
  assert.equal(detectSource('http://[::1]:8080/v1'), 'mock')
  assert.equal(detectSource('https://api.example.com/v1'), 'live')
  assert.equal(detectSource('http://10.0.0.5:8000/v1'), 'live')
  assert.equal(detectSource('garbage'), 'live')
})

test('numberFromError：从报错文本抽上下文 / 输出上限数字', () => {
  assert.equal(numberFromError("This model's maximum context length is 32768 tokens. However, your messages resulted in 40000 tokens.", 'context'), 32768)
  assert.equal(numberFromError('max_tokens must not exceed 1024', 'output'), 1024)
  assert.equal(numberFromError('没有数字的报错', 'context'), null)
  assert.equal(numberFromError('max_model_len=8192 exceeded', 'context'), 8192) // 只有 context 正则匹配 max_model_len
})

test('doctor：/models 元数据 + json 探针 + reasoning_effort 被拒 → RuntimeInfo', async () => {
  await withStub((req) => {
    if (isModelsPath(req.url)) return { json: { object: 'list', data: [{ id: 'stub-model', context_window: 65536, max_output_tokens: 8192 }] } }
    if (req.body && req.body.response_format !== undefined) return { json: completion('{"ok":true}') }
    if (req.body && req.body.reasoning_effort !== undefined) return { status: 400, json: { error: { message: 'unknown parameter: reasoning_effort' } } }
    return { json: completion('好的，这是关于图书审读的说明。', { promptTokens: 30, completionTokens: 20 }) }
  }, async (stub) => {
    const info = await runDoctor(stub.baseUrl, 'stub-model', 'sk-test', { timeoutMs: 3000 })
    assert.equal(info.baseUrl, stub.baseUrl)
    assert.equal(info.model, 'stub-model')
    assert.equal(info.contextWindow, 65536)
    assert.equal(info.maxOutputTokens, 8192)
    assert.equal(info.jsonMode, true)
    assert.equal(info.reasoningEffort, null)
    assert.ok(info.throughputOut > 0, 'throughputOut 应 > 0')
    assert.ok(info.throughputIn > 0, 'throughputIn 应 > 0')
    assert.equal(info.source, 'mock')
    assert.equal(info.arm, 'B')
    assert.equal(info.formatRequestId, null)
    assert.equal(info.formatCalls, 0)
    assert.equal(info.contextBudget.totalChars, 19600)
    assert.ok(!Number.isNaN(Date.parse(info.probedAt)))
    assert.ok(Array.isArray(info.warnings) && info.warnings.some(w => w.includes('reasoning_effort')))
    // /models 的 GET 带鉴权头
    const modelsReq = stub.requests.find(r => isModelsPath(r.url))!
    assert.equal(modelsReq.method, 'GET')
    assert.equal(modelsReq.headers.authorization, 'Bearer sk-test')
  })
})

test('doctor：端点拒 json 模式 / 拒大 max_tokens / 无 context 元数据 → 回退并记 warnings，不抛', async () => {
  await withStub((req) => {
    if (isModelsPath(req.url)) return { json: { object: 'list', data: [{ id: 'stub-model' }] } }
    const b = req.body ?? {}
    if (b.response_format !== undefined) return { status: 400, json: { error: { message: 'response_format is not supported' } } }
    if (typeof b.max_tokens === 'number' && b.max_tokens > 1024) return { status: 400, json: { error: { message: 'max_tokens must not exceed 1024' } } }
    if (b.reasoning_effort !== undefined && b.reasoning_effort !== 'low') return { status: 400, json: { error: { message: 'unsupported reasoning_effort' } } }
    return { json: completion('好', { promptTokens: 12, completionTokens: 3 }) }
  }, async (stub) => {
    const doctor = new Doctor({ timeoutMs: 3000 })
    const info = await doctor.run(stub.baseUrl, 'stub-model')
    assert.equal(info.jsonMode, false)
    assert.equal(info.reasoningEffort, 'low')
    assert.equal(info.maxOutputTokens, 1024)
    assert.equal(info.contextWindow, 32768) // 回退默认
    assert.equal(info.source, 'mock')
    assert.ok(Array.isArray(info.warnings))
    assert.ok(info.warnings!.some(w => w.includes('response_format')), '应记 jsonMode 降级 warning')
    assert.ok(info.warnings!.some(w => w.includes('contextWindow')), '应记 contextWindow 回退 warning')
    assert.ok(info.throughputOut > 0)
  })
})

test('doctor：端点不可达 → 全部回退默认值 + warnings，不抛', async () => {
  const tmp = await startStub(() => ({ json: {} }))
  const deadUrl = tmp.baseUrl
  await tmp.close()
  const info = await runDoctor(deadUrl, 'stub-model', undefined, { timeoutMs: 800 })
  assert.equal(info.contextWindow, 32768)
  assert.equal(info.maxOutputTokens, 4096)
  assert.equal(info.jsonMode, false)
  assert.equal(info.reasoningEffort, null)
  assert.equal(info.throughputIn, 0)
  assert.equal(info.throughputOut, 0)
  assert.equal(info.source, 'mock')
  assert.equal(info.formatRequestId, null)
  assert.equal(info.formatCalls, 0)
  assert.equal(info.contextBudget.level, 0)
  assert.ok(Array.isArray(info.warnings) && info.warnings.length > 0)
  assert.ok(!Number.isNaN(Date.parse(info.probedAt)))
})

test('doctor (D-074)：probeOk 结构化判活——能力探针降级仍 true，整体失败才 false', async () => {
  // 正常 chat 2xx + response_format 400 + throughput 0（可用端点的正常降级）
  await withStub((req) => {
    const hasJson = req.body && typeof req.body === 'object' && 'response_format' in req.body
    if (hasJson) return { status: 400, json: { error: { message: 'unsupported response_format' } } }
    return { status: 200, json: { choices: [{ message: { content: '{"ok":true}' } }], usage: { prompt_tokens: 5, completion_tokens: 0 } } }
  }, async (stub) => {
    const info = await runDoctor(stub.baseUrl, 'stub-model', undefined, { timeoutMs: 1000 })
    assert.equal(info.probeOk, true)
    assert.equal(info.jsonMode, false)
    assert.ok((info.warnings ?? []).some(w => /response_format|jsonMode/.test(w)))
  })
  // 全 500
  await withStub(() => ({ status: 500, json: { error: { message: 'boom' } } }), async (stub) => {
    const info = await runDoctor(stub.baseUrl, 'stub-model', undefined, { timeoutMs: 1000 })
    assert.equal(info.probeOk, false)
  })
})

test('doctor：端点全部 500 → 不抛，回退默认值', async () => {
  await withStub(() => ({ status: 500, json: { error: { message: 'boom' } } }), async (stub) => {
    const info = await runDoctor(stub.baseUrl, 'stub-model', undefined, { timeoutMs: 1000 })
    assert.equal(info.contextWindow, 32768)
    assert.equal(info.jsonMode, false)
    assert.ok(Array.isArray(info.warnings) && info.warnings.length > 0)
  })
})

// ---------------------------------------------------------------- runtime.json

test('runtime：defaultRuntime 字段齐全且顺序 = CONTRACTS §5 列表', () => {
  const info = defaultRuntime('http://127.0.0.1:9/v1', 'mock')
  assert.deepEqual(Object.keys(info), [
    'baseUrl', 'model', 'contextWindow', 'maxOutputTokens', 'jsonMode', 'reasoningEffort',
    'throughputIn', 'throughputOut', 'probedAt', 'source', 'arm', 'formatRequestId', 'formatCalls', 'contextBudget',
  ])
  assert.equal(info.contextWindow, 32768)
  assert.equal(info.maxOutputTokens, 4096)
  assert.equal(info.jsonMode, false)
  assert.equal(info.reasoningEffort, null)
  assert.equal(info.arm, 'B')
  assert.equal(info.formatRequestId, null)
  assert.equal(info.formatCalls, 0)
  assert.deepEqual(info.contextBudget, { totalChars: 19600, level: 0, cuts: [] })
  assert.deepEqual(defaultContextBudget(), { totalChars: 19600, level: 0, cuts: [] })
})

test('runtime：writeRuntime → readRuntime 往返（目录或文件路径均可），文件字段顺序固定', () => {
  const dir = mkdtempSync(join(tmpdir(), 'br-runtime-'))
  try {
    const info: RuntimeInfo = {
      baseUrl: 'http://127.0.0.1:1234/v1',
      model: 'mock',
      contextWindow: 32768,
      maxOutputTokens: 4096,
      jsonMode: true,
      reasoningEffort: 'low',
      throughputIn: 100.5,
      throughputOut: 42.25,
      probedAt: '2026-12-18T00:00:00.000Z',
      source: 'mock',
      arm: 'A+',
      formatRequestId: null,
      formatCalls: 0,
      contextBudget: { totalChars: 19600, level: 2, cuts: [{ step: 'affairs', from: 8, to: 3 }] },
    }
    const file = writeRuntime(dir, info)
    assert.equal(file, join(dir, RUNTIME_FILE))
    assert.ok(existsSync(file))
    const back = readRuntime(dir)
    assert.deepEqual(back, info)
    // 用文件路径读也可以
    assert.deepEqual(readRuntime(file), info)
    // 文件里字段顺序 = 固定顺序
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    assert.deepEqual(Object.keys(raw).slice(0, 14), [
      'baseUrl', 'model', 'contextWindow', 'maxOutputTokens', 'jsonMode', 'reasoningEffort',
      'throughputIn', 'throughputOut', 'probedAt', 'source', 'arm', 'formatRequestId', 'formatCalls', 'contextBudget',
    ])
    // 也接受直接给 .json 文件路径
    const file2 = join(dir, 'sub', 'runtime.json')
    writeRuntime(file2, info)
    assert.deepEqual(readRuntime(file2), info)
    assert.equal(runtimePath(dir), join(dir, RUNTIME_FILE))
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('runtime：readRuntime 缺失 → null；坏 JSON → BrError RUNTIME_INVALID；normalizeRuntime 缺字段补默认 / 未知字段保留', () => {
  const dir = mkdtempSync(join(tmpdir(), 'br-runtime-'))
  try {
    assert.equal(readRuntime(dir), null)
    writeFileSync(join(dir, RUNTIME_FILE), '{not json', 'utf8')
    assertBrCode(() => readRuntime(dir), 'RUNTIME_INVALID')

    const n = normalizeRuntime({ baseUrl: 'u', model: 'm', arm: 'Z', contextWindow: 'big', extraField: { keep: 1 }, precision: 'recall', warnings: ['w1', 3] })
    assert.equal(n.arm, 'B')
    assert.equal(n.contextWindow, 32768)
    assert.equal(n.maxOutputTokens, 4096)
    assert.equal(n.jsonMode, false)
    assert.equal(n.reasoningEffort, null)
    assert.equal(n.formatRequestId, null)
    assert.equal(n.formatCalls, 0)
    assert.equal(n.source, 'live')
    assert.equal(n.precision, 'recall')
    assert.deepEqual(n.warnings, ['w1'])
    assert.deepEqual((n as unknown as { extraField: unknown }).extraField, { keep: 1 })
    assert.equal(n.contextBudget.totalChars, 19600)

    assertBrCode(() => normalizeRuntime(null), 'RUNTIME_INVALID')
    assertBrCode(() => normalizeRuntime([1, 2]), 'RUNTIME_INVALID')

    // contextBudget 允许附加字段（agents/context.ts 追加账目用）
    const withExtra = normalizeRuntime({ contextBudget: { totalChars: 19600, level: 1, cuts: [], trimmed: { affairs: 5 } } })
    assert.deepEqual((withExtra.contextBudget as { trimmed?: unknown }).trimmed, { affairs: 5 })
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('runtime：doctor 产出的 RuntimeInfo 直接可写 runtime.json（source: mock）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'br-runtime-'))
  try {
    await withStub((req) => {
      if (isModelsPath(req.url)) return { json: { object: 'list', data: [{ id: 'mock' }] } }
      if (req.body && req.body.response_format !== undefined) return { status: 400, json: { error: { message: 'no json mode' } } }
      if (req.body && req.body.reasoning_effort !== undefined) return { status: 400, json: { error: { message: 'no reasoning_effort' } } }
      return { json: completion('好', { promptTokens: 8, completionTokens: 2 }) }
    }, async (stub) => {
      const info = await runDoctor(stub.baseUrl, 'mock', undefined, { timeoutMs: 2000 })
      writeRuntime(dir, info)
      const back = readRuntime(dir)!
      assert.equal(back.source, 'mock')
      assert.equal(back.jsonMode, false)
      assert.equal(back.formatRequestId, null)
      assert.equal(back.formatCalls, 0)
      assert.equal(back.arm, 'B')
      assert.ok(back.contextBudget.totalChars === 19600)
      assert.ok(back.warnings !== undefined && back.warnings.length > 0)
    })
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

// ---------------------------------------------------------------- 与 B0-03 mock-dsapi 的协议适配（端到端）

test('端到端（mock-dsapi）：noJsonMode 400 降级 + truncateOnce 截断续写 → chatJson 拿到完整 JSON', async () => {
  const { startMockDsapi } = await import('../tools/mock-dsapi.ts')
  const answer = {
    candidates: [
      { quote: '第一处引文', type: 'typo', wrong: '做为', right: '作为', reason: '混淆对', confidence: 0.9 },
      { quote: '第二处引文', type: 'typo', wrong: '其它', right: '其他', reason: '异形词', confidence: 0.8 },
    ],
  }
  const mock = await startMockDsapi({ quiet: true, scenario: { answers: { VERIFIER: answer } }, noJsonMode: true, truncateOnce: true })
  try {
    const client = new LlmClient({ baseUrl: mock.baseUrl, model: 'mock', retryDelayMs: 1, timeoutMs: 5000 })
    const prompt: ChatMessage[] = [
      { role: 'system', content: '你是审读员，只输出 JSON。' },
      { role: 'user', content: 'TASK: VERIFIER\n请审读下方窗口：第一处引文……第二处引文。' },
    ]
    const { value, result } = await client.chatJson<{ candidates: { quote: string }[] }>(prompt)
    assert.equal(value.candidates.length, 2)
    assert.equal(value.candidates[0]!.quote, '第一处引文')
    assert.equal(result.continued, 1)
    // 3 次 HTTP：json 模式 400 → 降级成功但被截断（length）→ 续写拿到剩余部分
    assert.equal(client.stats.calls, 3)
    assert.equal(client.stats.retries, 1)
    assert.equal(client.stats.reruns, 0)
    assert.equal(client.jsonModeSupported, false)
    assert.equal(mock.stats.faults.noJsonMode, 1)
    assert.equal(mock.stats.faults.truncateOnce, 1)
    assert.equal(mock.log.filter(l => l.continued).length, 1)
    assert.equal(mock.log[0]!.jsonMode, true)
    assert.equal(mock.log[1]!.jsonMode, false)
  } finally {
    await mock.close()
  }
})

// ================================================================ rev-b0-01 复审缺陷修复（第二轮新增用例）

// ---- #1 重定向不得绕过主机白名单

test('rev#1 重定向：302 Location → 另一台桩（换端口）时必须抛 LLM_HTTP，不跟随、stats.calls 计 1、目标桩 0 请求', async () => {
  const target = await startStub(() => ({ json: completion('{"from":"target"}') }))
  try {
    const redirector = await startStub(() => ({
      status: 302,
      text: '',
      headers: { location: `${target.baseUrl}/chat/completions` },
    } as StubReply & StubReplyHeaders))
    try {
      const client = new LlmClient({ baseUrl: redirector.baseUrl, model: 'stub-model', maxRetries: 2, retryDelayMs: 1 })
      await assertRejectsCode(client.chat(MSG, { json: true }), 'LLM_HTTP')
      assert.equal(client.stats.calls, 1) // 只发了 1 次请求（不跟随、不重试）
      assert.equal(client.stats.retries, 0)
      assert.equal(redirector.requests.length, 1)
      assert.equal(target.requests.length, 0) // 目标桩 0 请求
    } finally {
      await redirector.close()
    }
  } finally {
    await target.close()
  }
})

test('rev#1 重定向：307 / 301 同样拒绝（不跟随）；正常 200 不受影响', async () => {
  for (const code of [301, 307, 308]) {
    const target = await startStub(() => ({ json: completion('{"from":"target"}') }))
    try {
      const redirector = await startStub(() => ({ status: code, text: '', headers: { location: `${target.baseUrl}/chat/completions` } } as StubReply & StubReplyHeaders))
      try {
        const client = new LlmClient({ baseUrl: redirector.baseUrl, model: 'stub-model', maxRetries: 1, retryDelayMs: 1 })
        await assertRejectsCode(client.chatJson(MSG), 'LLM_HTTP')
        assert.equal(client.stats.calls, 1)
        assert.equal(target.requests.length, 0)
      } finally {
        await redirector.close()
      }
    } finally {
      await target.close()
    }
  }
  // 同主机 302 也不跟随（3xx 一律当错误）：只发 1 次、不重发、报 LLM_HTTP
  await withStub((req) => req.url.includes('/followed') ? ({ json: completion('{"followed":true}') }) : ({
    status: 302, text: '', headers: { location: '/v1/followed' },
  } as StubReply & StubReplyHeaders), async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    await assertRejectsCode(client.chat(MSG, { json: true }), 'LLM_HTTP')
    assert.equal(stub.requests.length, 1)
    assert.equal(stub.requests[0]!.url, '/v1/chat/completions')
  })
  // 正常 200 不受影响
  await withStub(() => ({ json: completion('{"ok":true}') }), async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    const r = await client.chat(MSG, { json: true })
    assert.equal(r.content, '{"ok":true}')
  })
})

// ---- #2 续写拼接：重头重说 / 前缀对齐 / 截断不接受半截 JSON

test('rev#2a spliceContinue：next 以 prev 开头（重头重说）→ 整段取 next；prev 以 next 开头 → 忽略 next', () => {
  // 重头重说：模型重发了前半 + 继续写 → 以 next 为准，不能把 prev 再拼一遍
  assert.equal(spliceContinue('第一段甲乙', '第一段甲乙丙丁'), '第一段甲乙丙丁')
  assert.equal(spliceContinue('{"items":[1,2', '{"items":[1,2,3]}'), '{"items":[1,2,3]}')
  // 只复述了已有内容的一截 → 忽略 next
  assert.equal(spliceContinue('第一段甲乙丙丁', '第一段甲'), '第一段甲乙丙丁')
  assert.equal(spliceContinue('abc', 'abc'), 'abc')
  // suffix-prefix 对齐仍生效（既有行为）
  assert.equal(spliceContinue('hello world', 'world peace'), 'hello world peace')
  // 无重合 → concat（最后手段）
  assert.equal(spliceContinue('abc', 'xyz'), 'abcxyz')
  // 断点处被重头覆盖：拼接结果 = 完整 JSON（旧实现会 concat 出损坏串）
  const full = '{"items":[1,2,3,4],"ok":true}'
  const prev = full.slice(0, 12)
  assert.equal(spliceContinue(prev, full), full)
})

test('rev#2a chatJson：第 1 次 length 截断（700 字）+ 第 2 次返回 full（重头重说）→ 得完整 20 条，calls=2、reruns=0', async () => {
  const items = Array.from({ length: 20 }, (_, i) => ({
    quote: `第${String(i + 1).padStart(2, '0')}处引文` + '甲乙丙丁戊己庚辛壬癸'.repeat(3),
    type: 'typo', wrong: '做为', right: '作为', reason: '混淆对', confidence: 0.9,
  }))
  const full = JSON.stringify({ candidates: items })
  assert.equal(items.length, 20)
  assert.ok(full.length > 700, `full 应 > 700 字，实际 ${full.length}`)
  const truncated = full.slice(0, 700)
  let n = 0
  await withStub(() => {
    n++
    if (n === 1) return { json: completion(truncated, { finishReason: 'length' }) }
    // 第 2 次：模型重头完整重说（不是前缀续写）→ 旧 spliceContinue 会 concat 出坏 JSON
    return { json: completion(full, { finishReason: 'stop' }) }
  }, async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    const { value, result } = await client.chatJson<{ candidates: unknown[] }>(MSG)
    assert.equal(value.candidates.length, 20)
    assert.equal(result.continued, 1)
    assert.equal(result.content, full)
    assert.equal(client.stats.calls, 2)
    assert.equal(client.stats.reruns, 0)
    assert.equal(stub.requests.length, 2)
  })
})

test('rev#2b chatJson：续写 4 次仍 length（半截 JSON）→ 不接受 repairJson 半截对象，重跑 2 次后抛 LLM_JSON_INVALID（calls=15、reruns=2）', async () => {
  const full = JSON.stringify({ candidates: Array.from({ length: 20 }, (_, i) => ({ id: i, quote: '甲乙丙丁'.repeat(30) })) })
  const half = full.slice(0, Math.floor(full.length / 2))
  assert.ok(repairJson(half) !== null, '前提：半截 JSON 是「可修复」的（旧实现会静默接受）')
  await withStub(() => ({ json: completion(half, { finishReason: 'length' }) }), async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    await assertRejectsCode(client.chatJson<{ candidates: unknown[] }>(MSG), 'LLM_JSON_INVALID')
    // 每次 chat：1 + 4 次续写 = 5 次 HTTP；共 3 次尝试（首次 + 2 次重跑）
    assert.equal(client.stats.reruns, 2)
    assert.equal(client.stats.calls, 15)
    assert.equal(stub.requests.length, 15)
    assert.equal(client.stats.retries, 0)
  })
})

test('rev#2b chatJson：length 截断后重跑成功（第 2 次尝试返回完整 JSON）→ reruns=1，不静默接受半截', async () => {
  const full = JSON.stringify({ candidates: Array.from({ length: 20 }, (_, i) => ({ id: i, quote: '甲乙丙丁'.repeat(30) })) })
  const half = full.slice(0, Math.floor(full.length / 2))
  let n = 0
  await withStub(() => {
    n++
    // 第 1 次尝试：5 次请求（1+4 续写）全部 length 半截
    if (n <= 5) return { json: completion(half, { finishReason: 'length' }) }
    return { json: completion(full, { finishReason: 'stop' }) }
  }, async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    const { value, result } = await client.chatJson<{ candidates: unknown[] }>(MSG)
    assert.equal(value.candidates.length, 20)
    assert.equal(result.finishReason, 'stop')
    assert.equal(client.stats.reruns, 1)
    assert.equal(client.stats.calls, 6)
  })
})

// ---- #3 400 只有「像 response_format 相关」才降级

test('rev#3 isResponseFormatError：只认 response_format / json_object / unknown parameter / unsupported 线索', () => {
  assert.equal(isResponseFormatError('response_format is not supported by this model'), true)
  assert.equal(isResponseFormatError('{"error":{"message":"unknown parameter: response_format"}}'), true)
  assert.equal(isResponseFormatError('Invalid parameter: response_format'), true)
  assert.equal(isResponseFormatError('json_object is not supported'), true)
  assert.equal(isResponseFormatError('this endpoint does not support response_format'), true)
  assert.equal(isResponseFormatError('maximum context length exceeded: context_length_exceeded'), false)
  assert.equal(isResponseFormatError('invalid model id'), false)
  assert.equal(isResponseFormatError(''), false)
})

test('rev#3 400（非 response_format 原因）→ 不降级抛 LLM_HTTP，jsonModeSupported 保持 true，下一次 json 请求仍带 response_format', async () => {
  let n = 0
  await withStub(() => {
    n++
    if (n === 1) return { json: completion('{"first":true}') }
    if (n === 2) return { status: 400, json: { error: { message: 'maximum context length exceeded', type: 'invalid_request_error', code: 'context_length_exceeded' } } }
    return { json: completion('{"third":true}') }
  }, async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', maxRetries: 2, retryDelayMs: 1 })
    const r1 = await client.chatJson<{ first: boolean }>(MSG)
    assert.equal(r1.value.first, true)
    assert.equal(client.jsonModeSupported, true)
    await assertRejectsCode(client.chatJson(MSG), 'LLM_HTTP')
    assert.equal(client.jsonModeSupported, true) // 不被其它 400 置 false
    assert.equal(client.stats.retries, 0) // 没有「降级重试」
    assert.equal(client.stats.calls, 2)
    // 下一次 json 请求仍带 response_format
    const r3 = await client.chatJson<{ third: boolean }>(MSG)
    assert.equal(r3.value.third, true)
    assert.deepEqual(stub.requests[2]!.body.response_format, { type: 'json_object' })
    assert.equal(client.stats.calls, 3)
    assert.equal(client.stats.retries, 0)
  })
})

// ---- #4 纯文本方括号不得当 JSON

test('rev#4 extractJson / repairJson：纯文本里的方括号（[严重]、见[1]）不得被当 JSON', () => {
  assert.equal(extractJson('1. [严重] 第3页第2行有错别字。'), null)
  assert.equal(extractJson('这一问题见[1]。'), null)
  assert.equal(extractJson('参见文献[3][4]与图[2-1]。'), null)
  assert.equal(repairJson('1. [严重] 第3页第2行有错别字。'), null)
  assert.equal(repairJson('这一问题见[1]。'), null)
  // 合法 JSON 数组（围栏内 / 冒号后 / 独立成行）仍可抽
  assert.deepEqual(extractJson('结果如下：[1, 2, 3]'), [1, 2, 3])
  assert.deepEqual(extractJson('```json\n[{"id": 1}]\n```'), [{ id: 1 }])
  assert.deepEqual(extractJson('结果=\n[{"id": 1},{"id": 2}]'), [{ id: 1 }, { id: 2 }])
  // 字面替换对含方括号：数组里字符串内 [ ] 不受影响
  assert.deepEqual(extractJson('{"pairs":[["[严重]","［严重］"]]}'), { pairs: [['[严重]', '［严重］']] })
})

test('rev#4 chatJson：模型输出纯文本（含 [严重] / 见[1]）不被当 JSON → 重跑后抛 LLM_JSON_INVALID', async () => {
  await withStub(() => ({ json: completion('1. [严重] 第3页：这里有问题，见[1]。\n2. [一般] 第5页。') }), async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    await assertRejectsCode(client.chatJson(MSG), 'LLM_JSON_INVALID')
    assert.equal(client.stats.reruns, 2)
    assert.equal(client.stats.calls, 3)
  })
})

test('rev#4 chatJson：顶层标量（数字 / 字符串）不算 JSON 结果；顶层数组可接受', async () => {
  let n = 0
  await withStub(() => {
    n++
    if (n === 1) return { json: completion('42') }
    return { json: completion('[{"a":1},{"a":2}]') }
  }, async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    const { value } = await client.chatJson<{ a: number }[]>(MSG)
    assert.deepEqual(value, [{ a: 1 }, { a: 2 }])
    assert.equal(client.stats.reruns, 1)
    assert.equal(extractJson('42'), 42) // extractJson 本身仍返回标量（纯函数口径不变）
  })
})

// ---- #5 doctor：/models 只有 1 个但 id 不匹配 → 不采信其元数据

test('rev#5 doctor：/models 只有 1 个但 id 不匹配 → 不采信元数据、记 warning、回退默认值', async () => {
  await withStub((req) => {
    if (isModelsPath(req.url)) return { json: { object: 'list', data: [{ id: 'other-model', context_window: 999999, max_output_tokens: 12345 }] } }
    if (req.body && req.body.response_format !== undefined) return { json: completion('{"ok":true}') }
    if (req.body && req.body.reasoning_effort !== undefined) return { status: 400, json: { error: { message: 'unknown parameter: reasoning_effort' } } }
    return { json: completion('好', { promptTokens: 5, completionTokens: 2 }) }
  }, async (stub) => {
    const info = await runDoctor(stub.baseUrl, 'stub-model', undefined, { timeoutMs: 2000 })
    assert.notEqual(info.contextWindow, 999999)
    assert.notEqual(info.maxOutputTokens, 12345)
    assert.equal(info.contextWindow, 32768)
    assert.ok(info.warnings!.some(w => w.includes('未列出模型')))
  })
})

test('rev#5 doctor：/models id 精确匹配才采信（name 字段匹配也可）', async () => {
  await withStub((req) => {
    if (isModelsPath(req.url)) return { json: { data: [{ id: 'other', context_window: 999999 }, { name: 'stub-model', context_window: 131072, max_output_tokens: 16384 }] } }
    if (req.body && req.body.response_format !== undefined) return { json: completion('{"ok":true}') }
    if (req.body && req.body.reasoning_effort !== undefined) return { status: 400, json: { error: { message: 'unknown parameter: reasoning_effort' } } }
    return { json: completion('好', { promptTokens: 5, completionTokens: 2 }) }
  }, async (stub) => {
    const info = await runDoctor(stub.baseUrl, 'stub-model', undefined, { timeoutMs: 2000 })
    assert.equal(info.contextWindow, 131072)
    assert.equal(info.maxOutputTokens, 16384)
  })
})

// ---- #6 baseUrl 带查询串 / 尾斜杠时的 URL 拼接

test('rev#6 chatUrl：baseUrl 带查询串（/v1?key=1）或尾斜杠时仍拼出正确路径（不出现 ?key=1/chat/completions）', async () => {
  await withStub(() => ({ json: completion('ok') }), async (stub) => {
    const c1 = new LlmClient({ baseUrl: `${stub.origin}/v1?key=1`, model: 'stub-model', retryDelayMs: 1 })
    assert.equal(c1.chatUrl().pathname, '/v1/chat/completions')
    assert.equal(c1.chatUrl().search, '?key=1')
    await c1.chat(MSG)
    assert.equal(stub.requests[0]!.url, '/v1/chat/completions?key=1')

    const c2 = new LlmClient({ baseUrl: `${stub.origin}/v1/`, model: 'stub-model', retryDelayMs: 1 })
    assert.equal(c2.chatUrl().pathname, '/v1/chat/completions')
    await c2.chat(MSG)
    assert.equal(stub.requests[1]!.url, '/v1/chat/completions')

    const c3 = new LlmClient({ baseUrl: `${stub.origin}`, model: 'stub-model', retryDelayMs: 1 })
    assert.equal(c3.chatUrl().pathname, '/chat/completions')
  })
})

test('rev#6 doctor：baseUrl 带查询串时 /models 与 /chat/completions 路径正确', async () => {
  await withStub((req) => {
    if (isModelsPath(req.url)) return { json: { data: [{ id: 'stub-model' }] } }
    if (req.body && req.body.response_format !== undefined) return { json: completion('{"ok":true}') }
    if (req.body && req.body.reasoning_effort !== undefined) return { status: 400, json: { error: { message: 'unknown parameter: reasoning_effort' } } }
    return { json: completion('好', { promptTokens: 5, completionTokens: 2 }) }
  }, async (stub) => {
    const info = await runDoctor(`${stub.baseUrl}?key=1`, 'stub-model', undefined, { timeoutMs: 2000 })
    assert.equal(info.contextWindow, 32768)
    assert.ok(stub.requests.length > 0)
    for (const r of stub.requests) assert.ok(!r.url.includes('?key=1/'), `URL 不应出现 ?key=1/ 形态：${r.url}`)
    assert.ok(stub.requests.some(r => r.url === '/models?key=1' || r.url === '/v1/models?key=1'))
    assert.ok(stub.requests.some(r => r.url.startsWith('/v1/chat/completions?key=1')))
  })
})

// ---- #7 默认超时常量与文档一致

test('rev#7 DEFAULT_TIMEOUT_MS === 180_000，且未传 timeoutMs 时 client.config.timeoutMs 取该默认值', () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 180_000)
  const c = new LlmClient({ baseUrl: 'http://127.0.0.1:1/v1', model: 'm' })
  assert.equal(c.config.timeoutMs, 180_000)
  assert.equal(c.config.maxRetries, 2)
})

test('rev#3 400「unsupported model」等无关报错不触发 json 降级；只有 response_format / json 相关线索才降级', async () => {
  assert.equal(isResponseFormatError('unsupported model: foo'), false)
  assert.equal(isResponseFormatError('unsupported value for temperature'), false)
  assert.equal(isResponseFormatError('"max_tokens" must be positive'), false)
  await withStub(() => ({ status: 400, json: { error: { message: 'unsupported model: stub-model' } } }), async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    await assertRejectsCode(client.chat(MSG, { json: true }), 'LLM_HTTP')
    assert.equal(client.jsonModeSupported, true)
    assert.equal(client.stats.calls, 1) // 没有降级重试
    assert.equal(client.stats.retries, 0)
  })
})

test('rev#2b chatJson（jsonReruns=0）：length 截断后直接抛 LLM_JSON_INVALID，不静默返回半截对象', async () => {
  const full = JSON.stringify({ candidates: Array.from({ length: 20 }, (_, i) => ({ id: i, quote: '甲乙丙丁'.repeat(30) })) })
  const half = full.slice(0, Math.floor(full.length / 2))
  await withStub(() => ({ json: completion(half, { finishReason: 'length' }) }), async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1, jsonReruns: 0 })
    await assertRejectsCode(client.chatJson(MSG), 'LLM_JSON_INVALID')
    assert.equal(client.stats.calls, 5) // 1 + 4 次续写（每次都 length）
    assert.equal(client.stats.reruns, 0)
  })
})

test('rev#1 doctor：GET /models 302 重定向不跟随（不跳到目标桩）', async () => {
  const target = await startStub(() => ({ json: { data: [{ id: 'stub-model', context_window: 999999 }] } }))
  try {
    const redirector = await startStub((req) => {
      if (isModelsPath(req.url)) return { status: 302, text: '', headers: { location: `${target.origin}/v1/models` } } as StubReply & StubReplyHeaders
      if (req.body && req.body.response_format !== undefined) return { json: completion('{"ok":true}') }
      if (req.body && req.body.reasoning_effort !== undefined) return { status: 400, json: { error: { message: 'unknown parameter: reasoning_effort' } } }
      return { json: completion('好', { promptTokens: 5, completionTokens: 2 }) }
    })
    try {
      const info = await runDoctor(redirector.baseUrl, 'stub-model', undefined, { timeoutMs: 2000 })
      assert.equal(target.requests.length, 0) // 不跟随到目标桩
      assert.notEqual(info.contextWindow, 999999)
      assert.equal(info.contextWindow, 32768)
      assert.ok(info.warnings!.some(w => w.includes('/models')))
    } finally {
      await redirector.close()
    }
  } finally {
    await target.close()
  }
})

// ================================================================ rev-b0-03 D-4 加固（第三轮新增用例）
// spliceContinue 在「截断点尾巴 == 续写开头」时曾静默丢内容（纯重复字符数据被当「模型复述」删掉）。

test('D-4 spliceContinue：截断点落在重复字符数据中间（x×80 / 很×60 / emoji×40）→ 完整拼接，不丢内容', () => {
  const mk = (quote: string): string => JSON.stringify({ candidates: [{ quote, summary: 's' }] })
  const shapes: Array<[string, string]> = [
    ['x×80', 'x'.repeat(80)],
    ['很×60', '很'.repeat(60)],
    ['emoji×40', '😀'.repeat(40)],
    ['ab×30', 'ab'.repeat(30)],
    ['abc×20', 'abc'.repeat(20)],
  ]
  for (const [name, quote] of shapes) {
    const full = mk(quote)
    const cut = Math.floor(full.length / 2)
    const prev = full.slice(0, cut)
    const next = full.slice(cut)
    assert.ok(overlapLength(prev, next) > 0, `${name}: 前提是截断点尾巴与续写开头有同字符重合`)
    // 该重合是「数据重复」不是「模型复述」→ 不得当复述删掉
    const k = overlapLength(prev, next)
    assert.equal(isMeaningfulOverlap(prev.slice(prev.length - k)), false, `${name}: 纯重复字符重合不应算复述`)
    const merged = spliceContinue(prev, next)
    assert.equal(merged, full, `${name}: 拼接结果应等于完整原文`)
    const v = JSON.parse(merged) as { candidates: { quote: string }[] }
    assert.equal(Array.from(v.candidates[0]!.quote).length, Array.from(quote).length, `${name}: quote 码点数不得少`)
  }
})

test('D-4 isMeaningfulOverlap：短重合须 ≥3 种字符；长重合须非单字符纯 run / 非周期重复；正常复述仍去重', () => {
  // 反例：纯同一字符 run / 周期重复 → 不算复述（不去重）
  assert.equal(isMeaningfulOverlap('xxxx'), false)
  assert.equal(isMeaningfulOverlap('x'.repeat(36)), false)
  assert.equal(isMeaningfulOverlap('很'.repeat(26)), false)
  assert.equal(isMeaningfulOverlap('ab'.repeat(13)), false)
  assert.equal(isMeaningfulOverlap('abc'.repeat(10)), false)
  // 正例：正常文字复述 → 算
  assert.equal(isMeaningfulOverlap('world'), true)
  assert.equal(isMeaningfulOverlap('正常的文字，复述'), true)
  assert.equal(isMeaningfulOverlap('甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉'), true)
  // 既有行为不破：suffix-prefix ≥4 字的重合仍去重
  assert.equal(spliceContinue('hello world', 'world peace'), 'hello world peace')
  assert.equal(spliceContinue('第一段文字，世界如此之大。', '世界如此之大。接下来是后文。'), '第一段文字，世界如此之大。接下来是后文。')
  // 太短（<4 字）的重合本来就不去重
  assert.equal(spliceContinue('abc', 'cde'), 'abccde')
  assert.ok(CONTINUE_MEANINGFUL_MIN_LEN === 16)
})

test('D-4 chatJson：truncateOnce 截在 x×80 / 很×60 的 quote 中间 → 续写剩余部分后得完整 quote，calls=2、reruns=0、无静默数据丢失', async () => {
  for (const quote of ['x'.repeat(80), '很'.repeat(60), '😀'.repeat(40)]) {
    const full = JSON.stringify({ candidates: [{ quote, summary: 's' }] })
    const cut = Math.floor(full.length / 2)
    let n = 0
    await withStub(() => {
      n++
      if (n === 1) return { json: completion(full.slice(0, cut), { finishReason: 'length' }) }
      return { json: completion(full.slice(cut), { finishReason: 'stop' }) }
    }, async (stub) => {
      const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
      const { value, result } = await client.chatJson<{ candidates: { quote: string; summary: string }[] }>(MSG)
      assert.equal(result.continued, 1)
      assert.equal(result.content, full)
      assert.equal(value.candidates[0]!.quote, quote)
      assert.equal(Array.from(value.candidates[0]!.quote).length, Array.from(quote).length)
      assert.equal(client.stats.calls, 2)
      assert.equal(client.stats.reruns, 0)
    })
  }
})

test('D-4 chatJson（mock-dsapi truncateOnce）：answer 含 x×80 quote → 端到端拿到完整 80 个 x', async () => {
  const { startMockDsapi } = await import('../tools/mock-dsapi.ts')
  const answer = { candidates: [{ quote: 'x'.repeat(80), type: 'typo', wrong: 'x', right: 'y', reason: 'r', confidence: 0.9 }] }
  const mock = await startMockDsapi({ quiet: true, scenario: { answers: { VERIFIER: answer } }, truncateOnce: true })
  try {
    const client = new LlmClient({ baseUrl: mock.baseUrl, model: 'mock', retryDelayMs: 1, timeoutMs: 5000 })
    const prompt: ChatMessage[] = [
      { role: 'system', content: '你是审读员，只输出 JSON。' },
      { role: 'user', content: 'TASK: VERIFIER\n请审读下方窗口。' },
    ]
    const { value, result } = await client.chatJson<{ candidates: { quote: string }[] }>(prompt)
    assert.equal(value.candidates[0]!.quote, 'x'.repeat(80))
    assert.equal(result.continued, 1)
    assert.equal(client.stats.calls, 2)
    assert.equal(client.stats.reruns, 0)
  } finally {
    await mock.close()
  }
})

// ================================================================ rev-b0-01b 复验缺陷（D-1 / D-2 / D-3）

// ---- D-1 chatJson 截断判定：length 截断后，续写轮返回空串 / 只复述已有内容的 stop，仍算截断

test('D-1 chatJson：第 1 轮 length 截断半截 JSON，第 2 轮续写返回空串 + stop → 不当成完整结果，重跑 2 次后抛 LLM_JSON_INVALID', async () => {
  const full = JSON.stringify({ candidates: Array.from({ length: 20 }, (_, i) => ({ id: i, quote: '甲乙丙丁' + i })) })
  const half = full.slice(0, Math.floor(full.length / 2))
  const halfObj = JSON.parse(repairJson(half)!) as { candidates: unknown[] }
  assert.ok(halfObj.candidates.length < 20, '前提：半截 JSON 经 repairJson 能「修」出缺数据的对象')
  let n = 0
  await withStub(() => {
    n++
    // 每次尝试：第 1 个请求回半截（length），续写请求回空串（stop，不增长 → 仍判截断）
    if (n % 2 === 1) return { json: completion(half, { finishReason: 'length' }) }
    return { json: completion('', { finishReason: 'stop' }) } // 空续写 + stop
  }, async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    await assertRejectsCode(client.chatJson<{ candidates: unknown[] }>(MSG), 'LLM_JSON_INVALID')
    assert.equal(client.stats.reruns, 2)
    // 每次尝试：1（length）+ 1（空串 stop，不增长 → 仍判截断）→ 2 次 HTTP × 3 次尝试 = 6
    assert.equal(client.stats.calls, 6)
  })
})

test('D-1 chatJson：第 2 轮续写只复述已有内容（half.slice(-200)）+ stop → 同样判截断，不静默接受 10 条', async () => {
  const full = JSON.stringify({ candidates: Array.from({ length: 20 }, (_, i) => ({ id: i, quote: '甲乙丙丁' + i })) })
  const half = full.slice(0, Math.floor(full.length / 2))
  let n = 0
  await withStub(() => {
    n++
    if (n % 2 === 1) return { json: completion(half, { finishReason: 'length' }) }
    return { json: completion(half.slice(-200), { finishReason: 'stop' }) } // 纯复述：spliceContinue 返回 prev、不增长
  }, async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    await assertRejectsCode(client.chatJson<{ candidates: unknown[] }>(MSG), 'LLM_JSON_INVALID')
    assert.equal(client.stats.reruns, 2)
    assert.equal(client.stats.calls, 6)
  })
})

test('D-1 chat：length 截断后空续写 / 纯复述 stop → 最终 finishReason 保持 length 且 truncated=true；有增长的续写则清掉截断标记', async () => {
  // 空续写
  let n = 0
  await withStub(() => {
    n++
    if (n === 1) return { json: completion('{"a":1', { finishReason: 'length' }) }
    return { json: completion('', { finishReason: 'stop' }) }
  }, async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    const r = await client.chat(MSG, { json: true })
    assert.equal(r.content, '{"a":1')
    assert.equal(r.finishReason, 'length')
    assert.equal(r.truncated, true)
    assert.equal(r.continued, 1)
    assert.equal(r.calls, 2)
  })
  // 纯复述 stop
  let m = 0
  await withStub(() => {
    m++
    if (m === 1) return { json: completion('第一段：甲乙丙丁戊己庚辛', { finishReason: 'length' }) }
    return { json: completion('第一段：甲乙丙丁', { finishReason: 'stop' }) }
  }, async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    const r = await client.chat(MSG)
    assert.equal(r.content, '第一段：甲乙丙丁戊己庚辛')
    assert.equal(r.finishReason, 'length')
    assert.equal(r.truncated, true)
  })
  // 有真正增长的续写 → 截断标记清除、finishReason=stop
  let p = 0
  await withStub(() => {
    p++
    if (p === 1) return { json: completion('前半段文字', { finishReason: 'length' }) }
    return { json: completion('后半段文字', { finishReason: 'stop' }) }
  }, async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    const r = await client.chat(MSG)
    assert.equal(r.content, '前半段文字后半段文字')
    assert.equal(r.finishReason, 'stop')
    assert.equal(r.truncated, undefined)
  })
})

test('D-1 chatJson：length 截断 → 空续写 stop → 重跑（第 2 次尝试）返回完整 JSON → 成功且 reruns=1', async () => {
  const full = JSON.stringify({ candidates: Array.from({ length: 20 }, (_, i) => ({ id: i, quote: '甲乙丙丁' + i })) })
  const half = full.slice(0, Math.floor(full.length / 2))
  let n = 0
  await withStub(() => {
    n++
    if (n === 1) return { json: completion(half, { finishReason: 'length' }) }
    if (n === 2) return { json: completion('', { finishReason: 'stop' }) }
    return { json: completion(full, { finishReason: 'stop' }) } // 重跑后一次成功
  }, async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    const { value, result } = await client.chatJson<{ candidates: unknown[] }>(MSG)
    assert.equal(value.candidates.length, 20)
    assert.equal(result.finishReason, 'stop')
    assert.equal(client.stats.reruns, 1)
  })
})

// ---- D-2 isResponseFormatError 收窄：无关 400 不得误判为 response_format 相关

test('D-2 isResponseFormatError 反例：温度/长度/未知参数/内容格式/模型不支持该格式 → 全部 false', () => {
  const negatives = [
    'Invalid parameter: temperature must be between 0 and 2',
    'Invalid parameter: max_tokens is too large',
    'Unrecognized request argument supplied: reasoning_effort',
    'unsupported content format',
    'The requested model does not support this format',
    'maximum context length exceeded: context_length_exceeded',
    'unsupported model: stub-model',
    '{"error":{"message":"invalid request: missing field messages"}}',
    'unknown parameter: reasoning_effort',
  ]
  for (const s of negatives) assert.equal(isResponseFormatError(s), false, `不应误判：${s}`)
  const positives = [
    'response_format is not supported by this model',
    'no json mode',
    '{"error":{"message":"unknown parameter: response_format","code":"response_format_unsupported"}}',
    'Unrecognized request argument supplied: response_format',
    'Invalid parameter: response_format must be an object',
    'json_object is not supported',
    'json schema is not supported',
  ]
  for (const s of positives) assert.equal(isResponseFormatError(s), true, `应识别：${s}`)
})

test('D-2 client：400「unsupported content format」/「Invalid parameter: temperature…」不降级（仍带 response_format、jsonModeSupported 保持 true）', async () => {
  for (const msg of ['unsupported content format', 'Invalid parameter: temperature must be between 0 and 2']) {
    let n = 0
    await withStub(() => {
      n++
      if (n === 1) return { status: 400, json: { error: { message: msg } } }
      return { json: completion('{"ok":true}') }
    }, async (stub) => {
      const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
      await assertRejectsCode(client.chat(MSG, { json: true }), 'LLM_HTTP')
      assert.equal(client.jsonModeSupported, true)
      assert.equal(client.stats.calls, 1)
      assert.equal(client.stats.retries, 0)
      // 下一次仍带 response_format
      const r = await client.chat(MSG, { json: true })
      assert.equal(r.content, '{"ok":true}')
      assert.deepEqual(stub.requests[1]!.body.response_format, { type: 'json_object' })
    })
  }
})

// ---- D-3 #4 收紧后不得误杀合法可修复形态

test('D-3 repairJson / extractJson：中文裸键对象、中文引号包裹 JSON、单元素标量数组仍可抽', () => {
  // ① 中文裸键
  const r1 = repairJson('答案：{书名: "审读", 页码: 3}')
  assert.ok(r1 !== null)
  assert.deepEqual(JSON.parse(r1!), { 书名: '审读', 页码: 3 })
  // ② 中文左引号包裹
  assert.deepEqual(extractJson('答案：“{"a":1}”'), { a: 1 })
  assert.deepEqual(extractJson('答案：‘{"a":1}’'), { a: 1 })
  assert.deepEqual(extractJson('答案：《{"a":1}》'), { a: 1 })
  assert.deepEqual(extractJson('答案：「{"a":1}」'), { a: 1 })
  // ③ 单元素标量数组（前面是空白 / 冒号 / 等号 / 分隔符）
  assert.deepEqual(extractJson('结果如下：[5]'), [5])
  assert.deepEqual(extractJson('结果如下：[true]'), [true])
  assert.deepEqual(extractJson('结果如下：[-1.5]'), [-1.5])
  assert.deepEqual(extractJson('结果=[3]'), [3])
  assert.deepEqual(extractJson('[{"id":1}]'), [{ id: 1 }])
  // 原有反例仍拒绝
  assert.equal(extractJson('1. [严重] 第3页第2行有错别字。'), null)
  assert.equal(extractJson('这一问题见[1]。'), null)
  assert.equal(extractJson('参见文献[3][4]与图[2-1]。'), null)
  assert.equal(repairJson('1. [严重] 第3页第2行有错别字。'), null)
  assert.equal(repairJson('这一问题见[1]。'), null)
  // [严重] / [1-2] 这类仍不算数组
  assert.equal(extractJson('结果如下：[严重]'), null)
  assert.equal(extractJson('结果如下：[1-2]'), null)
})

test('D-3 chatJson：中文裸键对象经 repairJson 修复后作为结果返回（reruns=0）', async () => {
  await withStub(() => ({ json: completion('审读结果：{书名: "审读手册", 页码: 3, 问题: "错别字"}') }), async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    const { value } = await client.chatJson<{ 书名: string; 页码: number; 问题: string }>(MSG)
    assert.equal(value.书名, '审读手册')
    assert.equal(value.页码, 3)
    assert.equal(client.stats.reruns, 0)
    assert.equal(client.stats.calls, 1)
  })
})

test('D-3 chatJson：中文引号包裹的 JSON 直接抽取成功；单元素数组 [5] 作为顶层数组可接受', async () => {
  let n = 0
  await withStub(() => {
    n++
    if (n === 1) return { json: completion('答案：“{"a":1}”') }
    return { json: completion('结果如下：[5]') }
  }, async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    const r1 = await client.chatJson<{ a: number }>(MSG)
    assert.deepEqual(r1.value, { a: 1 })
    const r2 = await client.chatJson<number[]>(MSG)
    assert.deepEqual(r2.value, [5])
    assert.equal(client.stats.reruns, 0)
    assert.equal(client.stats.calls, 2)
  })
})

// ================================================================ rev-b0-01b 第二轮回归修复（R-1 / R-2）

// ---- R-1：带空格起头的方括号引文标注不得被当 JSON 数组

test('R-1 extractJson / repairJson：带空格的引文标注（见 [1]。/ 文献 [3] / [12] / [1] 第3页…）全部拒绝', () => {
  const negatives = [
    '这一问题见 [1]。',
    '参见文献 [3] 与图 [2-1]。',
    '相关论述见 [12]。',
    '[1] 第3页：引文有误。',
    '这一问题见[1]。',
    '参见文献[3][4]与图[2-1]。',
    '1. [严重] 第3页第2行有错别字。',
    '结果如下：[严重]',
    '[1]。第3页有误。',
  ]
  for (const s of negatives) {
    assert.equal(extractJson(s), null, `extractJson 不应抽到 JSON：${s}`)
    assert.equal(repairJson(s), null, `repairJson 不应修出 JSON：${s}`)
  }
  // D-3 正例必须仍过
  assert.deepEqual(extractJson('结果如下：[5]'), [5])
  assert.deepEqual(extractJson('结果=[3]'), [3])
  assert.deepEqual(extractJson('[true]'), [true])
  assert.deepEqual(extractJson('[-1.5]'), [-1.5])
  assert.deepEqual(extractJson('[{"id":1}]'), [{ id: 1 }])
  assert.deepEqual(extractJson('结果如下：[1, 2, 3]'), [1, 2, 3])
  assert.deepEqual(extractJson('结果：[5]。'), [5])
})

test('R-1 chatJson：纯文本「这一问题见 [1]。」→ 不当 JSON，重跑 2 次后抛 LLM_JSON_INVALID（calls=3、reruns=2）', async () => {
  await withStub(() => ({ json: completion('这一问题见 [1]。') }), async (stub) => {
    const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
    await assertRejectsCode(client.chatJson(MSG), 'LLM_JSON_INVALID')
    assert.equal(client.stats.reruns, 2)
    assert.equal(client.stats.calls, 3)
  })
})

test('R-1 chatJson：纯文本「参见文献 [3] 与图 [2-1]。」「相关论述见 [12]。」「[1] 第3页：引文有误。」同样拒绝', async () => {
  for (const text of ['参见文献 [3] 与图 [2-1]。', '相关论述见 [12]。', '[1] 第3页：引文有误。']) {
    await withStub(() => ({ json: completion(text) }), async (stub) => {
      const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
      await assertRejectsCode(client.chatJson(MSG), 'LLM_JSON_INVALID')
      assert.equal(client.stats.reruns, 2)
    })
  }
})

// ---- R-2：中文花括号散文（无冒号）不得被 tolerantParse 成 {}

test('R-2 repairJson / extractJson：中文花括号散文（{某个说法} / {作者, 年份}，无冒号）不得变成 {}', () => {
  assert.equal(repairJson('这里提到{某个说法}，不重要。'), null)
  assert.equal(repairJson('格式为 {作者, 年份}。'), null)
  assert.equal(repairJson('这里提到 {某个说法} 很重要。'), null)
  assert.equal(extractJson('这里提到{某个说法}，不重要。'), null)
  assert.equal(extractJson('格式为 {作者, 年份}。'), null)
  // 中文裸键 + 冒号（D-3 正例）仍可修复
  const r = repairJson('答案：{书名: "审读", 页码: 3}')
  assert.ok(r !== null)
  assert.deepEqual(JSON.parse(r!), { 书名: '审读', 页码: 3 })
  // 正常空对象字面量 / JSON 仍可
  assert.deepEqual(extractJson('{}'), {})
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 })
})

test('R-2 chatJson：中文花括号散文输出 → 不静默接受 {}，重跑 2 次后抛 LLM_JSON_INVALID', async () => {
  for (const text of ['这里提到{某个说法}，不重要。', '格式为 {作者, 年份}。']) {
    await withStub(() => ({ json: completion(text) }), async (stub) => {
      const client = new LlmClient({ baseUrl: stub.baseUrl, model: 'stub-model', retryDelayMs: 1 })
      await assertRejectsCode(client.chatJson(MSG), 'LLM_JSON_INVALID')
      assert.equal(client.stats.reruns, 2)
      assert.equal(client.stats.calls, 3)
    })
  }
})
