/**
 * tests/format-a.test.ts —— B5F 格式调整支线（rules / scan / plan）验收测试。
 *
 * 覆盖：13 条目录齐全且同源（mechanicalRuleId === FORMAT_RULE_MAP[ruleId]，getRule 存在）；
 *       rules.ts 源码 0 处独立判定（不含 RegExp / .test( / .match( / .exec(）；
 *       scanWithFormatRule 正反例；compileRequest 正反例；scanBook 的 coverage / 排除 / scope / 冲突四态 /
 *       needsReview / fmtId 唯一 / 确定性；writePlanArtifacts 5 个产物与汇总一致。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FORMAT_RULE_IDS } from '../src/mechanical/types.ts'
import { FORMAT_RULE_MAP, getRule } from '../src/mechanical/rules/index.ts'
import { BrError } from '../src/util/errors.ts'
import { buildBookmap } from '../src/structure/bookmap.ts'
import type { BookMap, EffectiveDocument, ReviewComment, EditorState } from '../src/contracts.ts'
import {
  FORMAT_RULES,
  listRules,
  getFormatRule,
  scanWithFormatRule,
  compileRequest,
} from '../src/format/rules.ts'
import type { FormatOverride, FormatRequest } from '../src/format/rules.ts'
import { scanBook } from '../src/format/scan.ts'
import { summarizePlan, writePlanArtifacts } from '../src/format/plan.ts'

const tmp = mkdtempSync(join(tmpdir(), 'bookreview-format-a-'))
process.on('exit', () => { try { rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }) } catch { /* ignore */ } })

// ---------------------------------------------------------------- 目录

test('FORMAT_RULES：13 条齐全、同源、规则实现存在', () => {
  assert.equal(FORMAT_RULES.length, 13)
  const ids = FORMAT_RULES.map((r) => r.ruleId)
  assert.deepEqual(ids.slice().sort(), FORMAT_RULE_IDS.slice().sort())
  for (const def of FORMAT_RULES) {
    assert.equal(def.mechanicalRuleId, FORMAT_RULE_MAP[def.ruleId], `${def.ruleId} 同源映射`)
    assert.ok(getRule(def.mechanicalRuleId), `${def.ruleId} 的 mechanical 规则必须存在`)
    assert.ok(def.nameZh.length > 0 && def.effect.length > 0)
    assert.ok(def.defaultExclude.length > 0)
    assert.ok(typeof def.example.old === 'string' && typeof def.example.new === 'string')
  }
  assert.equal(listRules().length, 13)
  assert.equal(getFormatRule('F-QUOTE-CURLY')?.ruleId, 'F-QUOTE-CURLY')
  assert.equal(getFormatRule('F-NOPE'), undefined)
  // params 声明
  assert.deepEqual(getFormatRule('F-QUOTE-CURLY')!.params, [])
  assert.deepEqual(getFormatRule('F-SPACE-CJK-LATIN')!.params[0]!.values, ['on', 'off'])
  assert.deepEqual(getFormatRule('F-NUM-THOUSAND')!.params[0]!.values, ['on', 'off'])
  assert.equal(getFormatRule('F-SEQ-STYLE')!.params[0]!.name, 'pattern')
  assert.equal(getFormatRule('F-LITERAL-PAIR')!.params[0]!.name, 'pairs')
  assert.equal(getFormatRule('F-REF-GBT7714')!.params[0]!.name, 'edition')
})

test('rules.ts 源码 0 处独立判定', () => {
  const src = readFileSync(new URL('../src/format/rules.ts', import.meta.url), 'utf8')
  for (const banned of ['RegExp', '.test(', '.match(', '.exec(']) {
    assert.ok(!src.includes(banned), `rules.ts 不得包含 ${banned}`)
  }
  assert.ok(src.includes('getRule('), '判定必须委托给 getRule')
})

// ---------------------------------------------------------------- scanWithFormatRule

