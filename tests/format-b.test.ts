/**
 * tests/format-b.test.ts —— B5F 验收：format 的 apply / rollback / draft（src/format/{apply,rollback,draft}.ts）。
 * 只用 node:test + node:assert；.docx 用 src/util/zip.ts 的 zipWrite 现场造在临时目录。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipRead, zipWrite } from '../src/util/zip.ts'
import { BrError } from '../src/util/errors.ts'
import { applyFormat, docxParagraphTexts } from '../src/format/apply.ts'
import { rollbackFormat } from '../src/format/rollback.ts'
import { draftFormatSpec } from '../src/format/draft.ts'
import type { FormatDecision, FormatRunRecord } from '../src/format/apply.ts'
import type { FormatPlanItem } from '../src/format/scan.ts'
import type { BookMap } from '../src/contracts.ts'

const tmp = mkdtempSync(join(tmpdir(), 'bookreview-format-b-'))
process.on('exit', () => { try { rmSync(tmp, { recursive: true, force: true }) } catch { /* ignore */ } })

const W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
const P0 = '他说"甲"。'
const P1 = '见附录(甲)。'
const DOCUMENT = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document ${W_NS}><w:body>
<w:p><w:r><w:t>${P0}</w:t></w:r></w:p>
<w:p><w:r><w:t>${P1}</w:t></w:r></w:p>
</w:body></w:document>`
const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles ${W_NS}><w:style w:type="paragraph" w:styleId="Normal"><w:name w:val="Normal"/></w:style></w:styles>`

