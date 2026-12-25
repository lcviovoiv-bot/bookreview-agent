import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  addLearnedRule,
  deleteLearnedRule,
  extractMinimalEditPair,
  formatLearnedGuidelinesPrompt,
  loadLearnedConfig,
  loadLearnedRules,
  maybeAutoLearnPair,
  saveLearnedConfig,
} from '../src/store/learned.ts'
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

test('全自动无感学习：extractMinimalEditPair + maybeAutoLearnPair + 开关控制 + 防污染护栏', () => {
  const dir = mkTmpDir()
  try {
    // 默认自动学习开启
    assert.equal(loadLearnedConfig(dir).autoLearn, true)

    // 短词/成语直接完整保留，不截短误伤
    assert.deepEqual(extractMinimalEditPair('按步就班', '按部就班'), { wrong: '按步就班', right: '按部就班' })
    // 长句局部改错：自动裁剪公共前后缀，单字差异向左扩回成词组
    const p = extractMinimalEditPair('本书讨论了清代财政与户部岁入问题', '本书讨论了清代财政与户部岁出问题')
    assert.ok(p && p.wrong.length >= 2 && p.wrong !== p.right, '长句单字改错应扩回词组')

    // 护栏：纯数字、单字、相同文本、换行整段改写均拒绝
    assert.equal(extractMinimalEditPair('1776', '1775'), null)
    assert.equal(extractMinimalEditPair('的', '地'), null)
    assert.equal(extractMinimalEditPair('相同', '相同'), null)
    assert.equal(extractMinimalEditPair('第一行\n第二行', '第一行\n改后'), null)

    // 自动学习入库 + 同词对去重
    const learned = maybeAutoLearnPair('按步就班', '按部就班', { source: 'auto-edit', sourceBook: '样书A' }, dir)
    assert.ok(learned)
    assert.equal(learned.wrong, '按步就班')
    assert.equal(learned.right, '按部就班')
    assert.equal(learned.source, 'auto-edit')
    assert.equal(maybeAutoLearnPair('按步就班', '按部就班', { source: 'auto-edit' }, dir), null, '已存在同词对不重复写入')

    // 关闭开关后不再自动写入
    saveLearnedConfig({ autoLearn: false }, dir)
    assert.equal(loadLearnedConfig(dir).autoLearn, false)
    assert.equal(maybeAutoLearnPair('墨守成规', '墨守成法', { source: 'auto-adopt' }, dir), null)
    assert.equal(loadLearnedRules(dir).lexicon.length, 1)

    // rev-cli #3 自动通道额外防污染护栏：常见短语/虚词改写/数字改数字均拒绝
    saveLearnedConfig({ autoLearn: true }, dir)
    assert.equal(maybeAutoLearnPair('这个问题很严重', '这个问题很关键', { source: 'auto-edit' }, dir), null)
    assert.equal(maybeAutoLearnPair('2019年3月', '2020年3月', { source: 'auto-edit' }, dir), null)
    assert.equal(maybeAutoLearnPair('哈哈', '呵呵', { source: 'auto-edit' }, dir), null)
    assert.equal(loadLearnedRules(dir).lexicon.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
