/**
 * tests/formula-format.test.ts —— D-082 公式格式识别 / 错误建议 / 调整成正确格式回归。
 *
 * 覆盖：
 *  - 科学计数法负指数破损 10⁻¹4 / 10⁻5 / 10^-14 → 唯一正确上标；
 *  - 全角运算符（x＝y＋1）与全角定界符（（x＋1）÷2）→ 半角；
 *  - 误报护栏：已是正确上标 10⁻¹⁴、中文“甲＝乙”、章节号“（一）总则”、普通中文括注不报；
 *  - anchor 不变量 old === block.text.slice(...)、newText !== old、triage/severity 口径；
 *  - runMechanical 集成 + 倒序应用全部 suggestedEdit 后整句变为正确格式，无重叠冲突。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { BookBlock, BookMap } from '../src/contracts.ts'
import { SCHEMA_VERSION } from '../src/contracts.ts'
import { runMechanical } from '../src/mechanical/index.ts'
import {
  checkFormulaFormat,
  checkScientificNotation,
  checkFormulaOperators,
  checkFormulaDelimiters,
} from '../src/mechanical/checkers/formula.ts'

function bmOf(lines: string[]): BookMap {
  const blocks: BookBlock[] = lines.map((text, i) => ({
    blockId: `b${String(i + 1).padStart(3, '0')}`,
    chapterId: 'ch01',
    type: 'paragraph',
    text,
    bookStart: 0,
    bookEnd: text.length,
  }))
  return {
    schemaVersion: SCHEMA_VERSION,
    source: 'md',
    sourcePath: '/synthetic/formula.md',
    sourceSha256: '0'.repeat(64),
    bookId: 'formula-test',
    title: '公式测试',
    chapters: [{ chapterId: 'ch01', title: '第1章', blockIds: blocks.map(b => b.blockId), charCount: blocks.reduce((n, b) => n + b.text.length, 0) }],
    blocks,
    notes: [],
  }
}

function assertAnchors(bm: BookMap, findings: ReturnType<typeof runMechanical>['findings']): void {
  const byId = new Map(bm.blocks.map(b => [b.blockId, b]))
  for (const f of findings) {
    const b = byId.get(f.blockId)
    assert.ok(b, `未知 blockId ${f.blockId}`)
    assert.equal(f.old, b.text.slice(f.charStart, f.charEnd), `锚点不一致：${f.ruleId}`)
    if (f.checkerId === 'formula') {
      assert.ok(f.newText && f.newText !== f.old, `公式纠偏必须有唯一替换文本：${f.ruleId}`)
      assert.equal(f.triage, 'error')
      assert.equal(f.severity, 'MINOR')
    }
  }
}

function applyAll(bm: BookMap, findings: ReturnType<typeof runMechanical>['findings']): string {
  const byId = new Map(bm.blocks.map(b => [b.blockId, b.text]))
  const list = findings.filter(f => f.newText !== undefined && f.newText !== f.old).slice().sort((a, b) => b.charStart - a.charStart)
  for (const f of list) {
    const cur = byId.get(f.blockId)!
    assert.equal(cur.slice(f.charStart, f.charEnd), f.old, '倒序应用时锚点仍须一致')
    byId.set(f.blockId, cur.slice(0, f.charStart) + f.newText! + cur.slice(f.charEnd))
  }
  return byId.get('b001')!
}

test('D-082 科学计数法负指数破损：10⁻¹4 / 10⁻5 / 10^-14 → 10⁻¹⁴ / 10⁻⁵', () => {
  const bm = bmOf(['p=7.36×10⁻¹4；p=1.1×10⁻5；p=10^-14；p=10^{-5}。'])
  const fs = checkScientificNotation(bm)
  assertAnchors(bm, fs)
  assert.deepEqual(fs.map(f => [f.old, f.newText]), [
    ['10⁻¹4', '10⁻¹⁴'],
    ['10⁻5', '10⁻⁵'],
    ['10^-14', '10⁻¹⁴'],
    ['10^{-5}', '10⁻⁵'],
  ])
})

test('D-082 全角运算符与定界符：x＝y＋1 / （x＋1）÷2 → 半角数学排版', () => {
  const bm = bmOf(['当 x＝y＋1 时，f(x)＝（x＋1）÷2。'])
  const ops = checkFormulaOperators(bm)
  const delims = checkFormulaDelimiters(bm)
  assertAnchors(bm, ops)
  assertAnchors(bm, delims)
  assert.ok(ops.some(f => f.old === '＝' && f.newText === '='))
  assert.ok(ops.some(f => f.old === '＋' && f.newText === '+'))
  assert.ok(delims.some(f => f.old === '（' && f.newText === '('))
  assert.ok(delims.some(f => f.old === '）' && f.newText === ')'))
})

test('D-082 误报护栏：正确上标、中文标点、章节号、中文括注不报', () => {
  const bm = bmOf([
    'p=7.36×10⁻¹⁴；p=1.1×10⁻⁵；x = y + 1。',
    '中文语境下“甲＝乙”的说明与“（一）总则”。',
    '本文（含公式说明）讨论变量之间的关系。',
  ])
  assert.deepEqual(checkFormulaFormat(bm), [])
})

test('D-082 调整成正确格式：runMechanical 建议倒序应用后整句排版正确且无重叠冲突', () => {
  const bm = bmOf(['p=7.36×10⁻¹4；当 x＝y＋1 时，f(x)＝（x＋1）÷2。'])
  const a = runMechanical(bm)
  assert.deepEqual(a, runMechanical(bm), '确定性')
  assert.equal(a.errors.length, 0)
  assertAnchors(bm, a.findings)
  const fs = a.findings.filter(f => f.checkerId === 'formula')
  assert.ok(fs.some(f => f.ruleId === 'C-FORMAT-SCI'))
  assert.ok(fs.some(f => f.ruleId === 'C-FORMAT-OP'))
  assert.ok(fs.some(f => f.ruleId === 'C-FORMAT-DELIM'))
  const fixed = applyAll(bm, a.findings)
  assert.equal(fixed, 'p=7.36×10⁻¹⁴；当 x=y+1 时，f(x)=(x+1)÷2。')
})

test('D-082 受保护数学块（.tex texProtected / excluded=code）不进公式格式自动纠偏', () => {
  const bm = bmOf([])
  bm.blocks.push({ blockId: 'm001', chapterId: 'ch01', text: '10⁻¹4', type: 'paragraph', bookStart: 0, bookEnd: 6, excluded: 'code' })
  assert.deepEqual(checkFormulaFormat(bm), [])
  assert.deepEqual(runMechanical(bm).findings.filter(f => f.checkerId === 'formula'), [])
})

test('D-087 误报护栏：题录年份（期号）与中文附括注不进公式定界符纠偏', () => {
  const bm = bmOf([
    '李晓峰. 让许三多的“热鸡蛋”远离战场[N].解放军报，2012（8）.',
    '新闻与传播研究，2000（4）42',
    '当 x＝y＋1 时，f(x)＝（x＋1）÷2。',
  ])
  const delims = checkFormulaDelimiters(bm).map(f => f.old)
  assert.deepEqual(delims, ['（', '）'], '仅公式为半角括号，年份（期号）不报')
})

test('D-087 误报护栏：题录年份（期号）与中文附括注不进公式定界符纠偏', () => {
  const bm = bmOf([
    '李晓峰. 让许三多的“热鸡蛋”远离战场[N].解放军报，2012（8）.',
    '新闻与传播研究，2000（4）42',
    '当 x＝y＋1 时，f(x)＝（x＋1）÷2。',
  ])
  const delims = checkFormulaDelimiters(bm).map(f => f.old)
  assert.deepEqual(delims, ['（', '）'], '仅公式为半角括号，年份（期号）不报')
})