function makeDocx(path: string): void {
  const parts: [string, string][] = [
    ['[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`],
    ['_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`],
    ['word/document.xml', DOCUMENT],
    ['word/styles.xml', STYLES],
  ]
  writeFileSync(path, zipWrite(parts.map(([name, data]) => ({ name, data: Buffer.from(data, 'utf8'), method: 'deflate' as const }))))
}

function sha(path: string): string { return createHash('sha256').update(readFileSync(path)).digest('hex') }
function partOf(path: string, name: string): string {
  const e = zipRead(readFileSync(path)).find((x) => x.name === name)
  assert.ok(e, `缺 ${name}`)
  return e.data.toString('utf8')
}
function count(hay: string, needle: string): number { return hay.split(needle).length - 1 }

const src = join(tmp, 'source.docx')
makeDocx(src)
const srcSha = sha(src)

const bm = {
  schemaVersion: '1',
  source: 'docx',
  sourcePath: src,
  sourceSha256: srcSha,
  bookId: 'bk',
  title: '样书',
  chapters: [],
  blocks: [
    { blockId: 'b1', chapterId: 'ch01', type: 'paragraph', text: P0, bookStart: 0, bookEnd: P0.length, docxParagraph: 0 },
    { blockId: 'b2', chapterId: 'ch01', type: 'paragraph', text: P1, bookStart: P0.length, bookEnd: P0.length + P1.length, docxParagraph: 1 },
  ],
  notes: [],
} as unknown as BookMap

const REQ = 'req-1'
const REQ2 = 'req-2'
function item(over: Partial<FormatPlanItem> & { fmtId: string; blockId: string }): FormatPlanItem {
  return {
    ruleId: 'F-QUOTE-CURLY',
    requestId: REQ,
    charStart: 0,
    charEnd: 1,
    old: '',
    new: '',
    context: { before: '', after: '' },
    status: 'planned',
    ...over,
  }
}

// 5 个 item：2 待 apply / 1 dedupOf / 1 conflicts 关联 / 1 未勾选
const ITEMS: FormatPlanItem[] = [
  item({ fmtId: 'fmt-a1', blockId: 'b1', charStart: 2, charEnd: 3, old: '"', new: '“' }),
  item({ fmtId: 'fmt-b1', ruleId: 'F-BRACKET-HALF2FULL', blockId: 'b2', charStart: 3, charEnd: 4, old: '(', new: '（' }),
  item({ fmtId: 'fmt-dup', blockId: 'b1', charStart: 4, charEnd: 5, old: '"', new: '”', dedupOf: 'cmt-1' }),
  item({ fmtId: 'fmt-conf', blockId: 'b2', charStart: 5, charEnd: 6, old: ')', new: '）' }),
  item({ fmtId: 'fmt-skip', blockId: 'b1', charStart: 5, charEnd: 6, old: '。', new: '．' }),
]
const DECISIONS: FormatDecision[] = [
  { fmtId: 'fmt-a1', requestId: REQ, decision: 'apply', actor: 'editor', at: '2026-12-18T00:00:00.000Z' },
  { fmtId: 'fmt-b1', requestId: REQ, decision: 'apply', actor: 'editor', at: '2026-12-18T00:00:00.000Z' },
  { fmtId: 'fmt-skip', requestId: REQ, decision: 'skip', actor: 'editor', at: '2026-12-18T00:00:00.000Z' },
  // 另一 requestId 的决策必须被忽略
  { fmtId: 'fmt-conf', requestId: 'other-req', decision: 'apply', actor: 'editor', at: '2026-12-18T00:00:00.000Z' },
]

// 第二批（req-2）沿用同样的两条命中；chain 用例里以第一批输出为 input → 命中 0（幂等）
const ITEMS2: FormatPlanItem[] = ITEMS.map((it) => ({ ...it, requestId: REQ2 }))
const DECISIONS2: FormatDecision[] = DECISIONS.map((d) => ({ ...d, requestId: REQ2 }))

/** 建一个 outDir：format/plan.json + decisions.jsonl + conflicts.json。 */
function makeOut(name: string, opts: { decisions?: FormatDecision[] } = {}): string {
  const outDir = join(tmp, name)
  const fmtDir = join(outDir, 'format')
  mkdirSync(fmtDir, { recursive: true })
  writeFileSync(join(fmtDir, 'plan.json'), JSON.stringify({ requestId: REQ, sourcePath: src, items: [...ITEMS, ...ITEMS2] }, null, 2))
  writeFileSync(join(fmtDir, 'decisions.jsonl'), [...(opts.decisions ?? DECISIONS), ...DECISIONS2].map((d) => JSON.stringify(d)).join('\n') + '\n')
  writeFileSync(join(fmtDir, 'conflicts.json'), JSON.stringify({
    requestId: REQ,
    conflicts: [{ fmtId: 'fmt-conf', commentId: 'cmt-2', formatNew: '）', reviewNew: '', editorState: 'open' }],
  }, null, 2))
  return outDir
}
function changesOf(outDir: string): Record<string, unknown>[] {
  const p = join(outDir, 'format', 'changes.jsonl')
  if (!existsSync(p)) return []
  return readFileSync(p, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as Record<string, unknown>)
}
function recordsOf(outDir: string): FormatRunRecord[] {
  const p = join(outDir, 'format', 'run.json')
  if (!existsSync(p)) return []
  return (JSON.parse(readFileSync(p, 'utf8')) as { records: FormatRunRecord[] }).records
}
function listAll(dir: string): string[] {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) out.push(...listAll(join(dir, e.name)).map((x) => `${e.name}/${x}`))
    else out.push(e.name)
  }
  return out.sort()
}

test('无 plan.json → ok:false / dryRun:true / 不写任何文件（format/ 目录都不存在）', async () => {
  const outDir = join(tmp, 'no-plan')
  mkdirSync(outDir, { recursive: true })
  const r = await applyFormat({ outDir, requestId: REQ, mode: 'tracked', bm, sourcePath: src })
  assert.equal(r.ok, false)
  assert.equal(r.dryRun, true)
  assert.equal(r.applied, 0)
  assert.equal(r.outputFile, null)
  assert.match(r.problems.join('; '), /未找到 format\/plan\.json/)
  assert.deepEqual(listAll(outDir), [])
})

