/**
 * tests/llm-router.test.ts —— v2.0 Phase 1：五角色 ModelRouter + LlmClient 角色入口。
 * 本地 node:http 桩（零外联），验证默认单端点、逐角色覆盖、普通 chat 行为不变。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'

import { LlmClient, ModelRouter, MODEL_ROLES, defaultModelRouter, normalizeModelRole } from '../src/llm/index.ts'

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
