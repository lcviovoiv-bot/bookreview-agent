/**
 * tests/compliance.test.ts —— 出版国标合规补丁模块（v2.0 §3.7）验收测试。
 *
 * 覆盖：CY/T 266 编校差错率折算（含 unit 不双算、简繁/计量封顶、核心部位 ×2）、
 *       内容质量红线与编校差错率**严格分立**、《通用规范汉字表》三级字表降噪、
 *       重大选题 / 审图号预警（含 GS 新式审图号）、GB/T 12450 / 12451 核验、
 *       页眉书名 / 作者一致性（逐条确认，禁批量替换）、userPrompt、报告 §0.1 / §7A.1 接入与 audit 披露。
 *
 * 红线（v2.0 §3.5）：**不引入多角色审批 / 签批流**——本测试文件不出现任何审批角色断言。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import type { ReviewComment, ReviewDocument } from '../src/contracts.ts'
import {
  checkFrontMatter,
  checkHeaderConsistency,
  checkIsbn13,
  checkPublishingRisks,
  complianceAuditDisclosure,
  computeContentRedline,
  computeErrorRate,
  renderComplianceSection,
  runCompliance,
} from '../src/compliance/index.ts'
import { complianceInputsFromBookMap, extractFrontMatter } from '../src/compliance/extract.ts'
import { isLevel3Noise, isCoreComment } from '../src/compliance/rules.ts'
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

// ---------------------------------------------------------------- CY/T 266（编校差错率）

test('computeErrorRate：一般字错 1、标点 0.1、计量 0.5（不双算）、核心部位 ×2，‱ 与等级确定', () => {
  const comments = [
    comment({ commentId: 'c-001-a0000001', category: 'typo', location: { book: { chapterId: 'ch01', blockId: 'ch01.b001', charStart: 0, charEnd: 2, quoteSelector: { exact: '错字', prefix: '', suffix: '' } } } }),
    comment({ commentId: 'c-001-a0000002', category: 'punctuation', summary: '标点错误' }),
    comment({ commentId: 'c-001-a0000003', category: 'unit', summary: '计量符号' }),
    comment({ commentId: 'c-001-a0000004', category: 'typo', summary: '书名错字', location: { book: { chapterId: 'ch00', blockId: 'cover.title', charStart: 0, charEnd: 2, quoteSelector: { exact: '书名', prefix: '', suffix: '' } } } }),
  ]
  const r = computeErrorRate({ comments, totalChars: 10000, coreBlockIds: ['cover.title'] })
  assert.equal(r.errorCount, 4)
  // 一般字错 1 + 标点 0.1 + 计量 0.5 + 核心书名（1×2=2） = 3.6（计量只计 0.5，不再叠加基础权重）
  assert.equal(r.weightedErrors, 3.6)
  assert.equal(r.perTenThousand, 3.6)
  assert.equal(r.level, '不合格')
  assert.equal(r.threshold, 1)
})

test('computeErrorRate：unit 只计 0.5 不双算（单条 0.5，全书封顶 1.5）', () => {
  const one = computeErrorRate({ comments: [comment({ commentId: 'c-001-u1', category: 'unit' })], totalChars: 100000 })
  assert.equal(one.weightedErrors, 0.5, '单条计量符号应为 0.5（旧实现 0.5+0.5=1.0 双算）')
  const three = computeErrorRate({
    comments: Array.from({ length: 3 }, (_, i) => comment({ commentId: `c-001-u${i}`, category: 'unit', location: { book: { chapterId: 'ch01', blockId: 'ch01.b001', charStart: i, charEnd: i + 1, quoteSelector: { exact: `u${i}`, prefix: '', suffix: '' } } } })),
    totalChars: 100000,
  })
  assert.equal(three.weightedErrors, 1.5, '3 条计量符号 = 1.5（达到全书封顶）')
  const five = computeErrorRate({
    comments: Array.from({ length: 5 }, (_, i) => comment({ commentId: `c-001-u${i}`, category: 'unit', location: { book: { chapterId: 'ch01', blockId: 'ch01.b001', charStart: i, charEnd: i + 1, quoteSelector: { exact: `u${i}`, prefix: '', suffix: '' } } } })),
    totalChars: 100000,
  })
  assert.equal(five.weightedErrors, 1.5, '5 条计量符号仍封顶 1.5')
})

test('computeErrorRate：同一错字全书封顶 4 分，简繁混用 0.5 封顶 1.5（不与字错叠加）；只计未处理 error 级', () => {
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
  const oneMixed = computeErrorRate({ comments: [mixed[0]!], totalChars: 100000 })
  assert.equal(oneMixed.weightedErrors, 0.5, '单条简繁混用 0.5（不与基础字错 1 叠加）')
  const r2 = computeErrorRate({ comments: mixed, totalChars: 100000 })
  assert.equal(r2.weightedErrors, 1.5, '简繁混用全书封顶 1.5')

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

// ---------------------------------------------------------------- 内容质量红线 与 编校差错率 分立（B-3）

test('内容质量红线不进差错率：内容类 BLOCKER 进 contentRedline，errorRate 分子为 0', () => {
  const comments = [
    comment({ commentId: 'c-001-c1', category: 'logic', severity: 'BLOCKER', summary: '论证因果倒置' }),
    comment({ commentId: 'c-001-c2', category: 'compliance', severity: 'CRITICAL', summary: '涉政表述待核' }),
    comment({ commentId: 'c-001-e1', category: 'typo', summary: '错字' }),
  ]
  const rate = computeErrorRate({ comments, totalChars: 10000 })
  assert.equal(rate.errorCount, 1, '差错率只计编校类（typo 1 条）')
  assert.equal(rate.weightedErrors, 1, '内容类 BLOCKER / CRITICAL 不进加权分子')
  assert.equal(rate.contentExcluded, 2)
  assert.equal(rate.level, '合格', '仅 1 分 / 10000 字 = 1.0‱ ≤ 合格线')

  const red = computeContentRedline(comments)
  assert.equal(red.blockers, 1)
  assert.equal(red.criticals, 1)
  assert.equal(red.veto, true)
  assert.equal(red.items.length, 2)
  assert.deepEqual(red.items.map(i => i.commentId), ['c-001-c1', 'c-001-c2'])

  const c = runCompliance({ comments, totalChars: 10000 })
  assert.equal(c.errorRate.weightedErrors, 1)
  assert.equal(c.contentRedline.blockers, 1)
  assert.equal(c.level, '不合格', '内容质量红线一票否决')
})

test('内容质量红线只认「未处理 + error 级」内容类阻断 / 重大条目；已处理的不算', () => {
  const red = computeContentRedline([
    comment({ commentId: 'c-001-d1', category: 'logic', severity: 'BLOCKER', editorState: 'adopted' }),
    comment({ commentId: 'c-001-d2', category: 'logic', severity: 'BLOCKER', triage: 'suspected' }),
    comment({ commentId: 'c-001-d3', category: 'structure', severity: 'MAJOR' }),
    comment({ commentId: 'c-001-d4', category: 'logic', severity: 'CRITICAL' }),
  ])
  assert.equal(red.blockers, 0)
  assert.equal(red.criticals, 1)
  assert.equal(red.veto, false)
  assert.equal(red.items.length, 1)
})

// ---------------------------------------------------------------- 三级字表降噪（M-6 ②）

test('三级字表降噪：三级字命中人名 / 地名上下文 → 自动降噪，不计入差错率', () => {
  const noise = comment({
    commentId: 'c-001-n1',
    category: 'typo',
    summary: '人名用字疑似有误',
    location: { book: { chapterId: 'ch01', blockId: 'ch01.b001', charStart: 0, charEnd: 1, quoteSelector: { exact: '龘', prefix: '张', suffix: '先生' } } },
  })
  const r = computeErrorRate({ comments: [noise], totalChars: 10000 })
  assert.equal(r.noiseSuppressed, 1)
  assert.equal(r.errorCount, 0)
  assert.equal(r.weightedErrors, 0)

  // 同一三级字但在普通正文语境（无专名上下文）→ 仍计错
  const real = comment({
    commentId: 'c-001-n2',
    category: 'typo',
    summary: '生僻字误用',
    bodyMarkdown: '正文中的生僻字。',
    location: { book: { chapterId: 'ch01', blockId: 'ch01.b001', charStart: 0, charEnd: 1, quoteSelector: { exact: '龘', prefix: '他说', suffix: '字' } } },
  })
  const r2 = computeErrorRate({ comments: [real], totalChars: 10000 })
  assert.equal(r2.noiseSuppressed, 0)
  assert.equal(r2.errorCount, 1)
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

test('checkPublishingRisks：新式审图号 GS（202X）XXXX号 命中（全角括号 + GS 前缀）', () => {
  const r = checkPublishingRisks({ texts: ['附图：中国政区示意图，审图号 GS（2024）1234号。'] })
  assert.deepEqual(r.mapApprovalNumbers, ['GS（2024）1234号'])
  assert.equal(r.risks.length, 0, '有合法审图号线索时不再告风险')
  const half = checkPublishingRisks({ texts: ['审图号 GS(2023)0088号'] })
  assert.deepEqual(half.mapApprovalNumbers, ['GS(2023)0088号'])
})

test('checkPublishingRisks：备案号正则收窄——普通「备案 1234」不再误压预警', () => {
  // 无「重大选题」限定、无文号括注的普通表述 → 不算备案号线索
  const loose = checkPublishingRisks({ texts: ['本书已在社内备案 1234 项选题，涉及党史。'] })
  assert.equal(loose.filingNumbers.length, 0)
  assert.equal(loose.risks.length, 1, '未见真实备案号线索 → 仍列待核')
  // 真实形态（带文号括注）命中
  const ok = checkPublishingRisks({ texts: ['重大选题备案〔2024〕12号'] })
  assert.deepEqual(ok.filingNumbers, ['重大选题备案〔2024〕12号'])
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
  assert.equal(missing.provided, true)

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

test('checkFrontMatter：未提供（undefined / {}）→ provided=false、缺失清单为全部必备字段', () => {
  const r = checkFrontMatter(undefined)
  assert.equal(r.provided, false)
  assert.equal(r.missing.length, 12)
  assert.equal(r.complete, false)
  assert.equal(r.isbnCheck, null)
})

// ---------------------------------------------------------------- 页眉一致性（M-6 ①）

test('checkHeaderConsistency：页眉书名 / 作者 vs 版权页不一致 → 双倍计错 weight=2、逐条确认、禁批量替换', () => {
  const bad = checkHeaderConsistency({
    headers: ['中国图书出版规范研宄', '中国图书出版规范研究 · 第一章'],
    canonicalTitle: '中国图书出版规范研究',
    canonicalAuthor: '作者甲',
  })
  assert.equal(bad.checked, 2)
  assert.equal(bad.items.length, 1)
  assert.equal(bad.items[0]!.kind, '页眉书名')
  assert.equal(bad.items[0]!.weight, 2)
  assert.equal(bad.items[0]!.triage, 'error')
  assert.equal(bad.items[0]!.actionPolicy, 'confirm')
  assert.equal(bad.items[0]!.batchReplaceAllowed, false)
  assert.equal(bad.policy, 'confirm-per-item')
  assert.equal(bad.batchReplaceAllowed, false)

  const authorBad = checkHeaderConsistency({ headers: ['作者乙'], canonicalTitle: '中国图书出版规范研究', canonicalAuthor: '作者甲' })
  assert.ok(authorBad.items.length >= 1 && authorBad.items.some(i => i.kind === '页眉作者'))

  const good = checkHeaderConsistency({
    headers: ['中国图书出版规范研究 · 第一章'],
    canonicalTitle: '中国图书出版规范研究',
    canonicalAuthor: '作者甲',
  })
  assert.equal(good.items.length, 0)

  // 章名页眉（与书名无字面相似）不应误报
  const chapterOnly = checkHeaderConsistency({ headers: ['第一章 绪论'], canonicalTitle: '中国图书出版规范研究' })
  assert.equal(chapterOnly.items.length, 0)
})

test('runCompliance：页眉不一致按 CY/T 266 核心部位双倍计错计入加权分', () => {
  const c = runCompliance({
    comments: [],
    totalChars: 10000,
    frontMatter: { 书名: '中国图书出版规范研究', 作者: '作者甲' },
    headers: ['中国图书出版规范研宄'],
  })
  assert.equal(c.headerConsistency.items.length, 1)
  assert.equal(c.errorRate.weightedErrors, 2)
})

// ---------------------------------------------------------------- 总装 + userPrompt

test('runCompliance：未提供 frontMatter 不判不合格（有输入依据才判）', () => {
  const r = runCompliance({ comments: [], totalChars: 100000 })
  assert.equal(r.frontMatter.provided, false)
  assert.equal(r.frontMatter.missing.length, 12)
  assert.equal(r.level, '合格', '未提供版权页字段只披露「待补齐」，不得恒判不合格')
  const md = renderComplianceSection(r)
  assert.match(md, /待补齐/)
})

test('runCompliance：综合等级、确定性、userPrompt 0 禁语且可复制', () => {
  const input = {
    comments: [comment({ commentId: 'c-001-e1', category: 'typo' })],
    totalChars: 100000,
    manuscriptTexts: ['本书讨论党史。'],
    frontMatter: { 书名: '样书', 作者: '作者', 出版社: '社', ISBN: '', CIP: '', 版次: '1', 印次: '1', 开本: '16', 印张: '10', 字数: '20 万', 定价: '58 元', 印厂: '某印厂' },
    editorFocus: '重点盯第 4–6 章统计口径（已核实的数据另核）',
  } as const
  const a = runCompliance(input)
  const b = runCompliance(input)
  assert.deepEqual(a, b)
  assert.match(a.userPrompt, /重点盯第 4–6 章统计口径/)
  assert.equal(/已核实|伪造|不存在/.test(a.userPrompt), false)
  assert.equal(/已核实|伪造|不存在/.test(renderComplianceSection(a)), false)
  // 只有待核风险（无编校超线、无内容红线）→ 等级不因待核降级
  assert.equal(a.level, '合格')
})

test('runCompliance：三者齐全且无风险时 level=合格', () => {
  const r = runCompliance({
    comments: [],
    totalChars: 100000,
    manuscriptTexts: ['普通书稿内容。'],
    frontMatter: {
      书名: '样书', 作者: '作者', 出版社: '某出版社', ISBN: '9787301123454', CIP: 'CIP 数据',
      版次: '1', 印次: '1', 开本: '16', 印张: '10', 字数: '20 万', 定价: '58 元', 印厂: '某印厂',
    },
  })
  assert.equal(r.level, '合格')
  assert.equal(r.frontMatter.provided, true)
  assert.equal(r.frontMatter.isbnCheck?.valid, true)
})

// ---------------------------------------------------------------- 输入抽取（B-2 接线）

test('complianceInputsFromBookMap：从 BookMap 确定性抽取 frontMatter / coreBlockIds / headers / 正文 / editorFocus', () => {
  const bm = {
    title: '中国图书出版规范研究',
    chapters: [{ chapterId: 'ch00', title: '版权页' }, { chapterId: 'ch01', title: '第一章' }],
    blocks: [
      { blockId: 'ch00.b001', chapterId: 'ch00', type: 'paragraph', text: '图书在版编目（CIP）数据\n中国图书出版规范研究 / 作者甲著. — 北京：某出版社，2024.1\nISBN 978-7-301-12345-4\n定价：58.00 元\n开本：787mm×1092mm 1/16\n印张：10\n字数：200 千字\n第 1 版 第 1 次印刷\n某印刷厂印刷' },
      { blockId: 'ch01.h001', chapterId: 'ch01', type: 'header', text: '中国图书出版规范研究 · 第一章' },
      { blockId: 'ch01.b001', chapterId: 'ch01', type: 'paragraph', text: '本文讨论中国地图示意图与党史。' },
      { blockId: 'ch01.b002', chapterId: 'ch01', type: 'code', text: 'const x = 1' },
    ],
  }
  const out = complianceInputsFromBookMap({ bm, runtime: { userPrompt: '重点核对统计口径' } })
  assert.ok(out.manuscriptTexts.some(t => t.includes('地图')))
  assert.equal(out.manuscriptTexts.some(t => t.includes('const x')), false, 'code 块不入扫描文本')
  assert.ok(out.coreBlockIds.includes('ch00.b001'))
  assert.deepEqual(out.headers, ['中国图书出版规范研究 · 第一章'])
  assert.equal(out.editorFocus, '重点核对统计口径')
  assert.equal(out.frontMatter['书名'], '中国图书出版规范研究')
  assert.equal(out.frontMatter['ISBN'], '978-7-301-12345-4')
  assert.equal(out.frontMatter['定价'], '58.00 元')
  // 确定性
  assert.deepEqual(extractFrontMatter(bm), out.frontMatter)
  // 抽不到就 {}（不因缺失判不合格）
  assert.deepEqual(extractFrontMatter({ title: '', blocks: [] }), {})
})

// ---------------------------------------------------------------- 报告接入 + audit 披露

test('renderReport：ctx.compliance → §7A.1 合规小节 + §0.1 分立披露，全文 0 禁语、0 内部枚举', () => {
  const d = doc([comment(), comment({ commentId: 'c-001-l1', category: 'logic', severity: 'BLOCKER', summary: '论证跳步' })])
  const compliance = runCompliance({
    comments: d.comments,
    totalChars: 10000,
    manuscriptTexts: ['中国地图示意图。'],
  })
  const md = renderReport(d, { compliance })
  assert.ok(md.includes('### §7A.1 出版国标合规补丁'))
  assert.ok(md.includes('§0.1 出版合规分立披露'))
  assert.ok(md.includes('内容质量红线'))
  assert.ok(md.includes('编校质量差错率'))
  assert.ok(md.includes('页眉书名 / 作者一致性'))
  assert.ok(md.includes('待核清单'))
  assert.equal(md.includes('三审'), false)
  assert.ok(md.indexOf('### §7A.1') > md.indexOf('### §7A 合规与知识核校'))
  assert.ok(md.indexOf('### §7A.1') < md.indexOf('## §7 '))
  assert.ok(md.indexOf('### §0.1') > md.indexOf('## §0 编辑判定'))
  assert.ok(md.indexOf('### §0.1') < md.indexOf('## §1 '))
  const audit = auditReportText(md)
  assert.equal(audit.forbidden.length, 0)
  assert.deepEqual(audit.sectionsMissing, [])
})

test('renderReport：无 ctx.compliance 时报告与旧版一致（不出现合规小节 / §0.1）', () => {
  const md = renderReport(doc([]), {})
  assert.equal(md.includes('出版国标合规补丁'), false)
  assert.equal(md.includes('§0.1'), false)
})

test('auditReview：传 compliance → disclosure-compliance 通过、compliance 披露等级字段齐全', () => {
  const d = doc([])
  const compliance = runCompliance({ comments: [], totalChars: 100000 })
  const md = renderReport(d, { compliance })
  const audit = auditReview({ doc: d, reportMd: md, compliance })
  assert.equal(audit.checks.find(c => c.id === 'disclosure-compliance')?.ok, true)
  assert.equal(audit.compliance?.complianceLevel, compliance.level)
  assert.equal(audit.compliance?.errorRate !== undefined, true)
  assert.equal(audit.compliance?.contentRedline !== undefined, true)
  const noSection = auditReview({ doc: d, reportMd: md.replace('出版国标合规补丁', '合规补丁'), compliance })
  assert.equal(noSection.checks.find(c => c.id === 'disclosure-compliance')?.ok, false)
})

test('complianceAuditDisclosure：audit.json 披露键稳定（无 tripleReview）', () => {
  const compliance = runCompliance({ comments: [], totalChars: 100000 })
  const d = complianceAuditDisclosure(compliance)
  assert.equal(d.complianceLevel, '合格')
  assert.deepEqual(Object.keys(d).sort(), ['complianceLevel', 'contentRedline', 'errorRate', 'frontMatter', 'headerConsistency', 'publishingRisks'])
  assert.equal('tripleReview' in d, false)
  // 只有编校差错率超线才判不合格（内容红线另列）
  const over = runCompliance({ comments: [comment({ commentId: 'c-001-x', category: 'unit' })], totalChars: 1000 })
  assert.equal(over.errorRate.level, '不合格')
  assert.equal(over.level, '不合格')
})

test('rev-docedit #2/#3/#6/#7：作者后缀、三级字降噪、核心部位/mixedScript 权重口径', () => {
  const fm = extractFrontMatter({ title: 'T', chapters: [], blocks: [
    { blockId: 'c', text: '作者：张三 著' }, { blockId: 't', text: '书名：T' },
  ] } as never)
  assert.equal(fm['作者'], '张三')
  assert.equal(fm['书名'], 'T')

  const mk = (summary: string, prefix = '', suffix = '') => ({
    category: 'typo', summary, location: { book: { quoteSelector: { exact: '圩', prefix, suffix } } },
  } as never)
  assert.equal(isLevel3Noise(mk('该地区用字“圩”应为“墟”')), false)
  assert.equal(isLevel3Noise(mk('错字：圩→墟')), false)
  assert.equal(isLevel3Noise(mk('地名用字', '浙江某村', '')), true)

  assert.equal(isCoreComment({ category: 'typo', summary: '此处引用了书名页的写法', location: { book: { blockId: 'ch05.b010' } } } as never, new Set()), false)
  const mixedPunct = comment({ category: 'punctuation', summary: '简繁混用：…' })
  const r = computeErrorRate({ comments: [mixedPunct], totalChars: 10000 })
  assert.equal(r.weightedErrors, 0.1)
})

test('rev-docedit #9：页眉作者署名后缀归一化（「张三」vs「张三 著」不误报）', () => {
  assert.equal(checkHeaderConsistency({ headers: ['张三'], canonicalAuthor: '张三 著' }).items.length, 0)
  assert.equal(checkHeaderConsistency({ headers: ['张三丰'], canonicalAuthor: '张三 著' }).items.length, 1)
})

test('rev-docedit #10 / #8：合规披露只在合规小节内检「待核」；clip 不劈开代理对', async () => {
  const { clip } = await import('../src/report/shared.ts')
  assert.equal(clip('😀'.repeat(5), 4), '😀…')
  const compliance = runCompliance({ expectsMajorTopicFiling: true, totalChars: 100000 })
  assert.ok(compliance.publishingRisks.risks.length > 0)
  const d = doc([])
  const md = renderReport(d, { compliance }).replace(/待核/g, '核对')
  const r = auditReview({ doc: d, reportMd: md, compliance })
  assert.equal(r.checks.find(c => c.id === 'disclosure-compliance')?.ok, false)
})
