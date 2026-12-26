import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
import { createViewerServer } from '../src/viewer/index.ts'
import type { BookMap, ReviewDocument } from '../src/contracts.ts'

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

test('rev-cli #20 learned 端到端闭环：工作台 /api/edit 自动学习 → GET /api/learned 持久化 → 第二本新书自动检出', async () => {
  const outDir = mkTmpDir()
  const learnedDir = mkTmpDir()
  try {
    const text1 = '本书严格按步就班推进编校流程。'
    const bm1 = {
      schemaVersion: '1.0',
      bookId: 'e2e-book-1',
      title: '端到端样书一',
      sourcePath: join(outDir, 'book1.md'),
      chapters: [{ chapterId: 'ch01', title: '第一章', blockIds: ['ch01.b001'], charCount: text1.length }],
      blocks: [{ blockId: 'ch01.b001', chapterId: 'ch01', type: 'paragraph', text: text1, charCount: text1.length }],
    } as unknown as BookMap
    const rev1 = {
      schemaVersion: '1.0',
      bookId: 'e2e-book-1',
      bookTitle: '端到端样书一',
      createdAt: '2026-12-26T00:00:00Z',
      verdict: { level: '可进入编校', basis: [] },
      comments: [],
    } as unknown as ReviewDocument
    writeFileSync(join(outDir, 'bookmap.json'), JSON.stringify(bm1), 'utf8')
    writeFileSync(join(outDir, 'review.json'), JSON.stringify(rev1), 'utf8')

    const srv = await createViewerServer({ outDir, learnedDir, port: 0 })
    try {
      const s = text1.indexOf('按步就班')
      const base = srv.url.replace(/\/$/, '')
      const editRes = await fetch(`${base}/api/edit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          anchor: { blockId: 'ch01.b001', charStart: s, charEnd: s + 4, quoteSelector: { exact: '按步就班' } },
          before: { blockId: 'ch01.b001', charStart: s, charEnd: s + 4, text: '按步就班' },
          after: { blockId: 'ch01.b001', charStart: s, charEnd: s + 4, text: '按部就班' },
        }),
      })
      assert.equal(editRes.status, 200)
      const editJson = await editRes.json() as { ok: boolean; autoLearned?: { wrong: string; right: string; source?: string } }
      assert.equal(editJson.ok, true)
      assert.equal(editJson.autoLearned?.wrong, '按步就班')
      assert.equal(editJson.autoLearned?.right, '按部就班')
      assert.equal(editJson.autoLearned?.source, 'auto-edit')

      // GET /api/learned 持久化可读
      const listRes = await fetch(`${base}/api/learned`)
      const listJson = await listRes.json() as { lexicon: { wrong: string; right: string }[] }
      assert.ok(listJson.lexicon.some((r) => r.wrong === '按步就班' && r.right === '按部就班'))
    } finally {
      await srv.close()
    }

    // 第二本全新书稿：无需任何人工录入，S3 机械层自动检出「按步就班 → 按部就班」
    const bm2 = {
      bookId: 'e2e-book-2',
      title: '端到端样书二',
      sourcePath: 'book2.md',
      chapters: [{ chapterId: 'ch01', title: '序言', blockIds: ['b1'] }],
      blocks: [{ blockId: 'b1', chapterId: 'ch01', type: 'paragraph', text: '我们在新稿里又误写了按步就班。' }],
    } as unknown as BookMap
    const mech = runMechanical(bm2, { learnedStateDir: learnedDir })
    const hit = mech.findings.find((f) => f.ruleId === 'R-LEARNED-LEXICON' && f.old === '按步就班')
    assert.ok(hit, '第二本新书稿必须自动命中工作台手改学会的词对')
    assert.equal(hit.newText, '按部就班')
  } finally {
    rmSync(outDir, { recursive: true, force: true })
    rmSync(learnedDir, { recursive: true, force: true })
  }
})
