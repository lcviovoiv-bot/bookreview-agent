/**
 * tests/agents-run.test.ts —— B3-02 验收：verifier 4+1+1 / PROOF_BOOK / PARSE_REF / 9 通道 / runReview 编排。
 *
 * 用 tools/mock-dsapi.ts 起本地假端点 + fixtures/sample-book.md（12 章 / 12 窗）跑真链路。
 *
 * ── 调用账公式（与 src/agents/run-review.ts 文件头一致；N = 章数，W = 窗数） ─────────────────────
 *    S2 卡片 + 台账：  N 章卡 + 1 书卡 + N 台账 = 2N + 1           （runCards）
 *    S4 每窗 7 次：    4 VERIFIER + 1 DEBATE + 1 COMPLETENESS + 1 PROOF = 7        → 7W
 *    S5 章级归并：     每章 1 次 MERGE（src/agents/merge.ts；chapter-review/ + 台账 stage:'S5'）→ N
 *    S6 全书通道：     C1..C9 = 9 + C1/C2 各多一次（正逆双序）= 11
 *    ── arm B（全量）：  baseCalls = (2N + 1) + 7W + N + 11 = 3N + 7W + 12
 *                       样本书：N=12, W=12 → 25 + 84 + 12 + 11 = 132
 *                       （12 章 40 窗 → 25 + 280 + 12 + 11 = 328，与方案 §3 基准一致）
 *    ── arm A+（只 PROOF）： baseCalls = W（每窗 1 次 runProof；不跑 VERIFIER/DEBATE/COMPLETENESS、不跑 S2/S6）
 *    ── arm A （只 L1+K）：  baseCalls = 0（0 次 LLM）
 *    `calls.retryCalls` = 单路失败重试次数；`calls.rerunCalls` = LlmClient.chatJson 的 JSON 重跑数。
 *    硬上限 `CALL_BUDGET.hardCap = 492`（本测试用 `callBudgetHardCap` 注入小值触发触顶）。
 *
 * 覆盖：
 *   1) runWindowReview：4+1+1 = 6 次（含 PROOF → 7）；path 名；quote 回定位；枚举夹紧；
 *      4 路 VERIFIER 的 messages 互不含对方输出（只带「第 k 路 / 共 4 路」与同一窗上下文）；
 *      DEBATE rejected → 该锚点 4 路全丢；单路失败重试 1 次 → retries=1；两连败 → partial=true 不抛；
 *      quote 回定位失败 → unanchored + warnings。
 *   2) runProof：accurate 阈值 0.7 / recall 阈值 0.5；candidateType 保留；path=window:<id>:proof；
 *      低置信静默丢；claim_suspect → ClaimSuspect（带 quote/blockId）。
 *   3) parse-ref：成功抽字段（provenance:'llm'）；失败 → null + warning。
 *   4) runAllChannels：calls=11（C1/C2 正逆双序各 2 次）；path=channel:C1..；channel 字段。
 *   5) runReview：baseCalls 与公式一致（120）；产物文件齐；arm A / A+ 的调用数与任务分布；
 *      resume 第二次 0 调用（skipped N / ran M）；硬上限触顶告警；确定性（两次 review.json 相同）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { startMockDsapi } from '../tools/mock-dsapi.ts'
import { buildMockPacks } from '../tools/build-mock-packs.ts'
import { LlmClient } from '../src/llm/index.ts'
import { parseDocument } from '../src/doc/index.ts'
import { buildBookmap } from '../src/structure/bookmap.ts'
import { createLedger } from '../src/structure/ledger.ts'
import { sliceWindows } from '../src/agents/windows.ts'
import { runWindowReview } from '../src/agents/verifier.ts'
import { runProof, proofThreshold } from '../src/agents/proof.ts'
import { parseRefWithLlm, parseRefWithLlmDetailed } from '../src/agents/parse-ref.ts'
import { runAllChannels, runChannel } from '../src/agents/channels/index.ts'
import { runReview, runReviewFromBookMap } from '../src/agents/run-review.ts'

// ---------------------------------------------------------------- 共享夹具

const DOC_PATH = fileURLToPath(new URL('../fixtures/sample-book.md', import.meta.url))
const doc = await parseDocument(DOC_PATH)
const bm = buildBookmap(doc)
const windows = sliceWindows(bm)
const win = windows[0]!
const N = bm.chapters.length
const W = windows.length

// 三个「窗口正文里逐字存在」的 quote（ch01.b003；本窗 ch01-w01 的正文包含整段）
const Q1 = '地方文献是一个地区历史记忆与社会变迁的真实记录'
const Q2 = '把古籍保护与文献价值放在一起考察'
const Q3 = '古籍保护的规范化程度直接影响文献价值的效果'

function tempOut(tag: string): string {
  return mkdtempSync(join(tmpdir(), `br-b302-${tag}-`))
}

/** 记录每次请求 body 的 LlmClient（fetchImpl 包一层）。 */
function capturingLlm(baseUrl: string, cap: unknown[]): LlmClient {
  const fetchImpl = async (u: unknown, init: unknown): Promise<Response> => {
    cap.push(JSON.parse(String((init as { body?: unknown }).body)))
    return await fetch(u as string, init as RequestInit)
  }
  return new LlmClient({ baseUrl, model: 'mock', fetchImpl: fetchImpl as unknown as typeof fetch })
}

type Body = { messages: { role: string; content: string }[]; temperature?: number }

function verifierCandidate(quote: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    quote,
    task: 'VERIFIER',
    blockId: 'ch01.b003',
    summary: '候选摘要',
    bodyMarkdown: '原因与依据',
    category: 'logic',
    suggestedTriage: 'suspected',
    suggestedSeverity: 'MAJOR',
    confidence: 0.8,
    evidence: [{ claim: '依据', support: '原文' }],
    ...extra,
  }
}

// ---------------------------------------------------------------- 1) runWindowReview

