/**
 * tests/viewer.test.ts —— B5 工作台 HTTP 服务验收（node:test + fetch，临时 outDir）。
 *
 * 覆盖：GET / 与 /api/state、adopt / dismiss / seen / mark_needs_fix / undo / override_severity /
 * batch_adopt / edit（服务端 recomputeOffsets 补 offsetsAfter）、review.json sha256 只读、
 * 重启后状态一致、format 支线、404 / 405 / 非法 JSON。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { BookBlock, BookMap, EffectiveDocument, ReviewComment, ReviewDocument } from '../src/contracts.ts'
import { createViewerServer } from '../src/viewer/index.ts'
import type { ViewerServer } from '../src/viewer/index.ts'

// ---------------------------------------------------------------- 夹具

const B1 = '这一句里的做为标黄，另一处做为待改。'
const B2 = '第二章　文献综述'
const B3 = '列A\t列B'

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
    advice: policy === 'advice' ? '改为规范词' : null,
    actionPolicy: policy,
    confirmState: policy === 'confirm' ? 'pending' : undefined,
    editorState: 'open',
    ...rest,
  } as ReviewComment
}

const COMMENTS: ReviewComment[] = [
  mkComment({ commentId: 'c-a1', policy: 'auto' }),
  mkComment({ commentId: 'c-b1', policy: 'confirm', summary: 'B 类待确认' }),
  mkComment({
    commentId: 'c-h1', policy: 'confirm', triage: 'hint', severity: 'MINOR', origin: 'rule_k',
    ruleTag: 'banned_word_legit_quote', suggestedEdit: null, summary: '禁用词合理引用', confirmState: 'pending',
  }),
  mkComment({ commentId: 'c-c1', policy: 'advice', summary: 'C 类仅方向' }),
  mkComment({ commentId: 'c-r1', policy: 'risk', triage: 'risk', severity: 'MAJOR', summary: '待核条目' }),
  mkComment({ commentId: 'c-ad', policy: 'auto', editorState: 'adopted', summary: '已采纳' }),
  // 同块另一条 open 条目（用于校验 edit 后的 offsetsAfter 平移）
  mkComment({
    commentId: 'c-late', policy: 'confirm',
    location: { book: { chapterId: 'ch01', blockId: 'ch01.b001', charStart: 14, charEnd: 16, quoteSelector: { exact: '做为', prefix: '，另一处', suffix: '待改' } } },
  }),
]

function mkBookmap(): BookMap {
  const blocks: BookBlock[] = [
    { blockId: 'ch01.b001', chapterId: 'ch01', type: 'paragraph', text: B1, bookStart: 0, bookEnd: B1.length },
    { blockId: 'ch01.b002', chapterId: 'ch01', type: 'heading', text: B2, bookStart: B1.length, bookEnd: B1.length + B2.length, headingLevel: 1 },
    { blockId: 'ch01.b003', chapterId: 'ch01', type: 'table', text: B3, bookStart: 40, bookEnd: 40 + B3.length },
  ]
  return {
    schemaVersion: '1.0',
    source: 'docx',
    sourcePath: '/tmp/sample.docx',
    sourceSha256: 'x',
    bookId: 'book-test',
    title: '测试样书',
    chapters: [{ chapterId: 'ch01', title: '第一章 绪论', blockIds: blocks.map(b => b.blockId), charCount: 50 }],
    blocks,
    notes: [],
  }
}

function mkReview(): ReviewDocument {
  return {
    schemaVersion: 'bookreview/1.7',
    bookId: 'book-test',
    bookTitle: '测试样书',
    asOf: '2026-01-01',
    dataAsOf: null,
    staleAtReview: false,
    asOfStale: false,
    verdict: { level: '小修', confidence: '低', basis: [] },
    comments: COMMENTS,
    stats: {
      total: COMMENTS.length,
      byTriage: { error: 5, suspected: 0, hint: 1, risk: 1 },
      bySeverity: { BLOCKER: 0, CRITICAL: 0, MAJOR: 6, MINOR: 1, SUGGESTION: 0 },
      byPolicy: { auto: 2, confirm: 3, advice: 1, risk: 1 },
    },
  }
}

function makeOutDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'br-viewer-'))
  writeFileSync(join(dir, 'review.json'), JSON.stringify(mkReview(), null, 2), 'utf8')
  writeFileSync(join(dir, 'bookmap.json'), JSON.stringify(mkBookmap(), null, 2), 'utf8')
  writeFileSync(join(dir, 'actions.jsonl'), '', 'utf8')
  return dir
}

const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex')
const lines = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8').split('\n').filter(l => l.trim().length > 0).length : 0)

async function post(srv: ViewerServer, path: string, body: unknown, raw = false): Promise<{ status: number; json: any }> {
  const res = await fetch(srv.url.replace(/\/$/, '') + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: raw ? (body as string) : JSON.stringify(body),
  })
  const text = await res.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { json = { raw: text } }
  return { status: res.status, json }
}

async function get(srv: ViewerServer, path: string): Promise<{ status: number; text: string; json: any }> {
  const res = await fetch(srv.url.replace(/\/$/, '') + path)
  const text = await res.text()
  let json: any = null
  try { json = JSON.parse(text) } catch { json = null }
  return { status: res.status, text, json }
}

const find = (eff: EffectiveDocument, id: string): ReviewComment => eff.comments.find(c => c.commentId === id)!

// ---------------------------------------------------------------- 测试

test('GET / 渲染工作台；GET /api/state 返回 actions 与 reviewSha256', async () => {
  const dir = makeOutDir()
  const srv = await createViewerServer({ outDir: dir })
  try {
    const html = await get(srv, '/')
    assert.equal(html.status, 200)
    assert.ok(html.text.includes('<mark'))
    assert.ok(html.text.includes('标为已看'))

    const st = await get(srv, '/api/state')
    assert.equal(st.status, 200)
    assert.equal(st.json.actions.length, 0)
    assert.equal(st.json.meta.reviewSha256, sha(join(dir, 'review.json')))
    assert.equal(st.json.meta.bookId, 'book-test')
    assert.equal(st.json.meta.format.hasRequest, false)
  } finally {
    await srv.close()
  }
})

test('adopt B 类 → actions.jsonl 追加一条，effective 确认并转 error；/api/state 一致', async () => {
  const dir = makeOutDir()
  const srv = await createViewerServer({ outDir: dir })
  try {
    const r = await post(srv, '/api/action', { commentId: 'c-b1', action: 'adopt', source: 'ui', actor: 'editor' })
    assert.equal(r.status, 200)
    assert.equal(r.json.ok, true)
    assert.equal(lines(join(dir, 'actions.jsonl')), 1)
    const c = find(r.json.effective, 'c-b1')
    assert.equal(c.confirmState, 'confirmed')
    assert.equal(c.triage, 'error')

    const st = await get(srv, '/api/state')
    assert.equal(st.json.actions.length, 1)
    assert.equal(find(st.json.effective, 'c-b1').confirmState, 'confirmed')
  } finally {
    await srv.close()
  }
})

test('dismiss / seen（risk 与非 risk）', async () => {
  const dir = makeOutDir()
  const srv = await createViewerServer({ outDir: dir })
  try {
    const d = await post(srv, '/api/action', { commentId: 'c-c1', action: 'dismiss' })
    assert.equal(d.status, 200)
    assert.equal(find(d.json.effective, 'c-c1').editorState, 'dismissed')

    const s = await post(srv, '/api/seen', { commentId: 'c-r1' })
    assert.equal(s.status, 200)
    assert.equal(s.json.effective.seen['c-r1'], true)

    const bad = await post(srv, '/api/seen', { commentId: 'c-a1' })
    assert.equal(bad.status, 400)
    assert.equal(bad.json.error.code, 'SEEN_INVALID')
  } finally {
    await srv.close()
  }
})

test('mark_needs_fix（hint 行）/ 非 hint 行 400', async () => {
  const dir = makeOutDir()
  const srv = await createViewerServer({ outDir: dir })
  try {
    const r = await post(srv, '/api/mark_needs_fix', { commentId: 'c-h1' })
    assert.equal(r.status, 200)
    const c = find(r.json.effective, 'c-h1')
    assert.equal(c.confirmState, 'confirmed')
    assert.equal(c.triage, 'error')
    assert.equal(c.severity, 'MINOR')

    const bad = await post(srv, '/api/mark_needs_fix', { commentId: 'c-b1' })
    assert.equal(bad.status, 400)
    assert.equal(bad.json.error.code, 'MARK_NEEDS_FIX_INVALID')
  } finally {
    await srv.close()
  }
})

test('undo 撤销上一条动作', async () => {
  const dir = makeOutDir()
  const srv = await createViewerServer({ outDir: dir })
  try {
    const a = await post(srv, '/api/action', { commentId: 'c-a1', action: 'adopt' })
    assert.equal(a.status, 200)
    assert.equal(find(a.json.effective, 'c-a1').editorState, 'adopted')

    const u = await post(srv, '/api/undo', { targetActionId: a.json.actionId })
    assert.equal(u.status, 200)
    assert.equal(find(u.json.effective, 'c-a1').editorState, 'open')
  } finally {
    await srv.close()
  }
})

test('override_severity：±1 允许 / 越两级 400 / hint 行 400', async () => {
  const dir = makeOutDir()
  const srv = await createViewerServer({ outDir: dir })
  try {
    await post(srv, '/api/action', { commentId: 'c-b1', action: 'adopt' })
    const ok = await post(srv, '/api/override_severity', { commentId: 'c-b1', severity: 'MINOR', reason: '影响有限' })
    assert.equal(ok.status, 200)
    assert.equal(find(ok.json.effective, 'c-b1').severity, 'MINOR')

    const far = await post(srv, '/api/override_severity', { commentId: 'c-b1', severity: 'BLOCKER', reason: '越级' })
    assert.equal(far.status, 400)
    assert.equal(far.json.error.code, 'OVERRIDE_FORBIDDEN')

    const hint = await post(srv, '/api/override_severity', { commentId: 'c-h1', severity: 'MINOR', reason: 'hint 行' })
    assert.equal(hint.status, 400)
    assert.equal(hint.json.error.code, 'OVERRIDE_FORBIDDEN')
  } finally {
    await srv.close()
  }
})

test('batch_adopt：只 A 类 200；含 B 类 400 BATCH_FORBIDDEN', async () => {
  const dir = makeOutDir()
  const srv = await createViewerServer({ outDir: dir })
  try {
    const ok = await post(srv, '/api/batch_adopt', { batchId: 'b-1', commentIds: ['c-a1'] })
    assert.equal(ok.status, 200)
    assert.equal(find(ok.json.effective, 'c-a1').editorState, 'adopted')

    const bad = await post(srv, '/api/batch_adopt', { batchId: 'b-2', commentIds: ['c-a1', 'c-b1'] })
    assert.equal(bad.status, 400)
    assert.equal(bad.json.error.code, 'BATCH_FORBIDDEN')
  } finally {
    await srv.close()
  }
})

test('POST /api/edit（无 offsetsAfter）→ 服务端补算；文本不符 → 400', async () => {
  const dir = makeOutDir()
  const srv = await createViewerServer({ outDir: dir })
  try {
    // 空白处编辑：在块首插入两个字（anchor 无对应 comment）
    const body = {
      anchor: { blockId: 'ch01.b001', charStart: 0, charEnd: 0, quoteSelector: { exact: '', prefix: '', suffix: '这一句' } },
      before: { blockId: 'ch01.b001', charStart: 0, charEnd: 0, text: '' },
      after: { blockId: 'ch01.b001', charStart: 0, charEnd: 2, text: '新增' },
    }
    const r = await post(srv, '/api/edit', body)
    assert.equal(r.status, 200, JSON.stringify(r.json))
    const late = find(r.json.effective, 'c-late')
    assert.deepEqual(late.location.work, { blockId: 'ch01.b001', charStart: 16, charEnd: 18 })

    // 带 commentId 的手改：editorState=edited、location.work 更新
    const r2 = await post(srv, '/api/edit', {
      commentId: 'c-a1',
      anchor: { blockId: 'ch01.b001', charStart: 5, charEnd: 7, quoteSelector: { exact: '做为', prefix: '这一句里的', suffix: '标黄' } },
      before: { blockId: 'ch01.b001', charStart: 5, charEnd: 7, text: '做为' },
      after: { blockId: 'ch01.b001', charStart: 5, charEnd: 7, text: '作为' },
    })
    assert.equal(r2.status, 200, JSON.stringify(r2.json))
    const a1 = find(r2.json.effective, 'c-a1')
    assert.equal(a1.editorState, 'edited')
    assert.deepEqual(a1.location.work, { blockId: 'ch01.b001', charStart: 5, charEnd: 7 })

    const bad = await post(srv, '/api/edit', {
      anchor: { blockId: 'ch01.b001', charStart: 0, charEnd: 0, quoteSelector: { exact: '', prefix: '', suffix: '' } },
      before: { blockId: 'ch01.b001', charStart: 0, charEnd: 2, text: '错误' },
      after: { blockId: 'ch01.b001', charStart: 0, charEnd: 2, text: '错误' },
    })
    assert.equal(bad.status, 400)
    assert.equal(bad.json.error.code, 'EDIT_MISMATCH')
  } finally {
    await srv.close()
  }
})

test('POST /api/action 传 action=edit → 走 /api/edit 的同一套校验（不得绕过；rev-b5d 缺陷 2）', async () => {
  const dir = makeOutDir()
  const srv = await createViewerServer({ outDir: dir })
  try {
    // before.text 与块原文不符 → 必须 400 EDIT_MISMATCH（修复前通用端点直接 200 落盘）
    const bad = await post(srv, '/api/action', {
      action: 'edit',
      anchor: { blockId: 'ch01.b001', charStart: 0, charEnd: 0, quoteSelector: { exact: '', prefix: '', suffix: '' } },
      before: { blockId: 'ch01.b001', charStart: 0, charEnd: 2, text: '错误' },
      after: { blockId: 'ch01.b001', charStart: 0, charEnd: 2, text: '错误' },
    })
    assert.equal(bad.status, 400, JSON.stringify(bad.json))
    assert.equal(bad.json.error.code, 'EDIT_MISMATCH')

    // 合法 edit 走通用端点 → 服务端同样补算 offsetsAfter（同块其它条目锚点平移）
    const ok = await post(srv, '/api/action', {
      action: 'edit',
      anchor: { blockId: 'ch01.b001', charStart: 0, charEnd: 0, quoteSelector: { exact: '', prefix: '', suffix: '这一句' } },
      before: { blockId: 'ch01.b001', charStart: 0, charEnd: 0, text: '' },
      after: { blockId: 'ch01.b001', charStart: 0, charEnd: 2, text: '新增' },
    })
    assert.equal(ok.status, 200, JSON.stringify(ok.json))
    const late = find(ok.json.effective, 'c-late')
    assert.deepEqual(late.location.work, { blockId: 'ch01.b001', charStart: 16, charEnd: 18 }, 'offsetsAfter 由服务端补算')

    // 缺 before/after → 400 ACTION_INVALID（不落盘）
    const n = (await get(srv, '/api/state')).json.actions.length
    const missing = await post(srv, '/api/action', { action: 'edit', anchor: { blockId: 'ch01.b001' } })
    assert.equal(missing.status, 400)
    assert.equal((await get(srv, '/api/state')).json.actions.length, n, '干跑失败不污染 actions.jsonl')
  } finally {
    await srv.close()
  }
})

test('服务路径防御式取值：畸形 location 不崩服务、不连累正常编辑（rev-dr D-4）', async () => {
  const variants: [string, (c: Record<string, unknown>) => Record<string, unknown>][] = [
    ['location 缺键', (c) => { const o = { ...c }; delete o.location; return o }],
    ['location = null', (c) => ({ ...c, location: null })],
    ['book 缺键', (c) => ({ ...c, location: { work: { blockId: 'ch01.b001', charStart: 5, charEnd: 7 } } })],
    ['book = null', (c) => ({ ...c, location: { book: null } })],
    ['charEnd < charStart', (c) => ({ ...c, location: { book: { ...(c.location as { book: object }).book, charStart: 9, charEnd: 2 } } })],
    ['blockId 空串', (c) => ({ ...c, location: { book: { ...(c.location as { book: object }).book, blockId: '' } } })],
  ]
  for (const [name, mutate] of variants) {
    const dir = makeOutDir()
    // 在已有 review.json 里塞一条畸形条目
    const review = JSON.parse(readFileSync(join(dir, 'review.json'), 'utf8')) as { comments: Record<string, unknown>[] }
    review.comments.push(mutate(review.comments[0]!))
    writeFileSync(join(dir, 'review.json'), JSON.stringify(review))
    const srv = await createViewerServer({ outDir: dir })
    try {
      const page = await fetch(srv.url)
      assert.equal(page.status, 200, `${name}: 服务应能起页`)
      // 对正常条目做手改：不得被坏条目连累（坏条目不参与 offsetsAfter 重算）
      const good = review.comments[0]!
      const loc = good.location as { book: { blockId: string; charStart: number; charEnd: number; quoteSelector: { exact: string } } }
      const block = JSON.parse(readFileSync(join(dir, 'bookmap.json'), 'utf8')) as { blocks: { blockId: string; text: string }[] }
      const text = block.blocks.find((b) => b.blockId === loc.book.blockId)!.text
      const before = text.slice(loc.book.charStart, loc.book.charEnd)
      const r = await post(srv, '/api/edit', {
        commentId: good.commentId,
        anchor: { blockId: loc.book.blockId, charStart: loc.book.charStart, charEnd: loc.book.charEnd, quoteSelector: loc.book.quoteSelector },
        before: { blockId: loc.book.blockId, charStart: loc.book.charStart, charEnd: loc.book.charEnd, text: before },
        after: { blockId: loc.book.blockId, charStart: loc.book.charStart, charEnd: loc.book.charEnd, text: before },
      })
      assert.equal(r.status, 200, `${name}: 正常条目的手改不得被坏条目拒绝（${JSON.stringify(r.json)}）`)
      // 坏条目写进有效视图的 work 必须是**空占位**而非坏数据
      const eff = JSON.parse(readFileSync(join(dir, 'review.effective.json'), 'utf8')) as { comments: { location?: { work?: { blockId: string; charStart: number; charEnd: number } } }[] }
      const bad = eff.comments[eff.comments.length - 1]!
      const w = bad.location?.work
      assert.ok(w, `${name}: 坏条目也应有 work（空占位）`)
      assert.equal(typeof w!.blockId, 'string')
      assert.ok(Number.isFinite(w!.charStart) && Number.isFinite(w!.charEnd), `${name}: 偏移必须是有限数`)
      assert.ok(w!.charEnd >= w!.charStart, `${name}: 区间不得倒置`)
    } finally {
      await srv.close()
    }
  }
})

test('review.json sha256 全程不变；重启后状态一致', async () => {
  const dir = makeOutDir()
  const before = sha(join(dir, 'review.json'))
  const srv = await createViewerServer({ outDir: dir })
  let actionsCount = 0
  let key: { editorState: string; confirmState?: string; triage: string }
  try {
    await post(srv, '/api/action', { commentId: 'c-b1', action: 'adopt' })
    const r = await post(srv, '/api/seen', { commentId: 'c-r1' })
    const st = await get(srv, '/api/state')
    actionsCount = st.json.actions.length
    const c = find(r.json.effective, 'c-b1')
    key = { editorState: c.editorState, confirmState: c.confirmState, triage: c.triage }
  } finally {
    await srv.close()
  }
  assert.equal(sha(join(dir, 'review.json')), before)

  const srv2 = await createViewerServer({ outDir: dir })
  try {
    const st = await get(srv2, '/api/state')
    assert.equal(st.json.actions.length, actionsCount)
    const c = find(st.json.effective, 'c-b1')
    assert.deepEqual({ editorState: c.editorState, confirmState: c.confirmState, triage: c.triage }, key)
    assert.equal(st.json.effective.seen['c-r1'], true)
    assert.equal(st.json.meta.reviewSha256, before)
  } finally {
    await srv2.close()
  }
})

test('format 支线：decisions.jsonl 追加，actions.jsonl 行数不变', async () => {
  const dir = makeOutDir()
  const srv = await createViewerServer({ outDir: dir })
  try {
    const st = await get(srv, '/api/state')
    assert.equal(st.json.meta.format.hasRequest, false)

    const r = await post(srv, '/api/format/decision', { fmtId: 'f1', requestId: 'req-1', decision: 'apply', actor: 'editor' })
    assert.equal(r.status, 200)
    assert.equal(r.json.decisions, 1)
    assert.equal(lines(join(dir, 'format', 'decisions.jsonl')), 1)
    assert.equal(lines(join(dir, 'actions.jsonl')), 0)
  } finally {
    await srv.close()
  }
})

test('404 / 405 / 非法 JSON', async () => {
  const dir = makeOutDir()
  const srv = await createViewerServer({ outDir: dir })
  try {
    const nf = await get(srv, '/nope')
    assert.equal(nf.status, 404)
    assert.equal(nf.json.error.code, 'NOT_FOUND')

    const res = await fetch(srv.url.replace(/\/$/, '') + '/api/action', { method: 'DELETE' })
    assert.equal(res.status, 405)

    const bad = await post(srv, '/api/action', '{not json', true)
    assert.equal(bad.status, 400)
    assert.equal(bad.json.error.code, 'BAD_JSON')
  } finally {
    await srv.close()
  }
})

test('缺少 review.json / bookmap.json → BrError', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'br-viewer-empty-'))
  await assert.rejects(() => createViewerServer({ outDir: dir }), (e: any) => e.code === 'NO_REVIEW')
  mkdirSync(join(dir, 'x'), { recursive: true })
  writeFileSync(join(dir, 'review.json'), '{}', 'utf8')
  await assert.rejects(() => createViewerServer({ outDir: dir }), (e: any) => e.code === 'NO_BOOKMAP')
})

test('/api/edit：客户端自带的 offsetsAfter 一律忽略（服务端始终重算）+ after 偏移必须绑定落点（D-047）', async () => {
  // 缺陷 4：客户端可把无关条目置 null（→ 被标 stale）或把偏移写成任意值直接落盘。
  // 缺陷 5：after.text 在改后块里可能出现在别处（重复文本），只校验 slice 会放行「锚点记到未改动文本」。
  const dir = makeOutDir()
  const srv = await createViewerServer({ outDir: dir })
  try {
    const st = await get(srv, '/api/state')
    const eff = st.json.effective as EffectiveDocument
    const first = eff.comments[0]!
    const loc = first.location!.book!
    const block = JSON.parse(readFileSync(join(dir, 'bookmap.json'), 'utf8')) as BookMap
    const text = block.blocks.find((b) => b.blockId === loc.blockId)!.text
    const before = text.slice(loc.charStart, loc.charEnd)
    const anchor = { blockId: loc.blockId, charStart: loc.charStart, charEnd: loc.charEnd, quoteSelector: loc.quoteSelector }

    // 缺陷 5：after 偏移不在落点 → EDIT_MISMATCH
    const bad5 = await post(srv, '/api/edit', {
      commentId: first.commentId, anchor,
      before: { blockId: loc.blockId, charStart: loc.charStart, charEnd: loc.charEnd, text: before },
      after: { blockId: loc.blockId, charStart: 0, charEnd: before.length, text: before },
    })
    assert.equal(bad5.status, 400, `after 偏移不在落点应被拒：${JSON.stringify(bad5.json)}`)
    assert.equal((bad5.json as { error?: { code?: string } }).error?.code, 'EDIT_MISMATCH')
    assert.equal(lines(join(dir, 'actions.jsonl')), 0, '被拒的 edit 不落盘')

    // 缺陷 4：客户端带恶意 offsetsAfter（把别人置 null、把自己挪到 0..2）→ 服务端覆盖
    const other = eff.comments[1]
    const evil: Record<string, unknown> = { [first.commentId]: { blockId: loc.blockId, charStart: 0, charEnd: 2 } }
    if (other) evil[other.commentId] = null
    const ok = await post(srv, '/api/edit', {
      commentId: first.commentId, anchor,
      before: { blockId: loc.blockId, charStart: loc.charStart, charEnd: loc.charEnd, text: before },
      after: { blockId: loc.blockId, charStart: loc.charStart, charEnd: loc.charStart + before.length, text: before },
      offsetsAfter: evil,
    })
    assert.equal(ok.status, 200, JSON.stringify(ok.json))
    const rec = JSON.parse(readFileSync(join(dir, 'actions.jsonl'), 'utf8').trim().split('\n').pop()!) as { offsetsAfter?: Record<string, { charStart: number } | null> }
    // 服务端重算：恶意值不生效（要么没有该键，要么是算出来的合法值）
    if (rec.offsetsAfter && first.commentId in rec.offsetsAfter) {
      const v = rec.offsetsAfter[first.commentId]
      assert.notEqual(v, null)
      assert.notDeepEqual(v, { blockId: loc.blockId, charStart: 0, charEnd: 2 }, '恶意偏移不得落盘')
    }
    const eff2 = JSON.parse(readFileSync(join(dir, 'review.effective.json'), 'utf8')) as EffectiveDocument
    if (other) {
      const o = eff2.comments.find((c) => c.commentId === other.commentId)!
      assert.notEqual(o.editorState, 'stale', '恶意的 null 不得把无关条目标成 stale')
    }
  } finally {
    await srv.close()
  }
})
