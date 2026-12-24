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
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('run-review：S4 窗口**中途**凭证失效 → 不落检查点、该窗口记未完成、--resume 会重跑（rev-dr D-1）', async () => {
  const mock = await startMockDsapi({ port: 0, quiet: true } as never)
  const dir = mkdtempSync(join(tmpdir(), 'br-auth-mid-'))
  const out = join(dir, 'out')
  try {
    // S2 = 25 次调用；第 40 次落在第 3 个窗口内部（每窗 7 次）→ 该窗口跑到一半凭证失效
    let n = 0
    let failAt = 40
    const mk = (): LlmClient => new LlmClient({
      baseUrl: mock.baseUrl,
      model: 'mock',
      retryDelayMs: 1,
      fetchImpl: (async (u: string, init: unknown) => {
        n += 1
        if (n > failAt) return reply(401, '{"error":{"message":"unauthorized"}}')
        return (globalThis.fetch as unknown as (a: string, b: unknown) => Promise<Response>)(u, init)
      }) as never,
    })

    const r1 = await runReview({
      docPath: 'fixtures/sample-book.md', outDir: out, baseUrl: mock.baseUrl, model: 'mock',
      asOf: '2026-12-18', arm: 'B', llm: mk(),
    })
    assert.equal(r1.authAborted, true)
    const realHttp = n
    // D-2：账上调用数 == 真实 HTTP 数（不把「未发出」的请求计入）
    assert.equal(r1.calls.baseCalls + r1.calls.retryCalls, realHttp, '调用账应与真实 HTTP 数一致')
    // 被中断的窗口**不落检查点 / 不写 window-results**
    const files = readdirSync(join(out, 'window-results')).filter((f) => f.endsWith('.json'))
    assert.equal(files.length, r1.reviewedWindows, '结果文件数 == 已评审窗口数（被中断的窗口不留产物）')
    assert.ok((r1.unfinishedWindows?.length ?? 0) > 0, '被中断的窗口须记入未完成')
    assert.equal((r1.reviewedWindows ?? 0) + (r1.unfinishedWindows?.length ?? 0), r1.windows, '已评审 + 未完成 == 总窗口')
    // 产物里不得有 partial 窗口（partial 说明跑了一半却落了盘）
    for (const f of files) {
      const w = JSON.parse(readFileSync(join(out, 'window-results', f), 'utf8')) as { partial?: boolean }
      assert.notEqual(w.partial, true, `${f} 不应是 partial（被中断的窗口不该落盘）`)
    }
    // 报告须写明「凭证失效」而不是只说「调用账触顶」
    const md = readFileSync(join(out, 'report.md'), 'utf8')
    assert.ok(md.includes('凭证失效中止'), '§12.3 须写明凭证失效原因')
    assert.ok(md.includes('--resume'), '须给出续跑办法')

    // 修复凭证后 --resume：被中断的窗口必须**重跑**（不是命中旧检查点）
    failAt = Number.MAX_SAFE_INTEGER
    const r2 = await runReview({
      docPath: 'fixtures/sample-book.md', outDir: out, baseUrl: mock.baseUrl, model: 'mock',
      asOf: '2026-12-18', arm: 'B', resume: true, llm: mk(),
    })
    assert.equal(r2.authAborted, false, '凭证恢复后不再中止')
    assert.equal(r2.reviewedWindows, r2.windows, '续跑后全部窗口已评审')
    assert.equal(r2.unfinishedWindows?.length ?? 0, 0)
    const files2 = readdirSync(join(out, 'window-results')).filter((f) => f.endsWith('.json'))
    assert.equal(files2.length, r2.windows, '每窗都有结果')
    for (const f of files2) {
      const w = JSON.parse(readFileSync(join(out, 'window-results', f), 'utf8')) as { partial?: boolean; candidates?: unknown[] }
      assert.notEqual(w.partial, true, `${f} 续跑后不应仍是 partial`)
    }
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('run-review：同 outDir 不带 --resume 重跑并中途失效 → 未完成统计按**本次**（rev-dr2 R-1）', async () => {
  const mock = await startMockDsapi({ port: 0, quiet: true } as never)
  const dir = mkdtempSync(join(tmpdir(), 'br-auth-rerun-'))
  const out = join(dir, 'out')
  try {
    let n = 0
    let failAt = Number.MAX_SAFE_INTEGER
    const mk = (): LlmClient => new LlmClient({
      baseUrl: mock.baseUrl, model: 'mock', retryDelayMs: 1,
      fetchImpl: (async (u: string, init: unknown) => {
        n += 1
        if (n > failAt) return reply(401, '{"error":{"message":"unauthorized"}}')
        return (globalThis.fetch as unknown as (a: string, b: unknown) => Promise<Response>)(u, init)
      }) as never,
    })
    // 第一次：完整跑完（12 窗都有 window-results/*.json）
    const full = await runReview({
      docPath: 'fixtures/sample-book.md', outDir: out, baseUrl: mock.baseUrl, model: 'mock',
      asOf: '2026-12-18', arm: 'B', llm: mk(),
    })
    assert.equal(full.reviewedWindows, full.windows, '第一次应全部评审')
    assert.equal(readdirSync(join(out, 'window-results')).filter((f) => f.endsWith('.json')).length, full.windows)

    // 第二次：不带 --resume，同 outDir 重跑，第 40 次起 401
    n = 0
    failAt = 40
    const r = await runReview({
      docPath: 'fixtures/sample-book.md', outDir: out, baseUrl: mock.baseUrl, model: 'mock',
      asOf: '2026-12-18', arm: 'B', llm: mk(),
    })
    assert.equal(r.authAborted, true)
    // 关键：未完成统计必须按**本次**，不得被上次遗留的结果文件骗过。
    // 并发口径（run-review 的 STAGE_CONCURRENCY=6）：第 40 次 401 落在第一批 6 窗并发的 VERIFIER 途程中 →
    // 本轮 0 窗真正完成（串行时是「2 窗」）。断言不写死具体窗数，只要求「本次 < 全部」
    // —— 若按上次遗留的 window-results 文件统计，会得到 reviewedWindows === windows 而失败。
    assert.ok((r.reviewedWindows ?? 0) < r.windows!, `本次未评审完全部窗口（实际 ${r.reviewedWindows} / ${r.windows}）`)
    assert.equal(r.reviewedWindows, 0, '并发下第 40 次 401 落在第一批 6 窗的 VERIFIER 途程中 → 本轮 0 窗完成（确定性：请求启动序固定）')
    assert.equal(r.unfinishedWindows?.length, r.windows! - (r.reviewedWindows ?? 0), '其余窗口全部记未完成')
    assert.equal((r.reviewedWindows ?? 0) + (r.unfinishedWindows?.length ?? 0), r.windows!, '已评审 + 未完成 == 总窗口')
    const md = readFileSync(join(out, 'report.md'), 'utf8')
    assert.ok(md.includes('凭证失效中止'))
    assert.ok(!/未完成窗口 \| 无/.test(md), '报告不得说「未完成窗口 无」')
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('run-review：S2 中止时 PARSE_REF 的 HTTP 不进 baseCalls（rev-dr2 R-2）', async () => {
  const mock = await startMockDsapi({ port: 0, quiet: true } as never)
  const dir = mkdtempSync(join(tmpdir(), 'br-auth-r2-'))
  try {
    const refs = [1, 2, 3].map((i) => `[${i}] 脏题录${i}[M]. 北京: 出版社, 2021.`).join('\n')
    const doc = join(dir, 'b.md')
    writeFileSync(doc, `# 第一章\n\n正文${[1, 2, 3].map((i) => `[${i}]`).join('')}。\n\n## 参考文献\n\n${refs}\n`)
    let n = 0
    // S3 PARSE_REF 用掉前 3 次；第 4 次（章卡）起 401 → S2 中止
    const llm = new LlmClient({
      baseUrl: mock.baseUrl, model: 'mock', retryDelayMs: 1,
      fetchImpl: (async (u: string, init: unknown) => {
        n += 1
        if (n > 4) return reply(401, '{"error":{"message":"unauthorized"}}')
        return (globalThis.fetch as unknown as (a: string, b: unknown) => Promise<Response>)(u, init)
      }) as never,
    })
    const r = await runReview({
      docPath: doc, outDir: join(dir, 'out'), baseUrl: mock.baseUrl, model: 'mock',
      asOf: '2026-12-18', arm: 'B', llm,
    })
    assert.equal(r.authAborted, true)
    const parseRef = r.parseRefCalls ?? 0
    assert.ok(parseRef > 0, '前提：跑过 PARSE_REF')
    assert.equal(r.calls.baseCalls + r.calls.retryCalls, n - parseRef,
      `baseCalls 不得含 PARSE_REF（真实 HTTP ${n} − parseRefCalls ${parseRef}）`)
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('run-review：audit.json 记真实 HTTP 数（含 client 透明重试；rev-dr2 R-3）', async () => {
  const mock = await startMockDsapi({ port: 0, quiet: true } as never)
  const dir = mkdtempSync(join(tmpdir(), 'br-auth-r3-'))
  try {
    let n = 0
    let injected = 0
    const llm = new LlmClient({
      baseUrl: mock.baseUrl, model: 'mock', retryDelayMs: 1,
      fetchImpl: (async (u: string, init: unknown) => {
        n += 1
        if (injected < 2 && n % 30 === 0) { injected += 1; return reply(503, '{"error":"x"}') }
        return (globalThis.fetch as unknown as (a: string, b: unknown) => Promise<Response>)(u, init)
      }) as never,
    })
    const r = await runReview({
      docPath: 'fixtures/sample-book.md', outDir: join(dir, 'out'), baseUrl: mock.baseUrl, model: 'mock',
      asOf: '2026-12-18', arm: 'B', llm,
    })
    assert.equal(injected, 2, '前提：注入了 2 次 503（client 内部重试成功）')
    const audit = JSON.parse(readFileSync(join(dir, 'out', 'audit.json'), 'utf8')) as { realHttpCalls?: number; realHttpRetries?: number }
    assert.equal(audit.realHttpCalls, n, 'audit.json 记真实 HTTP 数（含透明重试）')
    assert.equal(audit.realHttpRetries, 2, '记真实重试数')
    // agent 层上报的 calls 仍是「计划 attempt 数」（120），两者都记便于核对
    assert.equal(r.calls.baseCalls, 132, 'baseCalls 仍是 3N+7W+12 口径（S5 已接入）')
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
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
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})