test('runWindowReview：4 路 VERIFIER + DEBATE + COMPLETENESS = 6 次（含 PROOF = 7 次）', async () => {
  const mock = await startMockDsapi({
    port: 0,
    quiet: true,
    scenario: {
      candidates: [
        verifierCandidate(Q1),
        // COMPLETENESS 查漏候选（mock：quote 在 prompt 里 + task 归属匹配才回；Q3 在窗口正文里）
        { ...verifierCandidate(Q3), task: 'COMPLETENESS', summary: '漏报的候选' },
      ],
    },
  })
  try {
    const llm = new LlmClient({ baseUrl: mock.baseUrl, model: 'mock', maxRetries: 0 })
    const r = await runWindowReview(llm, bm, win, {})
    assert.equal(r.calls, 6, '4 VERIFIER + 1 DEBATE + 1 COMPLETENESS = 6')
    assert.equal(r.retries, 0)
    assert.equal(r.partial, false)
    assert.equal(mock.calls, 6)
    assert.deepEqual(
      { ...mock.stats.byTask },
      { VERIFIER: 4, DEBATE: 1, COMPLETENESS: 1 },
    )

    // path 形如 window:ch01-w01:verifier#1 ... :debate ... :completeness
    const paths = new Set(r.candidates.map((c) => c.path))
    for (let p = 1; p <= 4; p++) assert.ok(paths.has(`window:${win.windowId}:verifier#${p}`), `缺 verifier#${p} path`)
    assert.ok(paths.has(`window:${win.windowId}:debate`))
    assert.ok(paths.has(`window:${win.windowId}:completeness`))

    // 每个候选都已回定位：blockId + charStart/charEnd，且与块原文一致
    const block = bm.blocks.find((b) => b.blockId === 'ch01.b003')!
    for (const c of r.candidates) {
      assert.equal(c.blockId, 'ch01.b003')
      assert.equal(typeof c.charStart, 'number')
      assert.equal(typeof c.charEnd, 'number')
      assert.equal(block.text.slice(c.charStart!, c.charEnd!), c.quote)
    }

    // COMPLETENESS 候选 path=:completeness（Q3）
    const comp = r.candidates.filter((c) => c.path.endsWith(':completeness'))
    assert.equal(comp.length, 1)
    assert.equal(comp[0]!.quote, Q3)

    // 4 路各自都带 debate=upheld（DEBATE 默认 upheld）
    const v1 = r.candidates.filter((c) => c.path.endsWith(':verifier#1'))
    assert.ok(v1.length >= 1)
    assert.ok(v1.every((c) => c.debate === 'upheld'))

    // 4 路碰同一锚点 → 合并代表 confidence=multi_pass
    const merged = r.candidates.find((c) => c.path === `window:${win.windowId}:debate`)!
    assert.equal(merged.confidence, 'multi_pass')

    // 含 PROOF → 7 次（+1 PROOF 调用）
    const before = mock.calls
    const r2 = await runWindowReview(llm, bm, win, {}, { includeProof: true })
    assert.equal(r2.calls, 7)
    assert.equal(mock.calls - before, 7)
    assert.equal(mock.stats.byTask.PROOF, 1)
    assert.ok(r2.candidates.every((c) => c.path !== ''), 'candidates 都带 path')
  } finally {
    await mock.close()
  }
})

test('runWindowReview：4 路 VERIFIER 的 messages 互不可见（只带自己的 pass 号 + 同一窗上下文）', async () => {
  const mock = await startMockDsapi({ port: 0, quiet: true, scenario: { candidates: [verifierCandidate(Q1)] } })
  try {
    const cap: unknown[] = []
    const llm = capturingLlm(mock.baseUrl, cap)
    await runWindowReview(llm, bm, win, {})
    const bodies = cap as Body[]
    assert.equal(bodies.length, 6)
    // v2.0 Prefix-First（§3.2.1）：三段式 [system, shared, task]
    const textsOf = (b: Body): string[] => b.messages.map((m) => m.content)
    const fullOf = (b: Body): string => textsOf(b).join('\n')
    const vprompts = bodies.slice(0, 4).map((b) => fullOf(b))
    for (let i = 0; i < 4; i++) {
      const t = vprompts[i]!
      // 三段式：首行是 system 段（静态总宪章）；TASK 契约行是 task 段首行
      assert.ok(bodies[i]!.messages[2]!.content.startsWith('TASK: VERIFIER'), `第 ${i + 1} 路 task 段首行 TASK: VERIFIER`)
      assert.ok(t.includes('TASK: VERIFIER'), `第 ${i + 1} 路带 TASK: VERIFIER`)
      assert.ok(t.includes(`第 ${i + 1} 路`), `第 ${i + 1} 路带自己的 pass 号`)
      assert.ok(t.includes('共 4 路'))
      for (let j = 1; j <= 4; j++) {
        if (j === i + 1) continue
        assert.ok(!t.includes(`第 ${j} 路`), `第 ${i + 1} 路不得出现第 ${j} 路`)
      }
      // 三段式消息结构：system（全书静态总宪章）+ user(shared) + user(task)
      const msgs = bodies[i]!.messages
      assert.equal(msgs.length, 3, '三段式：system + shared + task（独立 messages，无历史累积）')
      assert.equal(msgs[0]!.role, 'system')
      assert.ok(msgs[0]!.content.length > 0, 'system 段 = 全书静态总宪章')
      assert.equal(msgs[1]!.role, 'user')
      assert.ok(msgs[1]!.content.length > 0, 'shared 段非空（同窗共享上下文）')
      assert.equal(msgs[2]!.role, 'user')
      assert.ok(msgs[2]!.content.startsWith('TASK: VERIFIER'), 'task 段首行 TASK（mock-dsapi 行锚定）')
      assert.ok(msgs[2]!.content.includes(`第 ${i + 1} 路`), '路号在 task 段（动态指令放最后，不破坏前缀）')
      assert.equal(bodies[i]!.temperature, 0.7)
    }
    // 4 路 prompt 除 pass 号外逐字相同（同一窗上下文，互不携带对方的输出）
    const canon = (s: string): string => s.replace(/第 \d 路/g, '第 N 路')
    assert.equal(canon(vprompts[0]!), canon(vprompts[1]!))
    assert.equal(canon(vprompts[0]!), canon(vprompts[3]!))
    // KV-Cache 前提：4 路的 system 段与 shared 段逐字节一致（只有 task 段不同）
    for (let i = 1; i < 4; i++) {
      assert.equal(bodies[i]!.messages[0]!.content, bodies[0]!.messages[0]!.content, `第 ${i + 1} 路 system 段逐字节一致`)
      assert.equal(bodies[i]!.messages[1]!.content, bodies[0]!.messages[1]!.content, `第 ${i + 1} 路 shared 段逐字节一致`)
    }
    // 只有 DEBATE 起才出现「候选（JSON）」——4 路 verifier prompt 里没有候选池（没有他路输出）
    for (const t of vprompts) assert.ok(!t.includes('## 候选（JSON）'))
    // DEBATE：静态小节标题与 TASK 契约行在 task 段；动态候选池 JSON 也在 task 段末尾
    const debateMsgs = bodies[4]!.messages
    assert.ok(debateMsgs[debateMsgs.length - 1]!.content.startsWith('TASK: DEBATE'), 'DEBATE task 段首行 TASK')
    assert.equal(debateMsgs[0]!.content, bodies[0]!.messages[0]!.content, 'system 段跨任务恒定（总宪章）')
    assert.equal(debateMsgs[1]!.content, bodies[0]!.messages[1]!.content, 'DEBATE 与 VERIFIER 共享同一 shared 段')
    assert.ok(debateMsgs[debateMsgs.length - 1]!.content.includes('## 候选（JSON）'))
    assert.ok(debateMsgs[debateMsgs.length - 1]!.content.includes('"index":0'), '动态候选池带 index（0 起）')
    assert.equal(bodies[4]!.temperature, 0)
    assert.equal(bodies[5]!.temperature, 0)
    assert.ok(fullOf(bodies[4]!).includes('## 候选（JSON）'))
    assert.ok(fullOf(bodies[4]!).includes('"index":0'), 'DEBATE 候选带 index（0 起）')
  } finally {
    await mock.close()
  }
})

