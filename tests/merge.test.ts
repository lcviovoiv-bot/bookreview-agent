/**
 * tests/merge.test.ts —— S5 章级归并（src/agents/merge.ts；方案 §6 S5 / §3「S5 | 12 章 × 1 | 12」）。
 *
 * 覆盖：
 *   1. 每章 1 次调用；调用数 = 有窗口的章数；`mergeCalls` 与 mock 实际请求数一致。
 *   2. 归并候选过 quote 回定位闸门（回定位失败 → unanchored）；**不带 suggestedEdit**（S5 不新造替换文本）。
 *   3. rejected 按 index 指回本章输入；越界 index 丢弃并记 warning。
 *   4. 章评（chapterComment）落 chapter-review/<chapterId>.json。
 *   5. 失败 / 返回非对象 → failed=true，**不落检查点**（--resume 要能重跑）。
 *   6. 凭证失效（401）→ **原样上抛**（不吞成 failed），否则该章会被记成「已归并」（rev-dr D-1 的教训）。
 *   7. 逐章检查点：命中则不发调用。
 *   8. run-review 集成：baseCalls = 3N+7W+12；arm A 不跑 S5；chapter-review/ 产物齐全。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { chapterIdOfBlock, runChapterMerge } from '../src/agents/merge.ts'
import type { ChapterMergeResult } from '../src/agents/merge.ts'
import { runReview } from '../src/agents/run-review.ts'
import { startMockDsapi } from '../tools/mock-dsapi.ts'
import type { BookBlock, BookMap, ModelCandidate } from '../src/contracts.ts'

const BLOCK_TEXT = '他做为一名学者，参加了会议。'
const BLOCK2_TEXT = '这一段讲区域协作与标准体系。'

function mkBm(): BookMap {
  const blocks: BookBlock[] = [
    { blockId: 'ch01.b001', chapterId: 'ch01', type: 'paragraph', text: BLOCK_TEXT, bookStart: 0, bookEnd: BLOCK_TEXT.length } as BookBlock,
    { blockId: 'ch02.b001', chapterId: 'ch02', type: 'paragraph', text: BLOCK2_TEXT, bookStart: BLOCK_TEXT.length, bookEnd: BLOCK_TEXT.length + BLOCK2_TEXT.length } as BookBlock,
  ]
  return {
    schemaVersion: '1', source: 'md', sourcePath: '/x', sourceSha256: '', bookId: 'b', title: 't',
    chapters: [
      { chapterId: 'ch01', title: '第一章', blockIds: ['ch01.b001'], charCount: BLOCK_TEXT.length },
      { chapterId: 'ch02', title: '第二章', blockIds: ['ch02.b001'], charCount: BLOCK2_TEXT.length },
    ],
    blocks, notes: [],
  } as unknown as BookMap
}

function mkCand(over: Partial<ModelCandidate> & { blockId: string; quote: string }): ModelCandidate {
  const { blockId, quote, ...rest } = over
  return {
    path: 'window:ch01-w01:verifier#1', quote, blockId,
    charStart: 0, charEnd: quote.length, summary: 's', bodyMarkdown: 'b', category: 'typo',
    suggestedTriage: 'suspected', suggestedSeverity: 'MINOR', confidence: 'single_pass', evidence: [],
    ...rest,
  } as ModelCandidate
}

const WINDOWS = [
  { windowId: 'ch01-w01', chapterId: 'ch01', blockIds: ['ch01.b001'] },
  { windowId: 'ch02-w01', chapterId: 'ch02', blockIds: ['ch02.b001'] },
]

/** 假 LlmClient：按 chapterId 给不同回答；可注入 401 / 非对象 / 抛错。 */
function fakeLlm(opts: { answer?: (chapterId: string) => unknown; status?: number; fail?: boolean } = {}) {
  const prompts: string[] = []
  let calls = 0
  const llm = {
    authFailed: false,
    stats: { calls: 0, retries: 0, reruns: 0 },
    async chatJson<T>(_messages: { role: string; content: string }[], _o?: unknown): Promise<{ value: T }> {
      calls += 1
      llm.stats.calls += 1
      const prompt = _messages[0]!.content
      prompts.push(prompt)
      if (opts.status === 401) {
        llm.authFailed = true
        throw Object.assign(new Error('401'), { code: 'LLM_AUTH' })
      }
      if (opts.fail) throw new Error('boom')
      const m = /chapterId: (ch\d+)/.exec(prompt)
      const cid = m ? m[1]! : 'ch01'
      return { value: (opts.answer ? opts.answer(cid) : { candidates: [], chapterComment: '', rejected: [] }) as T }
    },
  }
  return { llm: llm as never, prompts, getCalls: () => calls }
}

