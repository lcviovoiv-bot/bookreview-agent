/**
 * tests/mock-dsapi.test.ts —— B0-03 验收：mock-dsapi 假端点 + 场景生成器。
 *
 * 覆盖：起服务 → GET /v1/models → chat 成功 → calls 递增；TASK 分派（VERIFIER / DEBATE /
 * COMPLETENESS / CHANNEL / CHAPTER_CARD / BOOK_CARD / LEDGER / MERGE / PROOF / PARSE_REF …）；
 * 场景按 quote 命中选候选、task 归属过滤；故障注入 noJsonMode / truncateOnce / failFirstN / slowMs；
 * 调用日志字段（task / temperature / model）；端口 0 自动分配；CLI 可执行；错误路径。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'

import { startMockDsapi, parseMockCliArgs } from '../tools/mock-dsapi.ts'
import type { MockDsapiHandle } from '../tools/mock-dsapi.ts'
import {
  taskKindOf,
  findTaskMarker,
  findTaskMarkerInMessages,
  selectCandidates,
  selectDebateVerdicts,
  normalizeScenario,
  loadScenarioFile,
  sampleScenario,
  writeSampleScenario,
  MOCK_TASK_SHAPES,
  quotesFromText,
} from '../tools/mock-scenario.ts'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const TOOLS = join(HERE, '..', 'tools')

// ---------------------------------------------------------------- 帮助函数

async function chat(
  mock: MockDsapiHandle,
  body: Record<string, unknown>,
): Promise<{ status: number; json: any; text: string }> {
  const r = await fetch(`${mock.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const text = await r.text()
  let json: any = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  return { status: r.status, json, text }
}

function userMsg(content: string): { role: string; content: string } {
  return { role: 'user', content }
}

function chatBody(text: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { model: 'mock', messages: [userMsg(text)], ...extra }
}

/** 从 chat 响应里取 content 并 JSON.parse（要求是合法 JSON 字符串）。 */
function contentJson(r: { status: number; json: any }): any {
  assert.equal(r.status, 200, `expected 200, got ${r.status}: ${JSON.stringify(r.json)}`)
  const content = r.json.choices[0].message.content
  assert.equal(typeof content, 'string', 'content must be a string')
  return JSON.parse(content)
}

const SCENARIO = {
  schema: 'bookreview/mock-scenario/1',
  candidates: [
    { quote: '本书做为一部学术专著', blockId: 'ch01.b002', summary: '做为→作为', category: 'typo', confidence: 0.8, task: 'VERIFIER' },
    { quote: '这一方法在多数情形下有效', blockId: 'ch02.b001', summary: '论断缺证据', category: 'evidence', confidence: 0.5, task: 'VERIFIER' },
    { quote: '这一方法在多数情形下有效', blockId: 'ch02.b001', summary: '完备性：缺少反例讨论', category: 'logic', confidence: 0.4, task: 'COMPLETENESS' },
    { quote: '这一方法在多数情形下有效', blockId: 'ch02.b001', summary: 'C3 论证通道命中', category: 'logic', confidence: 0.6, task: 'CHANNEL_C3' },
    { quote: '语言是思想的直接现实', blockId: 'ch03.b004', summary: '「做为」搭配混淆', category: 'typo', confidence: 0.7, task: 'PROOF', type: 'collocation', wrong: '做为', right: '作为' },
    // 不带 task：没有限定，任何候选型任务都答（只要 quote 在 prompt 里）
    { quote: '作者指出', blockId: 'ch03.b004', summary: '未限定任务，任何候选型任务都答', category: 'style', confidence: 0.3 },
    { quote: '本书做为一部学术专著', blockId: 'ch01.b002', summary: '辩论坚持该条', category: 'typo', task: 'VERIFIER', debate: 'upheld', debateReason: '原文可复核' },
    { quote: '这一方法在多数情形下有效', blockId: 'ch02.b001', summary: '辩论驳回该条', category: 'evidence', task: 'VERIFIER', debate: 'rejected', debateReason: '推断过度' },
    // task:'*' 等价于不限定（显式写法）
    { quote: '作者指出', blockId: 'ch03.b004', summary: '星号不限定的候选', category: 'style', task: '*', confidence: 0.2 },
  ],
  claimSuspects: [{ quote: '作者指出', person: '张三', position: '某大学教授', asOfQuote: '作者指出', confidence: 0.55 }],
  answers: {},
}

function fixtureScenario(): unknown {
  return JSON.parse(JSON.stringify(SCENARIO))
}

// ---------------------------------------------------------------- 场景纯函数

test('scenario: taskKindOf 覆盖全部 TASK 家族与别名', () => {
  assert.equal(taskKindOf('VERIFIER_BOOK'), 'VERIFIER')
  assert.equal(taskKindOf('VERIFIER'), 'VERIFIER')
  assert.equal(taskKindOf('debate_book'), 'DEBATE')
  assert.equal(taskKindOf('COMPLETENESS_BOOK'), 'COMPLETENESS')
  assert.equal(taskKindOf('CHAPTER_CARD'), 'CHAPTER_CARD')
  assert.equal(taskKindOf('BOOK_CARD'), 'BOOK_CARD')
  assert.equal(taskKindOf('LEDGER'), 'LEDGER')
  assert.equal(taskKindOf('MERGE'), 'MERGE')
  assert.equal(taskKindOf('MERGE_CHAPTER'), 'MERGE')
  assert.equal(taskKindOf('PROOF_BOOK'), 'PROOF')
  assert.equal(taskKindOf('PROOF'), 'PROOF')
  assert.equal(taskKindOf('CHANNEL'), 'CHANNEL')
  assert.equal(taskKindOf('CHANNEL_C3'), 'CHANNEL')
  assert.equal(taskKindOf('C9'), 'CHANNEL')
  assert.equal(taskKindOf('PARSE_REF'), 'PARSE_REF')
  assert.equal(taskKindOf('LEARN'), 'LEARN')
  assert.equal(taskKindOf('FORMAT_SPEC'), 'FORMAT_SPEC')
  assert.equal(taskKindOf('PROBE'), 'PROBE')
  assert.equal(taskKindOf('PROBE_WINDOW'), 'PROBE')
  assert.equal(taskKindOf('SOMETHING_ELSE'), 'UNKNOWN')
  assert.equal(taskKindOf(''), 'NONE')
  assert.equal(taskKindOf(null), 'NONE')
})

test('scenario: findTaskMarker 取第一个 TASK 标记（大小写不敏感，归一化为大写）', () => {
  assert.equal(findTaskMarker('TASK: VERIFIER_BOOK\n正文...'), 'VERIFIER_BOOK')
  assert.equal(findTaskMarker('前言\nTASK: CHAPTER_CARD\nTASK: BOOK_CARD'), 'CHAPTER_CARD')
  assert.equal(findTaskMarker('task:    debate_book'), 'DEBATE_BOOK')
  assert.equal(findTaskMarker('TASK: malformed-name.x'), 'MALFORMED-NAME.X')
  assert.equal(findTaskMarker('TASK：VERIFIER_BOOK\n全角冒号也认'), 'VERIFIER_BOOK')
  assert.equal(findTaskMarker('没有任务标记'), null)
  assert.equal(findTaskMarker(''), null)
  assert.equal(findTaskMarker('MY_TASK: X'), null, 'TASK 必须是独立词')
})