test('runWindowReview：DEBATE rejected → 该锚点 4 路全丢（进 rejected）；其它锚点存活', async () => {
  const mock = await startMockDsapi({
    port: 0,
    quiet: true,
    scenario: {
      candidates: [
        verifierCandidate(Q1, { debate: 'rejected', debateReason: '不成立' }),
        verifierCandidate(Q2),
      ],
    },
  })
  try {
    const llm = new LlmClient({ baseUrl: mock.baseUrl, model: 'mock' })
    const r = await runWindowReview(llm, bm, win, {})
    // Q1 的 4 路 verifier 全被 rejected
    assert.equal(r.rejected.length, 4)
    assert.ok(r.rejected.every((c) => c.quote === Q1 && c.debate === 'rejected'))
    // 任何 path 下的 Q1 都不在 candidates 里（completeness 的 Q1 不在此列——completeness 只看「已有候选（勿重复）」的
    // brief，其中 Q1 已因 rejected 不再出现在 survived 里 → prompt 里没有 Q1 → mock 不会回它）
    assert.ok(!r.candidates.some((c) => c.quote === Q1), 'rejected 的锚点不应进 candidates')
    // Q2 存活：4 路 verifier + 1 条 debate 合并代表
    const q2 = r.candidates.filter((c) => c.quote === Q2)
    assert.equal(q2.filter((c) => c.path.includes(':verifier#')).length, 4)
    assert.equal(q2.filter((c) => c.path.endsWith(':debate')).length, 1)
    assert.ok(q2.every((c) => c.debate === 'upheld'))
  } finally {
    await mock.close()
  }
})

test('runWindowReview：单路失败重试 1 次（retries=1）；两连败 → 降路 partial=true 不抛', async () => {
  // (a) 第一次请求失败一次 → 由 runWindowReview 的 maxRetries=1 兜住：calls=7, retries=1
  {
    const mock = await startMockDsapi({ port: 0, quiet: true, failFirstN: 1, scenario: { candidates: [] } })
    try {
      const llm = new LlmClient({ baseUrl: mock.baseUrl, model: 'mock', maxRetries: 0 })
      const r = await runWindowReview(llm, bm, win, {}, { maxRetries: 1 })
      assert.equal(r.calls, 7, '6 + 1 次重试')
      assert.equal(r.retries, 1)
      assert.equal(r.partial, false, '重试成功 → 不算降路')
      assert.equal(mock.calls, 7)
    } finally {
      await mock.close()
    }
  }
  // (b) 第 1 路两次都失败 → partial=true，不抛；其余 3 路照常
  {
    const mock = await startMockDsapi({ port: 0, quiet: true, scenario: { candidates: [verifierCandidate(Q1)] } })
    try {
      let failedPass1 = 0
      const fetchImpl = async (u: unknown, init: unknown): Promise<Response> => {
        const body = JSON.parse(String((init as { body?: unknown }).body)) as Body
        // 三段式：路号在 task 段（最后一条 user），需拼接全部 messages 判断
        const content = (body.messages ?? []).map((m) => m.content).join('\n')
        if (content.includes('第 1 路') && failedPass1 < 2) {
          failedPass1 += 1
          return new Response(JSON.stringify({ error: { message: 'mock injected', code: 'mock_failure' } }), {
            status: 503,
            headers: { 'content-type': 'application/json' },
          })
        }
        return await fetch(u as string, init as RequestInit)
      }
      const llm = new LlmClient({ baseUrl: mock.baseUrl, model: 'mock', maxRetries: 0, fetchImpl: fetchImpl as unknown as typeof fetch })
      const r = await runWindowReview(llm, bm, win, {}, { maxRetries: 1 })
      assert.equal(r.partial, true, '一路降级 → partial')
      assert.equal(r.retries, 1)
      // 4 路尝试 = 1 路 2 次 + 3 路各 1 次 = 5；+ DEBATE 1 + COMPLETENESS 1 = 7
      assert.equal(r.calls, 7)
      assert.ok(r.warnings.some((w) => w.includes('降路') || w.includes('VERIFIER#1')))
      const pdetail = r.passesDetail ?? []
      assert.equal(pdetail.length, 4)
      assert.equal(pdetail[0]!.ok, false)
      assert.ok(pdetail.slice(1).every((p) => p.ok))
      // 幸存 3 路候选仍在
      assert.ok(r.candidates.some((c) => c.path.endsWith(':verifier#2')))
      assert.ok(!r.candidates.some((c) => c.path.endsWith(':verifier#1')))
    } finally {
      await mock.close()
    }
  }
})

test('runWindowReview：quote 回定位失败 → 丢进 unanchored + warnings（不抛）', async () => {
  const mock = await startMockDsapi({
    port: 0,
    quiet: true,
    scenario: {
      answers: {
        VERIFIER: {
          candidates: [
            {
              blockId: 'ch01.b003',
              quote: '这句引文并不存在于原文之中',
              summary: '编造的引文',
              bodyMarkdown: '无依据',
              category: 'logic',
              suggestedTriage: 'suspected',
              suggestedSeverity: 'MAJOR',
              confidence: 0.9,
            },
          ],
        },
        COMPLETENESS: { candidates: [] },
      },
    },
  })
  try {
    const llm = new LlmClient({ baseUrl: mock.baseUrl, model: 'mock' })
    const r = await runWindowReview(llm, bm, win, {})
    assert.equal(r.candidates.length, 0)
    assert.equal(r.unanchored.length, 4, '4 路各 1 条未锚定')
    assert.ok(r.unanchored.every((c) => c.blockId === 'ch01.b003' && c.charStart === undefined))
    assert.ok(r.warnings.some((w) => w.includes('回定位失败')))
  } finally {
    await mock.close()
  }
})

