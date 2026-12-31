/**
 * tests/prompts-d108.test.ts —— D-108 公文改稿专项提示词防回归护栏。
 *
 * 第七篇（共产党员网《公文修改五例》）复盘：升级前五类考点都抓到了，但「开头语序」「表彰决定希望对象」等细节不够精确。
 * 本测试只锁定模板提示词加载与新增约束条款（不调用 LLM），防止后续改稿误删条款。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { renderPrompt } from '../src/agents/prompts.ts'

test('D-108 提示词：三份审读模板均载入公文改稿专项且保留关键约束', () => {
  const proof = renderPrompt('proof', { context: '' })
  const verifier = renderPrompt('verifier', { pass: 1, passes: 4, context: '' })
  const completeness = renderPrompt('completeness', { context: '', candidates: '[]' })

  assert.match(proof, /公文改稿专项/)
  assert.match(proof, /目的在前、依据在后/)
  assert.match(proof, /表彰决定「希望」对象/)
  assert.match(proof, /穿靴戴帽/)
  assert.match(proof, /防误伤/)
  assert.match(proof, /题注识别/)

  assert.match(verifier, /公文类专项/)
  assert.match(verifier, /目的在前、依据在后/)
  assert.match(verifier, /未受表彰的其他单位/)
  assert.match(verifier, /防误伤/)

  assert.match(completeness, /公文类查漏/)
  assert.match(completeness, /目的在前、依据在后/)
  assert.match(completeness, /希望/)
})

test('D-108 提示词：debate 裁决模板明确公文类裁决，不误杀由A向B、A转变', () => {
  const debate = renderPrompt('debate', { context: '', candidates: '[]' })
  assert.match(debate, /公文类候选裁决/)
  assert.match(debate, /由A向B、A转变/)
  assert.match(debate, /应返回 rejected/)
  assert.match(debate, /题注只是线索/)
})

test('D-108 提示词：渲染后首行仍是 TASK 契约，并保留上下文小节标题', () => {
  for (const [task, vars] of [
    ['proof', { context: '' }],
    ['verifier', { pass: 1, passes: 4, context: '' }],
    ['completeness', { context: '', candidates: '[]' }],
    ['debate', { context: '', candidates: '[]' }],
  ] as const) {
    const text = renderPrompt(task, vars)
    assert.equal(text.split('\n')[0], `TASK: ${task.toUpperCase()}`)
    assert.match(text, /## 上下文/)
  }
})
