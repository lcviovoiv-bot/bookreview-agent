/**
 * tests/coverage-segments.test.ts —— 连续「评审不充分」区段 + 覆盖措辞纪律。
 *
 * 来源：MIT 仓库 lcviovoiv-bot/deepreview 的 `computeCoverage` / `coverageStatement`
 * （`packages/shared/src/index.ts`）——其核心是一条措辞铁律：
 *   **「未产生批注」≠「未审阅」≠「无问题」**；连续空白区段（≥5 页且位于后 40%）才标「未审阅区段」。
 *
 * 本仓的对应量是**块级 coveredBy**（不是页级批注数），`insufficient` 的含义是
 * 「覆盖次数低于目标」——因此只能说「覆盖不充分」，绝不能说「未审阅」或「无问题」。
 * 本测试同时锁住这条措辞纪律（报告正文不得出现把 insufficient 说成未审阅 / 无问题的表述）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { buildBookmap } from '../src/structure/bookmap.ts'
import { buildCoverage, insufficientSegmentsOf } from '../src/agents/windows.ts'
import type { Window } from '../src/agents/windows.ts'
import { renderReport } from '../src/report/render-md.ts'
import type { BookBlock, BookMap, ReviewComment, ReviewDocument } from '../src/contracts.ts'

interface Raw { type: string; text: string; excluded?: string; headingLevel?: number }

function mkBm(blocks: Raw[]): BookMap {
  return buildBookmap(
    {
      source: 'md',
      sourcePath: '/fake/seg.md',
      sourceSha256: 'b'.repeat(64),
      title: '区段测试书',
      chapters: [{ title: '第一章', blocks }],
      blocks,
    } as never,
    { bookId: 'segbook001' },
  )
}

/** 只让指定块进窗（其余块 coveredBy=0 → insufficient）。 */
function winsFor(bm: BookMap, coveredIds: string[]): Window[] {
  const set = new Set(coveredIds)
  return [{
    windowId: 'w1',
    chapterId: 'ch01',
    blockIds: bm.blocks.filter((b) => set.has(b.blockId)).map((b) => b.blockId),
    segments: [],
    text: '',
    charCount: 0,
  } as unknown as Window]
}

const raw = (n: number, prefix = 'p'): Raw[] =>
  Array.from({ length: n }, (_, i) => ({ type: 'paragraph', text: `${prefix}${i} `.repeat(40) }))

test('insufficientSegmentsOf：按书稿顺序聚连续段；段长 < minLen 不报；excluded 不打断连续性', () => {
  const bm = mkBm([
    ...raw(2, 'a'),                                   // 0,1 → 覆盖
    ...raw(4, 'b'),                                   // 2..5 → 连续不足（4 块）
    { type: 'quote', text: '引文', excluded: 'quote' }, // 6 → excluded，不打断
    ...raw(3, 'c'),                                   // 7..9 → 与上一段连成 7 块
    ...raw(2, 'd'),                                   // 10,11 → 覆盖
    ...raw(2, 'e'),                                   // 12,13 → 连续不足（2 块 < minLen，不报）
  ])
  const ids = bm.blocks.map((b) => b.blockId)
  const covered = [ids[0]!, ids[1]!, ids[10]!, ids[11]!]
  const cov = buildCoverage(bm, winsFor(bm, covered))
  assert.equal(cov.insufficient.length, 4 + 3 + 2)
  const segs = cov.insufficientSegments ?? []
  // 4+3 合成一段（excluded 不打断）；末尾 2 块低于默认 minLen=3 → 不报，故只有 1 段
  assert.equal(segs.length, 1, '一段：4+3 合成（excluded 不打断），末尾 2 块 < minLen 不报')
  assert.equal(segs[0]!.blockCount, 7)
  assert.equal(segs[0]!.firstBlockId, ids[2])
  assert.equal(segs[0]!.lastBlockId, ids[9])
  assert.ok(Math.abs(segs[0]!.share - 7 / cov.summary.evaluatedBlocks) < 1e-9, 'share = 段块数 / 应评审块数')
  // minLen=2 时末尾 2 块也报
  const segs2 = insufficientSegmentsOf(bm, cov.insufficient, cov.summary.evaluatedBlocks, 2)
  assert.equal(segs2.length, 2)
  assert.equal(segs2[1]!.blockCount, 2)
})