test('runWindowReview：suggestedTriage / suggestedSeverity / confidence 夹紧到合法枚举', async () => {
  const mock = await startMockDsapi({
    port: 0,
    quiet: true,
    scenario: {
      answers: {
        VERIFIER: {
          candidates: [
            {
              blockId: 'ch01.b003',
              quote: Q1,
              summary: '非法枚举夹紧',
              bodyMarkdown: 'b',
              category: '不存在的分类',
              suggestedTriage: 'BOGUS',
              suggestedSeverity: 'NOT_A_SEVERITY',
              confidence: 0.9,
              evidence: 'not-an-array',
              suggestedEdit: { kind: 'bogus', text: '' },
            },
          ],
        },
        COMPLETENESS: { candidates: [] },
      },
    },
  })
  try {
    const llm = new LlmClient({ baseUrl: mock.baseUrl, model: 'mock' })
    const r = await runWindowReview(llm, bm, win, {})
    const c = r.candidates[0]!
    assert.equal(c.suggestedTriage, 'suspected')
    assert.equal(c.suggestedSeverity, 'MINOR')
    assert.equal(c.confidence, 'multi_pass', '数值 0.9 → multi_pass')
    assert.equal(c.score, 0.9)
    assert.deepEqual(c.evidence, [])
    assert.equal(c.suggestedEdit, undefined)
    assert.equal(c.category, '不存在的分类', '未知 category 原样保留')
  } finally {
    await mock.close()
  }
})

// ---------------------------------------------------------------- 2) runProof

test('runProof：confidence 阈值 accurate 0.7 / recall 0.5；candidateType 保留；path=window:<id>:proof；claim_suspect', async () => {
  assert.equal(proofThreshold('accurate'), 0.7)
  assert.equal(proofThreshold('recall'), 0.5)
  assert.equal(proofThreshold(undefined), 0.7)

  const proofCands = [
    {
      quote: Q1,
      task: 'PROOF',
      blockId: 'ch01.b003',
      type: 'typo',
      wrong: '地方文献',
      right: '地方文献X',
      reason: 'r',
      summary: '高置信 typo',
      bodyMarkdown: 'b',
      category: 'typo',
      suggestedTriage: 'suspected',
      suggestedSeverity: 'MINOR',
      confidence: 0.8,
    },
    {
      quote: Q2,
      task: 'PROOF',
      blockId: 'ch01.b003',
      type: 'collocation',
      wrong: 'a',
      right: 'b',
      reason: 'r2',
      summary: '中置信 0.5',
      bodyMarkdown: 'b2',
      category: 'style',
      suggestedTriage: 'suspected',
      suggestedSeverity: 'MINOR',
      confidence: 0.5,
    },
    {
      quote: Q3,
      task: 'PROOF',
      blockId: 'ch01.b003',
      type: 'concept',
      wrong: 'x',
      right: 'y',
      reason: 'r3',
      summary: '低置信 0.6',
      bodyMarkdown: 'b3',
      category: 'style',
      suggestedTriage: 'suspected',
      suggestedSeverity: 'MINOR',
      confidence: 0.6,
    },
  ]
  const claimSuspects = [{ quote: Q1, person: '张三', position: '北京大学教授', org: '北京大学', title: '教授', asOfQuote: Q1, blockId: 'ch01.b003' }]

  const mock = await startMockDsapi({
    port: 0,
    quiet: true,
    scenario: { candidates: proofCands as never, claimSuspects: claimSuspects as never },
  })
  try {
    const llm = new LlmClient({ baseUrl: mock.baseUrl, model: 'mock' })
    const acc = await runProof(llm, bm, win, {}, { precision: 'accurate' })
    assert.equal(acc.calls, 1)
    assert.equal(acc.retries, 0)
    const accQuotes = acc.candidates.map((c) => c.quote)
    assert.deepEqual(accQuotes, [Q1], 'accurate：仅 0.8 保留（0.5 / 0.6 < 0.7 丢弃）')
    assert.equal(acc.candidates[0]!.candidateType, 'typo')
    assert.equal(acc.candidates[0]!.path, `window:${win.windowId}:proof`)
    assert.equal(acc.candidates[0]!.confidence, 'single_pass')
    assert.equal(acc.candidates[0]!.score, 0.8)
    assert.deepEqual(acc.candidates[0]!.suggestedEdit, { kind: 'replace', text: '地方文献X', note: '地方文献' })
    assert.equal(acc.claimSuspects.length, 1)
    const cs = acc.claimSuspects[0]!
    assert.equal(cs.person, '张三')
    assert.equal(cs.position, '北京大学教授')
    assert.equal(cs.blockId, 'ch01.b003')
    assert.equal(cs.quote, Q1)
    assert.equal(typeof cs.charStart, 'number', 'claim_suspect 回定位成功带偏移')
    assert.equal(acc.candidates[0]!.blockId, 'ch01.b003')

    // recall：阈值 0.5 → 0.5 与 0.6 也保留（共 3 条）
    const rec = await runProof(llm, bm, win, {}, { precision: 'recall' })
    assert.equal(rec.candidates.length, 3)
    assert.deepEqual(rec.candidates.map((c) => c.candidateType).sort(), ['collocation', 'concept', 'typo'])
  } finally {
    await mock.close()
  }
})

test('runProof：调用失败重试 1 次后仍失败 → 返回空 + warnings 不抛', async () => {
  let n = 0
  const fetchImpl = async (): Promise<Response> => {
    n += 1
    return new Response(JSON.stringify({ error: { message: 'always down' } }), {
      status: 503,
      headers: { 'content-type': 'application/json' },
    })
  }
  const llm = new LlmClient({ baseUrl: 'http://127.0.0.1:9/v1', model: 'mock', fetchImpl: fetchImpl as unknown as typeof fetch, retryDelayMs: 0 })
  const r = await runProof(llm, bm, win, {})
  assert.equal(r.calls, 2, '首次 + 重试 1 次')
  assert.equal(r.retries, 1)
  assert.equal(r.candidates.length, 0)
  assert.ok(r.warnings.some((w) => w.includes('PROOF')))
})

// ---------------------------------------------------------------- 3) parse-ref

