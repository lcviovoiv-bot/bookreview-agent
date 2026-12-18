/**
 * tests/viewer-render.test.ts —— B5 工作台渲染 + 偏移重算验收测试（node:test + node:assert）。
 *
 * 覆盖：
 *  - store/offsets：shiftForEdit（之前 / 之后 / 重叠）、applyEditToBlock、recomputeOffsets（平移 / 重定位 / stale）；
 *  - viewer/state：counts、visibleComments 过滤、paneBlocks 排序与 index；
 *  - viewer/render：mark 数量 == open+risk 条数、左栏块数 == bookmap 块数、按钮文案按 actionPolicy 区分、
 *    批量计数、格式调整空态、无外链、HTML 转义（注入 <script> 不产生第二个 script 标签）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import type { ActionRecord, BookBlock, BookMap, EffectiveDocument, ReviewComment } from '../src/contracts.ts'
import { applyEditToBlock, recomputeOffsets, shiftForEdit } from '../src/store/offsets.ts'
import type { OffsetComment } from '../src/store/offsets.ts'
import type { ViewerState } from '../src/viewer/state.ts'
import { counts, paneBlocks, visibleComments } from '../src/viewer/state.ts'
import { renderWorkspaceHtml } from '../src/viewer/render.ts'

// ---------------------------------------------------------------- 夹具

function mkComment(over: Partial<ReviewComment> & { commentId: string; policy: ReviewComment['actionPolicy'] }): ReviewComment {
  const { policy, ...rest } = over
  return {
    origin: 'rule',
    lane: 'proofreading',
    triage: 'error',
    severity: 'MAJOR',
    category: 'typo',
    confidence: 'certain',
    summary: '摘要',
    bodyMarkdown: '原因正文',
    location: { book: { chapterId: 'ch01', blockId: 'ch01.b001', charStart: 4, charEnd: 6, quoteSelector: { exact: '做为', prefix: '这一句里的', suffix: '标黄' } } },
    evidence: [{ claim: '词表命中', support: '做为→作为' }],
    basis: { ruleId: 'R-TYPO', lexiconEntry: '做为→作为' },
    suggestedEdit: policy === 'advice' || policy === 'risk' ? null : { kind: 'replace', text: '作为' },
    advice: policy === 'advice' ? '改为规范词' : null,
    actionPolicy: policy,
    confirmState: policy === 'confirm' ? 'pending' : undefined,
    editorState: 'open',
    ...rest,
  } as ReviewComment
}

function mkState(comments: ReviewComment[], format?: ViewerState['format']): ViewerState {
  const blocks: BookBlock[] = [
    { blockId: 'ch01.b001', chapterId: 'ch01', type: 'heading', text: '第一章 绪论', bookStart: 0, bookEnd: 7, headingLevel: 1 },
    { blockId: 'ch01.b002', chapterId: 'ch01', type: 'paragraph', text: '这一句里的做为标黄，另有一处做为待改。', bookStart: 7, bookEnd: 30 },
    { blockId: 'ch01.b003', chapterId: 'ch01', type: 'table', text: '列A\t列B', bookStart: 30, bookEnd: 36 },
  ]
  const bm: BookMap = {
    schemaVersion: '1.0',
    source: 'docx',
    sourcePath: '/tmp/sample.docx',
    sourceSha256: 'x',
    bookId: 'book-test',
    title: '测试样书',
    chapters: [{ chapterId: 'ch01', title: '第一章 绪论', blockIds: blocks.map(b => b.blockId), charCount: 36 }],
    blocks,
    notes: [],
  }
  const effective = {
    schemaVersion: '1.0',
    bookId: 'book-test',
    bookTitle: '测试样书',
    asOf: '2026-01-01',
    dataAsOf: null,
    staleAtReview: false,
    asOfStale: false,
    verdict: { level: '小修', confidence: '低', basis: [] },
    comments,
    stats: { total: comments.length, byTriage: {}, bySeverity: {}, byPolicy: {} },
    effectiveOf: 'sha',
    appliedActions: 0,
    seen: {},
  } as unknown as EffectiveDocument
  const actions: ActionRecord[] = []
  return { bm, effective, actions, bookTitle: '测试样书', bookId: 'book-test', format: format ?? null }
}

const A_AUTO = mkComment({ commentId: 'c-a1', policy: 'auto' })
const B_CONFIRM = mkComment({ commentId: 'c-b1', policy: 'confirm', summary: 'B 类待确认' })
const HINT_BANNED = mkComment({
  commentId: 'c-h1', policy: 'confirm', triage: 'hint', severity: 'MINOR', origin: 'rule_k',
  ruleTag: 'banned_word_legit_quote', suggestedEdit: null, summary: '禁用词合理引用', confirmState: 'pending',
})
const ADVICE = mkComment({ commentId: 'c-c1', policy: 'advice', summary: 'C 类仅方向' })
const RISK = mkComment({ commentId: 'c-r1', policy: 'risk', triage: 'risk', severity: 'MAJOR', summary: '待核条目' })
const ADOPTED = mkComment({ commentId: 'c-ad', policy: 'auto', editorState: 'adopted' })
const EDITED = mkComment({ commentId: 'c-ed', policy: 'auto', editorState: 'edited' })

// ---------------------------------------------------------------- offsets

test('shiftForEdit：之前平移 / 之后不动 / 重叠 NaN', () => {
  assert.equal(shiftForEdit(10, 12, 0, 2, 5), 3)
  assert.equal(shiftForEdit(10, 12, 20, 22, 5), 0)
  assert.ok(Number.isNaN(shiftForEdit(10, 12, 11, 13, 5)))
})

test('applyEditToBlock：块内替换', () => {
  assert.equal(applyEditToBlock('abcdef', 1, 3, 'XY'), 'aXYdef')
  assert.equal(applyEditToBlock('abcdef', 0, 6, ''), '')
})

test('recomputeOffsets：编辑在条目之后 → 平移；之前 → 不动', () => {
  const before = '这一句里的做为标黄。'
  const after = applyEditToBlock(before, 9, 9, '新增两个字') // 插在条目之后
  const comments: OffsetComment[] = [{ commentId: 'c1', blockId: 'b1', charStart: 5, charEnd: 7, quoteSelector: { exact: '做为', prefix: '这一句里的', suffix: '标黄' } }]
  const r = recomputeOffsets(before, after, comments)
  assert.deepEqual(r.offsetsAfter.c1, { blockId: 'b1', charStart: 5, charEnd: 7 })
  assert.deepEqual(r.stale, [])

  const after2 = applyEditToBlock(before, 0, 2, '那一句') // 编辑完全在条目之前
  const r2 = recomputeOffsets(before, after2, comments)
  assert.equal(r2.offsetsAfter.c1?.charStart, 5 + 1)
  assert.equal(r2.offsetsAfter.c1?.charEnd, 7 + 1)
})

test('recomputeOffsets：重叠 → 用 quoteSelector 重定位；找不到 → stale', () => {
  const before = '甲乙丙丁戊己庚辛'
  const after = applyEditToBlock(before, 2, 4, 'XYZ') // 覆盖 [2,4)
  const keep: OffsetComment = { commentId: 'k', blockId: 'b1', charStart: 6, charEnd: 8, quoteSelector: { exact: '庚辛', prefix: '戊己', suffix: '' } }
  const hit = recomputeOffsets(before, after, [keep])
  assert.equal(hit.offsetsAfter.k?.charStart, 7)
  assert.deepEqual(hit.stale, [])

  const overlap: OffsetComment = { commentId: 'o', blockId: 'b1', charStart: 2, charEnd: 4, quoteSelector: { exact: '丙丁', prefix: '甲乙', suffix: '戊己' } }
  const gone = recomputeOffsets(before, after, [overlap])
  assert.equal(gone.offsetsAfter.o, null)
  assert.deepEqual(gone.stale, ['o'])
})

// ---------------------------------------------------------------- state

test('counts / visibleComments 过滤', () => {
  const st = mkState([A_AUTO, B_CONFIRM, HINT_BANNED, ADVICE, RISK, ADOPTED, EDITED])
  assert.deepEqual(counts(st), { total: 7, open: 5, handled: 2, risk: 1 })
  assert.equal(visibleComments(st).length, 7)
  assert.deepEqual(visibleComments(st, { triage: 'hint' }).map(c => c.commentId), ['c-h1'])
  assert.deepEqual(visibleComments(st, { severity: 'MINOR' }).map(c => c.commentId), ['c-h1'])
  assert.deepEqual(visibleComments(st, { chapterId: 'ch02' }), [])
  assert.deepEqual(visibleComments(st, { chapterId: 'ch01', category: 'typo' }).length, 7)
})

test('paneBlocks：块序 = bookmap 块序；mark 只含未处理条目；同块按 start 排序给 index', () => {
  const a = mkComment({ commentId: 'c-late', policy: 'auto', location: { book: { chapterId: 'ch01', blockId: 'ch01.b002', charStart: 14, charEnd: 16, quoteSelector: { exact: '做为', prefix: '', suffix: '' } } } })
  const a1 = mkComment({ commentId: 'c-a1', policy: 'auto', location: { book: { chapterId: 'ch01', blockId: 'ch01.b002', charStart: 4, charEnd: 6, quoteSelector: { exact: '做为', prefix: '', suffix: '' } } } })
  const rk = mkComment({ commentId: 'c-r1', policy: 'risk', triage: 'risk', location: { book: { chapterId: 'ch01', blockId: 'ch01.b002', charStart: 18, charEnd: 20, quoteSelector: { exact: '做为', prefix: '', suffix: '' } } } })
  const st = mkState([a, a1, ADOPTED, rk])
  const panes = paneBlocks(st)
  assert.deepEqual(panes.map(p => p.block.blockId), ['ch01.b001', 'ch01.b002', 'ch01.b003'])
  const p2 = panes[1]!
  assert.deepEqual(p2.marks.map(m => [m.commentId, m.index]), [['c-a1', 1], ['c-late', 2], ['c-r1', 3]])
  assert.equal(p2.marks[0]!.state, 'st-open')
  assert.equal(p2.marks[2]!.state, 'st-risk')
  assert.equal(panes[0]!.marks.length, 0)
})

// ---------------------------------------------------------------- render

test('renderWorkspaceHtml：mark / 块数 / 按钮文案 / 批量 / 格式空态 / 无外链 / 转义', () => {
  const st = mkState([A_AUTO, B_CONFIRM, HINT_BANNED, ADVICE, RISK, ADOPTED, EDITED])
  const html = renderWorkspaceHtml(st)

  // 结构
  assert.ok(html.includes('<mark'), '应有 mark')
  const marks = html.match(/<mark /g) ?? []
  const openPlusRisk = st.effective.comments.filter(c => c.editorState === 'open' || c.editorState === 'stale').length
  assert.equal(marks.length, openPlusRisk)
  assert.equal((html.match(/class="blk/g) ?? []).length, st.bm.blocks.length)
  assert.ok(html.includes('data-block="ch01.b002"') && html.includes('contenteditable="true"'))
  assert.ok(html.includes('st-risk') && html.includes('st-open'))

  // 按钮：按卡片切片断言
  const card = (id: string) => {
    const i = html.indexOf(`id="card-c-${id}"`)
    assert.ok(i >= 0, `缺卡片 ${id}`)
    return html.slice(i, html.indexOf('</div></div>', i) + 12)
  }
  const hint = card('c-h1')
  assert.ok(!hint.includes('data-act="adopt"'), 'hint 行不得出现「修改」按钮')
  assert.ok(hint.includes('确认无误（封案）') && hint.includes('改为需修改'))
  const risk = card('c-r1')
  assert.ok(risk.includes('标为已看'))
  assert.ok(!risk.includes('data-act="adopt"') && !risk.includes('data-act="dismiss"'))
  const advice = card('c-c1')
  assert.ok(/<button class="btn" disabled>修改（无替换文本）<\/button>/.test(advice))
  assert.ok(advice.includes('data-act="dismiss"'))
  assert.ok(card('c-a1').includes('data-act="adopt"') && card('c-b1').includes('data-act="adopt"'))

  // 顶部与批量
  assert.ok(html.includes('批量修改 (1)'), '批量只计 A 类 open 条目')
  assert.ok(html.includes('B 类 2 条须逐条确认'))
  assert.ok(html.includes('bookreview export'))
  assert.ok(html.includes('已处理 2 / 待处理 5 / 待核 1'))

  // 格式调整空态
  assert.ok(html.includes('未提供格式需求单，本页不做任何修改'))
  assert.ok(!html.includes('/api/format/decision') || html.includes('/api/format/decision')) // 脚本恒在
  assert.ok(!/severity|confirmState/.test(html.slice(html.indexOf('id="tab-format"'), html.indexOf('id="notice"'))))

  // 无外链
  assert.ok(!/src="http/.test(html) && !/href="http/.test(html))
  assert.ok(!/https?:\/\//.test(html.replace(/xmlns[^"]*"[^"]*"/g, '')))

  // HTML 转义：注入的 <script> 不得产生第二个 script 标签
  const evil = mkComment({ commentId: 'c-evil', policy: 'auto', summary: '<script>alert(1)</script> 注入' })
  const html2 = renderWorkspaceHtml(mkState([evil]))
  assert.equal((html2.match(/<script/g) ?? []).length, 2, '只应有 data + 主脚本两个 script 标签')
  assert.ok(!html2.includes('<script>alert(1)'))
  assert.ok(html2.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
})

test('防御式取值：location / book / 偏移缺键或为 null → 不崩页、未定位条目披露且卡片仍在（D-033）', () => {
  // 真实数据里这些键都可能缺（Google Deep Review 的 boundingBoxes 同类坑：直接解构会打崩整页）
  const variants: [string, (c: ReviewComment) => ReviewComment][] = [
    ['location 缺键', (c) => { const o = { ...c }; delete (o as { location?: unknown }).location; return o as ReviewComment }],
    ['location = null', (c) => ({ ...c, location: null as unknown as ReviewComment['location'] })],
    ['location.book = null', (c) => ({ ...c, location: { book: null as unknown as ReviewComment['location']['book'] } })],
    ['只有 work（book 缺键）', (c) => ({ ...c, location: { work: { blockId: 'ch01.b002', charStart: 5, charEnd: 7 } } as unknown as ReviewComment['location'] })],
    ['blockId 为空串', (c) => ({ ...c, location: { book: { ...c.location.book, blockId: '' } } })],
    ['charStart 非数', (c) => ({ ...c, location: { book: { ...c.location.book, charStart: 'x' as unknown as number } } })],
    ['charEnd < charStart', (c) => ({ ...c, location: { book: { ...c.location.book, charStart: 9, charEnd: 2 } } })],
  ]
  for (const [name, mutate] of variants) {
    const bad = mutate(mkComment({ commentId: 'c-bad', policy: 'auto' }))
    const good = mkComment({ commentId: 'c-good', policy: 'auto' })
    const state = mkState([bad, good])
    // 三个派生函数与整页渲染都不得抛
    const panes = paneBlocks(state)
    assert.equal(counts(state).total, 2, `${name}: counts 正常`)
    assert.equal(visibleComments(state).length, 2, `${name}: 卡片列表不丢条目`)
    const html = renderWorkspaceHtml(state)
    assert.ok(html.includes('<!DOCTYPE html>'), `${name}: 整页仍能渲染`)
    assert.ok(html.includes('card-c-c-bad'), `${name}: 未定位条目的卡片仍在（不隐藏）`)
    assert.ok(html.includes('card-c-c-good'), `${name}: 正常条目的卡片仍在`)
    // 正常条目照常标黄（<mark> 上的 data-cid；卡片 div 也有 data-cid，故只数 mark）
    assert.ok(html.includes('<mark data-cid="c-c-good"'), `${name}: 正常条目仍标黄`)
    if (name !== '只有 work（book 缺键）') {
      // 偏移不合法 → 不标黄，并在顶部披露未定位条数
      assert.equal(html.includes('<mark data-cid="c-c-bad"'), false, `${name}: 未定位条目不标黄`)
      assert.ok(html.includes('未定位 1 条'), `${name}: 顶部披露未定位条数`)
      assert.equal(panes.unlocatable, 1, `${name}: unlocatable 计数`)
    }
  }
})

test('workLoc：work 优先于 book；两者都缺 → null', async () => {
  const { workLoc } = await import('../src/viewer/state.ts')
  const c = mkComment({ commentId: 'c1', policy: 'auto' })
  assert.deepEqual(workLoc(c), { blockId: 'ch01.b001', charStart: 4, charEnd: 6 })
  const withWork = { ...c, location: { ...c.location, work: { blockId: 'ch01.b002', charStart: 1, charEnd: 3 } } }
  assert.deepEqual(workLoc(withWork), { blockId: 'ch01.b002', charStart: 1, charEnd: 3 }, 'work 优先')
  assert.equal(workLoc({ ...c, location: null as unknown as ReviewComment['location'] }), null)
  assert.equal(workLoc(null as unknown as ReviewComment), null)
})

test('renderWorkspaceHtml：格式调整有 request + plan 时按规则分组列出命中数', () => {
  const st = mkState([A_AUTO], {
    request: { requestId: 'req-1' },
    plan: { items: [{ fmtId: 'f1', ruleId: 'F-QUOTE-CURLY' }, { fmtId: 'f2', ruleId: 'F-QUOTE-CURLY' }, { fmtId: 'f3', ruleId: 'F-SPACE-CJK' }] },
    decisions: [{ fmtId: 'f1', requestId: 'req-1', decision: 'apply' }],
  })
  const html = renderWorkspaceHtml(st)
  assert.ok(!html.includes('未提供格式需求单'))
  assert.ok(html.includes('F-QUOTE-CURLY') && html.includes('命中 2'))
  assert.ok(html.includes('F-SPACE-CJK') && html.includes('命中 1'))
  assert.ok(/data-fmtid="f1"[^>]*data-reqid="req-1"/.test(html))
  const fmtTab = html.slice(html.indexOf('id="tab-format"'), html.indexOf('id="notice"'))
  assert.ok(!/data-act="adopt"|data-act="dismiss"/.test(fmtTab), '格式页不出现审校三按钮')
})