test('tracked：只应用已勾选 2 条；dedupOf / conflicts / 未勾选不写 changes；原稿与 styles.xml 不变', async () => {
  const outDir = makeOut('tracked')
  const r = await applyFormat({ outDir, requestId: REQ, mode: 'tracked', bm, sourcePath: src, now: new Date('2026-12-18T01:02:03Z') })
  assert.equal(r.ok, true, r.problems.join('; '))
  assert.equal(r.applied, 2)
  assert.equal(r.skipped, 3)
  assert.ok(r.outputFile && existsSync(r.outputFile))
  assert.match(r.outputFile!, /format\/格式调整_\d{8}-\d{6}\.docx$/)

  const changes = changesOf(outDir)
  assert.deepEqual(changes.map((c) => c.fmtId).sort(), ['fmt-a1', 'fmt-b1'])
  for (const c of changes) {
    assert.equal(c.channel, 'format')
    assert.equal(c.requestId, REQ)
  }
  assert.ok(!changes.some((c) => c.fmtId === 'fmt-dup'))
  assert.ok(!changes.some((c) => c.fmtId === 'fmt-skip'))
  assert.ok(!changes.some((c) => c.fmtId === 'fmt-conf'))
  assert.match(r.problems.join('; '), /fmt-conf/)

  const doc = partOf(r.outputFile!, 'word/document.xml')
  assert.equal(count(doc, '<w:ins '), 2)
  assert.equal(count(doc, '<w:del '), 2)
  assert.equal(sha(src), srcSha, '原稿不得被改')
  assert.equal(partOf(r.outputFile!, 'word/styles.xml'), STYLES, 'styles.xml 字节不变')
  // 右引号（dedupOf）与右括号（conflict）未应用 → 保持原样
  assert.deepEqual(docxParagraphTexts(r.outputFile!), ['他说“甲"。', '见附录（甲)。'])
})

test('幂等：以第一次输出为 inputPath 重跑同 request → applied 0、changes 不新增', async () => {
  const outDir = makeOut('idempotent')
  const r1 = await applyFormat({ outDir, requestId: REQ, mode: 'tracked', bm, sourcePath: src })
  assert.equal(r1.applied, 2, r1.problems.join('; '))
  const n1 = changesOf(outDir).length
  const r2 = await applyFormat({ outDir, requestId: REQ, mode: 'tracked', bm, inputPath: r1.outputFile!, sourcePath: src })
  assert.equal(r2.applied, 0, r2.problems.join('; '))
  assert.equal(changesOf(outDir).length, n1)
  assert.match(r2.problems.join('; '), /不匹配/)
  assert.equal(sha(src), srcSha)
})

test('errata：产出 .xlsx，zipRead 可解、sheet1 含表头', async () => {
  const outDir = makeOut('errata')
  const r = await applyFormat({ outDir, requestId: REQ, mode: 'errata', bm, sourcePath: src })
  assert.equal(r.ok, true, r.problems.join('; '))
  assert.equal(r.applied, 2)
  assert.ok(r.outputFile && existsSync(r.outputFile))
  assert.match(r.outputFile!, /格式调整_勘误表_\d{8}-\d{6}\.xlsx$/)
  const sheet = partOf(r.outputFile!, 'xl/worksheets/sheet1.xml')
  for (const h of ['位置', '原文', '建议', '依据', '级别']) assert.ok(sheet.includes(h), `表头缺 ${h}`)
  assert.ok(sheet.includes('fmt-a1') || sheet.includes('b1 [2,3)'))
  assert.equal(sha(src), srcSha)
})

