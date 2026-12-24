/**
 * tests/ref-compare.test.ts —— 题录「程序解析 vs 模型抽取」逐字段比对 + PARSE_REF 接入。
 *
 * 结构借鉴 MIT 仓库 lcviovoiv-bot/deepreview 的 `CitationReport.fieldComparisons`
 * （`{ fieldKey, match, detail }[]`）；本仓离线，改为同一题录的两条独立解析路径比对。
 *
 * 覆盖：
 *   1. compareRefFields：两边都空 / 一边空 / 一致 / 不一致（4 种形态）+ 归一化（空白、标点、全半角）。
 *   2. mergeLlmRefFields：**只补空**（不覆盖程序已解析的非空字段）；冲突不改写数据；provenance 标记。
 *   3. isDirtyRef：缺 title / authors / year 任一即脏。
 *   4. runRefLlmParse：只送脏题录；上限 PARSE_REF_LIMIT 触顶只告警；单条失败不阻断；调用数另计。
 *   5. buildRefLlmFindings：锚点必须逐字对得上；模型没补上字段则不出 finding；detail 带 fieldComparisons。
 *   6. run-review 端到端：脏题录 → ref_llm finding → fuse 归 B 类 confirm / pending / suspected / MAJOR；
 *      baseCalls 不含 PARSE_REF；arm A 不跑 PARSE_REF（0 次调用不变）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  PARSE_REF_LIMIT, buildRefLlmFindings, compareRefFields, isDirtyRef, mergeLlmRefFields, runRefLlmParse,
} from '../src/agents/ref-compare.ts'
import { parseRefEntry } from '../src/mechanical/checkers/refs.ts'
import type { RefEntry } from '../src/mechanical/types.ts'
import type { RefFields } from '../src/agents/parse-ref.ts'
import { runReview } from '../src/agents/run-review.ts'
import { startMockDsapi } from '../tools/mock-dsapi.ts'

const llmFields = (over: Partial<RefFields> = {}): RefFields => ({ provenance: 'llm', ...over })

test('compareRefFields：四种形态 + 归一化', () => {
  const entry = parseRefEntry('[1] 陈思远. 地方文献资源建设研究[M]. 北京: 国家图书馆出版社, 2021.')
  // 一致（归一化后相同：空白 / 标点 / 全半角差异不算冲突）
  const same = compareRefFields(entry, llmFields({ author: '陈思远', title: '地方文献资源建设研究', year: '2021' }))
  assert.equal(same.find((c) => c.fieldKey === 'title')!.match, true)
  assert.equal(same.find((c) => c.fieldKey === 'title')!.source, 'regex', '两边都有值时采用程序值')
  assert.equal(same.find((c) => c.fieldKey === 'authors')!.match, true)
  // 不一致：保留程序值，只记 match:false
  const diff = compareRefFields(entry, llmFields({ title: '另一个题名' }))
  const t = diff.find((c) => c.fieldKey === 'title')!
  assert.equal(t.match, false, '两边都有值且不同 → match:false')
  assert.equal(t.source, 'regex', '冲突时保留程序值')
  assert.match(t.detail, /不一致/)
  // 一边空：不算冲突
  const oneSide = compareRefFields(entry, llmFields({ journal: '某期刊' }))
  const j = oneSide.find((c) => c.fieldKey === 'journal')!
  assert.equal(j.match, true, '一边为空不算冲突')
  assert.equal(j.source, 'llm', '程序为空 → 采用模型值（须编辑确认）')
  // 两边都空
  const empty = compareRefFields(entry, llmFields({}))
  const p = empty.find((c) => c.fieldKey === 'pages')!
  assert.equal(p.source, 'empty')
  assert.equal(p.match, true)
  // 归一化：全角标点 / 空白差异不触发不一致
  const norm = compareRefFields(entry, llmFields({ title: '地方文献资源建设研究　' }))
  assert.equal(norm.find((c) => c.fieldKey === 'title')!.match, true, '空白差异不算冲突')
})

test('mergeLlmRefFields：只补空，不覆盖非空；provenance 标记', () => {
  const entry = parseRefEntry('[1] 地方文献资源建设研究[M]. 北京: 国家图书馆出版社, 2021.') // 缺 authors
  assert.equal(entry.authors.length, 0, '前提：程序解析缺作者')
  assert.equal(entry.provenance, 'regex')

  const merged = mergeLlmRefFields(entry, llmFields({ author: '王立新', title: '被模型改掉的题名', year: '2021' }))
  assert.deepEqual(merged.authors, ['王立新'], '空字段被补上')
  assert.equal(merged.title, '地方文献资源建设研究', '非空字段**不被覆盖**（冲突不改写数据）')
  assert.equal(merged.provenance, 'llm', '有字段来自 llm → provenance=llm')
  assert.equal(merged.fieldsProvenance!.authors, 'llm')
  assert.equal(merged.fieldsProvenance!.title, 'regex', '未被覆盖的字段仍是 regex')
  // 入参不被改（纯函数）
  assert.equal(entry.authors.length, 0)
  assert.equal(entry.provenance, 'regex')

  // 模型什么都没补上 → provenance 不变
  const noop = mergeLlmRefFields(entry, llmFields({}))
  assert.equal(noop.provenance, 'regex')
  assert.equal(noop.authors.length, 0)
})

test('isDirtyRef：缺 title / authors / year 任一即脏', () => {
  const full = parseRefEntry('[1] 陈思远. 地方文献资源建设研究[M]. 北京: 国家图书馆出版社, 2021.')
  assert.equal(isDirtyRef(full), false)
  assert.equal(isDirtyRef(parseRefEntry('[1] 地方文献资源建设研究[M]. 北京: 国家图书馆出版社, 2021.')), true, '缺作者')
  assert.equal(isDirtyRef(parseRefEntry('[1] 陈思远. [M]. 北京: 国家图书馆出版社, 2021.')), true, '缺题名')
  assert.equal(isDirtyRef(parseRefEntry('[1] 陈思远. 地方文献资源建设研究[M]. 北京: 国家图书馆出版社.')), true, '缺年份')
})

test('runRefLlmParse：只送脏题录；上限触顶只告警；单条失败不阻断；调用数另计', async () => {
  const clean = parseRefEntry('[1] 陈思远. 完整题录[M]. 北京: 出版社, 2021.')
  const dirty1 = parseRefEntry('[1] 脏题录一[M]. 北京: 出版社, 2021.')
  const dirty2 = parseRefEntry('[2] 脏题录二[M]. 北京: 出版社, 2021.')
  const entries = [clean, dirty1, dirty2]

  const seen: string[] = []
  const ok = await runRefLlmParse({} as never, entries, async (raw) => {
    seen.push(raw)
    return { value: llmFields({ author: '甲', title: 'T', year: '2020' }), calls: 1, warning: null }
  })
  assert.equal(seen.length, 2, '只送 2 条脏题录（干净的 1 条不送）')
  assert.equal(ok.attempted, 2)
  assert.equal(ok.parseRefCalls, 2)
  assert.equal(ok.limitHit, false)
  assert.equal(ok.entries[0]!.provenance, 'regex', '干净题录不变')
  assert.equal(ok.entries[1]!.provenance, 'llm')
  assert.equal(ok.comparisons.length, 2)

  // 上限触顶：limit=1 → 只送 1 条 + 告警
  const capped = await runRefLlmParse({} as never, entries, async () => ({ value: llmFields({ author: '甲' }), calls: 1, warning: null }), { limit: 1 })
  assert.equal(capped.limitHit, true)
  assert.equal(capped.attempted, 1)
  assert.ok(capped.warnings.some((w) => w.includes('超过 PARSE_REF 上限')))
  assert.equal(PARSE_REF_LIMIT, 10, '默认上限 10（方案 §3）')

  // 单条失败：不阻断，该条保持 regex
  const failed = await runRefLlmParse({} as never, entries, async (raw) =>
    raw.includes('脏题录一') ? { value: null, calls: 2, warning: '调用失败' } : { value: llmFields({ author: '甲' }), calls: 1, warning: null })
  assert.equal(failed.entries[1]!.provenance, 'regex', '失败的条目保持程序解析')
  assert.equal(failed.entries[2]!.provenance, 'llm')
  assert.equal(failed.parseRefCalls, 3, '失败的重试也计入调用数')
  assert.ok(failed.warnings.some((w) => w.includes('调用失败')))
})

test('buildRefLlmFindings：锚点逐字校验；模型没补字段则不出 finding', () => {
  const bm = { blocks: [{ blockId: 'ch01.b009', text: '[1] 脏题录[M]. 北京: 出版社, 2021.' }] }
  const RAW = '[1] 脏题录[M]. 北京: 出版社, 2021.'
  const entry: RefEntry = { ...parseRefEntry(RAW, { blockId: 'ch01.b009', charStart: 0, charEnd: RAW.length }), id: 1 }
  const comparisons = [{ refId: 1, raw: entry.raw, fields: compareRefFields(entry, llmFields({ author: '甲' })) }]
  const findings = buildRefLlmFindings(bm, [entry], comparisons)
  assert.equal(findings.length, 1)
  const f = findings[0]!
  assert.equal(f.ruleId, 'C-REF-LLM')
  assert.equal(f.ruleTag, 'ref_llm')
  assert.equal(f.severity, 'MAJOR')
  assert.equal(f.triage, 'suspected')
  assert.equal(f.old, entry.raw, '锚点必须逐字对得上')
  const detail = f.detail as { provenance: string; fieldComparisons: unknown[]; mismatches: string[] }
  assert.equal(detail.provenance, 'llm')
  assert.ok(Array.isArray(detail.fieldComparisons) && detail.fieldComparisons.length > 0)

  // 模型没补上任何字段 → 不出 finding（无需编辑确认）
  const none = buildRefLlmFindings(bm, [entry], [{ refId: 1, raw: entry.raw, fields: compareRefFields(entry, llmFields({})) }])
  assert.equal(none.length, 0)

  // 锚点对不上（块文本与 raw 不符）→ 不出 finding（不猜位置）
  const wrongBm = { blocks: [{ blockId: 'ch01.b009', text: '完全不同的文本' }] }
  assert.equal(buildRefLlmFindings(wrongBm, [entry], comparisons).length, 0)
})

test('锚点容忍空白归一化（rev-dr D-8）；llm 侧数字值按字符串比对（rev-dr D-9）', () => {
  // 题录行含两个连续空格：parseRefEntry 会把 raw 归一化成单空格，
  // 若锚点要求 `old === raw` 逐字相等，这条题录的模型字段就没有确认卡。
  const LINE = '[1] 地方文献资源建设研究[M].  北京: 国家图书馆出版社, 2021.'
  const bm = { blocks: [{ blockId: 'ch01.b009', text: LINE }] }
  const entry: RefEntry = { ...parseRefEntry(LINE, { blockId: 'ch01.b009', charStart: 0, charEnd: LINE.length }), id: 1 }
  assert.ok(entry.raw.includes(' '), 'raw 已被归一化为单空格')
  assert.notEqual(entry.raw, LINE, 'raw 与块原文不逐字相同（前提）')

  // D-9：模型把 year 给成数字 2021 → 应按字符串比对，不能判成「模型未抽出该字段」
  const fields = { provenance: 'llm' as const, author: '王立新', title: '地方文献资源建设研究', year: 2021 as unknown as string }
  const cmp = compareRefFields(entry, fields)
  const yearCmp = cmp.find((c) => c.fieldKey === 'year')!
  assert.equal(yearCmp.match, true, '数字 2021 应与程序解析的 "2021" 判为一致')
  assert.equal(yearCmp.source, 'regex', '两边都有值 → 采用程序值')

  // D-8：原区间归一化后等于 raw → 出 finding，锚点 old 是**块原文**（含双空格）
  const merged: RefEntry = { ...entry, authors: ['王立新'], provenance: 'llm', fieldsProvenance: { authors: 'llm' } }
  const findings = buildRefLlmFindings(bm, [merged], [{ refId: 1, raw: entry.raw, fields: cmp }])
  assert.equal(findings.length, 1, '空白归一化的题录也必须出确认卡')
  assert.equal(findings[0]!.old, LINE, '锚点 old 用块原文（逐字可回溯）')
  assert.match(findings[0]!.message, /authors/)

  // 归一化后仍对不上 → 不出 finding（不猜位置）
  const wrong = { blocks: [{ blockId: 'ch01.b009', text: '完全不同的文本内容' }] }
  assert.equal(buildRefLlmFindings(wrong, [merged], [{ refId: 1, raw: entry.raw, fields: cmp }]).length, 0)
})

test('run-review 端到端：脏题录 → ref_llm → B 类 confirm/pending/suspected/MAJOR；调用数另计；arm A 不跑', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'br-refllm-'))
  const doc = join(dir, 'book.md')
  writeFileSync(doc, [
    '# 第一章 绪论',
    '',
    '本书正文引用了文献[1]与[2]。',
    '',
    '## 参考文献',
    '',
    '[1] 地方文献资源建设研究[M]. 北京: 国家图书馆出版社, 2021.',
    '[2] 陈思远. 知识组织与数字人文[J]. 图书情报工作, 2022, 66(3): 45-53.',
    '',
  ].join('\n'))
  const mock = await startMockDsapi({
    port: 0, quiet: true,
    scenario: {
      schema: 'bookreview/mock-scenario/1', candidates: [],
      answers: { PARSE_REF: { author: '王立新', title: '地方文献资源建设研究', year: '2021', journal: '国家图书馆出版社', pages: '', type: 'M', provenance: 'llm' } },
    },
  } as never)
  try {
    // arm B：跑 PARSE_REF
    const b = await runReview({ docPath: doc, outDir: join(dir, 'b'), baseUrl: mock.baseUrl, model: 'mock', asOf: '2026-12-18', arm: 'B' })
    assert.equal(b.parseRefCalls, 1, '只送 1 条脏题录')
    const rt = JSON.parse(readFileSync(join(dir, 'b', 'runtime.json'), 'utf8'))
    assert.equal(rt.parseRefCalls, 1, 'runtime.json 记 parseRefCalls（另计）')
    const audit = JSON.parse(readFileSync(join(dir, 'b', 'audit.json'), 'utf8'))
    assert.equal(audit.parseRefCalls, 1)
    // baseCalls 不含 PARSE_REF
    assert.equal(b.calls.baseCalls, 3 * (b.chapters ?? 1) + 7 * (b.windows ?? 1) + 12, 'baseCalls 是 3N+7W+12（含 S5 章级归并 N 次）')
    assert.equal(b.mergeCalls, b.chapters, 'S5 每章 1 次')
    // fuse 归类
    const review = JSON.parse(readFileSync(join(dir, 'b', 'review.json'), 'utf8'))
    const llmComments = review.comments.filter((c: { ruleTag?: string }) => c.ruleTag === 'ref_llm')
    assert.equal(llmComments.length, 1)
    const c = llmComments[0]
    assert.equal(c.actionPolicy, 'confirm', 'B 类')
    assert.equal(c.confirmState, 'pending')
    assert.equal(c.triage, 'suspected')
    assert.equal(c.severity, 'MAJOR')
    // citation-audit 里该条 provenance=llm
    const ca = JSON.parse(readFileSync(join(dir, 'b', 'citation-audit.json'), 'utf8'))
    assert.equal(ca.entries.length, 2)
    assert.equal(ca.entries[0].provenance, 'llm')
    assert.equal(ca.entries[1].provenance, 'regex', '干净题录不变')

    // arm A：不跑 PARSE_REF（0 次调用不变）
    const a = await runReview({ docPath: doc, outDir: join(dir, 'a'), baseUrl: mock.baseUrl, model: 'mock', asOf: '2026-12-18', arm: 'A' })
    assert.equal(a.calls.baseCalls, 0, 'arm A 仍是 0 次调用')
    assert.equal(a.parseRefCalls ?? 0, 0, 'arm A 不跑 PARSE_REF')
    const findingsA = JSON.parse(readFileSync(join(dir, 'a', 'mechanical-findings.json'), 'utf8'))
    assert.equal(findingsA.filter((f: { ruleTag?: string }) => f.ruleTag === 'ref_llm').length, 0)
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('run-review：无脏题录 → 不发 PARSE_REF 调用', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'br-refllm-clean-'))
  const doc = join(dir, 'book.md')
  writeFileSync(doc, [
    '# 第一章 绪论',
    '',
    '正文引用[1]。',
    '',
    '## 参考文献',
    '',
    '[1] 陈思远. 地方文献资源建设研究[M]. 北京: 国家图书馆出版社, 2021.',
    '',
  ].join('\n'))
  const mock = await startMockDsapi({ port: 0, quiet: true } as never)
  try {
    const r = await runReview({ docPath: doc, outDir: join(dir, 'out'), baseUrl: mock.baseUrl, model: 'mock', asOf: '2026-12-18', arm: 'B' })
    assert.equal(r.parseRefCalls ?? 0, 0, '干净题录不发 PARSE_REF')
    const findings = JSON.parse(readFileSync(join(dir, 'out', 'mechanical-findings.json'), 'utf8'))
    assert.equal(findings.filter((f: { ruleTag?: string }) => f.ruleTag === 'ref_llm').length, 0)
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})