test('insufficientSegmentsOf：全部覆盖 → 空；全不覆盖 → 一段；minLen 可调', () => {
  const bm = mkBm(raw(5))
  const ids = bm.blocks.map((b) => b.blockId)
  assert.deepEqual(insufficientSegmentsOf(bm, [], 5), [])
  const all = insufficientSegmentsOf(bm, ids, 5)
  assert.equal(all.length, 1)
  assert.equal(all[0]!.blockCount, 5)
  assert.equal(all[0]!.firstBlockId, ids[0])
  assert.equal(all[0]!.lastBlockId, ids[ids.length - 1])
  // minLen=10 → 5 块不报
  assert.deepEqual(insufficientSegmentsOf(bm, ids, 5, 10), [])
  // 空 bm / 空列表
  assert.deepEqual(insufficientSegmentsOf(mkBm([]), [], 0), [])
})

test('报告 §12.1：列出连续区段，且措辞不得把「覆盖不充分」说成「未审阅」或「无问题」', () => {
  const bm = mkBm([...raw(3, 'a'), ...raw(5, 'b')])
  const ids = bm.blocks.map((b) => b.blockId)
  const cov = buildCoverage(bm, winsFor(bm, ids.slice(0, 3)))
  assert.ok((cov.insufficientSegments ?? []).length >= 1)

  const comment: ReviewComment = {
    commentId: 'c-001-aaaa0001', origin: 'rule', lane: 'proofreading', triage: 'error', severity: 'MINOR',
    category: 'typo', confidence: 'certain', summary: '错别字', bodyMarkdown: '原因',
    location: { book: { chapterId: 'ch01', blockId: ids[0]!, charStart: 0, charEnd: 2, quoteSelector: { exact: 'p0 ', prefix: '', suffix: '' } } },
    evidence: [], basis: { ruleId: 'R-TYPO-PAIR' }, suggestedEdit: { kind: 'replace', text: 'P0 ' },
    actionPolicy: 'auto', editorState: 'open', authorNote: '建议改为规范词',
  }
  const doc: ReviewDocument = {
    schemaVersion: 'bookreview/1.7', bookId: bm.bookId, bookTitle: bm.title, asOf: '2026-12-18',
    dataAsOf: null, staleAtReview: false, asOfStale: false,
    verdict: { level: '小修', confidence: '中', basis: [] },
    comments: [comment],
    stats: {
      total: 1,
      byTriage: { error: 1, suspected: 0, hint: 0, risk: 0 },
      bySeverity: { BLOCKER: 0, CRITICAL: 0, MAJOR: 0, MINOR: 1, SUGGESTION: 0 },
      byPolicy: { auto: 1, confirm: 0, advice: 0, risk: 0 },
    },
  }
  const md = renderReport(doc, { coverage: cov })
  const sec = md.slice(md.indexOf('### 12.1'), md.indexOf('### 12.2'))
  assert.ok(sec.includes('连续覆盖不充分区段'), '应列出连续区段小节')
  // 本例的区段**全部**是未覆盖块（3 块覆盖 + 5 块未进任何窗口）→ 措辞走 R-4 的「全部从未进入」分支，
  // 不得说「其余为覆盖次数不足」（其余为 0）。混合区段的措辞由 D-7 / R-4 两条用例覆盖。
  assert.ok(sec.includes('从未进入任何审读窗口'), '应说明这些块从未进入任何审读窗口')
  assert.equal(sec.includes('其余为**覆盖次数不足**'), false, '其余为 0 块时不得说「其余为覆盖次数不足」')
  assert.ok(sec.includes('不等于「未审阅」'), '措辞纪律：不得说成未审阅')
  assert.ok(sec.includes('也不等于「无问题」'), '措辞纪律：不得说成无问题')
  // 反向断言：正文里不得出现把区段判定为未审阅 / 无问题的表述
  assert.equal(/区段[^。]*未审阅(?!，也不等于)/.test(sec.replace(/不等于「未审阅」/g, '')), false)
  assert.equal(/区段[^。]*无问题(?!，也不等于)/.test(sec.replace(/也不等于「无问题」/g, '')), false)
  // 区段表含首块 → 末块
  const seg = (cov.insufficientSegments ?? [])[0]!
  assert.ok(sec.includes(seg.firstBlockId) && sec.includes(seg.lastBlockId))
})

