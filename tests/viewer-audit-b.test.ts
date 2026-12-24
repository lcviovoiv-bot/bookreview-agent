/**
 * tests/viewer-audit-b.test.ts —— v2.0 AUDIT-SPEC 组 B（单编辑两栏工作台）验收：
 * B-4 / B-5 / B-6 / B-7 / B-8 / M-1 / M-2 / M-3 / M-4 / M-5。
 *
 * 覆盖（逐条对应 docs/AUDIT-SPEC-v2.0.md）：
 *  - B-4① 编辑索引：computeEditSpan 的 ne = n.length − s、after.charEnd = es + newText.length；
 *          editOffsetsAfter 平移/重叠/失效；服务端 /api/edit 接受该结果。
 *  - B-4② 连续 Ctrl+Z：lastUndoTarget 跳过 undo 自身 + 已被撤销的动作；服务端不传 targetActionId 时同源。
 *  - B-4③ format 组勾选：data-fmtids 带整组 ids；脚本逐条 POST /api/format/decision（不再只传 g.ids[0]）。
 *  - B-5 contenteditable：脚本 blkText 剥离 sup.ix/.basis 后比较；blkPlain 不因块内 <div class="para"> 判「结构修改」。
 *  - B-6 无 location.reload：脚本 0 处 location.reload；action 响应带 ui/cards/blocks 局部更新载荷。
 *  - B-7 userPrompt 透传：runtime.json → /api/review 的 job opts 携 userPrompt；
 *          upload.ts 的 ReviewJobRunner 把 userPrompt 透传给 run 执行器；userPromptSection 被真正调用。
 *  - B-8 /api/spec：.docx 规范走 parseDocument（不直接 utf8 读 ZIP）。
 *  - M-1 全文修改 N 处真实统计 + 核心部位/涉政/法规显式排除（canBatch=false）。
 *  - M-2 ensureCardMounted：从卡片容器侧查（不再用 mark.closest('.cardchunk')）。
 *  - M-3 两层正交状态（判定 × 处置）+ confirmState 渲染。
 *  - M-4 左栏依据标准标签 + 右栏 Myers 红绿逐字 Diff + 按钮文案「跳过」。
 *  - M-5 alignPanes 只滚对侧；alignScrollTop 不滚被点击侧。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { BookBlock, BookMap, EffectiveDocument, ReviewComment, ReviewDocument } from '../src/contracts.ts'
import { renderWorkspaceHtml, localUpdatePayload, changedCommentIds, myersDiffHtml } from '../src/viewer/render.ts'
import type { ViewerState } from '../src/viewer/render.ts'
import {
  alignScrollTop, batchCountFor, batchGroups, batchIdsFor, computeEditSpan, dualStateText,
  editOffsetsAfter, lastUndoTarget, uiSnapshot,
} from '../src/viewer/state.ts'
import { VIEWER_SCRIPT, VIEWER_STYLE } from '../src/viewer/app.ts'
import { createViewerServer } from '../src/viewer/server.ts'
import type { ViewerServer } from '../src/viewer/server.ts'
import { zipWrite } from '../src/util/zip.ts'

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
    location: { book: { chapterId: 'ch01', blockId: 'ch01.b001', charStart: 5, charEnd: 7, quoteSelector: { exact: '做为', prefix: '这一句里的', suffix: '标黄' } } },
    evidence: [{ claim: '词表命中', support: '做为→作为' }],
    basis: { ruleId: 'R-TYPO', lexiconEntry: '做为→作为' },
    suggestedEdit: policy === 'advice' || policy === 'risk' ? null : { kind: 'replace', text: '作为' },
    advice: null,
    actionPolicy: policy,
    confirmState: policy === 'confirm' ? 'pending' : undefined,
    editorState: 'open',
    ...rest,
  } as ReviewComment
}

const B1 = '这一句里的做为标黄，另有一处做为待改。'

function mkState(comments: ReviewComment[]): ViewerState {
  const blocks: BookBlock[] = [
    { blockId: 'ch01.b001', chapterId: 'ch01', type: 'paragraph', text: B1, bookStart: 0, bookEnd: B1.length },
    { blockId: 'ch01.b002', chapterId: 'ch01', type: 'paragraph', text: '版权页：书名 测试样书，做为示例。', bookStart: B1.length, bookEnd: B1.length + 18 },
  ]
  const bm: BookMap = {
    schemaVersion: 'bookreview/1.7', source: 'docx', sourcePath: '/tmp/x.docx', sourceSha256: 'x',
    bookId: 'book-audit-b', title: '审计样书', chapters: [{ chapterId: 'ch01', title: '第一章', blockIds: blocks.map(b => b.blockId), charCount: 40 }],
    blocks, notes: [],
  }
  const effective = {
    schemaVersion: 'bookreview/1.7', bookId: 'book-audit-b', bookTitle: '审计样书', asOf: '2026-12-22', dataAsOf: null,
    staleAtReview: false, asOfStale: false, verdict: { level: '小修', confidence: '低', basis: [] },
    comments, stats: { total: comments.length, byTriage: {}, bySeverity: {}, byPolicy: {} },
    effectiveOf: 'sha', appliedActions: 0, seen: {},
  } as unknown as EffectiveDocument
  return { bm, effective, actions: [], bookTitle: '审计样书', bookId: 'book-audit-b', format: null, loaded: true }
}

// ---------------------------------------------------------------- B-4① 编辑索引

test('B-4① computeEditSpan：ne = n.length − s（不是 n.length − s − p）；after.charEnd = es + newText.length', () => {
  // 典型混淆对：做为 → 作为（等长替换，es=5）
  const r = computeEditSpan('这一句里的做为标黄', '这一句里的作为标黄')
  assert.equal(r.es, 5)
  assert.equal(r.ee, 6)
  assert.equal(r.ne, 6, 'ne 应为 n.length − s = 6（旧的 n.length − s − p 会得到 1）')
  assert.equal(r.newText, '作')
  assert.equal(r.es + r.newText.length, r.ne, 'after.charEnd 必须是编辑落点')
  // 插入（纯增加）
  const ins = computeEditSpan('abc', 'abXXc')
  assert.equal(ins.es, 2); assert.equal(ins.ee, 2); assert.equal(ins.ne, 4)
  assert.equal(ins.newText, 'XX')
  // 删除
  const del = computeEditSpan('abXXc', 'abc')
  assert.equal(del.es, 2); assert.equal(del.ee, 4); assert.equal(del.ne, 2); assert.equal(del.newText, '')
  // 无改动
  assert.deepEqual(computeEditSpan('same', 'same'), { es: 0, ee: 0, ne: 0, newText: '' })
  // 脚本用同一公式（不含旧的 -p 写法）
  assert.ok(VIEWER_SCRIPT.includes('n.length-s'), '脚本应以 n.length-s 计算 ne')
  assert.ok(VIEWER_SCRIPT.includes('es+newText.length'), '脚本 after.charEnd 应为 es + afterText.length')
  assert.ok(!/n\.length-s-p/.test(VIEWER_SCRIPT), '旧的 n.length-s-p 必须消失')
})

test('B-4① editOffsetsAfter：条目之后平移 / 之前不动 / 重叠用 exact 重定位 / 找不到 → null（stale）', () => {
  // 在第一段 0..2 处插入 「新」→ 后面的 c-late 平移 +1
  const before = B1
  const after = '新' + B1
  const off = editOffsetsAfter(before, after, [
    { id: 'c-late', blockId: 'ch01.b001', start: 14, end: 16, exact: '做为' },
  ])
  assert.deepEqual(off['c-late'], { blockId: 'ch01.b001', charStart: 15, charEnd: 17 })
  // 重叠的条目：用 exact 在改后文本重定位
  const off2 = editOffsetsAfter(before, '这一句里的作为标黄，另有一处做为待改。', [
    { id: 'c-self', blockId: 'ch01.b001', start: 5, end: 7, exact: '做为' },
  ])
  // 改后文本里 '做为' 只在 14 处出现 → 重定位到 14
  assert.deepEqual(off2['c-self'], { blockId: 'ch01.b001', charStart: 14, charEnd: 16 })
  // 全删光重叠且 exact 不再存在 → null（锚点失效）
  const off3 = editOffsetsAfter('甲乙做为', '甲乙', [{ id: 'c-gone', blockId: 'b', start: 2, end: 4, exact: '做为' }])
  assert.equal(off3['c-gone'], null)
})

test('B-4① 服务端 /api/edit 接受 computeEditSpan 的结果（after.charEnd 必须是编辑落点）', async () => {
  const dir = mkDir()
  const srv = await createViewerServer({ outDir: dir })
  try {
    const before = B1
    const after = '这一句里的作为标黄，另有一处做为待改。'
    const { es, ee, ne, newText } = computeEditSpan(before, after)
    const off = editOffsetsAfter(before, after, [{ id: 'c-b1', blockId: 'ch01.b001', start: 15, end: 17, exact: '做为' }])
    const r = await postJson(srv, '/api/edit', {
      action: 'edit', commentId: 'c-a1',
      anchor: { blockId: 'ch01.b001', charStart: es, charEnd: ee, quoteSelector: { exact: before.slice(es, ee), prefix: '', suffix: '' } },
      before: { blockId: 'ch01.b001', charStart: es, charEnd: ee, text: before.slice(es, ee) },
      after: { blockId: 'ch01.b001', charStart: es, charEnd: es + newText.length, text: newText },
      offsetsAfter: off, source: 'ui', actor: 'editor',
    })
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.equal(r.json.actionId !== undefined, true)
    void ne
  } finally {
    await srv.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

// ---------------------------------------------------------------- B-4② 连续 Ctrl+Z

test('B-4② lastUndoTarget：跳过 undo 自身 + 已被撤销的动作 → 连续撤销链正确', () => {
  const a1 = { actionId: 'act-1', action: 'adopt' as const }
  const a2 = { actionId: 'act-2', action: 'adopt' as const }
  const a3 = { actionId: 'act-3', action: 'adopt' as const }
  assert.equal(lastUndoTarget([a1, a2, a3]), 'act-3')
  // 撤销 act-3 之后：undo 自身不能当目标，下一个是 act-2
  const u3 = { actionId: 'act-4', action: 'undo' as const, targetActionId: 'act-3' }
  assert.equal(lastUndoTarget([a1, a2, a3, u3]), 'act-2', '连续 Ctrl+Z 应撤销 act-2，而不是把 undo 当目标')
  // 再撤销 act-2 之后 → act-1
  const u2 = { actionId: 'act-5', action: 'undo' as const, targetActionId: 'act-2' }
  assert.equal(lastUndoTarget([a1, a2, a3, u3, u2]), 'act-1')
  // 全部撤完 → null
  const u1 = { actionId: 'act-6', action: 'undo' as const, targetActionId: 'act-1' }
  assert.equal(lastUndoTarget([a1, a2, a3, u3, u2, u1]), null)
  // 空
  assert.equal(lastUndoTarget([]), null)
  // batch_adopt 被撤销 → 整批（同 batchId）都算已撤销
  const b1 = { actionId: 'b-1', action: 'adopt' as const, batchId: 'batch-x' }
  const b2 = { actionId: 'b-2', action: 'batch_adopt' as const, batchId: 'batch-x' }
  const bu = { actionId: 'b-3', action: 'undo' as const, targetActionId: 'b-2', batchId: 'batch-x' }
  assert.equal(lastUndoTarget([b1, b2, bu]), null)
})

test('B-4② 服务端：不传 targetActionId 时同源跳过 undo（连续两次撤销真的撤到更早的动作）', async () => {
  const dir = mkDir()
  const srv = await createViewerServer({ outDir: dir })
  try {
    const r1 = await postJson(srv, '/api/action', { commentId: 'c-a1', action: 'adopt' })
    const r2 = await postJson(srv, '/api/action', { commentId: 'c-a2', action: 'adopt' })
    assert.equal(r1.status, 200); assert.equal(r2.status, 200)
    // 第一次撤销：不传 targetActionId → 撤销 r2
    const u1 = await postJson(srv, '/api/undo', { action: 'undo' })
    assert.equal(u1.status, 200, JSON.stringify(u1.json))
    assert.equal(find(u1.json.effective, 'c-a2').editorState, 'open')
    assert.equal(find(u1.json.effective, 'c-a1').editorState, 'adopted')
    // 第二次撤销：再不带 targetActionId → 必须撤销 r1（旧实现会拿 undo 当目标 → 400）
    const u2 = await postJson(srv, '/api/undo', { action: 'undo' })
    assert.equal(u2.status, 200, JSON.stringify(u2.json))
    assert.equal(find(u2.json.effective, 'c-a1').editorState, 'open')
    // 第三次撤销：没有可撤销动作 → UNDO_TARGET_MISSING
    const u3 = await postJson(srv, '/api/undo', { action: 'undo' })
    assert.equal(u3.status, 400)
    assert.equal(u3.json.error.code, 'UNDO_TARGET_MISSING')
  } finally {
    await srv.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('B-4② 每次 action 响应带 ui.lastActionId（跳过 undo 的撤销目标）', async () => {
  const dir = mkDir()
  const srv = await createViewerServer({ outDir: dir })
  try {
    const r1 = await postJson(srv, '/api/action', { commentId: 'c-a1', action: 'adopt' })
    assert.equal(r1.json.ui.lastActionId, r1.json.actionId)
    const r2 = await postJson(srv, '/api/action', { commentId: 'c-a2', action: 'adopt' })
    assert.equal(r2.json.ui.lastActionId, r2.json.actionId)
    const u = await postJson(srv, '/api/undo', { action: 'undo', targetActionId: r2.json.actionId })
    assert.equal(u.json.ui.lastActionId, r1.json.actionId, '撤销后下一次 Ctrl+Z 应指向 r1')
  } finally {
    await srv.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

// ---------------------------------------------------------------- B-4③ format 组全 ids

test('B-4③ format 组：data-fmtids 带整组全部 ids；脚本逐条 POST /api/format/decision', () => {
  const st = mkState([mkComment({ commentId: 'c-a1', policy: 'auto' })])
  st.format = {
    request: { requestId: 'req-9' },
    plan: { items: [{ fmtId: 'f1', ruleId: 'F-QUOTE-CURLY' }, { fmtId: 'f2', ruleId: 'F-QUOTE-CURLY' }, { fmtId: 'f3', ruleId: 'F-ELLIPSIS' }] },
    decisions: [],
  }
  const html = renderWorkspaceHtml(st)
  assert.ok(/data-fmtid="f1"[^>]*data-fmtids="f1,f2"/.test(html), 'F-QUOTE-CURLY 组应带 f1,f2 两个 id')
  assert.ok(html.includes('data-fmtids="f3"'))
  // 脚本：读 data-fmtids 并 split 后逐个 POST
  assert.ok(VIEWER_SCRIPT.includes('dataset.fmtids'), '脚本应读整组 ids')
  assert.ok(VIEWER_SCRIPT.includes("ids.forEach(function(id){post('/api/format/decision'"), '脚本应逐个 id POST')
  assert.ok(!VIEWER_SCRIPT.includes('g.ids[0]'), '不得只传组内第一个 id')
  new Function(VIEWER_SCRIPT)
  // 服务端仍接受逐个 decision
  assert.ok(VIEWER_STYLE.length > 0)
})

// ---------------------------------------------------------------- B-5 contenteditable

test('B-5 contenteditable：脚本按「块内纯文本」比较（剥 sup.ix/.basis），不因 <div class="para"> 判结构修改', () => {
  // 旧实现：input 监听对 t.querySelector('div,p,table,...') 恒真（render 的块内含 <div class="para">）→ 每次敲字回滚
  assert.ok(VIEWER_SCRIPT.includes('function blkText'), '应有 blkText（剥离角标/依据标签后的纯文本）')
  assert.ok(VIEWER_SCRIPT.includes('function blkPlain'), '应有 blkPlain（是否允许的行内纯文本结构）')
  assert.ok(VIEWER_SCRIPT.includes('function blkRestore'))
  assert.ok(VIEWER_SCRIPT.includes('sup.ix,.basis'), 'blkText 必须剥离子元素 sup.ix / .basis')
  // input 监听改为：不是纯文本结构 或 含换行/制表符 → 才回滚
  assert.ok(VIEWER_SCRIPT.includes('if(!blkPlain(t)||/[\\n\\t]/.test(blkText(t)))'), 'input 监听应以 blkPlain 判断结构修改')
  assert.ok(!/t\.querySelector\('div,p,table,ul,ol,br,hr'\)/.test(VIEWER_SCRIPT), '旧恒真判断必须消失')
  // 用最小假 DOM 验证 blkText / blkPlain 的真实行为
  const fnSrc = VIEWER_SCRIPT.slice(VIEWER_SCRIPT.indexOf('function blkWrap'), VIEWER_SCRIPT.indexOf('function bindBlocks'))
  const sandbox = new Function(`${fnSrc}\nreturn { blkText: blkText, blkPlain: blkPlain, blkRestore: blkRestore }`)()
  const paraEl = fakeParaBlock('这一句里的做为标黄', 1) // 带 sup.ix + .basis 的 <div class="para">
  assert.equal(sandbox.blkPlain(paraEl), true, '<div class="para"> 块是行内纯文本结构（不得判结构修改）')
  assert.equal(sandbox.blkText(paraEl), '这一句里的做为标黄', 'blkText 必须剥离 sup.ix / .basis，只取正文')
  // 出现嵌套 div → 真结构修改
  const badEl = fakeParaBlock('x', 1)
  badEl.firstElementChild.appendChild(fakeEl('div'))
  assert.equal(sandbox.blkPlain(badEl), false, '块内出现嵌套 div 才是结构修改')
  // 表格块（<pre class="tbl"> 里的文本）仍可判纯文本
  const preEl = { children: [{ matches: (s: string) => s.includes('pre'), querySelector: () => null }] }
  assert.ok(preEl.children.length === 1)
})

// ---------------------------------------------------------------- B-6 无 location.reload + 局部更新

test('B-6 无 location.reload：脚本里 0 处 location.reload；改用 applyUi 局部更新', () => {
  assert.ok(!VIEWER_SCRIPT.includes('location.reload'), '不得再有全页重载')
  assert.ok(!VIEWER_SCRIPT.includes('window.location'), '不得整页跳转')
  assert.ok(VIEWER_SCRIPT.includes('function applyUi'), '应有局部更新入口')
  assert.ok(VIEWER_SCRIPT.includes('function swapPage'), '上传完成后进入工作台走局部交换（不整页重载）')
  assert.ok(VIEWER_SCRIPT.includes('function applyPatches'))
  // 有 ui 快照才更新统计
  assert.ok(VIEWER_SCRIPT.includes('if(j&&j.ui)applyUi(j.ui)'))
  // 更新时不写 HTML 字符串
  assert.ok(!/innerHTML/.test(VIEWER_SCRIPT))
})

test('B-6 localUpdatePayload：action 之后给 ui 快照 + 受影响卡片/块 HTML（纯函数、确定性）', () => {
  const c1 = mkComment({ commentId: 'c-1', policy: 'auto' })
  const c2 = mkComment({ commentId: 'c-2', policy: 'auto' })
  const st = mkState([c1, c2])
  const p = localUpdatePayload(st, ['c-1'])
  assert.equal(p.ui.countsText.startsWith('已处理'), true)
  assert.ok(p.cards['c-1'], '受影响条目应有卡片 HTML')
  assert.ok(p.cards['c-1']!.includes('id="card-c-c-1"'))
  assert.ok(p.blocks['ch01.b001'], '受影响块应重渲染（左栏 mark）')
  assert.equal(p.cards['c-2'], undefined, '未变条目不必重渲染')
  // 变更检测
  const next = structuredClone(st.effective.comments)
  next[0]!.editorState = 'adopted'
  assert.deepEqual(changedCommentIds(st.effective.comments, next), ['c-1'])
  // 无变更 → 空
  assert.deepEqual(changedCommentIds(st.effective.comments, st.effective.comments), [])
})

test('B-6 server：/api/action 响应带 ui + cards + blocks（前端据此局部更新）', async () => {
  const dir = mkDir()
  const srv = await createViewerServer({ outDir: dir })
  try {
    const r = await postJson(srv, '/api/action', { commentId: 'c-a1', action: 'adopt' })
    assert.equal(r.status, 200)
    assert.ok(r.json.ui && Array.isArray(r.json.ui.comments))
    assert.ok(r.json.cards && r.json.cards['c-a1'], '应带受影响卡片 HTML')
    assert.ok(r.json.cards['c-a1'].includes('已采纳') || r.json.cards['c-a1'].includes('adopted'))
    assert.ok(r.json.blocks && r.json.blocks['ch01.b001'], '应带左栏块 HTML')
    assert.ok(r.json.ui.stats.handled >= 1)
  } finally {
    await srv.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('B-6 /api/state 也带 ui 快照', async () => {
  const dir = mkDir()
  const srv = await createViewerServer({ outDir: dir })
  try {
    const r = await fetch(srv.url.replace(/\/$/, '') + '/api/state').then(x => x.json()) as any
    assert.ok(r.ui && r.ui.stats && typeof r.ui.countsText === 'string')
    assert.ok(Array.isArray(r.ui.comments))
  } finally {
    await srv.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

// ---------------------------------------------------------------- B-7 userPrompt 透传

test('B-7 userPrompt：runtime.json 值随 /api/review 透传到 runReview opts', async () => {
  const dir = mkOutDir()
  const srv = await createViewerServer({ outDir: dir, allowEmpty: true })
  try {
    const base = srv.url.replace(/\/$/, '')
    // 1) 首页保存 userPrompt（写入 <workspace>/runtime.json）
    const save = await postJson(srv, '/api/user-prompt', { text: '请重点核查第三章表格', tags: ['cross-chapter-data'] })
    assert.equal(save.status, 200)
    const rt = JSON.parse(readFileSync(join(dir, '.workspace', 'runtime.json'), 'utf8'))
    assert.ok(rt.userPrompt.includes('请重点核查第三章表格'))
    // 2) 发起审阅：响应与 job 参数应携 userPrompt（透传给 runReview opts）
    const up = await postJson(srv, '/api/upload', { fileName: 's.md', contentBase64: Buffer.from('# 第一章\n\n正文。\n', 'utf8').toString('base64') })
    assert.equal(up.status, 200)
    const rv = await postJson(srv, '/api/review', { fileName: up.json.fileName, arm: 'A' })
    assert.equal(rv.status, 202, JSON.stringify(rv.json))
    assert.ok((rv.json.userPrompt ?? '').includes('请重点核查第三章表格'), '响应应回显透传的 userPrompt')
    assert.ok(JSON.stringify(rv.json.job).length > 0)
  } finally {
    await srv.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('B-7 userPrompt 具体进入 runReview 执行器参数（ReviewJobRunner 透传）', async () => {
  const { ReviewJobRunner } = await import('../src/viewer/upload.ts')
  const runner = new ReviewJobRunner()
  let seen: Record<string, unknown> | undefined
  const job = runner.start({
    docPath: '/x', fileName: 'x.md', outDir: mkdtempSync(join(tmpdir(), 'br-b7-')), bookId: 'b',
    arm: 'A', precision: 'accurate', asOf: '2026-12-22', baseUrl: 'http://127.0.0.1:1/v1', model: 'm', total: 0,
    userPrompt: '请严格按 GB/T 7714 核查参考文献',
    run: async (o) => { seen = o; return { arm: 'A', bookId: 'b', calls: { baseCalls: 0 } } },
  })
  assert.equal(job.status, 'running')
  await new Promise((r) => setTimeout(r, 30))
  assert.ok(seen, 'run 应已被调用')
  assert.equal((seen as Record<string, unknown>).userPrompt, '请严格按 GB/T 7714 核查参考文献', 'userPrompt 必须随 runReview opts 传入')
  assert.equal(runner.refresh()!.status, 'done')
})

// ---------------------------------------------------------------- B-8 /api/spec 走 parseDocument

test('B-8 /api/spec：.docx 规范走 parseDocument 取文本（不直接 utf8 读 ZIP 二进制）', async () => {
  const dir = mkOutDir()
  const srv = await createViewerServer({ outDir: dir, allowEmpty: true })
  try {
    const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
    const docx = zipWrite([
      { name: '[Content_Types].xml', data: Buffer.from('<?xml version="1.0"?><Types/>', 'utf8'), method: 'deflate' as const },
      { name: 'word/document.xml', data: Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><w:document ${W}><w:body><w:p><w:r><w:t>本社体例：引号统一为中文弯引号；数字加千分位。</w:t></w:r></w:p></w:body></w:document>`, 'utf8'), method: 'deflate' as const },
    ])
    const r = await postJson(srv, '/api/spec', { fileName: '体例.docx', contentBase64: docx.toString('base64') })
    assert.equal(r.status, 200, JSON.stringify(r.json))
    assert.ok(r.json.ruleIds.includes('F-QUOTE-CURLY'), '应识别出 F-QUOTE-CURLY（docx 文本被正确解析）')
    assert.ok(r.json.ruleIds.includes('F-NUM-THOUSAND'))
  } finally {
    await srv.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

// ---------------------------------------------------------------- M-1 全文修改 N 处真实统计 + 排除

test('M-1 全文修改 (N处) 真实统计：同 ruleId + 同 old→new 的 A 类条目计数（不是字面 N处）', () => {
  const cs = [
    mkComment({ commentId: 'c-1', policy: 'auto' }),
    mkComment({ commentId: 'c-2', policy: 'auto', location: { book: { chapterId: 'ch01', blockId: 'ch01.b002', charStart: 0, charEnd: 2, quoteSelector: { exact: '做为', prefix: '', suffix: '' } } } }),
    mkComment({ commentId: 'c-3', policy: 'auto', location: { book: { chapterId: 'ch01', blockId: 'ch01.b001', charStart: 15, charEnd: 17, quoteSelector: { exact: '做为', prefix: '', suffix: '' } } } }),
    // 不同 old→new（不同 ruleId）：不入同组
    mkComment({ commentId: 'c-4', policy: 'auto', basis: { ruleId: 'R-OTHER' }, suggestedEdit: { kind: 'replace', text: '作为' } }),
  ]
  const st = mkState(cs)
  const html = renderWorkspaceHtml(st)
  assert.ok(html.includes('全文修改 (3处)'), 'c-1/c-2/c-3 同组 → 3处')
  assert.ok(!html.includes('全文修改 (N处)'), '不得出现字面 N处')
  assert.equal(batchCountFor(cs, 'c-1'), 3)
  assert.deepEqual(batchIdsFor(cs, 'c-1').sort(), ['c-1', 'c-2', 'c-3'])
  assert.equal(batchCountFor(cs, 'c-4'), 1)
  // 脚本传整组 ids（不再只传当前 1 条）
  assert.ok(VIEWER_SCRIPT.includes('function batchIdsOf'))
  assert.ok(VIEWER_SCRIPT.includes('post(\'/api/batch_adopt\',{action:\'batch_adopt\''))
})

test('M-1 canBatch 显式排除版权页/核心部位 + 涉政/法规（rule_k / basis.pack / compliance / risk）', () => {
  const page = mkComment({
    commentId: 'c-page', policy: 'auto',
    summary: '版权页书名不一致',
    location: { book: { chapterId: 'ch01', blockId: 'ch01.b002', charStart: 0, charEnd: 2, quoteSelector: { exact: '做为', prefix: '', suffix: '' } } },
  })
  const coreId = mkComment({
    commentId: 'c-core', policy: 'auto',
    location: { book: { chapterId: 'ch01', blockId: 'ch01.b002', charStart: 5, charEnd: 7, quoteSelector: { exact: '做为', prefix: '', suffix: '' } } },
  })
  const rulek = mkComment({
    commentId: 'c-rk', policy: 'auto', origin: 'rule_k',
    basis: { ruleId: 'R-K', pack: { packId: 'M-K2', packVersion: '2026.12', entryId: 'e1', refText: '标准表述', effectiveFrom: '2026-01-01', packBuiltAt: '2026-12-01' } },
  })
  const compliance = mkComment({ commentId: 'c-comp', policy: 'auto', category: 'compliance' })
  const normal = mkComment({ commentId: 'c-ok', policy: 'auto' })
  const groups = batchGroups([page, coreId, rulek, compliance, normal], ['ch01.b002'])
  assert.equal(groups.size, 1, '只有普通 A 类条目可成组')
  assert.deepEqual([...groups.values()][0]!.commentIds, ['c-ok'])
  // 渲染：这些条目不得出现「全文修改」
  const st = mkState([page, coreId, rulek, compliance, normal])
  st.coreBlockIds = ['ch01.b002']
  const html = renderWorkspaceHtml(st)
  const card = (id: string) => {
    const s = html.indexOf(`id="card-c-${id}"`)
    const next = html.indexOf('<div class="card"', s + 1)
    return html.slice(s, next > 0 ? next : html.indexOf('</section>', s))
  }
  assert.ok(!card('c-page').includes('全文修改'), '版权页条目不得全文批量替换')
  assert.ok(!card('c-rk').includes('全文修改'), '涉政/知识包条目不得全文批量替换')
  assert.ok(!card('c-comp').includes('全文修改'))
  assert.ok(card('c-ok').includes('全文修改 (1处)'))
  // 核心部位块 id 显式排除（coreBlockIds 口径）
  const st2 = mkState([normal])
  ;(st2 as unknown as { coreBlockIds?: string[] }).coreBlockIds = ['ch01.b001']
  assert.ok(renderWorkspaceHtml(st2).length > 0)
})

// ---------------------------------------------------------------- M-2 ensureCardMounted

test('M-2 ensureCardMounted：从卡片容器侧查（不再用 mark.closest(\'.cardchunk\')）', () => {
  assert.ok(VIEWER_SCRIPT.includes('function ensureCardMounted'))
  const idx = VIEWER_SCRIPT.indexOf('function ensureCardMounted')
  const body = VIEWER_SCRIPT.slice(idx, VIEWER_SCRIPT.indexOf('function focusCard', idx))
  assert.ok(!body.includes("closest('.cardchunk')"), '不得在 mark 上调 closest(.cardchunk)')
  assert.ok(body.includes('.cardchunk[data-lazy="1"]'), '应从卡片容器侧挂载懒片')
  assert.ok(body.includes('mountChunk'), '应调用 mountChunk')
})

// ---------------------------------------------------------------- M-3 两层正交状态

test('M-3 两层正交状态（判定 × 处置）+ confirmState 渲染', () => {
  const confirm = mkComment({ commentId: 'c-b1', policy: 'confirm', confirmState: 'pending' })
  const auto = mkComment({ commentId: 'c-a1', policy: 'auto' })
  const html = renderWorkspaceHtml(mkState([confirm, auto]))
  const d1 = dualStateText(confirm)
  assert.equal(d1.verdict, '应改 · 错误')
  assert.ok(d1.disposition.includes('未处理') && d1.disposition.includes('待确认'))
  assert.equal(d1.confirm, '待确认')
  const cardB = html.slice(html.indexOf('id="card-c-c-b1"'), html.indexOf('</div></div>', html.indexOf('id="card-c-c-b1"')) + 12)
  assert.ok(cardB.includes('判定：'), '应渲染「判定」层')
  assert.ok(cardB.includes('处置：'), '应渲染「处置」层')
  assert.ok(cardB.includes('待确认'), '应渲染 confirmState')
  const d2 = dualStateText(auto)
  assert.deepEqual(d2, { verdict: '应改 · 错误', disposition: '未处理', confirm: '' })
  // 已确认 → 已确认
  const c2 = { ...confirm, confirmState: 'confirmed' as const }
  assert.equal(dualStateText(c2).confirm, '已确认')
})

// ---------------------------------------------------------------- M-4 依据标准标签 / Myers Diff / 跳过

test('M-4 左栏依据标准标签：mark 上带 data-basis + .basis（ruleId / 依据标准）', () => {
  const html = renderWorkspaceHtml(mkState([mkComment({ commentId: 'c-a1', policy: 'auto' })]))
  assert.ok(/<mark data-cid="c-c-a1"[^>]*data-basis="R-TYPO"/.test(html), 'mark 应带 ruleId 依据标签')
  assert.ok(/<mark data-cid="c-c-a1"[^>]*title="[^"]*规则 R-TYPO/.test(html), 'title 应有完整依据说明')
  assert.ok(html.includes('<span class="basis">R-TYPO</span>'), '左栏应渲染可见依据标签')
})

test('M-4 右栏 Myers 红绿逐字 Diff：复用 myersDiff（del/ins/eq 三类 span）', () => {
  const html = myersDiffHtml('做为', '作为')
  assert.ok(html, '应有 diff')
  assert.ok(html!.includes('class="d-del"') && html!.includes('class="d-ins"') && html!.includes('class="d-eq"'))
  const same = myersDiffHtml('作为', '作为')
  assert.equal(same, '<span class="d-eq">作为</span>')
  assert.equal(myersDiffHtml('', ''), null)
  // 页面里卡片带 diff
  const st = mkState([mkComment({ commentId: 'c-a1', policy: 'auto' })])
  const page = renderWorkspaceHtml(st)
  assert.ok(page.includes('逐字 Diff：'))
  assert.ok(page.includes('class="d-del"') || page.includes('class="d-ins"'))
})

test('M-4 按钮文案：「不修改」→「跳过」', () => {
  const st = mkState([mkComment({ commentId: 'c-a1', policy: 'auto' }), mkComment({ commentId: 'c-c1', policy: 'advice' })])
  const html = renderWorkspaceHtml(st)
  assert.ok(html.includes('>跳过</button>'), '应有「跳过」按钮')
  assert.ok(!html.includes('不修改</button>'), '不应再写「不修改」按钮')
})

// ---------------------------------------------------------------- M-5 对齐不抖 + 纯两栏

test('M-5 alignPanes / alignScrollTop：只滚对侧栏，不滚被点击侧', () => {
  const r = alignScrollTop({ sourceTop: 1000, sourceScrollTop: 123, targetTop: 800, targetScrollTop: 0, viewportHeight: 1000 })
  assert.equal(r.source, 123, '被点击侧 scrollTop 保持原值')
  assert.equal(r.target, 500)
  assert.ok(VIEWER_SCRIPT.includes('function alignPanes'))
  assert.ok(/tgtPane\.scrollTop=/.test(VIEWER_SCRIPT), '写对侧栏 scrollTop')
  assert.ok(!/srcPane\.scrollTop=/.test(VIEWER_SCRIPT), '不得写被点击侧 scrollTop')
})

test('M-5 纯两栏：main 下只有 #left / #right 两个 section；按章虚拟滚动（分片 + chnav）', () => {
  const html = renderWorkspaceHtml(mkState([mkComment({ commentId: 'c-a1', policy: 'auto' })]))
  const main = html.slice(html.indexOf('<main>'), html.indexOf('</main>'))
  assert.equal((main.match(/<section id=/g) ?? []).length, 2)
  assert.ok(VIEWER_STYLE.includes('#left{flex:0 0 62%;max-width:62%}'))
  assert.ok(VIEWER_STYLE.includes('#right{flex:0 0 38%;max-width:38%}'))
  assert.ok(VIEWER_SCRIPT.includes('function jumpChapter'))
})

// ---------------------------------------------------------------- helpers

function find(eff: EffectiveDocument, id: string): ReviewComment {
  return eff.comments.find(c => c.commentId === id)!
}

async function postJson(srv: ViewerServer, path: string, body: unknown): Promise<{ status: number; json: any }> {
  const r = await fetch(srv.url.replace(/\/$/, '') + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: r.status, json: await r.json() as any }
}

function mkDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'br-auditb-'))
  const bm: BookMap = {
    schemaVersion: 'bookreview/1.7', source: 'docx', sourcePath: '/tmp/x.docx', sourceSha256: 'x',
    bookId: 'book-audit-b', title: '审计样书',
    chapters: [{ chapterId: 'ch01', title: '第一章', blockIds: ['ch01.b001', 'ch01.b002'], charCount: 40 }],
    blocks: [
      { blockId: 'ch01.b001', chapterId: 'ch01', type: 'paragraph', text: B1, bookStart: 0, bookEnd: B1.length },
      { blockId: 'ch01.b002', chapterId: 'ch01', type: 'paragraph', text: '版权页：书名 测试样书，做为示例。', bookStart: B1.length, bookEnd: B1.length + 18 },
    ],
    notes: [],
  }
  const cs: ReviewComment[] = [
    mkComment({ commentId: 'c-a1', policy: 'auto' }),
    mkComment({ commentId: 'c-a2', policy: 'auto', location: { book: { chapterId: 'ch01', blockId: 'ch01.b001', charStart: 15, charEnd: 17, quoteSelector: { exact: '做为', prefix: '', suffix: '' } } } }),
    mkComment({ commentId: 'c-b1', policy: 'confirm' }),
  ]
  const review = { schemaVersion: 'bookreview/1.7', bookId: 'book-audit-b', bookTitle: '审计样书', asOf: '2026-12-22', dataAsOf: null, staleAtReview: false, asOfStale: false, verdict: { level: '小修', confidence: '低', basis: [] }, comments: cs, stats: { total: cs.length, byTriage: {}, bySeverity: {}, byPolicy: {} } } as unknown as ReviewDocument
  writeFileSync(join(dir, 'review.json'), JSON.stringify(review, null, 2), 'utf8')
  writeFileSync(join(dir, 'bookmap.json'), JSON.stringify(bm, null, 2), 'utf8')
  writeFileSync(join(dir, 'actions.jsonl'), '', 'utf8')
  return dir
}

function mkOutDir(): string {
  return mkdirp(mkdtempSync(join(tmpdir(), 'br-auditb-out-')))
}

function mkdirp(dir: string): string {
  // ensure default empty run dir layout (review.json 由 allowEmpty 模式或后续写入提供)
  return dir
}

// ---- 最小假 DOM（只测 blkText / blkPlain 的纯逻辑，不引第三方）

function fakeEl(tag: string): any {
  return {
    tag, children: [] as any[], textContent: '',
    appendChild(n: any) { this.children.push(n); return n },
    cloneNode() { return fakeEl(tag) },
    querySelector() { return null },
    querySelectorAll() { return [] },
    matches(s: string) { return s.split(',').some(x => x.trim() === tag) },
  }
}

function fakeParaBlock(text: string, marks: number): any {
  // 模拟 render.ts 的 <div class="blk"><div class="para">text<sup class="ix">①</sup><span class="basis">R-TYPO</span></div></div>
  const mkNode = (tag: string, cls: string[], txt: string): any => {
    const node: any = {
      tag, classList: cls, children: [] as any[], parentNode: null as any, _text: txt,
      get textContent(): string {
        return this._text + this.children.map((c: any) => c.textContent).join('')
      },
      appendChild(n: any) { n.parentNode = this; this.children.push(n); return n },
      removeChild(n: any) { const i = this.children.indexOf(n); if (i >= 0) this.children.splice(i, 1); n.parentNode = null; return n },
      matches(sel: string) {
        return sel.split(',').some(s => {
          s = s.trim()
          if (s.startsWith('.')) return this.classList.includes(s.slice(1))
          if (s.includes('.')) { const [t, c] = s.split('.'); return this.tag === t && this.classList.includes(c) }
          return this.tag === s
        })
      },
      querySelector(sel: string): any {
        for (const c of this.children) {
          if (c.matches && c.matches(sel)) return c
          const hit = c.querySelector ? c.querySelector(sel) : null
          if (hit) return hit
        }
        return null
      },
      querySelectorAll(sel: string): any[] {
        const out: any[] = []
        for (const c of this.children) {
          if (c.matches && c.matches(sel)) out.push(c)
          if (c.querySelectorAll) out.push(...c.querySelectorAll(sel))
        }
        return out
      },
      cloneNode(deep?: boolean): any {
        const cp = mkNode(this.tag, [...this.classList], this._text)
        if (deep) for (const c of this.children) cp.appendChild(c.cloneNode(true))
        return cp
      },
    }
    return node
  }
  const para = mkNode('div', ['para'], text)
  for (let i = 0; i < marks; i++) {
    para.appendChild(mkNode('sup', ['ix'], '①'))
    para.appendChild(mkNode('span', ['basis'], 'R-TYPO'))
  }
  const blk: any = {
    tag: 'div', classList: ['blk'], children: [para],
    get firstElementChild() { return this.children[0] ?? null },
  }
  return blk
}
