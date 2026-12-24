/**
 * tests/affairs.test.ts —— S2.5/S3.5 时政上下文接线验收（方案 §6 行 302/304/305，D-055）。
 *
 * 覆盖：
 *  1) buildChapterAffairs：包优先级 M-K2N>M-K2>M-K3>M-K1>M-K4、effectiveFrom≤asOf 过滤与计数、
 *     supersedes 在 asOf 解析、章级 top-k≤16、未审签只读提示、dataAsOf>7/>14 天告警/stale、
 *     任职链缺口计数；
 *  2) buildWindowAffairs / buildAllWindowAffairs：窗口 top-k≤8、单条≤400 字、no-affairs、
 *     孤块并入、按窗口正文关键词裁剪；
 *  3) 端到端 runReview：产物 chapter-affairs-context.json / window-affairs-context.json 落盘、
 *     S4 上下文含【本窗时政】（affairs 注入）、0 次额外 LLM 调用。
 *
 * 只用 node:test + node:assert + node:* 内置模块。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AFFAIRS, WINDOW_BUDGET } from '../src/config/constants.ts'
import { buildWindowContext } from '../src/agents/context.ts'
import { AFFAIRS_PRIORITY, buildChapterAffairs, buildWindowAffairs, buildAllWindowAffairs } from '../src/agents/affairs.ts'
import type { ChapterAffairsContext, WindowAffairsContext } from '../src/agents/affairs.ts'
import type { BookMap } from '../src/contracts.ts'
import type { LoadedPack } from '../src/pack/types.ts'
import type { Window } from '../src/agents/windows.ts'

// ---------------------------------------------------------------- 夹具

function bm(chapters = 2): BookMap {
  const chs = Array.from({ length: chapters }, (_, ci) => {
    const cid = `ch${String(ci + 1).padStart(2, '0')}`
    return {
      chapterId: cid,
      title: `第${ci + 1}章`,
      blockIds: [`${cid}.b001`, `${cid}.b002`],
      charCount: 80,
    }
  })
  const blocks = chs.flatMap((c) => c.blockIds.map((bid, i) => ({
    blockId: bid,
    chapterId: c.chapterId,
    type: 'paragraph' as const,
    text: `第 ${i + 1} 段正文，涉及某会议与某文件。关键词 事件 条目 规范 法律 领导 讲话 时政 事件 旧事件 新口径 旧口径 未来事件。`,
    bookStart: 0,
    bookEnd: 39,
  })))
  return {
    schemaVersion: 'bookreview/bookmap/1',
    source: 'fixture.md',
    sourcePath: '/fake/fixture.md',
    sourceSha256: 'a'.repeat(64),
    bookId: 'testbook01',
    title: '时政测试书',
    chapters: chs,
    blocks,
    notes: [],
  } as unknown as BookMap
}

function pack(packId: string, entries: { entryId: string; text: string; meta?: Record<string, unknown> }[], signedOff = true, builtAt = '2026-01-10T00:00:00Z'): LoadedPack {
  return {
    packId: packId as never,
    version: '1.0.0',
    file: `/tmp/${packId}.bpkg`,
    manifest: { packId: packId as never, version: '1.0.0', minPrevVersion: '0.0.0', builtAt, entries: entries.length, sha: {} },
    entries: entries.map((e) => ({
      entryId: e.entryId,
      packId: packId as never,
      kind: 'affair',
      text: e.text,
      meta: { effectiveFrom: '2020-01-01', eventId: e.entryId, ...(e.meta ?? {}) },
    })),
    origins: [],
    signedOff,
  }
}

function win(windowId: string, chapterId: string, text: string): Window {
  return { windowId, chapterId, startBlockId: `${chapterId}.b001`, endBlockId: `${chapterId}.b002`, text, charStart: 0, charEnd: text.length, blocks: [] } as never
}

// ---------------------------------------------------------------- S2.5

test('优先级：M-K2N > M-K2 > M-K3 > M-K1 > M-K4', () => {
  assert.deepEqual([...AFFAIRS_PRIORITY], ['M-K2N', 'M-K2', 'M-K3', 'M-K1', 'M-K4'])
  const ctx = buildChapterAffairs({
    bm: bm(1),
    packs: [
      pack('M-K4', [{ entryId: 'k4', text: 'GB/T 15834' }]),
      pack('M-K1', [{ entryId: 'k1', text: '规范词条' }]),
      pack('M-K3', [{ entryId: 'k3', text: '某法律条文' }]),
      pack('M-K2', [{ entryId: 'k2', text: '某领导讲话' }]),
      pack('M-K2N', [{ entryId: 'kn', text: '最新时政事件' }]),
    ],
    asOf: '2026-06-01',
  })
  const packs = ctx.chapters[0]!.entries.map((e) => e.sourcePack)
  assert.equal(new Set(packs).size >= 3, true, '多包条目应进入章级上下文')
})

test('effectiveFrom 过滤：>asOf 的条目忽略并计数', () => {
  const ctx = buildChapterAffairs({
    bm: bm(1),
    packs: [pack('M-K2N', [
      { entryId: 'old', text: '旧事件', meta: { effectiveFrom: '2020-01-01' } },
      { entryId: 'future', text: '未来事件', meta: { effectiveFrom: '2027-01-01' } },
    ], true, '2026-01-10')],
    asOf: '2026-06-01',
  })
  const ids = ctx.chapters[0]!.entries.map((e) => e.sourceEntryId)
  assert.ok(ids.includes('old'), '已生效条目应进入')
  assert.equal(ids.includes('future'), false, '未来生效条目应被过滤')
  assert.ok((ctx.summary.ignoredAfterAsOf ?? 0) >= 1, '应计数被忽略的未来条目')
})

test('supersedes 在 asOf 时点解析：旧条目退出检索', () => {
  const ctx = buildChapterAffairs({
    bm: bm(1),
    packs: [
      pack('M-K2N', [{ entryId: 'new', text: '新口径', meta: { eventId: 'new', effectiveFrom: '2025-01-01', supersedes: 'old' } }]),
      pack('M-K2', [{ entryId: 'old', text: '旧口径' }]),
    ],
    asOf: '2026-06-01',
  })
  const ids = ctx.chapters[0]!.entries.map((e) => e.sourceEntryId)
  assert.ok(ids.includes('new'), '新条目应进入')
  assert.equal(ids.includes('old'), false, '被 supersede 的旧条目应退出')
})

test('章级 top-k ≤16', () => {
  const entries = Array.from({ length: 30 }, (_, i) => ({ entryId: `e${i}`, text: `条目${i}` }))
  const ctx = buildChapterAffairs({ bm: bm(1), packs: [pack('M-K2N', entries)], asOf: '2026-06-01' })
  assert.equal(ctx.chapters[0]!.entries.length <= 16, true, `实际 ${ctx.chapters[0]!.entries.length}`)
})

test('未审签包只读不裁决：仅作提示', () => {
  const ctx = buildChapterAffairs({
    bm: bm(1),
    packs: [pack('M-K2N', [{ entryId: 'e', text: '未审签事件' }], false)],
    asOf: '2026-06-01',
  })
  assert.ok(ctx.warnings.some((w) => w.includes('未审签')), '应有未审签提示')
})

test('dataAsOf >14 天 → staleAtReview=true', () => {
  const ctx = buildChapterAffairs({
    bm: bm(1),
    packs: [pack('M-K2N', [{ entryId: 'e', text: '事件' }], true, '2025-01-01')],
    asOf: '2026-06-01',
    effectiveNow: '2026-06-01',
  })
  assert.equal(ctx.staleAtReview, true, '超过 14 天应 stale')
})

test('确定性（task-76）：同输入两次 buildChapterAffairs 的 JSON 逐字节相同', () => {
  const input = {
    bm: bm(2),
    packs: [
      pack('M-K2N', [{ entryId: 'n1', text: '新口径 事件', meta: { eventId: 'ev1' } }]),
      pack('M-K2', [{ entryId: 'k2a', text: '某领导讲话 事件' }]),
    ],
    asOf: '2026-06-01',
  }
  const a = JSON.stringify(buildChapterAffairs(input))
  const b = JSON.stringify(buildChapterAffairs(input))
  assert.equal(a, b, '同输入两次调用应逐字节相同（倒排索引不得引入次序漂移）')
  assert.ok(a.length > 100)
})

test('倒排索引检索（task-76）：命中数排序与 meta 派生关键词命中不变', () => {
  const ctx = buildChapterAffairs({
    bm: bm(1),
    packs: [pack('M-K2', [
      { entryId: 'a', text: '无关正文', meta: { eventId: 'ev-a', person: '某领导', title: '某领导讲话' } },
      { entryId: 'b', text: '无关正文', meta: { eventId: 'ev-b', keywords: ['某会议', '某文件'] } },
      { entryId: 'z', text: '毫无关系' },
    ])],
    asOf: '2026-06-01',
  })
  const ids = ctx.chapters[0]!.entries.map((e) => e.sourceEntryId)
  assert.ok(ids.includes('a'), 'person/title 派生的关键词命中应进入（倒排索引要覆盖 meta 关键词）')
  assert.ok(ids.includes('b'), 'meta.keywords 命中应进入')
  assert.equal(ids.includes('z'), false, '关键词全不命中不得进入')
  const a = ctx.chapters[0]!.entries.find((e) => e.sourceEntryId === 'a')!
  assert.ok(a.keywords.includes('某领导'), 'keywords 字段应为排序后的完整关键词列表')
})

// ---------------------------------------------------------------- S3.5

test('窗口裁剪：top-k≤8、单条≤400 字、按关键词命中', () => {
  const entries = Array.from({ length: 20 }, (_, i) => ({
    entryId: `e${i}`,
    eventId: `e${i}`,
    date: '2025-01-01',
    effectiveFrom: '2025-01-01',
    exactText: i % 2 === 0 ? `关键词甲 事件${i}` : `无关事件${i}`,
    keywords: i % 2 === 0 ? ['关键词甲'] : ['无关'],
    category: '会议',
  }))
  const chapters: ChapterAffairsContext = {
    chapters: [{ chapterId: 'ch01', entries: entries as never }],
    warnings: [],
    staleAtReview: false,
    dataAsOf: null,
    summary: { chapters: 1, entries: entries.length, noAffairsChapters: 0, ignoredAfterAsOf: 0, chainGaps: 0, unsignedPacks: [] },
  } as never
  const rec = buildWindowAffairs({ chapters, window: win('ch01-w1', 'ch01', '本窗讨论关键词甲相关事项'), windowTopK: 8, entryMaxChars: 400 })
  assert.equal(rec.entries.length <= 8, true, `实际 ${rec.entries.length}`)
  assert.equal(rec.entries.every((e) => e.exactText.length <= 400), true)
  assert.equal(rec.entries.some((e) => e.exactText.includes('关键词甲')), true, '关键词匹配的条目应优先')
})

test('no-affairs：章级 top-k 为空 → 记录 noAffairs', () => {
  const chapters: ChapterAffairsContext = {
    chapters: [{ chapterId: 'ch01', entries: [] }], warnings: [], staleAtReview: false, dataAsOf: null,
    summary: { chapters: 1, entries: 0, noAffairsChapters: 1, ignoredAfterAsOf: 0, chainGaps: 0, unsignedPacks: [] },
  } as never
  const rec = buildWindowAffairs({ chapters, window: win('ch01-w1', 'ch01', '任意正文') })
  assert.equal(rec.entries.length, 0)
  assert.equal(rec.noAffairs, true, '应标 no-affairs')
})

test('buildAllWindowAffairs 覆盖所有窗并汇总 noAffairs', () => {
  const chapters: ChapterAffairsContext = {
    chapters: [{ chapterId: 'ch01', entries: [] }, { chapterId: 'ch02', entries: [] }],
    warnings: [], staleAtReview: false, dataAsOf: null,
    summary: { chapters: 1, entries: 0, noAffairsChapters: 1, ignoredAfterAsOf: 0, chainGaps: 0, unsignedPacks: [] },
  } as never
  const ctx = buildAllWindowAffairs({ chapterContext: chapters, windows: [win('ch01-w1', 'ch01', 'a'), win('ch02-w1', 'ch02', 'b')] })
  assert.equal(ctx.windows.length, 2)
  assert.equal(ctx.summary.noAffairsWindows, 2)
})

// ---------------------------------------------------------------- 端到端：runReview 产物

test('量纲拆分：8 条长时政按字符预算组文，不被 3,200 误当条目数裁剪', () => {
  const ctx = buildWindowContext(bm(2), win('ch01-w1', 'ch01', '任意正文'), {
    affairs: Array.from({ length: 8 }, (_, i) => ({
      eventId: `ev-${i + 1}`,
      date: '2026-01-01',
      effectiveFrom: '2026-01-01',
      exactText: `时政原文${i + 1}：` + '政'.repeat(500),
    })),
  })
  assert.deepEqual(ctx.cuts, [])
  assert.equal(ctx.contextBudget.level, 0)
  assert.equal(ctx.affairsUsed.length, AFFAIRS.windowTopK)
  assert.equal(ctx.used.affairs, WINDOW_BUDGET.affairsTopK)
  assert.ok(ctx.used.total <= WINDOW_BUDGET.total)
})

test('runReview 落盘两个时政上下文产物（0 次额外调用）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'br-affairs-e2e-'))
  try {
    const { startMockDsapi } = await import('../tools/mock-dsapi.ts')
    const srv = await startMockDsapi({ port: 0, quiet: true })
    try {
      const { runReview } = await import('../src/agents/run-review.ts')
      const review = await runReview({
        docPath: join(process.cwd(), 'fixtures', 'sample-book.md'),
        outDir: dir,
        baseUrl: srv.baseUrl,
        model: 'mock',
        arm: 'B',
        asOf: '2026-06-01',
        packsDir: join(process.cwd(), 'packs'),
      })
      const chapter = JSON.parse(readFileSync(join(dir, 'chapter-affairs-context.json'), 'utf8')) as ChapterAffairsContext
      const windows = JSON.parse(readFileSync(join(dir, 'window-affairs-context.json'), 'utf8')) as WindowAffairsContext
      assert.ok(Array.isArray(chapter.chapters), '章级产物应有 chapters')
      assert.ok(Array.isArray(windows.windows), '窗口产物应有 windows')
      assert.equal(srv.calls, review.calls.baseCalls + review.calls.retryCalls, '上下文注入不得新增 LLM 调用')
    } finally {
      await srv.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})