test('D-2: TASK 是「行首」语义 —— 正文里行内的 task: 不劫持；名尾 . / : 去掉', () => {
  // 行锚定优先：正文第 2 行里的行内 `task: BOOK_CARD` 不算（不在行首）；首行 TASK 行胜出
  assert.equal(findTaskMarker('TASK: VERIFIER_BOOK\n请阅读：task: BOOK_CARD 的意思是……'), 'VERIFIER_BOOK')
  // 行内 task: 出现在前面也不劫持 —— 没有行锚定 TASK 行时宽松回退仍能找到任意位置标记，但行内那个是「更靠前的」
  // 文本（这里只有行内一个，且没有行锚定行）→ 宽松回退按原义返回它；关键是不改变「首行优先」的结果
  assert.equal(findTaskMarker('说明：task: DEBATE_BOOK 仅为示例。\nTASK: LEDGER'), 'LEDGER')
  // 行首可有空白；大小写不敏感；CRLF 换行也认
  assert.equal(findTaskMarker('   TASK:   chAnNeL_c3\r\n正文'), 'CHANNEL_C3')
  // 名尾标点被去掉（`TASK: VERIFIER:` 不能截成 `VERIFIER:` 这种不合法名）
  assert.equal(findTaskMarker('TASK: VERIFIER:\n正文'), 'VERIFIER')
  assert.equal(findTaskMarker('TASK: PROOF_BOOK.\n正文'), 'PROOF_BOOK')
  assert.equal(findTaskMarker("TASK: 'DEBATE_BOOK'\n正文"), 'DEBATE_BOOK')
  // 行首 TASK 行优先于前面出现过的行内 task:
  assert.equal(findTaskMarker('前言 task: PROOF_BOOK 混在正文\nTASK: VERIFIER_BOOK'), 'VERIFIER_BOOK')
})

test('D-2: findTaskMarkerInMessages（messages 数组）：messages[0] 的行锚定 TASK 优先', () => {
  assert.equal(findTaskMarkerInMessages(['TASK: VERIFIER_BOOK\n正文', 'task: BOOK_CARD 行内']), 'VERIFIER_BOOK')
  // messages[0] 没有 TASK 行 → 看后面的消息
  assert.equal(findTaskMarkerInMessages(['你是审读助手。task: PROOF_BOOK 出现在正文里', 'TASK: COMPLETENESS_BOOK\n正文']), 'COMPLETENESS_BOOK')
  // 全部没有行锚定 → 宽松回退
  assert.equal(findTaskMarkerInMessages(['前言', '请按 TASK: LEDGER 输出']), 'LEDGER')
  assert.equal(findTaskMarkerInMessages(['无标记', '也无']), null)
  assert.equal(findTaskMarkerInMessages([]), null)
})

test('scenario: taskKindOf 宽松兜底别名按「词元」匹配（VERIFIERX 不认）', () => {
  assert.equal(taskKindOf('VERIFIER_BOOK_PASS1'), 'VERIFIER')
  assert.equal(taskKindOf('PROOF-BOOK'), 'PROOF')
  assert.equal(taskKindOf('CHAPTERCARD'), 'CHAPTER_CARD')
  assert.equal(taskKindOf('MERGE_CHAPTER'), 'MERGE')
  assert.equal(taskKindOf('TOTALLY_OTHER'), 'UNKNOWN')
  // 收紧：裸子串不再命中
  assert.equal(taskKindOf('VERIFIERX'), 'UNKNOWN')
  assert.equal(taskKindOf('NOTAVERIFIER'), 'UNKNOWN')
  assert.equal(taskKindOf('PROOFS'), 'UNKNOWN')
  assert.equal(taskKindOf('MY_DEBATEX'), 'UNKNOWN')
  assert.equal(taskKindOf('LEARNER'), 'UNKNOWN')
})

test('scenario: selectCandidates 只选 quote 原样出现在 prompt 且 task 归属匹配的候选', () => {
  const sc = normalizeScenario(fixtureScenario())
  const prompt = '...本书做为一部学术专著，重视材料。这一方法在多数情形下有效...'

  // VERIFIER：task:'VERIFIER' 的候选算；COMPLETENESS / CHANNEL / PROOF 专属的不算
  const v = selectCandidates(sc, prompt, 'VERIFIER_BOOK')
  assert.deepEqual(v.map((c) => c.summary), ['做为→作为', '论断缺证据', '辩论坚持该条', '辩论驳回该条'])
  assert.equal(v[0].task, undefined, '控制字段 task 不回显')

  // 同一句 quote 在 COMPLETENESS 下只给 COMPLETENESS 专属候选（不串 VERIFIER）
  const comp = selectCandidates(sc, prompt, 'COMPLETENESS_BOOK')
  assert.deepEqual(comp.map((c) => c.summary), ['完备性：缺少反例讨论'])

  // CHANNEL_C3 与 C3 互认
  assert.deepEqual(selectCandidates(sc, prompt, 'C3').map((c) => c.summary), ['C3 论证通道命中'])
  assert.deepEqual(selectCandidates(sc, prompt, 'CHANNEL_C3').map((c) => c.summary), ['C3 论证通道命中'])
  // 别的通道不串
  assert.deepEqual(selectCandidates(sc, prompt, 'CHANNEL_C5').map((c) => c.summary), [])

  // PROOF：只给 task:'PROOF' 的（以及不限定的）；prompt 得含它的 quote
  assert.deepEqual(selectCandidates(sc, prompt, 'PROOF_BOOK').map((c) => c.summary), [])
  const withProofQuote = '作者指出，语言是思想的直接现实。'
  assert.deepEqual(
    selectCandidates(sc, withProofQuote, 'PROOF_BOOK').map((c) => c.summary),
    ['「做为」搭配混淆', '未限定任务，任何候选型任务都答', '星号不限定的候选'],
  )
  // 不限定（省略 task）与 task:'*' 的候选，只要 quote 命中，任何候选型任务都答
  assert.deepEqual(
    selectCandidates(sc, withProofQuote, 'VERIFIER_BOOK').map((c) => c.summary),
    ['未限定任务，任何候选型任务都答', '星号不限定的候选'],
  )
  assert.deepEqual(
    selectCandidates(sc, '作者指出', 'COMPLETENESS_BOOK').map((c) => c.summary),
    ['未限定任务，任何候选型任务都答', '星号不限定的候选'],
  )
  assert.deepEqual(selectCandidates(sc, '作者指出', 'MERGE').map((c) => c.summary), ['未限定任务，任何候选型任务都答', '星号不限定的候选'])
  // 非候选型任务（CHAPTER_CARD 等）永远不按 quote 给候选
  assert.deepEqual(selectCandidates(sc, withProofQuote, 'CHAPTER_CARD'), [])
  assert.deepEqual(selectCandidates(sc, withProofQuote, 'LEDGER'), [])

  // quote 不出现 → 一个都不给
  assert.deepEqual(selectCandidates(sc, '完全不相关的文本', 'VERIFIER_BOOK'), [])
  // DEBATE 的控制字段也不回显
  const forDebate = selectCandidates(sc, prompt, 'VERIFIER')
  for (const c of forDebate) {
    assert.equal(c.task, undefined)
    assert.equal(c.debate, undefined)
    assert.equal(c.debateReason, undefined)
  }
})