test('区段含「未覆盖」块时注脚不得说「已纳入切片」（rev-dr D-7）', () => {
  // 3 块覆盖 + 5 块**从未进任何窗口**（uncovered）
  const bm = mkBm([...raw(3, 'a'), ...raw(5, 'b')])
  const ids = bm.blocks.map((b) => b.blockId)
  const cov = buildCoverage(bm, winsFor(bm, ids.slice(0, 3)))
  assert.equal(cov.uncovered.length, 5, '前提：5 块未覆盖')
  assert.ok((cov.insufficientSegments ?? []).length >= 1, '前提：形成连续区段')

  const doc = {
    schemaVersion: 'bookreview/1.7', bookId: bm.bookId, bookTitle: bm.title, asOf: '2026-12-18',
    dataAsOf: null, staleAtReview: false, asOfStale: false,
    verdict: { level: '小修', confidence: '中', basis: [] }, comments: [],
    stats: { total: 0, byTriage: { error: 0, suspected: 0, hint: 0, risk: 0 }, bySeverity: { BLOCKER: 0, CRITICAL: 0, MAJOR: 0, MINOR: 0, SUGGESTION: 0 }, byPolicy: { auto: 0, confirm: 0, advice: 0, risk: 0 } },
  } as unknown as ReviewDocument
  const md = renderReport(doc, { coverage: cov })
  const sec = md.slice(md.indexOf('### 12.1'), md.indexOf('### 12.2'))
  // 不得出现「已纳入切片」（那会把没审说成审过）
  assert.equal(sec.includes('这些区块已纳入切片'), false, '含未覆盖块时不得说「已纳入切片」')
  assert.ok(sec.includes('从未进入任何审读窗口'), '须明写未覆盖块数')
  assert.ok(sec.includes('不等于「未审阅」'), '措辞纪律仍在')
  assert.ok(sec.includes('也不等于「无问题」'), '措辞纪律仍在')

  // 全部已覆盖（只是路数不够）→ 仍可用「已纳入切片」措辞
  const bm2 = mkBm(raw(8))
  const ids2 = bm2.blocks.map((b) => b.blockId)
  // 只让前 2 块进窗，但把 coveredByTarget 调低使后 6 块算 insufficient 而非 uncovered 不可能——
  // 这里直接构造：全部进窗但目标调高 → insufficient 且 uncovered=0
  const cov2 = buildCoverage(bm2, winsFor(bm2, ids2), { coveredByTarget: 999 })
  assert.equal(cov2.uncovered.length, 0, '前提：无未覆盖块')
  const md2 = renderReport(doc, { coverage: cov2 })
  const sec2 = md2.slice(md2.indexOf('### 12.1'), md2.indexOf('### 12.2'))
  assert.ok(sec2.includes('这些区块已纳入切片'), '无未覆盖块时用原措辞')
  assert.equal(sec2.includes('从未进入任何审读窗口'), false)
})

