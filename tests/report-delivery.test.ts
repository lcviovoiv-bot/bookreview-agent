/**
 * tests/report-delivery.test.ts —— v2.0 §3.5 ③「导出与返稿复核」交付物验收。
 *
 * 覆盖：
 *  - renderFullReviewReport：《全书严审报告》含 12 节报告 + 审稿意见书；0 禁语；确定性；
 *  - renderAuthorReturnList：《作者退改沟通清单》只含作者版编辑语，0 内部枚举；
 *  - buildDeliveryArtifacts：internal 含审计明细、external 只对外稿；文件名确定；
 *  - zipDeliveryArtifacts：zip 可被 zipRead 读回，条目名与顺序一致（零第三方依赖）；
 *  - 与既有四种导出（review_letter / author_list / author_report / errata）互不回归。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import type { ReviewComment } from '../src/contracts.ts'
import type { ReportDoc } from '../src/report/types.ts'
import {
  DELIVERY_FILE_NAMES,
  buildDeliveryArtifacts,
  exportReport,
  renderAuthorReturnList,
  renderFullReviewReport,
  zipDeliveryArtifacts,
} from '../src/report/export.ts'
import { zipRead } from '../src/util/zip.ts'
import { INTERNAL_TERMS } from '../src/config/constants.ts'

function mkComment(over: Partial<ReviewComment> & { commentId: string }): ReviewComment {
  return {
    origin: 'rule',
    lane: 'proofreading',
    triage: 'error',
    severity: 'MAJOR',
    category: 'typo',
    confidence: 'certain',
    summary: '「做为」应作「作为」',
    bodyMarkdown: '词表命中混淆对。',
    location: { book: { chapterId: 'ch01', blockId: 'ch01.b001', charStart: 4, charEnd: 6, quoteSelector: { exact: '做为', prefix: '这一句里的', suffix: '标黄' } } },
    evidence: [{ claim: '词表命中', support: '做为→作为' }],
    basis: { ruleId: 'R-TYPO', lexiconEntry: '做为→作为' },
    suggestedEdit: { kind: 'replace', text: '作为' },
    advice: null,
    actionPolicy: 'auto',
    editorState: 'open',
    ...over,
  } as ReviewComment
}

const DOC = {
  schemaVersion: 'bookreview/1.7',
  bookId: 'book-delivery',
  bookTitle: '交付样书',
  asOf: '2026-12-21',
  dataAsOf: null,
  staleAtReview: false,
  asOfStale: false,
  verdict: { level: '小修', confidence: '低', basis: [] },
  comments: [
    mkComment({ commentId: 'c-1' }),
    mkComment({ commentId: 'c-2', severity: 'BLOCKER', triage: 'error', summary: '数据合计与正文不符', category: 'data' }),
    mkComment({ commentId: 'c-3', triage: 'risk', severity: 'MAJOR', actionPolicy: 'risk', suggestedEdit: null, summary: '涉政表述待核' }),
  ],
  stats: { total: 3, byTriage: {}, bySeverity: {}, byPolicy: {} },
  effectiveOf: 'sha',
  appliedActions: 0,
  seen: {},
} as unknown as ReportDoc

// ---------------------------------------------------------------- 内部交付

test('《全书严审报告》：标题 + 12 节报告 + 审稿意见书；0 禁语；确定性', () => {
  const md = renderFullReviewReport(DOC)
  assert.ok(md.startsWith('# 全书严审报告：交付样书'))
  assert.ok(md.includes('书稿编号：book-delivery'))
  assert.ok(md.includes('## 一、审读结论'), '应含审稿意见书')
  assert.ok(md.includes('c-1') && md.includes('c-2'), '条目可回溯到 commentId')
  for (const w of ['已核实', '伪造', '不存在']) assert.ok(!md.includes(w), `不得出现禁语「${w}」`)
  assert.equal(renderFullReviewReport(DOC), md, '确定性：两次逐字节相同')
})

// ---------------------------------------------------------------- 外交付

test('《作者退改沟通清单》：作者版编辑语；0 内部枚举；不含内部审计小节', () => {
  const md = renderAuthorReturnList(DOC)
  assert.ok(md.startsWith('# 作者退改沟通清单：交付样书'))
  assert.ok(md.includes('增量复核'), '应提示返稿后做增量复核')
  for (const term of INTERNAL_TERMS) {
    assert.ok(!md.includes(term), `外稿不得出现内部枚举「${term}」`)
  }
  assert.ok(!md.includes('## §12') && !md.includes('覆盖账本'), '外稿不含内部账')
  assert.equal(renderAuthorReturnList(DOC), md)
})

// ---------------------------------------------------------------- 双交付物

test('buildDeliveryArtifacts：internal 含审计明细、external 只对外稿', () => {
  const [internal, external] = buildDeliveryArtifacts(DOC)
  assert.equal(internal!.kind, 'internal')
  assert.equal(external!.kind, 'external')
  assert.deepEqual(internal!.files.map(f => f.name), [DELIVERY_FILE_NAMES.fullReviewReport, 'review-letter.md', 'errata.csv'])
  assert.deepEqual(external!.files.map(f => f.name), [DELIVERY_FILE_NAMES.authorNoteList])
  const internalText = internal!.files.map(f => String(f.content)).join('\n')
  assert.ok(internalText.includes('c-1'), '内交付含 commentId 审计明细')
  const externalText = external!.files.map(f => String(f.content)).join('\n')
  for (const term of INTERNAL_TERMS) assert.ok(!externalText.includes(term))
})

test('zipDeliveryArtifacts：zip 可读回、条目名与顺序一致', () => {
  const [internal, external] = buildDeliveryArtifacts(DOC)
  const zip = zipDeliveryArtifacts(external!)
  const entries = zipRead(Buffer.from(zip))
  assert.deepEqual(entries.map(e => e.name), [DELIVERY_FILE_NAMES.authorNoteList])
  assert.ok(entries[0]!.data.toString('utf8').startsWith('# 作者退改沟通清单'))
  // 内交付也能打包（多条目）
  const zip2 = zipRead(Buffer.from(zipDeliveryArtifacts(internal!)))
  assert.equal(zip2.length, 3)
})

test('既有四种导出不回归：review_letter / author_list / author_report / errata', () => {
  assert.ok(exportReport(DOC, 'review_letter').includes('# 审稿意见书'))
  assert.ok(exportReport(DOC, 'author_list').includes('作者问题清单'))
  assert.ok(exportReport(DOC, 'author_report').length > 0)
  const csv = exportReport(DOC, 'errata')
  assert.ok(csv.startsWith('位置,原文,建议,依据,级别'))
  assert.ok(csv.includes('作为'))
})
