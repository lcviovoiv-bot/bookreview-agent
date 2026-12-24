/**
 * tests/stem.test.ts —— task-61 验收：OMML→LaTeX + 符号台账 + OCR 只读侧车（node:test + node:assert）。
 *
 * 覆盖：
 *  - OMML 夹具：分式/根式/求和/定界符/矩阵/上下标确定性转换；malformed XML 与未知元素明确报错。
 *  - 符号台账：跨章不一致、未定义符号、低置信 OCR 候选、review.json comment 锚点字段。
 *  - OCR sidecar：只读 JSON 加载/排序、缺失跳过、低置信只进 risk、格式错误抛错、不联网不内置引擎。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

import { BrError } from '../src/util/errors.ts'
import type { LedgerEntry } from '../src/structure/ledger.ts'
import {
  ommlToLatex,
  ommlToLatexString,
  parseOmmlXml,
} from '../src/stem/omml-to-latex.ts'
import {
  buildSymbolFormulaLedger,
  buildSymbolFormulaLedgerFromOmml,
  extractSymbols,
  formulaRegistryItemFromOcr,
  symbolIssueToComment,
} from '../src/stem/symbol-ledger.ts'
import {
  OCR_CONFIDENCE_FLOOR,
  OCR_SIDECAR_FORMAT,
  loadOcrSidecar,
  lookupOcrCandidate,
  lowConfidenceCandidates,
  ocrSidecarDisclosure,
  toFormulaRegistryItem,
} from '../src/stem/ocr-sidecar.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const OMML_FIXTURE = resolve(HERE, '../fixtures/stem-formulas.omml.xml')

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function expectBrError(fn: () => unknown, code: string): void {
  try {
    fn()
  } catch (e) {
    assert.ok(e instanceof BrError, 'expected BrError')
    assert.equal(e.code, code)
    return
  }
  assert.fail(`expected BrError(${code})`)
}

// ---------------------------------------------------------------- OMML → LaTeX

test('omml: 夹具含分式/根式/求和/上下标/定界符/矩阵，输出完整且确定性', () => {
  assert.ok(existsSync(OMML_FIXTURE))
  const xml = readFileSync(OMML_FIXTURE, 'utf8')
  const a = ommlToLatex(xml)
  const b = ommlToLatex(xml)
  assert.deepEqual(a, b)
  assert.equal(a.confidence, 1)
  assert.equal(a.source, 'omml')
  assert.equal(a.rootCount, 1)
  assert.equal(
    a.latex,
    '\\frac{a^{2}+\\sqrt{b}}{c_{1}}=\\sum_{i=1}^{n}\\,(x_{i},i)+\\begin{matrix}1 & 0 \\\\ 0 & 1\\end{matrix}',
  )
  // 关键结构分别断言（错误输出通常丢在这些子表达式里）。
  assert.ok(a.latex.includes('\\frac{'))
  assert.ok(a.latex.includes('\\sqrt{b}'))
  assert.ok(a.latex.includes('\\sum_{i=1}^{n}'))
  assert.ok(a.latex.includes('(x_{i},i)'))
  assert.ok(a.latex.includes('\\begin{matrix}'))
  assert.equal(ommlToLatexString(xml), a.latex)
})

test('omml: m:sSub / m:sSup / m:sSubSup / m:nary / m:rad 索引正确', () => {
  assert.equal(ommlToLatexString('<m:oMath><m:sSub><m:e><m:r><m:t>x</m:t></m:r></m:e><m:sub><m:r><m:t>i</m:t></m:r></m:sub></m:sSub></m:oMath>'), 'x_{i}')
  assert.equal(ommlToLatexString('<m:oMath><m:sSup><m:e><m:r><m:t>x</m:t></m:r></m:e><m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:sSup></m:oMath>'), 'x^{2}')
  assert.equal(ommlToLatexString('<m:oMath><m:sSubSup><m:e><m:r><m:t>x</m:t></m:r></m:e><m:sub><m:r><m:t>i</m:t></m:r></m:sub><m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:sSubSup></m:oMath>'), 'x_{i}^{2}')
  assert.equal(ommlToLatexString('<m:oMath><m:rad><m:deg><m:r><m:t>3</m:t></m:r></m:deg><m:e><m:r><m:t>x</m:t></m:r></m:e></m:rad></m:oMath>'), '\\sqrt[3]{x}')
  assert.equal(ommlToLatexString('<m:oMath><m:nary><m:naryPr><m:chr m:val="∏"/></m:naryPr><m:sub><m:r><m:t>i=1</m:t></m:r></m:sub><m:sup><m:r><m:t>n</m:t></m:r></m:sup><m:e><m:r><m:t>x</m:t></m:r></m:e></m:nary></m:oMath>'), '\\prod_{i=1}^{n}\\,x')
})

test('omml: 非法 XML、未知元素与空公式明确报错（不静默降级）', () => {
  expectBrError(() => ommlToLatex('<m:oMath><m:r><m:t>x</m:t></m:r>'), 'E_STEM_OMML_XML')
  expectBrError(() => ommlToLatex('<m:oMath><m:unknownTag/></m:oMath>'), 'E_STEM_OMML_UNSUPPORTED')
  expectBrError(() => ommlToLatex('<m:oMathPara></m:oMathPara>'), 'E_STEM_OMML_INPUT')
  expectBrError(() => parseOmmlXml('<m:oMath><m:r></m:oMath>'), 'E_STEM_OMML_XML')
})

test('omml: 公式 ID 显式/属性/内容哈希三级来源稳定', () => {
  const xml = '<m:oMath formulaId="F-01"><m:r><m:t>x</m:t></m:r></m:oMath>'
  assert.equal(ommlToLatex(xml).formulaId, 'F-01')
  assert.equal(ommlToLatex(xml, { formulaId: 'override' }).formulaId, 'override')
  const hashId = ommlToLatex('<m:oMath><m:r><m:t>x</m:t></m:r></m:oMath>').formulaId
  assert.match(hashId, /^omml-[0-9a-f]{8}$/)
  const nestedId = ommlToLatex('<m:oMathPara><m:oMath><m:fId>NESTED-1</m:fId><m:r><m:t>y</m:t></m:r></m:oMath></m:oMathPara>')
  assert.equal(nestedId.formulaId, 'NESTED-1')
})

test('omml: 侧车来源标记可透传，不把 sidecar 误作引擎调用', () => {
  const result = ommlToLatex('<m:oMath><m:r><m:t>y</m:t></m:r></m:oMath>', { source: 'omml-sidecar' })
  assert.equal(result.source, 'omml-sidecar')
  assert.equal(result.confidence, 1)
})

// ---------------------------------------------------------------- SymbolFormulaLedger

test('symbol ledger: 公式定义/使用抽取与 token 类型', () => {
  const tokens = extractSymbols('A = \\alpha_{i} + x^2')
  assert.ok(tokens.some((t) => t.raw === 'A'))
  assert.ok(tokens.some((t) => t.raw === '\\alpha_{i}'))
  assert.ok(tokens.some((t) => t.raw === 'x'))
  assert.equal(tokens.filter((t) => t.raw === 'A').length, 1)
  expectBrError(() => extractSymbols('\\frac{a{b'), 'E_STEM_LATEX_INPUT')
})

test('symbol ledger: 跨章定义不一致被检出并生成公式块锚点 comment', () => {
  const result = buildSymbolFormulaLedger([
    {
      formulaId: 'f-ch1',
      latex: 'A = a + b',
      location: { blockId: 'ch01.b001', chapterId: 'ch01', charStart: 0, charEnd: 9, quote: 'A = a + b' },
    },
    {
      formulaId: 'f-ch2',
      latex: 'A = c + d',
      location: { blockId: 'ch02.b001', chapterId: 'ch02', charStart: 0, charEnd: 9, quote: 'A = c + d' },
    },
  ])
  const mismatch = result.issues.find((i) => i.kind === 'cross_chapter_inconsistent')
  assert.ok(mismatch, 'expected cross-chapter mismatch')
  assert.equal(mismatch.symbol, 'A')
  assert.deepEqual(mismatch.chapters?.map((c) => c.chapterId), ['ch01', 'ch02'])
  const comment = result.comments.find((c) => c.category === 'cross_chapter_inconsistent')
  assert.ok(comment)
  assert.equal(comment.triage, 'risk')
  assert.equal(comment.location.book.blockId, 'ch01.b001')
  assert.equal(comment.location.book.chapterId, 'ch01')
  assert.equal(comment.location.book.quoteSelector.exact, 'A = a + b')
  assert.equal(comment.origin, 'mechanical')
  assert.equal(comment.suggestedEdit, null)
  assert.equal(comment.actionPolicy, 'advice')
})

test('symbol ledger: 未定义符号与低置信 OCR 候选都只进 risk', () => {
  const result = buildSymbolFormulaLedger([
    {
      formulaId: 'f-use',
      latex: 'z = \\beta_{k}',
      location: { blockId: 'ch01.b002', chapterId: 'ch01', charStart: 0, charEnd: 12, quote: 'z = \\beta_{k}' },
      source: 'ocr',
      confidence: 0.62,
    },
  ])
  const undefinedIssue = result.issues.find((i) => i.kind === 'undefined_symbol')
  assert.ok(undefinedIssue)
  const low = result.issues.find((i) => i.kind === 'low_confidence_formula')
  assert.ok(low)
  for (const c of result.comments) {
    assert.equal(c.triage, 'risk')
    assert.equal(c.severity, 'MINOR')
  }
})

test('symbol ledger: 输出 LedgerEntry 形状齐全且重复运行逐字节相同', () => {
  const records = [
    {
      formulaId: 'f1',
      latex: 'E = mc^2',
      location: { blockId: 'ch01.b001', chapterId: 'ch01', charStart: 0, charEnd: 8, quote: 'E = mc^2' },
    },
    {
      formulaId: 'f2',
      latex: 'E = \\Delta m c^2',
      location: { blockId: 'ch02.b001', chapterId: 'ch02', charStart: 0, charEnd: 14, quote: 'E = \\Delta m c^2' },
    },
  ]
  const a = buildSymbolFormulaLedger(records)
  const b = buildSymbolFormulaLedger(records)
  assert.equal(JSON.stringify(a), JSON.stringify(b))
  assert.ok(a.entries.length > 0)
  const required: Array<keyof LedgerEntry> = ['claimId', 'kind', 'stage', 'text', 'normalized', 'value', 'blockId', 'charStart', 'charEnd', 'chapterId']
  for (const e of a.entries) {
    for (const k of required) assert.ok(e[k] !== undefined, `missing ${k}`)
    assert.equal(e.kind, 'mechanical')
    assert.equal(e.stage, 'S2')
  }
  assert.ok(a.inputs.every((e) => e.stage === 'S2'))
})

test('symbol ledger: 从 OMML XML 直接入库', () => {
  const result = buildSymbolFormulaLedgerFromOmml([
    {
      xml: '<m:oMath formulaId="F-1"><m:r><m:t>y</m:t></m:r><m:r><m:t>=</m:t></m:r><m:r><m:t>x</m:t></m:r></m:oMath>',
      location: { blockId: 'ch01.b001', chapterId: 'ch01' },
    },
  ])
  assert.ok(result.occurrences.some((o) => o.formulaId === 'F-1'))
  assert.ok(result.entries.some((e) => e.text === 'y'))
})

test('symbol ledger: OCR 候选转换只取选择项/最高置信', () => {
  const item = formulaRegistryItemFromOcr({
    formulaId: 'ocr-1',
    candidates: [
      { latex: 'x_{i}', confidence: 0.72 },
      { latex: 'x_i', confidence: 0.91 },
    ],
    location: { blockId: 'ch01.b003', chapterId: 'ch01' },
  })
  assert.equal(item.latex, 'x_i')
  assert.equal(item.confidence, 0.91)
  expectBrError(() => formulaRegistryItemFromOcr({ formulaId: 'none', candidates: [], location: { blockId: 'b', chapterId: 'c' } }), 'E_STEM_OCR_EMPTY')
})

// ---------------------------------------------------------------- OCR sidecar (read-only)

function sidecarJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    format: OCR_SIDECAR_FORMAT,
    version: '1.0',
    engine: 'local-onnx',
    formulas: {
      'ch01.b001': {
        blockId: 'ch01.b001',
        chapterId: 'ch01',
        candidates: [
          { latex: 'x_{i}', confidence: 0.62, source: 'onnx-low' },
          { latex: 'x_i', confidence: 0.93, source: 'onnx-high' },
        ],
        charStart: 3,
        charEnd: 9,
        quote: 'x_i',
      },
      'ch02.b001': {
        blockId: 'ch02.b001',
        chapterId: 'ch02',
        candidates: [{ latex: 'y^{2}', confidence: 0.71, source: 'onnx' }],
        chosen: { latex: 'y^2', confidence: 0.88, source: 'human' },
      },
    },
    ...overrides,
  }
}

test('ocr sidecar: 只读加载、候选按置信度排序、chosen 优先', () => {
  const dir = tempDir('bookreview-stem-ocr-')
  try {
    const p = join(dir, 'ocr.json')
    writeFileSync(p, JSON.stringify(sidecarJson()), 'utf8')
    const sidecar = loadOcrSidecar(p)!
    assert.ok(sidecar)
    assert.equal(sidecar.entries.length, 2)
    const first = sidecar.entries[0]!
    assert.deepEqual(first.candidates.map((c) => c.confidence), [0.93, 0.62])
    const a = lookupOcrCandidate(sidecar, 'ch01.b001')!
    assert.equal(a.latex, 'x_i')
    assert.equal(a.riskOnly, false)
    assert.equal(a.location.chapterId, 'ch01')
    const b = lookupOcrCandidate(sidecar, 'ch02.b001')!
    assert.equal(b.latex, 'y^2')
    assert.equal(b.source, 'human')
    assert.equal(b.riskOnly, false)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('ocr sidecar: 缺失返回 null；低置信候选只进 risk；登记项可入符号台账', () => {
  const dir = tempDir('bookreview-stem-ocr-')
  try {
    assert.equal(loadOcrSidecar(join(dir, 'missing.json')), null)
    const p = join(dir, 'ocr.json')
    writeFileSync(p, JSON.stringify(sidecarJson()), 'utf8')
    const sidecar = loadOcrSidecar(p)!
    const low = lowConfidenceCandidates(sidecar)
    // chosen=0.88 覆盖低置信 0.71；仅 ch01 的最高候选 0.93 被选中。
    assert.deepEqual(low.map((l) => l.blockId), [])
    const entry = sidecar.entries[0]!
    const lowCandidate = entry.candidates.find((c) => c.confidence === 0.62)!
    assert.ok(lowCandidate.confidence < OCR_CONFIDENCE_FLOOR)
    const item = toFormulaRegistryItem(sidecar, 'ch01.b001')!
    assert.equal(item.formulaId, 'ch01.b001')
    assert.equal(item.source, 'ocr')
    const ledger = buildSymbolFormulaLedger([
      { formulaId: item.formulaId, latex: item.latex, location: item.location, source: 'ocr', confidence: item.confidence },
    ])
    assert.ok(ledger.entries.length > 0)
    const lowDisclosure = ocrSidecarDisclosure(sidecar)
    assert.equal(lowDisclosure.enabled, true)
    assert.equal(lowDisclosure.entries, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('ocr sidecar: 格式错误抛 BrError；engine URL 被视为不安全并披露 warning', () => {
  const dir = tempDir('bookreview-stem-ocr-')
  try {
    const bad = join(dir, 'bad.json')
    writeFileSync(bad, JSON.stringify({ format: 'wrong' }), 'utf8')
    expectBrError(() => loadOcrSidecar(bad), 'E_STEM_OCR_FORMAT')
    const unsafeEngine = join(dir, 'unsafe.json')
    writeFileSync(unsafeEngine, JSON.stringify(sidecarJson({ engine: 'https://example.com/ocr' })), 'utf8')
    const sidecar = loadOcrSidecar(unsafeEngine)!
    assert.equal(sidecar.engine, undefined)
    assert.ok(sidecar.warnings.some((w) => w.includes('sidecar.engine')))
    assert.equal(ocrSidecarDisclosure(null).enabled, false)
    assert.equal(symbolIssueToComment({
      kind: 'low_confidence_formula',
      formulaId: 'x',
      location: { blockId: 'b', chapterId: 'c' },
      detail: 'confidence=0.50',
    }, 0).category, 'low_confidence_formula')
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})
