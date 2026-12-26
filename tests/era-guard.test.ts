/**
 * tests/era-guard.test.ts —— D-075 确定性年号→公元换算护栏。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyEraGuard, findEraMismatches, parseReignYear, REIGN_START_YEAR } from '../src/fuse/era-guard.ts'
import { defaultConfirmSeverity } from '../src/fuse/triage.ts'
import type { BookMap, ReviewComment } from '../src/contracts.ts'

function bmWith(text: string, blockId = 'ch02.b002'): BookMap {
  return {
    schemaVersion: '1.0', bookId: 'b', title: 't', source: 'md', sourcePath: 'x.md', sourceSha256: '',
    chapters: [{ chapterId: 'ch02', title: '二', blockIds: [blockId], charCount: text.length }],
    blocks: [{ blockId, chapterId: 'ch02', type: 'paragraph', text, bookStart: 0, bookEnd: text.length }],
    notes: [],
  } as unknown as BookMap
}

function modelComment(start: number, end: number, text: string): ReviewComment {
  return {
    commentId: 'c-model-era', origin: 'model', lane: 'review', triage: 'hint', severity: 'MINOR',
    category: 'fact', confidence: 'single_pass',
    summary: '「乾隆四十年」与括注「1776年」换算不一致，待核。',
    bodyMarkdown: '建议改为「按年号与公元纪年换算，乾隆元年为1736年，乾隆四十年对应当为1775年」',
    location: {
      book: {
        chapterId: 'ch02', blockId: 'ch02.b002', charStart: start, charEnd: end,
        quoteSelector: { exact: text, prefix: '', suffix: '' },
      },
    },
    evidence: [], basis: {},
    suggestedEdit: { kind: 'replace', text: '按年号与公元纪年换算，乾隆元年为1736年，乾隆四十年对应当为1775年' },
    actionPolicy: 'advice', editorState: 'open',
  }
}

test('parseReignYear：元 / 四十 / 二十三 / 八', () => {
  assert.equal(parseReignYear('元'), 1)
  assert.equal(parseReignYear('四十'), 40)
  assert.equal(parseReignYear('二十三'), 23)
  assert.equal(parseReignYear('八'), 8)
  assert.equal(parseReignYear('〇五'), 5)
  assert.equal(parseReignYear('甲乙'), null)
  assert.equal(REIGN_START_YEAR['乾隆'], 1736)
})

test('findEraMismatches：乾隆四十年（1776年）→ 1775；一致不报；前置括注也认', () => {
  assert.deepEqual(findEraMismatches('乾隆四十年（1775年），清廷编纂文献。'), [])
  const hits = findEraMismatches('乾隆四十年（1776年），清廷编纂文献。')
  assert.equal(hits.length, 1)
  assert.equal(hits[0]!.stated, 1776)
  assert.equal(hits[0]!.expected, 1775)
  assert.equal('乾隆四十年（1776年），清廷编纂文献。'.slice(hits[0]!.start, hits[0]!.end), '1776年')
  const before = findEraMismatches('（1776年）乾隆四十年，清廷编纂文献。')
  assert.equal(before.length, 1)
  assert.equal(before[0]!.expected, 1775)
})

test('D-075 护栏：模型 MINOR 候选纠正为正确替换文本 + 确认后升 BLOCKER（红线 #3 合规）', () => {
  const text = '乾隆四十年（1776年），清廷编纂文献。'
  const bm = bmWith(text)
  const s = text.indexOf('乾隆四十年')
  const c = modelComment(s, s + 10, '乾隆四十年')
  const doc = { comments: [c] }
  assert.equal(applyEraGuard(doc, bm), 1)
  // 红线 #3：未确认 B 类快照保持 suspected / 最高 MAJOR
  assert.equal(c.triage, 'suspected')
  assert.equal(c.severity, 'MAJOR')
  assert.equal(c.actionPolicy, 'confirm')
  assert.equal(c.confidence, 'certain')
  assert.equal(c.ruleTag, 'era_mismatch')
  assert.equal((c as ReviewComment & { confirmSeverity?: string }).confirmSeverity, 'BLOCKER')
  // 正确修改：只替换 1776年 → 1775年，说明不进正文
  assert.deepEqual(c.suggestedEdit, { kind: 'replace', text: '1775年' })
  assert.equal(c.location.book.charStart, text.indexOf('1776年'))
  assert.equal(c.location.book.charEnd, text.indexOf('1776年') + '1776年'.length)
  assert.equal(c.location.book.quoteSelector?.exact, '1776年')
  assert.match(c.summary, /1736/)
  assert.match(c.summary, /1775/)
  assert.ok(!c.summary.includes('建议改为「按年号'))
  // 确认后由 defaultConfirmSeverity 升 BLOCKER
  assert.equal(defaultConfirmSeverity(c), 'BLOCKER')
})

test('D-075 护栏：纪年一致时不改动模型候选', () => {
  const text = '乾隆四十年（1775年），清廷编纂文献。'
  const bm = bmWith(text)
  const c = modelComment(0, 5, '乾隆四十年')
  const before = JSON.stringify(c)
  assert.equal(applyEraGuard({ comments: [c] }, bm), 0)
  assert.equal(JSON.stringify(c), before)
})

test('D-077 护栏不误改同块内无关批注（第一章案例：杭州市/清廷编纂文献不可被改成纪年）', () => {
  const text = '乾隆四十年（1776年），清廷编纂文献；而在杭州市西湖区属于江苏省的错误记载中，编辑必须第一时间核查行政区划归属。'
  const bm = bmWith(text, 'ch01.b003')
  const a = modelComment(text.indexOf('杭州市'), text.indexOf('杭州市') + 3, '杭州市')
  a.summary = '地名层级 / 归属错误：「杭州市」——与江苏省矛盾'
  const b = modelComment(text.indexOf('清廷编纂文献'), text.indexOf('清廷编纂文献') + 6, '清廷编纂文献')
  b.summary = '“清廷编纂文献”未指明具体文献，需核对'
  const before = [JSON.stringify(a), JSON.stringify(b)]
  assert.equal(applyEraGuard({ comments: [a, b] }, bm), 0)
  assert.deepEqual([JSON.stringify(a), JSON.stringify(b)], before)
})
