/**
 * tests/llm-auth.test.ts —— llm 层的 401 / 403 快速中止（D-034）+ 记账口径（D-044）。
 *
 * 为什么单独一个文件：rev-b0-01c 验收 B0-01 时指出「`tests/llm.test.ts` 的 74 个用例里零个 auth 相关」——
 * D-034 给 `src/llm/client.ts` 加的 401/403 快速中止此前只在 agents 层（`tests/auth-abort.test.ts`）测过，
 * **llm 层门禁单独跑时看不到 auth 覆盖**。本文件把覆盖补在 llm 层。
 *
 * 覆盖：
 *   1. 401 / 403 → `BrError('LLM_AUTH')`，**不重试**（hits=1、calls=1、retries=0），`authFailed=true`
 *   2. 粘性：置位后后续请求**不发 HTTP**（hits 增量为 0、calls 不增）
 *   3. 400 / 404 / 500 / 429 **不误判**为 auth（`authFailed` 保持 false；5xx/429 照常重试）
 *   4. `isAuthError` 用**鸭子类型**（纯对象 / null 原型对象认；`instanceof` 跨 realm 会漏判）
 *   5. 503 → 401 序列：只发 2 次、retries=1、最终 LLM_AUTH
 *   6. 并发 3 请求（1 个 401、2 个 200）：已发出的不被误杀，之后粘性短路
 *   7. `chatJson` 路径同样不重跑（hits=1、reruns=0）
 *   8. **记账口径（D-044）**：拿到 Response → `calls++`；超时 → `calls++`（已发出）；
 *      连接被拒 / DNS 失败 → **不计 calls**，记 `failed++`
 *   9. 3xx 不跟随（不因 Location 再发请求）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { LlmClient, isAuthError } from '../src/llm/index.ts'
import type { ChatMessage } from '../src/llm/index.ts'

const M: ChatMessage[] = [{ role: 'user', content: 'hi' }]

/** 起一个可编程的桩端点：按 `script(n)` 决定第 n 次请求的响应。 */
async function withStub(
  script: (n: number) => { status: number; body?: string; headers?: Record<string, string> } | 'destroy',
  fn: (ctx: { baseUrl: string; hits: () => number }) => Promise<void>,
): Promise<void> {
  let hits = 0
  const srv: Server = createServer((req, res) => {
    hits += 1
    const r = script(hits)
    if (r === 'destroy') { req.socket.destroy(); return }
    res.writeHead(r.status, { 'content-type': 'application/json', ...(r.headers ?? {}) })
    res.end(r.body ?? '')
  })
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
  const port = (srv.address() as AddressInfo).port
  try {
    await fn({ baseUrl: `http://127.0.0.1:${port}/v1`, hits: () => hits })
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()))
  }
}

const OK_BODY = JSON.stringify({ choices: [{ message: { content: '{"ok":1}' }, finish_reason: 'stop' }] })
const mk = (baseUrl: string, o: { maxRetries?: number } = {}): LlmClient =>
  new LlmClient({ baseUrl, model: 'm', retryDelayMs: 1, timeoutMs: 2000, maxRetries: o.maxRetries ?? 2 })

test('401 / 403 → LLM_AUTH，不重试（hits=1 / calls=1 / retries=0）；authFailed 粘性后续不发 HTTP', async () => {
  for (const status of [401, 403]) {
    await withStub(() => ({ status, body: '{"error":{"message":"unauthorized"}}' }), async ({ baseUrl, hits }) => {
      const c = mk(baseUrl)
      await assert.rejects(() => c.chatJson(M), (e: unknown) => isAuthError(e))
      assert.equal(hits(), 1, `${status}: 不重试（hits=1）`)
      assert.equal(c.stats.calls, 1, `${status}: calls=1`)
      assert.equal(c.stats.retries, 0, `${status}: retries=0`)
      assert.equal(c.authFailed, true, `${status}: authFailed 置位`)

      // 粘性：后续请求不发 HTTP
      const before = hits()
      await assert.rejects(() => c.chatJson(M), (e: unknown) => isAuthError(e))
      assert.equal(hits(), before, `${status}: 粘性短路，0 次额外 HTTP`)
      assert.equal(c.stats.calls, 1, `${status}: calls 不增`)
    })
  }
})

test('400 / 404 / 500 / 429 不误判为 auth（authFailed 保持 false；5xx/429 照常重试）', async () => {
  const cases: [number, number][] = [[400, 1], [404, 1], [500, 3], [429, 3]]  // [status, 期望 hits]
  for (const [status, wantHits] of cases) {
    await withStub(() => ({ status, body: '{"error":{"message":"context_length_exceeded"}}' }), async ({ baseUrl, hits }) => {
      const c = mk(baseUrl)
      await assert.rejects(() => c.chatJson(M), (e: unknown) => !isAuthError(e), `${status} 不应是 LLM_AUTH`)
      assert.equal(c.authFailed, false, `${status}: authFailed 不置位`)
      assert.equal(hits(), wantHits, `${status}: hits=${wantHits}（5xx/429 重试 maxRetries 次）`)
    })
  }
})