test('scanWithFormatRule：F-QUOTE-CURLY 把 "甲" 变 “甲”', () => {
  const text = '他说"甲"。'
  const hits = scanWithFormatRule('F-QUOTE-CURLY', text)
  assert.equal(hits.length, 2)
  assert.equal(hits[0]!.new, '“')
  assert.equal(hits[1]!.new, '”')
  assert.equal(hits[0]!.old, '"')
  assert.equal(text.slice(hits[0]!.charStart, hits[0]!.charEnd), hits[0]!.old)
  assert.equal(hits[0]!.context.after, '甲"。')
  assert.equal(hits[1]!.context.before, '他说"甲')
})

test('scanWithFormatRule：F-LITERAL-PAIR pairs 透传', () => {
  const hits = scanWithFormatRule('F-LITERAL-PAIR', '这里有甲和甲。', { pairs: [{ from: '甲', to: '乙' }] })
  assert.equal(hits.length, 2)
  assert.equal(hits[0]!.new, '乙')
  assert.equal(scanWithFormatRule('F-LITERAL-PAIR', '这里有甲。').length, 0)
})

test('scanWithFormatRule：F-SPACE-CJK-LATIN mode off 不命中（无空格可删）', () => {
  const text = '中文English混排'
  assert.equal(scanWithFormatRule('F-SPACE-CJK-LATIN', text, { mode: 'off' }).length, 0)
  assert.ok(scanWithFormatRule('F-SPACE-CJK-LATIN', text, { mode: 'on' }).length > 0)
})

test('scanWithFormatRule：excluded → []；reference 块只跑 F-REF-GBT7714', () => {
  assert.deepEqual(scanWithFormatRule('F-QUOTE-CURLY', '他说"甲"。', undefined, { excluded: 'quote' }), [])
  assert.deepEqual(scanWithFormatRule('F-QUOTE-CURLY', '他说"甲"。', undefined, { excluded: 'code' }), [])
  assert.deepEqual(scanWithFormatRule('F-QUOTE-CURLY', '他说"甲"。', undefined, { blockType: 'reference' }), [])
  const refText = '[1] 张三. 题名[M].北京: 出版社, 2021.'
  const refHits = scanWithFormatRule('F-REF-GBT7714', refText, undefined, { blockType: 'reference' })
  assert.ok(refHits.length > 0)
  for (const h of refHits) assert.equal(refText.slice(h.charStart, h.charEnd), h.old)
  assert.ok(refHits.some((h) => h.old === '.' && h.new === '. '))
  // 题录块不跑其它规则
  assert.deepEqual(scanWithFormatRule('F-PUNCT-WIDTH', refText, undefined, { blockType: 'reference' }), [])
})

test('F-REF-GBT7714：edition 参数真的被消费（2015 默认判出版年逗号；2005 旧版不判）', () => {
  // 「出版社 2020.」——2015 版要求在出版年前补逗号；2005 旧版允许「出版社. 2020.」→ 不报这条。
  const text = '[1] 张三. 题名[M]. 北京: 出版社 2020.'
  const h2015 = scanWithFormatRule('F-REF-GBT7714', text, { edition: 'GB/T 7714-2015' }, { blockType: 'reference' })
  assert.ok(h2015.some((h) => h.new === ', '), '2015 版应报「出版年之前应有逗号分隔」')
  const h2005 = scanWithFormatRule('F-REF-GBT7714', text, { edition: 'GB/T 7714-2005' }, { blockType: 'reference' })
  assert.equal(h2005.some((h) => h.new === ', '), false, '2005 旧版不判出版年逗号（edition 生效）')
  // 缺省（不传 edition）→ 走 DEFAULT_PARAMS 的 2015 口径，与显式 2015 一致
  const hDef = scanWithFormatRule('F-REF-GBT7714', text, undefined, { blockType: 'reference' })
  assert.deepEqual(hDef.map((h) => [h.charStart, h.charEnd, h.new]), h2015.map((h) => [h.charStart, h.charEnd, h.new]))
})

