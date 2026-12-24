/**
 * tests/edit-b.test.ts —— B5 改稿导出 / 反馈沉淀 / 学习 / diff 挖掘验收测试（eng-edit-b）。
 *
 * 覆盖：
 *  - exportFromActions：已确认 B 类进 changes；pending B 类进 skipped + unconfirmed-list.md 且不进 changes；
 *    requireAllConfirmed 抛 UNCONFIRMED_PENDING 且无文件写出；human 通道开关与 confirmState 不变；
 *    A 类 autoAdoptA 写 batch_adopt 到 actions.jsonl；非 docx + tracked 降级为勘误表；
 *  - ingestFeedback：白名单键稳定、edited 不入白名单、adopted 计数；
 *  - runLearn：无 llm 统计降级（calls=0）；有 llm 走 `TASK: LEARN` 且 temperature=0；
 *  - mineConfusionPairs / writeDiffMine：正例、聚合、忽略空白、长度过滤。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SCHEMA_VERSION } from '../src/contracts.ts'
import type { ActionRecord, BookMap, ReviewComment, ReviewDocument, Severity } from '../src/contracts.ts'
import { replay } from '../src/store/effective.ts'
import { readActions } from '../src/store/actions.ts'
import { ingestFeedback, whitelistKey, contextHash } from '../src/store/feedback.ts'
import { runLearn } from '../src/agents/learn.ts'
import { exportFromActions } from '../src/edit/export-from-actions.ts'
import { mineConfusionPairs, writeDiffMine } from '../src/tools/diff-mine.ts'
import type { LlmClient } from '../src/llm/index.ts'
import { BrError } from '../src/util/errors.ts'
import { zipRead, zipWrite } from '../src/util/zip.ts'

// ---------------------------------------------------------------- 夹具

const BLOCK_ID = 'b-001'
const BLOCK_TEXT = '他做为一名学者，参加了会议。会议在二零二三年召开。'

function makeBookMap(): BookMap {
  return {
    schemaVersion: SCHEMA_VERSION,
    source: 'docx',
    sourcePath: '/tmp/sample.docx',
    sourceSha256: 'deadbeef',
    bookId: 'book-001',
    title: '样书',
    chapters: [{ chapterId: 'ch01', title: '第一章', blockIds: [BLOCK_ID], charCount: BLOCK_TEXT.length }],
    blocks: [{
      blockId: BLOCK_ID,
      chapterId: 'ch01',
      type: 'paragraph',
      text: BLOCK_TEXT,
      bookStart: 0,
      bookEnd: BLOCK_TEXT.length,
      docxParagraph: 3,
    }],
    notes: [],
  }
}

function comment(over: Partial<ReviewComment> & { commentId: string }): ReviewComment {
  const start = BLOCK_TEXT.indexOf('做为')
  return {
    origin: 'rule',
    lane: 'proofreading',
    triage: 'error',
    severity: 'MAJOR' as Severity,
    category: '规范词',
    confidence: 'certain',
    summary: '应为「作为」',
    bodyMarkdown: '「做为」应作「作为」。',
    location: {
      book: {
        chapterId: 'ch01',
        blockId: BLOCK_ID,
        charStart: start,
        charEnd: start + 2,
        quoteSelector: { exact: '做为', prefix: '他', suffix: '一名学者' },
      },
    },
    evidence: [{ claim: '词表', support: '做为→作为' }],
    basis: { ruleId: 'R-LEX-001', lexiconEntry: '做为→作为' },
    suggestedEdit: { kind: 'replace', text: '作为' },
    actionPolicy: 'auto',
    editorState: 'open',
    ...over,
  } as ReviewComment
}

function makeSnapshot(comments: ReviewComment[]): ReviewDocument {
  return {
    schemaVersion: SCHEMA_VERSION,
    bookId: 'book-001',
    bookTitle: '样书',
    asOf: '2026-01-01',
    dataAsOf: null,
    staleAtReview: false,
    asOfStale: false,
    verdict: { level: '可进入编校', confidence: '低', basis: [] },
    comments,
    stats: {
      total: comments.length,
      byTriage: { error: comments.length, suspected: 0, hint: 0, risk: 0 },
      bySeverity: { BLOCKER: 0, CRITICAL: 0, MAJOR: comments.length, MINOR: 0, SUGGESTION: 0 },
      byPolicy: { auto: 0, confirm: 0, advice: 0, risk: 0 },
    },
  }
}

let seqCounter = 0
function act(over: Partial<ActionRecord> & { action: ActionRecord['action'] }): ActionRecord {
  seqCounter += 1
  const seq = seqCounter
  return {
    actionId: `act-${seq}-test000${seq}`,
    seq,
    actor: 'editor',
    at: '2026-01-02T00:00:00.000Z',
    source: 'ui',
    ...over,
  } as ActionRecord
}

function tmpOut(tag: string): string {
  return mkdtempSync(join(tmpdir(), `br-edit-b-${tag}-`))
}

function buildFixture() {
  const comments = [
    comment({ commentId: 'c-A', actionPolicy: 'auto' }),
    comment({ commentId: 'c-Bok', actionPolicy: 'confirm', confirmState: 'pending' }),
    comment({ commentId: 'c-Bpend', actionPolicy: 'confirm', confirmState: 'pending' }),
    comment({ commentId: 'c-edit', actionPolicy: 'confirm', confirmState: 'pending' }),
    comment({ commentId: 'c-dis', actionPolicy: 'confirm', confirmState: 'pending' }),
    comment({ commentId: 'c-seen', actionPolicy: 'risk', triage: 'risk', suggestedEdit: null }),
  ]
  const snap = makeSnapshot(comments)
  seqCounter = 0
  const actions: ActionRecord[] = [
    act({ action: 'adopt', commentId: 'c-Bok' }),
    act({
      action: 'edit',
      commentId: 'c-edit',
      before: { blockId: BLOCK_ID, charStart: 1, charEnd: 3, text: '做为' },
      after: { blockId: BLOCK_ID, charStart: 1, charEnd: 3, text: '作为' },
    }),
    act({ action: 'dismiss', commentId: 'c-dis' }),
    act({ action: 'seen', commentId: 'c-seen' }),
  ]
  const effective = replay(snap, actions)
  return { snap, actions, effective }
}

// ---------------------------------------------------------------- export

test('exportFromActions：已确认 B 类进 changes，pending B 类进 skipped + md 且不进 changes', async () => {
  const out = tmpOut('basic')
  try {
    const { effective, actions } = buildFixture()
    const res = await exportFromActions({
      effective, actions, bm: makeBookMap(), sourcePath: '/tmp/sample.txt', outDir: out, mode: 'errata',
      now: new Date('2026-02-03T04:05:06.000Z'),
    })
    const changes = res.changeRecords ?? []
    const ids = changes.map(c => c.commentId)
    assert.ok(ids.includes('c-Bok'), '已确认 B 类应进 changes')
    assert.ok(!ids.includes('c-Bpend'), 'pending B 类不得进 changes')
    const aRec = changes.find(c => c.commentId === 'c-A')!
    assert.equal(aRec.channel, 'auto', 'A 类走 auto 通道')
    assert.equal(aRec.batchId, undefined, '未 autoAdoptA 时无 batchId')

    const skippedIds = (res.skippedRecords ?? []).map(s => s.commentId)
    assert.ok(skippedIds.includes('c-Bpend'))
    assert.ok(skippedIds.includes('c-edit'), '手改但未确认的 B 类也在未确认清单')
    const pend = res.skippedRecords!.find(s => s.commentId === 'c-Bpend')!
    assert.equal(pend.reason, 'unconfirmed')
    assert.equal(pend.handEdited, false)
    const editedRec = res.skippedRecords!.find(s => s.commentId === 'c-edit')!
    assert.equal(editedRec.handEdited, true)

    const md = readFileSync(join(out, 'unconfirmed-list.md'), 'utf8')
    assert.match(md, /\| commentId \| 类别 \| 级别 \| 原因 \| 是否手改 \|/)
    assert.match(md, /c-Bpend/)
    assert.match(md, /unconfirmed/)

    const onDisk = readFileSync(join(out, 'changes.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.equal(onDisk.length, changes.length)
    assert.ok(onDisk.every(c => c.changeId.startsWith('chg-')))
    assert.ok(onDisk.every(c => typeof c.appliedAt === 'string'))
    assert.ok(res.outputFiles.some(f => f.endsWith('changes.jsonl')))
  } finally {
    rmSync(out, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('exportFromActions：requireAllConfirmed 抛 UNCONFIRMED_PENDING 且不写任何文件', async () => {
  const out = tmpOut('require')
  try {
    const { effective, actions } = buildFixture()
    await assert.rejects(
      () => exportFromActions({
        effective, actions, bm: makeBookMap(), sourcePath: '/tmp/sample.txt', outDir: out,
        mode: 'errata', requireAllConfirmed: true,
      }),
      (e: unknown) => e instanceof BrError && e.code === 'UNCONFIRMED_PENDING',
    )
    assert.equal(existsSync(join(out, 'changes.jsonl')), false)
    assert.equal(existsSync(join(out, 'skipped.jsonl')), false)
    assert.equal(existsSync(join(out, 'unconfirmed-list.md')), false)
  } finally {
    rmSync(out, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('exportFromActions：human 通道开关；includeHumanEdits 不改 confirmState', async () => {
  const { effective, actions } = buildFixture()
  const before = effective.comments.find(c => c.commentId === 'c-edit')!.confirmState
  assert.equal(before, 'pending')

  const outOff = tmpOut('human-off')
  const outOn = tmpOut('human-on')
  try {
    const off = await exportFromActions({
      effective, actions, bm: makeBookMap(), sourcePath: '/tmp/sample.txt', outDir: outOff, mode: 'errata',
      includeHumanEdits: false,
    })
    assert.equal((off.changeRecords ?? []).filter(c => c.channel === 'human').length, 0)

    const on = await exportFromActions({
      effective, actions, bm: makeBookMap(), sourcePath: '/tmp/sample.txt', outDir: outOn, mode: 'errata',
      includeHumanEdits: true,
    })
    const human = (on.changeRecords ?? []).filter(c => c.channel === 'human')
    assert.equal(human.length, 1)
    const h = human[0]!
    assert.equal(h.commentId, 'c-edit')
    assert.equal(h.source, 'human')
    assert.equal(h.policy, 'manual')
    assert.equal(h.tool, 'none')
    assert.equal(h.old, '做为')
    assert.equal(h.new, '作为')
    assert.equal(h.basis, '编辑手改')
    assert.equal(h.confirmedBy, undefined)
    assert.equal(h.blockId, BLOCK_ID)
    assert.equal(h.docxParagraph, 3)

    // confirmState 未被导出改变
    const after = effective.comments.find(c => c.commentId === 'c-edit')!.confirmState
    assert.equal(after, 'pending')
  } finally {
    rmSync(outOff, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
    rmSync(outOn, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('exportFromActions：autoAdoptA 写 batch_adopt 到 actions.jsonl 且 A 类带 batchId', async () => {
  const out = tmpOut('auto')
  try {
    const { effective, actions } = buildFixture()
    const res = await exportFromActions({
      effective, actions, bm: makeBookMap(), sourcePath: '/tmp/sample.txt', outDir: out, mode: 'errata',
      autoAdoptA: true,
    })
    const file = join(out, 'actions.jsonl')
    assert.ok(existsSync(file))
    const recs = readActions(file)
    assert.equal(recs.length, 1)
    assert.equal(recs[0]!.action, 'batch_adopt')
    assert.equal(recs[0]!.source, 'cli')
    assert.equal(recs[0]!.actor, 'cli')
    assert.deepEqual((recs[0] as unknown as { commentIds: string[] }).commentIds, ['c-A'])
    const a = (res.changeRecords ?? []).find(c => c.commentId === 'c-A')!
    assert.equal(a.channel, 'auto')
    assert.equal(a.policy, 'auto')
    assert.equal(a.batchId, recs[0]!.batchId)
    assert.equal(a.new, '作为')
  } finally {
    rmSync(out, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

// ---------------------------------------------------------------- tracked + docx：账本 == 成稿

const W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'

/** 造一个 .docx：第 0 段是标题，第 1…n 段各放一个给定文本（BLOCK_ID 的 docxParagraph = 3）。 */
function makeDocxFile(path: string, paragraphs: string[]): void {
  const body = paragraphs.map((t) => `<w:p><w:r><w:t xml:space="preserve">${t}</w:t></w:r></w:p>`).join('')
  const doc = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W_NS}><w:body>${body}</w:body></w:document>`
  const parts: [string, string][] = [
    ['[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`],
    ['_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`],
    ['word/document.xml', doc],
  ]
  writeFileSync(path, zipWrite(parts.map(([name, data]) => ({ name, data: Buffer.from(data, 'utf8'), method: 'deflate' as const }))))
}