test('parse-ref：抽字段（provenance:"llm"）；坏响应 → null + warning', async () => {
  const mock = await startMockDsapi({
    port: 0,
    quiet: true,
    scenario: {
      answers: {
        PARSE_REF: {
          author: '陈思远',
          title: '地方文献资源建设研究',
          year: '2021',
          journal: '国家图书馆出版社',
          pages: '',
          type: 'M',
          provenance: 'llm',
        },
      },
    },
  })
  try {
    const llm = new LlmClient({ baseUrl: mock.baseUrl, model: 'mock' })
    const out = await parseRefWithLlm(llm, '[1] 陈思远. 地方文献资源建设研究[M]. 北京: 国家图书馆出版社, 2021.')
    assert.ok(out)
    assert.equal(out!.provenance, 'llm')
    assert.equal(out!.author, '陈思远')
    assert.equal(out!.title, '地方文献资源建设研究')
    assert.equal(out!.year, '2021')
    assert.equal(out!.type, 'M')
    assert.equal(out!.pages, undefined, '空串字段省略')
    const detail = await parseRefWithLlmDetailed(llm, '任意题录')
    assert.equal(detail.warning, null)
    assert.equal(detail.calls, 1)
    // temperature 0
    assert.ok(mock.log.every((l) => l.task === 'PARSE_REF' && l.temperature === 0))
  } finally {
    await mock.close()
  }

  // 失败 → null + warning
  {
    const fetchImpl = async (): Promise<Response> =>
      new Response(JSON.stringify({ error: { message: 'bad request' } }), { status: 400, headers: { 'content-type': 'application/json' } })
    const llm = new LlmClient({ baseUrl: 'http://127.0.0.1:9/v1', model: 'mock', fetchImpl: fetchImpl as unknown as typeof fetch, retryDelayMs: 0 })
    const d = await parseRefWithLlmDetailed(llm, 'x', { quiet: true })
    assert.equal(d.value, null)
    assert.ok(d.warning && d.warning.length > 0)
    assert.equal(d.calls, 2, '首次 + 重试 1 次')
    assert.equal(await parseRefWithLlm(llm, 'x', { quiet: true }), null)
  }
})

// ---------------------------------------------------------------- 4) channels

function channelCtx() {
  return {
    bookCard: { title: bm.title, summary: '书卡摘要' },
    chapterCards: { ch01: { chapterId: 'ch01', title: '第一章', summary: '章卡摘要', keyClaims: ['要点一'] } },
    ledger: createLedger(),
  }
}

test('runAllChannels：9 通道 + C1/C2 正逆双序 = 11 次调用；path=channel:C1..；C1/C2 各 2 次', async () => {
  const mock = await startMockDsapi({
    port: 0,
    quiet: true,
    scenario: {
      candidates: [
        {
          quote: Q1,
          task: 'CHANNEL',
          blockId: 'ch01.b003',
          summary: '结构问题',
          bodyMarkdown: '依据',
          category: 'structure',
          suggestedTriage: 'suspected',
          suggestedSeverity: 'MINOR',
          confidence: 0.7,
        },
      ],
    },
  })
  try {
    const cap: unknown[] = []
    const llm = capturingLlm(mock.baseUrl, cap)
    const r = await runAllChannels(llm, bm, channelCtx(), { maxBookChars: 20000 })
    assert.equal(r.calls, 11, '9 + 2（C1、C2 各多 1 次）')
    assert.equal(r.retries, 0)
    assert.equal(mock.calls, 11)
    assert.deepEqual(r.failed, [])
    assert.equal(mock.stats.byTask.CHANNEL, 11)

    // C1/C2 各 2 次（正序 + 逆序），其余各 1 次
    const per = Object.fromEntries((r.perChannel ?? []).map((x) => [x.channel, x.calls]))
    assert.equal(per.C1, 2)
    assert.equal(per.C2, 2)
    for (const ch of ['C3', 'C4', 'C5', 'C6', 'C7', 'C8', 'C9']) assert.equal(per[ch], 1, `${ch} 1 次`)

    const bodies = cap as Body[]
    // 三段式（§3.2.1）：channel 号 / 方向在含变量的行 → task 段；按拼接全文过滤
    const fullOf = (b: Body): string => b.messages.map((m) => m.content).join('\n')
    const c1 = bodies.filter((b) => fullOf(b).includes('channel: C1'))
    assert.equal(c1.length, 2)
    assert.ok(c1.some((b) => fullOf(b).includes('正序')))
    assert.ok(c1.some((b) => fullOf(b).includes('逆序')))
    const c2 = bodies.filter((b) => fullOf(b).includes('channel: C2'))
    assert.equal(c2.length, 2)
    assert.ok(c2.every((b) => fullOf(b).includes('## 本章台账机械项')))
    const c5 = bodies.filter((b) => fullOf(b).includes('channel: C5'))
    assert.ok(c5[0] !== undefined && fullOf(c5[0]).includes('引文'))
    // 所有 CHANNEL prompt 的 task 段首行都是 TASK: CHANNEL（mock-dsapi 行锚定分派）
    assert.ok(bodies.every((b) => b.messages[b.messages.length - 1]!.content.startsWith('TASK: CHANNEL')))
    assert.ok(bodies.every((b) => b.messages[0]!.role === 'system'), '三段式：首条为 system')

    // 候选：path=channel:<Cx>，channel='Cx'，已回定位
    assert.ok(r.candidates.length >= 1)
    const c = r.candidates.find((x) => x.path === 'channel:C1')!
    assert.ok(c, '应有 channel:C1 的候选')
    assert.equal(c.channel, 'C1')
    assert.equal(c.blockId, 'ch01.b003')
    assert.equal(typeof c.charStart, 'number')
    // 每个 path 都是 channel:<C1..C9>
    assert.ok(r.candidates.every((x) => /^channel:C[1-9]$/.test(x.path)))
  } finally {
    await mock.close()
  }
})

test('runChannel：单通道入口返回 ModelCandidate[]；两次失败 → failed 标出不抛', async () => {
  const mock = await startMockDsapi({ port: 0, quiet: true, scenario: { candidates: [] } })
  try {
    const llm = new LlmClient({ baseUrl: mock.baseUrl, model: 'mock' })
    const list = await runChannel('C3', llm, bm, channelCtx(), { maxBookChars: 20000 })
    assert.ok(Array.isArray(list))
    assert.equal(mock.calls, 1)
  } finally {
    await mock.close()
  }
  // C5 两次都失败 → failed=['C5']，其余照常
  {
    const mock = await startMockDsapi({ port: 0, quiet: true, scenario: { candidates: [] } })
    try {
      let c5fails = 0
      const fetchImpl = async (u: unknown, init: unknown): Promise<Response> => {
        const body = JSON.parse(String((init as { body?: unknown }).body)) as Body
        if (body.messages.map((m) => m.content).join('\n').includes('channel: C5') && c5fails < 2) {
          c5fails += 1
          return new Response(JSON.stringify({ error: { message: 'down' } }), { status: 503, headers: { 'content-type': 'application/json' } })
        }
        return await fetch(u as string, init as RequestInit)
      }
      const llm = new LlmClient({ baseUrl: mock.baseUrl, model: 'mock', maxRetries: 0, fetchImpl: fetchImpl as unknown as typeof fetch })
      const r = await runAllChannels(llm, bm, channelCtx(), { maxBookChars: 20000 })
      assert.deepEqual(r.failed, ['C5'])
      assert.equal(r.calls, 12, '11 + C5 重试 1 次')
      assert.equal(r.retries, 1)
      assert.ok(r.warnings.some((w) => w.includes('C5')))
    } finally {
      await mock.close()
    }
  }
})