// ---------------------------------------------------------------- compileRequest

function baseRequest(over: Partial<FormatRequest> = {}): FormatRequest {
  return {
    requestId: 'req-1',
    scope: { type: 'book' },
    outputMode: 'tracked',
    rules: [{ ruleId: 'F-QUOTE-CURLY' }],
    ...over,
  }
}

test('compileRequest：正例', () => {
  const c = compileRequest(baseRequest({ title: '体例统一', rules: [{ ruleId: 'F-QUOTE-CURLY' }, { ruleId: 'F-NUM-THOUSAND', params: { mode: 'off' } }] }))
  assert.equal(c.requestId, 'req-1')
  assert.equal(c.title, '体例统一')
  assert.deepEqual(c.scope, { type: 'book' })
  assert.equal(c.outputMode, 'tracked')
  assert.equal(c.rules.length, 2)
  assert.equal(c.rules[0]!.mechanicalRuleId, 'R-QUOTE-CURLY')
  assert.equal(c.rules[1]!.params.mode, 'off')
  assert.deepEqual(c.overrides, [])
  assert.deepEqual(c.warnings, [])
})

test('compileRequest：反例（未知 ruleId / 非法 param / scope 非法 / rules 空 / 重复 ruleId）', () => {
  assert.throws(() => compileRequest(baseRequest({ rules: [{ ruleId: 'F-NOPE' }] })), (e: unknown) => e instanceof BrError && e.code === 'FORMAT_REQUEST_INVALID' && e.message.includes('未知规则 F-NOPE'))
  assert.throws(() => compileRequest(baseRequest({ rules: [{ ruleId: 'F-QUOTE-CURLY', params: { mode: 'on' } }] })), (e: unknown) => e instanceof BrError && e.code === 'FORMAT_REQUEST_INVALID')
  assert.throws(() => compileRequest(baseRequest({ rules: [{ ruleId: 'F-SPACE-CJK-LATIN', params: { mode: 'weird' } }] })), (e: unknown) => e instanceof BrError && e.code === 'FORMAT_REQUEST_INVALID')
  assert.throws(() => compileRequest(baseRequest({ scope: { type: 'chapters', chapterIds: [] } })), (e: unknown) => e instanceof BrError && e.code === 'FORMAT_REQUEST_INVALID')
  assert.throws(() => compileRequest(baseRequest({ scope: { type: 'pages' } as never })), (e: unknown) => e instanceof BrError && e.code === 'FORMAT_REQUEST_INVALID')
  assert.throws(() => compileRequest(baseRequest({ rules: [] })), (e: unknown) => e instanceof BrError && e.code === 'FORMAT_REQUEST_INVALID')
  assert.throws(() => compileRequest(baseRequest({ rules: [{ ruleId: 'F-QUOTE-CURLY' }, { ruleId: 'F-QUOTE-CURLY' }] })), (e: unknown) => e instanceof BrError && e.code === 'FORMAT_REQUEST_INVALID')
  assert.throws(() => compileRequest(null), (e: unknown) => e instanceof BrError && e.code === 'FORMAT_REQUEST_INVALID')
  assert.throws(() => compileRequest(baseRequest({ requestId: '' })), (e: unknown) => e instanceof BrError && e.code === 'FORMAT_REQUEST_INVALID')
  assert.throws(() => compileRequest(baseRequest({ outputMode: 'docx' as never })), (e: unknown) => e instanceof BrError && e.code === 'FORMAT_REQUEST_INVALID')
})

