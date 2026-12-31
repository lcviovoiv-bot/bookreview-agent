/**
 * tests/proof-anchor-fuse.test.ts —— PROOF_BOOK 锚点收缩对齐、跨词桥接簇解耦与 .env.local 解析回归测试。
 *
 * 锁定 2022 中级出版资格考试《编辑加工题》实测暴露的 3 类核心缺陷：
 *  1. 全局规则 #3：PROOF_BOOK 整句 quote + 局部 wrong/right 必须精确收缩到 wrong 子区间；
 *     应用替换后整句上下文零丢字、零重字；wrong 不在 quote 内或重复歧义时必须安全丢弃 suggestedEdit。
 *  2. 同一长句内两个互不重叠的窄问题（如「胡适」史实误 + 「“新青年丛书”」标点误；「一手之功」+「主题意识」）
 *     即使被整句宽候选桥接，也不得跨词嫁接 suggestedEdit 或吞掉多路审读员已检出的问题。
 *  3. 同跨度下 ≥2 路独立审读员一致给出的替换文本优先于单路 PROOF_BOOK 猜测，并保留具体诊断摘要。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import type { BookMap, ModelCandidate } from '../src/contracts.ts'
import { SCHEMA_VERSION } from '../src/contracts.ts'
import { alignProofCandidate } from '../src/agents/proof.ts'
import { candidateFromRaw } from '../src/agents/verifier.ts'
import { arbitrate } from '../src/fuse/index.ts'
import { parseDotEnv } from '../src/util/env.ts'

function singleBlockBm(text: string): BookMap {
  return {
    schemaVersion: SCHEMA_VERSION,
    source: 'txt',
    sourcePath: '/synthetic/exam01.txt',
    sourceSha256: '0'.repeat(64),
    bookId: 'exam-01',
    title: '编辑加工题样稿',
    chapters: [{ chapterId: 'ch01', title: '正文', blockIds: ['ch01.b001'], charCount: text.length }],
    blocks: [{ blockId: 'ch01.b001', chapterId: 'ch01', type: 'paragraph', text, bookStart: 0, bookEnd: text.length }],
    notes: [],
  }
}

test('alignProofCandidate + arbitrate：整句 quote 经 S7 精确收缩至 wrong 子串，替换后完整上下文句子零丢字零重复', () => {
  const sentence = '1920年9月，胡适在上海设立新青年社，出版《新青年》期刊和“新青年丛书”。'
  const bm = singleBlockBm(sentence)
  const raw = {
    blockId: 'ch01.b001',
    quote: sentence,
    summary: '丛书名标点误用',
    bodyMarkdown: '丛书名宜用书名号',
    category: 'punctuation',
    suggestedTriage: 'suspected',
    suggestedSeverity: 'MINOR',
    suggestedEdit: { kind: 'replace', text: '《新青年丛书》', note: '“新青年丛书”' },
  }
  const r = candidateFromRaw(bm, raw, {
    path: 'window:ch01-w01:proof',
    searchBlockIds: ['ch01.b001'],
    candidateType: 'punct_ctx',
    score: 0.9,
    forceConfidence: 'single_pass',
  })
  assert.ok(r.candidate)
  const aligned = alignProofCandidate(bm, r.candidate, '“新青年丛书”', '《新青年丛书》')
  assert.equal(aligned.quote, sentence, 'runProof 候选保留原 quote 契约')
  assert.deepEqual(aligned.suggestedEdit, { kind: 'replace', text: '《新青年丛书》', note: '“新青年丛书”' })

  const out = arbitrate({ bm, mechanical: [], kb: [], kbRisk: [], candidates: [aligned], asOf: '2026-12-29' })
  assert.equal(out.doc.comments.length, 1)
  const loc = out.doc.comments[0]!.location.book
  assert.equal(loc.quoteSelector.exact, '“新青年丛书”')
  assert.equal(sentence.slice(loc.charStart, loc.charEnd), '“新青年丛书”')

  const after = sentence.slice(0, loc.charStart) + out.doc.comments[0]!.suggestedEdit!.text + sentence.slice(loc.charEnd)
  assert.equal(after, '1920年9月，胡适在上海设立新青年社，出版《新青年》期刊和《新青年丛书》。')
})

test('alignProofCandidate 反例：wrong 不在 quote 内或同 quote 内多处歧义时安全丢弃 suggestedEdit', () => {
  const text = '按步就班地工作，不能总是按步就班。'
  const bm = singleBlockBm(text)
  const base = candidateFromRaw(bm, {
    blockId: 'ch01.b001',
    quote: text,
    summary: '错别字',
    suggestedEdit: { kind: 'replace', text: '按部就班', note: '按步就班' },
  }, { path: 'window:ch01-w01:proof', searchBlockIds: ['ch01.b001'], candidateType: 'typo', score: 0.9 }).candidate!

  // 1) 同 quote 出现 2 次 wrong → 不猜偏移，丢弃 suggestedEdit
  const dup = alignProofCandidate(bm, base, '按步就班', '按部就班')
  assert.equal(dup.suggestedEdit, undefined)

  // 2) wrong 完全不在 quote 内 → 丢弃 suggestedEdit
  const mismatch = alignProofCandidate(bm, base, '不存在词', '替换词')
  assert.equal(mismatch.suggestedEdit, undefined)
})

test('arbitrate：防整句宽候选跨词嫁接与吞并（「一手之功」不得覆盖「主题意识→主体意识」，「新青年丛书」不得吞掉「胡适→陈独秀」）', () => {
  const s1 = '任何精品出版物的诞生都不是单靠作者一手之功就能完成的，而是要经过编辑精心策划、编辑加工而成，无不体现着编辑人员的主题意识。'
  const s2 = '1920年9月，胡适在上海设立新青年社，出版《新青年》期刊和“新青年丛书”。'
  const full = `${s1}\n${s2}`
  const bm = singleBlockBm(full)

  const mk = (quote: string, path: string, extra: Partial<ModelCandidate>): ModelCandidate => {
    const start = full.indexOf(quote)
    assert.ok(start >= 0, `missing quote: ${quote}`)
    return {
      path,
      blockId: 'ch01.b001',
      quote,
      charStart: start,
      charEnd: start + quote.length,
      summary: extra.summary ?? '问题',
      bodyMarkdown: extra.bodyMarkdown ?? extra.summary ?? '问题',
      category: extra.category ?? 'style',
      suggestedTriage: extra.suggestedTriage ?? 'suspected',
      suggestedSeverity: extra.suggestedSeverity ?? 'MAJOR',
      confidence: extra.confidence ?? 'single_pass',
      evidence: extra.evidence ?? [{ claim: '依据', support: quote }],
      ...(extra.candidateType ? { candidateType: extra.candidateType } : {}),
      ...(extra.score !== undefined ? { score: extra.score } : {}),
      ...(extra.suggestedEdit ? { suggestedEdit: extra.suggestedEdit } : {}),
    }
  }

  const candidates: ModelCandidate[] = [
    // 四路审读员均检出「主题意识 → 主体意识」
    mk('主题意识', 'window:ch01-w01:verifier#1', { summary: '“主题意识”应为“主体意识”', category: 'typo', suggestedEdit: { kind: 'replace', text: '主体意识' } }),
    mk('主题意识', 'window:ch01-w01:verifier#2', { summary: '“主题意识”应为“主体意识”', category: 'typo', suggestedEdit: { kind: 'replace', text: '主体意识' } }),
    // 假设上游出现未收缩的整句长尾候选（note 指向前半句「作者一手之功」）
    mk(s1, 'window:ch01-w01:proof', {
      candidateType: 'collocation',
      score: 0.85,
      summary: '疑似搭配不当',
      suggestedEdit: { kind: 'replace', text: '作者一人之功', note: '作者一手之功' },
    }),
    // 四路审读员检出「胡适在上海设立新青年社」史实错，同时另有「“新青年丛书”」标点错及整句宽评述
    mk('1920年9月，胡适在上海设立新青年社', 'window:ch01-w01:verifier#1', { summary: '新青年社设立者应为陈独秀，非胡适', category: 'consistency' }),
    mk('1920年9月，胡适在上海设立新青年社', 'window:ch01-w01:verifier#2', { summary: '新青年社设立者应为陈独秀，非胡适', category: 'consistency' }),
    mk('“新青年丛书”', 'window:ch01-w01:proof', {
      candidateType: 'punct_ctx',
      score: 0.9,
      summary: '丛书名标点误用',
      suggestedEdit: { kind: 'replace', text: '《新青年丛书》', note: '“新青年丛书”' },
    }),
    mk(s2, 'window:ch01-w01:completeness', { summary: '本句含史实与丛书标点两处问题', category: 'consistency' }),
  ]

  const out = arbitrate({ bm, mechanical: [], kb: [], kbRisk: [], candidates, asOf: '2026-12-29' })
  const comments = out.doc.comments

  // 1) 「主题意识」必须独立存活，绝不能挂上「作者一人之功」
  const zhuti = comments.find(c => c.location.book.quoteSelector.exact === '主题意识')
  assert.ok(zhuti, '「主题意识」批注不得被吞并')
  assert.notEqual(zhuti.suggestedEdit?.text, '作者一人之功')

  // 2) 「作者一手之功」若出卡，其锚点只能精确框住「作者一手之功」，替换后整句完整
  const yishou = comments.find(c => c.suggestedEdit?.text === '作者一人之功')
  if (yishou) {
    const loc = yishou.location.book
    assert.equal(full.slice(loc.charStart, loc.charEnd), '作者一手之功')
  }

  // 3) 「胡适在上海设立新青年社」与「“新青年丛书”」必须双双保留
  assert.ok(comments.some(c => c.summary.includes('陈独秀')), '「胡适→陈独秀」史实批注必须保留')
  const congshu = comments.find(c => c.location.book.quoteSelector.exact === '“新青年丛书”')
  assert.ok(congshu, '「“新青年丛书”」标点批注必须保留')
  assert.equal(congshu.suggestedEdit?.text, '《新青年丛书》')
})

test('arbitrate：同跨度 ≥2 路独立审读员一致替换词优先于单路 PROOF_BOOK 猜测，且升级占位摘要', () => {
  const text = '出版物的文化传承和引导作用主要是通过经营活动实现的。'
  const bm = singleBlockBm(text)
  const s = text.indexOf('经营活动')
  const e = s + '经营活动'.length

  const out = arbitrate({
    bm,
    mechanical: [],
    kb: [],
    kbRisk: [],
    asOf: '2026-12-29',
    candidates: [
      {
        path: 'window:ch01-w01:verifier#1',
        blockId: 'ch01.b001',
        quote: '经营活动',
        charStart: s,
        charEnd: e,
        summary: '将文化传承和引导作用的实现途径误归为“经营活动”，应为“编辑活动”',
        bodyMarkdown: '编辑工作实现文化传承与引导，非单纯经营活动。',
        category: 'consistency',
        suggestedTriage: 'suspected',
        suggestedSeverity: 'MAJOR',
        confidence: 'single_pass',
        evidence: [],
        suggestedEdit: { kind: 'replace', text: '编辑活动' },
      },
      {
        path: 'window:ch01-w01:verifier#2',
        blockId: 'ch01.b001',
        quote: '经营活动',
        charStart: s,
        charEnd: e,
        summary: '“经营活动”应为“编辑活动”',
        bodyMarkdown: '上下文均论述编辑活动。',
        category: 'consistency',
        suggestedTriage: 'suspected',
        suggestedSeverity: 'MAJOR',
        confidence: 'single_pass',
        evidence: [],
        suggestedEdit: { kind: 'replace', text: '编辑活动' },
      },
      {
        path: 'window:ch01-w01:proof',
        blockId: 'ch01.b001',
        quote: '经营活动',
        charStart: s,
        charEnd: e,
        candidateType: 'concept',
        score: 0.8,
        summary: '疑似概念用词不当',
        bodyMarkdown: '概念存疑。',
        category: 'consistency',
        suggestedTriage: 'suspected',
        suggestedSeverity: 'MINOR',
        confidence: 'single_pass',
        evidence: [],
        suggestedEdit: { kind: 'replace', text: '传播活动', note: '经营活动' },
      },
    ],
  })
  assert.equal(out.doc.comments.length, 1)
  const c = out.doc.comments[0]!
  assert.equal(c.suggestedEdit?.text, '编辑活动')
  assert.ok(c.summary.includes('编辑活动'), `summary 应升级为具体诊断，实际：${c.summary}`)
})

test('D-098 arbitrate：同锚点 verifier#1 / debate / C2 分裂重复出卡合并为一条，保留 source/evidence 并防止同跨度双出', () => {
  const text = '《淮南子·天文训》《史记·太史公自序》的“论六家要旨”中也提到二十四节气等概念，提醒人们提防气象灾害，诗性传承，人们耳熟能详。'
  const bm = singleBlockBm(text)
  const q1 = '“论六家要旨”'
  const q2 = '诗性传承，人们'
  const s1 = text.indexOf(q1)
  const s2 = text.indexOf(q2)
  const mk = (path: string, quote: string, start: number, extra: Partial<ModelCandidate> = {}): ModelCandidate => ({
    path,
    blockId: 'ch01.b001',
    quote,
    charStart: start,
    charEnd: start + quote.length,
    summary: extra.summary ?? '篇名误用引号，应使用书名号。',
    bodyMarkdown: extra.bodyMarkdown ?? '篇名应用书名号。',
    category: extra.category ?? 'punctuation',
    suggestedTriage: 'suspected',
    suggestedSeverity: 'MAJOR',
    confidence: 'single_pass',
    evidence: extra.evidence ?? [{ claim: '依据', support: quote }],
    ...(extra.debate ? { debate: extra.debate } : {}),
    ...(extra.channel ? { channel: extra.channel } : {}),
  })

  const out = arbitrate({
    bm,
    mechanical: [],
    kb: [],
    kbRisk: [],
    asOf: '2026-12-29',
    candidates: [
      mk('window:ch01-w01:verifier#1', q1, s1, { debate: 'upheld', evidence: [{ claim: '依据一', support: q1 }] }),
      mk('window:ch01-w01:debate', q1, s1, { debate: 'upheld', evidence: [{ claim: '依据二', support: q1 }] }),
      mk('window:ch01-w01:verifier#1', q2, s2, {
        summary: '同一句内主语暗换，分句衔接不当。',
        bodyMarkdown: '前后主语不一致。',
        category: 'structure',
        debate: 'upheld',
      }),
      mk('window:ch01-w01:debate', q2, s2, {
        summary: '同一句内主语暗换，分句衔接不当。',
        bodyMarkdown: '前后主语不一致。',
        category: 'structure',
        debate: 'upheld',
      }),
    ],
  })
  assert.equal(out.doc.comments.length, 2, '同锚点重复应合并，且两个不同问题各自保留')
  const byQuote = new Map(out.doc.comments.map(c => [c.location.book.quoteSelector.exact, c]))
  const c1 = byQuote.get(q1)
  assert.ok(c1)
  assert.equal(c1.source?.debate, 'upheld')
  assert.equal(c1.source?.channel, 'debate')
  assert.ok((c1.evidence?.length ?? 0) >= 2, '合并后证据不丢失')
  const c2 = byQuote.get(q2)
  assert.ok(c2)
  assert.equal(c2.category, 'structure')
  assert.equal(c2.source?.debate, 'upheld')
})

test('D-098 arbitrate：同锚点已有正式评论时抑制同源 mrisk 降级重复出卡', () => {
  const text = '“处暑好晴天，家家摘新棉”，提醒人们在生产和生活中提防气象灾害。'
  const bm = singleBlockBm(text)
  const q = '处暑好晴天，家家摘新棉'
  const s = text.indexOf(q)
  const e = s + q.length
  const out = arbitrate({
    bm,
    mechanical: [],
    kb: [],
    kbRisk: [],
    asOf: '2026-12-29',
    candidates: [
      { path: 'window:ch01-w01:verifier#1', blockId: 'ch01.b001', quote: q, charStart: s, charEnd: e,
        summary: '该谚语与概括不合', bodyMarkdown: '晴好天气利于采摘，并非灾害预警', category: 'logic',
        suggestedTriage: 'suspected', suggestedSeverity: 'MAJOR', confidence: 'single_pass', evidence: [], debate: 'upheld' },
      { path: 'window:ch01-w01:verifier#2', blockId: 'ch01.b001', quote: q, charStart: s, charEnd: e,
        summary: '该谚语与概括不合', bodyMarkdown: '该例更偏农事收成语境', category: 'logic',
        suggestedTriage: 'risk', suggestedSeverity: 'MAJOR', confidence: 'multi_pass', evidence: [] },
    ],
  })
  assert.equal(out.doc.comments.length, 1)
  assert.equal(out.doc.comments[0]!.triage, 'suspected')
})

test('D-098 arbitrate：同锚点近义摘要变体（篇名/题名标点体例不当）合并为一条', () => {
  const text = '《史记·太史公自序》的“论六家要旨”中也提到二十四节气等概念。'
  const bm = singleBlockBm(text)
  const q = '“论六家要旨”'
  const s = text.indexOf(q)
  const e = s + q.length
  const out = arbitrate({
    bm, mechanical: [], kb: [], kbRisk: [], asOf: '2026-12-29',
    candidates: [
      { path: 'window:ch01-w01:verifier#4', blockId: 'ch01.b001', quote: q, charStart: s, charEnd: e,
        summary: '篇名标点体例不当。', bodyMarkdown: '篇题宜用书名号', category: 'punctuation',
        suggestedTriage: 'error', suggestedSeverity: 'MAJOR', confidence: 'single_pass', evidence: [], debate: 'upheld' },
      { path: 'window:ch01-w01:verifier#2', blockId: 'ch01.b001', quote: q, charStart: s, charEnd: e,
        summary: '题名标点体例不当。', bodyMarkdown: '题名标点体例不一致', category: 'punctuation',
        suggestedTriage: 'hint', suggestedSeverity: 'MINOR', confidence: 'single_pass', evidence: [], debate: 'upheld' },
    ],
  })
  assert.equal(out.doc.comments.length, 1)
  assert.equal(out.doc.comments[0]!.triage, 'suspected')
})

test('D-100 arbitrate：跨句宽桥接摘要不得串味污染窄词「制 作」，后句不得被前句凑路数升 CRITICAL', () => {
  const narrow = '制 作'
  const wide = '她制 作的青铜菊花笔头毛笔，得到道光皇后的赞赏，并用 作硃批御笔。'
  const later = '果然，老板见 笔大喜。正是这对胎毛笔，让张虹霓的毛笔制作工艺 走进了大众视野。'
  const text = narrow + wide + later
  const bm = singleBlockBm(text)
  const span = (q: string) => ({ s: text.indexOf(q), e: text.indexOf(q) + q.length })
  const a = span(narrow)
  const b = span(wide)
  const c = span(later)
  const out = arbitrate({
    bm, mechanical: [], kb: [], kbRisk: [], asOf: '2026-12-30',
    candidates: [
      { path: 'window:ch01-w01:proof#1', blockId: 'ch01.b001', quote: narrow, charStart: a.s, charEnd: a.e,
        summary: '词内夹有半角空格，应删除', bodyMarkdown: '“制作”中间不应插入空格', category: 'style',
        suggestedTriage: 'suspected', suggestedSeverity: 'MINOR', confidence: 'single_pass', evidence: [] },
      { path: 'window:ch01-w01:verifier#1', blockId: 'ch01.b001', quote: wide, charStart: b.s, charEnd: b.e,
        summary: '传家宝毛笔的皇帝/皇后主体与御用/硃批用途链条不一致', bodyMarkdown: '核对道光皇帝与道光皇后主体', category: 'logic',
        suggestedTriage: 'suspected', suggestedSeverity: 'MAJOR', confidence: 'single_pass', evidence: [], debate: 'upheld' },
      { path: 'window:ch01-w01:debate', blockId: 'ch01.b001', quote: wide, charStart: b.s, charEnd: b.e,
        summary: '传家宝毛笔的皇帝/皇后主体与御用/硃批用途链条不一致', bodyMarkdown: '核对道光皇帝与道光皇后主体', category: 'logic',
        suggestedTriage: 'suspected', suggestedSeverity: 'MAJOR', confidence: 'single_pass', evidence: [], debate: 'upheld' },
      { path: 'window:ch01-w01:proof#2', blockId: 'ch01.b001', quote: later, charStart: c.s, charEnd: c.e,
        summary: '“见 笔”“工艺 走进”词内误插空格', bodyMarkdown: '删除词内空格', category: 'style',
        suggestedTriage: 'suspected', suggestedSeverity: 'MINOR', confidence: 'single_pass', evidence: [] },
      { path: 'window:ch01-w01:verifier#2', blockId: 'ch01.b001', quote: '胎儿毛笔?', charStart: text.indexOf('胎儿毛笔?'), charEnd: text.indexOf('胎儿毛笔?') + 5,
        summary: '“胎儿毛笔”术语误用及半角问号', bodyMarkdown: '应作“胎毛笔”并用全角问号', category: 'style',
        suggestedTriage: 'suspected', suggestedSeverity: 'MINOR', confidence: 'single_pass', evidence: [] },
    ],
  })
  const narrowCard = out.doc.comments.find(x => x.location.book.charStart === a.s && x.location.book.charEnd === a.e)
  assert.ok(narrowCard, '窄词卡应独立存在')
  assert.ok(!/皇帝|皇后|硃批/.test(narrowCard!.summary), `窄词摘要被跨句宽候选串味：${narrowCard!.summary}`)
  const laterCard = out.doc.comments.find(x => x.location.book.charStart === c.s)
  assert.ok(laterCard, '后句卡应独立存在')
  assert.ok(!/胎儿毛笔/.test(laterCard!.summary), `后句摘要被前句串味：${laterCard!.summary}`)
  assert.notEqual(laterCard!.severity, 'CRITICAL')
  assert.notEqual(laterCard!.triage, 'error')
})

test('D-100 resolveQuote：跨硬换行空白折叠精确回定位；漏字不得放水', async () => {
  const { resolveQuote } = await import('../src/structure/anchors.ts')
  const hit = resolveQuote('并用 \n作硃批', '用 作')
  assert.ok(hit)
  assert.equal('并用 \n作硃批'.slice(hit!.start, hit!.end), '用 \n作')
  assert.equal(resolveQuote('母亲张翁氏则涉猎各类毛笔', '母亲张翁氏涉猎各类毛笔'), null)
})

test('parseDotEnv：支持注释、引号与 export 前缀', () => {
  const parsed = parseDotEnv('# comment\nBOOKREVIEW_BASE_URL=http://127.0.0.1:57892/v1\nexport BOOKREVIEW_MODEL="wb-cn/auto"\n')
  assert.deepEqual(parsed, {
    BOOKREVIEW_BASE_URL: 'http://127.0.0.1:57892/v1',
    BOOKREVIEW_MODEL: 'wb-cn/auto',
  })
})

test('D-116 投票 tie-break：同票时「只删空格的替换」降权，「语义替换」胜出（03 篇 传男不传 女→传女不传男）', () => {
  const text = '他 说服祖母教他制笔，并打破了张家制笔技艺传男不传 女的传统，成为第五代传人。'
  const bm = singleBlockBm(text)
  const q = '传男不传 女'
  const s = text.indexOf(q)
  const e = s + q.length
  const mk = (path: string, t: string, extra: Record<string, unknown> = {}): ModelCandidate => ({
    path, blockId: 'ch01.b001', quote: q, charStart: s, charEnd: e,
    summary: 'x', bodyMarkdown: 'b', category: 'consistency',
    suggestedTriage: 'suspected', suggestedSeverity: 'MINOR', confidence: 'single_pass',
    evidence: [], suggestedEdit: { kind: 'replace', text: t, note: q }, ...extra,
  })
  const out = arbitrate({
    bm, mechanical: [], kb: [], kbRisk: [], asOf: '2026-12-31',
    candidates: [
      mk('window:ch01-w01:r2:verifier#3', '传男不传女'),
      mk('window:ch01-w01:r2:debate', '传男不传女'),
      mk('window:ch01-w01:r2:verifier#1', '传女不传男', { suggestedTriage: 'error', suggestedSeverity: 'MAJOR', confidence: 'multi_pass' }),
      mk('window:ch01-w01:r2:debate', '传女不传男', { suggestedTriage: 'error', suggestedSeverity: 'MAJOR' }),
      mk('window:ch01-w01:proof', '传女不传男', { candidateType: 'concept', score: 0.75, suggestedSeverity: 'MAJOR' }),
    ],
  })
  const withSe = out.doc.comments.filter((c) => c.suggestedEdit && (c.suggestedEdit.text === '传女不传男' || c.suggestedEdit.text === '传男不传女'))
  assert.ok(withSe.length >= 1, '应有带 suggestedEdit 的评论')
  assert.equal(withSe[0]!.suggestedEdit!.text, '传女不传男', '同票应选语义替换（传女不传男），不是删空格（传男不传女）')
})