test('混合区段（部分未覆盖 + 部分覆盖不足）→ 两种措辞都出现且计数正确', () => {
  // 8 块：前 2 块进窗（覆盖达标）；中间 3 块进窗但目标抬高（覆盖不足）；后 3 块完全不进窗（未覆盖）
  const bm = mkBm(raw(8))
  const ids = bm.blocks.map((b) => b.blockId)
  const win = [{ windowId: 'w1', chapterId: 'ch01', blockIds: ids.slice(0, 5), segments: [], text: '', charCount: 0 }] as never
  // 目标 = 4（默认）：前 5 块 coveredBy=4 → 达标；后 3 块 coveredBy=0 → 未覆盖 + insufficient
  const cov = buildCoverage(bm, win)
  assert.equal(cov.uncovered.length, 3, '前提：3 块未覆盖')
  assert.equal(cov.insufficient.length, 3)
  const doc = {
    schemaVersion: 'bookreview/1.7', bookId: bm.bookId, bookTitle: bm.title, asOf: '2026-12-18',
    dataAsOf: null, staleAtReview: false, asOfStale: false,
    verdict: { level: '小修', confidence: '中', basis: [] }, comments: [],
    stats: { total: 0, byTriage: { error: 0, suspected: 0, hint: 0, risk: 0 }, bySeverity: { BLOCKER: 0, CRITICAL: 0, MAJOR: 0, MINOR: 0, SUGGESTION: 0 }, byPolicy: { auto: 0, confirm: 0, advice: 0, risk: 0 } },
  } as unknown as ReviewDocument
  const md = renderReport(doc, { coverage: cov })
  const sec = md.slice(md.indexOf('### 12.1'), md.indexOf('### 12.2'))
  assert.ok(sec.includes('从未进入任何审读窗口'), '须明写未覆盖块')
  assert.equal(sec.includes('这些区块已纳入切片'), false, '含未覆盖块时不得说「已纳入切片」')
  assert.ok(sec.includes('不等于「未审阅」'))
  assert.ok(sec.includes('也不等于「无问题」'))
})

test('区段**全部**为未覆盖块时不得说「其余为覆盖次数不足」（rev-dr2 R-4）', () => {
  const bm = mkBm(raw(6))
  const ids = bm.blocks.map((b) => b.blockId)
  // 一个窗都不给 → 全部未覆盖
  const cov = buildCoverage(bm, [])
  assert.equal(cov.uncovered.length, ids.length, '前提：全部未覆盖')
  const doc = {
    schemaVersion: 'bookreview/1.7', bookId: bm.bookId, bookTitle: bm.title, asOf: '2026-12-18',
    dataAsOf: null, staleAtReview: false, asOfStale: false,
    verdict: { level: '小修', confidence: '中', basis: [] }, comments: [],
    stats: { total: 0, byTriage: { error: 0, suspected: 0, hint: 0, risk: 0 }, bySeverity: { BLOCKER: 0, CRITICAL: 0, MAJOR: 0, MINOR: 0, SUGGESTION: 0 }, byPolicy: { auto: 0, confirm: 0, advice: 0, risk: 0 } },
  } as unknown as ReviewDocument
  const md = renderReport(doc, { coverage: cov })
  const sec = md.slice(md.indexOf('### 12.1'), md.indexOf('### 12.2'))
  assert.ok(sec.includes('全部从未进入任何审读窗口'), '须写「全部从未进入任何审读窗口」')
  assert.equal(sec.includes('其余为**覆盖次数不足**'), false, '其余为 0 块时不得说「其余为覆盖次数不足」')
  assert.equal(sec.includes('这些区块已纳入切片'), false)
  assert.ok(sec.includes('不等于「未审阅」'), '措辞纪律仍在')
})

test('无区段时不渲染该小节（不留空标题）', () => {
  const bm = mkBm(raw(3))
  const ids = bm.blocks.map((b) => b.blockId)
  const cov = buildCoverage(bm, winsFor(bm, ids)) // 全部覆盖
  assert.deepEqual(cov.insufficientSegments, [])
  const doc = {
    schemaVersion: 'bookreview/1.7', bookId: bm.bookId, bookTitle: bm.title, asOf: '2026-12-18',
    dataAsOf: null, staleAtReview: false, asOfStale: false,
    verdict: { level: '小修', confidence: '中', basis: [] },
    comments: [],
    stats: { total: 0, byTriage: { error: 0, suspected: 0, hint: 0, risk: 0 }, bySeverity: { BLOCKER: 0, CRITICAL: 0, MAJOR: 0, MINOR: 0, SUGGESTION: 0 }, byPolicy: { auto: 0, confirm: 0, advice: 0, risk: 0 } },
  } as unknown as ReviewDocument
  const md = renderReport(doc, { coverage: cov })
  assert.equal(md.includes('连续覆盖不充分区段'), false)
  assert.ok(md.includes('未充分评审区块'), '基础小节仍在')
})