test('compileRequest：override 生效并留痕；不在本次 rules 内 → warning', () => {
  const overrides: FormatOverride[] = [
    { ruleId: 'F-NUM-THOUSAND', param: 'mode', value: 'off', deviatesFrom: 'GB/T 15835', reason: '本书表格数字不加千分位', providedBy: 'editor', at: '2026-12-18' },
    { ruleId: 'F-SEQ-STYLE', param: 'pattern', value: ['一、', '（一）'], deviatesFrom: 'x', reason: 'y', providedBy: 'editor', at: '2026-12-18' },
  ]
  const c = compileRequest(baseRequest({ rules: [{ ruleId: 'F-NUM-THOUSAND' }] }), overrides)
  assert.equal(c.rules[0]!.params.mode, 'off')
  assert.equal(c.overrides.length, 1)
  assert.equal(c.overrides[0]!.ruleId, 'F-NUM-THOUSAND')
  assert.equal(c.overrides[0]!.reason, '本书表格数字不加千分位')
  assert.equal(c.warnings.length, 1)
  assert.ok(c.warnings[0]!.includes('F-SEQ-STYLE'))
})

// ---------------------------------------------------------------- scanBook 夹具

const QUOTE_TEXT = '他说"甲"。'
const PARA_TEXT = '他又说"乙"。'

function makeBookmap(): BookMap {
  return buildBookmap({
    source: 'txt',
    sourcePath: join(tmp, 'fixture.txt'),
    sourceSha256: 'sha-fixture',
    title: '样书',
    chapters: [
      {
        title: '第一章',
        blocks: [
          { type: 'paragraph', text: QUOTE_TEXT },
          { type: 'quote', text: '引文里的"丙"。', excluded: 'quote' },
          { type: 'code', text: 'const a = "x";', excluded: 'code' },
        ],
      },
      { title: '第二章', blocks: [{ type: 'paragraph', text: PARA_TEXT }] },
    ],
    blocks: [],
  })
}

function makeComment(commentId: string, blockId: string, charStart: number, charEnd: number, editorState: EditorState, over: Partial<ReviewComment> = {}): ReviewComment {
  return {
    commentId,
    origin: 'rule',
    lane: 'proofreading',
    triage: 'error',
    severity: 'MINOR',
    category: 'punctuation',
    confidence: 'certain',
    summary: '引号',
    bodyMarkdown: '引号应统一',
    location: {
      book: { chapterId: blockId.split('.')[0]!, blockId, charStart, charEnd, quoteSelector: { exact: '', prefix: '', suffix: '' } },
    },
    evidence: [],
    basis: {},
    suggestedEdit: { kind: 'replace', text: '“' },
    actionPolicy: 'auto',
    editorState,
    ...over,
  }
}

function effectiveOf(comments: ReviewComment[]): EffectiveDocument {
  return {
    schemaVersion: 'bookreview/1.7',
    bookId: 'fixture',
    bookTitle: '样书',
    asOf: '2026-12-18',
    dataAsOf: null,
    staleAtReview: false,
    asOfStale: false,
    verdict: { level: '小修', confidence: '高', basis: [] },
    comments,
    stats: { total: comments.length, byTriage: { error: comments.length, suspected: 0, hint: 0, risk: 0 }, bySeverity: { BLOCKER: 0, CRITICAL: 0, MAJOR: 0, MINOR: comments.length, SUGGESTION: 0 }, byPolicy: { auto: comments.length, confirm: 0, advice: 0, risk: 0 } },
    effectiveOf: 'review.json',
    appliedActions: 0,
  }
}

function compiledFor(ruleIds: string[], scope: FormatRequest['scope'] = { type: 'book' }) {
  return compileRequest({ requestId: 'req-1', scope, outputMode: 'tracked', rules: ruleIds.map((ruleId) => ({ ruleId })) })
}

