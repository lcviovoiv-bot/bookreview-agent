/**
 * tests/auth-abort.test.ts —— LLM 凭证失效快速中止（401 / 403）。
 *
 * 来源：MIT 仓库 lcviovoiv-bot/deepreview 的 `AUTH_HOLD` 状态——上游凭证失效时 LRO 仍在跑，
 * 判失败退款会让用户白丢一次长审阅。本仓的对应问题：**一轮 review 有上百次调用**，
 * 凭证失效后若逐窗 / 逐通道「降级继续」，会把调用账耗完并产出一份覆盖极不完整的报告。
 *
 * 口径：
 *   1. client：401 / 403 → BrError('LLM_AUTH')，**不重试**；`authFailed` 粘性置位，
 *      后续请求**不再发 HTTP**（直接抛）。
 *   2. run-review：一旦判定凭证失效，**立刻停止新增调用**，剩余窗口 / 通道全部记入
 *      `unfinishedWindows` / `unfinishedChannels`，`audit.json.authAborted = true`，
 *      产物照常落盘（可 `--resume` 续跑）；**不抛**。
 *   3. `isAuthError` 用鸭子类型（`code === 'LLM_AUTH'`），跨模块边界（cli.ts 动态 import）也成立。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LlmClient, isAuthError } from '../src/llm/index.ts'
import { BrError } from '../src/util/errors.ts'
import { runReview } from '../src/agents/run-review.ts'
import { startMockDsapi } from '../tools/mock-dsapi.ts'

const reply = (status: number, body: string): Response => new Response(body, { status })

test('client：401 → LLM_AUTH，不重试；authFailed 粘性 → 后续请求不发 HTTP', async () => {
  let hits = 0
  const llm = new LlmClient({
    baseUrl: 'http://127.0.0.1:9/v1',
    model: 'm',
    maxRetries: 3,
    retryDelayMs: 1,
    fetchImpl: (async () => { hits += 1; return reply(401, '{"error":{"message":"unauthorized"}}') }) as never,
  })
  await assert.rejects(
    () => llm.chatJson([{ role: 'user', content: 'x' }]),
    (e: unknown) => e instanceof BrError && e.code === 'LLM_AUTH',
  )
  assert.equal(hits, 1, '401 不重试（重试不会变好）')
  assert.equal(llm.authFailed, true, '粘性置位')
  // 第二次请求：直接短路，不再发 HTTP
  await assert.rejects(() => llm.chatJson([{ role: 'user', content: 'y' }]), (e: unknown) => isAuthError(e))
  assert.equal(hits, 1, '粘性短路：不再发 HTTP')
  assert.equal(llm.stats.calls, 1, '调用账不因无效重试膨胀')
})

test('client：403 同样判 LLM_AUTH；400 / 404 / 500 不误判', async () => {
  for (const [status, expectAuth] of [[403, true], [400, false], [404, false], [500, false]] as const) {
    const llm = new LlmClient({
      baseUrl: 'http://127.0.0.1:9/v1', model: 'm', maxRetries: 0, retryDelayMs: 1,
      fetchImpl: (async () => reply(status, '{"error":"x"}')) as never,
    })
    let code = ''
    try { await llm.chatJson([{ role: 'user', content: 'x' }]) } catch (e) { code = (e as { code?: string }).code ?? '' }
    assert.equal(code === 'LLM_AUTH', expectAuth, `HTTP ${status} → ${code}`)
    assert.equal(llm.authFailed, expectAuth, `HTTP ${status} 的 authFailed`)
  }
})

test('isAuthError：鸭子类型（跨模块边界也成立）；其它错误为 false', () => {
  assert.equal(isAuthError(new BrError('LLM_AUTH', 'x')), true)
  assert.equal(isAuthError({ code: 'LLM_AUTH' }), true, '跨 realm / 动态 import 的纯对象也认')
  assert.equal(isAuthError(new BrError('LLM_HTTP', 'x')), false)
  assert.equal(isAuthError(new Error('boom')), false)
  assert.equal(isAuthError(null), false)
  assert.equal(isAuthError(undefined), false)
  assert.equal(isAuthError('LLM_AUTH'), false, '字符串不算')
})

test('run-review：凭证失效 → 立刻中止、未完成清单齐全、产物落盘、不抛', async () => {
  const mock = await startMockDsapi({ port: 0, quiet: true } as never)
  const dir = mkdtempSync(join(tmpdir(), 'br-auth-'))
  try {
    let n = 0
    // 前 3 次走真 mock，之后一律 401（模拟「跑了几步后凭证过期」）
    const flaky = new LlmClient({
      baseUrl: mock.baseUrl,
      model: 'mock',
      retryDelayMs: 1,
      fetchImpl: (async (u: string, init: unknown) => {
        n += 1
        if (n > 3) return reply(401, '{"error":{"message":"unauthorized"}}')
        return (globalThis.fetch as unknown as (a: string, b: unknown) => Promise<Response>)(u, init)
      }) as never,
    })
    const res = await runReview({
      docPath: 'fixtures/sample-book.md',
      outDir: join(dir, 'out'),
      baseUrl: mock.baseUrl,
      model: 'mock',
      asOf: '2026-12-18',
      arm: 'B',
      llm: flaky,
    })
    // 不抛；明确标记中止
    assert.equal(res.authAborted, true, '应标记 authAborted')
    // 立刻停止：调用数远小于全量 120
    assert.ok(res.calls.baseCalls < 30, `应立刻停止（实际 ${res.calls.baseCalls} 次，全量为 120）`)
    assert.equal(res.calls.hitCap, false, '不是调用账触顶')
    // 未完成清单齐全（不静默）
    assert.equal(res.unfinishedWindows?.length, res.windows, '全部窗口记为未完成')
    assert.equal(res.unfinishedChannels?.length, 9, '全部 9 通道记为未完成')
    assert.equal(res.reviewedWindows, 0)
    // 告警说明可续跑
    const warn = res.warnings.filter((w) => w.includes('凭证失效'))
    assert.equal(warn.length, 1, '恰好一条凭证告警')
    assert.match(warn[0]!, /--resume/)
    // 产物照常落盘（可续跑）
    const audit = JSON.parse(readFileSync(join(dir, 'out', 'audit.json'), 'utf8'))
    assert.equal(audit.authAborted, true, 'audit.json 记 authAborted')
    assert.ok(Array.isArray(audit.unfinishedWindows) && audit.unfinishedWindows.length === res.windows)
    assert.ok(Array.isArray(audit.unfinishedChannels) && audit.unfinishedChannels.length === 9)
    // 报告披露未完成（不把「没跑」伪装成「跑过没发现」）
    const md = readFileSync(join(dir, 'out', 'report.md'), 'utf8')
    assert.ok(md.includes('未完成窗口'), '报告披露未完成窗口')
    assert.ok(md.includes('未完成通道'), '报告披露未完成通道')
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('run-review：凭证正常 → authAborted=false，不影响既有流程', async () => {
  const mock = await startMockDsapi({ port: 0, quiet: true } as never)
  const dir = mkdtempSync(join(tmpdir(), 'br-auth-ok-'))
  try {
    const res = await runReview({
      docPath: 'fixtures/sample-book.md',
      outDir: join(dir, 'out'),
      baseUrl: mock.baseUrl,
      model: 'mock',
      asOf: '2026-12-18',
      arm: 'A',
    })
    assert.equal(res.authAborted, false)
    assert.equal(res.unfinishedWindows?.length ?? 0, 0)
    assert.equal(res.unfinishedChannels?.length ?? 0, 0)
    assert.equal(res.warnings.filter((w) => w.includes('凭证失效')).length, 0)
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