test('scenario: selectDebateVerdicts 按 quote 命中出裁决（缺省 upheld）', () => {
  const sc = normalizeScenario(fixtureScenario())
  const prompt = '本书做为一部学术专著。这一方法在多数情形下有效。'
  const v = selectDebateVerdicts(sc, prompt)
  assert.equal(v.length, 6, '所有 quote 命中的候选各一条裁决')
  assert.deepEqual(v.map((x) => x.verdict), ['upheld', 'upheld', 'upheld', 'upheld', 'upheld', 'rejected'])
  assert.equal(v[0].quote, '本书做为一部学术专著')
  assert.equal(v[v.length - 1].reason, '推断过度')
  assert.equal(v[0].index, 0)
  assert.equal(v[5].index, 5)
})

test('scenario: normalizeScenario 接受裸数组 / 空值；loadScenarioFile 缺失与损坏回退空表', () => {
  const bare = normalizeScenario([{ quote: 'x' }])
  assert.equal(bare.candidates?.length, 1)
  assert.deepEqual(normalizeScenario(null).candidates, [])
  assert.throws(() => normalizeScenario(42))

  const missing = loadScenarioFile(join(tmpdir(), 'definitely-not-here-mock-scenario.json'))
  assert.equal(missing.loaded, false)
  assert.equal(missing.reason, 'missing')
  assert.deepEqual(missing.scenario.candidates, [])

  const dir = mkdtempSync(join(tmpdir(), 'br-mock-sc-'))
  try {
    const bad = join(dir, 'bad.json')
    writeFileSync(bad, '{ not json', 'utf8')
    const r = loadScenarioFile(bad)
    assert.equal(r.loaded, false)
    assert.ok(String(r.reason).startsWith('invalid:'), 'reason 记下损坏原因')
    assert.deepEqual(r.scenario.candidates, [])

    const good = join(dir, 'good.json')
    writeSampleScenario(good, { quotes: ['第一句样书文本足够长', '第二句样书文本也足够长'] })
    const g = loadScenarioFile(good)
    assert.equal(g.loaded, true)
    assert.ok((g.scenario.candidates?.length ?? 0) >= 2)
    assert.ok(existsSync(good))
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('scenario: sampleScenario 确定性可用（quote 命中可选出候选，含 PROOF 与 claim_suspect）', () => {
  const a = sampleScenario()
  const b = sampleScenario()
  assert.deepEqual(a, b, '无随机、无时间戳：两次生成完全相同')
  const quotes = (a.candidates ?? []).map((c) => c.quote)
  assert.ok(quotes.length >= 4)
  const prompt = quotes.join('\n')
  const v = selectCandidates(a, prompt, 'VERIFIER_BOOK')
  assert.ok(v.length >= 4, '默认样例至少 4 条 VERIFIER 候选可命中')
  for (const c of v) {
    assert.ok(quotes.includes(String(c.quote)), '每个候选 quote 都出现在 prompt 里')
    assert.equal(typeof c.summary, 'string')
    assert.equal(c.task, undefined)
  }
  const p = selectCandidates(a, prompt, 'PROOF_BOOK')
  assert.ok(p.length >= 1 && p.every((c) => c.type === 'collocation'))
  assert.equal((a.claimSuspects ?? []).length, 1)

  // quotesFromText：只收 8–60 字的行，去重保序
  const qt = quotesFromText('短\n这一行是足够长的样书句子。\n这一行是足够长的样书句子。\n' + '长'.repeat(70), 5)
  assert.deepEqual(qt, ['这一行是足够长的样书句子。'])
})

// ---------------------------------------------------------------- HTTP 基本链路

test('http: 起服务（端口 0 自动分配）→ GET /v1/models → chat 成功 → calls 递增', async () => {
  const mock = await startMockDsapi({ quiet: true, scenario: fixtureScenario() })
  try {
    assert.ok(mock.port > 0, '端口 0 应被分配成真实端口')
    assert.equal(mock.baseUrl, `http://127.0.0.1:${mock.port}/v1`)
    assert.equal(mock.calls, 0)

    const mr = await fetch(`${mock.baseUrl}/models`)
    assert.equal(mr.status, 200)
    const models = (await mr.json()) as any
    assert.equal(models.object, 'list')
    assert.equal(models.data[0].id, 'mock')
    assert.equal(mock.calls, 0, 'GET /models 不计 chat calls')

    const r1 = await chat(mock, chatBody('TASK: VERIFIER_BOOK\n本书做为一部学术专著，值得讨论。', { temperature: 0.7 }))
    const j1 = contentJson(r1)
    assert.ok(Array.isArray(j1.candidates))
    assert.equal(j1.candidates.length, 2, 'VERIFIER：该句的 2 条 VERIFIER 候选（做为→作为 / 辩论坚持该条）')
    assert.equal(j1.candidates[0].summary, '做为→作为')
    assert.equal(j1.candidates[0].category, 'typo')
    assert.equal(j1.candidates[0].blockId, 'ch01.b002')
    assert.equal(j1.candidates[0].task, undefined, '控制字段不回显')
    assert.equal(r1.json.object, 'chat.completion')
    assert.equal(r1.json.choices[0].finish_reason, 'stop')
    assert.equal(r1.json.choices[0].message.role, 'assistant')
    assert.equal(r1.json.model, 'mock')
    assert.ok(r1.json.usage.prompt_tokens > 0)
    assert.equal(mock.calls, 1)

    const r2 = await chat(mock, chatBody('TASK: VERIFIER_BOOK\n这一方法在多数情形下有效。', { temperature: 0.7, model: 'custom-model' }))
    contentJson(r2)
    assert.equal(mock.calls, 2, 'calls 递增')
    assert.equal(mock.log.length, 2)

    // 日志字段：task / temperature / model / jsonMode / ok
    const e1 = mock.log[0]
    assert.equal(e1.task, 'VERIFIER_BOOK')
    assert.equal(e1.taskKind, 'VERIFIER')
    assert.equal(e1.temperature, 0.7)
    assert.equal(e1.model, 'mock')
    assert.equal(e1.jsonMode, false)
    assert.equal(e1.ok, true)
    assert.equal(e1.status, 200)
    assert.equal(e1.finishReason, 'stop')
    assert.equal(e1.candidates, 2)
    assert.equal(e1.index, 1)
    assert.equal(typeof e1.at, 'string')
    const e2 = mock.log[1]
    assert.equal(e2.model, 'custom-model')
    assert.equal(e2.temperature, 0.7)
    assert.equal(e2.index, 2)

    // stats 汇总
    const st = mock.stats
    assert.equal(st.calls, 2)
    assert.equal(st.ok, 2)
    assert.equal(st.errors, 0)
    assert.equal(st.byTask.VERIFIER_BOOK, 2)

    // 不带 TASK 的探针请求：纯文本 ok
    const r3 = await chat(mock, chatBody('ping'))
    assert.equal(r3.status, 200)
    assert.equal(r3.json.choices[0].message.content, 'ok')
    assert.equal(mock.log[2].task, null)
    assert.equal(mock.log[2].taskKind, 'NONE')
    assert.equal(mock.log[2].temperature, null, '没传 temperature 就记 null')
    assert.equal(mock.log[2].model, 'mock', 'body 里传了 model=mock')
    // 带 response_format 的探针：合法 JSON
    const r4 = await chat(mock, chatBody('ping', { response_format: { type: 'json_object' } }))
    assert.deepEqual(contentJson(r4), { ok: true })
    assert.equal(mock.log[3].jsonMode, true)
    // 既没传 model 也没传 temperature → 两边都记 null
    const r5 = await chat(mock, { messages: [userMsg('ping')] })
    assert.equal(r5.status, 200)
    assert.equal(mock.log[4].model, null)
    assert.equal(mock.log[4].temperature, null)
    assert.equal(mock.calls, 5)
  } finally {
    await mock.close()
  }
})

test('http: TASK 分派到各任务的合法 JSON 结构（空池也给合法结构）', async () => {
  const mock = await startMockDsapi({ quiet: true, scenario: {} })
  try {
    const cases: { task: string; check: (j: any) => void }[] = [
      { task: 'VERIFIER_BOOK', check: (j) => assert.deepEqual(j, { candidates: [] }) },
      { task: 'COMPLETENESS_BOOK', check: (j) => assert.deepEqual(j, { candidates: [] }) },
      { task: 'CHANNEL_C3', check: (j) => assert.deepEqual(j, { candidates: [] }) },
      { task: 'PROOF_BOOK', check: (j) => assert.deepEqual(j, { candidates: [], claim_suspect: [] }) },
      { task: 'DEBATE_BOOK', check: (j) => assert.deepEqual(j, { verdicts: [] }) },
      { task: 'MERGE', check: (j) => assert.deepEqual(j, { candidates: [], chapterComment: '', rejected: [] }) },
      { task: 'CHAPTER_CARD', check: (j) => assert.ok(Array.isArray(j.keyClaims) && Array.isArray(j.structure) && typeof j.summary === 'string') },
      { task: 'BOOK_CARD', check: (j) => assert.ok(Array.isArray(j.structure) && Array.isArray(j.keyTerms) && typeof j.thesis === 'string') },
      { task: 'LEDGER', check: (j) => assert.deepEqual(j, { terms: [], claims: [], crossRefs: [] }) },
      { task: 'PARSE_REF', check: (j) => assert.equal(j.provenance, 'mock') },
      { task: 'LEARN', check: (j) => assert.deepEqual(j, { patch: [] }) },
      { task: 'FORMAT_SPEC', check: (j) => assert.deepEqual(j, { rules: [] }) },
      { task: 'PROBE', check: (j) => assert.equal(j.confirmed_no_issue, true) },
    ]
    for (const c of cases) {
      const r = await chat(mock, chatBody(`TASK: ${c.task}\n正文`, { response_format: { type: 'json_object' } }))
      const j = contentJson(r)
      c.check(j)
      // 实际产出顶层键与 MOCK_TASK_SHAPES 说明表一致（提示词作者按表写字段）
      const kind = taskKindOf(c.task)
      const declared = [...(MOCK_TASK_SHAPES[kind] ?? [])].sort()
      assert.deepEqual(Object.keys(j).sort(), declared, `${c.task} 的顶层键应与 MOCK_TASK_SHAPES.${kind} 一致`)
    }
    // CHAPTER_CARD 带上 prompt 里的 ch id
    const rc = await chat(mock, chatBody('TASK: CHAPTER_CARD\nchapterId: ch07 第一章 绪论'))
    assert.equal(contentJson(rc).chapterId, 'ch07')

    // 认不出的 TASK：合法 JSON 里带 error，仍 200
    const ru = await chat(mock, chatBody('TASK: MYSTERY_TASK\n正文'))
    assert.deepEqual(contentJson(ru), { error: 'unknown_task', task: 'MYSTERY_TASK' })
    assert.equal(mock.log[mock.log.length - 1].taskKind, 'UNKNOWN')

    // 每个任务的 log.task 都记对了
    const seen = mock.log.map((l) => l.task)
    for (const c of cases) assert.ok(seen.includes(c.task), `log.task 应含 ${c.task}`)
  } finally {
    await mock.close()
  }
})

test('http: 候选按 quote 命中过滤；task 归属与别名；quote 不在 prompt 就不给', async () => {
  const mock = await startMockDsapi({ quiet: true, scenario: fixtureScenario() })
  try {
    // 只命中第一句 → 只有该句的 VERIFIER 候选（含 '*' 的那条「作者指出」不在 prompt 里）
    const a = contentJson(await chat(mock, chatBody('TASK: VERIFIER_BOOK\n本书做为一部学术专著，值得讨论。')))
    assert.equal(a.candidates.length, 2)
    assert.ok(a.candidates.every((c: any) => c.quote === '本书做为一部学术专著'))
    assert.equal(mock.log[mock.log.length - 1].candidates, 2)

    // 两句都命中 → 只给 COMPLETENESS 归属的那条（VERIFIER 候选不串台）
    const b = contentJson(await chat(mock, chatBody('TASK: COMPLETENESS_BOOK\n本书做为一部学术专著。这一方法在多数情形下有效。')))
    assert.deepEqual(b.candidates.map((c: any) => c.category), ['logic'])

    // DEBATE：prompt 里只有第二句 → 只对该句候选出裁决
    const d = contentJson(await chat(mock, chatBody('TASK: DEBATE_BOOK\n这一方法在多数情形下有效。')))
    assert.equal(d.verdicts.length, 4)
    assert.equal(d.verdicts.every((v: any) => v.quote === '这一方法在多数情形下有效'), true)
    assert.equal(d.verdicts[d.verdicts.length - 1].verdict, 'rejected')

    // PROOF：claim_suspect 只在「作者指出」出现时返回
    const p1 = contentJson(await chat(mock, chatBody('TASK: PROOF_BOOK\n作者指出，语言是思想的直接现实。')))
    assert.equal(p1.claim_suspect.length, 1)
    assert.equal(p1.claim_suspect[0].person, '张三')
    assert.ok(p1.candidates.some((c: any) => c.type === 'collocation'))
    const p2 = contentJson(await chat(mock, chatBody('TASK: PROOF_BOOK\n不含任何候选句子。')))
    assert.deepEqual(p2, { candidates: [], claim_suspect: [] })

    // prompt 在 system + user 两条 message 里 → 拼接后仍能命中
    const split = contentJson(
      await chat(mock, {
        model: 'mock',
        messages: [userMsg('TASK: VERIFIER_BOOK'), userMsg('本书做为一部学术专著')],
      }),
    )
    assert.equal(split.candidates.length, 2)
  } finally {
    await mock.close()
  }
})

test('http: 场景 answers 可按 TASK 名整段覆盖答案', async () => {
  const sc: any = fixtureScenario()
  sc.answers = {
    CHAPTER_CARD: { chapterId: 'ch01', title: '自定义章卡', summary: '覆盖', keyClaims: ['a'], structure: [], notes: '' },
    VERIFIER_BOOK: { candidates: [{ quote: '任意', summary: '被覆盖的候选' }] },
    PROOF: '这不是 JSON {', // 字符串答案原样回显（演示可造非 JSON / 任意文本）
  }
  const mock = await startMockDsapi({ quiet: true, scenario: sc })
  try {
    const cc = contentJson(await chat(mock, chatBody('TASK: CHAPTER_CARD\nch01')))
    assert.equal(cc.title, '自定义章卡')
    const v = contentJson(await chat(mock, chatBody('TASK: VERIFIER_BOOK\n任意文本')))
    assert.equal(v.candidates[0].summary, '被覆盖的候选')
    const p = await chat(mock, chatBody('TASK: PROOF_BOOK\n任意'))
    assert.equal(p.json.choices[0].message.content, '这不是 JSON {')
    assert.equal(mock.log[mock.log.length - 1].candidates, 0)
  } finally {
    await mock.close()
  }
})

// ---------------------------------------------------------------- 故障注入

test('fault: noJsonMode —— 带 response_format 返回 400，不带则正常（客户端应去掉 json 模式重试）', async () => {
  const mock = await startMockDsapi({ quiet: true, scenario: fixtureScenario(), noJsonMode: true })
  try {
    const bad = await chat(mock, chatBody('TASK: VERIFIER_BOOK\n本书做为一部学术专著', { response_format: { type: 'json_object' } }))
    assert.equal(bad.status, 400)
    assert.equal(bad.json.error.code, 'response_format_unsupported')
    assert.equal(mock.calls, 1)
    assert.equal(mock.log[0].status, 400)
    assert.equal(mock.log[0].ok, false)
    assert.equal(mock.log[0].fault, 'noJsonMode')
    assert.equal(mock.log[0].task, 'VERIFIER_BOOK', '失败的请求也记 task')
    assert.equal(mock.stats.errors, 1)
    assert.equal(mock.stats.faults.noJsonMode, 1)

    // 去掉 response_format → 成功
    const ok = await chat(mock, chatBody('TASK: VERIFIER_BOOK\n本书做为一部学术专著'))
    assert.equal(ok.status, 200)
    assert.equal(contentJson(ok).candidates.length, 2)
    assert.equal(mock.calls, 2)
    assert.equal(mock.log[1].ok, true)
    assert.equal(mock.log[1].fault, null)

    // 非 chat 端点不受影响
    assert.equal((await fetch(`${mock.baseUrl}/models`)).status, 200)
  } finally {
    await mock.close()
  }
})

test('fault: failFirstN —— 前 N 个 chat 请求 503，之后正常', async () => {
  const mock = await startMockDsapi({ quiet: true, scenario: fixtureScenario(), failFirstN: 2 })
  try {
    const r1 = await chat(mock, chatBody('TASK: VERIFIER_BOOK\n本书做为一部学术专著'))
    const r2 = await chat(mock, chatBody('TASK: VERIFIER_BOOK\n本书做为一部学术专著'))
    assert.equal(r1.status, 503)
    assert.equal(r2.status, 503)
    assert.equal(r1.json.error.code, 'mock_failure')
    assert.deepEqual(mock.log.map((l) => l.status), [503, 503])
    assert.deepEqual(mock.log.map((l) => l.fault), ['failFirstN', 'failFirstN'])
    assert.equal(mock.calls, 2, '失败的请求也计入 calls')
    assert.equal(mock.stats.faults.failFirstN, 2)

    const r3 = await chat(mock, chatBody('TASK: VERIFIER_BOOK\n本书做为一部学术专著'))
    assert.equal(r3.status, 200)
    assert.equal(contentJson(r3).candidates.length, 2)
    assert.equal(mock.log[2].fault, null)
    assert.equal(mock.calls, 3)
    assert.equal(mock.stats.ok, 1)
    assert.equal(mock.stats.errors, 2)

    // 第 4 个也正常（只挂前 N 个）
    assert.equal((await chat(mock, chatBody('ping'))).status, 200)
  } finally {
    await mock.close()
  }
})

test('fault: truncateOnce —— 第一次正常应答 finish_reason=length 且半截 JSON（不是合法 JSON），之后恢复正常', async () => {
  const mock = await startMockDsapi({ quiet: true, scenario: fixtureScenario(), truncateOnce: true })
  try {
    // 无 TASK 的探针不消耗这一次
    const probe = await chat(mock, chatBody('ping'))
    assert.equal(probe.status, 200)
    assert.equal(mock.log[0].fault, null)
    assert.equal(mock.log[0].finishReason, 'stop')

    const t = await chat(mock, chatBody('TASK: VERIFIER_BOOK\n本书做为一部学术专著，值得讨论。'))
    assert.equal(t.status, 200)
    assert.equal(t.json.choices[0].finish_reason, 'length')
    const cut = t.json.choices[0].message.content
    assert.equal(typeof cut, 'string')
    assert.ok(cut.length > 0)
    assert.throws(() => JSON.parse(cut), '半截 JSON 不应能被直接解析')
    assert.equal(mock.log[1].fault, 'truncateOnce')
    assert.equal(mock.log[1].finishReason, 'length')
    assert.equal(mock.log[1].candidates, 0)
    assert.equal(mock.stats.faults.truncateOnce, 1)

    // 续写：把半截输出作为 assistant 消息带回来 → 只回剩余部分，拼起来就是完整合法 JSON
    const cont = await chat(mock, {
      model: 'mock',
      messages: [userMsg('TASK: VERIFIER_BOOK\n本书做为一部学术专著，值得讨论。'), { role: 'assistant', content: cut }],
    })
    assert.equal(cont.status, 200)
    assert.equal(cont.json.choices[0].finish_reason, 'stop')
    const rest = cont.json.choices[0].message.content
    assert.ok(rest.length > 0 && rest.length < cut.length + rest.length, '续写只回剩余部分')
    const joined = JSON.parse(cut + rest)
    assert.equal(joined.candidates.length, 2, '半截 + 续写 = 完整候选')
    const contLog = mock.log[mock.log.length - 1]
    assert.equal(contLog.continued, true)
    assert.equal(contLog.fault, null)
    assert.equal(contLog.candidates, 2)

    // 只触发一次：下一次（不带 assistant 前缀）恢复完整合法 JSON
    const full = contentJson(await chat(mock, chatBody('TASK: VERIFIER_BOOK\n本书做为一部学术专著，值得讨论。')))
    assert.equal(full.candidates.length, 2)
    assert.equal(mock.log[3].fault, null)
    assert.equal(mock.log[3].finishReason, 'stop')
    assert.equal(mock.log[3].continued, false)
    assert.equal(mock.stats.faults.truncateOnce, 1)

    // 再下一位也正常
    assert.equal(contentJson(await chat(mock, chatBody('TASK: LEDGER\nx'))).terms.length, 0)
  } finally {
    await mock.close()
  }
})

test('fault: slowMs —— 每个 chat 请求至少延迟 slowMs；/models 不延迟', async () => {
  const mock = await startMockDsapi({ quiet: true, scenario: {}, slowMs: 120 })
  try {
    const t0 = performance.now()
    const m = await fetch(`${mock.baseUrl}/models`)
    const tModels = performance.now() - t0
    assert.equal(m.status, 200)
    assert.ok(tModels < 100, `GET /models 不应被 slowMs 拖慢（实测 ${tModels.toFixed(1)}ms）`)

    const t1 = performance.now()
    const r = await chat(mock, chatBody('ping'))
    const elapsed = performance.now() - t1
    assert.equal(r.status, 200)
    assert.ok(elapsed >= 110, `chat 应至少等 120ms（实测 ${elapsed.toFixed(1)}ms）`)
    assert.ok(mock.log[0].durationMs >= 110)

    // 并发两个请求也各自被延迟（互不串行阻塞）→ 总耗时远小于 2×slowMs
    const t2 = performance.now()
    const [a, b] = await Promise.all([chat(mock, chatBody('ping')), chat(mock, chatBody('ping'))])
    const both = performance.now() - t2
    assert.equal(a.status, 200)
    assert.equal(b.status, 200)
    assert.ok(both < 240, `并发不应被串行化（实测 ${both.toFixed(1)}ms）`)
  } finally {
    await mock.close()
  }
})

test('fault: 组合注入按优先级生效（noJsonMode → failFirstN → truncateOnce）', async () => {
  const mock = await startMockDsapi({ quiet: true, scenario: fixtureScenario(), noJsonMode: true, failFirstN: 1, truncateOnce: true })
  try {
    // noJsonMode 优先
    const r1 = await chat(mock, chatBody('TASK: VERIFIER_BOOK\n本书做为一部学术专著', { response_format: { type: 'json_object' } }))
    assert.equal(r1.status, 400)
    assert.equal(mock.log[0].fault, 'noJsonMode')
    // 去掉 json 模式后撞 failFirstN
    const r2 = await chat(mock, chatBody('TASK: VERIFIER_BOOK\n本书做为一部学术专著'))
    assert.equal(r2.status, 503)
    assert.equal(mock.log[1].fault, 'failFirstN')
    // 第三个 200 但被截断
    const r3 = await chat(mock, chatBody('TASK: VERIFIER_BOOK\n本书做为一部学术专著'))
    assert.equal(r3.status, 200)
    assert.equal(r3.json.choices[0].finish_reason, 'length')
    assert.equal(mock.log[mock.log.length - 1].fault, 'truncateOnce')
    // 第四个正常
    const r4 = await chat(mock, chatBody('TASK: VERIFIER_BOOK\n本书做为一部学术专著'))
    assert.equal(r4.json.choices[0].finish_reason, 'stop')
    assert.equal(mock.calls, 4)
  } finally {
    await mock.close()
  }
})

// ---------------------------------------------------------------- 错误路径与健壮性

test('http: 错误路径 —— 未知路由 404、方法 405、坏 JSON 400、缺 messages 400、缺失场景回退空表', async () => {
  const mock = await startMockDsapi({ quiet: true, scenarioPath: join(tmpdir(), 'nope-mock-scenario.json') })
  try {
    assert.equal(mock.scenario.loaded, false)
    assert.equal(mock.scenario.reason, 'missing')
    assert.deepEqual(mock.scenario.candidates, 0)

    const nf = await fetch(`${mock.baseUrl}/nope`)
    assert.equal(nf.status, 404)
    assert.equal(((await nf.json()) as any).error.code, 'not_found')

    const m405 = await fetch(`${mock.baseUrl}/chat/completions`, { method: 'GET' })
    assert.equal(m405.status, 405)
    const m405b = await fetch(`${mock.baseUrl}/models`, { method: 'POST' })
    assert.equal(m405b.status, 405)

    const badJson = await fetch(`${mock.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'not json at all',
    })
    assert.equal(badJson.status, 400)
    assert.equal(((await badJson.json()) as any).error.code, 'invalid_body')
    assert.equal(mock.calls, 1)

    const noMessages = await chat(mock, { model: 'mock' })
    assert.equal(noMessages.status, 400)
    assert.equal(noMessages.json.error.code, 'missing_messages')
    assert.equal(mock.calls, 2)

    // 场景缺失时 chat 仍能用（空表）
    const r = await chat(mock, chatBody('TASK: VERIFIER_BOOK\n本书做为一部学术专著'))
    assert.deepEqual(contentJson(r), { candidates: [] })
    assert.equal(mock.log[mock.log.length - 1].candidates, 0)
  } finally {
    await mock.close()
  }
})

test('http: 默认场景路径是 eval/fixtures/mock-candidates.json（缺失 → 内置空表；B6 补上夹具后自动加载）', async () => {
  const defaultPath = join(HERE, '..', 'eval', 'fixtures', 'mock-candidates.json')
  const mock = await startMockDsapi({ quiet: true })
  try {
    assert.equal(mock.scenario.path, defaultPath, `默认场景路径不对: ${mock.scenario.path}`)
    if (existsSync(defaultPath)) {
      assert.equal(mock.scenario.loaded, true, '夹具存在时应被加载')
    } else {
      assert.equal(mock.scenario.loaded, false, '夹具尚未生成 → 空表，不报错')
      assert.equal(mock.scenario.reason, 'missing')
    }
    const r = await chat(mock, chatBody('TASK: VERIFIER_BOOK\n任何文本'))
    const j = contentJson(r)
    assert.ok(Array.isArray(j.candidates), '无论加载与否都回合法结构')
  } finally {
    await mock.close()
  }
})

test('http: close() 幂等；关闭后连接被拒', async () => {
  const mock = await startMockDsapi({ quiet: true, scenario: {} })
  const url = `${mock.baseUrl}/models`
  assert.equal((await fetch(url)).status, 200)
  await mock.close()
  await mock.close()
  await assert.rejects(() => fetch(url))
})

// ---------------------------------------------------------------- CLI

test('cli: node tools/mock-dsapi.ts 可独立运行，stdout 第一行是 baseUrl，可服务，SIGTERM 干净退出', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'br-mock-cli-'))
  const scenarioFile = join(dir, 'scenario.json')
  writeFileSync(scenarioFile, JSON.stringify(fixtureScenario()), 'utf8')
  const child = spawn(
    process.execPath,
    [join(TOOLS, 'mock-dsapi.ts'), '--port', '0', '--scenario', scenarioFile, '--quiet', '--model', 'mock-cli'],
    { stdio: [process.platform === 'win32' ? 'pipe' : 'ignore', 'pipe', 'pipe'] },
  )
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (d: Buffer) => {
    stdout += d.toString('utf8')
  })
  child.stderr.on('data', (d: Buffer) => {
    stderr += d.toString('utf8')
  })
  const exited = new Promise<number | null>((res) => child.once('exit', (code) => res(code)))
  try {
    const baseUrl = await new Promise<string>((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`CLI 没在 10s 内打印 baseUrl。stdout=${stdout} stderr=${stderr}`)), 10000)
      const check = (): void => {
        const line = stdout.split('\n')[0].trim()
        if (/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(line)) {
          clearTimeout(timer)
          res(line)
        } else {
          setTimeout(check, 25)
        }
      }
      check()
    })
    const models = (await (await fetch(`${baseUrl}/models`)).json()) as any
    assert.equal(models.data[0].id, 'mock-cli')
    const r = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(chatBody('TASK: VERIFIER_BOOK\n本书做为一部学术专著')),
    })
    assert.equal(r.status, 200)
    const j = (await r.json()) as any
    assert.equal(JSON.parse(j.choices[0].message.content).candidates.length, 2)

    // Windows 下 SIGTERM 无法递送子进程信号处理器，改用 CLI 的 stdin SIGTERM 指令优雅关闭
    if (process.platform === 'win32') child.stdin!.write('SIGTERM\n')
    else child.kill('SIGTERM')
    const code = await Promise.race([exited, new Promise<number | null>((res) => setTimeout(() => res(12345), 5000))])
    assert.notEqual(code, 12345, 'CLI 应在 SIGTERM 后退出')
    assert.equal(code, 0, `CLI 退出码应为 0，实际 ${code}，stderr=${stderr}`)
    assert.equal(stderr.includes('Error'), false, `stderr 不应含 Error：${stderr}`)
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL')
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('cli: --help 退出 0 打印用法；未知参数退出 2', async () => {
  const run = (args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> =>
    new Promise((res) => {
      const child = spawn(process.execPath, [join(TOOLS, 'mock-dsapi.ts'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')))
      child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')))
      child.once('exit', (code) => res({ code, stdout, stderr }))
    })
  const help = await run(['--help'])
  assert.equal(help.code, 0)
  assert.ok(help.stdout.includes('用法: node tools/mock-dsapi.ts'))
  assert.ok(help.stdout.includes('--fail-first-n'))
  const bad = await run(['--totally-unknown'])
  assert.equal(bad.code, 2)
  assert.ok(bad.stderr.includes('未知参数'))
})

test('cli: tools/mock-scenario.ts --out 生成可加载的样例场景', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'br-mock-scn-cli-'))
  const out = join(dir, 'mock-candidates.json')
  try {
    const run = (args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> =>
      new Promise((res) => {
        const child = spawn(process.execPath, [join(TOOLS, 'mock-scenario.ts'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')))
        child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')))
        child.once('exit', (code) => res({ code, stdout, stderr }))
      })
    const r = await run(['--out', out])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(r.stderr.includes('Error'), false)
    const loaded = loadScenarioFile(out)
    assert.equal(loaded.loaded, true)
    assert.ok((loaded.scenario.candidates?.length ?? 0) > 0)
    // 生成的文件可直接喂给 mock-dsapi：第一句 quote 出现在 prompt 里就能回候选
    const sc = loaded.scenario
    const firstQuote = String(sc.candidates?.[0]?.quote ?? '')
    assert.ok(firstQuote.length > 0)
    const mock = await startMockDsapi({ quiet: true, scenarioPath: out })
    try {
      const j = contentJson(await chat(mock, chatBody(`TASK: VERIFIER_BOOK\n${firstQuote}`)))
      assert.ok(j.candidates.length >= 1)
      assert.ok(j.candidates.some((c: any) => c.quote === firstQuote))
    } finally {
      await mock.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

// ---------------------------------------------------------------- 审查加固（D-1 / D-3 / D-5 / D-6 / D-7）

function assertNoLoneSurrogate(s: string, label: string): void {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = s.charCodeAt(i + 1)
      assert.ok(n >= 0xdc00 && n <= 0xdfff, `${label}: 孤立高代理 @${i}`)
      i++
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      assert.fail(`${label}: 孤立低代理 @${i}`)
    }
  }
}

test('D-1: 请求体超限 → 413 payload_too_large 且记一条 log（calls == log.length、ok + errors == calls）', async () => {
  const mock = await startMockDsapi({ quiet: true, scenario: {}, maxBodyBytes: 128 })
  try {
    const big = JSON.stringify({ model: 'mock', messages: [{ role: 'user', content: 'TASK: LEDGER\n' + 'x'.repeat(500) }] })
    assert.ok(big.length > 128)
    let status = 0
    let code = ''
    try {
      const r = await fetch(`${mock.baseUrl}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: big })
      status = r.status
      code = ((await r.json()) as any).error.code
    } catch {
      // 服务端回完 413 就断连接；某些客户端实现可能看到 reset —— 仍必须记 log
      status = 413
    }
    assert.equal(status, 413)
    if (code) assert.equal(code, 'payload_too_large')
    assert.equal(mock.calls, 1, '超限请求也计 1 次 call')
    assert.equal(mock.log.length, mock.calls, '不变量 calls == log.length')
    assert.equal(mock.stats.ok + mock.stats.errors, mock.calls, '不变量 ok + errors == calls')
    const e = mock.log[0]
    assert.equal(e.status, 413)
    assert.equal(e.ok, false)
    assert.equal(e.fault, 'payloadTooLarge')
    assert.equal(mock.stats.faults.payloadTooLarge, 1)
    assert.equal(mock.stats.errors, 1)
    assert.equal(mock.stats.ok, 0)

    // 服务仍活：下一个小请求正常
    const ok = await chat(mock, chatBody('TASK: LEDGER\n短'))
    assert.equal(ok.status, 200)
    assert.equal(mock.calls, 2)
    assert.equal(mock.log.length, 2)
    assert.equal(mock.stats.ok + mock.stats.errors, mock.calls)
  } finally {
    await mock.close()
  }
})

test('D-1: 客户端中途断连 → 记一条非 ok 的 log（status 0 / fault aborted），不变量仍成立', async () => {
  const mock = await startMockDsapi({ quiet: true, scenario: {} })
  try {
    await new Promise<void>((resolve) => {
      const sock = netConnect(mock.port, '127.0.0.1', () => {
        sock.write(
          'POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 100000\r\n\r\n' +
            '{"model":"mock","messages":[',
        )
        setTimeout(() => {
          sock.destroy()
          resolve()
        }, 60)
      })
      sock.on('error', () => resolve())
    })
    // 等服务端发现断连
    const deadline = Date.now() + 3000
    while (mock.log.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25))

    assert.equal(mock.calls, 1)
    assert.equal(mock.log.length, mock.calls)
    assert.equal(mock.stats.ok + mock.stats.errors, mock.calls)
    const e = mock.log[0]
    assert.equal(e.status, 0)
    assert.equal(e.ok, false)
    assert.equal(e.fault, 'aborted')
    assert.equal(mock.stats.faults.aborted, 1)
    assert.equal(mock.stats.errors, 1)

    // 之后的正常请求不受影响
    assert.equal((await chat(mock, chatBody('TASK: LEDGER\nx'))).status, 200)
    assert.equal(mock.calls, 2)
    assert.equal(mock.log.length, 2)
    assert.equal(mock.stats.ok + mock.stats.errors, mock.calls)
  } finally {
    await mock.close()
  }
})