test('scanBook：coverage.totalBlocks === bm.blocks.length；quote/code 进 unprocessed 且无 plan', () => {
  const bm = makeBookmap()
  const res = scanBook(bm, compiledFor(['F-QUOTE-CURLY']))
  assert.equal(res.coverage.totalBlocks, bm.blocks.length)
  // scannedBlocks = 实际进入规则扫描的块数 = totalBlocks − unprocessed（rev-b5fc D5）
  assert.equal(res.coverage.scannedBlocks, bm.blocks.length - 2)
  const unIds = res.unprocessed.map((u) => u.blockId).sort()
  assert.deepEqual(unIds, ['ch01.b002', 'ch01.b003'])
  assert.deepEqual(res.unprocessed.map((u) => u.reason).sort(), ['code', 'quote'])
  for (const item of res.plan) assert.ok(!unIds.includes(item.blockId))
  assert.ok(res.plan.length >= 4)
  // includeQuotes 打开后 quote/code 块也进 plan，且全部块都被扫描
  const open = scanBook(bm, compiledFor(['F-QUOTE-CURLY']), { includeQuotes: true })
  assert.equal(open.unprocessed.length, 0)
  assert.equal(open.coverage.scannedBlocks, bm.blocks.length)
  assert.ok(open.plan.length > res.plan.length)
})

test('scanBook：scope=chapters 只命中该章', () => {
  const bm = makeBookmap()
  const res = scanBook(bm, compiledFor(['F-QUOTE-CURLY'], { type: 'chapters', chapterIds: ['ch02'] }))
  assert.ok(res.plan.length > 0)
  for (const item of res.plan) assert.equal(item.blockId.split('.')[0], 'ch02')
  assert.equal(res.coverage.totalBlocks, bm.blocks.length)
  // scope 之外的块不进入扫描：ch01 的 3 块里 2 块 unprocessed、1 块域外 → 只扫 ch02 的 1 块
  assert.equal(res.coverage.scannedBlocks, 1)
})

test('scanBook：冲突四态（open 一致 dedupOf / open 不一致 / dismissed 默认 / forceDismissed / edited / adopted）', () => {
  const bm = makeBookmap()
  const blockId = 'ch01.b001'
  const start = QUOTE_TEXT.indexOf('"')
  const end = start + 1

  // open 一致 → dedupOf，仍在 plan
  const same = scanBook(bm, compiledFor(['F-QUOTE-CURLY']), {
    effective: effectiveOf([makeComment('c-open-same', blockId, start, end, 'open', { suggestedEdit: { kind: 'replace', text: '“' } })]),
  })
  const item = same.plan.find((p) => p.blockId === blockId && p.charStart === start)
  assert.ok(item)
  assert.equal(item.dedupOf, 'c-open-same')
  assert.equal(item.status, 'planned')
  assert.equal(same.conflicts.length, 0)

  // open 不一致 → conflicts，跳过该 plan 项
  const diff = scanBook(bm, compiledFor(['F-QUOTE-CURLY']), {
    effective: effectiveOf([makeComment('c-open-diff', blockId, start, end, 'open', { suggestedEdit: { kind: 'replace', text: '「' } })]),
  })
  assert.equal(diff.conflicts.length, 1)
  assert.equal(diff.conflicts[0]!.commentId, 'c-open-diff')
  assert.equal(diff.conflicts[0]!.editorState, 'open')
  assert.equal(diff.conflicts[0]!.formatNew, '“')
  assert.equal(diff.conflicts[0]!.reviewNew, '「')
  assert.ok(!diff.plan.some((p) => p.blockId === blockId && p.charStart === start))

  // dismissed 默认 conflicts
  const dis = scanBook(bm, compiledFor(['F-QUOTE-CURLY']), {
    effective: effectiveOf([makeComment('c-dis', blockId, start, end, 'dismissed')]),
  })
  assert.equal(dis.conflicts.length, 1)
  assert.equal(dis.conflicts[0]!.forcedOverDismissed, undefined)
  assert.ok(!dis.plan.some((p) => p.blockId === blockId && p.charStart === start))

  // forceDismissed → 覆盖并留痕
  const forced = scanBook(bm, compiledFor(['F-QUOTE-CURLY']), {
    effective: effectiveOf([makeComment('c-dis', blockId, start, end, 'dismissed')]),
    forceDismissed: '编辑要求强制统一体例',
  })
  assert.equal(forced.conflicts.length, 1)
  assert.deepEqual(forced.conflicts[0]!.forcedOverDismissed, { commentId: 'c-dis', reason: '编辑要求强制统一体例' })
  assert.ok(forced.plan.some((p) => p.blockId === blockId && p.charStart === start))

  // edited → 必 conflicts（force 无效）
  const edited = scanBook(bm, compiledFor(['F-QUOTE-CURLY']), {
    effective: effectiveOf([makeComment('c-edit', blockId, start, end, 'edited')]),
    forceDismissed: '强制',
  })
  assert.equal(edited.conflicts.length, 1)
  assert.equal(edited.conflicts[0]!.forcedOverDismissed, undefined)
  assert.ok(!edited.plan.some((p) => p.blockId === blockId && p.charStart === start))

  // adopted 一致 → dedupOf
  const adopted = scanBook(bm, compiledFor(['F-QUOTE-CURLY']), {
    effective: effectiveOf([makeComment('c-adopt', blockId, start, end, 'adopted', { suggestedEdit: { kind: 'replace', text: '“' } })]),
  })
  assert.equal(adopted.conflicts.length, 0)
  assert.equal(adopted.plan.find((p) => p.blockId === blockId && p.charStart === start)!.dedupOf, 'c-adopt')
})

