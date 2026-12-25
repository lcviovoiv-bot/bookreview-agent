import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { addLearnedRule, deleteLearnedRule, formatLearnedGuidelinesPrompt, loadLearnedRules } from '../src/store/learned.ts'
import { runMechanical } from '../src/mechanical/index.ts'
import type { BookMap } from '../src/contracts.ts'

function mkTmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'br-learned-'))
}

test('自进化词库：新增词对规则 → 新书稿 runMechanical 自动 100% 检出 → 删除后不再检出', () => {
  const dir = mkTmpDir()
  try {
    const r = addLearnedRule({
      kind: 'lexicon',
      wrong: '司马迁著《汉书》',
      right: '班固著《汉书》',
      reason: '史书作者常混',
      severity: 'CRITICAL',
      sourceBook: '测试书稿A',
    }, dir)
    assert.equal(r.kind, 'lexicon')

    // 毒样本门禁：wrong === right 必须拒；单字字面规则也必须拒（防误伤全文）
    assert.throws(() => addLearnedRule({ kind: 'lexicon', wrong: '一样', right: '一样' }, dir), /相同|防毒/)
    assert.throws(() => addLearnedRule({ kind: 'lexicon', wrong: '的', right: '地' }, dir), /至少需 2/)

    // 模拟另一本新初稿包含该漏检问题
    const newDraft: BookMap = {
      bookId: 'draft-2',
      title: '测试新初稿B',
      sourcePath: 'draft-b.md',
      chapters: [{ chapterId: 'ch01', title: '第一章', blockIds: ['b1'] }],
      blocks: [
        { blockId: 'b1', chapterId: 'ch01', type: 'paragraph', text: '据史料记载，司马迁著《汉书》详述西汉典制。' },
      ],
    } as unknown as BookMap

    const mech = runMechanical(newDraft, { learnedStateDir: dir })
    const hit = mech.findings.find((f) => f.ruleId === 'R-LEARNED-LEXICON')
    assert.ok(hit, '新初稿必须自动命中自进化词库规则')
    assert.equal(hit.old, '司马迁著《汉书》')
    assert.equal(hit.newText, '班固著《汉书》')
    assert.equal(hit.severity, 'MAJOR')
    assert.equal(hit.triage, 'suspected')

    // 删除规则后再跑：不再检出
    assert.equal(deleteLearnedRule(r.id, dir), true)
    const mechAfter = runMechanical(newDraft, { learnedStateDir: dir })
    assert.equal(mechAfter.findings.filter((f) => f.ruleId === 'R-LEARNED-LEXICON').length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('自进化语义/体例经验：保存、加载、格式化为 S4/S6 提示词并支持删除', () => {
  const dir = mkTmpDir()
  try {
    const g = addLearnedRule({
      kind: 'guideline',
      title: '表格合计单位核对',
      instruction: '正文用万元时，表头单位不得混用亿元或元，须逐表核对。',
      example: '表3-2表头写亿元但正文写320万元',
    }, dir)
    assert.equal(g.kind, 'guideline')

    const store = loadLearnedRules(dir)
    assert.equal(store.guidelines.length, 1)
    const prompt = formatLearnedGuidelinesPrompt(store.guidelines)
    assert.ok(prompt.includes('编辑部自进化审查经验'))
    assert.ok(prompt.includes('表格合计单位核对'))
    assert.ok(prompt.includes('表3-2表头写亿元'))

    assert.equal(deleteLearnedRule(g.id, dir), true)
    assert.equal(loadLearnedRules(dir).guidelines.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