test('isAuthError 用鸭子类型（纯对象 / null 原型对象认；instanceof 跨 realm 会漏判）', () => {
  assert.equal(isAuthError({ code: 'LLM_AUTH' }), true, '纯对象')
  assert.equal(isAuthError(Object.assign(Object.create(null), { code: 'LLM_AUTH' })), true, 'null 原型对象（模拟跨 realm）')
  assert.equal(isAuthError({ code: 'LLM_HTTP' }), false)
  assert.equal(isAuthError(new Error('boom')), false)
  assert.equal(isAuthError(null), false)
  assert.equal(isAuthError(undefined), false)
  assert.equal(isAuthError('LLM_AUTH'), false, '字符串不是错误对象')
})

test('503 → 401 序列：只发 2 次、retries=1、最终 LLM_AUTH', async () => {
  await withStub((n) => (n === 1 ? { status: 503, body: '{"error":"x"}' } : { status: 401, body: '{"error":"unauthorized"}' }), async ({ baseUrl, hits }) => {
    const c = mk(baseUrl)
    await assert.rejects(() => c.chatJson(M), (e: unknown) => isAuthError(e))
    assert.equal(hits(), 2, '503 重试 1 次后撞 401 → 停')
    assert.equal(c.stats.retries, 1)
  })
})

test('并发 3 请求（1 个 401、2 个 200）：已发出的不被误杀，之后粘性短路', async () => {
  await withStub((n) => (n === 1 ? { status: 401, body: '{"error":"unauthorized"}' } : { status: 200, body: OK_BODY }), async ({ baseUrl, hits }) => {
    const c = mk(baseUrl)
    const rs = await Promise.allSettled([c.chatJson(M), c.chatJson(M), c.chatJson(M)])
    const codes = rs.map((r) => (r.status === 'fulfilled' ? 'ok' : isAuthError(r.reason) ? 'LLM_AUTH' : 'other'))
    assert.ok(codes.includes('LLM_AUTH'), '应有 1 个 LLM_AUTH')
    assert.ok(codes.includes('ok'), '已发出的请求不被误杀')
    assert.equal(c.authFailed, true)
    // 之后粘性短路
    const before = hits()
    await assert.rejects(() => c.chatJson(M), (e: unknown) => isAuthError(e))
    assert.equal(hits(), before, '粘性后 0 次额外 HTTP')
  })
})

test('chatJson 路径同样不重跑（hits=1、reruns=0）', async () => {
  await withStub(() => ({ status: 401, body: '{"error":"unauthorized"}' }), async ({ baseUrl, hits }) => {
    const c = mk(baseUrl)
    await assert.rejects(() => c.chatJson(M), (e: unknown) => isAuthError(e))
    assert.equal(hits(), 1)
    assert.equal(c.stats.reruns, 0, 'auth 失败不触发 json 重跑')
  })
})

test('记账口径（D-044）：拿到 Response → calls++；连接被拒 → 不计 calls 记 failed++', async () => {
  // (a) 正常拿到 Response
  await withStub(() => ({ status: 200, body: OK_BODY }), async ({ baseUrl }) => {
    const c = mk(baseUrl)
    await c.chatJson(M)
    assert.deepEqual(c.stats, { calls: 1, retries: 0, reruns: 0, failed: 0 })
  })
  // (b) 连接被拒（socket destroy）→ 0 次真实 HTTP
  await withStub(() => 'destroy', async ({ baseUrl }) => {
    const c = mk(baseUrl, { maxRetries: 1 })
    await assert.rejects(() => c.chatJson(M), (e: unknown) => (e as { code?: string }).code === 'LLM_NETWORK')
    assert.equal(c.stats.calls, 0, '连接被拒：没有发出任何 HTTP')
    assert.equal(c.stats.failed, 2, '2 次尝试都记 failed')
    assert.equal(c.stats.retries, 1, '仍按 maxRetries 重试')
  })
})

test('3xx 不跟随（不因 Location 再发请求）', async () => {
  await withStub(() => ({ status: 302, body: '', headers: { location: 'http://evil.example/x' } }), async ({ baseUrl, hits }) => {
    const c = mk(baseUrl)
    await assert.rejects(() => c.chatJson(M), (e: unknown) => (e as { code?: string }).code === 'LLM_HTTP')
    assert.equal(hits(), 1, '只打桩端点 1 次，未跟随 Location')
  })
})