test('scanBook：needsReview（rule_k + K 包覆盖区间；forceDismissed 无效）', () => {
  const bm = makeBookmap()
  const blockId = 'ch01.b001'
  const comment = makeComment('c-k', blockId, 0, QUOTE_TEXT.length, 'open', {
    origin: 'rule_k',
    suggestedEdit: { kind: 'replace', text: '“' },
    basis: { pack: { packId: 'M-K2', packVersion: '1', entryId: 'e1', refText: '他说“甲”。', effectiveFrom: null, packBuiltAt: '2026-12-01' } },
  })
  const res = scanBook(bm, compiledFor(['F-QUOTE-CURLY']), { effective: effectiveOf([comment]), forceDismissed: '强制' })
  assert.ok(res.needsReview.length > 0)
  const nr = res.needsReview[0]!
  assert.equal(nr.commentId, 'c-k')
  assert.equal(nr.blockId, blockId)
  assert.ok(nr.reason.includes('M-K2'))
  assert.ok(res.plan.some((p) => p.fmtId === nr.fmtId && p.needsReview === true))
  assert.equal(res.conflicts.length, 0)
})

test('M-8：F-LITERAL-PAIR 命中 K 包区间 → conflicts.json 强制冲突（二次确认且禁 force）', () => {
  const bm = makeBookmap()
  const blockId = 'ch01.b001'
  const comment = makeComment('c-k-literal', blockId, 0, QUOTE_TEXT.length, 'open', {
    origin: 'rule_k',
    basis: { pack: { packId: 'M-K2', packVersion: '1', entryId: 'e1', refText: QUOTE_TEXT, effectiveFrom: null, packBuiltAt: '2026-12-01' } },
  })
  const compiled = compileRequest({
    requestId: 'req-literal',
    scope: { type: 'book' },
    outputMode: 'tracked',
    rules: [{ ruleId: 'F-LITERAL-PAIR', params: { pairs: [{ from: '甲', to: '乙' }] } }],
  })
  const res = scanBook(bm, compiled, { effective: effectiveOf([comment]), forceDismissed: '强制' })
  assert.ok(res.conflicts.length > 0)
  for (const c of res.conflicts) {
    assert.equal(c.needsSecondConfirm, true)
    assert.equal(c.forceForbidden, true)
    assert.equal(c.commentId, 'c-k-literal')
  }
  assert.equal(res.plan.length, 0)
  const outDir = join(tmp, 'm8-conflicts')
  writePlanArtifacts(outDir, compiled.requestId, res, compiled)
  const saved = JSON.parse(readFileSync(join(outDir, 'format', 'conflicts.json'), 'utf8')) as { conflicts: { forceForbidden?: boolean }[] }
  assert.ok(saved.conflicts.length > 0 && saved.conflicts.every((c) => c.forceForbidden === true))

  const plain = scanBook(bm, compiledFor(['F-QUOTE-CURLY']), { effective: effectiveOf([comment]), forceDismissed: '强制' })
  assert.equal(plain.conflicts.length, 0)
  assert.ok(plain.plan.some((p) => p.needsReview === true))
})