// ---------------------------------------------------------------- 5) runReview 全链

const SCENARIO = {
  candidates: [
    verifierCandidate(Q1, { summary: '整体论证存在跳跃', bodyMarkdown: '论证依据', confidence: 0.8 }),
    {
      quote: Q3,
      task: 'PROOF',
      blockId: 'ch01.b003',
      type: 'typo',
      wrong: '古籍保护',
      right: '古籍保护X',
      reason: '形近致误',
      summary: '长尾候选',
      bodyMarkdown: '长尾依据',
      category: 'typo',
      suggestedTriage: 'suspected',
      suggestedSeverity: 'MINOR',
      confidence: 0.9,
    },
  ],
}

test('runReview（arm B）：baseCalls = 2N + 7W + 12 = 120；产物齐；review.json 含 model 候选', async () => {
  const mock = await startMockDsapi({ port: 0, quiet: true, scenario: SCENARIO })
  const outDir = tempOut('full')
  // packs/ 是 gitignored 的开发产物：测试自建到临时目录，不依赖仓库里是否已生成（否则 `node --test` 在干净树上会假失败）
  const packsDir = join(outDir, 'packs')
  try {
    await buildMockPacks(packsDir)
    const r = await runReview({
      docPath: DOC_PATH,
      outDir,
      baseUrl: mock.baseUrl,
      model: 'mock',
      asOf: '2026-12-18',
      packsDir,
    })
    assert.equal(r.arm, 'B')
    assert.equal(r.chapters, N)
    assert.equal(r.windows, W)
    assert.equal(r.calls.baseCalls, 3 * N + 7 * W + 12, `公式 3N+7W+12（N=${N} W=${W}）`)
    assert.equal(r.calls.baseCalls, 132, '样本书：25 + 84 + 12 + 11')
    assert.equal(r.mergeCalls, N, 'S5 章级归并每章 1 次')
    assert.equal(r.unfinishedMergeChapters?.length ?? 0, 0, 'S5 无失败章')
    assert.equal(r.calls.retryCalls, 0)
    assert.equal(r.calls.hardCap, 492)
    assert.equal(r.calls.hitCap, false)
    assert.equal(mock.calls, 132, 'mock 实际请求数 = baseCalls')
    assert.deepEqual(
      { ...mock.stats.byTask },
      { CHAPTER_CARD: N, BOOK_CARD: 1, LEDGER: N, VERIFIER: 4 * W, DEBATE: W, COMPLETENESS: W, PROOF: W, MERGE: N, CHANNEL: 11 },
    )

    // ---- 产物文件齐 ----
    const must = [
      'quality.json',
      'bookmap.json',
      'claims.json',
      'mechanical-findings.json',
      'mechanical-errors.json',
      'citation-audit.json',
      'coverage-mechanical.json',
      'kb-findings.json',
      'windows.json',
      'coverage.json',
      'review.json',
      'review.effective.json',
      'report.md',
      'report.html',
      'disagreement.json',
      'unanchored.json',
      'audit.json',
      'runtime.json',
      'cards/book-card.json',
      'cards/index.json',
      'cards/chapter-ch01.json',
      'ledger/terms.json',
      'ledger/claims.json',
      'ledger/crossRefs.json',
      `window-results/${win.windowId}.json`,
      'global/C1.json',
      'global/C9.json',
      'chapter-review/ch01.json',
      'chapter-review/ch12.json',
    ]
    for (const f of must) assert.ok(existsSync(join(outDir, f)), `缺产物 ${f}`)
    assert.ok(statSync(join(outDir, 'cards')).isDirectory())
    assert.ok(statSync(join(outDir, 'ledger')).isDirectory())

    // ---- review.json / review.effective.json ----
    const review = JSON.parse(readFileSync(join(outDir, 'review.json'), 'utf8'))
    assert.equal(review.schemaVersion, 'bookreview/1.7')
    assert.equal(review.bookId, bm.bookId)
    assert.equal(review.asOf, '2026-12-18')
    assert.ok(Array.isArray(review.comments) && review.comments.length > 0)
    const modelComments = review.comments.filter((c: { origin: string }) => c.origin === 'model')
    assert.ok(modelComments.length >= 1, '应有来自 VERIFIER/PROOF 的 model 候选进 review')
    // PROOF 的 candidateType 通过 fuse 落成 basis.ruleId='PROOF_BOOK:<type>'（ReviewComment 无 candidateType 字段）
    assert.ok(
      modelComments.some((c: { basis?: { ruleId?: string }; source?: { channel?: string } }) =>
        c.basis?.ruleId === 'PROOF_BOOK:typo' || c.source?.channel === 'proof',
      ),
      'PROOF 的 candidateType（typo）经 fuse 落成 basis.ruleId = PROOF_BOOK:typo',
    )
    assert.ok(
      modelComments.some((c: { actionPolicy?: string; confirmState?: string }) => c.actionPolicy === 'confirm' && c.confirmState === 'pending'),
      'PROOF 长尾候选归 B 类：confirm + pending',
    )
    // 未锚定候选为空（本场景都由 mock 回的是真 quote）
    assert.equal(r.unanchored?.length ?? 0, 0)

    const eff = JSON.parse(readFileSync(join(outDir, 'review.effective.json'), 'utf8'))
    assert.equal(eff.effectiveOf !== undefined, true)
    assert.equal(eff.appliedActions, 0)
    // 无 actions 时 effective ≡ 快照：除 replay 派生的 location.work 外逐字段相同
    assert.equal(eff.comments.length, review.comments.length)
    for (let i = 0; i < review.comments.length; i++) {
      const a = { ...review.comments[i] } as Record<string, unknown>
      const b = { ...eff.comments[i] } as Record<string, unknown>
      const al = a.location as { book: unknown; work?: unknown }
      const bl = b.location as { book: unknown; work?: unknown }
      assert.deepEqual(bl.book, al.book, `#${i} location.book 与快照一致`)
      assert.equal(bl.work !== undefined, true, `#${i} effective 派生 location.work`)
      delete a.location
      delete b.location
      assert.deepEqual(b, a, `#${i} 除 location.work 外与快照一致`)
    }
    assert.equal(eff.stats.total, review.stats.total)

    // ---- audit.json 记了调用账 ----
    const audit = JSON.parse(readFileSync(join(outDir, 'audit.json'), 'utf8'))
    assert.equal(audit.calls.baseCalls, 132)
    assert.equal(audit.mergeCalls, N, 'audit.json 记 S5 调用数')
    assert.deepEqual(audit.unfinishedMergeChapters, [], 'audit.json 记 S5 未完成章')
    assert.equal(audit.calls.retryCalls, 0)
    assert.equal(audit.calls.rerunCalls, 0)
    assert.equal(audit.calls.hardCap, 492)
    assert.equal(audit.arm, 'B')
    assert.equal(audit.precision, 'accurate')
    assert.equal(audit.fuse, 'ok')
    assert.equal(audit.windows, W)
    assert.equal(typeof audit.artifacts['review.json'], 'string')

    // ---- runtime.json：arm / precision / formatRequestId:null / formatCalls:0 / contextBudget ----
    const rt = JSON.parse(readFileSync(join(outDir, 'runtime.json'), 'utf8'))
    assert.equal(rt.arm, 'B')
    assert.equal(rt.precision, 'accurate')
    assert.equal(rt.formatRequestId, null)
    assert.equal(rt.formatCalls, 0)
    assert.equal(rt.model, 'mock')
    assert.ok(rt.contextBudget && typeof rt.contextBudget.totalChars === 'number')
    assert.ok(Array.isArray(rt.contextBudget.cuts))
    // v2.0 §3.9 Phase 1「KV-Cache 命中 ≥80%」：真实 prefixCache（system+shared 前缀复用）落盘且达标。
    // 整轮 132 次调用的前缀复用率 = 84.4%（S4 同窗 7 次 + S2/S5 同任务多样本 + 9 通道共用 bookContext）。
    assert.ok(rt.prefixCache, 'runtime.json 应落盘 prefixCache（v2.0 Prefix-First 统计）')
    assert.equal(rt.prefixCache.calls, 132, '每次逻辑调用都算一次前缀')
    assert.equal(rt.prefixCache.sharedCalls, 132, '每次调用都带非空 shared 段（三段式全链路接线）')
    assert.ok(rt.prefixCache.reuseRatio >= 0.8, `KV-Cache 命中率 ${rt.prefixCache.reuseRatio} 应 ≥ 80%（Phase 1 验收线）`)

    // ---- report.md / report.html 非空 ----
    const md = readFileSync(join(outDir, 'report.md'), 'utf8')
    const html = readFileSync(join(outDir, 'report.html'), 'utf8')
    assert.ok(md.length > 500)
    assert.ok(html.includes('<html'))

    // ---- kb-findings.json 是 KbResult；claims.json 是 Claim[] ----
    const kb = JSON.parse(readFileSync(join(outDir, 'kb-findings.json'), 'utf8'))
    assert.ok(Array.isArray(kb.findings) && typeof kb.stats === 'object')
    const claims = JSON.parse(readFileSync(join(outDir, 'claims.json'), 'utf8'))
    assert.ok(Array.isArray(claims))
  } finally {
    await mock.close()
    rmSync(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('runReview：确定性——两次运行 review.json 逐字节相同', async () => {
  const mock = await startMockDsapi({ port: 0, quiet: true, scenario: SCENARIO })
  const a = tempOut('det-a')
  const b = tempOut('det-b')
  try {
    await runReview({ docPath: DOC_PATH, outDir: a, baseUrl: mock.baseUrl, model: 'mock', asOf: '2026-12-18' })
    await runReview({ docPath: DOC_PATH, outDir: b, baseUrl: mock.baseUrl, model: 'mock', asOf: '2026-12-18' })
    const ra = readFileSync(join(a, 'review.json'), 'utf8')
    const rb = readFileSync(join(b, 'review.json'), 'utf8')
    assert.equal(ra, rb, '两次运行 review.json 应逐字节相同')
    assert.equal(readFileSync(join(a, 'review.effective.json'), 'utf8'), readFileSync(join(b, 'review.effective.json'), 'utf8'))
    assert.equal(readFileSync(join(a, 'disagreement.json'), 'utf8'), readFileSync(join(b, 'disagreement.json'), 'utf8'))
  } finally {
    await mock.close()
    rmSync(a, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
    rmSync(b, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('runReview（arm A）：只 L1+K —— 0 次 LLM 调用（不调 VERIFIER/PROOF）', async () => {
  const mock = await startMockDsapi({ port: 0, quiet: true, scenario: SCENARIO })
  const outDir = tempOut('arm-a')
  try {
    const r = await runReview({ docPath: DOC_PATH, outDir, baseUrl: mock.baseUrl, model: 'mock', asOf: '2026-12-18', arm: 'A' })
    assert.equal(r.arm, 'A')
    assert.equal(r.calls.baseCalls, 0)
    assert.equal(mock.calls, 0, 'arm A 不得有任何 LLM 调用')
    assert.equal(mock.stats.byTask.VERIFIER ?? 0, 0)
    assert.equal(mock.stats.byTask.PROOF ?? 0, 0)
    assert.equal(Object.keys(mock.stats.byTask).length, 0)
    assert.ok(existsSync(join(outDir, 'review.json')))
    assert.ok(existsSync(join(outDir, 'mechanical-findings.json')))
    assert.equal(existsSync(join(outDir, 'cards/book-card.json')), false, 'arm A 不跑 S2 cards')
    const review = JSON.parse(readFileSync(join(outDir, 'review.json'), 'utf8'))
    assert.ok(review.comments.length > 0, 'arm A 仍有机械层条目')
    assert.ok(review.comments.every((c: { origin: string }) => c.origin !== 'model'), 'arm A 没有 model 候选项')
    const rt = JSON.parse(readFileSync(join(outDir, 'runtime.json'), 'utf8'))
    assert.equal(rt.arm, 'A')
  } finally {
    await mock.close()
    rmSync(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('runReview（arm A+）：只加 PROOF —— 调 PROOF（每窗 1 次）不调 VERIFIER', async () => {
  const mock = await startMockDsapi({ port: 0, quiet: true, scenario: SCENARIO })
  const outDir = tempOut('arm-aplus')
  try {
    const r = await runReview({ docPath: DOC_PATH, outDir, baseUrl: mock.baseUrl, model: 'mock', asOf: '2026-12-18', arm: 'A+' })
    assert.equal(r.arm, 'A+')
    assert.equal(r.calls.baseCalls, W, 'arm A+ = W（每窗 1 次 PROOF）')
    assert.equal(mock.calls, W)
    assert.equal(mock.stats.byTask.PROOF, W)
    assert.equal(mock.stats.byTask.VERIFIER ?? 0, 0, 'arm A+ 不得调 VERIFIER')
    assert.equal(mock.stats.byTask.DEBATE ?? 0, 0)
    assert.equal(mock.stats.byTask.COMPLETENESS ?? 0, 0)
    assert.equal(mock.stats.byTask.CHANNEL ?? 0, 0)
    assert.equal(mock.stats.byTask.CHAPTER_CARD ?? 0, 0, 'arm A+ 不跑 S2')
    const rt = JSON.parse(readFileSync(join(outDir, 'runtime.json'), 'utf8'))
    assert.equal(rt.arm, 'A+')
    const review = JSON.parse(readFileSync(join(outDir, 'review.json'), 'utf8'))
    assert.ok(
      review.comments.some((c: { basis?: { ruleId?: string } }) => c.basis?.ruleId === 'PROOF_BOOK:typo'),
      'PROOF 长尾候选进 review（basis.ruleId = PROOF_BOOK:typo）',
    )
  } finally {
    await mock.close()
    rmSync(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('runReview：--resume 第二次 0 调用（skipped N / ran M）；--precision recall 透传', async () => {
  const mock = await startMockDsapi({ port: 0, quiet: true, scenario: SCENARIO })
  const outDir = tempOut('resume')
  try {
    const r1 = await runReview({
      docPath: DOC_PATH,
      outDir,
      baseUrl: mock.baseUrl,
      model: 'mock',
      asOf: '2026-12-18',
      precision: 'recall',
    })
    assert.equal(r1.calls.baseCalls, 132)
    assert.equal(r1.skipped, 0)
    assert.ok(r1.ran > 0)
    const rt1 = JSON.parse(readFileSync(join(outDir, 'runtime.json'), 'utf8'))
    assert.equal(rt1.precision, 'recall')
    const after1 = mock.calls

    const r2 = await runReview({
      docPath: DOC_PATH,
      outDir,
      baseUrl: mock.baseUrl,
      model: 'mock',
      asOf: '2026-12-18',
      precision: 'recall',
      resume: true,
    })
    assert.equal(mock.calls, after1, 'resume 命中 → 0 次新调用（S5 也有检查点）')
    assert.equal(r2.calls.baseCalls, 0)
    assert.equal(r2.ran, 0)
    const batches = 25 + W + N + 9   // S2 25 + S4 12 窗 + S5 12 章 + S6 9 通道
    assert.equal(r2.skipped, batches, `resume 全部命中（S2 25 + S4 ${W} 窗 + S5 ${N} 章 + S6 9 通道 = ${batches}）`)
    assert.equal(r1.ran, batches, `首次 = ${batches} 个检查点批次`)
    assert.equal(r1.skipped, 0)
    assert.equal(r2.mergeCalls, 0, 'resume 时 S5 不发调用')
  } finally {
    await mock.close()
    rmSync(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('runReview：调用账触顶（hardCap 注入 10）→ 停止新增调用 + hitCap + 告警', async () => {
  const mock = await startMockDsapi({ port: 0, quiet: true, scenario: SCENARIO })
  const outDir = tempOut('cap')
  try {
    const r = await runReview({
      docPath: DOC_PATH,
      outDir,
      baseUrl: mock.baseUrl,
      model: 'mock',
      asOf: '2026-12-18',
      callBudgetHardCap: 10,
    })
    assert.equal(r.calls.hitCap, true)
    assert.equal(r.calls.hardCap, 10)
    assert.ok(r.calls.baseCalls >= 10)
    assert.ok(r.warnings.some((w) => w.includes('触顶')), 'warnings 记录触顶告警')
    // 触顶后不再发 S4 / S6 调用：mock 上的 VERIFIER/DEBATE/CHANNEL 全为 0
    assert.equal(mock.stats.byTask.VERIFIER ?? 0, 0)
    assert.equal(mock.stats.byTask.CHANNEL ?? 0, 0)
    const audit = JSON.parse(readFileSync(join(outDir, 'audit.json'), 'utf8'))
    assert.equal(audit.calls.hitCap, true)
    assert.equal(audit.calls.hardCap, 10)
  } finally {
    await mock.close()
    rmSync(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('runReview（scanOnly）：只跑确定性层（0 次 LLM 调用），仍写 bookmap / mechanical / windows / review', async () => {
  const mock = await startMockDsapi({ port: 0, quiet: true, scenario: SCENARIO })
  const outDir = tempOut('scanonly')
  try {
    const r = await runReview({ docPath: DOC_PATH, outDir, baseUrl: mock.baseUrl, model: 'mock', asOf: '2026-12-18', scanOnly: true })
    assert.equal(mock.calls, 0, 'scanOnly 不发 LLM 调用')
    assert.equal(r.calls.baseCalls, 0)
    assert.equal(r.arm, 'A')
    for (const f of ['bookmap.json', 'quality.json', 'mechanical-findings.json', 'citation-audit.json', 'windows.json', 'coverage.json', 'review.json']) {
      assert.ok(existsSync(join(outDir, f)), `scanOnly 也应有 ${f}`)
    }
    const audit = JSON.parse(readFileSync(join(outDir, 'audit.json'), 'utf8'))
    assert.equal(audit.scanOnly, true)
  } finally {
    await mock.close()
    rmSync(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('runReviewFromBookMap：内存 BookMap 注入可跑（不重读文件）', async () => {
  const mock = await startMockDsapi({ port: 0, quiet: true, scenario: { candidates: [] } })
  const outDir = tempOut('frombm')
  try {
    const r = await runReviewFromBookMap(bm, { outDir, baseUrl: mock.baseUrl, model: 'mock', asOf: '2026-12-18', arm: 'B' })
    assert.equal(r.calls.baseCalls, 132)
    assert.equal(r.bookId, bm.bookId)
    assert.ok(existsSync(join(outDir, 'bookmap.json')))
    assert.ok(existsSync(join(outDir, 'review.json')))
    assert.equal(r.fuse, 'ok')
  } finally {
    await mock.close()
    rmSync(outDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})