test('每章 1 次调用；候选过 quote 回定位；不带 suggestedEdit；章评落盘', async () => {
  const bm = mkBm()
  const cands = [mkCand({ blockId: 'ch01.b001', quote: '做为' }), mkCand({ blockId: 'ch02.b001', quote: '区域协作' })]
  const { llm, getCalls } = fakeLlm({
    answer: (cid) => ({
      candidates: [{ blockId: `${cid}.b001`, quote: cid === 'ch01' ? '做为' : '区域协作', summary: '归并后', bodyMarkdown: 'b', category: 'typo', suggestedTriage: 'suspected', suggestedSeverity: 'MINOR', evidence: [], suggestedEdit: { kind: 'replace', text: '作为' } }],
      chapterComment: `${cid} 章评`,
      rejected: [],
    }),
  })
  const r = await runChapterMerge(llm, bm, cands, WINDOWS, {})
  assert.equal(r.calls, 2, '2 章 → 2 次调用')
  assert.equal(getCalls(), 2)
  assert.equal(r.failed.length, 0)
  assert.equal(r.chapters.length, 2)
  const ch1 = r.chapters.find((c) => c.chapterId === 'ch01')!
  assert.equal(ch1.calls, 1)
  assert.equal(ch1.chapterComment, 'ch01 章评')
  assert.equal(ch1.candidates.length, 1, '候选回定位成功')
  assert.equal(ch1.candidates[0]!.path, 'chapter:ch01:merge', 'path 末段为 merge（fuse 计为独立一路）')
  assert.equal(ch1.candidates[0]!.suggestedEdit, null, 'S5 不新造替换文本（红线 1）：模型给的 suggestedEdit 一律置 null')
})

test('quote 回定位失败 → unanchored；rejected 越界 → 丢弃并记 warning', async () => {
  const bm = mkBm()
  const cands = [mkCand({ blockId: 'ch01.b001', quote: '做为' })]
  const { llm } = fakeLlm({
    answer: () => ({
      candidates: [{ blockId: 'ch01.b001', quote: '这段文字在书里根本不存在', summary: 'x', bodyMarkdown: 'b', category: 'typo', suggestedTriage: 'suspected', suggestedSeverity: 'MINOR', evidence: [] }],
      chapterComment: '',
      rejected: [{ index: 0, reason: '与机械层重复' }, { index: 99, reason: '越界' }],
    }),
  })
  const r = await runChapterMerge(llm, bm, cands, WINDOWS.slice(0, 1), {})
  const ch1 = r.chapters.find((c) => c.chapterId === 'ch01')!
  assert.equal(ch1.candidates.length, 0, '回定位失败不进 candidates')
  assert.equal(ch1.unanchored.length, 1, '进 unanchored')
  assert.equal(ch1.rejected.length, 1, '只保留合法 index 的 rejected')
  assert.equal(ch1.rejected[0]!.reason, '与机械层重复')
  assert.ok(ch1.warnings.some((w) => w.includes('越界')), '越界 index 记 warning')
})

test('失败 / 返回非对象 → failed=true，不落检查点', async () => {
  const bm = mkBm()
  const cands = [mkCand({ blockId: 'ch01.b001', quote: '做为' })]
  const saved: string[] = []
  const saveChapter = (id: string): void => { saved.push(id) }
  // 抛错
  const a = await runChapterMerge(fakeLlm({ fail: true }).llm, bm, cands, WINDOWS.slice(0, 1), {}, { saveChapter })
  assert.deepEqual(a.failed, ['ch01'])
  assert.equal(a.chapters[0]!.failed, true)
  assert.deepEqual(saved, [], '失败的章不落检查点（--resume 要能重跑）')
  // 非对象
  const b = await runChapterMerge(fakeLlm({ answer: () => 'not-an-object' }).llm, bm, cands, WINDOWS.slice(0, 1), {}, { saveChapter })
  assert.deepEqual(b.failed, ['ch01'])
  assert.deepEqual(saved, [])
  assert.ok(b.warnings.some((w) => w.includes('不是 JSON 对象')))
})

