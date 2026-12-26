/**
 * tests/doc-tex.test.ts —— v2.0 Phase 3 / task-59：.tex 解析 + .patch 导出验收。
 * 只用 node:test + node:assert；含 equation/tabular 的样书解析出三级 BookMap，
 * patch 应用后 100% 保持可编译（确定性断言），数学环境只读保护不被 fix 替换。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseTexText, parseTexFile, extractCitations, exportTexPatch, applyTexPatch, checkTexCompilable, TEX_MATH_EXCLUDED } from '../src/doc/tex.ts'
import { parseDocumentTex, detectFormatTex, assessQuality } from '../src/doc/index.ts'
import { buildBookmap } from '../src/structure/bookmap.ts'
import type { TexBlock, TexEditAction } from '../src/doc/tex.ts'

const here = fileURLToPath(new URL('.', import.meta.url))
const fixture = join(here, '..', 'fixtures', 'sample-stem.tex')
const src = readFileSync(fixture, 'utf8')

test('tex: \chapter/\section/\subsection → heading 三级；章标题不含 \\label', () => {
  const r = parseTexText(src)
  const headings = r.texBlocks.filter(b => b.texKind === 'heading')
  assert.deepEqual(headings.map(b => b.headingLevel), [1, 2, 3, 2, 1])
  assert.deepEqual(headings.map(b => b.text), ['绪论', '研究动机', '数学环境示例', '实验数据', '结论'])
  assert.ok(headings.every(b => !b.text.includes('\\label')))
})

test('tex: 数学环境（equation/align/\[...\]/$...$）只读保护 → excluded:code + texProtected', () => {
  const r = parseTexText(src)
  const math = r.texBlocks.filter(b => b.texKind === 'math')
  assert.equal(math.length, 4, 'equation + display + align + inline 共 4 个数学块')
  assert.ok(math.every(b => b.texProtected === true))
  assert.ok(math.every(b => b.excluded === TEX_MATH_EXCLUDED))
  assert.deepEqual(math.map(b => b.texMath), ['inline', 'equation', 'display', 'align'])
  assert.ok(math.some(b => b.text.includes('\\begin{equation}') && b.text.includes('\\end{equation}')))
  assert.ok(math.some(b => b.text.includes('\\begin{align}') && b.text.includes('\\end{align}')))
})

test('tex: tabular 表格 → table 块；\\cite/\\ref → texCitations；% 注释 → comment 块', () => {
  const r = parseTexText(src)
  const tables = r.texBlocks.filter(b => b.texKind === 'table')
  assert.equal(tables.length, 1)
  assert.equal(tables[0]!.type, 'table')
  assert.ok(tables[0]!.text.includes('\\begin{tabular}{lcr}'))
  const cites = r.texBlocks.flatMap(b => b.texCitations ?? [])
  assert.ok(cites.some(c => c.kind === 'cite' && c.key === 'knuth1984'))
  assert.ok(cites.some(c => c.kind === 'cite' && c.key === 'lamport1994'))
  assert.ok(cites.some(c => c.kind === 'ref' && c.key === 'fig:framework'))
  assert.deepEqual(extractCitations('\\cite{a,b}\\ref{c}'), [
    { kind: 'cite', key: 'a' }, { kind: 'cite', key: 'b' }, { kind: 'ref', key: 'c' },
  ])
  const comments = r.texBlocks.filter(b => b.texKind === 'comment')
  assert.ok(comments.length >= 1)
  assert.ok(comments.every(b => b.texComment === true && b.text.startsWith('%')))
})

test('tex: 块级定位锚点 texSourceStart/End 精确覆盖源文本', () => {
  const r = parseTexText(src)
  for (const b of r.texBlocks) {
    assert.ok(typeof b.texSourceStart === 'number' && typeof b.texSourceEnd === 'number')
    assert.ok(b.texSourceStart! >= 0 && b.texSourceEnd! <= src.length)
    assert.ok(b.texSourceEnd! > b.texSourceStart!, `块 ${b.texKind} 的源区间非空`)
    assert.equal(src.slice(b.texSourceStart!, b.texSourceEnd!), b.text, '源区间切片 === 块 text')
  }
})

test('tex: 解析确定性（同输入两次逐字段一致）', () => {
  assert.deepEqual(parseTexText(src), parseTexText(src))
})

test('tex: 含 equation/tabular 的样书解析出三级 BookMap（章→节→块 + 块级锚点）', async () => {
  const parsed = await parseDocumentTex(fixture)
  assert.equal(parsed.diagnostics?.notes[0], 'source=tex')
  assert.equal(parsed.source, 'tex') // lead 已扩展 ParsedDoc['source'] 联合类型（v2.0 Phase 3）
  assert.equal(parsed.chapters.length, 2, '两章：绪论 / 结论')
  assert.deepEqual(parsed.chapters.map(c => c.title), ['绪论', '结论'])
  const bm = buildBookmap(parsed)
  assert.equal(bm.chapters.length, 2)
  assert.deepEqual(bm.chapters.map(c => c.title), ['绪论', '结论'])
  const headings = bm.blocks.filter(b => b.type === 'heading')
  assert.deepEqual(headings.map(b => b.headingLevel), [1, 2, 3, 2, 1])
  const tables = bm.blocks.filter(b => b.type === 'table')
  assert.equal(tables.length, 1)
  const math = bm.blocks.filter(b => b.excluded === TEX_MATH_EXCLUDED)
  assert.equal(math.length, 4)
  // 块级可定位锚点：blockId 格式 chNN.bNNN 且章内唯一
  assert.ok(bm.blocks.every(b => /^ch\d+\.b\d{3}$/.test(b.blockId)))
  assert.equal(new Set(bm.blocks.map(b => b.blockId)).size, bm.blocks.length)
  const q = assessQuality(parsed)
  assert.equal(q.acceptable, true, '样书 Q0 质检通过')
})

test('tex: .patch 导出——确定性文本替换应用到原 .tex 后可编译，且不改数学环境', () => {
  const parsed = parseTexText(src)
  const actions: TexEditAction[] = [
    { action: 'edit', commentId: 'c1', oldText: '本章介绍研究背景与方法', newText: '本章介绍研究背景、方法与技术路线' },
    { action: 'edit', commentId: 'c2', oldText: '理工专著需要稳定处理数学公式与表格，保证可编译性不受审读影响。', newText: '理工专著需要稳定处理数学公式与表格，且保证可编译性不受审读影响。' },
  ]
  const p = exportTexPatch(actions, { sourceText: src, parsed, fileName: 'sample-stem.tex' })
  assert.equal(p.rejected.length, 0, JSON.stringify(p.rejected))
  assert.equal(p.hunks.length, 2)
  assert.ok(p.patch.startsWith('--- a/sample-stem.tex'))
  assert.ok(p.patch.includes('+++ b/sample-stem.tex'))
  assert.ok(p.patch.includes('@@ -'))
  assert.ok(p.patch.includes('+本章介绍研究背景、方法与技术路线'))

  const applied = applyTexPatch(src, p.hunks)
  assert.ok(applied.includes('本章介绍研究背景、方法与技术路线'))
  assert.ok(applied.includes('理工专著需要稳定处理数学公式与表格，且保证可编译性不受审读影响。'))
  assert.deepEqual(checkTexCompilable(applied), { ok: true })

  // 数学环境文本逐字不变（红线：patch 不改数学结构）
  const mathBefore = parsed.texBlocks.filter(b => b.texKind === 'math').map(b => b.text)
  const afterParsed = parseTexText(applied)
  const mathAfter = afterParsed.texBlocks.filter(b => b.texKind === 'math').map(b => b.text)
  assert.deepEqual(mathAfter, mathBefore)
  assert.deepEqual(checkTexCompilable(src), { ok: true })
})

test('tex: 数学环境只读保护——指向公式块的 edit 动作被拒绝（math-protected）', () => {
  const parsed = parseTexText(src)
  const eq = parsed.texBlocks.find(b => b.texTag === 'equation')! as TexBlock & { blockId?: string }
  eq.blockId = 'ch01.b005' // 模拟 BookMap 分配的 blockId 回填
  const actions: TexEditAction[] = [
    { action: 'edit', commentId: 'c-math', before: { blockId: 'ch01.b005', charStart: 0, charEnd: eq.text.length, text: eq.text }, after: { blockId: 'ch01.b005', charStart: 0, charEnd: 3, text: 'xxx' } },
    // 轻量格式：oldText 落在 display 数学区间内
    { action: 'edit', commentId: 'c-display', oldText: '\\int_0^1 x^2', newText: '\\int_0^2 x^2' },
  ]
  const p = exportTexPatch(actions, { sourceText: src, parsed })
  assert.equal(p.hunks.length, 0)
  assert.equal(p.patch, '')
  assert.equal(p.rejected.length, 2)
  assert.ok(p.rejected.every(r => r.reason === 'math-protected'), JSON.stringify(p.rejected))
})

test('tex: 数学环境只读保护——after 含数学环境语法的动作被拒绝', () => {
  const parsed = parseTexText(src)
  const p = exportTexPatch(
    [{ action: 'edit', oldText: '本章介绍研究背景与方法', newText: '\\begin{equation}1+1=2\\end{equation}' }],
    { sourceText: src, parsed },
  )
  assert.equal(p.hunks.length, 0)
  assert.equal(p.rejected[0]!.reason, 'math-syntax-in-after')
})

test('tex: patch 定位失败/重叠/空替换保守拒绝（确定性，不静默改错位置）', () => {
  const parsed = parseTexText(src)
  const miss = exportTexPatch([{ action: 'edit', oldText: '不存在的锚点文本', newText: 'x' }], { sourceText: src, parsed })
  assert.equal(miss.rejected[0]!.reason, 'source-mismatch')
  const ambiguous = exportTexPatch([{ action: 'edit', oldText: '本章', newText: 'x' }], { sourceText: src, parsed })
  assert.equal(ambiguous.rejected[0]!.reason, 'ambiguous-anchor')
  const noop = exportTexPatch([{ action: 'edit', oldText: '本章介绍研究背景与方法', newText: '本章介绍研究背景与方法' }], { sourceText: src, parsed })
  assert.equal(noop.rejected[0]!.reason, 'no-op')
})

test('tex: checkTexCompilable 确定性检测环境/$/括号不配对', () => {
  assert.deepEqual(checkTexCompilable('\\begin{equation}x\\end{equation}'), { ok: true })
  assert.equal(checkTexCompilable('\\begin{equation}x').ok, false)
  assert.equal(checkTexCompilable('\\begin{tabular}{cc}x\\end{tabular}\\end{tabular}').ok, false)
  assert.equal(checkTexCompilable('\\[ x^2').ok, false)
  assert.equal(checkTexCompilable('$x^2').ok, false)
  assert.deepEqual(checkTexCompilable('\\$100 与 $x$'), { ok: true })
})

test('tex: 注册入口 detectFormatTex + parseDocumentTex + parseTexFile sha256', async () => {
  assert.equal(detectFormatTex('a.tex'), 'tex')
  assert.equal(detectFormatTex('A.TEX'), 'tex')
  assert.equal(detectFormatTex('a.md'), undefined)
  const { result, sourceSha256 } = parseTexFile(fixture)
  assert.match(sourceSha256, /^[0-9a-f]{64}$/)
  assert.deepEqual(result.texBlocks, parseTexText(src).texBlocks)
  const parsed = await parseDocumentTex(fixture)
  assert.equal(parsed.sourceSha256, sourceSha256)
  assert.equal(parsed.title, '绪论') // 首个章标题
})

test('tex: 数学环境跳过审读替换——Q0 notes 明示只读保护', async () => {
  const parsed = await parseDocumentTex(fixture)
  assert.ok(parsed.diagnostics!.notes.some(n => n.includes('只读保护')))
  assert.ok(parsed.diagnostics!.notes.some(n => n.includes('equation/align')))
  assert.ok(parsed.blocks.filter(b => b.excluded === TEX_MATH_EXCLUDED).length >= 4)
})

test('tex: 文档结构命令整段识别线性无 ReDoS（rev-docedit #1：30× \\noindent < 200ms）', () => {
  const src = '\\noindent '.repeat(30) + 'x'
  const t0 = Date.now()
  const res = parseTexText(src)
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 200, `30× \\noindent 耗时 ${elapsed}ms（旧版嵌套量词 27s）`)
  assert.ok(res.texBlocks.length >= 1)
})