function docXmlOf(path: string): string {
  const part = zipRead(readFileSync(path)).find((e) => e.name === 'word/document.xml')
  assert.ok(part, '缺 word/document.xml')
  return part.data.toString('utf8')
}
const countOf = (hay: string, needle: string): number => hay.split(needle).length - 1

test('exportFromActions：tracked + docx → 账本条数 == 成稿 ins/del 数（A 类 + 已确认 B 类）', async () => {
  const out = tmpOut('tracked-docx')
  const srcPath = join(out, 'source.docx')
  try {
    // 段落索引 0/1/2/3 → 第 3 段是 BLOCK_ID 所在段
    makeDocxFile(srcPath, ['第一章', '引言', '正文', BLOCK_TEXT])
    // 两条互不重叠的改动：A 类「做为→作为」[1,3) + 已确认 B 类「学者→学人」[5,7)
    const at = (commentId: string, start: number, end: number, exact: string, text: string, over: Partial<ReviewComment> = {}): ReviewComment =>
      comment({
        commentId,
        location: { book: { chapterId: 'ch01', blockId: BLOCK_ID, charStart: start, charEnd: end, quoteSelector: { exact } } },
        suggestedEdit: { kind: 'replace', text },
        ...over,
      } as Partial<ReviewComment> & { commentId: string })
    const snap = makeSnapshot([
      at('c-A', 1, 3, '做为', '作为', { actionPolicy: 'auto' }),
      at('c-Bok', 5, 7, '学者', '学人', { actionPolicy: 'confirm', confirmState: 'pending' }),
    ])
    seqCounter = 0
    const actions: ActionRecord[] = [act({ action: 'adopt', commentId: 'c-Bok' })]
    const effective = replay(snap, actions)
    const res = await exportFromActions({
      effective, actions, bm: makeBookMap(), sourcePath: srcPath, outDir: out, mode: 'tracked',
      now: new Date('2026-02-03T04:05:06.000Z'),
    })
    assert.equal(res.modeUsed, 'tracked')
    assert.equal(res.ok, true, res.problems.join('; '))
    const docx = res.outputFiles.find((f) => f.endsWith('.docx'))
    assert.ok(docx, '应产出修订 docx')
    const doc = docXmlOf(docx)
    const ins = countOf(doc, '<w:ins ')
    const del = countOf(doc, '<w:del ')
    assert.equal(ins, 2, 'A 类 + 已确认 B 类各 1 个 ins')
    assert.equal(del, 2)
    const ledger = readFileSync(join(out, 'changes.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.equal(ledger.length, ins, '账本条数 == 成稿 ins 数')
    assert.equal(res.applied, 2)
    assert.equal(res.changes, 2)
    assert.deepEqual(ledger.map((c) => c.commentId).sort(), ['c-A', 'c-Bok'])
    // 保真自检通过（delta == Σ(new-old)）
    assert.equal(res.problems.filter((p) => p.includes('字数变化') || p.includes('段落数')).length, 0)
  } finally {
    rmSync(out, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('exportFromActions：写回全部失败 → 账本为空（不记成稿里没有的改动）', async () => {
  const out = tmpOut('tracked-fail')
  const srcPath = join(out, 'source.docx')
  try {
    // 只有 1 段 → BLOCK_ID 的 docxParagraph=3 越界 → 写回模块一条都写不进
    makeDocxFile(srcPath, ['只有一段'])
    const { effective, actions } = buildFixture()
    const res = await exportFromActions({
      effective, actions, bm: makeBookMap(), sourcePath: srcPath, outDir: out, mode: 'tracked',
      now: new Date('2026-02-03T04:05:06.000Z'),
    })
    assert.equal(res.ok, false, '写回失败 → ok:false')
    assert.equal(res.applied, 0)
    assert.equal(res.changes, 0)
    const ledger = readFileSync(join(out, 'changes.jsonl'), 'utf8')
    assert.equal(ledger, '', '账本不得出现成稿里没有的改动')
    assert.ok(res.problems.length > 0)
    // 未确认清单照常产出
    assert.ok(existsSync(join(out, 'unconfirmed-list.md')))
  } finally {
    rmSync(out, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('exportFromActions：tracked + 非 docx → 降级为勘误表并记 problem', async () => {
  const out = tmpOut('non-docx')
  try {
    const { effective, actions } = buildFixture()
    const res = await exportFromActions({
      effective, actions, bm: makeBookMap(), sourcePath: '/tmp/sample.txt', outDir: out, mode: 'tracked',
    })
    assert.equal(res.modeUsed, 'errata')
    assert.ok(res.problems.some(p => p.includes('.docx')))
  } finally {
    rmSync(out, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

// ---------------------------------------------------------------- feedback

test('ingestFeedback：白名单键稳定、edited 不入白名单、adopted 计数', () => {
  const out = tmpOut('feedback')
  try {
    const { effective, actions } = buildFixture()
    const r1 = ingestFeedback({ outDir: out, actions, effective })
    assert.equal(r1.whitelist.length, 1)
    const entry = r1.whitelist[0]!
    assert.equal(entry.ruleId, 'R-LEX-001')
    assert.equal(entry.scope, 'bookid')
    assert.equal(entry.lexiconEntry, '做为→作为')
    assert.match(entry.key, /^R-LEX-001\|做为→作为\|[0-9a-f]{12}$/)

    // 键稳定：同输入再跑一次，同键；且写入文件已合并
    const r2 = ingestFeedback({ outDir: out, actions, effective })
    assert.equal(r2.whitelist.length, 1)
    assert.equal(r2.whitelist[0]!.key, entry.key)
    const file = JSON.parse(readFileSync(join(out, 'whitelist.json'), 'utf8'))
    assert.equal(file.bookId, 'book-001')
    assert.equal(file.entries.length, 1)

    // edited 不入白名单、不计采纳
    const cEdit = r1.cases.find(c => c.commentId === 'c-edit')!
    assert.equal(cEdit.outcome, 'edited')
    assert.ok(!r1.whitelist.some(w => w.key.includes('c-edit')))
    const adopted = r1.cases.filter(c => c.outcome === 'adopted')
    assert.equal(adopted.length, 1)
    assert.equal(adopted[0]!.commentId, 'c-Bok')
    assert.equal(r1.cases.find(c => c.commentId === 'c-seen')!.outcome, 'seen')

    // 词表候选 = edited 的 old→new
    assert.equal(r1.lexicon.length, 1)
    assert.equal(r1.lexicon[0]!.wrong, '做为')
    assert.equal(r1.lexicon[0]!.right, '作为')
    assert.ok(existsSync(join(out, 'feedback-cases.jsonl')))
    assert.ok(existsSync(join(out, 'lexicon-candidates.json')))

    // 键函数与 comment 上下文一致
    const c = effective.comments.find(x => x.commentId === 'c-dis')!
    assert.equal(entry.key, whitelistKey('R-LEX-001', '做为→作为', contextHash(c)))
  } finally {
    rmSync(out, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('ingestFeedback：undo 掉 dismiss 后不进白名单', () => {
  const out = tmpOut('feedback-undo')
  try {
    const { effective, actions } = buildFixture()
    const dis = actions.find(a => a.action === 'dismiss')!
    const withUndo = [...actions, act({ action: 'undo', targetActionId: dis.actionId })]
    const r = ingestFeedback({ outDir: out, actions: withUndo, effective })
    assert.equal(r.whitelist.length, 0)
  } finally {
    rmSync(out, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

// ---------------------------------------------------------------- learn

test('runLearn：无 llm → 纯统计降级，calls = 0', async () => {
  const out = tmpOut('learn-stat')
  try {
    const { effective, actions } = buildFixture()
    const res = await runLearn({
      outDir: out,
      actions: actions.map(a => ({ ...a, basisRef: a.commentId ? 'R-LEX-001' : undefined })),
      changes: (await exportFromActions({
        effective, actions, bm: makeBookMap(), sourcePath: '/tmp/s.txt', outDir: out, mode: 'errata',
      })).changeRecords ?? [],
    })
    assert.equal(res.calls, 0)
    assert.ok(res.candidates.length > 0)
    assert.ok(res.candidates.every(c => ['whitelist', 'lexicon', 'rule'].includes(c.kind)))
    assert.ok(res.candidates.some(c => c.ruleId === 'R-LEX-001'))
    assert.ok(existsSync(join(out, 'learn-candidates.jsonl')))
  } finally {
    rmSync(out, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('runLearn：有 llm → 提示词首行 TASK: LEARN，temperature=0，候选落盘', async () => {
  const out = tmpOut('learn-llm')
  try {
    const { effective, actions } = buildFixture()
    let seenPrompt = ''
    let seenTemp: number | undefined
    const fake = {
      chatJson: async (messages: { role: string; content: string }[], opts?: { temperature?: number }) => {
        // v2.0 Prefix-First 三段式：messages[0]=system 总宪章，TASK 契约行在 task 段首行 → 拼接全文再按行找
        seenPrompt = messages.map((m) => m.content).join('\n')
        seenTemp = opts?.temperature
        return {
          value: { candidates: [{ kind: 'lexicon', ruleId: 'R-LEX-001', wrong: '做为', right: '作为', reason: '手改 1 次' }] },
          result: { content: '', calls: 1, continued: 0 },
        }
      },
    } as unknown as LlmClient

    const res = await runLearn({ outDir: out, actions, changes: [], llm: fake })
    assert.ok(/^TASK:\s*LEARN\s*$/m.test(seenPrompt), 'prompt 含 TASK: LEARN 契约行（三段式下在 task 段首行）')
    assert.equal(seenTemp, 0)
    assert.equal(res.calls, 1)
    assert.equal(res.candidates.length, 1)
    assert.equal(res.candidates[0]!.kind, 'lexicon')
    assert.equal(res.warnings.length, 0)
    const lines = readFileSync(join(out, 'learn-candidates.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.equal(lines.length, 1)
    void effective
  } finally {
    rmSync(out, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('runLearn：llm 返回形状不符 → warnings + 统计降级', async () => {
  const out = tmpOut('learn-bad')
  try {
    const { actions } = buildFixture()
    const fake = {
      chatJson: async () => ({ value: { nope: true }, result: { content: '', calls: 1, continued: 0 } }),
    } as unknown as LlmClient
    const res = await runLearn({ outDir: out, actions, llm: fake })
    assert.equal(res.warnings.length, 1)
    assert.ok(res.candidates.length >= 0)
  } finally {
    rmSync(out, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

// ---------------------------------------------------------------- diff-mine

test('mineConfusionPairs：正例、聚合、忽略空白、长度过滤', () => {
  const original = '他做为一名学者，参加了会议。\n会议在二零二三年召开。\n这一段完全不变。'
  const final = '他作为一名学者，参加了会议。\n会议在2023年召开。\n这一段完全不变。'
  const pairs = mineConfusionPairs(original, final)
  assert.ok(pairs.length > 0)
  assert.ok(pairs.every(p => p.wrong.length >= 1 && p.wrong.length <= 4 && p.right.length >= 1 && p.right.length <= 4))
  assert.ok(pairs.every(p => p.wrong !== p.right))

  // 聚合：同错对出现两次 → count = 2，且排最前
  const twice = mineConfusionPairs('做为A。做为B。', '作为A。作为B。')
  // LCS 取最小编辑：错字级替换对 = 做 → 作（聚合两次）
  const hit = twice.find(p => p.wrong === '做' && p.right === '作')
  assert.ok(hit, '应识别出 做→作')
  assert.equal(hit!.count, 2)
  assert.equal(twice[0]!.count, 2)

  // 去重
  const keys = twice.map(p => `${p.wrong}->${p.right}`)
  assert.equal(new Set(keys).size, keys.length)

  // 纯空白差异被忽略（两侧仅空格不同 → 无错对）
  assert.deepEqual(mineConfusionPairs('他做为 一名学者。', '他做为一名学者。'), [])
  // 错对内部夹带的空白不产生「纯空白」误判：做→作 仍被识别
  assert.ok(mineConfusionPairs('他 做 为一名。', '他作为一名。').some(p => p.wrong === '做' && p.right === '作'))

  // 长替换（>4 字符）不入：整段改写只收得到 ≤4 字符的短替换块
  const long = mineConfusionPairs('这是六个字的短语。', '那是完全不同的句子。')
  assert.ok(long.every(p => p.wrong.length <= 4 && p.right.length <= 4))
  assert.ok(!long.some(p => p.wrong.length > 4 || p.right.length > 4))

  // 完全相同 → 空
  assert.deepEqual(mineConfusionPairs('一样的文本。', '一样的文本。'), [])
})

test('writeDiffMine：写出 JSON', () => {
  const out = tmpOut('diffmine')
  try {
    const pairs = mineConfusionPairs('他做为一名学者。', '他作为一名学者。')
    const file = writeDiffMine(join(out, 'diff-mine.json'), pairs)
    const j = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(j.count, pairs.length)
    assert.equal(j.pairs[0].wrong, '做')
    assert.equal(j.pairs[0].right, '作')
  } finally {
    rmSync(out, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})