test('凭证失效（401）→ 原样上抛，不吞成 failed', async () => {
  const bm = mkBm()
  const cands = [mkCand({ blockId: 'ch01.b001', quote: '做为' })]
  await assert.rejects(
    () => runChapterMerge(fakeLlm({ status: 401 }).llm, bm, cands, WINDOWS.slice(0, 1), {}),
    (e: unknown) => (e as { code?: string }).code === 'LLM_AUTH',
  )
})

test('逐章检查点：命中则不发调用', async () => {
  const bm = mkBm()
  const cands = [mkCand({ blockId: 'ch01.b001', quote: '做为' })]
  const cached: ChapterMergeResult = {
    chapterId: 'ch01', title: '第一章', candidates: [], unanchored: [], rejected: [],
    chapterComment: '来自检查点', calls: 1, retries: 0, failed: false, warnings: [], windows: ['ch01-w01'],
  }
  const { llm, getCalls } = fakeLlm()
  const r = await runChapterMerge(llm, bm, cands, WINDOWS.slice(0, 1), {}, { loadChapter: (id) => (id === 'ch01' ? cached : null) })
  assert.equal(getCalls(), 0, '命中检查点 → 0 次调用')
  assert.equal(r.calls, 0)
  assert.equal(r.chapters[0]!.chapterComment, '来自检查点')
})

test('本章无窗口 → 不发调用（不把未评审的章报成已归并）', async () => {
  const bm = mkBm()
  const { llm, getCalls } = fakeLlm()
  const r = await runChapterMerge(llm, bm, [], [], {})
  assert.equal(getCalls(), 0)
  assert.equal(r.calls, 0)
  assert.equal(r.chapters.length, 2)
  assert.ok(r.chapters.every((c) => c.windows.length === 0))
})

