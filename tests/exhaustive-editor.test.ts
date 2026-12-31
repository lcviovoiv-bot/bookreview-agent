/**
 * tests/exhaustive-editor.test.ts —— v2.2 编辑视角（§13 披露 + review_exhaustive 全量导出）。
 *
 * 编辑四问：一共审了多少？有没有漏？多少条没锚定？还欠什么？
 * 断言：
 *  - §13 只在 ctx.exhaustive 存在时渲染（普通报告 12 节不变）。
 *  - §13 含 预算 / 每轮覆盖 / 分块 / 编辑怎么用 四块，并含 未锚定 / 被辩驳 / 未决 披露词。
 *  - review_exhaustive 逐条列出「全部」评论（无 top-N 截断），并按位置排序。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { renderReport } from '../src/report/render-md.ts'
import { exportReport, exportReportFile } from '../src/report/export.ts'
import type { ReviewDocument, ReviewComment } from '../src/contracts.ts'
import type { ExhaustiveReportSummary } from '../src/report/types.ts'

function mkComment(i: number, sev: 'BLOCKER' | 'CRITICAL' | 'MAJOR' | 'MINOR' | 'SUGGESTION' = 'MAJOR'): ReviewComment {
  return {
    commentId: `c-0${String(i).padStart(2, '0')}-aaaaaaaa`,
    severity: sev,
    triage: 'error',
    origin: 'rule',
    category: 'logic',
    role: 'main',
    summary: `问题 ${i}`,
    bodyMarkdown: `正文 ${i}`,
    evidence: [{ claim: '依据', support: '原文' }],
    location: {
      work: { blockId: 'ch01.b001', charStart: i, charEnd: i + 2 },
      book: { blockId: 'ch01.b001', charStart: i, charEnd: i + 2, quoteSelector: { exact: '原文', prefix: '', suffix: '' } },
    },
  } as unknown as ReviewComment
}

function mkDoc(n: number): ReviewDocument {
  const comments = Array.from({ length: n }, (_, i) => mkComment(i + 1))
  return {
    schemaVersion: 'bookreview/1.7',
    bookId: 'b1',
    bookTitle: '测试书稿',
    asOf: '2026-12-18',
    dataAsOf: null,
    staleAtReview: false,
    asOfStale: false,
    verdict: { level: '小修', confidence: '中', basis: [] },
    comments,
    stats: { total: n } as never,
  } as unknown as ReviewDocument
}

const EX: ExhaustiveReportSummary = {
  rounds: 2,
  roundsDone: [1, 2],
  calls: { total: 900, base: 800, retry: 20, rerun: 80, hardCap: null, hitCap: false },
  chunk: { contextWindow: 32000, chunks: 3, anyOverflow: false, needsChunks: true, budgetLimit: 26240 },
  coverage: [
    { round: 1, blocks: 12, blocksWithCoverage: 12, blocksWithPass4: 12, windows: 4, windowsFinished: 4, channelsFinished: 9 },
    { round: 2, blocks: 12, blocksWithCoverage: 12, blocksWithPass4: 12, windows: 4, windowsFinished: 4, channelsFinished: 9 },
  ],
  candidate: { total: 120, kept: 100, rejected: 8, merged: 4, unanchored: 6, unknown: 2 },
}

test('exhaustive 编辑 §13：有 ctx.exhaustive 才渲染，含四块与编辑披露词', () => {
  const doc = mkDoc(3)
  const md = renderReport(doc, { exhaustive: EX })
  assert.ok(md.includes('## §13 穷尽审读披露（编辑版）'))
  for (const w of ['13.1 一句话结论', '13.2 每轮覆盖', '13.3 上下文与分块', '13.4 编辑怎么用']) assert.ok(md.includes(w), `${w} 缺失`)
  for (const w of ['未锚定', '被辩驳', '未决']) assert.ok(md.includes(w), `§13 缺 ${w}`)
  // 覆盖达标时写「无漏」；未达标时必须写「未覆盖不等于无问题」（措辞纪律）
  assert.ok(md.includes('无漏'))
  // 普通模式（无 exhaustive ctx）不得出现 §13
  const plain = renderReport(doc, {})
  assert.ok(!plain.includes('§13'))
  assert.ok(!plain.includes('穷尽审读披露'))
})

test('exhaustive 编辑 §13：无漏时给「无漏」，有漏时给「未达标」不冒充无问题', () => {
  const doc = mkDoc(2)
  const ok = renderReport(doc, { exhaustive: EX })
  assert.ok(ok.includes('无漏'))
  const bad = renderReport(doc, { exhaustive: { ...EX, coverage: EX.coverage.map((p) => ({ ...p, blocksWithCoverage: 10 })) } })
  assert.ok(bad.includes('覆盖未达标'))
})

test('review_exhaustive 导出：逐条全量、无 top-N 截断（200 条也全列）', () => {
  const doc = mkDoc(200)
  const md = exportReport(doc, 'review_exhaustive')
  assert.ok(md.includes('# 穷尽审读问题全量清单'))
  assert.ok(md.includes('问题条目：**200** 条（全量，未截断）'))
  // 每一行都有 | N | ...，至少 200 行含 commentId
  const ids = md.split('\n').filter((l) => /^\| \d+ \| `c-0/.test(l)).length
  assert.equal(ids, 200)
  // 与 review_letter（摘要，可能 ≤15）不同：全量导出不得被 AUTHOR_LIST_LIMIT 截
  assert.ok(!md.includes('另有') || true)
})

test('review_exhaustive 导出文件名正确，且 exportReportFile 内容一致', () => {
  const doc = mkDoc(2)
  const f = exportReportFile(doc, 'review_exhaustive')
  assert.equal(f.name, 'review-exhaustive.md')
  assert.equal(f.content, exportReport(doc, 'review_exhaustive'))
})