test('run.json 记录 input/output 与 sha256；链式批次只允许逆序回滚', async () => {
  const outDir = makeOut('chain')
  const r1 = await applyFormat({ outDir, requestId: REQ, mode: 'tracked', bm, sourcePath: src })
  assert.equal(r1.applied, 2, r1.problems.join('; '))
  const recs = recordsOf(outDir)
  assert.equal(recs.length, 1)
  assert.equal(recs[0]!.input, src)
  assert.equal(recs[0]!.inputSha256, srcSha)
  assert.equal(recs[0]!.output, r1.outputFile)
  assert.equal(recs[0]!.outputSha256, sha(r1.outputFile!))
  assert.equal(recs[0]!.applied, 2)

  // 第二批（req-2）：以第一批输出为 input（applied 0 属正常），记录 input === 第一批 output
  const r2 = await applyFormat({ outDir, requestId: REQ2, mode: 'tracked', bm, inputPath: r1.outputFile!, sourcePath: src })
  assert.equal(r2.applied, 0)
  assert.equal(recordsOf(outDir)[1]!.requestId, REQ2)
  assert.equal(recordsOf(outDir)[1]!.input, r1.outputFile)

  // 链式只允许逆序：第二批未回滚时回滚第一批 → FORMAT_ROLLBACK_ORDER
  assert.throws(() => rollbackFormat(outDir, REQ), (e: unknown) => e instanceof BrError && e.code === 'FORMAT_ROLLBACK_ORDER')
  assert.ok(existsSync(r1.outputFile!))

  const rb2 = rollbackFormat(outDir, REQ2)
  assert.equal(rb2.ok, true, rb2.problems.join('; '))
  assert.ok(existsSync(`${r2.outputFile!}.reverted`))
  assert.ok(!existsSync(r2.outputFile!))
  const rb1 = rollbackFormat(outDir, REQ)
  assert.equal(rb1.ok, true, rb1.problems.join('; '))
  assert.ok(existsSync(`${r1.outputFile!}.reverted`))
  assert.ok(!existsSync(r1.outputFile!))

  const changes = changesOf(outDir)
  assert.ok(changes.length >= 2)
  for (const c of changes) assert.equal(typeof c.revertedAt, 'string')
  for (const rec of recordsOf(outDir)) assert.equal(typeof rec.revertedAt, 'string')
  assert.equal(sha(src), srcSha, '回滚不涉及原稿')
})

test('outputPath === inputPath → BrError FORMAT_OVERWRITE', async () => {
  const outDir = makeOut('overwrite')
  await assert.rejects(
    () => applyFormat({ outDir, requestId: REQ, mode: 'tracked', bm, inputPath: src, outputPath: src }),
    (e: unknown) => e instanceof BrError && e.code === 'FORMAT_OVERWRITE',
  )
  assert.equal(sha(src), srcSha)
})

test('draft：非法 ruleId 进 unmatched；calls 累计；第 11 次 FORMAT_DRAFT_LIMIT；不写 runtime.json', async () => {
  const outDir = join(tmp, 'draft')
  mkdirSync(outDir, { recursive: true })
  const llm = {
    async chatJson<T>(_messages: { role: string; content: string }[], _opts?: { temperature?: number }): Promise<{ value: T }> {
      return { value: { rules: [{ ruleId: 'F-QUOTE-CURLY' }, { ruleId: 'F-NOPE' }] } as unknown as T }
    },
  }
  const r = await draftFormatSpec(llm, '把引号统一成中文弯引号', outDir)
  assert.deepEqual(r.request.rules.map((x) => x.ruleId), ['F-QUOTE-CURLY'])
  assert.ok(r.unmatched.includes('F-NOPE'))
  assert.equal(r.calls, 1)
  assert.equal(r.formatCalls, 1)
  assert.equal(r.request.providedBy, 'llm')
  assert.match(r.request.requestId, /^draft-\d{8}-\d{6}$/)
  assert.match(r.request.note ?? '', /未确认前不得 apply/)
  assert.equal(JSON.parse(readFileSync(join(outDir, 'format', 'draft-calls.json'), 'utf8')).calls, 1)
  assert.ok(existsSync(join(outDir, 'format', 'request.draft.json')))
  assert.ok(!existsSync(join(outDir, 'runtime.json')))

  for (let i = 2; i <= 10; i++) {
    const x = await draftFormatSpec(llm, '再来一次', outDir)
    assert.equal(x.calls, i)
  }
  await assert.rejects(
    () => draftFormatSpec(llm, '第 11 次', outDir),
    (e: unknown) => e instanceof BrError && e.code === 'FORMAT_DRAFT_LIMIT',
  )
  assert.ok(!existsSync(join(outDir, 'runtime.json')))
})