test('D-3: truncateOnce 不劈开代理对（cut 落在高代理时回退 1）', async () => {
  // 构造：k 个 'x' + 😀（2 个 UTF-16 单元）+ k 个 'y'，全长 2k+2，floor/2 = k+1 → 恰好落在高代理
  const k = 40
  const payload = 'x'.repeat(k) + '😀' + 'y'.repeat(k)
  assert.equal(payload.length, 2 * k + 2)
  assert.ok(payload.charCodeAt(k) >= 0xd800 && payload.charCodeAt(k) <= 0xdbff, '前提：中点落在高代理')
  const mock = await startMockDsapi({ quiet: true, scenario: { answers: { VERIFIER_BOOK: payload } }, truncateOnce: true })
  try {
    const r = await chat(mock, chatBody('TASK: VERIFIER_BOOK\n正文'))
    assert.equal(r.status, 200)
    assert.equal(r.json.choices[0].finish_reason, 'length')
    const cut = r.json.choices[0].message.content
    assert.ok(cut.length > 0 && cut.length < payload.length)
    assertNoLoneSurrogate(cut, 'truncateOnce content')
    assert.ok(cut.length === k, `应回退到 k=${k}，实际 ${cut.length}`)
    // 续写拼回完整串（含完整 emoji）
    const cont = await chat(mock, {
      model: 'mock',
      messages: [userMsg('TASK: VERIFIER_BOOK\n正文'), { role: 'assistant', content: cut }],
    })
    const rest = cont.json.choices[0].message.content
    assert.equal(cut + rest, payload)
    assertNoLoneSurrogate(cut + rest, 'joined')
  } finally {
    await mock.close()
  }
})

