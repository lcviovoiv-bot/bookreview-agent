/**
 * tests/answer-key.test.ts —— D-114 O3 标准答案对照脚本（eval/answer-key.ts）的纯函数测试。
 *
 * 背景：第八篇考点命中率 7–21%，塌方在跑完之后才被发现 → 把「对照标准答案」做成跑完即跑的一步。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { scoreAnswerKey, type AnswerKeyFile } from '../eval/answer-key.ts'

const key: AnswerKeyFile = JSON.parse(readFileSync(new URL('../eval/answer-key/08.json', import.meta.url), 'utf8'))

const comments = [
  // hit：C2 「完全」绝对化
  { commentId: 'c-hit', summary: '仅凭观摩即得出「完全可以学习借鉴」的绝对结论，证据不足。', bodyMarkdown: '', location: { book: { blockId: 'ch01.b037' } } },
  // near：C1 摘要里有「并列/结构不匀」类词（不含 needAll 的「不精练」）
  { commentId: 'c-near', summary: '并列条目结构不匀。', bodyMarkdown: '', location: { book: { blockId: 'ch01.b032' } } },
  // 无关
  { commentId: 'c-none', summary: '错别字：栽决→裁决。', bodyMarkdown: '', location: { book: { blockId: 'ch01.b001' } } },
]

test('answer-key：scoreAnswerKey 逐考点给出 hit/near/miss 与命中率', () => {
  const rep = scoreAnswerKey(key, comments)
  assert.equal(rep.total, 7)
  assert.equal(rep.hit + rep.near + rep.miss, 7)
  const c2 = rep.points.find((p) => p.id === 'C2')!
  assert.equal(c2.calculated, 'hit', 'C2「完全」绝对化应判 hit')
  assert.ok(c2.matchedCommentIds.includes('c-hit'))
  const c1 = rep.points.find((p) => p.id === 'C1')!
  assert.equal(c1.calculated, 'near', 'C1 概括不精练应判 near')
  const a2 = rep.points.find((p) => p.id === 'A2')!
  assert.equal(a2.calculated, 'miss', 'A2 总领线无命中应判 miss')
  assert.ok(rep.hitRate > 0 && rep.hitRate <= 1)
  assert.equal(rep.ok, true)
})

test('answer-key：08.json 数据自洽（7 个考点、id 唯一）', () => {
  assert.equal(key.paper, '08')
  assert.equal(key.points.length, 7)
  const ids = new Set(key.points.map((p) => p.id))
  assert.equal(ids.size, 7)
  for (const p of key.points) assert.ok(p.name && p.name.length > 0)
})

test('answer-key：空 comments → 全部 miss（不崩、不假阳）', () => {
  const rep = scoreAnswerKey(key, [])
  assert.equal(rep.hit, 0)
  assert.equal(rep.near, 0)
  assert.equal(rep.miss, 7)
})
