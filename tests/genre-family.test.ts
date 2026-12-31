/**
 * tests/genre-family.test.ts —— D-114 O5 体裁族归一（判据组分流）。
 *
 * 第八篇书卡 `genre` 是模型自造名（「公文写作修改方法原稿样本」），未被识别为「改稿案例」。
 * 本测试锁定 `genreFamilyOf` 的归一语义，以及两处 bookCardText 都注入了「判据组：…」一行。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { genreFamilyOf, genreFamilyLabel } from '../src/config/constants.ts'

test('genreFamilyOf：改稿案例类 → rewrite-case', () => {
  assert.equal(genreFamilyOf('公文写作修改方法原稿样本'), 'rewrite-case')
  assert.equal(genreFamilyOf('公文改稿案例'), 'rewrite-case')
  assert.equal(genreFamilyOf('改结构、改逻辑'), 'rewrite-case')
  assert.equal(genreFamilyOf('公文改稿'), 'rewrite-case')
})

test('genreFamilyOf：学术/论文/空 → default', () => {
  assert.equal(genreFamilyOf('学术专著'), 'default')
  assert.equal(genreFamilyOf('编辑加工题原稿'), 'default')
  assert.equal(genreFamilyOf(''), 'default')
  assert.equal(genreFamilyOf(undefined), 'default')
  assert.equal(genreFamilyOf(null), 'default')
})

test('genreFamilyLabel：rewrite-case 标注「篇法为主」', () => {
  assert.match(genreFamilyLabel('rewrite-case'), /篇法/)
  assert.match(genreFamilyLabel('default'), /学术专著/)
})

test('bookCardText 两处（run-review / channels）都注入「判据组：」一行', () => {
  for (const f of ['src/agents/run-review.ts', 'src/agents/channels/index.ts']) {
    const s = readFileSync(f, 'utf8')
    assert.match(s, /判据组：\$\{genreFamilyLabel\(genreFamilyOf\(bc\.genre\)\)\}/, `${f} 缺判据组注入`)
  }
})
