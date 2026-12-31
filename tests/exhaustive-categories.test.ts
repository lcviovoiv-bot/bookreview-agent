/** tests/exhaustive-categories.test.ts —— v2.2 §4.1：15 → 29 类（只增不改名），每类有编辑语。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { CATEGORIES } from '../src/config/constants.ts'
import { CATEGORY_LABEL, categoryLabel } from '../src/report/labels.ts'

const OLD15 = ['typo', 'punctuation', 'unit', 'numbering', 'arithmetic', 'citation', 'duplicate', 'consistency', 'logic', 'structure', 'evidence', 'coherence', 'style', 'data', 'compliance']
const NEW14 = ['number', 'date', 'format', 'references', 'proper_noun', 'terminology', 'formula', 'image', 'footnote', 'layout', 'omission', 'spelling_variant', 'translation', 'romanization']

test('CATEGORIES：保留原 15 类 + 新增 14 类 = 29（无改名、无重复）', () => {
  assert.equal(CATEGORIES.length, 29)
  assert.equal(new Set(CATEGORIES).size, 29)
  for (const c of OLD15) assert.ok((CATEGORIES as readonly string[]).includes(c), `旧类被删：${c}`)
  for (const c of NEW14) assert.ok((CATEGORIES as readonly string[]).includes(c), `新类缺：${c}`)
})

test('29 类都有编辑语（不落到「其他」）', () => {
  for (const c of CATEGORIES) {
    assert.ok(CATEGORY_LABEL[c], `缺编辑语：${c}`)
    assert.notEqual(categoryLabel(c), '其他', `被映射成其他：${c}`)
  }
})
