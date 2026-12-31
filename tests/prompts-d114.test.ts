/**
 * tests/prompts-d114.test.ts —— D-114 第八篇「篇法」判据提示词防回归护栏。
 *
 * 背景：第八篇（公文改稿案例，改结构/改逻辑）考点命中率 7–21%——「例1 标题空泛」「例1 缺总领线」
 * 「例3 开场白单薄」「例5 概括不精练」全未召回。根因：三份审读模板只有「纠错型」判据，
 * 且 verifier.md「不报纯主观文风偏好」把篇法自我禁言；C1 结构通道只查「章」层级。
 *
 * 本测试锁定「篇法」判据条款存在（不调用 LLM），防止后续改稿误删。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { renderPrompt } from '../src/agents/prompts.ts'

test('D-114 篇法：proof / verifier / completeness 三份模板均载入篇法审查条款', () => {
  const proof = renderPrompt('proof', { context: '' })
  const verifier = renderPrompt('verifier', { pass: 1, passes: 4, context: '' })
  const completeness = renderPrompt('completeness', { context: '', candidates: '[]' })

  for (const [name, text] of [['proof', proof], ['verifier', verifier], ['completeness', completeness]] as const) {
    assert.match(text, /篇法/, `${name} 缺「篇法」判据`)
    assert.match(text, /空泛/, `${name} 缺「标题空泛」`)
    assert.match(text, /总领/, `${name} 缺「总领线」`)
    assert.match(text, /单薄/, `${name} 缺「开场白单薄」`)
  }
})

test('D-114 篇法：verifier 把「不报纯主观文风偏好」改为「无原文依据」并给出篇法豁免', () => {
  const verifier = renderPrompt('verifier', { pass: 1, passes: 4, context: '' })
  assert.doesNotMatch(verifier, /只报确有文字依据的问题，不报纯主观文风偏好。/)
  assert.match(verifier, /不报\*\*无原文依据\*\*的纯主观文风偏好/)
  assert.match(verifier, /篇法类判断不属「主观文风偏好」/)
})

test('D-114 篇法：C1 结构通道载入篇法审查，且限定 hint/SUGGESTION', () => {
  const c1 = renderPrompt('C1', { channel: 'C1', direction: '正序', bookContext: '' })
  assert.match(c1, /篇法审查（改结构 \/ 改稿案例类原稿）/)
  assert.match(c1, /空泛、不新颖/)
  assert.match(c1, /suggestedTriage` 只能 `hint`/)
  assert.match(c1, /suggestedSeverity` 只能 `SUGGESTION`/)
})

test('D-114 篇法：四路透镜不再「无差别」禁评文风（留篇法出口）', () => {
  const lens = (k: string): string => renderPrompt(k as Parameters<typeof renderPrompt>[0], { pass: 1, passes: 4, context: '' })
  const l1 = lens('verifier-lens1')
  const l3 = lens('verifier-lens3')
  assert.match(l1, /无原文依据的\*\*论证文风/)
  assert.match(l3, /只就原文能指出的\*\*论证强弱/)
})

test('D-114 篇法：渲染后首行仍是 TASK 契约（未破坏首行）', () => {
  assert.equal(renderPrompt('verifier', { pass: 1, passes: 4, context: '' }).split('\n')[0], 'TASK: VERIFIER')
  assert.equal(renderPrompt('proof', { context: '' }).split('\n')[0], 'TASK: PROOF')
  assert.equal(renderPrompt('completeness', { context: '', candidates: '[]' }).split('\n')[0], 'TASK: COMPLETENESS')
  assert.equal(renderPrompt('C1', { channel: 'C1', direction: '正序', bookContext: '' }).split('\n')[0], 'TASK: CHANNEL')
})
