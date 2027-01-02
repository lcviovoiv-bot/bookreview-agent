/**
 * tests/d117-fixes.test.ts —— 2027-01-01 全仓审查（docs/AUDIT-FULL-2027-01-01.md）D-117 一轮修复回归。
 *
 * 锁定本轮修掉的缺陷（防回退）：
 *  - F-01/F-02 仲裁：多数投票文本必须作用于其锚点区间（不得把宽句替换词贴到窄锚点）；整句改写不收窄到 note 子串；
 *  - F-09 聚类：同集合不同排列 → 同分组（并查集传递闭包）；
 *  - F-11 通道候选计路：≥3 路门槛还须 ≥2 路窗口级审读；
 *  - F-03 protectedSpans 邮箱正则不再 O(n²) 回溯；
 *  - F-12 机械规则：R-SPACE-REDUNDANT 幂等、R-DATE-FORMAT 不报不存在日期、R-PUNCT-WIDTH 不动中英双语标点、
 *        R-NUM-THOUSAND 不报概数、C-NUMBERING 卷/篇 不与 章 串号、R-QUOTE-CURLY 保留英文引语、TSV 剥 BOM；
 *  - F-13 docx 块级 mc:AlternateContent 不丢内容；PDF /Title 只认 Info 字典；resolveQuote 不切半代理对；
 *  - F-16 compareVersions 非数字段不产生 NaN「新的大」；zipRead 边界检查、verify manifest.sha 不得自证。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { BookMap, ModelCandidate } from '../src/contracts.ts'
import { SCHEMA_VERSION } from '../src/contracts.ts'
import { arbitrate } from '../src/fuse/index.ts'
import { clusterByAnchor } from '../src/fuse/cluster.ts'
import { protectedSpans } from '../src/mechanical/rules/shared.ts'
import { applyRuleHits } from '../src/mechanical/rules/shared.ts'
import { getRule } from '../src/mechanical/rules/index.ts'
import { parseTsv } from '../src/mechanical/lexicon.ts'
import { checkNumbering } from '../src/mechanical/checkers/numbering.ts'
import { zipWrite, zipRead } from '../src/util/zip.ts'
import { parseDocx } from '../src/doc/docx.ts'
import { parsePdf } from '../src/doc/pdf.ts'
import { resolveQuote } from '../src/structure/anchors.ts'
import { compareVersions } from '../src/pack/version.ts'
import { isResponseFormatError, LlmClient } from '../src/llm/client.ts'
import { stripUrlCredentials, redactUrlCredentialsInText } from '../src/util/url.ts'

function singleBlockBm(text: string): BookMap {
  return {
    schemaVersion: SCHEMA_VERSION,
    source: 'txt',
    sourcePath: '/synthetic/d117.txt',
    sourceSha256: '0'.repeat(64),
    bookId: 'd117',
    title: 'D-117 回归样稿',
    chapters: [{ chapterId: 'ch01', title: '正文', blockIds: ['ch01.b001'], charCount: text.length }],
    blocks: [{ blockId: 'ch01.b001', chapterId: 'ch01', type: 'paragraph', text, bookStart: 0, bookEnd: text.length }],
    notes: [],
  }
}

function at(text: string, needle: string): { charStart: number; charEnd: number } {
  const i = text.indexOf(needle)
  if (i < 0) throw new Error(`needle not found: ${needle}`)
  return { charStart: i, charEnd: i + needle.length }
}

const LONGTAIL = (text: string, quote: string, textReplace: string, note: string, path = 'window:ch01-w01:proof', extra: Record<string, unknown> = {}): ModelCandidate => ({
  blockId: 'ch01.b001', ...at(text, quote), path, quote,
  candidateType: 'collocation', score: 0.95, summary: '节号有误',
  suggestedSeverity: 'MINOR', suggestedTriage: 'suspected', confidence: 'single_pass',
  suggestedEdit: { kind: 'replace', text: textReplace, note },
  ...extra,
} as ModelCandidate)

const SEM = (text: string, quote: string, path: string, extra: Record<string, unknown> = {}): ModelCandidate => ({
  blockId: 'ch01.b001', ...at(text, quote), path, quote, summary: '逻辑矛盾', category: 'logic',
  suggestedTriage: 'error', suggestedSeverity: 'CRITICAL', confidence: 'multi_pass',
  evidence: [{ claim: '与第 2 章矛盾', support: '见第 2 章' }],
  ...extra,
} as ModelCandidate)

// ---------------------------------------------------------------- F-01 / F-02 仲裁锚点同源

test('D-117 F-01：多数投票文本作用于「得票候选自己的锚点」，不得把宽句替换词贴到窄锚点', () => {
  const T = '第二段的『引文』需要核对，参见第 9 节。'
  const bm = singleBlockBm(T)
  const out = arbitrate({
    bm, mechanical: [], kb: [], kbRisk: [], asOf: '2026-12-18',
    candidates: [
      LONGTAIL(T, '第 9 节', '第 10 节', '第 9 节'),
      LONGTAIL(T, '参见第 9 节', '参见第 11 节', '参见第 9 节', 'window:ch01-w01:r1:verifier#1', { candidateType: undefined } as never),
      LONGTAIL(T, '参见第 9 节', '参见第 11 节', '参见第 9 节', 'window:ch01-w01:r1:debate', { candidateType: undefined } as never),
    ],
  })
  const c = out.doc.comments.find((x) => x.suggestedEdit && x.suggestedEdit.kind === 'replace')!
  assert.ok(c, '应产出带替换建议的评论')
  const loc = c.location.book
  const slice = T.slice(loc.charStart, loc.charEnd)
  // 不变量：suggestedEdit.text 是用于替换锚点 slice 的新文本；slice 必须是「被替换原文」而非其子串
  assert.equal(slice, '参见第 9 节')
  assert.equal(c.suggestedEdit!.text, '参见第 11 节')
  const after = T.slice(0, loc.charStart) + c.suggestedEdit!.text + T.slice(loc.charEnd)
  assert.equal(after, '第二段的『引文』需要核对，参见第 11 节。')
})

test('D-117 F-02：text 是整句改写（共享上下文）时锚点保持整句，不收窄到 note 子串', () => {
  const T = '本文的绪论部分叙述了这一背景，绪论部分有误。'
  const bm = singleBlockBm(T)
  const quote = '本文的绪论部分叙述了这一背景，' // 15 字（含note「绪论部分」）
  const out = arbitrate({
    bm, mechanical: [], kb: [], kbRisk: [], asOf: '2026-12-18',
    candidates: [LONGTAIL(T, quote, '本文的导论部分叙述了这一背景，', '绪论部分')],
  })
  const c = out.doc.comments.find((x) => x.suggestedEdit && x.suggestedEdit.kind === 'replace')!
  assert.ok(c)
  const loc = c.location.book
  assert.equal(loc.charStart, 0, '整句改写：锚点保持整句（不收窄到 note 子串）')
  assert.equal(loc.charEnd, quote.length)
  assert.equal(c.suggestedEdit!.text, '本文的导论部分叙述了这一背景，')
  const after = c.suggestedEdit!.text + T.slice(loc.charEnd)
  assert.equal(after, '本文的导论部分叙述了这一背景，绪论部分有误。')
})

// ---------------------------------------------------------------- F-09 聚类顺序无关

test('D-117 F-09：clusterByAnchor 对区间重叠做传递闭包，结果与输入排列无关', () => {
  const mk = (id: string, s: number, e: number) => ({ blockId: 'b', charStart: s, charEnd: e, id })
  const D = mk('D', 1, 5)
  const V = mk('V', 7, 9)
  const W = mk('W', 4, 10)
  for (const order of [[D, V, W], [W, V, D], [V, D, W], [D, W, V]]) {
    const cls = clusterByAnchor(order)
    assert.equal(cls.length, 1, `D-V-W 应经 W 传递连成一簇（序 ${order.map((x) => x.id).join(',')}）`)
    assert.equal(cls[0]!.items.length, 3)
  }
  // 不相交的仍分开
  assert.equal(clusterByAnchor([mk('A', 0, 2), mk('B', 5, 8)]).length, 2)
})

// ---------------------------------------------------------------- F-11 通道候选计路

test('D-117 F-11：1 路 verifier + 2 路 channel 不再满足「≥3 路同锚点」升级门槛；3 路窗口级审读仍可升级', () => {
  const T = '作者在此把该结论表述为普遍规律，并在后文引用。'
  const bm = singleBlockBm(T)
  const q = '该结论表述为普遍规律'
  const mk = (path: string, extra: Record<string, unknown> = {}) => SEM(T, q, path, extra)
  const chan = arbitrate({
    bm, mechanical: [], kb: [], kbRisk: [], asOf: '2026-12-18',
    candidates: [
      mk('window:ch01-w01:r1:verifier#1', { basis: { ruleId: 'X' } }),
      mk('channel:C3'), mk('channel:C8'),
    ],
  })
  assert.equal(chan.doc.comments[0]!.triage, 'suspected', '1 窗口路 + 2 通道路 → 不足 ≥2 路窗口级审读 → 降 suspected')
  assert.equal(chan.doc.comments[0]!.source?.passes, 3, 'passes 仍如实记 3 路独立')
  const win = arbitrate({
    bm, mechanical: [], kb: [], kbRisk: [], asOf: '2026-12-18',
    candidates: [
      mk('window:ch01-w01:r1:verifier#1', { basis: { ruleId: 'X' } }),
      mk('window:ch01-w01:r1:verifier#2'),
      mk('window:ch01-w01:r1:debate'),
    ],
  })
  assert.equal(win.doc.comments[0]!.triage, 'error')
  assert.equal(win.doc.comments[0]!.severity, 'CRITICAL')
})

// ---------------------------------------------------------------- F-03 ReDoS

test('D-117 F-03：protectedSpans 在长 ASCII 串 / 长邮箱候选串上线性（不再 O(n²) 秒级）', () => {
  for (const s of ['a.'.repeat(20000) + '@', 'http://' + 'a'.repeat(50000), 'a'.repeat(50000)]) {
    const t0 = performance.now()
    protectedSpans(s)
    const ms = performance.now() - t0
    assert.ok(ms < 250, `protectedSpans 对 ${s.length} 字符应 < 250ms（实测 ${ms.toFixed(0)}ms；旧实现 ~1000ms+）`)
  }
  // 邮箱识别仍正确
  const spans = protectedSpans('联系 abc@example.com 或 x.y+z@sub.example.org。')
  assert.equal(spans.length, 2)
})

// ---------------------------------------------------------------- F-12 机械规则误报 / 幂等

test('D-117 F-12：R-SPACE-REDUNDANT 幂等（全角标点后多空格→零空格）；其余规则误报收口', () => {
  const scan = (id: string, text: string) => getRule(id)!.scan(text)
  for (const t of ['，  中文', '。  中文', '句号后  两空格', '文字  \n  下一行']) {
    const r = getRule('R-SPACE-REDUNDANT')!
    const h1 = r.scan(t)
    const after = applyRuleHits(t, h1)
    assert.deepEqual(r.scan(after), [], `R-SPACE-REDUNDANT 应幂等：${JSON.stringify(t)} → ${JSON.stringify(after)}`)
  }
  assert.equal(getRule('R-DATE-FORMAT')!.scan('2000.02.30 开会').length, 0, '不存在的日期不报确定错误')
  assert.equal(getRule('R-DATE-FORMAT')!.scan('2026.04.31 发布').length, 0)
  assert.equal(getRule('R-DATE-FORMAT')!.scan('2024.02.29 闰日').length, 1, '真实闰日仍报')
  for (const t of ['中文:English 混排', '中文, English 混排', '中文! English 混排', '他说:english word']) {
    assert.deepEqual(getRule('R-PUNCT-WIDTH')!.scan(t), [], `中英双语标点不误改：${t}`)
  }
  assert.equal(getRule('R-NUM-THOUSAND')!.scan('共 1500 多人').length, 0, '概数不加千分位')
  assert.equal(getRule('R-NUM-THOUSAND')!.scan('共100000元').length, 1)
  assert.deepEqual(getRule('R-QUOTE-CURLY')!.scan('他说 "hello" 这个词。'), [], '英文单词引语保留直引号')
  assert.equal(getRule('R-QUOTE-CURLY')!.scan('他说"你好"然后走了').length, 2, '中文引语仍改弯引号')
})

test('D-117 F-12：C-NUMBERING 按编号单位分流域（卷/篇/部 不与 章 串号）', () => {
  const bm = {
    bookId: 'x', blocks: [
      { blockId: 'h1', chapterId: 'c1', type: 'heading', headingLevel: 1, text: '第一卷 甲' },
      { blockId: 'h2', chapterId: 'c1', type: 'heading', headingLevel: 1, text: '第一章 乙' },
      { blockId: 'h3', chapterId: 'c1', type: 'heading', headingLevel: 1, text: '第二卷 丙' },
      { blockId: 'h4', chapterId: 'c1', type: 'heading', headingLevel: 1, text: '第二章 丁' },
      { blockId: 'h5', chapterId: 'c1', type: 'heading', headingLevel: 1, text: '第三篇 戊' },
    ], chapters: [],
  } as unknown as BookMap
  assert.deepEqual(checkNumbering(bm), [], '卷/章/篇 各自成流域，不应报章编号重复')
})

test('D-117 F-12：parseTsv 剥 UTF-8 BOM（首行首列词条可命中）', () => {
  const rows = parseTsv('\uFEFF做為\t作为\t把当作\tMAJOR\n')
  assert.equal(rows[0]!.cells[0], '做為')
})

// ---------------------------------------------------------------- F-13 文档解析

test('D-117 F-13：docx 块级 mc:AlternateContent 取第一个分支（不丢内容、不重复）', () => {
  const doc = `<w:document xmlns:w="x" xmlns:mc="n"><w:body><w:p><w:r><w:t>A</w:t></w:r></w:p>
<mc:AlternateContent><mc:Choice Requires="wps"><w:tbl><w:tr><w:tc><w:p><w:r><w:t>InChoice</w:t></w:r></w:p></w:tc></w:tr></w:tbl></mc:Choice><mc:Fallback><w:p><w:r><w:t>InFallback</w:t></w:r></w:p></mc:Fallback></mc:AlternateContent>
<w:p><w:r><w:t>B</w:t></w:r></w:p></w:body></w:document>`
  const blocks = parseDocx(zipWrite([{ name: 'word/document.xml', data: Buffer.from(doc) }])).blocks
  const texts = blocks.map((b) => b.text)
  assert.deepEqual(texts, ['A', 'InChoice', 'B'], '只取 Choice 分支，不丢不重')
})

test('D-117 F-13：PDF /Title 只认 Info 字典（正文/XMP 的 /Title 不当书标题）', () => {
  const mk = (body: string) => Buffer.from(body, 'latin1')
  const base = (extra: string) => `%PDF-1.4\n1 0 obj\n<< /Type /Page /Contents 2 0 R >>\nendobj\n2 0 obj\n<< /Length 44 >>\nstream\nBT 72 700 Td (hello world) Tj ET\nendstream\nendobj\n${extra}%%EOF\n`
  const stray = parsePdf(mk(base('trailer << >>\n/XTitle /Title (Not a real title)\n')))
  assert.notEqual(stray.title, 'Not a real title')
  const info = parsePdf(mk(base('9 0 obj\n<< /Title (Real Title) >>\nendobj\ntrailer << /Info 9 0 R >>\n')))
  assert.equal(info.title, 'Real Title')
})

test('D-117 F-13：resolveQuote 不把切半代理对（半个 emoji）当有效命中', () => {
  const t = 'abc😀def'
  assert.equal(resolveQuote(t, '\ud83d'), null)
  assert.equal(resolveQuote(t, '😀')?.start, 3)
})

// ---------------------------------------------------------------- F-16 版本比较 / zip / LLM 客户端

test('D-117 F-16：compareVersions 非数字段不再 NaN 误判；zipRead/verify 边界与绑定更严', () => {
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0)
  assert.equal(compareVersions('1.2.0', '1.10.0'), -1, '数字段按数值比较')
  assert.equal(compareVersions('x', '1.0.0'), 1, '非数字段退回字典序（不产生 NaN）')
  // zipRead 截断输入抛清晰 Error，不读越界
  const good = zipWrite([{ name: 'a.txt', data: Buffer.from('hello') }])
  assert.equal(zipRead(good)[0]!.name, 'a.txt')
  assert.throws(() => zipRead(good.subarray(0, 20)), /zip:/)
  // 凭据脱敏
  assert.equal(stripUrlCredentials('http://user:secret@127.0.0.1:57892/v1'), 'http://127.0.0.1:57892/v1')
  assert.equal(redactUrlCredentialsInText('failed http://user:pw@host:1/v1/x'), 'failed http://host:1/v1/x')
  // isResponseFormatError 收紧：上下文超限里出现 json object 不误判
  assert.equal(isResponseFormatError("This model's maximum context length is 32768 tokens; expected a json object"), false)
  assert.equal(isResponseFormatError('request body is a json_object but invalid'), false)
  assert.equal(isResponseFormatError('response_format is not supported by this model'), true)
  assert.equal(isResponseFormatError('no json mode'), true)
})

test('D-117 F-16：LlmClient 拒绝降协议（https 基址打 http 同主机），构造时剥离 baseUrl userinfo', () => {
  const c = new LlmClient({ baseUrl: 'http://u:p@127.0.0.1:9/v1', model: 'm', fetchImpl: (async () => new Response('{}')) as typeof fetch })
  assert.equal(c.config.baseUrl, 'http://127.0.0.1:9/v1')
  assert.equal(c.guardUrl('http://127.0.0.1:9/v1/chat/completions').host, '127.0.0.1:9')
  assert.throws(() => c.guardUrl('https://127.0.0.1:9/v1/chat/completions'), (e: unknown) => (e as { code?: string }).code === 'LLM_URL_REJECTED')
  const c2 = new LlmClient({ baseUrl: 'https://127.0.0.1:9/v1', model: 'm', fetchImpl: (async () => new Response('{}')) as typeof fetch })
  assert.throws(() => c2.guardUrl('http://127.0.0.1:9/v1/chat/completions'), (e: unknown) => (e as { code?: string }).code === 'LLM_URL_REJECTED')
})

// ---------------------------------------------------------------- r2 复审补充（D-117 第二轮）

test('D-117 r2：PROOF 局部改法（right 只替换 wrong）不得被「整句改写」启发式误判（句尾/句首/共享后缀）', () => {
  const cases: Array<[string, string, string, string]> = [
    ['该书出版于2020年，深受读者欢迎。', '该书出版于2020年，深受读者欢迎。', '深受读者欢迎。', '广受读者欢迎。'],
    ['许多人认为，他之所以能取得成功的原因在于勤奋。', '他之所以能取得成功的原因在于勤奋。', '他之所以能取得成功的原因', '他之所以能取得成功'],
    ['这一现象值得学术界进一步研究。', '这一现象值得学术界进一步研究。', '值得学术界进一步研究', '值得学界进一步研究'],
  ]
  for (const [text, quote, wrong, right] of cases) {
    const bm = singleBlockBm(text)
    const out = arbitrate({ bm, mechanical: [], kb: [], kbRisk: [], asOf: '2026-12-18', candidates: [LONGTAIL(text, quote, right, wrong)] })
    const c = out.doc.comments.find((x) => x.suggestedEdit?.kind === 'replace')!
    assert.ok(c, `应有替换建议：${text}`)
    const loc = c.location.book
    assert.equal(text.slice(loc.charStart, loc.charEnd), wrong, '锚点应收缩到 wrong（note）')
    const at0 = text.indexOf(wrong)
    const expected = text.slice(0, at0) + right + text.slice(at0 + wrong.length)
    const after = text.slice(0, loc.charStart) + c.suggestedEdit!.text + text.slice(loc.charEnd)
    assert.equal(after, expected, `替换后应保留上下文：${text}`)
  }
})

test('D-117 r2：agreed 按独立路数去重（同路多条候选不抬高），且无 path 候选不算窗口级路', () => {
  const T = '作者在此把该结论表述为普遍规律，并在后文引用。'
  const bm = singleBlockBm(T)
  const q = '该结论表述为普遍规律'
  const mk = (path: string | undefined, sev: string) => ({
    blockId: 'ch01.b001', ...at(T, q), ...(path !== undefined ? { path } : {}), quote: q, summary: '过度概括', category: 'logic',
    suggestedTriage: 'error', suggestedSeverity: sev, confidence: 'multi_pass', evidence: [{ claim: 'x', support: 'y' }],
  }) as unknown as ModelCandidate
  // 同一路 verifier#1 吐 2 条 CRITICAL + verifier#2 1 条 CRITICAL + proof 1 条 CRITICAL → passes=3、agreed 最多 3
  const out = arbitrate({
    bm, mechanical: [], kb: [], kbRisk: [], asOf: '2026-12-18',
    candidates: [mk('window:ch01-w01:r1:verifier#1', 'CRITICAL'), mk('window:ch01-w01:r1:verifier#1', 'CRITICAL'), mk('window:ch01-w01:r1:verifier#2', 'CRITICAL'), mk('window:ch01-w01:r1:proof', 'CRITICAL')],
  })
  const c = out.doc.comments[0]!
  assert.equal(c.source?.passes, 3)
  assert.ok((c.source?.agreed ?? 99) <= 3, `agreed 不得按候选条数计（得到 ${String(c.source?.agreed)}）`)
  // 1 路窗口 + 2 路通道 + 1 条无 path 候选 → 窗口级路数仍只有 1 → 降 suspected
  const out2 = arbitrate({
    bm, mechanical: [], kb: [], kbRisk: [], asOf: '2026-12-18',
    candidates: [mk('window:ch01-w01:r1:verifier#1', 'CRITICAL'), mk('channel:C3', 'CRITICAL'), mk('channel:C8', 'CRITICAL'), mk(undefined, 'CRITICAL')],
  })
  assert.equal(out2.doc.comments[0]!.triage, 'suspected', '无 path 候选不算窗口级路 → 仍 <2 路窗口级')
  assert.equal(out2.doc.comments[0]!.source?.windowPasses, 1)
})

// ---------------------------------------------------------------- r3 终审补充（D-117 第三轮）

test('D-117 r3：D-104 收缩候选的整句 replace 投票不得贴到窄锚点（投票用整个 quote 区间）', () => {
  const T = '审稿结论应为“退修”，既把稿件退还给作者进行修改。'
  const bm = singleBlockBm(T)
  const q = '既把稿件退还给作者进行修改'
  const seg = at(T, q)
  const se = '即把稿件退还给作者进行修改'
  const ver = (path: string) => ({
    blockId: 'ch01.b001', ...seg, path, quote: q, summary: '错别字', category: 'typo',
    suggestedTriage: 'suspected', suggestedSeverity: 'MINOR', confidence: 'single_pass',
    suggestedEdit: { kind: 'replace', text: se },
  }) as unknown as ModelCandidate
  const out = arbitrate({
    bm, mechanical: [], kb: [], kbRisk: [], asOf: '2026-12-18',
    candidates: [LONGTAIL(T, '既把', '即把', '既把'), ver('window:ch01-w01:r1:verifier#1'), ver('window:ch01-w01:r1:verifier#2')],
  })
  const c = out.doc.comments.find((x) => x.suggestedEdit?.kind === 'replace')!
  assert.ok(c)
  const loc = c.location.book
  assert.equal(T.slice(loc.charStart, loc.charEnd), q, '得票文本是整句替换 → 锚点必须是整个 quote，而不是被 D-104 收窄的「既把」')
  assert.equal(c.suggestedEdit!.text, se)
  const after = T.slice(0, loc.charStart) + c.suggestedEdit!.text + T.slice(loc.charEnd)
  assert.equal(after, '审稿结论应为“退修”，' + se + '。')
})

test('D-117 r3：整句改写的几种形态（改写开头/句首 1 字/前后都改写）保持整句锚点、不重复上下文', () => {
  const cases: Array<[string, string, string, string]> = [
    ['这一观点值得商榷。', '这一观点值得商榷。', '值得商榷', '该看法有待进一步论证。'],
    ['他深受读者欢迎。', '他深受读者欢迎。', '深受读者欢迎', '他广受读者欢迎。'],
    ['这一观点值得商榷，需要讨论。', '这一观点值得商榷，需要讨论。', '值得商榷', '该看法有待进一步论证，值得重视。'],
  ]
  for (const [text, quote, wrong, right] of cases) {
    const bm = singleBlockBm(text)
    const out = arbitrate({ bm, mechanical: [], kb: [], kbRisk: [], asOf: '2026-12-18', candidates: [LONGTAIL(text, quote, right, wrong)] })
    const c = out.doc.comments.find((x) => x.suggestedEdit?.kind === 'replace')!
    assert.ok(c, `应有替换建议：${text}`)
    const loc = c.location.book
    assert.equal(text.slice(loc.charStart, loc.charEnd), quote, `整句改写应保持整句锚点：${text}`)
    assert.equal(c.suggestedEdit!.text, right)
    const after = text.slice(0, loc.charStart) + c.suggestedEdit!.text + text.slice(loc.charEnd)
    assert.equal(after, right, `替换后应为改写文：${text}`)
  }
})

test('D-117 r3：概数单位白名单（1500 多米 / 1500 多万 / 2500 余米）豁免；多米诺不豁免', () => {
  for (const t of ['海拔 1500 多米。', '投资 1500 多万。', '产值 3000 多亿。', '距离 2500 余米。', '重 5000 来斤。', '共 1500 多人']) {
    assert.deepEqual(getRule('R-NUM-THOUSAND')!.scan(t), [], `概数应豁免：${t}`)
  }
  assert.equal(getRule('R-NUM-THOUSAND')!.scan('展出了 1500 多米诺骨牌。').length, 1)
})