test('scanBook：fmtId 唯一 + 确定性（同输入两次 JSON 相同）', () => {
  const bm = makeBookmap()
  const compiled = compiledFor(['F-QUOTE-CURLY', 'F-PUNCT-WIDTH'])
  const a = scanBook(bm, compiled, { requestedAt: '2026-12-18T00:00:00Z' })
  const b = scanBook(bm, compiled, { requestedAt: '2026-12-18T00:00:00Z' })
  assert.equal(JSON.stringify(a), JSON.stringify(b))
  const ids = a.plan.map((p) => p.fmtId)
  assert.equal(new Set(ids).size, ids.length)
  for (const id of ids) assert.equal(id.length, 12)
  assert.equal(a.coverage.requestedAt, '2026-12-18T00:00:00Z')
  assert.equal(scanBook(bm, compiled).coverage.requestedAt, '')
  // 排序：blockId 序 → charStart
  for (let i = 1; i < a.plan.length; i++) {
    const p = a.plan[i - 1]!
    const q = a.plan[i]!
    assert.ok(p.blockId < q.blockId || (p.blockId === q.blockId && p.charStart <= q.charStart))
  }
  // byRule 统计 == plan 明细
  for (const [ruleId, n] of Object.entries(a.coverage.byRule)) {
    assert.equal(n, a.plan.filter((p) => p.ruleId === ruleId).length)
  }
})

// ---------------------------------------------------------------- plan 产物

test('writePlanArtifacts：写 5 个文件，summarizePlan 计数与 plan 明细一致', () => {
  const bm = makeBookmap()
  const compiled = compiledFor(['F-QUOTE-CURLY'])
  const scan = scanBook(bm, compiled, { requestedAt: '2026-12-18T00:00:00Z' })
  const outDir = join(tmp, 'out-plan')
  const paths = writePlanArtifacts(outDir, compiled.requestId, scan, compiled)
  assert.equal(paths.length, 5)
  for (const p of paths) assert.ok(existsSync(join(outDir, p)), `${p} 必须写出`)

  const plan = JSON.parse(readFileSync(join(outDir, 'format/plan.json'), 'utf8'))
  assert.equal(plan.requestId, 'req-1')
  assert.equal(plan.generatedFrom, 'scan')
  assert.equal(plan.items.length, scan.plan.length)
  assert.equal(plan.rules.length, 1)
  const summary = summarizePlan(scan.plan)
  assert.deepEqual(plan.summary.byRule, summary.byRule)
  assert.equal(plan.summary.totalHits, scan.plan.length)
  assert.equal(plan.summary.skippedConflicts, scan.conflicts.length)
  assert.equal(plan.summary.needsReview, scan.needsReview.length)
  for (const [ruleId, n] of Object.entries(plan.summary.byRule)) {
    assert.equal(n, plan.items.filter((i: { ruleId: string }) => i.ruleId === ruleId).length)
  }
  assert.equal(plan.summary.affectedBlocks, new Set(plan.items.map((i: { blockId: string }) => i.blockId)).size)

  const coverage = JSON.parse(readFileSync(join(outDir, 'format/coverage.json'), 'utf8'))
  assert.equal(coverage.totalBlocks, bm.blocks.length)
  const rules = JSON.parse(readFileSync(join(outDir, 'format/rules.json'), 'utf8'))
  assert.equal(rules.requestId, 'req-1')
  const conflicts = JSON.parse(readFileSync(join(outDir, 'format/conflicts.json'), 'utf8'))
  assert.ok(Array.isArray(conflicts.conflicts))
  const needs = JSON.parse(readFileSync(join(outDir, 'format/needs-review.json'), 'utf8'))
  assert.ok(Array.isArray(needs.needsReview))
})
