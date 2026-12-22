/**
 * tests/llm-router.test.ts —— v2.0 Phase 1：五角色 ModelRouter + LlmClient 角色入口。
 * 本地 node:http 桩（零外联），验证默认单端点、逐角色覆盖、普通 chat 行为不变。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'

import { LlmClient, ModelRouter, MODEL_ROLES, defaultModelRouter, normalizeModelRole, PrefixCacheTracker, prefixFirstMessages, normalizeRuntime } from '../src/llm/index.ts'

async function withStub<T>(handler: (body: Record<string, any>) => unknown, fn: (baseUrl: string, seen: Record<string, any>[]) => Promise<T>): Promise<T> {
  const seen: Record<string, any>[] = []
  const server = createServer((inc: IncomingMessage, out: ServerResponse) => {
    const chunks: Buffer[] = []
    inc.on('data', (c: Buffer) => chunks.push(c))
    inc.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, any>
      seen.push(body)
      out.writeHead(200, { 'content-type': 'application/json' })
      out.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }))
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  try { return await fn(`http://127.0.0.1:${port}/v1`, seen) }
  finally { server.closeAllConnections?.(); await new Promise<void>(r => server.close(() => r())) }
}

test('ModelRouter：五角色默认同一 model，温度/effort 按槽位分层', () => {
  const router = defaultModelRouter('mock')
  assert.deepEqual([...MODEL_ROLES], ['EXTRACT', 'VERIFIER', 'DEBATE', 'PROOF', 'CHANNEL'])
  const all = router.all()
  for (const role of MODEL_ROLES) assert.equal(all[role].model, 'mock', `${role} 默认同一 dsapi 模型`)
  assert.equal(all.VERIFIER.temperature, 0.7)
  assert.equal(all.DEBATE.temperature, 0)
  assert.equal(all.PROOF.temperature, 0.3)
  assert.ok(all.VERIFIER.effort && all.DEBATE.effort, 'effort 分档存在')
  assert.equal(normalizeModelRole('parallel_worker'), 'VERIFIER')
  assert.equal(normalizeModelRole('planner-reviewer'), 'DEBATE')
  assert.equal(normalizeModelRole('nope'), null)

  const custom = new ModelRouter({ model: 'base', roles: { VERIFIER: { model: 'lens-model', temperature: 0.2, effort: 'xhigh' } } })
  assert.equal(custom.config('VERIFIER').model, 'lens-model')
  assert.equal(custom.config('VERIFIER').temperature, 0.2)
  assert.equal(custom.config('VERIFIER').effort, 'xhigh')
  assert.equal(custom.config('DEBATE').model, 'base', '未覆盖角色仍用同一默认模型')
})

test('LlmClient.chatForRole / chatJsonForRole 按角色配置发请求；chat 原行为不变', async () => {
  await withStub(() => ({}), async (baseUrl, seen) => {
    const llm = new LlmClient({ baseUrl, model: 'base' })
    await llm.chatForRole([{ role: 'user', content: 'hi' }], { role: 'VERIFIER' })
    await llm.chatForRole([{ role: 'user', content: 'hi' }], { role: 'DEBATE' })
    await llm.chat([{ role: 'user', content: 'hi' }], { temperature: 0.9 })
    assert.deepEqual(seen.map((b) => b.model), ['base', 'base', 'base'])
    assert.deepEqual(seen.map((b) => b.temperature), [0.7, 0, 0.9])
    assert.equal(seen[0]!.reasoning_effort, 'medium')
    assert.equal(seen[1]!.reasoning_effort, 'high')
    assert.equal('reasoning_effort' in seen[2]!, false, '直接 chat 不引入 effort 字段')
    assert.equal(llm.roleConfig('VERIFIER').cognitiveRole, 'parallel_worker')
  })
})

// ---------------------------------------------------------------- Prefix-First / KV-Cache 可度量（task-66）

test('prefixFirstMessages：三段式消息顺序；shared / task 为空时省略（不塞空消息）', () => {
  const full = prefixFirstMessages({ system: 'TASK: X\n规则', shared: '上下文', task: '第 1 路' })
  assert.deepEqual(full, [
    { role: 'system', content: 'TASK: X\n规则' },
    { role: 'user', content: '上下文' },
    { role: 'user', content: '第 1 路' },
  ])
  // shared 空 → 省略；task 空 → 省略
  assert.deepEqual(prefixFirstMessages({ system: 'S', shared: '', task: '' }), [{ role: 'system', content: 'S' }])
  assert.deepEqual(prefixFirstMessages({ system: 'S', shared: 'CTX', task: '' }), [
    { role: 'system', content: 'S' },
    { role: 'user', content: 'CTX' },
  ])
  assert.deepEqual(prefixFirstMessages({ system: 'S', shared: '', task: 'T' }), [
    { role: 'system', content: 'S' },
    { role: 'user', content: 'T' },
  ])
})

test('PrefixCacheTracker：同前缀重复 → reuseRatio 上升；不同前缀各自完整 Prefill', () => {
  const t = new PrefixCacheTracker()
  // 同一个 10 字节前缀 4 次：1 次必须 Prefill + 3 次可复用
  for (let i = 0; i < 4; i++) t.record('0123456789', true)
  let s = t.snapshot()
  assert.equal(s.calls, 4)
  assert.equal(s.sharedCalls, 4)
  assert.equal(s.distinctPrefixes, 1)
  assert.equal(s.uniquePrefixBytes, 10, '首次出现才必须完整 Prefill')
  assert.equal(s.reusablePrefixBytes, 30, '后续 3 次全部命中缓存')
  assert.equal(s.totalPrefixBytes, 40)
  assert.equal(s.reuseRatio, 0.75, 'reuseRatio = 30/40')

  // 换一个前缀：不得被算作复用
  t.record('不同前缀内容', true)
  s = t.snapshot()
  assert.equal(s.distinctPrefixes, 2)
  assert.equal(s.uniquePrefixBytes, 10 + Buffer.byteLength('不同前缀内容', 'utf8'))
  assert.equal(s.reusablePrefixBytes, 30, '新前缀不计入可复用')

  // 无 shared 段（只有 system）：hasShared=false 但仍按前缀去重
  const t2 = new PrefixCacheTracker()
  t2.record('S', false)
  t2.record('S', false)
  const s2 = t2.snapshot()
  assert.equal(s2.calls, 2)
  assert.equal(s2.sharedCalls, 0)
  assert.equal(s2.reusablePrefixBytes, 1)
  assert.equal(s2.reuseRatio, 0.5)

  // reset 归零
  t2.reset()
  assert.deepEqual(t2.snapshot(), {
    calls: 0, sharedCalls: 0, uniquePrefixBytes: 0, reusablePrefixBytes: 0,
    totalPrefixBytes: 0, reuseRatio: 0, distinctPrefixes: 0,
  })
})

test('LlmClient.prefixCache：同窗 7 次调用共享前缀 → KV-Cache 命中率 ≥80% 可门禁验证', async () => {
  await withStub(() => ({}), async (baseUrl) => {
    const llm = new LlmClient({ baseUrl, model: 'base' })
    const shared = '【窗口正文】' + '字'.repeat(4000)   // 同窗共享上下文（大段）
    const system = 'TASK: VERIFIER\n你是图书审读员。只输出 JSON。'
    // 模拟同窗 7 次调用：4 路 VERIFIER + DEBATE + COMPLETENESS + PROOF
    // 前缀（system + shared）逐字节相同，只有 task 段（路号 / 候选池）不同
    for (const task of ['第 1 路', '第 2 路', '第 3 路', '第 4 路', '候选池[]', '已有候选[]', 'PROOF 任务']) {
      await llm.chat(prefixFirstMessages({ system, shared, task }), { temperature: 0 })
    }
    const s = llm.prefixCache
    assert.equal(s.calls, 7, '7 次逻辑调用')
    assert.equal(s.sharedCalls, 7)
    assert.equal(s.distinctPrefixes, 1, '同窗 7 次调用前缀逐字节一致 → 1 个不同前缀')
    const prefixBytes = Buffer.byteLength(`${system}\n${shared}`, 'utf8')
    assert.equal(s.uniquePrefixBytes, prefixBytes, '只有第 1 次必须完整 Prefill')
    assert.equal(s.reusablePrefixBytes, prefixBytes * 6, '后 6 次全部命中 KV-Cache')
    assert.equal(s.totalPrefixBytes, prefixBytes * 7)
    assert.ok(s.reuseRatio >= 0.8, `KV-Cache 命中率 ${s.reuseRatio} 应 ≥ 80%（Phase 1 验收线）`)
    assert.equal(s.reuseRatio, Math.round((6 / 7) * 10000) / 10000)

    // 换一窗（新 shared）→ 前缀变化，不复用
    await llm.chat(prefixFirstMessages({ system, shared: shared + '下一窗', task: '第 1 路' }), { temperature: 0 })
    assert.equal(llm.prefixCache.distinctPrefixes, 2)
    assert.equal(llm.prefixCache.reusablePrefixBytes, prefixBytes * 6, '新窗不计入复用')

    // 旧式单条 user 消息（messages[0].role !== 'system'）不污染统计
    const before = llm.prefixCache.calls
    await llm.chat([{ role: 'user', content: 'hi' }], { temperature: 0 })
    assert.equal(llm.prefixCache.calls, before, '非三段式调用不计入 prefixCache')

    // reset
    llm.resetPrefixCache()
    assert.equal(llm.prefixCache.calls, 0)
  })
})

test('prefixCache 写入 runtime.json：normalizeRuntime 归一化 / 缺省 / 往返保留', () => {
  const n = normalizeRuntime({
    baseUrl: 'u', model: 'm',
    prefixCache: {
      calls: 7, sharedCalls: 7, uniquePrefixBytes: 100, reusablePrefixBytes: 600,
      totalPrefixBytes: 700, reuseRatio: 0.8571, distinctPrefixes: 1,
    },
  })
  assert.deepEqual(n.prefixCache, {
    calls: 7, sharedCalls: 7, uniquePrefixBytes: 100, reusablePrefixBytes: 600,
    totalPrefixBytes: 700, reuseRatio: 0.8571, distinctPrefixes: 1,
  })
  // 类型不对的字段补 0；缺 prefixCache → 不写该字段（不凭空造统计）
  const bad = normalizeRuntime({ baseUrl: 'u', model: 'm', prefixCache: { calls: 'x', reuseRatio: 'y' } })
  assert.equal(bad.prefixCache?.calls, 0)
  assert.equal(bad.prefixCache?.reuseRatio, 0)
  assert.equal(normalizeRuntime({ baseUrl: 'u', model: 'm' }).prefixCache, undefined)
  // prefixCache 不被当作「未知字段」重复保留
  assert.equal(Object.keys(n).filter((k) => k === 'prefixCache').length, 1)
})
