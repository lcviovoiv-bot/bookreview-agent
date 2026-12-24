/**
 * tests/store.test.ts —— B1-01 存储与有效视图验收测试（node:test + node:assert）。
 *
 * 覆盖：
 *  - run-dir：OutLayout 键齐备、runPaths / outFile、initRunDir（幂等、不建 format/）、sha256 助手；
 *  - actions：validateAction 字段校验、appendAction（seq / actionId / at）、readActions 严格、readActionsLenient 截断恢复 + 备份 + 告警；
 *  - effective.replay：adopt / dismiss / edit / batch_adopt / undo（单条 + 整批）/ override_severity / seen / mark_needs_fix；
 *    seq 校验（SEQ_GAP / SEQ_DUP）、幂等（两次 replay canonical sha256 相同）、增量 applyOne == 全量 replay、
 *    verdict 四档边界 + 置信三档、stats、unconfirmedLongtail、快照只读；
 *  - checkpoint：save / load / resume（skipped N / ran M）/ 损坏检查点视为未命中 / clear。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SCHEMA_VERSION } from '../src/contracts.ts'
import type {
  ActionRecord,
  ConfirmState,
  EffectiveDocument,
  ReviewComment,
  ReviewDocument,
  Severity,
} from '../src/contracts.ts'
import { BrError } from '../src/util/errors.ts'
import { canonical } from '../src/util/json.ts'
import { sha256 } from '../src/util/hash.ts'
import {
  KEY_ARTIFACTS,
  OutLayout,
  digestFile,
  hashArtifacts,
  initRunDir,
  isRunDir,
  outFile,
  runPaths,
  sha256Data,
  sha256File,
  sha256JsonValue,
} from '../src/store/run-dir.ts'
import {
  ACTION_KINDS,
  appendAction,
  nextSeq,
  readActions,
  readActionsLenient,
  validateAction,
} from '../src/store/actions.ts'
import type { ActionInput } from '../src/store/actions.ts'
import {
  applyOne,
  canOverrideSeverity,
  computeStats,
  computeVerdict,
  defaultConfirmSeverity,
  isLongtailCandidate,
  isUnprocessedError,
  replay,
  severityRank,
} from '../src/store/effective.ts'
import type { ActionRecordWithBatch, ReplayOptions } from '../src/store/effective.ts'
import { CheckpointStore } from '../src/store/checkpoint.ts'

// ------------------------------------------------------------ helpers

function mkTmp(prefix = 'br-store-'): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function expectBrError(fn: () => unknown, code: string): BrError {
  try {
    fn()
  } catch (e) {
    assert.ok(e instanceof BrError, `期望 BrError(${code})，实际 ${String(e)}`)
    assert.equal((e as BrError).code, code, `期望 code=${code}，实际 ${(e as BrError).code}：${(e as BrError).message}`)
    return e as BrError
  }
  assert.fail(`期望抛 BrError(${code})，但没有抛错`)
}

const PACK = (packId: string) => ({
  packId,
  packVersion: '2026.12.1',
  entryId: `${packId}-e001`,
  refText: '参考原文',
  effectiveFrom: packId === 'M-K1' || packId === 'M-K4' ? null : '2026-01-01',
  packBuiltAt: '2026-12-01',
  supersedes: null,
})

const BOOK_LOC = (blockId = 'ch01.b001', charStart = 10, charEnd = 14) => ({
  chapterId: 'ch01',
  blockId,
  charStart,
  charEnd,
  quoteSelector: { exact: '测试', prefix: '', suffix: '' },
})

function comment(over: Partial<ReviewComment> & { commentId: string }): ReviewComment {
  return {
    origin: 'rule',
    lane: 'proofreading',
    triage: 'error',
    severity: 'MINOR',
    category: 'punctuation',
    confidence: 'certain',
    summary: '占位摘要',
    bodyMarkdown: '占位正文',
    location: { book: BOOK_LOC() },
    evidence: [],
    basis: { ruleId: 'R-ELLIPSIS' },
    suggestedEdit: { kind: 'replace', text: '……' },
    actionPolicy: 'auto',
    editorState: 'open',
    ...over,
  }
}

/** A 类自动修改（rule / auto / error / MINOR）。 */
const aAuto = (id: string, severity: Severity = 'MINOR') => comment({ commentId: id, severity })

/** B 类 rule_k（M-K2 → 确认后 BLOCKER）。 */
const bMk2 = (id: string) => comment({
  commentId: id, origin: 'rule_k', actionPolicy: 'confirm', confirmState: 'pending', triage: 'suspected',
  severity: 'MAJOR', confidence: 'certain', category: 'compliance', basis: { pack: PACK('M-K2') },
})

/** B 类 rule_k（M-K1 → 确认后 MAJOR）。 */
const bMk1 = (id: string) => comment({
  commentId: id, origin: 'rule_k', actionPolicy: 'confirm', confirmState: 'pending', triage: 'suspected',
  severity: 'MAJOR', confidence: 'certain', category: 'compliance', basis: { pack: PACK('M-K1') },
})

/** B 类 rule_k（M-K1 + era_mismatch → 确认后 BLOCKER）。 */
const bMk1Era = (id: string) => comment({
  commentId: id, origin: 'rule_k', actionPolicy: 'confirm', confirmState: 'pending', triage: 'suspected',
  severity: 'MAJOR', confidence: 'certain', category: 'compliance', basis: { pack: PACK('M-K1') }, ruleTag: 'era_mismatch',
})

/** B 类 rule_k（M-K2N → 确认后 CRITICAL）。 */
const bMk2n = (id: string) => comment({
  commentId: id, origin: 'rule_k', actionPolicy: 'confirm', confirmState: 'pending', triage: 'suspected',
  severity: 'MAJOR', confidence: 'certain', category: 'compliance', basis: { pack: PACK('M-K2N') },
})

/** 初始 triage=hint 的 rule_k 禁用词合理引用行（只有 dismiss / mark_needs_fix 两个动作）。 */
const bHint = (id: string) => comment({
  commentId: id, origin: 'rule_k', actionPolicy: 'confirm', confirmState: 'pending', triage: 'hint',
  severity: 'MINOR', confidence: 'human', category: 'compliance', basis: { pack: PACK('M-K1') },
  ruleTag: 'banned_word_legit_quote', suggestedEdit: null, advice: null,
})

/** PROOF_BOOK 长尾候选（origin model / rule，basis 非 pack，confirm；默认 MINOR）。 */
const bLongtail = (id: string, severity: Severity = 'MINOR') => comment({
  commentId: id, origin: 'model', actionPolicy: 'confirm', confirmState: 'pending', triage: 'suspected',
  severity, confidence: 'single_pass', category: 'typo', basis: { ruleId: 'PROOF_BOOK:typo' },
  suggestedEdit: { kind: 'replace', text: '正确' },
})

/** 含 llm 字段的题录（mechanical / confirm / suspected / MAJOR → 确认后 MAJOR；gbt7714_hard → BLOCKER）。 */
const bLlmRef = (id: string, ruleTag?: string) => comment({
  commentId: id, origin: 'mechanical', actionPolicy: 'confirm', confirmState: 'pending', triage: 'suspected',
  severity: 'MAJOR', confidence: 'single_pass', category: 'citation', basis: { ruleId: 'R-REF-GBT7714' },
  ...(ruleTag ? { ruleTag } : {}),
})

/** C 类仅建议（advice，无替换文本）。 */
const cAdvice = (id: string) => comment({
  commentId: id, origin: 'model', actionPolicy: 'advice', triage: 'hint', severity: 'SUGGESTION',
  confidence: 'single_pass', category: 'structure', suggestedEdit: null, advice: '可调整论证顺序',
})

/** risk 待核（只能 seen）。 */
const rRisk = (id: string) => comment({
  commentId: id, origin: 'model', actionPolicy: 'risk', triage: 'risk', severity: 'SUGGESTION',
  confidence: 'human', category: 'compliance', suggestedEdit: null, advice: null,
})

function snapshot(comments: ReviewComment[]): ReviewDocument {
  return {
    schemaVersion: SCHEMA_VERSION,
    bookId: 'book-test',
    bookTitle: '测试样书',
    asOf: '2026-12-18',
    dataAsOf: null,
    staleAtReview: false,
    asOfStale: false,
    verdict: { level: '小修', confidence: '中', basis: [] },
    comments,
    stats: computeStats(comments),
  }
}

/** 生成 seq=1..n 的动作（测试内自增，不依赖 appendAction）。 */
function seqActions(list: Array<Partial<ActionRecordWithBatch> & { action: ActionRecord['action'] }>): ActionRecordWithBatch[] {
  return list.map((p, i) => ({
    actionId: `act-${i + 1}-${String(i + 1).padStart(8, '0')}`,
    seq: i + 1,
    actor: 'editor',
    at: '2026-12-18T00:00:00.000Z',
    source: 'ui',
    ...p,
  }))
}

const one = (p: Partial<ActionRecordWithBatch> & { action: ActionRecord['action'] }): ActionRecordWithBatch[] => seqActions([p])

const editSide = (blockId: string, charStart: number, charEnd: number, text: string) => ({ blockId, charStart, charEnd, text })

// ============================================================ 1. run-dir

test('run-dir: OutLayout 含 §7.0 / §9.1 必需文件名，且互不重复', () => {
  const required = [
    'review.json', 'actions.jsonl', 'review.effective.json', 'report.md', 'report.html', 'audit.json',
    'disagreement.json', 'changes.jsonl', 'skipped.jsonl', 'unconfirmed-list.md', 'runtime.json',
    'bookmap.json', 'quality.json', 'citation-audit.json', 'coverage-mechanical.json',
    'format/request.json', 'format/plan.json', 'format/decisions.jsonl', 'format/changes.jsonl', 'format/run.json',
  ]
  const vals = Object.values(OutLayout)
  for (const r of required) assert.ok(vals.includes(r as never), `OutLayout 缺 ${r}`)
  assert.equal(new Set(vals).size, vals.length, 'OutLayout 文件名不得重复')
  assert.equal(OutLayout.formatDecisions, 'format/decisions.jsonl')
  assert.equal(OutLayout.review, 'review.json')
  assert.equal(OutLayout.effective, 'review.effective.json')
  assert.equal(OutLayout.actions, 'actions.jsonl')
})