test('S5 未完成章必须披露到报告 §12.3（不得把没归并的章报成已完成）', async () => {
  const { runReview } = await import('../src/agents/run-review.ts')
  const { LlmClient } = await import('../src/llm/index.ts')
  const mock = await startMockDsapi({ port: 0, quiet: true } as never)
  const dir = mkdtempSync(join(tmpdir(), 'br-s5-disc-'))
  try {
    let n = 0
    // S2 25 + S4 84 = 109；第 112 次落在 S5 第 3 章内部 → 9 章未归并
    const llm = new LlmClient({
      baseUrl: mock.baseUrl, model: 'mock', retryDelayMs: 1,
      fetchImpl: (async (u: string, init: unknown) => {
        n += 1
        if (n > 112) return new Response('{"error":"unauthorized"}', { status: 401 })
        return (globalThis.fetch as unknown as (a: string, b: unknown) => Promise<Response>)(u, init)
      }) as never,
    })
    const r = await runReview({
      docPath: 'fixtures/sample-book.md', outDir: join(dir, 'out'), baseUrl: mock.baseUrl, model: 'mock',
      asOf: '2026-12-18', arm: 'B', llm,
    })
    assert.equal(r.authAborted, true)
    assert.ok((r.unfinishedMergeChapters?.length ?? 0) > 0, '前提：S5 有未完成章')
    assert.ok((r.mergeCalls ?? 0) > 0, '凭证失效前已发出的 S5 调用要如实记账（不能报 0）')

    const md = readFileSync(join(dir, 'out', 'report.md'), 'utf8')
    const sec = md.slice(md.indexOf('### 12.3'), md.indexOf('### 12.4'))
    assert.ok(sec.includes('未完成章级归并（S5）'), '§12.3 须有 S5 披露行')
    assert.ok(sec.includes(`${r.unfinishedMergeChapters!.length} 章`), '须写未完成章数')
    assert.ok(sec.includes('未做章级去重'), '须说明后果（候选按 S4 原样进裁决）')
    assert.ok(sec.includes('--resume'), '须给出续跑办法')
    // 已完成的章确实落了产物（不是整批丢）
    const files = readdirSync(join(dir, 'out', 'chapter-review')).filter((f) => f.endsWith('.json'))
    assert.ok(files.length > 0 && files.length < 12, `已完成章应落产物（实际 ${files.length} 个）`)
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('run-review 集成：rejected.json 汇总落盘 + 章评落盘（方案 §6 S5）', async () => {
  const { runReview } = await import('../src/agents/run-review.ts')
  const mock = await startMockDsapi({
    port: 0, quiet: true,
    scenario: {
      schema: 'bookreview/mock-scenario/1',
      candidates: [{ quote: '区域协作', summary: 'S4候选', bodyMarkdown: 'b', category: 'consistency', suggestedTriage: 'suspected', suggestedSeverity: 'MAJOR', evidence: [] }],
      claimSuspects: [],
      answers: {
        MERGE: {
          candidates: [],
          chapterComment: '本章整体论证完整。',
          rejected: [{ index: 0, reason: '与机械层同锚点，判为重复' }],
        },
      },
    },
  } as never)
  const dir = mkdtempSync(join(tmpdir(), 'br-s5-rej-'))
  try {
    await runReview({
      docPath: 'fixtures/sample-book.md', outDir: join(dir, 'out'), baseUrl: mock.baseUrl, model: 'mock',
      asOf: '2026-12-18', arm: 'B',
    })
    // rejected.json 汇总（方案 §6 S5「冲突以带锚点可复现者为准，记 rejected.json」）
    const rejPath = join(dir, 'out', 'chapter-review', 'rejected.json')
    assert.ok(existsSync(rejPath), '有 rejected 时须落 chapter-review/rejected.json')
    const rej = JSON.parse(readFileSync(rejPath, 'utf8')) as { schema: string; rejected: { chapterId: string; reason: string; quote: unknown }[] }
    assert.equal(rej.schema, 'bookreview/chapter-rejected/1')
    assert.ok(rej.rejected.length >= 1)
    assert.equal(rej.rejected[0]!.reason, '与机械层同锚点，判为重复')
    assert.equal(rej.rejected[0]!.quote, '区域协作', 'rejected 须带原 quote（可追溯）')
    assert.ok(typeof rej.rejected[0]!.chapterId === 'string')
    // 章评落盘
    const ch12 = JSON.parse(readFileSync(join(dir, 'out', 'chapter-review', 'ch12.json'), 'utf8')) as { chapterComment: string; rejected: unknown[] }
    assert.equal(ch12.chapterComment, '本章整体论证完整。')
    assert.equal(ch12.rejected.length, 1)
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('run-review 集成：401 中断 → --resume 命中的章不得误报为未完成（rev-s5b R-1）；账实相符（R-2）', async () => {
  const { runReview } = await import('../src/agents/run-review.ts')
  const { LlmClient } = await import('../src/llm/index.ts')
  const mock = await startMockDsapi({ port: 0, quiet: true } as never)
  const dir = mkdtempSync(join(tmpdir(), 'br-s5-resume-'))
  const out = join(dir, 'out')
  try {
    let n = 0
    let failAt = 112   // S2 25 + S4 84 = 109；第 112 次落在 S5 第 3 章内部
    const mk = () => new LlmClient({
      baseUrl: mock.baseUrl, model: 'mock', retryDelayMs: 1,
      fetchImpl: (async (u: string, init: unknown) => {
        n += 1
        if (n > failAt) return new Response('{"error":"unauthorized"}', { status: 401 })
        return (globalThis.fetch as unknown as (a: string, b: unknown) => Promise<Response>)(u, init)
      }) as never,
    })

    const r1 = await runReview({
      docPath: 'fixtures/sample-book.md', outDir: out, baseUrl: mock.baseUrl, model: 'mock',
      asOf: '2026-12-18', arm: 'B', llm: mk(),
    })
    assert.equal(r1.authAborted, true)
    assert.equal(r1.unfinishedMergeChapters?.length, 9, '首次：9 章未归并')
    assert.ok((r1.mergeCalls ?? 0) > 0, '凭证失效前已发出的 S5 调用要如实记账')
    // R-2：S5 凭证失效路径不得重复记账（baseCalls + retryCalls == 真实 HTTP）
    const a1 = JSON.parse(readFileSync(join(out, 'audit.json'), 'utf8')) as { calls: { baseCalls: number; retryCalls: number }; realHttpCalls?: number }
    assert.equal(a1.calls.baseCalls + a1.calls.retryCalls, a1.realHttpCalls,
      `账实须相符（baseCalls ${a1.calls.baseCalls} + retryCalls ${a1.calls.retryCalls} vs realHttp ${a1.realHttpCalls}）`)

    // 修复凭证后 --resume：只补未完成的 9 章；**命中的 3 章不得被误报为未完成**（R-1）
    n = 0
    failAt = Number.MAX_SAFE_INTEGER
    const r2 = await runReview({
      docPath: 'fixtures/sample-book.md', outDir: out, baseUrl: mock.baseUrl, model: 'mock',
      asOf: '2026-12-18', arm: 'B', resume: true, llm: mk(),
    })
    assert.equal(r2.authAborted, false)
    assert.equal(r2.mergeCalls, 9, '续跑只补未完成的 9 章（命中的 3 章不发调用）')
    assert.deepEqual(r2.unfinishedMergeChapters ?? [], [], '命中的章不得误报为未完成')
    const files = readdirSync(join(out, 'chapter-review')).filter((f) => f.endsWith('.json'))
    assert.equal(files.length, 12, '12 章都有产物')
    const md = readFileSync(join(out, 'report.md'), 'utf8')
    const sec = md.slice(md.indexOf('### 12.3'), md.indexOf('### 12.4'))
    assert.ok(/未完成章级归并（S5） \| 无/.test(sec), '§12.3 须显示「无」')
    const a2 = JSON.parse(readFileSync(join(out, 'audit.json'), 'utf8')) as { calls: { baseCalls: number; retryCalls: number }; realHttpCalls?: number }
    assert.equal(a2.calls.baseCalls + a2.calls.retryCalls, a2.realHttpCalls, '续跑后账实相符')
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('chapterIdOfBlock：按块查章；查不到退回前缀', () => {
  const bm = mkBm()
  assert.equal(chapterIdOfBlock(bm, 'ch01.b001'), 'ch01')
  assert.equal(chapterIdOfBlock(bm, 'ch09.b999'), 'ch09', '未知块退回前缀')
  assert.equal(chapterIdOfBlock(bm, undefined), null)
  assert.equal(chapterIdOfBlock(bm, ''), null)
})

test('run-review 集成：baseCalls = 3N+7W+12；chapter-review/ 齐全；arm A 不跑 S5', async () => {
  const mock = await startMockDsapi({ port: 0, quiet: true } as never)
  const dir = mkdtempSync(join(tmpdir(), 'br-s5-'))
  try {
    const b = await runReview({
      docPath: 'fixtures/sample-book.md', outDir: join(dir, 'b'), baseUrl: mock.baseUrl, model: 'mock',
      asOf: '2026-12-18', arm: 'B',
    })
    const N = b.chapters ?? 0
    const W = b.windows ?? 0
    assert.equal(b.calls.baseCalls, 3 * N + 7 * W + 12, `公式 3N+7W+12（N=${N} W=${W}）`)
    assert.equal(b.mergeCalls, N, 'S5 每章 1 次')
    assert.deepEqual(b.unfinishedMergeChapters ?? [], [], 'S5 无未完成章')
    const files = readdirSync(join(dir, 'b', 'chapter-review')).filter((f) => f.endsWith('.json'))
    assert.equal(files.length, N, '每章一个 chapter-review/<chapterId>.json')
    const one = JSON.parse(readFileSync(join(dir, 'b', 'chapter-review', 'ch01.json'), 'utf8')) as { calls: number; failed: boolean; windows: string[] }
    assert.equal(one.calls, 1)
    assert.equal(one.failed, false)
    assert.ok(one.windows.length > 0, '记录本章参与归并的窗口')
    const audit = JSON.parse(readFileSync(join(dir, 'b', 'audit.json'), 'utf8')) as { mergeCalls?: number; unfinishedMergeChapters?: string[] }
    assert.equal(audit.mergeCalls, N, 'audit.json 记 S5 调用数')
    assert.deepEqual(audit.unfinishedMergeChapters, [])

    // arm A：0 次调用，S5 也不跑
    const a = await runReview({
      docPath: 'fixtures/sample-book.md', outDir: join(dir, 'a'), baseUrl: mock.baseUrl, model: 'mock',
      asOf: '2026-12-18', arm: 'A',
    })
    assert.equal(a.calls.baseCalls, 0, 'arm A 仍 0 次调用')
    assert.equal(a.mergeCalls ?? 0, 0, 'arm A 不跑 S5')
    const aFiles = readdirSync(join(dir, 'a', 'chapter-review') ?? '', { withFileTypes: true })
    assert.equal(aFiles.length, 0, 'arm A 不跑 S5 → 无 chapter-review 产物')
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})
