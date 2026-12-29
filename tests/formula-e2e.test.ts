/**
 * tests/formula-e2e.test.ts —— D-083 公式端到端夹具：真实 .docx OMML + 正文排版破损 + .tex 数学保护块。
 *
 * 验证三层并行不冲突：
 *  1) .docx 真实 OMML 公式 → extractDocxOmmlFormulas → buildSymbolFormulaLedger（语义/符号台账）；
 *  2) 正文确定性排版破损 → runMechanical C-FORMAT-* → arbitrate A 类 auto suggestedEdit →
 *     exportFromActions 写回（修订 docx，原稿字节不变）；
 *  3) .tex 数学环境 → excluded:'code' + texProtected，不被 C-FORMAT-* 命中，exportTexPatch 拒绝修改公式。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

import type { BookMap, ReviewDocument } from '../src/contracts.ts'
import { SCHEMA_VERSION } from '../src/contracts.ts'
import { parseDocument } from '../src/doc/index.ts'
import { extractDocxOmmlFormulas } from '../src/doc/docx.ts'
import { exportTexPatch, parseTexText } from '../src/doc/tex.ts'
import { buildBookmap } from '../src/structure/bookmap.ts'
import { runMechanical } from '../src/mechanical/index.ts'
import { arbitrate } from '../src/fuse/arbitrate.ts'
import { exportFromActions } from '../src/edit/export-from-actions.ts'
import { buildSymbolFormulaLedger } from '../src/stem/symbol-ledger.ts'
import { auditReview } from '../src/report/audit.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const DOCX_FIXTURE = resolve(HERE, '../fixtures/docx-multipart.docx')
const TEX_FIXTURE = resolve(HERE, '../fixtures/sample-stem.tex')
const TEX_SRC = readFileSync(TEX_FIXTURE, 'utf8')

function bookMapOf(lines: string[], sourcePath: string): BookMap {
  const blocks = lines.map((text, i) => ({
    blockId: `ch01.b${String(i + 1).padStart(3, '0')}`,
    chapterId: 'ch01',
    type: 'paragraph' as const,
    text,
    bookStart: 0,
    bookEnd: text.length,
    docxParagraph: 1,
  }))
  return {
    schemaVersion: SCHEMA_VERSION,
    source: 'docx',
    sourcePath,
    sourceSha256: '0'.repeat(64),
    bookId: 'formula-e2e',
    title: '公式端到端夹具',
    chapters: [{ chapterId: 'ch01', title: '第1章', blockIds: blocks.map(b => b.blockId), charCount: blocks.reduce((n, b) => n + b.text.length, 0) }],
    blocks,
    notes: [],
  }
}

test('D-083 .docx OMML 符号台账 + 正文 C-FORMAT 纠偏 + .tex 数学只读保护，三者并行不冲突', async () => {
  assert.ok(existsSync(DOCX_FIXTURE), '真实 .docx 夹具应存在')

  // 1) 真实 .docx OMML → 符号台账（只读语义侧）
  const docxBytes = readFileSync(DOCX_FIXTURE)
  const ommls = extractDocxOmmlFormulas(docxBytes)
  assert.ok(ommls.length >= 1, '应抽出至少一条 OMML 公式')
  assert.ok(ommls.some(f => /E\s*=\s*mc/.test(f.latex)), `OMML→LaTeX 应含 E=mc：${JSON.stringify(ommls.map(f => f.latex))}`)
  const docxParsed = await parseDocument(DOCX_FIXTURE)
  const docxBm = buildBookmap(docxParsed)
  const stemLedger = buildSymbolFormulaLedger(ommls.map(f => {
    const blk = docxBm.blocks.find(b => b.docxParagraph === f.paraIndex) ?? docxBm.blocks[0]!
    return {
      formulaId: f.formulaId,
      latex: f.latex,
      source: 'omml' as const,
      location: { chapterId: blk.chapterId, blockId: blk.blockId, charStart: 0, charEnd: Math.min(blk.text.length, 32) },
    }
  }))
  assert.ok(stemLedger.entries.length > 0, '符号台账应有符号出现记录')

  // 2) 正文排版破损 → 机械 C-FORMAT → 裁决 A 类 → 导出写回
  const orig = 'p=7.36×10⁻¹4；当 x＝y＋1 时，f(x)＝（x＋1）÷2。'
  const tmp = mkdtempSync(join(tmpdir(), 'br-formula-e2e-'))
  try {
    const srcPath = join(tmp, 'manuscript.docx')
    writeFileSync(srcPath, docxBytes)
    const bm = bookMapOf([orig], srcPath)
    const mech = runMechanical(bm)
    const formulaFindings = mech.findings.filter(f => f.checkerId === 'formula')
    assert.equal(formulaFindings.length, 7, '应精确给出 7 条确定性排版建议')
    assert.deepEqual([...new Set(formulaFindings.map(f => f.ruleId))].sort(), ['C-FORMAT-DELIM', 'C-FORMAT-OP', 'C-FORMAT-SCI'])

    const doc: ReviewDocument = arbitrate({
      bm,
      mechanical: mech.findings,
      kb: [],
      kbRisk: [],
      candidates: [],
      asOf: '2026-12-29',
      dataAsOf: '2026-01-20',
      staleAtReview: false,
      asOfStale: false,
      bookTitle: '公式端到端夹具',
      bookId: 'formula-e2e',
      unanchored: [],
    }).doc
    const auto = doc.comments.filter(c => c.actionPolicy === 'auto' && c.suggestedEdit)
    assert.equal(auto.length, formulaFindings.length, '所有确定性公式建议都应进 A 类 auto')
    assert.equal(auditReview(doc).ok, true)

    const outDir = join(tmp, 'out')
    const res = await exportFromActions({
      effective: { ...doc, effectiveOf: 'review.json', appliedActions: 0 },
      actions: [],
      bm,
      sourcePath: srcPath,
      outDir,
      mode: 'errata',
      autoAdoptA: true,
    })
    assert.equal(res.problems.length, 0, `导出不应有问题：${JSON.stringify(res.problems)}`)
    assert.equal(readFileSync(srcPath).equals(docxBytes), true, '不覆盖原稿')
    assert.equal(existsSync(join(outDir, 'changes.jsonl')), true, '应落盘改稿账本')
    const changes = readFileSync(join(outDir, 'changes.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.equal(changes.length, 7, '7 条建议全部进改稿账本')
    assert.ok(changes.every((c: { old: string; new: string }) => c.old !== c.new))

    // 3) .tex 数学环境：解析保护 + C-FORMAT 不命中 + exportTexPatch 拒绝修改
    const texParsed = parseTexText(TEX_SRC)
    const protectedMath = texParsed.texBlocks.filter(b => b.texKind === 'math')
    assert.ok(protectedMath.length >= 1)
    assert.equal(protectedMath.every(b => b.excluded === 'code' && b.texProtected === true), true)
    const texBm = bookMapOf(TEX_SRC.split('\n').filter(s => s.trim().length > 0), TEX_FIXTURE)
    assert.equal(runMechanical(texBm).findings.filter(f => f.checkerId === 'formula').length, 0, '受保护 .tex 数学块不进自动纠偏')
    const eq = protectedMath[0] as (typeof protectedMath)[number] & { blockId?: string }
    eq.blockId = 'ch01.b001'
    const patch = exportTexPatch([
      { action: 'edit', commentId: 'c-math', before: { blockId: 'ch01.b001', charStart: 0, charEnd: 3, text: eq.text.slice(0, 3) }, after: { blockId: 'ch01.b001', charStart: 0, charEnd: 3, text: 'xxx' } },
    ], { sourceText: TEX_SRC, parsed: texParsed })
    assert.equal(patch.hunks.length, 0)
    assert.ok(patch.rejected.every(r => r.reason === 'math-protected'))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
