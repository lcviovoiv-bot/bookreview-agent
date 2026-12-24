/**
 * tests/recheck.test.ts —— v2.0 §3.5 ③ 返稿增量复核（`bookreview recheck`，R2-02）验收。
 *
 * 覆盖：
 *  - diffChapter / diffBookMaps：未改章、改标题、块数变化、块文本变化、块序变化、返稿新增章、返稿删章；
 *  - planRecheck：incremental 只审改动章 + 未改章豁免；未填 reason → RECHECK_REASON_REQUIRED；
 *    full 全量；scope=chapters 只在给定章内判定；节省比例口径（改动 2/12 章 → 省 ≥ 80%）；
 *  - runRecheck：注入 run 替身 → 只传改动章 id；planOnly（run: null）不执行；
 *    登记 workflow-state（rechecks 累加）；workflow 拒绝（未 export）时不阻断复核；
 *  - 纯函数确定性：同输入两次计划逐字段一致。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { BookBlock, BookMap, RecheckRequest } from '../src/contracts.ts'
import { diffBookMaps, diffChapter, planRecheck, runRecheck } from '../src/agents/recheck.ts'
import { advanceStage, initWorkflowState, loadWorkflowState, markFixDone, saveWorkflowState } from '../src/store/workflow.ts'

const NOW = '2026-12-21T00:00:00.000Z'

// ---------------------------------------------------------------- 夹具

function mkBm(chapters: { id: string; title: string; texts: string[] }[], bookId = 'book-1'): BookMap {
  const blocks: BookBlock[] = []
  const chs = chapters.map((c) => {
    const blockIds: string[] = []
    c.texts.forEach((t, i) => {
      const blockId = `${c.id}.b${String(i + 1).padStart(3, '0')}`
      blockIds.push(blockId)
      blocks.push({ blockId, chapterId: c.id, type: 'paragraph', text: t, bookStart: 0, bookEnd: t.length })
    })
    return { chapterId: c.id, title: c.title, blockIds, charCount: c.texts.join('').length }
  })
  return {
    schemaVersion: 'bookreview/1.7',
    source: 'docx',
    sourcePath: '/tmp/x.docx',
    sourceSha256: 'sha',
    bookId,
    title: '样书',
    chapters: chs,
    blocks,
    notes: [],
  }
}

function twelveChapters(mutate?: (i: number, text: string) => string): BookMap {
  return mkBm(Array.from({ length: 12 }, (_, i) => {
    const id = `ch${String(i + 1).padStart(2, '0')}`
    const base = `第${i + 1}章正文：这一段没有改动。`
    return { id, title: `第${i + 1}章`, texts: [mutate ? mutate(i, base) : base, `${base}第二段。`] }
  }))
}

function withDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'br-recheck-'))
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }))
}

// ---------------------------------------------------------------- diff

test('diffChapter：未改动 / 标题变化 / 块数变化 / 块文本变化 / 块序变化', () => {
  const b = (blockId: string, text: string): BookBlock => ({ blockId, chapterId: 'ch01', type: 'paragraph', text, bookStart: 0, bookEnd: text.length })
  const same = diffChapter({ chapterId: 'ch01', title: '第一章', blockIds: ['a', 'b'] }, { chapterId: 'ch01', title: '第一章', blockIds: ['a', 'b'] }, [b('a', '甲'), b('b', '乙')], [b('a', '甲'), b('b', '乙')])
  assert.equal(same.changed, false)
  assert.equal(same.reason, '未改动')

  const title = diffChapter({ chapterId: 'ch01', title: '第一章', blockIds: ['a'] }, { chapterId: 'ch01', title: '第一章（修订）', blockIds: ['a'] }, [b('a', '甲')], [b('a', '甲')])
  assert.equal(title.changed, true)
  assert.match(title.reason, /标题/)

  const count = diffChapter({ chapterId: 'ch01', title: '第一章', blockIds: ['a'] }, { chapterId: 'ch01', title: '第一章', blockIds: ['a', 'b'] }, [b('a', '甲')], [b('a', '甲'), b('b', '乙')])
  assert.equal(count.changed, true)
  assert.match(count.reason, /块数变化/)

  const text = diffChapter({ chapterId: 'ch01', title: '第一章', blockIds: ['a'] }, { chapterId: 'ch01', title: '第一章', blockIds: ['a'] }, [b('a', '甲')], [b('a', '甲改')])
  assert.equal(text.changed, true)
  assert.match(text.reason, /文本变化/)

  const order = diffChapter({ chapterId: 'ch01', title: '第一章', blockIds: ['a', 'b'] }, { chapterId: 'ch01', title: '第一章', blockIds: ['b', 'a'] }, [b('a', '甲'), b('b', '乙')], [b('b', '乙'), b('a', '甲')])
  assert.equal(order.changed, true)

  const added = diffChapter(undefined, { chapterId: 'ch13', title: '新增章', blockIds: ['x'] }, [], [b('x', '新')])
  assert.equal(added.changed, true)
  assert.equal(added.reason, '返稿新增章')
})

test('diffBookMaps：改动章 / 未改章 / 新增章 / 删除章', () => {
  const old = mkBm([
    { id: 'ch01', title: '第一章', texts: ['甲'] },
    { id: 'ch02', title: '第二章', texts: ['乙'] },
    { id: 'ch03', title: '第三章', texts: ['丙'] },
  ])
  const neu = mkBm([
    { id: 'ch01', title: '第一章', texts: ['甲'] },
    { id: 'ch02', title: '第二章', texts: ['乙（已改）'] },
    { id: 'ch04', title: '第四章', texts: ['丁'] },
  ])
  const d = diffBookMaps(old, neu)
  assert.deepEqual(d.changedChapters, ['ch02', 'ch04'])
  assert.deepEqual(d.unchangedChapters, ['ch01'])
  assert.deepEqual(d.addedChapters, ['ch04'])
  assert.deepEqual(d.removedChapters, ['ch03'])
  // 确定性
  assert.deepEqual(diffBookMaps(old, neu), d)
})

// ---------------------------------------------------------------- plan

test('planRecheck incremental：只审改动章 + 未改章豁免（带理由）；省 ≥ 70%', () => {
  const old = twelveChapters()
  const neu = twelveChapters((i, t) => (i === 2 || i === 6 ? `${t}作者已改。` : t))
  const plan = planRecheck(old, neu, { scope: 'all', mode: 'incremental', reason: '第 3、7 章已按退改清单修改，其余未改' })
  assert.deepEqual(plan.reviewChapterIds, ['ch03', 'ch07'])
  assert.equal(plan.exemptions.length, 10)
  assert.ok(plan.exemptions.every(e => e.reason === '第 3、7 章已按退改清单修改，其余未改'))
  assert.equal(plan.totalChapters, 12)
  // 2/12 章重审 → 省 10/12 ≈ 83.3%（> 70% 目标）
  assert.ok(plan.savedRatio > 0.7, `savedRatio=${plan.savedRatio}`)
  assert.equal(plan.savedRatio, 1 - 2 / 12)
})

test('planRecheck incremental：未改章存在但未填 reason → RECHECK_REASON_REQUIRED', () => {
  const old = twelveChapters()
  const neu = twelveChapters((i, t) => (i === 0 ? `${t}改。` : t))
  assert.throws(() => planRecheck(old, neu, { scope: 'all', mode: 'incremental' }), (e: any) => e.code === 'RECHECK_REASON_REQUIRED')
  assert.throws(() => planRecheck(old, neu, { scope: 'all', mode: 'incremental', reason: '  ' }), (e: any) => e.code === 'RECHECK_REASON_REQUIRED')
  // 全章都改了 → 无豁免 → 不需要 reason
  const allChanged = twelveChapters((_i, t) => `${t}改。`)
  const plan = planRecheck(old, allChanged, { scope: 'all', mode: 'incremental' })
  assert.equal(plan.exemptions.length, 0)
  assert.equal(plan.reviewChapterIds.length, 12)
  assert.equal(plan.savedRatio, 0)
})

test('planRecheck full：全量重审、无豁免、savedRatio=0', () => {
  const old = twelveChapters()
  const plan = planRecheck(old, old, { scope: 'all', mode: 'full' })
  assert.equal(plan.reviewChapterIds.length, 12)
  assert.deepEqual(plan.exemptions, [])
  assert.equal(plan.savedRatio, 0)
  assert.equal(plan.mode, 'full')
})

test('planRecheck scope=chapters：只在给定章内判定；章不存在 → RECHECK_SCOPE_INVALID', () => {
  const old = twelveChapters()
  const neu = twelveChapters((i, t) => (i === 0 || i === 11 ? `${t}改。` : t))
  const plan = planRecheck(old, neu, { scope: 'chapters', mode: 'incremental', chapterIds: ['ch01', 'ch02'], reason: '只返改了前两章' })
  assert.deepEqual(plan.reviewChapterIds, ['ch01'])
  assert.deepEqual(plan.exemptions.map(e => e.chapterId), ['ch02'])
  // scope 外的章既不重审也不豁免（ch12 改了但不在 scope）
  assert.ok(!plan.reviewChapterIds.includes('ch12'))

  assert.throws(
    () => planRecheck(old, neu, { scope: 'chapters', mode: 'full', chapterIds: [] }),
    (e: any) => e.code === 'RECHECK_SCOPE_INVALID',
  )
  assert.throws(
    () => planRecheck(old, neu, { scope: 'chapters', mode: 'full', chapterIds: ['ch99'] }),
    (e: any) => e.code === 'RECHECK_SCOPE_INVALID',
  )
})

test('planRecheck：非法 mode / scope 被拒', () => {
  const bm = twelveChapters()
  assert.throws(() => planRecheck(bm, bm, { scope: 'all', mode: 'partial' as never }), (e: any) => e.code === 'RECHECK_MODE_INVALID')
  assert.throws(() => planRecheck(bm, bm, { scope: 'some' as never, mode: 'full' }), (e: any) => e.code === 'RECHECK_SCOPE_INVALID')
})

// ---------------------------------------------------------------- runRecheck

test('runRecheck：注入 run 替身 → 只把改动章 id 传给审读；豁免清单与节省比例如实产出', async () => {
  await withDir(async (dir) => {
    const old = twelveChapters()
    const neu = twelveChapters((i, t) => (i === 3 ? `${t}改。` : t))
    let seen: Record<string, unknown> | null = null
    const res = await runRecheck({
      oldBm: old, newBm: neu, outDir: dir, docPath: '/tmp/returned.docx',
      request: { scope: 'all', mode: 'incremental', reason: '只改了第 4 章' },
      run: async (o) => { seen = o; return { arm: 'B', bookId: 'book-1' } },
      registerWorkflow: false,
      now: NOW,
    })
    assert.deepEqual(res.reviewChapterIds, ['ch04'])
    assert.equal(res.reviewedChapters, 1)
    assert.equal(res.exemptions.length, 11)
    assert.ok(seen, 'run 应被调用')
    assert.deepEqual((seen as Record<string, unknown>).chapterIds, ['ch04'])
    assert.equal((seen as Record<string, unknown>).docPath, '/tmp/returned.docx')
    assert.equal((seen as Record<string, unknown>).outDir, dir)
    assert.deepEqual(res.runResult, { arm: 'B', bookId: 'book-1' })
    assert.equal(res.bookId, 'book-1')
  })
})

test('runRecheck planOnly（run: null）：只出计划、不执行、不假装审过', async () => {
  await withDir(async (dir) => {
    const old = twelveChapters()
    const neu = twelveChapters((i, t) => (i === 0 ? `${t}改。` : t))
    const res = await runRecheck({
      oldBm: old, newBm: neu, outDir: dir,
      request: { scope: 'all', mode: 'incremental', reason: '只改了第一章' },
      run: null,
      registerWorkflow: false,
      now: NOW,
    })
    assert.equal(res.reviewedChapters, 0)
    assert.equal(res.runResult, null)
    assert.deepEqual(res.reviewChapterIds, ['ch01'])
  })
})

test('runRecheck：无改动章（incremental）→ 不调用 run，豁免全部章', async () => {
  await withDir(async (dir) => {
    const bm = twelveChapters()
    let called = 0
    const res = await runRecheck({
      oldBm: bm, newBm: bm, outDir: dir,
      request: { scope: 'all', mode: 'incremental', reason: '返稿未改任何章节' },
      run: async () => { called += 1; return {} },
      registerWorkflow: false,
      now: NOW,
    })
    assert.equal(called, 0, '无改动章不应触发 LLM 审读')
    assert.equal(res.reviewedChapters, 0)
    assert.equal(res.exemptions.length, 12)
    assert.equal(res.savedRatio, 1)
  })
})

test('runRecheck：登记 workflow-state（rechecks 累加 + reason 留痕）', async () => {
  await withDir(async (dir) => {
    // 先把状态机推进到 export（recheck 的前置）
    let st = advanceStage(initWorkflowState('book-1', NOW), 'review', { now: NOW })
    st = advanceStage(st, 'export', { now: NOW })
    saveWorkflowState(dir, markFixDone(st, NOW))

    const old = twelveChapters()
    const neu = twelveChapters((i, t) => (i === 5 ? `${t}改。` : t))
    const req: RecheckRequest = { scope: 'all', mode: 'incremental', reason: '只改了第 6 章' }
    const res = await runRecheck({ oldBm: old, newBm: neu, outDir: dir, request: req, run: null, now: NOW })
    assert.ok(res.workflow, '应登记 workflow')
    assert.equal(res.workflow!.rechecks.length, 1)
    assert.equal(res.workflow!.rechecks[0]!.reason, '只改了第 6 章')
    assert.equal(res.workflow!.currentStage, 'recheck')

    // 落盘状态与返回值一致；第二次复核累加
    const onDisk = loadWorkflowState(dir)!
    assert.equal(onDisk.rechecks.length, 1)
    const res2 = await runRecheck({ oldBm: old, newBm: neu, outDir: dir, request: { scope: 'all', mode: 'full' }, run: null, now: NOW })
    assert.equal(res2.workflow!.rechecks.length, 2)
    assert.equal(loadWorkflowState(dir)!.rechecks.length, 2)
  })
})

test('runRecheck：workflow 状态机拒绝（未 export 就 recheck）→ 不阻断复核，workflow=null', async () => {
  await withDir(async (dir) => {
    saveWorkflowState(dir, initWorkflowState('book-1', NOW))
    const old = twelveChapters()
    const neu = twelveChapters((i, t) => (i === 0 ? `${t}改。` : t))
    const res = await runRecheck({
      oldBm: old, newBm: neu, outDir: dir,
      request: { scope: 'all', mode: 'incremental', reason: '只改了第一章' },
      run: null, now: NOW,
    })
    assert.equal(res.workflow, null, '状态机拒绝时不登记')
    assert.deepEqual(res.reviewChapterIds, ['ch01'], '复核计划照常产出')
    // 状态文件未被写坏
    assert.equal(loadWorkflowState(dir)!.rechecks.length, 0)
  })
})

test('runRecheck：没有 workflow-state.json（未登记过）→ 不抛，workflow=null', async () => {
  await withDir(async (dir) => {
    const bm = twelveChapters()
    const res = await runRecheck({ oldBm: bm, newBm: bm, outDir: dir, request: { scope: 'all', mode: 'full' }, run: null, now: NOW })
    assert.equal(res.workflow, null)
    assert.equal(res.reviewChapterIds.length, 12)
  })
})
