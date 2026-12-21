/**
 * tests/compliance.test.ts —— 出版国标合规补丁模块（v2.0 §3.7）验收测试。
 *
 * 覆盖：CY/T 266 差错率折算、三审防兼任、重大选题 / 审图号预警、
 *       GB/T 12450 / 12451 核验、userPrompt、报告 §7A.1 接入与 audit 披露。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import type { ReviewComment, ReviewDocument } from '../src/contracts.ts'
import {
  checkFrontMatter,
  checkIsbn13,
  checkPublishingRisks,
  checkTripleReview,
  complianceAuditDisclosure,
  computeErrorRate,
  renderComplianceSection,
  runCompliance,
} from '../src/compliance/index.ts'
import { renderReport, auditReportText } from '../src/report/render-md.ts'
import { auditReview } from '../src/report/audit.ts'

function comment(p: Partial<ReviewComment> = {}): ReviewComment {
  const exact = p.location?.book?.quoteSelector?.exact ?? '示例'
  return {
    commentId: p.commentId ?? 'c-001-aaaa0001',
    origin: p.origin ?? 'rule',
    lane: p.lane ?? 'proofreading',
    triage: p.triage ?? 'error',
    severity: p.severity ?? 'MINOR',
    category: p.category ?? 'typo',
    confidence: p.confidence ?? 'certain',
    summary: p.summary ?? '示例事项',
    bodyMarkdown: p.bodyMarkdown ?? '示例说明。',
    location: p.location ?? {
      book: {
        chapterId: 'ch01',
        blockId: 'ch01.b001',
        charStart: 0,
        charEnd: exact.length,
        quoteSelector: { exact, prefix: '', suffix: '' },
      },
    },
    evidence: [],
    basis: {},
    suggestedEdit: null,
    actionPolicy: p.actionPolicy ?? 'auto',
    editorState: p.editorState ?? 'open',
    authorNote: '示例作者说明',
    ...p,
  }
}

function doc(comments: ReviewComment[] = []): ReviewDocument {
  return {
    schemaVersion: 'bookreview/1.7',
    bookId: 'bk-comp',
    bookTitle: '合规样书',
    asOf: '2026-12-21',
    dataAsOf: null,
    staleAtReview: false,
    asOfStale: false,
    verdict: { level: '小修', confidence: '中', basis: [] },
    comments,
    stats: { total: comments.length, byTriage: { error: 0, suspected: 0, hint: 0, risk: 0 }, bySeverity: { BLOCKER: 0, CRITICAL: 0, MAJOR: 0, MINOR: 0, SUGGESTION: 0 }, byPolicy: { auto: 0, confirm: 0, advice: 0, risk: 0 } },
  }
}

// ---------------------------------------------------------------- CY/T 266

test('computeErrorRate：一般字错 1、标点 0.1、计量 0.5、双倍核心部位，‱ 与等级确定', () => {
  const comments = [
    comment({ commentId: 'c-001-a0000001', category: 'typo', location: { book: { chapterId: 'ch01', blockId: 'ch01.b001', charStart: 0, charEnd: 2, quoteSelector: { exact: '错字', prefix: '', suffix: '' } } } }),
    comment({ commentId: 'c-001-a0000002', category: 'punctuation', summary: '标点错误' }),
    comment({ commentId: 'c-001-a0000003', category: 'unit', summary: '计量符号' }),
    comment({ commentId: 'c-001-a0000004', category: 'typo', summary: '书名错字', location: { book: { chapterId: 'ch00', blockId: 'cover.title', charStart: 0, charEnd: 2, quoteSelector: { exact: '书名', prefix: '', suffix: '' } } } }),
  ]
  const r = computeErrorRate({ comments, totalChars: 10000, coreBlockIds: ['cover.title'] })
  assert.equal(r.errorCount, 4)
  // 一般字错 1 + 标点 0.1 + 计量 0.5 + 核心书名（1×2=2）+ 计量附加 0.5 = 4.1
  assert.equal(r.weightedErrors, 4.1)
  assert.equal(r.perTenThousand, 4.1)
  assert.equal(r.level, '不合格')
  assert.equal(r.threshold, 1)
})

test('computeErrorRate：同一错字全书封顶 4 分，简繁混用封顶 1.5，计量封顶 1.5；只计未处理 error 级', () => {
  const manyTypos = Array.from({ length: 6 }, (_, i) => comment({
    commentId: `c-001-t${i}`,
    category: 'typo',
    location: { book: { chapterId: 'ch01', blockId: 'ch01.b001', charStart: 0, charEnd: 1, quoteSelector: { exact: 'same', prefix: '', suffix: '' } } },
  }))
  const r = computeErrorRate({ comments: manyTypos, totalChars: 100000 })
  assert.equal(r.weightedErrors, 4)
  assert.equal(r.perTenThousand, 0.4)
  assert.equal(r.level, '合格')

  const mixed = Array.from({ length: 5 }, (_, i) => comment({ commentId: `c-001-m${i}`, category: 'typo', summary: '简繁混用', location: { book: { chapterId: 'ch01', blockId: 'ch01.b001', charStart: i, charEnd: i + 1, quoteSelector: { exact: `m${i}`, prefix: '', suffix: '' } } } }))
  const units = Array.from({ length: 5 }, (_, i) => comment({ commentId: `c-001-u${i}`, category: 'unit', location: { book: { chapterId: 'ch01', blockId: 'ch01.b001', charStart: i, charEnd: i + 1, quoteSelector: { exact: `u${i}`, prefix: '', suffix: '' } } } }))
  const r2 = computeErrorRate({ comments: [...mixed, ...units], totalChars: 100000 })
  // 基础权重 5×1 + 5×0.5 = 7.5；附加封顶池各 1.5 → 10.5
  assert.equal(r2.weightedErrors, 10.5)
  assert.equal(r2.perTenThousand, 1.05)

  const ignored = computeErrorRate({ comments: [
    comment({ commentId: 'c-001-risk', triage: 'risk', actionPolicy: 'risk' }),
    comment({ commentId: 'c-001-done', editorState: 'adopted' }),
    comment({ commentId: 'c-001-hint', triage: 'hint' }),
  ], totalChars: 1000 })
  assert.equal(ignored.errorCount, 0)
  assert.equal(ignored.weightedErrors, 0)
})

test('computeErrorRate：多漏 2–5 字计 2、>5 字计 3；totalChars 为 0 时按 0 处理且不抛错', () => {
  const r = computeErrorRate({ comments: [
    comment({ commentId: 'c-001-o1', summary: '漏了 4 字', category: 'typo' }),
    comment({ commentId: 'c-001-o2', summary: '漏了 8 字', category: 'typo' }),
  ], totalChars: 10000 })
  assert.equal(r.weightedErrors, 5)
  assert.equal(r.perTenThousand, 5)
  assert.equal(computeErrorRate({ comments: [], totalChars: 0 }).perTenThousand, 0)
})

test('computeErrorRate：确定性同输入同输出', () => {
  const input = { comments: [comment({ commentId: 'c-001-z', category: 'punctuation' })], totalChars: 10000 }
  assert.deepEqual(computeErrorRate(input), computeErrorRate(input))
})

// ---------------------------------------------------------------- 三审防兼任

test('checkTripleReview：初审 / 复审 / 终审同一人兼任 → 违规项 triage risk；三人分任 → 0 违规', () => {
  const bad = checkTripleReview([
    { actorId: '张三', stage: 'review_1' },
    { actorId: '张三', stage: 'review_2' },
    { actorId: '李四', stage: 'review_3' },
  ])
  assert.equal(bad.roleCoverage, 3)
  assert.equal(bad.overlaps.length, 1)
  assert.equal(bad.overlaps[0].triage, 'risk')
  assert.equal(bad.overlaps[0].kind, '三审兼任')
  assert.equal(bad.incomplete, false)

  const ok = checkTripleReview([
    { actorId: '甲', stage: 'review_1' },
    { actorId: '乙', stage: 'review_2' },
    { actorId: '丙', stage: 'review_3' },
  ])
  assert.equal(ok.overlaps.length, 0)
  assert.equal(ok.incomplete, false)

  const missing = checkTripleReview([{ actorId: '甲', stage: 'review_1' }])
  assert.equal(missing.incomplete, true)
  assert.equal(missing.roleCoverage, 1)
})

test('checkTripleReview：中文角色声明与 review_1/2/3 等价；NFKC 归一化 actorId', () => {
  const r = checkTripleReview([
    { actorId: '张　三', stage: '初审' },
    { actorId: '张 三', stage: 'review_2' },
    { actorId: '李四', stage: '三审' },
  ] as unknown as Parameters<typeof checkTripleReview>[0])
  assert.equal(r.overlaps.length, 1)
  assert.match(r.overlaps[0].message, /初审、复审/)
})

// ---------------------------------------------------------------- 重大选题 / 审图号

test('checkPublishingRisks：涉政关键词 / 地图图注缺审图号 → 只列 risk，不下结论', () => {
  const r = checkPublishingRisks({ texts: ['本章讨论党史与外交，附中国地图示意图。'] })
  assert.ok(r.majorTopics.includes('党史'))
  assert.ok(r.mapMentions.includes('地图'))
  assert.equal(r.risks.length, 2)
  assert.deepEqual(r.risks.map(x => x.kind), ['重大选题备案', '地图审图号'])
  for (const x of r.risks) {
    assert.equal(x.triage, 'risk')
    assert.equal(x.actionPolicy, 'risk')
  }
  assert.equal(/已核实|伪造|不存在/.test(r.risks.map(x => x.message).join()), false)
})

test('checkPublishingRisks：有合法审图号 / 备案号线索时不再告风险，线索原文保留', () => {
  const r = checkPublishingRisks({ texts: ['中国地图审字〔2024〕123号；重大选题备案号：2024-001。涉及外交与国界。'] })
  assert.deepEqual(r.mapApprovalNumbers, ['审字〔2024〕123号'])
  assert.ok(r.filingNumbers.length >= 1)
  assert.equal(r.risks.length, 0)
})

test('checkPublishingRisks：空白文本 → 0 风险；调用方 expects 标记可触发', () => {
  const empty = checkPublishingRisks({ texts: ['本书是普通数学专著。'] })
  assert.equal(empty.risks.length, 0)
  const marked = checkPublishingRisks({ texts: ['正文'], expectsMapApproval: true })
  assert.equal(marked.risks.length, 1)
  assert.equal(marked.risks[0].kind, '地图审图号')
})

// ---------------------------------------------------------------- GB/T 12450/12451

test('checkFrontMatter：缺失字段列清单；ISBN-13 校验位数学验算；跨部位不一致列差异', () => {
  const missing = checkFrontMatter({ 书名: '样书' })
  assert.ok(missing.missing.includes('ISBN'))
  assert.ok(missing.missing.includes('CIP'))
  assert.equal(missing.complete, false)

  const full = {
    书名: '样书', 作者: '作者甲', 出版社: '某出版社', ISBN: '9787301123454', CIP: 'CIP 数据',
    版次: '1', 印次: '1', 开本: '16', 印张: '10', 字数: '20 万', 定价: '58 元', 印厂: '某印厂',
    coverTitle: '样书（封面不同）', coverAuthor: '作者甲',
  }
  const r = checkFrontMatter(full)
  assert.equal(r.missing.length, 0)
  assert.equal(r.inconsistencies.length, 1)
  assert.equal(r.complete, false)
  assert.equal(r.isbnCheck?.valid, true)
  assert.equal(checkIsbn13('9787301123454')?.valid, true)
  assert.equal(checkIsbn13('12345'), null)
})

// ---------------------------------------------------------------- 总装 + userPrompt

test('runCompliance：综合等级、确定性、userPrompt 0 禁语且可复制', () => {
  const input = {
    comments: [comment({ commentId: 'c-001-e1', category: 'typo' })],
    totalChars: 100000,
    claims: [
      { actorId: '甲', stage: 'review_1' }, { actorId: '乙', stage: 'review_2' }, { actorId: '丙', stage: 'review_3' },
    ],
    manuscriptTexts: ['本书讨论党史。'],
    frontMatter: { 书名: '样书', 作者: '作者', 出版社: '社', ISBN: '', CIP: '', 版次: '1', 印次: '1', 开本: '16', 印张: '10', 字数: '20 万', 定价: '58 元', 印厂: '某印厂' },
    editorFocus: '重点盯第 4–6 章统计口径（已核实的数据另核）',
  } as const
  const a = runCompliance(input)
  const b = runCompliance(input)
  assert.deepEqual(a, b)
  assert.equal(a.level, '不合格')
  assert.match(a.userPrompt, /重点盯第 4–6 章统计口径/)
  assert.equal(/已核实|伪造|不存在/.test(a.userPrompt), false)
  assert.equal(/已核实|伪造|不存在/.test(renderComplianceSection(a)), false)
})

test('runCompliance：三者齐全且无风险时 level=合格', () => {
  const r = runCompliance({
    comments: [],
    totalChars: 100000,
    claims: [
      { actorId: '甲', stage: 'review_1' }, { actorId: '乙', stage: 'review_2' }, { actorId: '丙', stage: 'review_3' },
    ],
    manuscriptTexts: ['普通书稿内容。'],
    frontMatter: {
      书名: '样书', 作者: '作者', 出版社: '某出版社', ISBN: '9787301123454', CIP: 'CIP 数据',
      版次: '1', 印次: '1', 开本: '16', 印张: '10', 字数: '20 万', 定价: '58 元', 印厂: '某印厂',
    },
  })
  assert.equal(r.level, '合格')
  assert.equal(r.frontMatter.isbnCheck?.valid, true)
})

// ---------------------------------------------------------------- 报告接入 + audit 披露

test('renderReport：ctx.compliance → §7A.1 合规小节，全文 0 禁语、0 内部枚举', () => {
  const d = doc([comment()])
  const compliance = runCompliance({
    comments: d.comments,
    totalChars: 10000,
    claims: [{ actorId: '张三', stage: 'review_1' }, { actorId: '张三', stage: 'review_2' }, { actorId: '李四', stage: 'review_3' }],
    manuscriptTexts: ['中国地图示意图。'],
  })
  const md = renderReport(d, { compliance })
  assert.ok(md.includes('### §7A.1 出版国标合规补丁'))
  assert.ok(md.includes('预估编校差错率（‱）'))
  assert.ok(md.includes('待核清单'))
  assert.ok(md.indexOf('### §7A.1') > md.indexOf('### §7A 合规与知识核校'))
  assert.ok(md.indexOf('### §7A.1') < md.indexOf('## §7 '))
  const audit = auditReportText(md)
  assert.equal(audit.forbidden.length, 0)
  assert.deepEqual(audit.sectionsMissing, [])
})

test('renderReport：无 ctx.compliance 时报告与旧版一致（不出现合规小节）', () => {
  const md = renderReport(doc([]), {})
  assert.equal(md.includes('出版国标合规补丁'), false)
})

test('auditReview：传 compliance → disclosure-compliance 通过、compliance 披露等级字段齐全', () => {
  const d = doc([])
  const compliance = runCompliance({ comments: [], totalChars: 100000, claims: [
    { actorId: '甲', stage: 'review_1' }, { actorId: '乙', stage: 'review_2' }, { actorId: '丙', stage: 'review_3' },
  ] })
  const md = renderReport(d, { compliance })
  const audit = auditReview({ doc: d, reportMd: md, compliance })
  assert.equal(audit.checks.find(c => c.id === 'disclosure-compliance')?.ok, true)
  assert.equal(audit.compliance?.complianceLevel, compliance.level)
  assert.equal(audit.compliance?.errorRate !== undefined, true)
  const noSection = auditReview({ doc: d, reportMd: md.replace('出版国标合规补丁', '合规补丁'), compliance })
  assert.equal(noSection.checks.find(c => c.id === 'disclosure-compliance')?.ok, false)
})

test('complianceAuditDisclosure：audit.json 披露键稳定', () => {
  const compliance = runCompliance({ comments: [], totalChars: 100000 })
  const d = complianceAuditDisclosure(compliance)
  assert.equal(d.complianceLevel, '不合格')
  assert.deepEqual(Object.keys(d).sort(), ['complianceLevel', 'errorRate', 'frontMatter', 'publishingRisks', 'tripleReview'])
})