test('D-5: CLI 参数校验 —— 缺值 / 空值 / 非数字 → error；--host \'\' 回落 127.0.0.1', () => {
  // 缺值
  for (const argv of [
    ['--port'],
    ['--port', '--quiet'],
    ['--scenario'],
    ['--scenario', '--quiet'],
    ['--host'],
    ['--model'],
    ['--model', '--quiet'],
    ['--fail-first-n'],
    ['--slow-ms'],
  ]) {
    const p = parseMockCliArgs(argv)
    assert.ok(p.error, `应报错: ${JSON.stringify(argv)}`)
    assert.equal(p.help, false)
  }
  // 空串 / 非数字
  assert.ok(parseMockCliArgs(['--scenario', '']).error, '--scenario 空串要报错')
  assert.ok(parseMockCliArgs(['--scenario=']).error)
  assert.ok(parseMockCliArgs(['--port', 'abc']).error)
  assert.ok(parseMockCliArgs(['--port', '-1']).error)
  assert.ok(parseMockCliArgs(['--port', '70000']).error)
  assert.ok(parseMockCliArgs(['--port=']).error)
  assert.ok(parseMockCliArgs(['--fail-first-n', 'x']).error)
  assert.ok(parseMockCliArgs(['--model', '']).error)

  // 正常路径
  const good = parseMockCliArgs(['--port', '0', '--scenario', 'a.json', '--fail-first-n', '2', '--slow-ms', '5', '--quiet'])
  assert.equal(good.error, undefined)
  assert.equal(good.opts.port, 0)
  assert.equal(good.opts.scenarioPath, 'a.json')
  assert.equal(good.opts.failFirstN, 2)
  assert.equal(good.opts.slowMs, 5)
  assert.equal(good.opts.quiet, true)

  // --host '' → 回落默认
  const h = parseMockCliArgs(['--host', ''])
  assert.equal(h.error, undefined)
  assert.equal(h.opts.host, '127.0.0.1')
  const h2 = parseMockCliArgs(['--host='])
  assert.equal(h2.opts.host, '127.0.0.1')
})

