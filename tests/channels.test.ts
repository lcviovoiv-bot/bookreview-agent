/**
 * tests/channels.test.ts —— v2.0 Phase 1 / task-56：S6 微摘要通道 + ±600 光环验收。
 *
 * 只使用 node:test + node:assert + 仓内类型；不修改 run-review / context / pack / fuse。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import type { BookMap } from '../src/contracts.ts'
import type { Window } from '../src/agents/windows.ts'
import {
  buildBookContext,
  chapterMicroSummary,
  expandWindowHalo,
  registerChannelFtsMatch,
  typedLedgerTextOf,
} from '../src/agents/channels/index.ts'
import type { ChannelContext } from '../src/agents/channels/index.ts'
import {
  createLedger,
  createLedgerV2,
  appendEntries,
  typedLedgerCompleteness,
  typedLedgerCardText,
  saveLedger,
  loadLedger,
} from '../src/structure/ledger.ts'
import type { LedgerStore } from '../src/structure/ledger.ts'
import { buildIndexSqlite, openIndexSqlite } from '../src/pack/index-sqlite.ts'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function longBook(chapters = 4, charsPerChapter = 20000): BookMap {
  const blocks = []
  const chs = []
  let cursor = 0
  for (let ci = 1; ci <= chapters; ci++) {
    const chapterId = `ch${String(ci).padStart(2, '0')}`
    const blockIds: string[] = []
    let charCount = 0
    for (let bi = 1; bi <= 4; bi++) {
      const id = `${chapterId}.b${String(bi).padStart(3, '0')}`
      const tail = `第${ci}章尾标记XYZ${bi}`
      const text = `${id}-` + '文'.repeat(Math.max(0, charsPerChapter / 4 - tail.length - 8)) + tail
      blocks.push({ blockId: id, chapterId, type: 'paragraph' as const, text, bookStart: cursor, bookEnd: cursor + text.length })
      cursor += text.length
      charCount += text.length
      blockIds.push(id)
    }
    chs.push({ chapterId, title: `第${ci}章`, blockIds, charCount })
  }
  return {
    schemaVersion: '1', source: 'md', sourcePath: 'long.md', sourceSha256: '0'.repeat(64),
    bookId: 'longbook', title: '长书', chapters: chs, blocks, notes: [],
  }
}

function ctxOf(bm: BookMap): ChannelContext {
  const chapterCards: Record<string, { chapterId: string; title: string; summary: string; keyClaims: string[] }> = {}
  for (const c of bm.chapters) chapterCards[c.chapterId] = { chapterId: c.chapterId, title: c.title, summary: `${c.title}摘要`, keyClaims: [`${c.title}要点`] }
  return { bookCard: { title: bm.title }, chapterCards, ledger: createLedger() }
}

test('S6 微摘要：长书 >60000 字，maxChars=0 不再静默截断，100% 章节进入上下文', () => {
  const bm = longBook(4, 20000)
  assert.ok(bm.blocks.reduce((a, b) => a + b.text.length, 0) > 60000)
  const ctx = ctxOf(bm)
  const text = buildBookContext(bm, ctx, 0)
  assert.match(text, /全书微摘要/)
  assert.ok(!text.includes('…（截断）'))
  for (const c of bm.chapters) {
    assert.ok(text.includes(`### ${c.chapterId} ${c.title}`), `章节未覆盖: ${c.chapterId}`)
    assert.ok(text.includes(`${c.title}摘要`), `章卡摘要未覆盖: ${c.chapterId}`)
    assert.ok(text.includes(chapterMicroSummary(bm, ctx, c.chapterId).split('\n').at(-1)!.slice(0, 12)))
  }
  // 默认预算 32k
  assert.ok(text.length <= 32000 + 200, `text=${text.length}`)
  // 显式 microSummaryChars
  const tiny = buildBookContext(bm, ctx, 0, { microSummaryChars: 4000 })
  assert.ok(tiny.length <= 4200)
  for (const c of bm.chapters) assert.ok(tiny.includes(`### ${c.chapterId}`))
})

test('S6 微摘要取正文：chapterMicroSummary 跳过 heading 块，章内正文进入微摘要（latechapter 0/16 根因）', () => {
  // 最小 BookMap：每章 1 个 heading 块（标题）+ 2 个 paragraph 正文块
  const bm: any = {
    bookId: 'micro-body',
    title: '微摘要样书',
    chapters: [
      { chapterId: 'ch01', title: '第一章 绪论', blockIds: ['ch01.b001', 'ch01.b002', 'ch01.b003'], charCount: 300 },
      { chapterId: 'ch02', title: '第二章 尾章', blockIds: ['ch02.b001', 'ch02.b002'], charCount: 200 },
    ],
    blocks: [
      { blockId: 'ch01.b001', type: 'heading', text: '第一章 绪论' },
      { blockId: 'ch01.b002', type: 'paragraph', text: '本章称普查共登记地方文献96000件。' },
      { blockId: 'ch01.b003', type: 'paragraph', text: '第二段正文，说明普查范围。' },
      { blockId: 'ch02.b001', type: 'heading', text: '第二章 尾章' },
      { blockId: 'ch02.b002', type: 'paragraph', text: '尾章正文：项目组共有成员63人。' },
    ],
  }
  const ctx: any = { bookCard: null, chapterCards: {}, ledger: undefined, mechanicalFindings: [] }
  const s1 = chapterMicroSummary(bm, ctx, 'ch01')
  assert.ok(s1.includes('96000'), '微摘要必须含章内正文（不只是标题块）')
  assert.ok(!/^标题：第一章 绪论$/.test(s1.split('\n').at(-1) ?? ''), '章首行不应是标题块本身')
  const s2 = chapterMicroSummary(bm, ctx, 'ch02')
  assert.ok(s2.includes('项目组共有成员63人'), '第二章正文也进微摘要')
  // buildBookContext(maxChars=0) 全书微摘要里同样含正文
  const text = buildBookContext(bm, ctx, 0)
  assert.ok(text.includes('96000'), '默认 32k 微摘要上下文含 ch01 正文')
  assert.ok(text.includes('项目组共有成员63人'), '默认 32k 微摘要上下文含 ch02 正文')
  // 只有标题的短章：回退到首个非空块，不返回空
  const bmOnlyTitle: any = {
    bookId: 'micro-only', title: '只有标题',
    chapters: [{ chapterId: 'ch01', title: '第一章 独章', blockIds: ['ch01.b001'], charCount: 8 }],
    blocks: [{ blockId: 'ch01.b001', type: 'heading', text: '第一章 独章' }],
  }
  assert.ok(chapterMicroSummary(bmOnlyTitle, ctx, 'ch01').length > 0, '只有标题的章仍有标题行，不返回空')
})

test('S6 大上下文：显式 maxBookChars number 直读全书原文，尾部块不再丢失', () => {
  const bm = longBook(3, 20000)
  const ctx = ctxOf(bm)
  const text = buildBookContext(bm, ctx, 300000)
  assert.ok(!text.includes('全书微摘要'))
  assert.match(text, /大上下文完整直读/)
  for (const b of bm.blocks) {
    assert.ok(text.includes(b.text), `原文块缺失: ${b.blockId}`)
  }
})

test('S6 FTS：注入 ftsMatch 后按通道关键词调回关联原块（每章 top-k）', () => {
  const bm = longBook(2, 12000)
  const ctx = ctxOf(bm)
  registerChannelFtsMatch((_db, q) => (q.includes('表格') ? ['ch02.b004'] : []))
  const text = buildBookContext(bm, ctx, 0, {
    ftsDb: {} as never,
    channel: 'C9',
    ftsTopKPerChapter: 1,
  } as never)
  assert.match(text, /关联原块（FTS）/)
  assert.ok(text.includes('〔ch02.b004〕'))
  assert.ok(text.includes('文'.repeat(20)))
  registerChannelFtsMatch(null)
})

test('S6 FTS 默认路径：真实 index.sqlite 命中 blockId 原块（无需注入）', () => {
  const bm = longBook(2, 12000)
  const ctx = ctxOf(bm)
  const target = bm.blocks.find((b) => b.blockId === 'ch02.b004')!
  const db = openIndexSqlite(buildIndexSqlite([
    { entryId: target.blockId, packId: 'test', kind: 'definition', text: '表格 图 公式 变量', meta: {} },
  ]))
  try {
    const text = buildBookContext(bm, ctx, 0, { ftsDb: db, channel: 'C9', ftsTopKPerChapter: 1 } as never)
    assert.match(text, /关联原块（FTS）/)
    assert.ok(text.includes('〔ch02.b004〕'))
  } finally {
    db.close()
  }
})

test('typedLedgerTextOf：四本强类型台账带标签输出，旧三本 ledger 时为空', () => {
  const legacy = createLedger()
  assert.equal(typedLedgerTextOf(legacy), '')
  const l = createLedgerV2()
  appendEntries(l, 'S4', { entityTimeline: [{ claimId: 'e1', kind: 'mechanical', text: '张三 2020 任教授', chapterId: 'ch01' }] })
  const text = typedLedgerTextOf(l)
  assert.match(text, /entityTimeline/)
  assert.match(text, /实体年表/)
  assert.match(text, /张三 2020 任教授/)
  assert.equal(l.terms.length, 0, '旧三本仍为空，不与四本混淆')
  assert.equal(l.metricTable.length, 0)
})

test('expandWindowHalo：前后各 ±600 字，带 blockId，确定性，不跨章', () => {
  const bm = longBook(2, 4000)
  const win: Window = {
    windowId: 'ch01-w02', chapterId: 'ch01', index: 2, blockIds: ['ch01.b002'], charCount: 100,
    text: '窗'.repeat(100), startOffsetInChapter: 1001, segments: [],
  }
  const halo = expandWindowHalo(bm, win, 600)
  assert.ok(halo.before.length > 0 && halo.after.length > 0)
  for (const h of [...halo.before, ...halo.after]) {
    assert.ok(h.blockId.startsWith('ch01.'), `跨章: ${h.blockId}`)
    assert.ok(h.text.length <= 600)
  }
  assert.deepEqual(expandWindowHalo(bm, win, 600), halo)
  assert.deepEqual(expandWindowHalo(bm, win, 0), { before: [], after: [] })
})