test('run-dir: runPaths / outFile / initRunDir（幂等、不创建 format/、不写产物文件）', () => {
  const root = mkTmp()
  try {
    const out = join(root, 'out', 'book-1')
    const p = runPaths(out)
    assert.ok(p.root.endsWith(join('out', 'book-1')))
    assert.equal(p.review, join(p.root, 'review.json'))
    assert.equal(p.effective, join(p.root, 'review.effective.json'))
    assert.equal(p.actions, join(p.root, 'actions.jsonl'))
    assert.equal(p.file('custom/x.json'), join(p.root, 'custom', 'x.json'))
    assert.equal(outFile(out, 'report.md'), join(p.root, 'report.md'))
    assert.ok(!existsSync(out))

    const p2 = initRunDir(out)
    assert.equal(p2.root, p.root)
    for (const d of [p2.cardsDir, p2.ledgerDir, p2.windowResultsDir, p2.chapterReviewDir, p2.globalDir, p2.checkpointDir]) {
      assert.ok(existsSync(d), `initRunDir 应建目录 ${d}`)
    }
    // §8C.6：review / fix 跑完 format/ 不存在或为空 → initRunDir 不建 format/
    assert.ok(!existsSync(p2.formatDir), 'initRunDir 不得创建 format/')
    // 不写任何产物文件
    const files = readdirSync(p2.root, { recursive: true }).filter(f => String(f).includes('.'))
    assert.deepEqual(files, [], 'initRunDir 不得写产物文件')
    // 幂等
    const p3 = initRunDir(out)
    assert.equal(p3.root, p2.root)
    // isRunDir：未跑 review 前为 false
    assert.equal(isRunDir(out), false)
    writeFileSync(p2.review, '{}\n')
    assert.equal(isRunDir(out), true)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('run-dir: sha256 助手（缺失返回 null、稳定、canonical 与 JSON.stringify 不同）', () => {
  const root = mkTmp()
  try {
    const f = join(root, 'a.txt')
    writeFileSync(f, 'hello 世界\n')
    assert.equal(sha256File(f), sha256('hello 世界\n'))
    assert.equal(sha256File(join(root, 'missing.txt')), null)
    assert.equal(sha256Data('abc'), sha256('abc'))
    const d = digestFile(f)
    assert.equal(d.exists, true)
    assert.equal(d.size, Buffer.byteLength('hello 世界\n'))
    assert.equal(d.sha256, sha256('hello 世界\n'))
    assert.deepEqual(digestFile(join(root, 'nope')), { path: join(root, 'nope'), exists: false, size: 0, sha256: null })

    // canonical：键排序 → 与书写顺序无关
    assert.equal(sha256JsonValue({ b: 1, a: 2 }), sha256JsonValue({ a: 2, b: 1 }))
    assert.notEqual(canonical({ b: 1, a: 2 }), JSON.stringify({ b: 1, a: 2 }))
    assert.equal(sha256JsonValue({ a: 1, b: undefined }), sha256JsonValue({ a: 1 }))

    // hashArtifacts：缺失为 null
    writeFileSync(join(root, 'review.json'), '{"x":1}\n')
    const h = hashArtifacts(root, [OutLayout.review, OutLayout.audit])
    assert.deepEqual(h, { 'review.json': sha256('{"x":1}\n'), 'audit.json': null })
    assert.ok(KEY_ARTIFACTS.includes('review.json') && KEY_ARTIFACTS.includes('review.effective.json'))
    assert.equal(sha256File(f), sha256(readFileSync(f)))
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

// ============================================================ 2. actions.ts

test('actions: validateAction 字段校验（edit / undo / override_severity / batch_adopt / seen / 枚举）', () => {
  const okEdit = {
    actionId: 'act-1-aaaaaaaa', seq: 1, action: 'edit', actor: 'editor', at: '2026-12-18T00:00:00.000Z', source: 'ui',
    commentId: 'c1', before: editSide('b1', 0, 2, '错'), after: editSide('b1', 0, 2, '对'),
  }
  assert.equal(validateAction(okEdit).ok, true)
  assert.equal(ACTION_KINDS.length, 8)

  const bad = (over: Record<string, unknown>) => validateAction({ ...okEdit, ...over })
  assert.equal(bad({ action: 'nope' }).ok, false)
  assert.equal(bad({ source: 'api' }).ok, false)
  assert.equal(bad({ seq: 0 }).ok, false)
  assert.equal(bad({ seq: 1.5 }).ok, false)
  assert.equal(bad({ actionId: '' }).ok, false)
  assert.equal(bad({ actor: ' ' }).ok, false)
  assert.equal(bad({ at: '' }).ok, false)

  // edit 必带 before / after / 块内（同 blockId）
  assert.equal(bad({ before: undefined }).ok, false)
  assert.equal(bad({ after: undefined }).ok, false)
  assert.equal(bad({ after: editSide('b2', 0, 2, '对') }).ok, false, '跨块 edit 必须拒')
  assert.equal(bad({ commentId: undefined, anchor: undefined }).ok, false, '无 commentId 的空白处编辑必带 anchor')
  assert.equal(bad({ commentId: undefined, anchor: { blockId: 'b1', charStart: 0, charEnd: 1, quoteSelector: { exact: 'x', prefix: '', suffix: '' } } }).ok, true)

  // undo 必带 targetActionId
  assert.equal(validateAction({ ...okEdit, action: 'undo' }).ok, false)
  assert.equal(validateAction({ ...okEdit, action: 'undo', targetActionId: 'act-0-zzzz' }).ok, true)

  // override_severity 必带 severityOverride + reason
  assert.equal(validateAction({ ...okEdit, action: 'override_severity', commentId: 'c1', severityOverride: 'MAJOR' }).ok, false)
  assert.equal(validateAction({ ...okEdit, action: 'override_severity', commentId: 'c1', severityOverride: 'NOPE', reason: 'x' }).ok, false)
  assert.equal(validateAction({ ...okEdit, action: 'override_severity', commentId: 'c1', severityOverride: 'MAJOR', reason: '理由' }).ok, true)

  // batch_adopt 必带 batchId + commentId(s)
  assert.equal(validateAction({ ...okEdit, action: 'batch_adopt', batchId: 'b-1' }).ok, true)
  assert.equal(validateAction({ ...okEdit, action: 'batch_adopt' }).ok, false)
  assert.equal(validateAction({ ...okEdit, action: 'batch_adopt', batchId: 'b-1', commentId: undefined, commentIds: ['c1', 'c2'] }).ok, true)
  assert.equal(validateAction({ ...okEdit, action: 'batch_adopt', batchId: 'b-1', commentId: undefined }).ok, false)

  // 单条动作必带 commentId
  assert.equal(validateAction({ ...okEdit, action: 'adopt', commentId: undefined }).ok, false)
  assert.equal(validateAction({ ...okEdit, action: 'seen', commentId: undefined }).ok, false)
  assert.equal(validateAction({ ...okEdit, action: 'mark_needs_fix' }).ok, true)
})

test('actions: appendAction 自动 seq / actionId=`act-<seq>-<hash8>` / at 默认 nowIso，nextSeq 递增', () => {
  const root = mkTmp()
  try {
    const file = join(root, 'actions.jsonl')
    assert.equal(nextSeq(file), 1)
    const a1 = appendAction(file, { action: 'adopt', commentId: 'c1' } as ActionInput)
    assert.equal(a1.seq, 1)
    assert.match(a1.actionId, /^act-1-[0-9a-f]{8}$/)
    assert.match(a1.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
    assert.equal(a1.actor, 'editor')
    assert.equal(a1.source, 'ui')

    const a2 = appendAction(file, { action: 'dismiss', commentId: 'c2', actor: 'lisi', at: '2026-12-18T01:02:03.000Z', source: 'cli' } as ActionInput)
    assert.equal(a2.seq, 2)
    assert.match(a2.actionId, /^act-2-[0-9a-f]{8}$/)
    assert.equal(a2.at, '2026-12-18T01:02:03.000Z')
    assert.equal(a2.actor, 'lisi')
    assert.equal(a2.source, 'cli')

    assert.equal(nextSeq(file), 3)
    assert.equal(nextSeq([{ seq: 7 }]), 8)
    assert.equal(nextSeq([]), 1)

    // 非法字段 → 不写盘
    const before = readFileSync(file, 'utf8')
    expectBrError(() => appendAction(file, { action: 'undo', commentId: 'c3' } as ActionInput), 'ACTION_INVALID')
    expectBrError(() => appendAction(file, { action: 'override_severity', commentId: 'c3' } as ActionInput), 'ACTION_INVALID')
    expectBrError(() => appendAction(file, { action: 'edit', commentId: 'c3', after: editSide('b1', 0, 1, 'x') } as ActionInput), 'ACTION_INVALID')
    assert.equal(readFileSync(file, 'utf8'), before, '校验失败不得写盘')

    // 同内容（同 at）→ actionId 确定
    const f2 = join(root, 'actions2.jsonl')
    const x = appendAction(f2, { action: 'adopt', commentId: 'c1', at: '2026-12-18T00:00:00.000Z' } as ActionInput)
    const y = appendAction(join(root, 'actions3.jsonl'), { action: 'adopt', commentId: 'c1', at: '2026-12-18T00:00:00.000Z' } as ActionInput)
    assert.equal(x.actionId, y.actionId)

    const back = readActions(file)
    assert.equal(back.length, 2)
    assert.deepEqual(back[0], a1)
    assert.deepEqual(back[1], a2)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('actions: readActions 严格（坏 JSON / 缺字段 / seq 缺号 / seq 重复 → BrError）', () => {
  const root = mkTmp()
  try {
    const file = join(root, 'actions.jsonl')
    assert.deepEqual(readActions(file), [], '缺文件 → []')

    const good = (seq: number, cid: string): ActionRecord => ({
      actionId: `act-${seq}-aaaaaaaa`, seq, action: 'adopt', commentId: cid, actor: 'editor',
      at: '2026-12-18T00:00:00.000Z', source: 'ui',
    })
    writeFileSync(file, JSON.stringify(good(1, 'c1')) + '\n' + JSON.stringify(good(2, 'c2')) + '\n')
    assert.equal(readActions(file).length, 2)

    writeFileSync(file, JSON.stringify(good(1, 'c1')) + '\n{"broken\n')
    expectBrError(() => readActions(file), 'ACTIONS_CORRUPT')

    writeFileSync(file, JSON.stringify(good(1, 'c1')) + '\n' + JSON.stringify({ ...good(2, 'c2'), action: 'hack' }) + '\n')
    expectBrError(() => readActions(file), 'ACTIONS_CORRUPT')

    writeFileSync(file, JSON.stringify(good(1, 'c1')) + '\n' + JSON.stringify(good(3, 'c3')) + '\n')
    const gap = expectBrError(() => readActions(file), 'SEQ_GAP')
    assert.match(gap.message, /期望 2/)

    writeFileSync(file, JSON.stringify(good(2, 'c1')) + '\n')
    expectBrError(() => readActions(file), 'SEQ_GAP') // 首条不是 1

    writeFileSync(file, JSON.stringify(good(1, 'c1')) + '\n' + JSON.stringify(good(1, 'c2')) + '\n')
    expectBrError(() => readActions(file), 'SEQ_DUP')
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('actions: readActionsLenient 末行截断 → 截断到最后合法 JSON、原文件备份 actions.corrupt-<ts>.jsonl、返回 warning', () => {
  const root = mkTmp()
  try {
    const file = join(root, 'actions.jsonl')
    const mk = (seq: number, cid: string) => ({
      actionId: `act-${seq}-aaaaaaaa`, seq, action: 'adopt', commentId: cid, actor: 'editor',
      at: '2026-12-18T00:00:00.000Z', source: 'ui',
    })
    // 正常文件 → 无告警
    writeFileSync(file, JSON.stringify(mk(1, 'c1')) + '\n')
    const clean = readActionsLenient(file)
    assert.equal(clean.warning, null)
    assert.equal(clean.backupFile, null)
    assert.equal(clean.actions.length, 1)
    assert.equal(readActionsLenient(join(root, 'missing.jsonl')).warning, null)
    assert.deepEqual(readActionsLenient(join(root, 'missing.jsonl')).actions, [])

    // 末行截断（写到一半的 JSON）
    writeFileSync(file, JSON.stringify(mk(1, 'c1')) + '\n' + JSON.stringify(mk(2, 'c2')) + '\n{"actionId":"act-3-aa')
    const r = readActionsLenient(file)
    assert.equal(r.actions.length, 2)
    assert.deepEqual(r.actions.map(a => a.seq), [1, 2])
    assert.ok(r.warning, '必须返回 warning（写 audit.json 告警用）')
    assert.match(r.warning!, /dropped 1 line/)
    assert.match(r.warning!, /backup → actions\.corrupt-\d{8}-\d{6}\.jsonl/)
    assert.ok(r.backupFile && existsSync(r.backupFile))
    assert.match(r.backupFile!, /actions\.corrupt-\d{8}-\d{6}\.jsonl$/)
    // 备份是原样原文（含坏行）
    assert.equal(readFileSync(r.backupFile!, 'utf8'), JSON.stringify(mk(1, 'c1')) + '\n' + JSON.stringify(mk(2, 'c2')) + '\n{"actionId":"act-3-aa')
    // 写回后的文件已是严格可读、只剩 2 条
    assert.equal(readActions(file).length, 2)
    assert.equal(readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 2)
    // 再次 lenient → 无告警
    assert.equal(readActionsLenient(file).warning, null)
    // 继续追加：seq 接续 = 3
    const next = appendAction(file, { action: 'dismiss', commentId: 'c3' } as ActionInput)
    assert.equal(next.seq, 3)
    assert.equal(readActions(file).length, 3)

    // 中间行损坏（合法 ActionRecord 约束不满足）→ 保留坏行之前的合法记录
    writeFileSync(file, JSON.stringify(mk(1, 'c1')) + '\n' + JSON.stringify({ ...mk(2, 'c2'), source: 'weird' }) + '\n' + JSON.stringify(mk(3, 'c3')) + '\n')
    const r2 = readActionsLenient(file)
    assert.equal(r2.actions.length, 1)
    assert.match(r2.warning!, /invalid ActionRecord/)
    assert.equal(r2.droppedLines, 2)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

// ============================================================ 3. effective.replay —— 每个动作语义

test('replay: 空 actions → 有效视图逐字段等同快照（仅派生 location.work；快照未被改动）', () => {
  const snap = snapshot([aAuto('c-a'), bMk2('c-b'), rRisk('c-r')])
  const snapCopy = structuredClone(snap)
  const eff = replay(snap, [])
  assert.deepEqual(snap, snapCopy, 'replay 不得改快照')
  assert.equal(eff.effectiveOf, sha256(canonical(snap)))
  assert.equal(eff.appliedActions, 0)
  assert.deepEqual(eff.seen, {})
  assert.equal(eff.unconfirmedLongtail, 0)
  const stripped = structuredClone(eff.comments).map(c => {
    assert.deepEqual(c.location.work, {
      blockId: c.location.book.blockId, charStart: c.location.book.charStart, charEnd: c.location.book.charEnd,
    })
    const { work: _w, ...rest } = c.location
    return { ...c, location: rest }
  })
  assert.deepEqual(stripped, snap.comments)
  assert.deepEqual(eff.stats, snap.stats)
  assert.equal(eff.stats.total, 3)
  assert.equal(eff.bookId, snap.bookId)
})

test('replay adopt: A 类 → editorState=adopted；confirm 类 → confirmed + error + 定级表值', () => {
  const snap = snapshot([
    aAuto('c-a'),
    bMk2('c-mk2'),
    bMk1('c-mk1'),
    bMk1Era('c-mk1era'),
    bMk2n('c-mk2n'),
    bLlmRef('c-llm'),
    bLlmRef('c-gbt', 'gbt7714_hard'),
    bLongtail('c-lt-minor', 'MINOR'),
    bLongtail('c-lt-major', 'MAJOR'),
  ])
  const acts = seqActions([
    { action: 'adopt', commentId: 'c-a' },
    { action: 'adopt', commentId: 'c-mk2' },
    { action: 'adopt', commentId: 'c-mk1' },
    { action: 'adopt', commentId: 'c-mk1era' },
    { action: 'adopt', commentId: 'c-mk2n' },
    { action: 'adopt', commentId: 'c-llm' },
    { action: 'adopt', commentId: 'c-gbt' },
    { action: 'adopt', commentId: 'c-lt-minor' },
    { action: 'adopt', commentId: 'c-lt-major' },
  ])
  const eff = replay(snap, acts)
  const byId = new Map(eff.comments.map(c => [c.commentId, c]))

  const a = byId.get('c-a')!
  assert.equal(a.editorState, 'adopted')
  assert.equal(a.triage, 'error')
  assert.equal(a.severity, 'MINOR')
  assert.equal(a.confirmState, undefined)

  const mk2 = byId.get('c-mk2')!
  assert.equal(mk2.editorState, 'adopted')
  assert.equal(mk2.confirmState, 'confirmed')
  assert.equal(mk2.triage, 'error')
  assert.equal(mk2.severity, 'BLOCKER', 'M-K2 确认后 BLOCKER')
  assert.equal(mk2.confidence, 'certain')

  assert.equal(byId.get('c-mk1')!.severity, 'MAJOR', 'M-K1 默认 MAJOR')
  assert.equal(byId.get('c-mk1era')!.severity, 'BLOCKER', 'M-K1 era_mismatch → BLOCKER')
  assert.equal(byId.get('c-mk2n')!.severity, 'CRITICAL', 'M-K2N → CRITICAL')
  assert.equal(byId.get('c-llm')!.severity, 'MAJOR', '含 llm 题录确认后 MAJOR')
  assert.equal(byId.get('c-gbt')!.severity, 'BLOCKER', 'GB/T 7714 硬偏差经确认 → BLOCKER')
  assert.equal(byId.get('c-lt-minor')!.severity, 'MINOR', '长尾候选默认 MINOR')
  assert.equal(byId.get('c-lt-major')!.severity, 'MAJOR', '长尾候选命中词表且影响语义 → MAJOR')
  for (const id of ['c-lt-minor', 'c-lt-major']) {
    const c = byId.get(id)!
    assert.equal(c.editorState, 'adopted')
    assert.equal(c.confirmState, 'confirmed')
    assert.equal(c.triage, 'error')
    assert.ok(c.severity !== 'BLOCKER' && c.severity !== 'CRITICAL', '长尾候选一律不得 BLOCKER / CRITICAL')
  }
  assert.equal(eff.appliedActions, 9)
  assert.equal(eff.stats.byTriage.error, 9, '9 条 confirm 确认后 triage 均为 error')
  assert.equal(eff.stats.byTriage.suspected, 0)
})

test('replay: 默认定级表（defaultConfirmSeverity）单测 + 可注入覆盖', () => {
  assert.equal(defaultConfirmSeverity(bMk2('x')), 'BLOCKER')
  assert.equal(defaultConfirmSeverity(bMk1('x')), 'MAJOR')
  assert.equal(defaultConfirmSeverity(bMk1Era('x')), 'BLOCKER')
  assert.equal(defaultConfirmSeverity(bMk2n('x')), 'CRITICAL')
  assert.equal(defaultConfirmSeverity(bHint('x')), 'MINOR')
  assert.equal(defaultConfirmSeverity(bLongtail('x', 'MINOR')), 'MINOR')
  assert.equal(defaultConfirmSeverity(bLongtail('x', 'MAJOR')), 'MAJOR')
  assert.equal(defaultConfirmSeverity(bLlmRef('x')), 'MAJOR')
  assert.equal(defaultConfirmSeverity(bLlmRef('x', 'gbt7714_hard')), 'BLOCKER')
  assert.equal(defaultConfirmSeverity(aAuto('x', 'MAJOR')), 'MAJOR')

  // 注入：默认表被调用方替换
  const snap = snapshot([bMk2('c-b')])
  const eff = replay(snap, seqActions([{ action: 'adopt', commentId: 'c-b' }]), { defaultConfirmSeverity: () => 'CRITICAL' })
  assert.equal(eff.comments[0]!.severity, 'CRITICAL')
})

test('replay adopt: 不适用的条目为 no-op（hint 禁用词行 / C 类 advice / risk）', () => {
  const snap = snapshot([bHint('c-h'), cAdvice('c-c'), rRisk('c-r')])
  const eff = replay(snap, seqActions([
    { action: 'adopt', commentId: 'c-h' },
    { action: 'adopt', commentId: 'c-c' },
    { action: 'adopt', commentId: 'c-r' },
  ]))
  const h = eff.comments[0]!
  assert.equal(h.editorState, 'open', 'hint 行不出现「修改」按钮 → adopt 视为 no-op')
  assert.equal(h.triage, 'hint')
  assert.equal(h.severity, 'MINOR')
  assert.equal(h.confirmState, 'pending')
  const c = eff.comments[1]!
  assert.equal(c.editorState, 'open')
  assert.equal(c.triage, 'hint')
  assert.equal(c.severity, 'SUGGESTION')
  const r = eff.comments[2]!
  assert.equal(r.editorState, 'open')
  assert.equal(r.triage, 'risk')
  assert.equal(eff.seen?.['c-r'], undefined)

  expectBrError(() => replay(snap, one({ action: 'adopt', commentId: 'c-missing' })), 'COMMENT_NOT_FOUND')
})

test('replay dismiss: editorState=dismissed；confirm 条目 confirmState=rejected；triage/severity 保持', () => {
  const snap = snapshot([aAuto('c-a'), bMk2('c-b'), bHint('c-h'), cAdvice('c-c'), rRisk('c-r')])
  const eff = replay(snap, seqActions([
    { action: 'dismiss', commentId: 'c-a' },
    { action: 'dismiss', commentId: 'c-b' },
    { action: 'dismiss', commentId: 'c-h' },
    { action: 'dismiss', commentId: 'c-c' },
  ]))
  const byId = new Map(eff.comments.map(c => [c.commentId, c]))
  assert.equal(byId.get('c-a')!.editorState, 'dismissed')
  assert.equal(byId.get('c-a')!.triage, 'error')
  assert.equal(byId.get('c-a')!.severity, 'MINOR')

  const b = byId.get('c-b')!
  assert.equal(b.editorState, 'dismissed')
  assert.equal(b.confirmState, 'rejected')
  assert.equal(b.triage, 'suspected', 'dismiss 不升 error')
  assert.equal(b.severity, 'MAJOR', 'dismiss 不改 severity')

  const h = byId.get('c-h')!
  assert.equal(h.editorState, 'dismissed')
  assert.equal(h.confirmState, 'rejected', '封案 → rejected')
  assert.equal(h.triage, 'hint', '封案保持 hint')
  assert.equal(h.severity, 'MINOR')

  const c = byId.get('c-c')!
  assert.equal(c.editorState, 'dismissed')
  assert.equal(c.confirmState, undefined, '非 confirm 条目不产生 confirmState')

  // F8：risk 待核条目只有「标为已看」→ dismiss 拒绝（ACTION_INVALID）
  expectBrError(() => replay(snap, seqActions([{ action: 'dismiss', commentId: 'c-r' }])), 'ACTION_INVALID')

  // F3：已确认（confirmed）或已 adopted 的条目不得 dismiss（否则 rejected + error/BLOCKER 自相矛盾）→ DISMISS_FORBIDDEN
  expectBrError(() => replay(snap, seqActions([
    { action: 'adopt', commentId: 'c-b' }, // confirmed + adopted
    { action: 'dismiss', commentId: 'c-b' },
  ])), 'DISMISS_FORBIDDEN')
  // A 类已 adopt 的同样不得 dismiss
  expectBrError(() => replay(snap, seqActions([
    { action: 'adopt', commentId: 'c-a' },
    { action: 'dismiss', commentId: 'c-a' },
  ])), 'DISMISS_FORBIDDEN')
  // 回退路径是 undo（不是 dismiss）：undo adopt 后再 dismiss 可以
  const eff2 = replay(snap, seqActions([
    { action: 'adopt', commentId: 'c-b' },
    { action: 'undo', targetActionId: 'act-1-00000001' },
    { action: 'dismiss', commentId: 'c-b' },
  ]))
  const b2 = eff2.comments.find(x => x.commentId === 'c-b')!
  assert.equal(b2.editorState, 'dismissed')
  assert.equal(b2.confirmState, 'rejected')
  assert.equal(b2.triage, 'suspected')
  assert.equal(b2.severity, 'MAJOR')
})

test('replay edit: editorState=edited；不改 confirmState；location.work 按 offsetsAfter / after 更新', () => {
  const snap = snapshot([
    aAuto('c-a'), bMk2('c-b'),
    comment({ commentId: 'c-x', location: { book: BOOK_LOC('ch01.b002', 20, 24) } }),
  ])
  const eff = replay(snap, seqActions([
    // 带 offsetsAfter：自己 + 另一条都重算
    {
      action: 'edit', commentId: 'c-a',
      before: editSide('ch01.b001', 10, 14, '测试'),
      after: editSide('ch01.b001', 10, 13, '测测'),
      offsetsAfter: {
        'c-a': { blockId: 'ch01.b001', charStart: 10, charEnd: 13 },
        'c-b': { blockId: 'ch01.b001', charStart: 30, charEnd: 34 },
      },
    },
    // 不带 offsetsAfter：用 after.blockId/charStart/charEnd 更新该条
    {
      action: 'edit', commentId: 'c-x',
      before: editSide('ch01.b002', 20, 24, '测试'),
      after: editSide('ch01.b002', 20, 22, '测测'),
    },
  ]))
  const byId = new Map(eff.comments.map(c => [c.commentId, c]))
  assert.equal(byId.get('c-a')!.editorState, 'edited')
  assert.deepEqual(byId.get('c-a')!.location.work, { blockId: 'ch01.b001', charStart: 10, charEnd: 13 })
  assert.deepEqual(byId.get('c-b')!.location.work, { blockId: 'ch01.b001', charStart: 30, charEnd: 34 })
  assert.equal(byId.get('c-b')!.editorState, 'open', 'offsetsAfter 只动 location.work，不改 editorState')
  assert.equal(byId.get('c-x')!.editorState, 'edited')
  assert.deepEqual(byId.get('c-x')!.location.work, { blockId: 'ch01.b002', charStart: 20, charEnd: 22 })
  // location.book 永不被 modify
  assert.deepEqual(byId.get('c-a')!.location.book, BOOK_LOC())
  // location.work 存在但 location.book 原样
  assert.equal(byId.get('c-b')!.location.book.blockId, 'ch01.b001')

  // 手改不改 confirmState：对 confirm 条目 edit（B 类）→ 仍 pending
  const snap2 = snapshot([bMk2('c-b')])
  const eff2 = replay(snap2, seqActions([
    { action: 'edit', commentId: 'c-b', before: editSide('ch01.b001', 10, 14, '旧'), after: editSide('ch01.b001', 10, 12, '新') },
  ]))
  assert.equal(eff2.comments[0]!.editorState, 'edited')
  assert.equal(eff2.comments[0]!.confirmState, 'pending', '手改 ≠ 确认：confirmState 不变')
  assert.equal(eff2.comments[0]!.triage, 'suspected')

  // 空白处自由编辑（无 commentId，带 anchor）：只应用 offsetsAfter，不把任何条目标 edited
  const snap3 = snapshot([aAuto('c-a')])
  const eff3 = replay(snap3, seqActions([
    {
      action: 'edit', anchor: { blockId: 'ch01.b001', charStart: 0, charEnd: 1, quoteSelector: { exact: 'x', prefix: '', suffix: '' } },
      before: editSide('ch01.b001', 0, 0, ''), after: editSide('ch01.b001', 0, 1, '新'),
      offsetsAfter: { 'c-a': { blockId: 'ch01.b001', charStart: 11, charEnd: 15 } },
    },
  ]))
  assert.equal(eff3.comments[0]!.editorState, 'open')
  assert.deepEqual(eff3.comments[0]!.location.work, { blockId: 'ch01.b001', charStart: 11, charEnd: 15 })

  // offsetsAfter 值为 null → 该条锚点失效 → editorState=stale（§8A.2）
  const eff4 = replay(snap3, seqActions([
    {
      action: 'edit', commentId: 'c-a', before: editSide('ch01.b001', 10, 14, 'x'), after: editSide('ch01.b001', 10, 14, 'y'),
      offsetsAfter: { 'c-a': null },
    },
  ]))
  assert.equal(eff4.comments[0]!.editorState, 'stale')
})

test('replay batch_adopt: 仅 A 类；batchId 必带；同批每个 commentId 走 adopt 语义', () => {
  const snap = snapshot([aAuto('c-a1'), aAuto('c-a2'), aAuto('c-a3'), bMk2('c-b')])
  const eff = replay(snap, seqActions([
    { action: 'batch_adopt', batchId: 'batch-1', commentIds: ['c-a1', 'c-a2'], source: 'cli' },
  ]))
  const byId = new Map(eff.comments.map(c => [c.commentId, c]))
  assert.equal(byId.get('c-a1')!.editorState, 'adopted')
  assert.equal(byId.get('c-a2')!.editorState, 'adopted')
  assert.equal(byId.get('c-a3')!.editorState, 'open')
  assert.equal(byId.get('c-b')!.editorState, 'open')
  assert.equal(eff.appliedActions, 1)

  // 单条 commentId 形式也可
  const eff2 = replay(snap, seqActions([{ action: 'batch_adopt', batchId: 'batch-2', commentId: 'c-a3', source: 'cli' }]))
  assert.equal(eff2.comments.find(c => c.commentId === 'c-a3')!.editorState, 'adopted')

  // 批量清单里出现 B 类 → 拒（红线：批量只允许 A 类）
  const err = expectBrError(() => replay(snap, seqActions([
    { action: 'batch_adopt', batchId: 'batch-x', commentIds: ['c-a1', 'c-b'], source: 'cli' },
  ])), 'BATCH_FORBIDDEN')
  assert.match(err.message, /c-b/)

  // 缺 batchId → ACTION_INVALID
  expectBrError(() => replay(snap, seqActions([
    { action: 'batch_adopt', commentIds: ['c-a1'], source: 'cli' },
  ])), 'ACTION_INVALID')
})

test('replay undo: 单条撤销 adopt → 回到 open；撤销 edit → 恢复原状态；撤销 override → 回定级表值', () => {
  const snap = snapshot([aAuto('c-a'), bMk2('c-b')])
  // 只 undo adopt
  const eff = replay(snap, seqActions([
    { action: 'adopt', commentId: 'c-a' }, // 1
    { action: 'undo', targetActionId: 'act-1-00000001' }, // 2
  ]))
  assert.equal(eff.comments[0]!.editorState, 'open')
  assert.equal(eff.appliedActions, 0, '被撤销的 action 不计入 appliedActions；undo 自身也不计')
  assert.equal(eff.comments[0]!.triage, 'error')

  // adopt → override → undo override
  const eff2 = replay(snap, seqActions([
    { action: 'adopt', commentId: 'c-b' }, // 1 → BLOCKER confirmed adopted
    { action: 'override_severity', commentId: 'c-b', severityOverride: 'CRITICAL', reason: '降一级' }, // 2
    { action: 'undo', targetActionId: 'act-2-00000002' }, // 3
  ]))
  const b = eff2.comments[1]!
  assert.equal(b.severity, 'BLOCKER')
  assert.equal(b.severityOverride, undefined, '撤销 override 后 severityOverride 不应残留')
  assert.equal(b.editorState, 'adopted')
  assert.equal(b.confirmState, 'confirmed')

  // adopt → undo → 重新 adopt（不同 actionId）
  const eff3 = replay(snap, seqActions([
    { action: 'adopt', commentId: 'c-b' }, // 1
    { action: 'undo', targetActionId: 'act-1-00000001' }, // 2
    { action: 'adopt', commentId: 'c-b' }, // 3
  ]))
  assert.equal(eff3.comments[1]!.editorState, 'adopted')
  assert.equal(eff3.comments[1]!.severity, 'BLOCKER')
  assert.equal(eff3.appliedActions, 1)

  // edit → undo edit：editorState 回 open、location.work 回书位
  const eff4 = replay(snap, seqActions([
    { action: 'edit', commentId: 'c-a', before: editSide('ch01.b001', 10, 14, 'x'), after: editSide('ch01.b001', 10, 12, 'y'), offsetsAfter: { 'c-a': { blockId: 'ch01.b001', charStart: 60, charEnd: 62 } } }, // 1
    { action: 'undo', targetActionId: 'act-1-00000001' }, // 2
  ]))
  assert.equal(eff4.comments[0]!.editorState, 'open')
  assert.deepEqual(eff4.comments[0]!.location.work, { blockId: 'ch01.b001', charStart: 10, charEnd: 14 })
})

test('replay undo: 批量撤销（按 batchId 撤整批 batch_adopt）；undo 目标校验', () => {
  const snap = snapshot([aAuto('c-a1'), aAuto('c-a2'), aAuto('c-a3')])
  const eff = replay(snap, seqActions([
    { action: 'batch_adopt', batchId: 'batch-1', commentIds: ['c-a1', 'c-a2'], source: 'cli' }, // 1
    { action: 'adopt', commentId: 'c-a3' }, // 2
    { action: 'undo', targetActionId: 'act-1-00000001' }, // 3 撤销整批
  ]))
  assert.deepEqual(eff.comments.map(c => c.editorState), ['open', 'open', 'adopted'])
  assert.equal(eff.appliedActions, 1)

  // undo 自带 batchId（未给 targetActionId 也不允许：targetActionId 是必填）→ 缺 targetActionId 报错
  expectBrError(() => replay(snap, seqActions([
    { action: 'batch_adopt', batchId: 'batch-1', commentIds: ['c-a1', 'c-a2'], source: 'cli' },
    { action: 'undo', batchId: 'batch-1' },
  ])), 'UNDO_TARGET_MISSING')

  // undo 自带 batchId + target → 整批取消 + 目标本身
  const eff2 = replay(snap, seqActions([
    { action: 'batch_adopt', batchId: 'batch-1', commentIds: ['c-a1'], source: 'cli' }, // 1
    { action: 'batch_adopt', batchId: 'batch-1', commentIds: ['c-a2'], source: 'cli' }, // 2 同批第二批
    { action: 'undo', targetActionId: 'act-2-00000002', batchId: 'batch-1' }, // 3
  ]))
  assert.deepEqual(eff2.comments.map(c => c.editorState), ['open', 'open', 'open'])

  // targetActionId 不存在
  expectBrError(() => replay(snap, seqActions([{ action: 'undo', targetActionId: 'act-9-99999999' }])), 'UNDO_TARGET_NOT_FOUND')
  // target 在后面（未来动作）
  expectBrError(() => replay(snap, seqActions([
    { action: 'undo', targetActionId: 'act-2-00000002' }, // 1
    { action: 'adopt', commentId: 'c-a1' }, // 2
  ])), 'UNDO_TARGET_INVALID')
  // 不能 undo 一条 undo
  expectBrError(() => replay(snap, seqActions([
    { action: 'adopt', commentId: 'c-a1' },
    { action: 'undo', targetActionId: 'act-1-00000001' },
    { action: 'undo', targetActionId: 'act-2-00000002' },
  ])), 'UNDO_TARGET_INVALID')
})

test('replay undo: 撤销 adopt 后遗留的依赖动作（override）在重放时报 OVERRIDE_FORBIDDEN（语义：视作未发生）', () => {
  const snap = snapshot([bMk2('c-b')])
  const err = expectBrError(() => replay(snap, seqActions([
    { action: 'adopt', commentId: 'c-b' },
    { action: 'override_severity', commentId: 'c-b', severityOverride: 'CRITICAL', reason: '降' },
    { action: 'undo', targetActionId: 'act-1-00000001' },
  ])), 'OVERRIDE_FORBIDDEN')
  assert.match(err.message, /尚未确认/)
})

test('replay override_severity: ±1 级允许；越两级拒；hint 行拒；长尾候选仅 MINOR↔MAJOR；未确认拒', () => {
  // M-K2 → BLOCKER：BLOCKER↔CRITICAL 允许
  const snap = snapshot([bMk2('c-b'), bMk1('c-k1'), bHint('c-h'), bLongtail('c-lt', 'MINOR')])
  const ok = replay(snap, seqActions([
    { action: 'adopt', commentId: 'c-b' }, // BLOCKER
    { action: 'override_severity', commentId: 'c-b', severityOverride: 'CRITICAL', reason: '语境轻' }, // 允许
    { action: 'adopt', commentId: 'c-k1' }, // MAJOR
    { action: 'override_severity', commentId: 'c-k1', severityOverride: 'MINOR', reason: '影响小' }, // MAJOR→MINOR 允许
  ]))
  const byId = new Map(ok.comments.map(c => [c.commentId, c]))
  assert.equal(byId.get('c-b')!.severity, 'CRITICAL')
  assert.equal(byId.get('c-b')!.severityOverride, 'CRITICAL')
  assert.equal(byId.get('c-b')!.severityOverrideReason, '语境轻')
  assert.equal(byId.get('c-k1')!.severity, 'MINOR')
  assert.equal(byId.get('c-k1')!.severityOverride, 'MINOR')

  // 越两级：M-K1 确认后 MAJOR → BLOCKER 是 2 级 → 拒
  const over2 = expectBrError(() => replay(snap, seqActions([
    { action: 'adopt', commentId: 'c-k1' },
    { action: 'override_severity', commentId: 'c-k1', severityOverride: 'BLOCKER', reason: '想升两级' },
  ])), 'OVERRIDE_FORBIDDEN')
  assert.match(over2.message, /调 1 级|跨 2 级/)

  // 越两级：BLOCKER → MAJOR → 拒
  expectBrError(() => replay(snap, seqActions([
    { action: 'adopt', commentId: 'c-b' },
    { action: 'override_severity', commentId: 'c-b', severityOverride: 'MAJOR', reason: '越两级' },
  ])), 'OVERRIDE_FORBIDDEN')

  // 先调到边界再越一级：MAJOR → MINOR（允许）→ 再 SUGGESTION（相对定级表仍 2 级）→ 拒
  expectBrError(() => replay(snap, seqActions([
    { action: 'adopt', commentId: 'c-k1' },
    { action: 'override_severity', commentId: 'c-k1', severityOverride: 'MINOR', reason: '降一级' },
    { action: 'override_severity', commentId: 'c-k1', severityOverride: 'SUGGESTION', reason: '再降一级' },
  ])), 'OVERRIDE_FORBIDDEN')

  // 未确认（pending）→ 拒
  const notConfirmed = expectBrError(() => replay(snap, seqActions([
    { action: 'override_severity', commentId: 'c-b', severityOverride: 'CRITICAL', reason: 'x' },
  ])), 'OVERRIDE_FORBIDDEN')
  assert.match(notConfirmed.message, /尚未确认/)

  // hint 行：dismiss（封案）后仍禁调级
  expectBrError(() => replay(snap, seqActions([
    { action: 'dismiss', commentId: 'c-h' },
    { action: 'override_severity', commentId: 'c-h', severityOverride: 'SUGGESTION', reason: '降' },
  ])), 'OVERRIDE_FORBIDDEN')

  // 长尾候选：MINOR → MAJOR 允许；MAJOR → BLOCKER 拒；MINOR → SUGGESTION 拒
  const ltOk = replay(snap, seqActions([
    { action: 'adopt', commentId: 'c-lt' }, // MINOR
    { action: 'override_severity', commentId: 'c-lt', severityOverride: 'MAJOR', reason: '影响语义' },
  ]))
  assert.equal(ltOk.comments.find(c => c.commentId === 'c-lt')!.severity, 'MAJOR')
  expectBrError(() => replay(snap, seqActions([
    { action: 'adopt', commentId: 'c-lt' },
    { action: 'override_severity', commentId: 'c-lt', severityOverride: 'MAJOR', reason: 'x' },
    { action: 'override_severity', commentId: 'c-lt', severityOverride: 'BLOCKER', reason: '升 BLOCKER' },
  ])), 'OVERRIDE_FORBIDDEN')
  expectBrError(() => replay(snap, seqActions([
    { action: 'adopt', commentId: 'c-lt' },
    { action: 'override_severity', commentId: 'c-lt', severityOverride: 'CRITICAL', reason: '升 CRITICAL' },
  ])), 'OVERRIDE_FORBIDDEN')
  expectBrError(() => replay(snap, seqActions([
    { action: 'adopt', commentId: 'c-lt' },
    { action: 'override_severity', commentId: 'c-lt', severityOverride: 'SUGGESTION', reason: '降' },
  ])), 'OVERRIDE_FORBIDDEN')

  // override_severity 缺 reason 或 severityOverride → ACTION_INVALID（validateAction 也拦）
  expectBrError(() => replay(snap, seqActions([
    { action: 'adopt', commentId: 'c-b' },
    { action: 'override_severity', commentId: 'c-b', severityOverride: 'CRITICAL' },
  ])), 'ACTION_INVALID')
  expectBrError(() => replay(snap, seqActions([
    { action: 'adopt', commentId: 'c-b' },
    { action: 'override_severity', commentId: 'c-b', reason: 'x' },
  ])), 'ACTION_INVALID')
})

test('canOverrideSeverity: 规则直测（±1 / 两级 / hint 行 / 长尾 / 未确认 / A 类）', () => {
  const confirmedMk1 = { ...bMk1('c'), editorState: 'adopted' as const, confirmState: 'confirmed' as const, triage: 'error' as const }
  // M-K1 确认后定级表值 = MAJOR：相邻一级 = CRITICAL（升）/ MINOR（降）；BLOCKER 跨两级 → 拒
  assert.equal(canOverrideSeverity(confirmedMk1, 'CRITICAL').ok, true)
  assert.equal(canOverrideSeverity(confirmedMk1, 'MINOR').ok, true)
  assert.equal(canOverrideSeverity(confirmedMk1, 'BLOCKER').ok, false)
  assert.equal(canOverrideSeverity(confirmedMk1, 'SUGGESTION').ok, false)
  // M-K2 确认后 BLOCKER：相邻一级 = CRITICAL
  const confirmedMk2 = { ...bMk2('c'), editorState: 'adopted' as const, confirmState: 'confirmed' as const, triage: 'error' as const }
  assert.equal(canOverrideSeverity(confirmedMk2, 'CRITICAL').ok, true)
  assert.equal(canOverrideSeverity(confirmedMk2, 'MAJOR').ok, false)
  assert.equal(canOverrideSeverity(confirmedMk2, 'CRITICAL').ok, true)

  const confirmedHint = { ...bHint('c'), editorState: 'dismissed' as const, confirmState: 'rejected' as const }
  assert.equal(canOverrideSeverity(confirmedHint, 'MINOR').ok, false)

  const confirmedLt = { ...bLongtail('c', 'MINOR'), editorState: 'adopted' as const, confirmState: 'confirmed' as const, triage: 'error' as const }
  assert.equal(canOverrideSeverity(confirmedLt, 'MAJOR').ok, true)
  assert.equal(canOverrideSeverity(confirmedLt, 'BLOCKER').ok, false)
  assert.equal(canOverrideSeverity(confirmedLt, 'SUGGESTION').ok, false)

  const pendingMk2 = bMk2('c')
  assert.equal(canOverrideSeverity(pendingMk2, 'CRITICAL').ok, false)

  const autoConfirmed = { ...aAuto('c', 'MINOR'), editorState: 'adopted' as const }
  assert.equal(canOverrideSeverity(autoConfirmed, 'MAJOR').ok, false, 'A 类不适用 severityOverride')

  assert.equal(isLongtailCandidate(bLongtail('c')), true)
  assert.equal(isLongtailCandidate(bMk2('c')), false)
  assert.equal(isLongtailCandidate(comment({ commentId: 'c', origin: 'rule', actionPolicy: 'confirm', triage: 'suspected', basis: {} })), true)
})

test('replay seen: 仅 risk 条目；effective.seen[commentId]=true，不改 triage/severity，不进 stats', () => {
  const snap = snapshot([rRisk('c-r'), aAuto('c-a'), bMk2('c-b')])
  const eff = replay(snap, seqActions([
    { action: 'seen', commentId: 'c-r' },
    { action: 'dismiss', commentId: 'c-b' }, // 让 stats 有差异
  ]))
  assert.deepEqual(eff.seen, { 'c-r': true })
  const r = eff.comments.find(c => c.commentId === 'c-r')!
  assert.equal(r.triage, 'risk')
  assert.equal(r.severity, 'SUGGESTION')
  assert.equal(r.editorState, 'open')
  assert.equal(eff.stats.byTriage.risk, 1)

  // 重复 seen 幂等
  const eff2 = replay(snap, seqActions([{ action: 'seen', commentId: 'c-r' }, { action: 'seen', commentId: 'c-r' }]))
  assert.deepEqual(eff2.seen, { 'c-r': true })

  // 非 risk → SEEN_INVALID
  expectBrError(() => replay(snap, seqActions([{ action: 'seen', commentId: 'c-a' }])), 'SEEN_INVALID')
  expectBrError(() => replay(snap, seqActions([{ action: 'seen', commentId: 'c-b' }])), 'SEEN_INVALID')
  expectBrError(() => replay(snap, seqActions([{ action: 'seen', commentIds: ['c-r'] }])), 'ACTION_INVALID')
})

test('replay mark_needs_fix: 仅初始 hint 的 rule_k 禁用词合理引用行 → confirmed / error / MINOR / editorState 保持 open', () => {
  const snap = snapshot([bHint('c-h'), bMk2('c-b'), bLongtail('c-lt')])
  const eff = replay(snap, seqActions([{ action: 'mark_needs_fix', commentId: 'c-h' }]))
  const h = eff.comments[0]!
  assert.equal(h.confirmState, 'confirmed')
  assert.equal(h.triage, 'error')
  assert.equal(h.severity, 'MINOR')
  assert.equal(h.editorState, 'open', 'mark_needs_fix 不生成替换文本：editorState 保持 open')
  assert.equal(h.suggestedEdit, null)
  assert.equal(h.severityOverride, undefined)
  // 不再计入 unconfirmedLongtail / 未确认
  assert.equal(eff.unconfirmedLongtail, 1, '只剩 c-lt 未确认长尾；c-h 不再计入')

  // 之后编辑手改 → edited，confirmState 仍 confirmed
  const eff2 = replay(snap, seqActions([
    { action: 'mark_needs_fix', commentId: 'c-h' },
    { action: 'edit', commentId: 'c-h', before: editSide('ch01.b001', 10, 14, '旧'), after: editSide('ch01.b001', 10, 14, '新') },
  ]))
  assert.equal(eff2.comments[0]!.editorState, 'edited')
  assert.equal(eff2.comments[0]!.confirmState, 'confirmed')
  assert.equal(eff2.comments[0]!.triage, 'error')

  // 其他条目 → MARK_NEEDS_FIX_INVALID
  expectBrError(() => replay(snap, seqActions([{ action: 'mark_needs_fix', commentId: 'c-b' }])), 'MARK_NEEDS_FIX_INVALID')
  expectBrError(() => replay(snap, seqActions([{ action: 'mark_needs_fix', commentId: 'c-lt' }])), 'MARK_NEEDS_FIX_INVALID')

  // mark_needs_fix 后仍禁调级（hint 行两条路径均禁调级）
  expectBrError(() => replay(snap, seqActions([
    { action: 'mark_needs_fix', commentId: 'c-h' },
    { action: 'override_severity', commentId: 'c-h', severityOverride: 'SUGGESTION', reason: '降' },
  ])), 'OVERRIDE_FORBIDDEN')

  // 普通 rule_k（非 hint 行）不可 mark_needs_fix
  const snapshotWithPlainK = snapshot([comment({ commentId: 'c-k', origin: 'rule_k', actionPolicy: 'confirm', confirmState: 'pending', triage: 'suspected', severity: 'MAJOR', basis: { pack: PACK('M-K1') } })])
  expectBrError(() => replay(snapshotWithPlainK, seqActions([{ action: 'mark_needs_fix', commentId: 'c-k' }])), 'MARK_NEEDS_FIX_INVALID')
})

// ============================================================ 4. seq 校验 / 幂等 / 增量

test('replay: seq 必须从 1 起连续单调 → SEQ_GAP / SEQ_DUP', () => {
  const snap = snapshot([aAuto('c-a'), aAuto('c-b')])
  const base = { actor: 'editor', at: '2026-12-18T00:00:00.000Z', source: 'ui' as const }
  // 缺号
  expectBrError(() => replay(snap, [
    { ...base, actionId: 'act-1-a', seq: 1, action: 'adopt', commentId: 'c-a' },
    { ...base, actionId: 'act-3-c', seq: 3, action: 'adopt', commentId: 'c-b' },
  ]), 'SEQ_GAP')
  // 首条不是 1
  expectBrError(() => replay(snap, [{ ...base, actionId: 'act-2-b', seq: 2, action: 'adopt', commentId: 'c-a' }]), 'SEQ_GAP')
  // 重复
  expectBrError(() => replay(snap, [
    { ...base, actionId: 'act-1-a', seq: 1, action: 'adopt', commentId: 'c-a' },
    { ...base, actionId: 'act-1-b', seq: 1, action: 'adopt', commentId: 'c-b' },
  ]), 'SEQ_DUP')
  // 乱序（2 后 1）
  expectBrError(() => replay(snap, [
    { ...base, actionId: 'act-1-a', seq: 1, action: 'adopt', commentId: 'c-a' },
    { ...base, actionId: 'act-2-b', seq: 2, action: 'adopt', commentId: 'c-b' },
    { ...base, actionId: 'act-3-c', seq: 1, action: 'dismiss', commentId: 'c-a' },
  ]), 'SEQ_DUP')
  // 0 / 负数 / 非整数
  expectBrError(() => replay(snap, [{ ...base, actionId: 'act-0-a', seq: 0, action: 'adopt', commentId: 'c-a' }]), 'SEQ_GAP')
})

test('replay: 幂等 —— 同输入两次调用 canonical sha256 相同；输入数组/快照对象不被改', () => {
  const snap = snapshot([aAuto('c-a'), bMk2('c-b'), bHint('c-h'), rRisk('c-r'), bLongtail('c-lt')])
  const acts = seqActions([
    { action: 'adopt', commentId: 'c-a' },
    { action: 'adopt', commentId: 'c-b' },
    { action: 'override_severity', commentId: 'c-b', severityOverride: 'CRITICAL', reason: '降' },
    { action: 'dismiss', commentId: 'c-h' },
    { action: 'seen', commentId: 'c-r' },
    { action: 'edit', commentId: 'c-a', before: editSide('ch01.b001', 10, 14, 'x'), after: editSide('ch01.b001', 10, 12, 'y'), offsetsAfter: { 'c-lt': { blockId: 'ch01.b001', charStart: 70, charEnd: 72 } } },
    { action: 'undo', targetActionId: 'act-6-00000006' },
  ])
  const snapBefore = canonical(snap)
  const actsBefore = canonical(acts)
  const e1 = replay(snap, acts)
  const e2 = replay(snap, acts)
  assert.equal(sha256(canonical(e1)), sha256(canonical(e2)))
  assert.equal(JSON.stringify(e1), JSON.stringify(e2), '两次 replay 逐字节相同')
  assert.equal(canonical(snap), snapBefore, 'replay 不得改快照')
  assert.equal(canonical(acts), actsBefore, 'replay 不得改 actions 数组')
  // 重新 JSON 往返后仍相等（纯数据）
  assert.equal(sha256(canonical(JSON.parse(JSON.stringify(e1)))), sha256(canonical(e1)))
})

test('replay: 增量 applyOne 与全量 replay 逐字段一致（每一步）', () => {
  const snap = snapshot([aAuto('c-a'), bMk2('c-b'), bHint('c-h'), rRisk('c-r'), bLongtail('c-lt'), aAuto('c-a2')])
  const acts = seqActions([
    { action: 'adopt', commentId: 'c-a' },
    { action: 'adopt', commentId: 'c-b' },
    { action: 'override_severity', commentId: 'c-b', severityOverride: 'CRITICAL', reason: '降' },
    { action: 'dismiss', commentId: 'c-h' }, // 封案（hint 行）→ rejected / hint
    { action: 'seen', commentId: 'c-r' },
    { action: 'adopt', commentId: 'c-lt' },
    { action: 'edit', commentId: 'c-a2', before: editSide('ch01.b001', 10, 14, 'x'), after: editSide('ch01.b001', 10, 12, 'y'), offsetsAfter: { 'c-a': { blockId: 'ch01.b001', charStart: 80, charEnd: 82 } } },
    { action: 'batch_adopt', batchId: 'b1', commentIds: ['c-a'], source: 'cli' },
    { action: 'undo', targetActionId: 'act-8-00000008' }, // 撤销 batch_adopt
    { action: 'undo', targetActionId: 'act-7-00000007' }, // 撤销 edit
  ])
  let inc: EffectiveDocument = replay(snap, [])
  for (let i = 0; i < acts.length; i++) {
    inc = applyOne(inc, acts[i]!)
    const full = replay(snap, acts.slice(0, i + 1))
    assert.equal(sha256(canonical(inc)), sha256(canonical(full)), `第 ${i + 1} 步增量 != 全量`)
    assert.deepEqual(inc, full)
  }
  const end = replay(snap, acts)
  assert.equal(sha256(canonical(inc)), sha256(canonical(end)))
})

test('replay: 反序列化后的 effective 走 applyOne 兜底路径（非 undo）', () => {
  const snap = snapshot([aAuto('c-a'), aAuto('c-b')])
  const eff = replay(snap, seqActions([{ action: 'adopt', commentId: 'c-a' }]))
  const plain = JSON.parse(JSON.stringify(eff)) as EffectiveDocument
  const next = applyOne(plain, seqActions([{ action: 'adopt', commentId: 'c-b' }])[0]!)
  assert.deepEqual(next.comments.map(c => c.editorState), ['adopted', 'adopted'])
  assert.equal(next.appliedActions, 2)
  // 无历史时 undo 明确报错
  expectBrError(() => applyOne(plain, seqActions([{ action: 'undo', targetActionId: 'act-1-00000001' }])[0]!), 'HISTORY_MISSING')
})

// ============================================================ 5. stats / unconfirmedLongtail / verdict

test('replay: stats 按有效视图重算（byTriage / bySeverity 含 override / byPolicy）', () => {
  const snap = snapshot([aAuto('c-a'), bMk2('c-b'), bHint('c-h'), rRisk('c-r'), bLongtail('c-lt')])
  const before = replay(snap, [])
  assert.equal(before.stats.total, 5)
  assert.equal(before.stats.byTriage.suspected, 2) // b + lt
  assert.equal(before.stats.bySeverity.BLOCKER, 0)

  const after = replay(snap, seqActions([
    { action: 'adopt', commentId: 'c-b' }, // → BLOCKER / error
    { action: 'override_severity', commentId: 'c-b', severityOverride: 'CRITICAL', reason: '降' },
    { action: 'adopt', commentId: 'c-lt' }, // → MINOR / error
    { action: 'dismiss', commentId: 'c-h' }, // hint 保持
  ]))
  assert.equal(after.stats.total, 5)
  assert.deepEqual(after.stats.byTriage, { error: 3, suspected: 0, hint: 1, risk: 1 })
  assert.equal(after.stats.bySeverity.CRITICAL, 1, 'override 后的最终级别进 bySeverity')
  assert.equal(after.stats.bySeverity.BLOCKER, 0)
  assert.equal(after.stats.bySeverity.MINOR, 3) // a + lt + h
  assert.equal(after.stats.byPolicy.auto, 1)
  assert.equal(after.stats.byPolicy.confirm, 3)
  assert.equal(after.stats.byPolicy.risk, 1)
  for (const k of ['auto', 'confirm', 'advice', 'risk'] as const) assert.equal(typeof after.stats.byPolicy[k], 'number')
})

test('replay: unconfirmedLongtail 计数（origin∈{model,rule} 且 basis 非 pack 且 confirm 且 pending）', () => {
  const snap = snapshot([
    bLongtail('c-lt1'), // 长尾 pending ✓
    bLongtail('c-lt2', 'MAJOR'), // 长尾 pending ✓
    comment({ commentId: 'c-lt3', origin: 'rule', actionPolicy: 'confirm', confirmState: 'pending', triage: 'suspected', severity: 'MINOR', basis: {} }), // 长尾 pending ✓
    bMk2('c-mk2'), // pack → 不算
    bMk1('c-mk1'), // pack → 不算
    bLlmRef('c-llm'), // 含 llm 题录（origin mechanical）→ 不算
    aAuto('c-a'), // 非 confirm
    cAdvice('c-c'), // 非 confirm
    comment({ commentId: 'c-lt4', origin: 'rule', actionPolicy: 'advice', triage: 'hint', severity: 'SUGGESTION', suggestedEdit: null }), // 非 confirm
  ])
  assert.equal(replay(snap, []).unconfirmedLongtail, 3)
  // 确认一条 → 2；dismiss 一条 → 1
  const eff = replay(snap, seqActions([
    { action: 'adopt', commentId: 'c-lt1' },
    { action: 'dismiss', commentId: 'c-lt2' },
  ]))
  assert.equal(eff.unconfirmedLongtail, 1)
})

test('computeVerdict: 四档边界（未修 BLOCKER / CRITICAL 计数分档）', () => {
  const blockers = (n: number) => Array.from({ length: n }, (_, i) => comment({
    commentId: `c-b${String(i).padStart(2, '0')}`, severity: 'BLOCKER' as Severity, confidence: 'multi_pass' as const, origin: 'model', actionPolicy: 'auto',
  }))
  const criticals = (n: number) => Array.from({ length: n }, (_, i) => comment({
    commentId: `c-c${String(i).padStart(2, '0')}`, severity: 'CRITICAL' as Severity, confidence: 'multi_pass' as const, origin: 'model', actionPolicy: 'auto',
  }))
  const level = (b: number, c: number) => computeVerdict(snapshot([...blockers(b), ...criticals(c)])).level

  assert.equal(level(0, 0), '可进入编校')
  assert.equal(level(0, 1), '小修')
  assert.equal(level(0, 5), '小修')
  assert.equal(level(0, 6), '大修')
  assert.equal(level(0, 9), '大修')
  assert.equal(level(0, 10), '需重构')
  assert.equal(level(1, 0), '大修')
  assert.equal(level(3, 0), '大修')
  assert.equal(level(4, 0), '需重构')
  assert.equal(level(3, 5), '大修')
  assert.equal(level(1, 10), '需重构', '任一满足即可')
  assert.equal(level(4, 10), '需重构')
  // suspected / hint 不计
  const withNonError = snapshot([
    ...blockers(0),
    ...criticals(0),
    comment({ commentId: 'c-s', triage: 'suspected', severity: 'BLOCKER', confidence: 'single_pass' }),
    comment({ commentId: 'c-h', triage: 'hint', severity: 'BLOCKER', confidence: 'certain' }),
  ])
  assert.equal(computeVerdict(withNonError).level, '可进入编校')
})

test('computeVerdict: 已处理（adopted / dismissed / edited）不计；open / stale 计入（§8B.2 v1.7）', () => {
  const snap = snapshot([
    ...Array.from({ length: 4 }, (_, i) => comment({ commentId: `c-bl${i}`, severity: 'BLOCKER', confidence: 'multi_pass' })),
    comment({ commentId: 'c-cr0', severity: 'CRITICAL', confidence: 'multi_pass', origin: 'model' }),
  ])
  assert.equal(computeVerdict(snap).level, '需重构')

  // 4 条 BLOCKER 全部 adopt → 剩 1 CRITICAL → 小修
  let eff = replay(snap, seqActions([0, 1, 2, 3].map(i => ({ action: 'adopt' as const, commentId: `c-bl${i}` }))))
  assert.equal(eff.verdict.level, '小修')

  // 改用 dismiss → 同样已处理
  eff = replay(snap, seqActions([0, 1, 2, 3].map(i => ({ action: 'dismiss' as const, commentId: `c-bl${i}` }))))
  assert.equal(eff.verdict.level, '小修')

  // 改用 edit（人工手改）→ 同样已处理
  eff = replay(snap, seqActions([0, 1, 2, 3].map(i => ({
    action: 'edit' as const, commentId: `c-bl${i}`,
    before: editSide('ch01.b001', 10, 14, 'x'), after: editSide('ch01.b001', 10, 12, 'y'),
  }))))
  assert.equal(eff.verdict.level, '小修', 'edited 视为已处理')

  // stale 视为未处理：offset 失效 → 仍计 BLOCKER
  eff = replay(snap, seqActions([
    { action: 'adopt', commentId: 'c-bl0' },
    { action: 'adopt', commentId: 'c-bl1' },
    { action: 'adopt', commentId: 'c-bl2' },
    { action: 'edit', commentId: 'c-bl3', before: editSide('ch01.b001', 10, 14, 'x'), after: editSide('ch01.b001', 10, 12, 'y'), offsetsAfter: { 'c-bl3': null } },
  ]))
  const stale = eff.comments.find(c => c.commentId === 'c-bl3')!
  assert.equal(stale.editorState, 'stale')
  assert.equal(eff.verdict.level, '大修', 'stale 的 BLOCKER 仍算未修 → 1 条 → 大修')
  assert.equal(isUnprocessedError(stale), true)

  // 4 条全部 adopt → 0/0 → 可进入编校（硬规则：有未修 BLOCKER 不得「可进入编校」自动成立）
  eff = replay(snap, seqActions([0, 1, 2, 3, 4].map((i) => ({ action: 'adopt' as const, commentId: i < 4 ? `c-bl${i}` : 'c-cr0' }))))
  assert.equal(eff.verdict.level, '可进入编校')
})

test('replay verdict: override 只作用于已确认条目（= 已处理，不进未修计数）；stats/severity 随 override 重算；置信三档', () => {
  const snap = snapshot(Array.from({ length: 4 }, (_, i) => comment({
    commentId: `c-bl${i}`, severity: 'BLOCKER', confidence: i === 1 ? 'single_pass' : 'multi_pass',
  })))
  // 未操作：4 BLOCKER → 需重构；basis = 前 3 条（commentId 升序），含 single_pass → 中
  const e0 = replay(snap, [])
  assert.equal(e0.verdict.level, '需重构')
  assert.equal(e0.verdict.basis.length, 3)
  assert.equal(e0.verdict.confidence, '中')

  // 3 条全 multi_pass 的前三 → 高
  const snapHigh = snapshot(Array.from({ length: 4 }, (_, i) => comment({ commentId: `c-bl${i}`, severity: 'BLOCKER', confidence: 'multi_pass' })))
  assert.equal(replay(snapHigh, []).verdict.confidence, '高')

  // 不足 3 条依据 → 低
  const oneBlocker = snapshot([comment({ commentId: 'c-only', severity: 'BLOCKER', confidence: 'multi_pass' })])
  const eLow = replay(oneBlocker, [])
  assert.equal(eLow.verdict.confidence, '低')
  assert.equal(eLow.verdict.basis.length, 1)
  assert.equal(eLow.verdict.level, '大修')

  // rule_k confirm：未确认 → suspected，不进 verdict 计数 → 可进入编校
  const snapK = snapshot(Array.from({ length: 4 }, (_, i) => bMk2(`c-mk${i}`)))
  assert.equal(replay(snapK, []).verdict.level, '可进入编校', '未确认的 suspected 不进未修计数')

  // 4 条全部确认（确认后 BLOCKER）→ adopted（已处理）→ verdict 仍「可进入编校」；stats 按有效视图重算
  const adopted4 = seqActions([
    { action: 'adopt', commentId: 'c-mk0' },
    { action: 'adopt', commentId: 'c-mk1' },
    { action: 'adopt', commentId: 'c-mk2' },
    { action: 'adopt', commentId: 'c-mk3' },
  ])
  const e1 = replay(snapK, adopted4)
  assert.equal(e1.stats.byTriage.error, 4)
  assert.equal(e1.stats.bySeverity.BLOCKER, 4)
  assert.equal(e1.verdict.level, '可进入编校', 'adopted 视为已处理')

  // 对已确认条目 override BLOCKER → CRITICAL（±1 允许）：severity / stats 重算，verdict 不受影响（仍已处理）
  const e2 = replay(snapK, seqActions([
    ...adopted4.map(a => ({ action: a.action, commentId: a.commentId })),
    { action: 'override_severity', commentId: 'c-mk0', severityOverride: 'CRITICAL', reason: '降一级' },
  ]))
  const c0 = e2.comments.find(c => c.commentId === 'c-mk0')!
  assert.equal(c0.severity, 'CRITICAL')
  assert.equal(c0.severityOverride, 'CRITICAL')
  assert.equal(c0.editorState, 'adopted')
  assert.equal(e2.stats.bySeverity.BLOCKER, 3)
  assert.equal(e2.stats.bySeverity.CRITICAL, 1)
  assert.equal(e2.verdict.level, '可进入编校', '已确认/已采纳 = 已处理，不进未修计数')

  // undo override → 回定级表值 BLOCKER、stats 复原
  const e3 = replay(snapK, seqActions([
    ...adopted4.map(a => ({ action: a.action, commentId: a.commentId })),
    { action: 'override_severity', commentId: 'c-mk0', severityOverride: 'CRITICAL', reason: '降一级' },
    { action: 'undo', targetActionId: 'act-5-00000005' },
  ]))
  assert.equal(e3.comments.find(c => c.commentId === 'c-mk0')!.severity, 'BLOCKER')
  assert.equal(e3.stats.bySeverity.BLOCKER, 4)

  // 已处理条目被后续 edit 的 offsetsAfter=null 波及：保持原 editorState（stale 不覆盖已处理态）
  const invalidate = { blockId: 'ch01.b001', charStart: 10, charEnd: 14, text: '旧' }
  const e4 = replay(snapK, seqActions([
    ...adopted4.map(a => ({ action: a.action, commentId: a.commentId })),
    { action: 'edit', commentId: 'c-mk0', before: invalidate, after: invalidate, offsetsAfter: { 'c-mk0': null, 'c-mk1': null, 'c-mk2': null, 'c-mk3': null } },
  ]))
  assert.deepEqual(e4.comments.map(c => c.editorState), ['adopted', 'adopted', 'adopted', 'adopted'], 'stale 不覆盖已处理态')
  assert.equal(e4.verdict.level, '可进入编校')
})

// ============================================================ 6. checkpoint.ts

test('checkpoint: save / load 往返，原子写（无残留 tmp），key sanitize、sha256 防手改', () => {
  const root = mkTmp()
  try {
    const dir = join(root, 'checkpoint')
    const cp = new CheckpointStore(dir, { resume: false, now: () => '2026-12-18T00:00:00.000Z' })
    assert.equal(cp.load('S4/window/ch01-w01').hit, false)
    cp.save('S4/window/ch01-w01', { candidates: [{ q: 'x', n: 1 }] })
    const r = cp.load('S4/window/ch01-w01')
    assert.equal(r.hit, true)
    assert.deepEqual((r as { hit: true; value: unknown }).value, { candidates: [{ q: 'x', n: 1 }] })
    assert.deepEqual(cp.get('S4/window/ch01-w01'), { candidates: [{ q: 'x', n: 1 }] })
    assert.equal(cp.get('nope'), undefined)
    // 文件里带 sha256，且无 tmp 残留
    const f = cp.fileFor('S4/window/ch01-w01')
    assert.match(f, /S4_window_ch01-w01--[0-9a-f]{8}\.json$/)
    assert.equal(f, join(dir, 'S4_window_ch01-w01--' + sha256('S4/window/ch01-w01').slice(0, 8) + '.json'))
    const rec = JSON.parse(readFileSync(f, 'utf8'))
    assert.equal(rec.key, 'S4/window/ch01-w01')
    assert.equal(rec.sha256, sha256(canonical(rec.value)))
    assert.equal(rec.at, '2026-12-18T00:00:00.000Z')
    assert.deepEqual(readdirSync(dir).filter(x => x.includes('.tmp')), [])

    // 手改检查点内容 → sha256 不符 → 视为未命中
    rec.value.candidates = []
    writeFileSync(f, JSON.stringify(rec))
    assert.equal(cp.load('S4/window/ch01-w01').hit, false)

    // 坏 JSON / 空 key
    writeFileSync(f, '{not json')
    assert.equal(cp.load('S4/window/ch01-w01').hit, false)
    assert.throws(() => cp.fileFor('   '), (e: unknown) => e instanceof BrError && (e as BrError).code === 'CHECKPOINT_INVALID')
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('checkpoint: --resume 语义 —— 已完成 stage 复用（skipped N / ran M），全量与续跑结果一致', async () => {
  const root = mkTmp()
  try {
    const dir = join(root, 'cp')
    // 全量跑（resume=false）：3 个 stage 全部执行
    const fresh = new CheckpointStore(dir, { resume: false })
    let computed = 0
    const fn = (label: string) => async () => { computed += 1; return { label, n: computed } }
    const r1 = await fresh.run('S2/cards/ch01', fn('ch01'))
    const r2 = await fresh.run('S2/cards/ch02', fn('ch02'))
    const r3 = await fresh.run('S4/ch01-w01', fn('w01'))
    assert.deepEqual(fresh.stats, { skipped: 0, ran: 3 })
    assert.equal(fresh.summary(), 'skipped 0 / ran 3')
    assert.equal(computed, 3)

    // 续跑（resume=true）：全部命中 → 0 次执行、结果逐字段一致
    const resumed = new CheckpointStore(dir, { resume: true })
    let calls = 0
    const replayFn = async (label: string) => { calls += 1; return { label, n: -1 } }
    const s1 = await resumed.run('S2/cards/ch01', () => replayFn('ch01'))
    const s2 = await resumed.runSync('S2/cards/ch02', () => ({ label: 'x', n: -1 }))
    const s3 = await resumed.run('S4/ch01-w01', () => replayFn('w01'))
    assert.equal(calls, 0, '续跑时已完成 stage 的 fn 不得被调用')
    assert.deepEqual(s1, r1)
    assert.deepEqual(s2, r2)
    assert.deepEqual(s3, r3)
    assert.deepEqual(resumed.stats, { skipped: 3, ran: 0 })
    assert.equal(resumed.summary(), 'skipped 3 / ran 0')

    // 再续跑：新增 1 个 stage → skipped 3 / ran 1
    const s4 = await resumed.run('S6/c1', fn('c1'))
    assert.equal(s4.label, 'c1')
    assert.deepEqual(resumed.stats, { skipped: 3, ran: 1 })
    assert.equal(resumed.summary(), 'skipped 3 / ran 1')

    // 续跑与全量产物（批注集合）一致 100%：按 key 集合比较
    const full = new CheckpointStore(join(root, 'cp-full'), { resume: false })
    for (const [k, v] of [['S2/cards/ch01', r1], ['S2/cards/ch02', r2], ['S4/ch01-w01', r3], ['S6/c1', s4]] as const) full.save(k, v)
    for (const k of ['S2/cards/ch01', 'S2/cards/ch02', 'S4/ch01-w01', 'S6/c1']) {
      assert.deepEqual(resumed.get(k), full.get(k), `续跑结果与全量不一致：${k}`)
    }

    // clear
    assert.equal(resumed.clear(), 4)
    assert.equal(resumed.load('S2/cards/ch01').hit, false)
    assert.equal(resumed.clear(), 0)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

// ============================================================ 7. rev-b1-01 FAIL 修复回归（F1–F9）

test('F1: offsetsAfter[cid]=null 是合法值 —— validateAction / appendAction → readActions → replay 全链 round-trip', () => {
  // 1) validateAction 不再拒 null（写侧口径）
  const editWithNull = {
    actionId: 'act-1-aaaaaaaa', seq: 1, action: 'edit', actor: 'editor', at: '2026-12-18T00:00:00.000Z', source: 'ui',
    commentId: 'c-a',
    before: editSide('ch01.b001', 10, 14, '旧'), after: editSide('ch01.b001', 10, 12, '新'),
    offsetsAfter: { 'c-a': { blockId: 'ch01.b001', charStart: 10, charEnd: 12 }, 'c-b': null },
  }
  assert.equal(validateAction(editWithNull).ok, true, 'edit 的 offsetsAfter 值可为 WorkLocation | null')
  assert.equal(validateAction({ ...editWithNull, offsetsAfter: { 'c-a': 'not-a-loc' } }).ok, false, '其它垃圾值仍拒')
  assert.equal(validateAction({ ...editWithNull, offsetsAfter: { 'c-a': { blockId: 'b', charStart: 5, charEnd: 2 } } }).ok, false, 'charEnd<charStart 仍拒')
  assert.equal(validateAction({ ...editWithNull, action: 'adopt', offsetsAfter: { 'c-b': null } }).ok, true, 'adopt 亦可带 null 标记')

  // 2) appendAction → readActions → replay：真实 stale 编辑写得进、读得出、重放得对
  const root = mkTmp()
  try {
    const file = join(root, 'actions.jsonl')
    const snap = snapshot([aAuto('c-a'), aAuto('c-b'), bMk2('c-mk')])
    // round-trip：用 appendAction 写、readActions 严格读、replay 折叠
    const a1 = appendAction(file, { action: 'adopt', commentId: 'c-mk', at: '2026-12-18T00:00:00.000Z' })
    const a2 = appendAction(file, {
      action: 'edit', commentId: 'c-a', at: '2026-12-18T00:00:01.000Z',
      before: editSide('ch01.b001', 10, 14, '旧'), after: editSide('ch01.b001', 10, 12, '新'),
      offsetsAfter: { 'c-a': { blockId: 'ch01.b001', charStart: 10, charEnd: 12 }, 'c-b': null },
    })
    const raw = readFileSync(file, 'utf8')
    assert.equal(raw.split('\n').filter(Boolean).length, 2)
    const acts = readActions(file) // 严格读：不把 null 行判损坏
    assert.equal(acts.length, 2)
    assert.deepEqual(acts[1]!.offsetsAfter, { 'c-a': { blockId: 'ch01.b001', charStart: 10, charEnd: 12 }, 'c-b': null })
    const eff = replay(snap, acts)
    const byId = new Map(eff.comments.map(c => [c.commentId, c]))
    assert.equal(byId.get('c-a')!.editorState, 'edited')
    assert.deepEqual(byId.get('c-a')!.location.work, { blockId: 'ch01.b001', charStart: 10, charEnd: 12 })
    assert.equal(byId.get('c-b')!.editorState, 'stale', 'offsetsAfter[cid]=null → 该条锚点失效 → stale')
    assert.equal(byId.get('c-mk')!.editorState, 'adopted')
    // lenient 读同文件：不判损坏、无告警、不建 backup
    const before = readdirSync(root).slice().sort()
    const len = readActionsLenient(file)
    assert.equal(len.warning, null)
    assert.equal(len.actions.length, 2)
    assert.deepEqual(readdirSync(root).slice().sort(), before, 'lenient 读合法文件不得产生副作用')
    assert.equal(readFileSync(file, 'utf8'), raw)
    // 再追加一条：seq 续 3（scanActionsFile 的 seq 校验放行合法序列）
    const a3 = appendAction(file, { action: 'seen', commentId: 'c-mk' } as ActionInput)
    // c-mk 不是 risk → replay 报 SEEN_INVALID，但 append 本身只做字段校验（seq=3）
    assert.equal(a3.seq, 3)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('F1/F6: readActionsLenient 的损坏判定只看「JSON / validateAction / seq 连续」，合法 null 行不再被误截', () => {
  const root = mkTmp()
  try {
    const file = join(root, 'actions.jsonl')
    const base = { actor: 'editor', at: '2026-12-18T00:00:00.000Z', source: 'ui' as const }
    const editLine = {
      ...base, actionId: 'act-1-aaaaaaaa', seq: 1, action: 'edit', commentId: 'c-a',
      before: editSide('ch01.b001', 10, 14, '旧'), after: editSide('ch01.b001', 10, 12, '新'),
      offsetsAfter: { 'c-b': null },
    }
    const adoptLine = { ...base, actionId: 'act-2-bbbbbbbb', seq: 2, action: 'adopt', commentId: 'c-b' }
    writeFileSync(file, JSON.stringify(editLine) + '\n' + JSON.stringify(adoptLine) + '\n')
    const r = readActionsLenient(file)
    assert.equal(r.warning, null)
    assert.equal(r.actions.length, 2)
    assert.deepEqual(readActions(file).length, 2)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('F6: readActionsLenient 校验 seq 连续性 —— [1,3] / [1,1] 按损坏截断 + 告警 + 备份', () => {
  const root = mkTmp()
  try {
    const mk = (seq: number, cid: string) => ({
      actionId: `act-${seq}-aaaaaaaa`, seq, action: 'adopt', commentId: cid, actor: 'editor',
      at: '2026-12-18T00:00:00.000Z', source: 'ui',
    })
    const file = join(root, 'actions.jsonl')
    // 缺号 [1,3]
    writeFileSync(file, JSON.stringify(mk(1, 'c1')) + '\n' + JSON.stringify(mk(3, 'c3')) + '\n')
    const g = readActionsLenient(file)
    assert.equal(g.actions.length, 1, '截到底前 1 条合法记录')
    assert.deepEqual(g.actions.map(a => a.seq), [1])
    assert.ok(g.warning)
    assert.match(g.warning!, /seq not contiguous/)
    assert.ok(g.backupFile && existsSync(g.backupFile))
    assert.equal(readActions(file).length, 1)
    assert.equal(readActionsLenient(file).warning, null)

    // 重复 [1,1]
    writeFileSync(file, JSON.stringify(mk(1, 'c1')) + '\n' + JSON.stringify(mk(1, 'c2')) + '\n')
    const d = readActionsLenient(file)
    assert.equal(d.actions.length, 1)
    assert.match(d.warning!, /seq not contiguous/)
    // 首条不是 1 → 全部丢弃 + 告警
    writeFileSync(file, JSON.stringify(mk(2, 'c2')) + '\n' + JSON.stringify(mk(3, 'c3')) + '\n')
    const t = readActionsLenient(file)
    assert.equal(t.actions.length, 0)
    assert.ok(t.warning)
    assert.match(t.warning!, /seq not contiguous/)
    // 后续 replay 不再炸
    assert.deepEqual(readActions(file), [])
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('F7: nextSeq 无磁盘副作用（不重写文件、不建 backup）；appendAction 对无尾换行文件先补换行', () => {
  const root = mkTmp()
  try {
    const file = join(root, 'actions.jsonl')
    const mk = (seq: number, cid: string) => JSON.stringify({
      actionId: `act-${seq}-aaaaaaaa`, seq, action: 'adopt', commentId: cid, actor: 'editor',
      at: '2026-12-18T00:00:00.000Z', source: 'ui',
    })
    // 场景：文件末尾无换行（手写 / 截断残留）
    writeFileSync(file, mk(1, 'c1') + '\n' + mk(2, 'c2'))
    const raw0 = readFileSync(file, 'utf8')
    const beforeFiles = readdirSync(root).slice().sort()
    assert.equal(nextSeq(file), 3, 'nextSeq(path) 读到最后一条合法 seq=2 → 3')
    assert.equal(readFileSync(file, 'utf8'), raw0, 'nextSeq 不得改文件内容')
    assert.deepEqual(readdirSync(root).slice().sort(), beforeFiles, 'nextSeq 不得建 backup / 任何文件')

    // 对「坏尾」文件：nextSeq 只读扫描，不截断不备份
    const badFile = join(root, 'bad.jsonl')
    writeFileSync(badFile, mk(1, 'c1') + '\n{"broken')
    const badRaw = readFileSync(badFile, 'utf8')
    const beforeBad = readdirSync(root).slice().sort()
    assert.equal(nextSeq(badFile), 2)
    assert.equal(readFileSync(badFile, 'utf8'), badRaw)
    assert.deepEqual(readdirSync(root).slice().sort(), beforeBad)

    // appendAction 对无尾换行的文件：先补 '\n' 再写新行 → 两行都合法
    const a = appendAction(file, { action: 'dismiss', commentId: 'c3', at: '2026-12-18T00:00:00.000Z' })
    assert.equal(a.seq, 3)
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean)
    assert.equal(lines.length, 3, '新记录不得与上一行粘在同一行')
    assert.equal(JSON.parse(lines[1]!).commentId, 'c2')
    assert.equal(JSON.parse(lines[2]!).commentId, 'c3')
    // 追加后 readActions 严格可读
    assert.equal(readActions(file).length, 3)
    // 正常（带尾换行）文件再 append 不会多出空行问题
    const b = appendAction(file, { action: 'dismiss', commentId: 'c4', at: '2026-12-18T00:00:00.000Z' })
    assert.equal(b.seq, 4)
    assert.equal(readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 4)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('F2: applyOne 兜底路径（JSON round-trip 后的 effective）同样守 batch_adopt 红线 + 先跑 validateAction', () => {
  const snap = snapshot([aAuto('c-a1'), aAuto('c-a2'), bMk2('c-b')])
  const eff = replay(snap, [])
  const plain = JSON.parse(JSON.stringify(eff)) as EffectiveDocument // 反序列化后的有效视图 → 无重放历史，走兜底路径
  // 合法 batch_adopt（全 A 类）→ 与全量 replay 一致
  const okBatch = seqActions([{ action: 'batch_adopt', batchId: 'b1', commentIds: ['c-a1', 'c-a2'], source: 'cli' }])[0]!
  const inc = applyOne(plain, okBatch)
  const full = replay(snap, [okBatch])
  assert.equal(sha256(canonical(inc)), sha256(canonical(full)), '兜底路径 batch_adopt 与全量 replay 逐字段一致')
  assert.deepEqual(inc.comments.map(c => c.editorState), ['adopted', 'adopted', 'open'])

  // 含 B 类 → BATCH_FORBIDDEN（兜底路径同样拦）
  const badBatch = seqActions([{ action: 'batch_adopt', batchId: 'b2', commentIds: ['c-a1', 'c-b'], source: 'cli' }])[0]!
  const err = expectBrError(() => applyOne(plain, badBatch), 'BATCH_FORBIDDEN')
  assert.match(err.message, /c-b/)
  // 缺 batchId → ACTION_INVALID（validateAction 先拦）
  const noBatchId = seqActions([{ action: 'batch_adopt', commentIds: ['c-a1'], source: 'cli' }])[0]!
  expectBrError(() => applyOne(plain, noBatchId), 'ACTION_INVALID')
  // 缺 commentId 的 adopt → ACTION_INVALID
  expectBrError(() => applyOne(plain, seqActions([{ action: 'adopt' }])[0]!), 'ACTION_INVALID')
  // 兜底路径的 dismiss 已确认条目同样拦（与 fold 同口径）
  const adoptedPlain = JSON.parse(JSON.stringify(replay(snap, seqActions([{ action: 'adopt', commentId: 'c-b' }])))) as EffectiveDocument
  expectBrError(() => applyOne(adoptedPlain, seqActions([{ action: 'dismiss', commentId: 'c-b' }])[0]!), 'DISMISS_FORBIDDEN')
  // 兜底路径的 risk 门禁同口径
  const riskSnap = snapshot([rRisk('c-r')])
  const riskPlain = JSON.parse(JSON.stringify(replay(riskSnap, []))) as EffectiveDocument
  expectBrError(() => applyOne(riskPlain, seqActions([{ action: 'dismiss', commentId: 'c-r' }])[0]!), 'ACTION_INVALID')
})

test('F4: hint 行（banned_word_legit_quote）两动作互斥 —— dismiss ↛ mark_needs_fix；mark_needs_fix ↛ dismiss', () => {
  const snap = snapshot([bHint('c-h')])
  // 封案后不得再「改为需修改」
  const e1 = expectBrError(() => replay(snap, seqActions([
    { action: 'dismiss', commentId: 'c-h' },
    { action: 'mark_needs_fix', commentId: 'c-h' },
  ])), 'MARK_NEEDS_FIX_INVALID')
  assert.match(e1.message, /dismissed/)
  // 「改为需修改」后不得再「确认无误（封案）」
  expectBrError(() => replay(snap, seqActions([
    { action: 'mark_needs_fix', commentId: 'c-h' },
    { action: 'dismiss', commentId: 'c-h' },
  ])), 'DISMISS_FORBIDDEN')
  // 重复 mark_needs_fix → 拒（已 confirmed）
  expectBrError(() => replay(snap, seqActions([
    { action: 'mark_needs_fix', commentId: 'c-h' },
    { action: 'mark_needs_fix', commentId: 'c-h' },
  ])), 'MARK_NEEDS_FIX_INVALID')
  // 手改（edited）后不得再 mark_needs_fix
  expectBrError(() => replay(snap, seqActions([
    { action: 'edit', commentId: 'c-h', before: editSide('ch01.b001', 10, 14, '旧'), after: editSide('ch01.b001', 10, 14, '新') },
    { action: 'mark_needs_fix', commentId: 'c-h' },
  ])), 'MARK_NEEDS_FIX_INVALID')
  // 锚点失效（stale）后不得 mark_needs_fix
  expectBrError(() => replay(snap, seqActions([
    { action: 'edit', commentId: 'c-h', before: editSide('ch01.b001', 10, 14, '旧'), after: editSide('ch01.b001', 10, 14, '新'), offsetsAfter: { 'c-h': null } },
    { action: 'mark_needs_fix', commentId: 'c-h' },
  ])), 'MARK_NEEDS_FIX_INVALID')
  // undo 回到 open+pending 后可改选另一条路径
  const eff = replay(snap, seqActions([
    { action: 'mark_needs_fix', commentId: 'c-h' },
    { action: 'undo', targetActionId: 'act-1-00000001' },
    { action: 'dismiss', commentId: 'c-h' },
  ]))
  assert.equal(eff.comments[0]!.editorState, 'dismissed')
  assert.equal(eff.comments[0]!.confirmState, 'rejected')
  assert.equal(eff.comments[0]!.triage, 'hint')
})

test('F5: override ±1 基准与注入的 defaultConfirmSeverity 同源（注入 MAJOR / MINOR / CRITICAL 三例）', () => {
  // 基础：M-K2 条，注入定级表把「M-K2 确认后」分别设为 MAJOR / MINOR / CRITICAL → ±1 边界随注入基准走
  const cases: Array<{ base: Severity; allow: Severity[]; deny: Severity[] }> = [
    { base: 'MAJOR', allow: ['CRITICAL', 'MINOR'], deny: ['BLOCKER', 'SUGGESTION'] },
    { base: 'MINOR', allow: ['MAJOR', 'SUGGESTION'], deny: ['BLOCKER', 'CRITICAL'] },
    { base: 'CRITICAL', allow: ['BLOCKER', 'MAJOR'], deny: ['MINOR', 'SUGGESTION'] },
  ]
  for (const c of cases) {
    const snap = snapshot([bMk2('c-b')])
    const opts: ReplayOptions = { defaultConfirmSeverity: () => c.base }
    // 确认后 severity = 注入值
    const eff = replay(snap, seqActions([{ action: 'adopt', commentId: 'c-b' }]), opts)
    assert.equal(eff.comments[0]!.severity, c.base, `注入基准 ${c.base} 应生效`)
    // 允许的一级
    for (const allow of c.allow) {
      const e = replay(snap, seqActions([
        { action: 'adopt', commentId: 'c-b' },
        { action: 'override_severity', commentId: 'c-b', severityOverride: allow, reason: '±1' },
      ]), opts)
      assert.equal(e.comments[0]!.severity, allow, `注入基准 ${c.base} → ${allow} 应允许（±1）`)
    }
    // 越级拒绝
    for (const deny of c.deny) {
      expectBrError(() => replay(snap, seqActions([
        { action: 'adopt', commentId: 'c-b' },
        { action: 'override_severity', commentId: 'c-b', severityOverride: deny, reason: '越级' },
      ]), opts), 'OVERRIDE_FORBIDDEN')
    }
  }
  // 直测 canOverrideSeverity 的可选基准参数
  const confirmed = { ...bMk2('c'), editorState: 'adopted' as const, confirmState: 'confirmed' as const, triage: 'error' as const }
  assert.equal(canOverrideSeverity(confirmed, 'CRITICAL').ok, true, '缺省基准=内置定级表（BLOCKER）→ CRITICAL ±1')
  assert.equal(canOverrideSeverity(confirmed, 'MINOR', 'MINOR').ok, true, '基准 MINOR → MINOR 自身 ok（0 级）')
  assert.equal(canOverrideSeverity(confirmed, 'MAJOR', 'MINOR').ok, true, '基准 MINOR → MAJOR ±1')
  assert.equal(canOverrideSeverity(confirmed, 'SUGGESTION', 'MINOR').ok, true, '基准 MINOR → SUGGESTION ±1')
  assert.equal(canOverrideSeverity(confirmed, 'BLOCKER', 'MINOR').ok, false, '基准 MINOR → BLOCKER 跨 3 级')
  assert.equal(canOverrideSeverity(confirmed, 'MAJOR', 'CRITICAL').ok, true, '基准 CRITICAL → MAJOR ±1')
  assert.equal(canOverrideSeverity(confirmed, 'BLOCKER', 'CRITICAL').ok, true, '基准 CRITICAL → BLOCKER ±1（与内置基准下「BLOCKER→BLOCKER」不同）')
  assert.equal(canOverrideSeverity(confirmed, 'MINOR', 'CRITICAL').ok, false, '基准 CRITICAL → MINOR 跨 2 级')
  // 结构性禁调不受注入基准影响（hint 行 / 长尾候选 / A 类 / 未确认）
  const hintConfirmed = { ...bHint('c'), editorState: 'dismissed' as const, confirmState: 'rejected' as const }
  assert.equal(canOverrideSeverity(hintConfirmed, 'MINOR', 'MINOR').ok, false)
  const lt = { ...bLongtail('c', 'MINOR'), editorState: 'adopted' as const, confirmState: 'confirmed' as const, triage: 'error' as const }
  assert.equal(canOverrideSeverity(lt, 'MAJOR', 'MAJOR').ok, true)
  assert.equal(canOverrideSeverity(lt, 'BLOCKER', 'CRITICAL').ok, false, '长尾候选即使基准 CRITICAL 也不得升 BLOCKER')
})

test('F8: risk 待核条目只有 seen —— dismiss / edit / adopt / override / mark_needs_fix 均被拒，seen 仍可用', () => {
  const snap = snapshot([rRisk('c-r'), aAuto('c-a')])
  expectBrError(() => replay(snap, seqActions([{ action: 'dismiss', commentId: 'c-r' }])), 'ACTION_INVALID')
  expectBrError(() => replay(snap, seqActions([{ action: 'edit', commentId: 'c-r', before: editSide('ch01.b001', 10, 14, '旧'), after: editSide('ch01.b001', 10, 14, '新') }])), 'ACTION_INVALID')
  // adopt → no-op（risk 不改 triage / severity，也不报错）
  const e = replay(snap, seqActions([{ action: 'adopt', commentId: 'c-r' }, { action: 'seen', commentId: 'c-r' }]))
  const r = e.comments.find(c => c.commentId === 'c-r')!
  assert.equal(r.editorState, 'open')
  assert.equal(r.triage, 'risk')
  assert.equal(r.severity, 'SUGGESTION')
  assert.deepEqual(e.seen, { 'c-r': true })
  // 空白处编辑（无 commentId 的 anchor edit）不受 risk 门禁影响（未指向 risk 条目）
  const e2 = replay(snap, seqActions([{
    action: 'edit', anchor: { blockId: 'ch01.b001', charStart: 0, charEnd: 1, quoteSelector: { exact: 'x', prefix: '', suffix: '' } },
    before: editSide('ch01.b001', 0, 0, ''), after: editSide('ch01.b001', 0, 1, '新'),
  }]))
  assert.equal(e2.comments[0]!.editorState, 'open')
})

test('F9: checkpoint save(undefined) → CHECKPOINT_INVALID；key 折叠碰撞不再同文件', () => {
  const root = mkTmp()
  try {
    const cp = new CheckpointStore(join(root, 'cp'), { resume: false })
    expectBrError(() => cp.save('k', undefined), 'CHECKPOINT_INVALID')
    expectBrError(() => cp.save('k', { big: 1n }), 'CHECKPOINT_INVALID')
    // null 是合法的「空结果」
    assert.equal(cp.save('k', null).key, 'k')
    assert.deepEqual(cp.get('k'), null)
    // 撞名：'S4/window/ch01-w01' 与 'S4_window_ch01-w01' 的 sanitize 前缀相同 → 加 hash 后不同文件
    const f1 = cp.fileFor('S4/window/ch01-w01')
    const f2 = cp.fileFor('S4_window_ch01-w01')
    assert.notEqual(f1, f2, '折叠碰撞的两个 key 不得落同一文件')
    assert.match(f1, /^.*S4_window_ch01-w01--[0-9a-f]{8}\.json$/)
    cp.save('S4/window/ch01-w01', { v: 'slash' })
    cp.save('S4_window_ch01-w01', { v: 'underscore' })
    assert.deepEqual(cp.get('S4/window/ch01-w01'), { v: 'slash' })
    assert.deepEqual(cp.get('S4_window_ch01-w01'), { v: 'underscore' })
    // 同一 key 稳定
    assert.equal(cp.fileFor('S4/window/ch01-w01'), f1)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('口径裁定: stale 不覆盖已处理态（adopted / dismissed / edited 的条目 offsetsAfter=null 时保持原 editorState）', () => {
  const snap = snapshot([aAuto('c-a1'), aAuto('c-a2'), aAuto('c-a3'), comment({ commentId: 'c-open', severity: 'BLOCKER', confidence: 'multi_pass' }), bMk2('c-b')])
  const eff = replay(snap, seqActions([
    { action: 'adopt', commentId: 'c-a1' }, // adopted
    { action: 'dismiss', commentId: 'c-a2' }, // dismissed
    { action: 'edit', commentId: 'c-a3', before: editSide('ch01.b001', 10, 14, 'x'), after: editSide('ch01.b001', 10, 12, 'y') }, // edited
    { action: 'adopt', commentId: 'c-b' }, // adopted (confirm)
    { action: 'edit', commentId: 'c-a1', before: editSide('ch01.b001', 20, 24, 'x'), after: editSide('ch01.b001', 20, 22, 'y'), offsetsAfter: {
      'c-a1': null, 'c-a2': null, 'c-a3': null, 'c-open': null, 'c-b': null,
    } },
  ]))
  const byId = new Map(eff.comments.map(c => [c.commentId, c]))
  assert.equal(byId.get('c-a1')!.editorState, 'adopted', 'adopted 不被 null 覆盖')
  assert.equal(byId.get('c-a2')!.editorState, 'dismissed')
  assert.equal(byId.get('c-a3')!.editorState, 'edited')
  assert.equal(byId.get('c-b')!.editorState, 'adopted')
  assert.equal(byId.get('c-b')!.severity, 'BLOCKER')
  assert.equal(byId.get('c-open')!.editorState, 'stale', '未处理条目仍置 stale')
  // 已处理条目不计未修；stale 的 open 条目若为 error 仍计入
  assert.equal(isUnprocessedError(byId.get('c-a1')!), false)
  assert.equal(isUnprocessedError(byId.get('c-a3')!), false)
  assert.equal(isUnprocessedError(byId.get('c-open')!), true)
  assert.equal(eff.verdict.level, '大修', 'c-open 仍是未修 BLOCKER（1 条）')
})