test('D-5: startMockDsapi({ host: \'\' }) 回落 127.0.0.1，baseUrl 不会拼成 http://:PORT/v1', async () => {
  const mock = await startMockDsapi({ quiet: true, scenario: {}, host: '' })
  try {
    assert.equal(mock.host, '127.0.0.1')
    assert.equal(mock.baseUrl, `http://127.0.0.1:${mock.port}/v1`)
    assert.equal((await fetch(`${mock.baseUrl}/models`)).status, 200)
  } finally {
    await mock.close()
  }
})

test('D-5: CLI 子进程缺值参数退出码 2 且 stderr 有说明', async () => {
  const run = (args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> =>
    new Promise((res) => {
      const child = spawn(process.execPath, [join(TOOLS, 'mock-dsapi.ts'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')))
      child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')))
      child.once('exit', (code) => res({ code, stdout, stderr }))
    })
  const r = await run(['--port'])
  assert.equal(r.code, 2)
  assert.ok(r.stderr.includes('--port 缺少参数值'), r.stderr)
  assert.equal(r.stdout, '')
  const r2 = await run(['--scenario', ''])
  assert.equal(r2.code, 2)
  assert.ok(r2.stderr.includes('--scenario'))
})

test('D-6: CHAPTER_CARD 的 chapterId —— 优先 chapterId: chNN，其次任意 chNN；支持 2 位以上', async () => {
  const mock = await startMockDsapi({ quiet: true, scenario: {} })
  try {
    const cc = async (prompt: string): Promise<string> => contentJson(await chat(mock, chatBody(prompt))).chapterId
    assert.equal(await cc('TASK: CHAPTER_CARD\nchapterId: ch10\n前述 ch03 已提过'), 'ch10', 'chapterId 字段优先于正文里的 ch03')
    assert.equal(await cc('TASK: CHAPTER_CARD\nchapterId=ch012'), 'ch012', '允许 3 位')
    assert.equal(await cc('TASK: CHAPTER_CARD\n这是第 3 章 ch12 的内容'), 'ch12', '没有 chapterId 字段时的回退')
    assert.equal(await cc('TASK: CHAPTER_CARD\nchapterId: "ch07"'), 'ch07', '带引号也认')
    assert.equal(await cc('TASK: CHAPTER_CARD\n没有章节号'), '', '找不到给空串')
    assert.ok(!/^ch\d$/.test(await cc('TASK: CHAPTER_CARD\nch7')), '1 位数字不算 chapterId')
  } finally {
    await mock.close()
  }
})

test('D-7: HEAD /v1/models 当 GET 处理；stream:true → 400 stream_unsupported（计 call 并记 log）', async () => {
  const mock = await startMockDsapi({ quiet: true, scenario: fixtureScenario() })
  try {
    const h = await fetch(`${mock.baseUrl}/models`, { method: 'HEAD' })
    assert.equal(h.status, 200)
    assert.equal(await h.text(), '', 'HEAD 无 body')
    assert.ok(Number(h.headers.get('content-length')) > 0, '保留 content-length')
    assert.equal(mock.calls, 0, 'HEAD /models 不计 chat calls')

    // stream:true → 400
    const s = await chat(mock, chatBody('TASK: VERIFIER_BOOK\n本书做为一部学术专著', { stream: true }))
    assert.equal(s.status, 400)
    assert.equal(s.json.error.code, 'stream_unsupported')
    assert.equal(mock.calls, 1)
    assert.equal(mock.log.length, 1)
    assert.equal(mock.log[0].fault, 'streamUnsupported')
    assert.equal(mock.log[0].task, 'VERIFIER_BOOK', '失败也记 task')
    assert.equal(mock.stats.faults.streamUnsupported, 1)
    assert.equal(mock.stats.ok + mock.stats.errors, mock.calls)

    // stream:false 正常
    const n = await chat(mock, chatBody('TASK: VERIFIER_BOOK\n本书做为一部学术专著', { stream: false }))
    assert.equal(n.status, 200)
    assert.equal(contentJson(n).candidates.length, 2)
  } finally {
    await mock.close()
  }
})

test('D-1 不变量：混合成功/各类失败后 calls === log.length 且 ok + errors === calls', async () => {
  const mock = await startMockDsapi({ quiet: true, scenario: fixtureScenario(), failFirstN: 1, noJsonMode: true, truncateOnce: true, maxBodyBytes: 300 })
  try {
    await chat(mock, { model: 'mock' }) // 400 missing messages
    await chat(mock, chatBody('TASK: VERIFIER_BOOK\n本书做为一部学术专著', { response_format: { type: 'json_object' } })) // 400 noJsonMode
    await chat(mock, chatBody('TASK: VERIFIER_BOOK\n本书做为一部学术专著', { stream: true })) // 400 stream
    await chat(mock, chatBody('TASK: VERIFIER_BOOK\n本书做为一部学术专著')) // 503 failFirstN
    const t = await chat(mock, chatBody('TASK: VERIFIER_BOOK\n本书做为一部学术专著')) // 200 but truncated
    assert.equal(t.json.choices[0].finish_reason, 'length')
    const ok = await chat(mock, chatBody('TASK: VERIFIER_BOOK\n本书做为一部学术专著')) // 200 full
    assert.equal(ok.status, 200)
    const big = JSON.stringify({ model: 'mock', messages: [{ role: 'user', content: 'y'.repeat(500) }] })
    await fetch(`${mock.baseUrl}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: big }).catch(() => null)

    const st = mock.stats
    assert.equal(mock.log.length, st.calls)
    assert.equal(mock.calls, 7)
    assert.equal(st.ok + st.errors, st.calls)
    assert.equal(st.ok, 2)
    assert.equal(st.errors, 5)
    assert.deepEqual(
      { a: st.faults.badRequest, b: st.faults.noJsonMode, c: st.faults.streamUnsupported, d: st.faults.failFirstN, e: st.faults.truncateOnce, f: st.faults.payloadTooLarge },
      { a: 1, b: 1, c: 1, d: 1, e: 1, f: 1 },
    )
    assert.deepEqual(mock.log.map((l) => l.status), [400, 400, 400, 503, 200, 200, 413])
  } finally {
    await mock.close()
  }
})
