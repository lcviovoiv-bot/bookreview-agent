/**
 * tests/ledger.test.ts —— B1-02 验收测试：三本台账（terms / claims / crossRefs）+ 职务声明抽取（node:test + node:assert）。
 *
 * 覆盖：
 *  - ledger：createLedger / 字段齐备率 100%（ledgerCompleteness）/ append 去重（同 claimId 只保留首次）/
 *    增量 stage 标记（S2 → S4 → S5）/ mergeLedger / saveLedger·loadLedger 往返（写 ledger/terms.json 等三份）/
 *    findTerm / crossChapterMismatches（同名的数字/日期/术语/人名跨章取值不同 → 两处锚点对）/
 *    坏输入抛 BrError 且不脏写 / 确定性（同一输入两次产物逐字节相同）。
 *  - claims：extractClaims 正例 5+ 条（5 条中文模式各一）/ 反例（无人名、无职务、引文块不抽）/ position 归一
 *    （org·title，无 org 则 title；全半角统一、去空白）/ claimId = clm-<hash8> / asOfQuote 与块内偏移一致 /
 *    addClaimsFromLlm（source:'llm'，按 blockId+person+position 去重，规则优先）/ claimsToLedgerEntries。
 *
 * 不 import src/structure/bookmap.ts（并行开发）：BookMap 用内联字面量构造。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SCHEMA_VERSION } from '../src/contracts.ts'
import type { BookBlock, BookMap, Chapter } from '../src/contracts.ts'
import { BrError } from '../src/util/errors.ts'
import {
  LEDGER_BOOKS,
  LEDGER_STAGES,
  LEDGER_KINDS,
  ledgerDirOf,
  ledgerFilePaths,
  createLedger,
  cloneLedger,
  appendEntries,
  appendEntriesDetailed,
  mergeLedger,
  saveLedger,
  loadLedger,
  findTerm,
  crossChapterMismatches,
  ledgerCompleteness,
  missingLedgerFields,
  orderLedgerEntry,
  chapterIdOfBlockId,
  ledgerClaimId,
  createLedgerV2,
  ledgerBooksOf,
  LEDGER_BOOKS_V2,
  TYPED_LEDGER_BOOKS,
  typedLedgerCompleteness,
  typedLedgerCardText,
  typedLedgerCardExcerpt,
} from '../src/structure/ledger.ts'
import type { LedgerEntry, LedgerInput, LedgerStore, LedgerEntryInput, CrossChapterMismatch } from '../src/structure/ledger.ts'
import {
  extractClaims,
  addClaimsFromLlm,
  normalizePerson,
  normalizePosition,
  normalizePositionText,
  splitPosition,
  claimIdOf,
  claimDedupeKey,
  findClaimsByPosition,
  claimsToLedgerEntries,
  CLAIM_PATTERNS,
} from '../src/structure/claims.ts'
import type { Claim, ClaimSuspect } from '../src/structure/claims.ts'

// ------------------------------------------------------------ helpers

/** 内联 BookMap 字面量（不依赖 bookmap.ts 实现）。blocks 的 bookStart 连续；块 id = chXX.bYYY。 */
function makeBm(chaptersText: string[][]): BookMap {
  const chapters: Chapter[] = []
  const blocks: BookBlock[] = []
  let cursor = 0
  for (let ci = 0; ci < chaptersText.length; ci++) {
    const chapterId = 'ch' + String(ci + 1).padStart(2, '0')
    const blockIds: string[] = []
    let charCount = 0
    for (let bi = 0; bi < chaptersText[ci]!.length; bi++) {
      const text = chaptersText[ci]![bi]!
      const blockId = `${chapterId}.b${String(bi + 1).padStart(3, '0')}`
      blocks.push({ blockId, chapterId, type: 'paragraph', text, bookStart: cursor, bookEnd: cursor + text.length })
      cursor += text.length
      charCount += text.length
      blockIds.push(blockId)
    }
    chapters.push({ chapterId, title: `第${ci + 1}章`, blockIds, charCount })
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    source: 'md',
    sourcePath: 'synthetic.md',
    sourceSha256: '0'.repeat(64),
    bookId: 'testbook01',
    title: '合成样书',
    chapters,
    blocks,
    notes: [],
  }
}

function entry(claimId: string, text: string, extra: Partial<LedgerEntry> = {}): LedgerEntryInput {
  return { claimId, kind: 'mechanical', text, ...extra }
}

function tmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

// ------------------------------------------------------------ ledger: create / completeness

test('ledger: createLedger 三本齐备且互不共享数组', () => {
  const l = createLedger()
  assert.deepEqual(Object.keys(l), ['terms', 'claims', 'crossRefs'])
  assert.deepEqual(LEDGER_BOOKS, ['terms', 'claims', 'crossRefs'])
  for (const b of LEDGER_BOOKS) assert.ok(Array.isArray(l[b]) && l[b].length === 0)
  l.terms.push({ claimId: 'x', kind: 'mechanical', stage: 'S2', text: 't' })
  assert.equal(l.claims.length, 0)
  assert.equal(l.crossRefs.length, 0)
  assert.equal(ledgerCompleteness(createLedger()).rate, 1)
  assert.equal(ledgerCompleteness(createLedger()).total, 0)
})

test('ledger: 字段齐备率 100%（三本台账每条都有 claimId/kind/stage/text 与合法锚点）', () => {
  const l = createLedger()
  appendEntries(l, 'S2', {
    terms: [entry('t-1', '机器翻译', { normalized: '机器翻译', blockId: 'ch01.b001', charStart: 0, charEnd: 4 })],
    claims: [entry('c-1', '张三任复旦大学教授', { kind: 'interpretive', blockId: 'ch01.b002', charStart: 0, charEnd: 9 })],
    crossRefs: [entry('x-1', '见表 1-1', { blockId: 'ch02.b001', charStart: 2, charEnd: 7, occurrences: [{ blockId: 'ch02.b002', charStart: 0, charEnd: 3 }] })],
  })
  const comp = ledgerCompleteness(l)
  assert.equal(comp.total, 3)
  assert.equal(comp.complete, 3)
  assert.equal(comp.rate, 1)
  assert.deepEqual(comp.problems, [])
  for (const book of LEDGER_BOOKS) {
    for (const e of l[book]) {
      assert.equal(missingLedgerFields(e).length, 0)
      assert.equal(e.stage, 'S2')
      assert.ok(LEDGER_KINDS.includes(e.kind))
      assert.ok(LEDGER_STAGES.includes(e.stage))
    }
  }
  // chapterId 由 blockId 自动补齐
  assert.equal(l.terms[0]!.chapterId, 'ch01')
  assert.equal(l.crossRefs[0]!.chapterId, 'ch02')
  assert.equal(chapterIdOfBlockId('ch07.b012'), 'ch07')
  assert.equal(chapterIdOfBlockId('nope'), undefined)
  // 插一条缺字段的 → 齐备率 < 100%
  const bad: LedgerStore = cloneLedger(l)
  bad.terms.push({ claimId: '', kind: 'mechanical', stage: 'S2', text: '' } as LedgerEntry)
  const comp2 = ledgerCompleteness(bad)
  assert.equal(comp2.rate < 1, true)
  assert.equal(comp2.problems.length, 1)
  assert.ok(comp2.problems[0]!.missing.includes('claimId'))
  assert.ok(comp2.problems[0]!.missing.includes('text'))
})

test('ledger: missingLedgerFields 判别（合法半开区间、occurrences 形状）', () => {
  assert.deepEqual(missingLedgerFields({ claimId: 'a', kind: 'mechanical', stage: 'S4', text: 'x' }), [])
  assert.deepEqual(missingLedgerFields({ claimId: 'a', kind: 'interpretive', stage: 'S5', text: 'x', blockId: 'ch01.b001', charStart: 1, charEnd: 2 }), [])
  assert.deepEqual(missingLedgerFields({ claimId: 'a', kind: 'bogus' as never, stage: 'S2', text: 'x' }), ['kind'])
  assert.deepEqual(missingLedgerFields({ claimId: 'a', kind: 'mechanical', stage: 'S9' as never, text: 'x' }), ['stage'])
  assert.deepEqual(missingLedgerFields({ claimId: 'a', kind: 'mechanical', stage: 'S2', text: 'x', charStart: 1, charEnd: 2 }), ['blockId'])
  assert.deepEqual(missingLedgerFields({ claimId: 'a', kind: 'mechanical', stage: 'S2', text: 'x', blockId: 'ch01.b001', charStart: 3, charEnd: 3 }), ['charRange'])
  assert.deepEqual(missingLedgerFields({ claimId: 'a', kind: 'mechanical', stage: 'S2', text: 'x', blockId: 'ch01.b001', charStart: -1, charEnd: 3 }), ['charRange'])
  assert.deepEqual(missingLedgerFields({ claimId: 'a', kind: 'mechanical', stage: 'S2', text: 'x', blockId: 'ch01.b001', charStart: 0 }), ['charEnd'])
  assert.deepEqual(
    missingLedgerFields({ claimId: 'a', kind: 'mechanical', stage: 'S2', text: 'x', occurrences: [{ blockId: 'ch01.b001', charStart: 2, charEnd: 1 }] }),
    ['occurrences'],
  )
  assert.deepEqual(missingLedgerFields(null), ['entry'])
})

// ------------------------------------------------------------ ledger: append / dedupe / stage

test('ledger: append 去重 —— 同 claimId 只保留首次（含同批重复与跨阶段重复），返回新增数', () => {
  const l = createLedger()
  const first: LedgerInput = {
    terms: [
      entry('t-1', '机器翻译', { normalized: '机器翻译', blockId: 'ch01.b001', charStart: 0, charEnd: 4 }),
      entry('t-2', '机器学习', { normalized: '机器学习', blockId: 'ch01.b001', charStart: 10, charEnd: 14 }),
      entry('t-1', '机器翻译（同批重复）', { blockId: 'ch01.b003', charStart: 0, charEnd: 4 }),
    ],
  }
  const r1 = appendEntriesDetailed(l, 'S2', first)
  assert.equal(r1.added, 2)
  assert.equal(r1.skipped, 1)
  assert.deepEqual(r1.byBook, { terms: 2, claims: 0, crossRefs: 0 })
  assert.equal(l.terms.length, 2)
  assert.equal(l.terms[0]!.text, '机器翻译') // 首次保留
  assert.equal(l.terms[0]!.stage, 'S2')

  // 再追加同 claimId（S4）→ 不新增、不改写首次条目
  const r2 = appendEntriesDetailed(l, 'S4', {
    terms: [entry('t-1', '机器翻译（S4 覆盖尝试）', { blockId: 'ch09.b001', charStart: 0, charEnd: 4 })],
  })
  assert.equal(r2.added, 0)
  assert.equal(r2.skipped, 1)
  assert.equal(l.terms.length, 2)
  assert.equal(l.terms[0]!.text, '机器翻译')
  assert.equal(l.terms[0]!.stage, 'S2') // 首次的 stage 不被改写
  assert.equal(l.terms[0]!.blockId, 'ch01.b001')

  // 新 claimId 走 S4 → 追加成功
  const r3 = appendEntriesDetailed(l, 'S4', {
    terms: [entry('t-3', '神经网络', { blockId: 'ch02.b001', charStart: 5, charEnd: 9 })],
  })
  assert.equal(r3.added, 1)
  assert.equal(l.terms[2]!.stage, 'S4')

  // 返回值就是新增条目数
  const added = appendEntries(l, 'S5', {
    terms: [entry('t-4', '深度学习', { blockId: 'ch03.b001', charStart: 0, charEnd: 4 }), entry('t-4', '深度学习', { blockId: 'ch03.b002', charStart: 0, charEnd: 4 })],
    claims: [entry('c-1', '张三任复旦大学教授', { kind: 'interpretive', blockId: 'ch01.b001', charStart: 0, charEnd: 9 })],
    crossRefs: [entry('x-1', '见表 1-1', { blockId: 'ch02.b001', charStart: 0, charEnd: 6 })],
  })
  assert.equal(added, 3)
  assert.equal(l.terms.length, 4)
  assert.equal(l.claims.length, 1)
  assert.equal(l.crossRefs.length, 1)
  assert.equal(l.terms[3]!.stage, 'S5')
  // claimId 在三本之间独立去重（同 id 在 claims 里首次出现照样进）
  assert.equal(l.claims[0]!.claimId, 'c-1')
})

test('ledger: 增量 stage 标记 —— S2 → S4 → S5 三阶段条目在台账中共存且各带其 stage', () => {
  const l = createLedger()
  appendEntries(l, 'S2', { terms: [entry('t-1', '术语甲', { blockId: 'ch01.b001', charStart: 0, charEnd: 3 })] })
  appendEntries(l, 'S4', { terms: [entry('t-2', '术语乙', { blockId: 'ch02.b001', charStart: 0, charEnd: 3 })] })
  appendEntries(l, 'S5', { terms: [entry('t-3', '术语丙', { blockId: 'ch03.b001', charStart: 0, charEnd: 3 })] })
  assert.deepEqual(l.terms.map((e) => e.stage), ['S2', 'S4', 'S5'])
  // 传入条目的 stage 字段被 appendEntries 的 stage 参数统一盖章
  const l2 = createLedger()
  appendEntries(l2, 'S4', { terms: [entry('t-9', '术语丁', { stage: 'S2', blockId: 'ch01.b001', charStart: 0, charEnd: 3 })] })
  assert.equal(l2.terms[0]!.stage, 'S4')
  // kind 分列（mechanical / interpretive）保留
  appendEntries(l2, 'S4', { terms: [entry('t-10', '解释性项', { kind: 'interpretive', blockId: 'ch01.b002', charStart: 0, charEnd: 4 })] })
  assert.deepEqual(l2.terms.map((e) => e.kind), ['mechanical', 'interpretive'])
  // 非法 stage 抛错
  assert.throws(() => appendEntries(createLedger(), 'S3' as never, {}), (e: unknown) => e instanceof BrError && e.code === 'LEDGER_STAGE_INVALID')
})

test('ledger: 坏条目整批拒绝（不脏写），错误码 LEDGER_ENTRY_INVALID', () => {
  const l = createLedger()
  assert.throws(
    () => appendEntries(l, 'S2', { terms: [entry('t-1', '好条目'), entry('', '缺 claimId')] }),
    (e: unknown) => e instanceof BrError && e.code === 'LEDGER_ENTRY_INVALID',
  )
  assert.equal(l.terms.length, 0) // 整批校验在前，未写入
  assert.throws(
    () => appendEntries(l, 'S2', { terms: [entry('t-2', '区间反了', { blockId: 'ch01.b001', charStart: 5, charEnd: 2 })] }),
    (e: unknown) => e instanceof BrError && e.code === 'LEDGER_ENTRY_INVALID',
  )
  assert.equal(l.terms.length, 0)
  assert.throws(() => appendEntries(null as never, 'S2', {}), (e: unknown) => e instanceof BrError && e.code === 'LEDGER_INVALID')
})

test('ledger: appendEntries 不改入参对象（条目是拷贝），并固定键序', () => {
  const incoming = entry('t-1', '机器翻译', { blockId: 'ch01.b001', charStart: 0, charEnd: 4 })
  const snapshot = JSON.stringify(incoming)
  const l = createLedger()
  appendEntries(l, 'S2', { terms: [incoming] })
  assert.equal(JSON.stringify(incoming), snapshot) // 入参未被改写（不含 stage）
  assert.equal(l.terms[0]!.stage, 'S2')
  assert.deepEqual(Object.keys(l.terms[0]!), ['claimId', 'kind', 'stage', 'text', 'blockId', 'charStart', 'charEnd', 'chapterId'])
  const ordered = orderLedgerEntry({ normalized: 'n', text: 't', stage: 'S2', kind: 'mechanical', claimId: 'a' })
  assert.deepEqual(Object.keys(ordered), ['claimId', 'kind', 'stage', 'text', 'normalized'])
})

// ------------------------------------------------------------ ledger: merge / persistence

test('ledger: mergeLedger 纯函数合并（不改入参），claimId 保留首次（a 优先）', () => {
  const a = createLedger()
  const b = createLedger()
  appendEntries(a, 'S2', { terms: [entry('t-1', 'A 的术语', { blockId: 'ch01.b001', charStart: 0, charEnd: 2 })], claims: [entry('c-1', 'A 的论断')] })
  appendEntries(b, 'S4', { terms: [entry('t-1', 'B 的术语（被丢）'), entry('t-2', 'B 的术语 2', { blockId: 'ch02.b001', charStart: 0, charEnd: 2 })], crossRefs: [entry('x-1', 'B 的引用')] })
  const aBefore = JSON.stringify(a)
  const bBefore = JSON.stringify(b)
  const merged = mergeLedger(a, b)
  assert.equal(JSON.stringify(a), aBefore) // 不改 a
  assert.equal(JSON.stringify(b), bBefore) // 不改 b
  assert.deepEqual(merged.terms.map((e) => e.text), ['A 的术语', 'B 的术语 2'])
  assert.deepEqual(merged.claims.map((e) => e.claimId), ['c-1'])
  assert.deepEqual(merged.crossRefs.map((e) => e.claimId), ['x-1'])
  assert.equal(merged.terms[0]!.stage, 'S2')
  assert.equal(merged.terms[1]!.stage, 'S4')
  // merge 幂等
  assert.deepEqual(mergeLedger(merged, merged), merged)
  // merge 结果与入参不共享对象
  merged.terms[0]!.text = 'changed'
  assert.equal(a.terms[0]!.text, 'A 的术语')
})

test('ledger: saveLedger / loadLedger 往返 —— 写 ledger/terms.json、claims.json、crossRefs.json，逐字节确定', () => {
  const dir = tmpDir('br-ledger-')
  try {
    const l = createLedger()
    appendEntries(l, 'S2', {
      terms: [
        entry('t-1', '机器翻译', { normalized: '机器翻译', blockId: 'ch01.b001', charStart: 0, charEnd: 4 }),
        entry('t-2', '大语言模型', { normalized: '大语言模型', blockId: 'ch01.b001', charStart: 10, charEnd: 15, occurrences: [{ blockId: 'ch02.b001', charStart: 3, charEnd: 8 }] }),
      ],
      claims: [entry('c-1', '张三任复旦大学教授', { kind: 'interpretive', blockId: 'ch01.b002', charStart: 0, charEnd: 9, note: '职务声明' })],
      crossRefs: [entry('x-1', '见表 1-1', { blockId: 'ch02.b001', charStart: 20, charEnd: 26 })],
    })
    appendEntries(l, 'S4', { terms: [entry('t-3', '注意力机制', { kind: 'interpretive', blockId: 'ch03.b001', charStart: 0, charEnd: 5 })] })

    assert.equal(ledgerDirOf(dir), join(dir, 'ledger'))
    assert.equal(ledgerDirOf(join(dir, 'ledger')), join(dir, 'ledger'))
    const paths = saveLedger(dir, l)
    assert.equal(paths.terms, join(dir, 'ledger', 'terms.json'))
    assert.equal(paths.claims, join(dir, 'ledger', 'claims.json'))
    assert.equal(paths.crossRefs, join(dir, 'ledger', 'crossRefs.json'))
    for (const p of Object.values(paths)) assert.ok(existsSync(p), `missing ${p}`)
    assert.deepEqual(Object.keys(ledgerFilePaths(dir)), ['terms', 'claims', 'crossRefs'])

    const onDisk = JSON.parse(readFileSync(paths.terms, 'utf8')) as LedgerEntry[]
    assert.ok(Array.isArray(onDisk))
    assert.equal(onDisk.length, 3)
    assert.equal(onDisk[0]!.claimId, 't-1')

    // 往返：loadLedger 读回内容等价
    const back = loadLedger(dir)
    assert.deepEqual(back, l)
    assert.equal(back.terms.length, 3)
    assert.deepEqual(back.terms[1]!.occurrences, [{ blockId: 'ch02.b001', charStart: 3, charEnd: 8 }])
    assert.equal(back.claims[0]!.note, '职务声明')
    assert.equal(back.terms[2]!.stage, 'S4')

    // 确定性：同 ledger 两次 saveLedger 产物逐字节相同
    const before = readFileSync(paths.terms, 'utf8')
    const beforeClaims = readFileSync(paths.claims, 'utf8')
    saveLedger(join(dir, 'ledger'), l) // 直接给 ledger 目录也可以
    assert.equal(readFileSync(paths.terms, 'utf8'), before)
    assert.equal(readFileSync(paths.claims, 'utf8'), beforeClaims)
    assert.ok(!before.endsWith('\r\n'))

    // 增量流程：读回 → 再追加 S5 → 再存 → 读回
    const again = loadLedger(dir)
    assert.equal(appendEntries(again, 'S5', { terms: [entry('t-1', '机器翻译（重复）'), entry('t-4', '微调', { blockId: 'ch04.b001', charStart: 0, charEnd: 2 })] }), 1)
    saveLedger(dir, again)
    const after = loadLedger(dir)
    assert.deepEqual(after.terms.map((e) => [e.claimId, e.stage]), [['t-1', 'S2'], ['t-2', 'S2'], ['t-3', 'S4'], ['t-4', 'S5']])
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('ledger: loadLedger 缺文件 → 该本为空；损坏 JSON / 缺字段 → BrError LEDGER_CORRUPT', () => {
  const dir = tmpDir('br-ledger-corrupt-')
  try {
    // 目录不存在 / 文件不全 → 空台账
    const empty = loadLedger(join(dir, 'nope'))
    assert.deepEqual(empty, createLedger())

    mkdirSync(join(dir, 'ledger'), { recursive: true })
    writeFileSync(join(dir, 'ledger', 'terms.json'), JSON.stringify([{ claimId: 't-1', kind: 'mechanical', stage: 'S2', text: '术语' }]), 'utf8')
    const partial = loadLedger(dir)
    assert.equal(partial.terms.length, 1)
    assert.deepEqual(partial.claims, [])
    assert.deepEqual(partial.crossRefs, [])

    // 损坏 JSON
    writeFileSync(join(dir, 'ledger', 'claims.json'), '{not json', 'utf8')
    assert.throws(() => loadLedger(dir), (e: unknown) => e instanceof BrError && e.code === 'LEDGER_CORRUPT')
    // 形状不对（不是数组）
    writeFileSync(join(dir, 'ledger', 'claims.json'), JSON.stringify({ foo: 1 }), 'utf8')
    assert.throws(() => loadLedger(dir), (e: unknown) => e instanceof BrError && e.code === 'LEDGER_CORRUPT')
    // 条目缺字段
    writeFileSync(join(dir, 'ledger', 'claims.json'), JSON.stringify([{ claimId: 'c-1', kind: 'mechanical', stage: 'S2' }]), 'utf8')
    assert.throws(() => loadLedger(dir), (e: unknown) => e instanceof BrError && e.code === 'LEDGER_CORRUPT')
    // 文件内重复 claimId → 保留首次
    writeFileSync(
      join(dir, 'ledger', 'claims.json'),
      JSON.stringify([
        { claimId: 'c-1', kind: 'mechanical', stage: 'S2', text: '首次' },
        { claimId: 'c-1', kind: 'mechanical', stage: 'S4', text: '第二次' },
      ]),
      'utf8',
    )
    const deduped = loadLedger(dir)
    assert.equal(deduped.claims.length, 1)
    assert.equal(deduped.claims[0]!.text, '首次')

    // saveLedger 遇到缺字段条目 → 不落盘、抛 LEDGER_ENTRY_INVALID
    const bad = createLedger()
    bad.terms.push({ claimId: 'x', kind: 'mechanical', stage: 'S2', text: '' } as LedgerEntry)
    const dir2 = join(dir, 'out2')
    assert.throws(() => saveLedger(dir2, bad), (e: unknown) => e instanceof BrError && e.code === 'LEDGER_ENTRY_INVALID')
    assert.ok(!existsSync(join(dir2, 'terms.json')))
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

// ------------------------------------------------------------ ledger: findTerm

test('ledger: findTerm 按 normalized / text 查找（NFKC + 空白折叠），跨三本、可限定 book', () => {
  const l = createLedger()
  appendEntries(l, 'S2', {
    terms: [entry('t-1', '机器翻译', { normalized: '机器翻译', blockId: 'ch01.b001', charStart: 0, charEnd: 4 })],
    claims: [entry('c-1', '张三任复旦大学教授', { normalized: '张三|复旦大学·教授' })],
    crossRefs: [entry('x-1', '见 表 1-1')],
  })
  assert.equal(findTerm(l, '机器翻译')?.claimId, 't-1')
  assert.equal(findTerm(l, ' 机器翻译 ')?.claimId, 't-1') // 空白折叠
  assert.equal(findTerm(l, '张三|复旦大学·教授')?.claimId, 'c-1')
  assert.equal(findTerm(l, '见表 1-1'), undefined) // 空白折叠但不去空白：与 "见 表 1-1" 不等于
  assert.equal(findTerm(l, '见 表 1-1')?.claimId, 'x-1')
  assert.equal(findTerm(l, '见  表 1-1')?.claimId, 'x-1') // 连续空白折叠为单空格

  assert.equal(findTerm(l, '机器翻译', 'claims'), undefined) // 限定 book
  assert.equal(findTerm(l, '机器翻译', 'terms')?.claimId, 't-1')
  assert.equal(findTerm(l, '不存在的东西'), undefined)
  assert.equal(findTerm(l, ''), undefined)
  // 全半角统一（NFKC）：全角数字/字母形式也能命中
  const l2 = createLedger()
  appendEntries(l2, 'S2', { terms: [entry('t-9', 'GPT-4', { normalized: 'GPT-4' })] })
  assert.equal(findTerm(l2, 'ＧＰＴ－４')?.claimId, 't-9')
  assert.equal(ledgerClaimId('seed').length, 12)
  assert.ok(ledgerClaimId('seed').startsWith('led-'))
})

// ------------------------------------------------------------ ledger: crossChapterMismatches

test('crossChapterMismatches: 同名的数字/日期/术语/人名在不同章取值不同 → 两处锚点对（term/a/b/kind）', () => {
  // ch01: 样本 100 份；ch02: 样本 120 份（数字不一致）
  // ch01: 2020年3月；ch02: 2021年3月（日期不一致）
  // ch01: 机器翻译；ch02: 机器翻译 一致 → 不出
  // ch01: 张三（复旦大学·教授）；ch02: 张三（北京大学·教授） 人名不一致
  const bm = makeBm([
    ['样本 100 份。', '2020年3月发布。', '本文研究机器翻译。', '张三任复旦大学教授。'],
    ['样本 120 份。', '2021年3月发布。', '本文研究机器翻译。', '张三任北京大学教授。'],
  ])
  const l = createLedger()
  appendEntries(l, 'S2', {
    terms: [
      { claimId: 'n-1', kind: 'mechanical', text: '样本 100 份', normalized: '样本数量', blockId: 'ch01.b001', charStart: 3, charEnd: 6 },
      { claimId: 'n-2', kind: 'mechanical', text: '样本 120 份', normalized: '样本数量', blockId: 'ch02.b001', charStart: 3, charEnd: 6 },
      { claimId: 'd-1', kind: 'mechanical', text: '2020年3月', normalized: '检索日期', blockId: 'ch01.b002', charStart: 0, charEnd: 7 },
      { claimId: 'd-2', kind: 'mechanical', text: '2021年3月', normalized: '检索日期', blockId: 'ch02.b002', charStart: 0, charEnd: 7 },
      { claimId: 'm-1', kind: 'mechanical', text: '机器翻译', normalized: '机器翻译', blockId: 'ch01.b003', charStart: 5, charEnd: 9 },
      { claimId: 'm-2', kind: 'mechanical', text: '机器翻译', normalized: '机器翻译', blockId: 'ch02.b003', charStart: 5, charEnd: 9 },
    ],
    claims: [
      { claimId: 'p-1', kind: 'mechanical', text: '复旦大学', normalized: '张三|职务', blockId: 'ch01.b004', charStart: 3, charEnd: 7 },
      { claimId: 'p-2', kind: 'mechanical', text: '北京大学', normalized: '张三|职务', blockId: 'ch02.b004', charStart: 3, charEnd: 7 },
    ],
  })

  const mm = crossChapterMismatches(l, bm)
  const byTerm = new Map<string, CrossChapterMismatch[]>()
  for (const m of mm) byTerm.set(m.term, [...(byTerm.get(m.term) ?? []), m])
  assert.deepEqual([...byTerm.keys()].sort(), ['张三|职务', '检索日期', '样本数量'].sort())
  assert.equal(byTerm.size, 3)
  assert.equal(mm.length, 3)

  const num = byTerm.get('样本数量')![0]!
  assert.equal(num.term, '样本数量')
  assert.equal(num.kind, 'mechanical')
  assert.equal(num.book, 'terms')
  assert.deepEqual(num.a, { blockId: 'ch01.b001', charStart: 3, charEnd: 6, text: '100', chapterId: 'ch01' })
  assert.deepEqual(num.b, { blockId: 'ch02.b001', charStart: 3, charEnd: 6, text: '120', chapterId: 'ch02' })

  const dt = byTerm.get('检索日期')![0]!
  assert.equal(dt.a.text, '2020年3月')
  assert.equal(dt.b.text, '2021年3月')
  assert.equal(dt.a.chapterId, 'ch01')
  assert.equal(dt.b.chapterId, 'ch02')

  const person = byTerm.get('张三|职务')![0]!
  assert.equal(person.book, 'claims')
  assert.equal(person.a.text, '复旦大学')
  assert.equal(person.b.text, '北京大学')
  assert.equal(person.a.blockId, 'ch01.b004')
  assert.equal(person.b.blockId, 'ch02.b004')

  // a/b 锚点原文 === bm 块文本 slice（锚点可直接用）
  for (const m of mm) {
    const ba = bm.blocks.find((b) => b.blockId === m.a.blockId)!
    const bb = bm.blocks.find((b) => b.blockId === m.b.blockId)!
    assert.equal(ba.text.slice(m.a.charStart, m.a.charEnd), m.a.text)
    assert.equal(bb.text.slice(m.b.charStart, m.b.charEnd), m.b.text)
    assert.notEqual(m.a.chapterId, m.b.chapterId)
    assert.notEqual(m.a.text, m.b.text)
  }

  // 确定性：两次调用 deepEqual
  assert.deepEqual(crossChapterMismatches(l, bm), mm)
})

test('crossChapterMismatches: occurrences 参与比对；同章不同值不算；interpretive 与 mechanical 不混组；空台账/缺块安全', () => {
  const bm = makeBm([
    ['术语甲在第 3 页，另有 3 页出现。', '术语甲在第 3 页，另有 5 页出现。'],
    ['术语甲在第 3 页。'],
  ])
  const l = createLedger()
  // 术语甲：条目只在 ch01.b001，但 occurrences 指向 ch01.b002（同章，5 页）与 ch02.b001（3 页）
  appendEntries(l, 'S2', {
    terms: [
      {
        claimId: 't-1',
        kind: 'mechanical',
        text: '3 页',
        normalized: '术语甲·页码',
        blockId: 'ch01.b001',
        charStart: 6,
        charEnd: 9,
        occurrences: [
          { blockId: 'ch01.b002', charStart: 6, charEnd: 9 }, // '3 页'
          { blockId: 'ch02.b001', charStart: 6, charEnd: 9 }, // '3 页'
          { blockId: 'ch99.b001', charStart: 0, charEnd: 2 }, // 不存在块 → 忽略
        ],
      },
      // 同组同章的另一个不同取值（ch01）——同章不算跨章
      { claimId: 't-2', kind: 'mechanical', text: '5 页', normalized: '术语甲·页码', blockId: 'ch01.b002', charStart: 15, charEnd: 18 },
      // interpretive 组：同名但 kind 不同 → 不混组（只有一个锚点，也不出）
      { claimId: 't-3', kind: 'interpretive', text: '5 页', normalized: '术语甲·页码', blockId: 'ch01.b002', charStart: 15, charEnd: 18 },
    ],
  })
  const mm = crossChapterMismatches(l, bm)
  // mechanical 组：ch01 代表 = 首个锚点（ch01.b001 → '3 页'），ch02 代表 = ch02.b001 → '3 页' → 一致，不出
  // （ch01 内的 5 页不是"章代表"，不算跨章）
  assert.deepEqual(mm, [])

  // 若 ch02 的代表值确实不同 → 出 1 条
  const l2 = createLedger()
  appendEntries(l2, 'S2', {
    terms: [
      { claimId: 't-1', kind: 'mechanical', text: '3 页', normalized: '页码', blockId: 'ch01.b001', charStart: 6, charEnd: 9 },
      { claimId: 't-2', kind: 'mechanical', text: '3 页', normalized: '页码', blockId: 'ch02.b001', charStart: 6, charEnd: 9 },
    ],
  })
  // 上面两条取值相同（'3 页' vs '3 页'）→ 不出
  assert.deepEqual(crossChapterMismatches(l2, bm), [])
  // 把 ch02 改成不同取值再比
  const l2b = createLedger()
  appendEntries(l2b, 'S2', {
    terms: [
      { claimId: 't-1', kind: 'mechanical', text: '3 页', normalized: '页码', blockId: 'ch01.b001', charStart: 6, charEnd: 9 },
      { claimId: 't-2', kind: 'mechanical', text: '术语甲', normalized: '页码', blockId: 'ch02.b001', charStart: 0, charEnd: 3 },
    ],
  })
  const mm2 = crossChapterMismatches(l2b, bm)
  assert.equal(mm2.length, 1)
  assert.equal(mm2[0]!.a.text, '3 页')
  assert.equal(mm2[0]!.b.text, '术语甲')
  // 安全：空输入
  assert.deepEqual(crossChapterMismatches(createLedger(), bm), [])
  assert.deepEqual(crossChapterMismatches(l, null as never), [])
  // 越界区间 → 该锚点被忽略，不抛错
  const l3 = createLedger()
  appendEntries(l3, 'S2', {
    terms: [
      { claimId: 'a', kind: 'mechanical', text: 'x', normalized: 'n', blockId: 'ch01.b001', charStart: 0, charEnd: 9999 },
      { claimId: 'b', kind: 'mechanical', text: 'y', normalized: 'n', blockId: 'ch02.b001', charStart: 0, charEnd: 3 },
    ],
  })
  assert.deepEqual(crossChapterMismatches(l3, bm), [])
})

// ------------------------------------------------------------ claims: extraction positive cases

function claimsOf(text: string, chapterId = 'ch01'): Claim[] {
  const bm = makeBm([[text]])
  return extractClaims(bm)
}

test('claims: 正例 5+ 条 —— 5 条中文模式各自命中，字段齐备（claimId/person/position/asOfQuote/blockId/charStart/charEnd/source）', () => {
  assert.equal(CLAIM_PATTERNS.length, 5)
  assert.deepEqual(CLAIM_PATTERNS.map((p) => p.id), ['P1-REN', 'P2-COMMA', 'P3-SERVE', 'P4-PAREN', 'P5-TITLE'])

  const cases: { text: string; person: string; position: string; title: string; org?: string; pattern: string }[] = [
    { text: '张三任复旦大学教授，长期从事自然语言处理研究。', person: '张三', position: '复旦大学·教授', org: '复旦大学', title: '教授', pattern: 'P1-REN' },
    { text: '李四，北京大学校长，在会上发言。', person: '李四', position: '北京大学·校长', org: '北京大学', title: '校长', pattern: 'P2-COMMA' },
    { text: '王五教授担任浙江大学校长。', person: '王五', position: '浙江大学·校长', org: '浙江大学', title: '校长', pattern: 'P3-SERVE' },
    { text: '张三（复旦大学教授）提出了新的观点。', person: '张三', position: '复旦大学·教授', org: '复旦大学', title: '教授', pattern: 'P4-PAREN' },
    { text: '王五教授指出，该问题值得进一步讨论。', person: '王五', position: '教授', org: undefined, title: '教授', pattern: 'P5-TITLE' },
    // 更多职务 / 复姓 / 多机构类型
    { text: '陈洪武，中华书局总编辑，主编了多部丛书。', person: '陈洪武', position: '中华书局·总编辑', org: '中华书局', title: '总编辑', pattern: 'P2-COMMA' },
    { text: '欧阳明副教授现任中国科学院院士。', person: '欧阳明', position: '中国科学院·院士', org: '中国科学院', title: '院士', pattern: 'P1-REN' },
    { text: '赵六教授任北京大学副校长。', person: '赵六', position: '北京大学·副校长', org: '北京大学', title: '副校长', pattern: 'P1-REN' },
    { text: '刘洋任国家图书馆馆长助理。', person: '刘洋', position: '国家图书馆·馆长助理', org: '国家图书馆', title: '馆长助理', pattern: 'P1-REN' },
    { text: '张伟任CEO。', person: '张伟', position: 'CEO', org: undefined, title: 'CEO', pattern: 'P1-REN' },
    { text: '李四任清华大学副校长。', person: '李四', position: '清华大学·副校长', org: '清华大学', title: '副校长', pattern: 'P1-REN' },
    { text: '周明研究员现任上海社会科学院所长。', person: '周明', position: '上海社会科学院·所长', org: '上海社会科学院', title: '所长', pattern: 'P1-REN' },
    { text: '吴敏，人民出版社社长。', person: '吴敏', position: '人民出版社·社长', org: '人民出版社', title: '社长', pattern: 'P2-COMMA' },
    { text: '郑强教授出任教育部部长。', person: '郑强', position: '教育部·部长', org: '教育部', title: '部长', pattern: 'P3-SERVE' },
  ]

  let ok = 0
  for (const c of cases) {
    const bm = makeBm([[c.text]])
    const cs = extractClaims(bm)
    assert.equal(cs.length, 1, `应只命中 1 条：${c.text} → ${JSON.stringify(cs.map((x) => x.person + '|' + x.position))}`)
    const got = cs[0]!
    assert.equal(got.person, c.person)
    assert.equal(got.position, c.position)
    assert.equal(got.title, c.title)
    assert.equal(got.org, c.org)
    assert.equal(got.source, 'rule')
    assert.equal(got.pattern, c.pattern)
    assert.equal(got.blockId, 'ch01.b001')
    assert.equal(got.claimId, claimIdOf('ch01.b001', c.person, c.position))
    assert.match(got.claimId, /^clm-[0-9a-f]{8}$/)
    // asOfQuote 与块内偏移一致（半开区间）
    assert.equal(bm.blocks[0]!.text.slice(got.charStart, got.charEnd), got.asOfQuote)
    assert.ok(got.asOfQuote.includes(c.person))
    assert.ok(got.asOfQuote.includes(c.title))
    assert.ok(got.charEnd > got.charStart && got.charStart >= 0 && got.charEnd <= bm.blocks[0]!.text.length)
    ok++
  }
  assert.ok(ok >= 5)
  // 字段齐备率 100%
  for (const c of cases) {
    const got = extractClaims(makeBm([[c.text]]))[0]!
    for (const k of ['claimId', 'person', 'position', 'asOfQuote', 'blockId', 'charStart', 'charEnd', 'source'] as const) {
      assert.notEqual(got[k], undefined, `${c.text} 缺 ${k}`)
    }
  }
})

test('claims: 正例 —— 一篇文章多条声明（跨块、按出现顺序），复姓 / 带空格 / 全角字符归一', () => {
  const bm = makeBm([
    ['第一章引言。张三任复旦大学教授。', '李四，北京大学校长，在会上发言。'],
    ['王五教授担任浙江大学校长。', '欧阳明月，商务印书馆总编辑。'],
  ])
  const cs = extractClaims(bm)
  assert.deepEqual(
    cs.map((c) => [c.blockId, c.person, c.position, c.pattern]),
    [
      ['ch01.b001', '张三', '复旦大学·教授', 'P1-REN'],
      ['ch01.b002', '李四', '北京大学·校长', 'P2-COMMA'],
      ['ch02.b001', '王五', '浙江大学·校长', 'P3-SERVE'],
      ['ch02.b002', '欧阳明月', '商务印书馆·总编辑', 'P2-COMMA'],
    ],
  )
  // claimId 唯一
  assert.equal(new Set(cs.map((c) => c.claimId)).size, cs.length)
  // 确定性：两次调用完全相同
  assert.deepEqual(extractClaims(bm), cs)
  // 称谓 / 时间副词 / 作者简介插叙等真实句式
  const extra = extractClaims(makeBm([['张三同志任复旦大学教授。', '李明先后任复旦大学教授。', '王芳博士现任中国科学院研究员。', '陈刚，男，1960年生，复旦大学教授。']]))
  assert.deepEqual(extra.map((c) => [c.person, c.position]), [
    ['张三', '复旦大学·教授'],
    ['李明', '复旦大学·教授'],
    ['王芳', '中国科学院·研究员'],
    ['陈刚', '复旦大学·教授'],
  ])
})

test('claims: 反例 —— 无人名 / 无职务 / 英文 / 引文块（excluded）/ 普通叙述 不抽', () => {
  const negatives = [
    '这是一段没有任何职务信息的普通文字。',
    '该研究得到国家自然科学基金资助。',
    '李四也在这里出现，但没有说他的职务。',
    '本书由中华书局出版。',
    '教授们认为这一结论成立。',
    '他是一名教授，长期从事研究工作。',
    'John Smith is a professor at Oxford.',
    '北京大学校长在开幕式上致辞。',
    '李四，浙江大学。',
    '张三同学获得了奖学金。',
    '本次会议的主席由王五担任。',
    '这份报告的主编是李明。',
    '',
  ]
  for (const text of negatives) {
    assert.deepEqual(extractClaims(makeBm([[text]])), [], `不应抽取：${text}`)
  }
  // 受保护块（引文 / 代码 / 古籍 / 文本框 / 域代码 / 修订区）整体不抽
  for (const excluded of ['quote', 'classic', 'code', 'textbox', 'field', 'revision'] as const) {
    const bm = makeBm([['张三任复旦大学教授。']])
    bm.blocks[0]!.excluded = excluded
    assert.deepEqual(extractClaims(bm), [], `excluded=${excluded} 不应抽取`)
  }
  // 空 BookMap 安全
  assert.deepEqual(extractClaims({ blocks: [], chapters: [] } as unknown as BookMap), [])
})

// ------------------------------------------------------------ claims: normalization

test('claims: position 归一 —— 有 org 为 org·title，无 org 为 title；NFKC 全半角统一 + 去空白', () => {
  assert.equal(normalizePosition('复旦大学', '教授'), '复旦大学·教授')
  assert.equal(normalizePosition(' 复旦 大学 ', ' 教 授 '), '复旦大学·教授')
  assert.equal(normalizePosition(undefined, '教授'), '教授')
  assert.equal(normalizePosition('', '教授'), '教授')
  assert.equal(normalizePosition('复旦大学', ''), '复旦大学')
  assert.equal(normalizePosition(null as never, 'CEO'), 'CEO')
  assert.equal(normalizePosition('ＣＥＯ', 'ＯＫ'), 'CEO·OK') // 全角 → 半角
  assert.equal(normalizePosition('复旦大学', '教授'), normalizePosition('复旦大学 ', ' 教授'))

  // 归一后的 claim：position 与 normalizePosition 同源
  const cs = claimsOf('张三任复旦大学教授。')
  assert.equal(cs.length, 1)
  assert.equal(cs[0]!.position, normalizePosition(cs[0]!.org, cs[0]!.title))
  assert.equal(cs[0]!.person, normalizePerson(cs[0]!.person))

  // normalizePerson / normalizePositionText / splitPosition
  assert.equal(normalizePerson(' 欧阳 明 '), '欧阳明')
  assert.equal(normalizePositionText(' 复旦大学 · 教授 '), '复旦大学·教授')
  assert.equal(normalizePositionText('复旦大学•教授'), '复旦大学·教授')
  assert.equal(normalizePositionText('教授'), '教授')
  assert.deepEqual(splitPosition('复旦大学·教授'), { org: '复旦大学', title: '教授' })
  assert.deepEqual(splitPosition('教授'), { title: '教授' })
  assert.deepEqual(splitPosition('中国科学院·上海分院·所长'), { org: '中国科学院·上海分院', title: '所长' })

  assert.equal(claimDedupeKey({ blockId: 'ch01.b001', person: '张三', position: '复旦大学·教授' }), 'ch01.b001|张三|复旦大学·教授')
  assert.equal(claimDedupeKey({ blockId: 'ch01.b001', person: '张 三', position: '复旦大学 · 教授' }), 'ch01.b001|张三|复旦大学·教授')
})

test('claims: claimId 确定（clm-<hash8>，同内容同 id）、findClaimsByPosition 按归一 position 查', () => {
  assert.equal(claimIdOf('ch01.b001', '张三', '复旦大学·教授'), claimIdOf('ch01.b001', '张三', '复旦大学·教授'))
  assert.match(claimIdOf('ch01.b001', '张三', '复旦大学·教授'), /^clm-[0-9a-f]{8}$/)
  assert.equal(claimIdOf('ch01.b001', '张三', '复旦大学·教授').length, 12)
  assert.notEqual(claimIdOf('ch01.b001', '张三', '复旦大学·教授'), claimIdOf('ch01.b002', '张三', '复旦大学·教授'))

  const cs = extractClaims(makeBm([['张三任复旦大学教授。', '李四，北京大学校长。']]))
  assert.equal(findClaimsByPosition(cs, '复旦大学 · 教授').length, 1)
  assert.equal(findClaimsByPosition(cs, '复旦大学 · 教授')[0]!.person, '张三')
  assert.equal(findClaimsByPosition(cs, '北京大学·校长')[0]!.person, '李四')
  assert.deepEqual(findClaimsByPosition(cs, '未声明·职务'), [])
  assert.deepEqual(findClaimsByPosition(cs, ''), [])
})

// ------------------------------------------------------------ claims: LLM merge

test('claims: addClaimsFromLlm 合并 claim_suspect —— source:llm，按 blockId+person+position 去重（规则优先）', () => {
  const bm = makeBm([['张三任复旦大学教授。', '本文认为该政策效果显著。'], ['王五教授指出问题。']])
  const claims = extractClaims(bm)
  assert.equal(claims.length, 2)

  const suspects: ClaimSuspect[] = [
    // 与规则抽出重复（同 blockId+person+position）→ 丢弃
    { person: '张三', position: '复旦大学·教授', blockId: 'ch01.b001' },
    { person: '张三', position: '复旦大学·教授', blockId: 'ch01.b001', charStart: 0, charEnd: 9, asOfQuote: '张三任复旦大学教授' },
    // 新的：规则漏抽（无显式职务句式），LLM 给出位置
    { person: '李四', position: '北京大学·校长', blockId: 'ch01.b002', charStart: 0, charEnd: 7, asOfQuote: '本文认为该政策' },
    // 只有 org/title（无 position 串）→ 归一成 org·title
    { person: '王五', org: '浙江大学', title: '校长', blockId: 'ch01.b002', charStart: 0, charEnd: 4 },
    // 只给 quote（无偏移）→ 在块文本中回定位
    { person: '赵六', position: '教授', blockId: 'ch01.b002', quote: '该政策效果' },
    // 同批重复（同 blockId+person+position）→ 只进一次
    { person: '赵六', position: '教授', blockId: 'ch01.b002', charStart: 0, charEnd: 2 },
    // 缺字段 → 丢弃
    { person: '钱七', blockId: 'ch01.b002' },
    { position: '教授', blockId: 'ch01.b002' },
    { person: '孙八', position: '教授' },
    // 偏移越界 → 丢弃
    { person: '周九', position: '教授', blockId: 'ch01.b002', charStart: 0, charEnd: 9999 },
    // 不存在块且无文本可回定位 → 丢弃
    { person: '吴十', position: '教授', blockId: 'ch99.b001' },
    // quote 在块中找不到 → 丢弃
    { person: '郑十一', position: '教授', blockId: 'ch01.b002', quote: '这句话不在块里' },
  ]

  const ret = addClaimsFromLlm(claims, suspects, bm)
  assert.equal(ret, claims) // 原地追加，返回同一数组引用
  assert.equal(claims.length, 2 + 3)
  const byPerson = new Map(claims.map((c) => [c.person, c]))
  assert.equal(byPerson.get('张三')!.source, 'rule') // 规则优先，不被 llm 覆盖
  assert.equal(claims.filter((c) => c.person === '张三').length, 1)

  const li = byPerson.get('李四')!
  assert.equal(li.source, 'llm')
  assert.equal(li.position, '北京大学·校长')
  assert.equal(li.org, '北京大学')
  assert.equal(li.title, '校长')
  assert.equal(li.blockId, 'ch01.b002')
  assert.equal(li.charStart, 0)
  assert.equal(li.charEnd, 7)
  assert.equal(li.asOfQuote, '本文认为该政策')
  assert.match(li.claimId, /^clm-[0-9a-f]{8}$/)
  assert.equal(li.claimId, claimIdOf('ch01.b002', '李四', '北京大学·校长'))

  const wang = byPerson.get('王五')!
  assert.equal(wang.source, 'llm')
  assert.equal(wang.position, '浙江大学·校长')
  assert.equal(wang.org, '浙江大学')
  assert.equal(wang.title, '校长')
  assert.equal(wang.asOfQuote, '本文认为') // ch01.b002.slice(0,4)

  const zhao = byPerson.get('赵六')!
  assert.equal(zhao.source, 'llm')
  assert.equal(zhao.position, '教授')
  assert.equal(zhao.title, '教授')
  assert.equal(zhao.org, undefined)
  assert.equal(zhao.asOfQuote, '该政策效果') // 纯 quote 回定位
  assert.equal(zhao.charStart, bm.blocks[1]!.text.indexOf('该政策效果'))
  assert.equal(zhao.charEnd, zhao.charStart + 5)

  assert.equal(claims.filter((c) => c.person === '赵六').length, 1)
  for (const p of ['钱七', '孙八', '周九', '吴十', '郑十一']) assert.equal(byPerson.has(p), false, `${p} 应被丢弃`)

  // 幂等：同一批 suspects 再合并一次 → 不再新增
  addClaimsFromLlm(claims, suspects, bm)
  assert.equal(claims.length, 5)
  // 容错：非数组输入
  assert.equal(addClaimsFromLlm(claims, null).length, 5)
  assert.equal(addClaimsFromLlm(claims, undefined as never).length, 5)
  // 无 bm 时也拒绝超长区间（> 200 字的"引文"视为幻觉）
  const c2: Claim[] = []
  assert.equal(addClaimsFromLlm(c2, [{ person: '周九', position: '教授', blockId: 'ch01.b002', charStart: 0, charEnd: 9999 }]).length, 0)
})

test('claims: claimsToLedgerEntries → 可被 appendEntries 追加进 claims 分册（normalized=person 同名键，value=position 取值）', () => {
  const bm = makeBm([['张三任复旦大学教授。', '李四，北京大学校长。']])
  const claims = extractClaims(bm)
  const entries = claimsToLedgerEntries(claims, 'S2')
  assert.equal(entries.length, 2)
  for (const e of entries) {
    assert.equal(e.kind, 'mechanical')
    assert.equal(e.stage, 'S2')
    assert.match(e.claimId, /^clm-[0-9a-f]{8}$/)
    assert.ok(e.blockId && typeof e.charStart === 'number' && typeof e.charEnd === 'number')
  }
  // 跨章比对口径：normalized = person（同名键），value = position（取值）
  assert.equal(entries[0]!.normalized, '张三')
  assert.equal(entries[0]!.value, '复旦大学·教授')
  assert.equal(entries[1]!.normalized, '李四')
  assert.equal(entries[1]!.value, '北京大学·校长')
  const l = createLedger()
  assert.equal(appendEntries(l, 'S2', { claims: entries }), 2)
  assert.equal(l.claims.length, 2)
  assert.equal(l.claims[0]!.claimId, claims[0]!.claimId)
  assert.equal(l.claims[0]!.chapterId, 'ch01')
  assert.equal(l.claims[0]!.value, '复旦大学·教授')
  assert.equal(ledgerCompleteness(l).rate, 1)
  // 同 claimId 再追加 → 去重
  assert.equal(appendEntries(l, 'S4', { claims: entries }), 0)
  // 台账里能按同名键（person）找到
  assert.equal(findTerm(l, '张三', 'claims')?.claimId, claims[0]!.claimId)
})

// ------------------------------------------------------------ D2: 跨章比对取 value（claims 分册方向）

test('D2 crossChapterMismatches: claims 分册按 normalized=person / value=position 比对 —— 同人同职不同措辞 0 条，同人不同职 1 条', () => {
  // 同人同职不同措辞 → 0 条（旧实现会把 slice 原文当取值 → 误报）
  const bmSame = makeBm([['张三任复旦大学教授。'], ['张三，复旦大学教授。']])
  const cSame = extractClaims(bmSame)
  assert.equal(cSame.length, 2)
  const lSame = createLedger()
  appendEntries(lSame, 'S2', { claims: claimsToLedgerEntries(cSame, 'S2') })
  assert.deepEqual(crossChapterMismatches(lSame, bmSame), [])

  // 同人不同职 → 1 条；a/b.text 仍是 bm 原文 slice
  const bmDiff = makeBm([['张三任复旦大学教授。'], ['张三任北京大学教授。']])
  const cDiff = extractClaims(bmDiff)
  assert.equal(cDiff.length, 2)
  const lDiff = createLedger()
  appendEntries(lDiff, 'S2', { claims: claimsToLedgerEntries(cDiff, 'S2') })
  const mm = crossChapterMismatches(lDiff, bmDiff)
  assert.equal(mm.length, 1)
  assert.equal(mm[0]!.term, '张三')
  assert.equal(mm[0]!.kind, 'mechanical')
  assert.equal(mm[0]!.book, 'claims')
  assert.equal(mm[0]!.a.chapterId, 'ch01')
  assert.equal(mm[0]!.b.chapterId, 'ch02')
  // a/b.text 是 bm 块原文 slice（不是 value）
  assert.equal(bmDiff.blocks[0]!.text.slice(mm[0]!.a.charStart, mm[0]!.a.charEnd), mm[0]!.a.text)
  assert.equal(bmDiff.blocks[1]!.text.slice(mm[0]!.b.charStart, mm[0]!.b.charEnd), mm[0]!.b.text)
  assert.equal(mm[0]!.a.text, '张三任复旦大学教授')
  assert.equal(mm[0]!.b.text, '张三任北京大学教授')

  // 同一人同章出现两次、措辞不同但职务相同 → 0 条（取值相同）
  const bmSameCh = makeBm([['张三任复旦大学教授。', '张三，复旦大学教授。'], ['张三（复旦大学教授）指出。']])
  const cSameCh = extractClaims(bmSameCh)
  const lSameCh = createLedger()
  appendEntries(lSameCh, 'S2', { claims: claimsToLedgerEntries(cSameCh, 'S2') })
  assert.deepEqual(crossChapterMismatches(lSameCh, bmSameCh), [])
})

test('D2 crossChapterMismatches: 取值比对忽略空白 —— 「3 页」vs「3页」不误报；「3 页」vs「5 页」仍报', () => {
  // value 缺省（退回 slice）：ch01 slice='3 页'、ch02 slice='3页' → 去空白后同值 → 0 条
  const bm = makeBm([['见第 3 页。'], ['见第3页。']])
  const l = createLedger()
  appendEntries(l, 'S2', {
    terms: [
      { claimId: 'q-1', kind: 'mechanical', text: 'x', normalized: '页码', blockId: 'ch01.b001', charStart: 3, charEnd: 6 },
      { claimId: 'q-2', kind: 'mechanical', text: 'y', normalized: '页码', blockId: 'ch02.b001', charStart: 2, charEnd: 4 },
    ],
  })
  assert.deepEqual(crossChapterMismatches(l, bm), [])

  // 同样两条（ch02 的文本换成「见第 5 页。」），value 显式不同 → 1 条
  const bm5 = makeBm([['见第 3 页。'], ['见第 5 页。']])
  const lv = createLedger()
  appendEntries(lv, 'S2', {
    terms: [
      { claimId: 'v-1', kind: 'mechanical', text: 'x', normalized: '页码', value: '3 页', blockId: 'ch01.b001', charStart: 3, charEnd: 6 },
      { claimId: 'v-2', kind: 'mechanical', text: 'y', normalized: '页码', value: '5 页', blockId: 'ch02.b001', charStart: 3, charEnd: 6 },
    ],
  })
  const mm = crossChapterMismatches(lv, bm5)
  assert.equal(mm.length, 1)
  // a/b.text 仍是 bm 原文 slice（不是 value）
  assert.equal(mm[0]!.a.text, '3 页')
  assert.equal(mm[0]!.b.text, '5 页')

  // value 仅空格差（「3 页」vs「3页」）→ 0 条
  const lv2 = createLedger()
  appendEntries(lv2, 'S2', {
    terms: [
      { claimId: 'v-1', kind: 'mechanical', text: 'x', normalized: '页码', value: '3 页', blockId: 'ch01.b001', charStart: 3, charEnd: 6 },
      { claimId: 'v-2', kind: 'mechanical', text: 'y', normalized: '页码', value: '3页', blockId: 'ch02.b001', charStart: 2, charEnd: 4 },
    ],
  })
  assert.deepEqual(crossChapterMismatches(lv2, bm), [])
})


// ============================================================ review round 2 (D1–D11) regression tests

test('D1 position 不被连接/修饰词污染：现任/现为/曾任/系/著名 等前缀被消费（6 句全断言 position===复旦大学·教授）', () => {
  const sentences = [
    '张三，现任复旦大学教授。',
    '张三，现为复旦大学教授。',
    '张三，曾任复旦大学教授。',
    '张三，系复旦大学教授。',
    '张三（现任复旦大学教授）指出。',
    '张三，著名复旦大学教授。',
  ]
  for (const text of sentences) {
    const cs = claimsOf(text)
    assert.equal(cs.length, 1, `应命中 1 条：${text} → ${JSON.stringify(cs.map((c) => c.position))}`)
    assert.equal(cs[0]!.person, '张三', text)
    assert.equal(cs[0]!.position, '复旦大学·教授', text)
    assert.equal(cs[0]!.org, '复旦大学', text)
    assert.equal(cs[0]!.title, '教授', text)
    // asOfQuote 仍是块原文 slice
    assert.equal(text.slice(cs[0]!.charStart, cs[0]!.charEnd), cs[0]!.asOfQuote)
  }
  // 更多修饰词：资深 / 原 / 前 / 时任 / 兼职 / 特聘
  for (const text of [
    '张三，资深复旦大学教授。',
    '张三，原复旦大学教授。',
    '张三，前复旦大学教授。',
    '张三，时任复旦大学教授。',
    '张三，兼职复旦大学教授。',
    '张三，特聘复旦大学教授。',
  ]) {
    const cs = claimsOf(text)
    assert.equal(cs.length, 1, text)
    assert.equal(cs[0]!.position, '复旦大学·教授', text)
  }
  // 连接词不会把「现任」带进 org（直接检查 org 字段）
  for (const text of ['张三，现任复旦大学教授。', '张三，著名复旦大学教授。', '张三，曾任复旦大学教授。']) {
    const c = claimsOf(text)[0]!
    assert.equal(c.position.includes('现任'), false)
    assert.equal(c.position.includes('著名'), false)
  }
  // 连接词剥离不能吃掉机构名首字（前沿 / 现代 / 系统 / 原子…）
  for (const [text, org] of [
    ['张三，前沿交叉研究院教授。', '前沿交叉研究院'],
    ['张三，现代文学研究所研究员。', '现代文学研究所'],
    ['张三，系统工程研究所所长。', '系统工程研究所'],
    ['张三，原子能科学研究院研究员。', '原子能科学研究院'],
  ] as const) {
    const c = claimsOf(text)[0]!
    assert.equal(c.org, org, text)
    assert.equal(c.position, `${org}·${c.title}`, text)
  }
})

test('D3 P5-TITLE 不把机构词/普通词当人名：高校/高教社/高级/各高校 … 全部不抽', () => {
  const bad = [
    '高校校长出席会议。',
    '各高校校长出席会议。',
    '高教社社长李明发表讲话。',
    '公司聘任高级顾问三名。',
    '他担任高级顾问。',
    '该院院长出席会议。',
    '本校校长主持会议。',
    '全国高校书记参加会议。',
    '各位教授参加会议。',
    '大学教授们发表了意见。',
    '大学校长发表讲话。',
    '学院院长致辞。',
    '公司总经理发言。',
    '协会理事长致辞。',
  ]
  for (const text of bad) {
    assert.deepEqual(extractClaims(makeBm([[text]])), [], `不应抽取：${text}`)
  }
  // 这些句子里的职务词本身就是普通名词，不该被当成人名
  assert.deepEqual(claimsOf('高校校长出席会议。').map((c) => c.person), [])
})

test('D5 常用名字用字不再被整批封杀：张为民 / 李在明 / 张和平 / 陈日新 / 王和平 等都能抽', () => {
  const cases: [string, string, string][] = [
    ['张为民任复旦大学教授。', '张为民', '复旦大学·教授'],
    ['李在明任北京大学校长。', '李在明', '北京大学·校长'],
    ['张和平，复旦大学教授。', '张和平', '复旦大学·教授'],
    ['陈日新任浙江大学校长。', '陈日新', '浙江大学·校长'],
    ['王和平教授担任复旦大学校长。', '王和平', '复旦大学·校长'],
    ['张为民，复旦大学教授。', '张为民', '复旦大学·教授'],
    ['李在华教授指出问题。', '李在华', '教授'],
    ['王建民任中国科学院研究员。', '王建民', '中国科学院·研究员'],
    ['赵明为任复旦大学教授。', '赵明为', '复旦大学·教授'],
    ['陈日，复旦大学教授。', '陈日', '复旦大学·教授'],
  ]
  for (const [text, person, position] of cases) {
    const cs = claimsOf(text)
    assert.equal(cs.length, 1, `${text} → ${JSON.stringify(cs.map((c) => c.person + '|' + c.position))}`)
    assert.equal(cs[0]!.person, person, text)
    assert.equal(cs[0]!.position, position, text)
  }
  // 回拨仍有效：欧阳明副教授现任… → 欧阳明 + 中国科学院·院士（不能吃成 欧阳明副）
  const cs = claimsOf('欧阳明副教授现任中国科学院院士。')
  assert.equal(cs[0]!.person, '欧阳明')
  assert.equal(cs[0]!.position, '中国科学院·院士')
  // 王五教授担任浙江大学校长 → 不能吃成 王五教 + 授…
  const cs2 = claimsOf('王五教授担任浙江大学校长。')
  assert.equal(cs2[0]!.person, '王五')
  assert.equal(cs2[0]!.position, '浙江大学·校长')
})

test('D6 作者简介变体：性别/民族/生日/学位/头衔插叙（≤3 逗号短语）+ 博导 + 括号内并列', () => {
  const cases: [string, string, string][] = [
    ['张三，男，1960年2月生，复旦大学教授。', '张三', '复旦大学·教授'],
    ['张三，男，汉族，1960年生，复旦大学教授。', '张三', '复旦大学·教授'],
    ['张三，博士，复旦大学教授。', '张三', '复旦大学·教授'],
    ['张三，国家杰出青年基金获得者，复旦大学教授。', '张三', '复旦大学·教授'],
    ['张三（复旦大学教授，博导）指出。', '张三', '复旦大学·教授'],
    ['张三，男，1960年生，复旦大学教授，博士生导师。', '张三', '复旦大学·教授'],
    ['张三（复旦大学教授、博士生导师）指出。', '张三', '复旦大学·教授'],
    ['张三，男，1960年生，复旦大学教授、博士生导师。', '张三', '复旦大学·教授'],
  ]
  for (const [text, person, position] of cases) {
    const cs = claimsOf(text)
    assert.equal(cs.length, 1, `${text} → ${JSON.stringify(cs.map((c) => c.person + '|' + c.position))}`)
    assert.equal(cs[0]!.person, person, text)
    assert.equal(cs[0]!.position, position, text)
    // asOfQuote 与原文字节一一对应
    assert.equal(text.slice(cs[0]!.charStart, cs[0]!.charEnd), cs[0]!.asOfQuote)
  }
  // 博导 / 博士生导师 进入 TITLE 词表（无机构 → position=title）
  const bt = claimsOf('李四，博导。')
  // 「李四，博导」：博导作为 title 命中 → position='博导'
  assert.equal(bt.length, 1)
  assert.equal(bt[0]!.position, '博导')
  const bds = claimsOf('王五教授是博士生导师。')
  assert.equal(bds[0]!.person, '王五')
  // 「、博士生导师」并列时 asOfQuote 覆盖整个并列（不截断）
  const cs = claimsOf('张三（复旦大学教授、博士生导师）指出。')
  assert.equal(cs[0]!.asOfQuote, '张三（复旦大学教授、博士生导师）')
  // 简介插叙不超过 3 个短语：4 个逗号短语不抽（避免无限回溯）
  assert.deepEqual(claimsOf('张三，男，汉族，1960年生，博士，复旦大学教授。'), [])
})

test('D7 addClaimsFromLlm：无 bm 且无 quote → 丢弃（不产出空 asOfQuote）；偏移只给一半 → 显式拒绝', () => {
  // 无 bm、无 quote → 丢弃（旧实现会产出 asOfQuote='' 的 Claim）
  const c0: Claim[] = []
  addClaimsFromLlm(c0, [{ person: '张三', position: '复旦大学·教授', blockId: 'ch01.b001', charStart: 0, charEnd: 9 }])
  assert.equal(c0.length, 0)
  // 无 bm 但给了非空 asOfQuote + 完整偏移 → 接受，asOfQuote 非空
  const c1: Claim[] = []
  addClaimsFromLlm(c1, [{ person: '张三', position: '复旦大学·教授', blockId: 'ch01.b001', charStart: 0, charEnd: 9, asOfQuote: '张三任复旦大学教授' }])
  assert.equal(c1.length, 1)
  assert.equal(c1[0]!.asOfQuote, '张三任复旦大学教授')
  // 只给一半偏移（有 charStart 无 charEnd）→ 显式拒绝（即便有 quote 也不走回定位）
  const bm = makeBm([['张三任复旦大学教授。']])
  const c2: Claim[] = []
  addClaimsFromLlm(c2, [
    { person: '张三', position: '复旦大学·教授', blockId: 'ch01.b001', charStart: 0, quote: '张三任复旦大学教授' },
    { person: '李四', position: '北京大学·校长', blockId: 'ch01.b001', charEnd: 9, quote: '张三任复旦大学教授' },
  ], bm)
  assert.equal(c2.length, 0)
  // 无 bm + 只给 quote（无偏移）→ 无处回定位 → 丢弃
  const c3: Claim[] = []
  addClaimsFromLlm(c3, [{ person: '张三', position: '复旦大学·教授', blockId: 'ch01.b001', quote: '张三任复旦大学教授' }])
  assert.equal(c3.length, 0)
  // 链接检查：addClaimsFromLlm → claimsToLedgerEntries → appendEntries 不炸（旧实现会 LEDGER_ENTRY_INVALID）
  const c4: Claim[] = []
  addClaimsFromLlm(c4, [{ person: '张三', position: '复旦大学·教授', blockId: 'ch01.b001', charStart: 0, charEnd: 9, asOfQuote: '张三任复旦大学教授' }])
  const l = createLedger()
  assert.equal(appendEntries(l, 'S2', { claims: claimsToLedgerEntries(c4, 'S2') }), 1)
  assert.equal(ledgerCompleteness(l).rate, 1)
  // 有 bm、无偏移、有 quote → 回定位成功
  const c5: Claim[] = []
  addClaimsFromLlm(c5, [{ person: '张三', position: '复旦大学·教授', blockId: 'ch01.b001', quote: '张三任复旦大学教授' }], bm)
  assert.equal(c5.length, 1)
  assert.equal(c5[0]!.charStart, 0)
  assert.equal(c5[0]!.charEnd, 9)
  assert.equal(c5[0]!.asOfQuote, '张三任复旦大学教授')
})

test('D8 全角职务词 / 全角姓名：先 NFKC 再匹配，offset 映射回原文（asOfQuote 仍是原文 slice）', () => {
  const cs = claimsOf('张三任ＣＥＯ。')
  assert.equal(cs.length, 1)
  assert.equal(cs[0]!.person, '张三')
  assert.equal(cs[0]!.position, 'CEO') // 规范化大小写
  assert.equal(cs[0]!.asOfQuote, '张三任ＣＥＯ') // 原文 slice（不是 NFKC 文本）
  assert.equal('张三任ＣＥＯ。'.slice(cs[0]!.charStart, cs[0]!.charEnd), '张三任ＣＥＯ')
  // 全角机构 + 全角职务
  const cs2 = claimsOf('张三任复旦大学ＣＥＯ。')
  assert.equal(cs2[0]!.position, '复旦大学·CEO')
  assert.equal(cs2[0]!.asOfQuote, '张三任复旦大学ＣＥＯ')
  // 小写 ｃｅｏ 也归一成 CEO（i 旗 + 规范大小写）
  const cs3 = claimsOf('张三任ｃｅｏ。')
  assert.equal(cs3[0]!.position, 'CEO')
  // 全角姓名：ＮＦＫＣ → 张三
  const cs4 = claimsOf('张三任复旦大学教授。')
  assert.equal(cs4[0]!.person, '张三')
})

test('D4 appendEntriesDetailed 三本一起先校验后写入：terms 合法 + claims 非法 → 抛错且三本长度都不变', () => {
  const l = createLedger()
  appendEntries(l, 'S2', {
    terms: [entry('t-1', '已有术语', { blockId: 'ch01.b001', charStart: 0, charEnd: 4 })],
    claims: [entry('c-1', '已有论断', { blockId: 'ch01.b001', charStart: 0, charEnd: 4 })],
  })
  const before = JSON.stringify(l)
  assert.throws(
    () => appendEntriesDetailed(l, 'S4', {
      terms: [entry('t-2', '合法新术语', { blockId: 'ch02.b001', charStart: 0, charEnd: 4 })],
      claims: [entry('c-2', '缺区块锚点', { charStart: 0, charEnd: 4 })], // 缺 blockId → 非法
      crossRefs: [entry('x-1', '合法新引用', { blockId: 'ch02.b002', charStart: 0, charEnd: 4 })],
    }),
    (e: unknown) => e instanceof BrError && e.code === 'LEDGER_ENTRY_INVALID',
  )
  assert.equal(l.terms.length, 1, 'terms 不得被脏写')
  assert.equal(l.claims.length, 1, 'claims 不得被脏写')
  assert.equal(l.crossRefs.length, 0, 'crossRefs 不得被脏写')
  assert.equal(JSON.stringify(l), before, '整个 ledger 不得被脏写')
  // 跨册：crossRefs 非法也要拒绝 terms / claims 的合法条目
  assert.throws(
    () => appendEntriesDetailed(l, 'S4', {
      terms: [entry('t-3', '合法', { blockId: 'ch02.b001', charStart: 0, charEnd: 4 })],
      crossRefs: [entry('x-bad', '非法区间', { blockId: 'ch02.b002', charStart: 5, charEnd: 2 })],
    }),
    (e: unknown) => e instanceof BrError && e.code === 'LEDGER_ENTRY_INVALID',
  )
  assert.equal(JSON.stringify(l), before)
  // 都合法时才能整批写入
  const r = appendEntriesDetailed(l, 'S4', {
    terms: [entry('t-4', '合法', { blockId: 'ch02.b001', charStart: 0, charEnd: 4 })],
    claims: [entry('c-4', '合法', { blockId: 'ch02.b001', charStart: 0, charEnd: 4 })],
    crossRefs: [entry('x-4', '合法', { blockId: 'ch02.b002', charStart: 0, charEnd: 4 })],
  })
  assert.equal(r.added, 3)
  assert.deepEqual(r.byBook, { terms: 1, claims: 1, crossRefs: 1 })
})

test('D9 saveLedger 按 claimId 去重（保留首次）：手工重复 ledger 落盘 1 条，save→load 往返等价', () => {
  const dir = tmpDir('br-ledger-dedupe-')
  try {
    const l = createLedger()
    l.terms.push(
      { claimId: 't-1', kind: 'mechanical', stage: 'S2', text: '首次' },
      { claimId: 't-1', kind: 'mechanical', stage: 'S4', text: '第二次' },
      { claimId: 't-2', kind: 'mechanical', stage: 'S2', text: '另一条' },
    )
    const paths = saveLedger(dir, l)
    const onDisk = JSON.parse(readFileSync(paths.terms!, 'utf8')) as LedgerEntry[]
    assert.equal(onDisk.length, 2)
    assert.equal(onDisk[0]!.text, '首次')
    assert.equal(onDisk[0]!.stage, 'S2')
    assert.equal(onDisk[1]!.claimId, 't-2')
    // 往返等价：load 回来的就是落盘的
    const back = loadLedger(dir)
    assert.equal(back.terms.length, 2)
    assert.deepEqual(back, { terms: onDisk, claims: [], crossRefs: [] })
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('D11 orderLedgerEntry / appendEntries 保留未知字段（不静默丢弃）', () => {
  const extra = { confidence: 0.9, source: 'llm', nested: { a: 1, b: [1, 2] } }
  const ordered = orderLedgerEntry({ claimId: 'a', kind: 'mechanical', stage: 'S2', text: 't', ...extra } as unknown as LedgerEntry)
  assert.equal((ordered as unknown as Record<string, unknown>).confidence, 0.9)
  assert.equal((ordered as unknown as Record<string, unknown>).source, 'llm')
  assert.deepEqual((ordered as unknown as Record<string, unknown>).nested, { a: 1, b: [1, 2] })
  // 键序：已知字段在前，额外字段在后（字典序）
  const keys = Object.keys(ordered)
  assert.deepEqual(keys.slice(0, 4), ['claimId', 'kind', 'stage', 'text'])
  const extraKeys = keys.filter((k) => !['claimId', 'kind', 'stage', 'text', 'normalized', 'value', 'blockId', 'charStart', 'charEnd', 'chapterId', 'note', 'occurrences'].includes(k))
  assert.deepEqual(extraKeys, [...extraKeys].sort())

  // appendEntries 保留未知字段
  const l = createLedger()
  appendEntries(l, 'S2', { terms: [{ claimId: 't-1', kind: 'mechanical', text: 't', ...extra } as unknown as LedgerEntryInput] })
  const got = l.terms[0] as unknown as Record<string, unknown>
  assert.equal(got.confidence, 0.9)
  assert.equal(got.source, 'llm')
  assert.deepEqual(got.nested, { a: 1, b: [1, 2] })
  assert.equal(got.stage, 'S2')

  // save → load 仍然保留未知字段
  const dir = tmpDir('br-ledger-extra-')
  try {
    saveLedger(dir, l)
    const back = loadLedger(dir)
    const b = back.terms[0] as unknown as Record<string, unknown>
    assert.equal(b.confidence, 0.9)
    assert.deepEqual(b.nested, { a: 1, b: [1, 2] })
    // 未知字段也保留在 ledgerCompleteness 检查中不报错
    assert.equal(ledgerCompleteness(back).rate, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})


// ============================================================ review round 3 (D1 regression + D1b/D2/D3/D4)

test('D1 回归：2 字人名后的任职动词不被吃进 person（无逗号、无 pretitle）', () => {
  // 这些句子都是「两字人名 + 动词 + 机构 + 职务」，没有逗号也没有 pretitle 掩盖
  const cases: [string, string, string][] = [
    ['张三现任复旦大学教授。', '张三', '复旦大学·教授'],
    ['张三曾任复旦大学校长。', '张三', '复旦大学·校长'],
    ['张三兼任浙江大学副校长。', '张三', '浙江大学·副校长'],
    ['张三担任复旦大学教授。', '张三', '复旦大学·教授'],
    ['张三出任复旦大学校长。', '张三', '复旦大学·校长'],
    ['张三受聘为复旦大学教授。', '张三', '复旦大学·教授'],
    ['张三获聘为北京大学教授。', '张三', '北京大学·教授'],
    ['张三被聘为北京大学教授。', '张三', '北京大学·教授'],
    ['张三聘为复旦大学教授。', '张三', '复旦大学·教授'],
    ['欧阳明现任中国科学院院士。', '欧阳明', '中国科学院·院士'],
    ['李白任复旦大学教授。', '李白', '复旦大学·教授'],
    ['李四任浙江大学校长。', '李四', '浙江大学·校长'],
    ['王五兼任复旦大学校长。', '王五', '复旦大学·校长'],
  ]
  for (const [text, person, position] of cases) {
    const cs = claimsOf(text)
    assert.equal(cs.length, 1, `${text} → ${JSON.stringify(cs.map((c) => c.person + '|' + c.position))}`)
    assert.equal(cs[0]!.person, person, text)
    assert.equal(cs[0]!.position, position, text)
    // asOfQuote 从人名开头起（不吞动词）
    assert.ok(cs[0]!.asOfQuote.startsWith(person), `${text} → ${cs[0]!.asOfQuote}`)
    assert.equal(text.slice(cs[0]!.charStart, cs[0]!.charEnd), cs[0]!.asOfQuote)
  }
  // 带 pretitle / 称谓 / 副词的既有正例不受影响
  assert.equal(claimsOf('欧阳明副教授现任中国科学院院士。')[0]!.person, '欧阳明')
  assert.equal(claimsOf('王五教授担任浙江大学校长。')[0]!.person, '王五')
  assert.equal(claimsOf('张三同志任复旦大学教授。')[0]!.person, '张三')
  assert.equal(claimsOf('李明先后任复旦大学教授。')[0]!.person, '李明')
  assert.equal(claimsOf('王芳博士现任中国科学院研究员。')[0]!.person, '王芳')
})

test('D1b 人名末字不可是 等/副/总/编 等职衔缩写字：王副校长 / 朱总经理 / 李总编辑 / 张三等教授 不抽', () => {
  const bad = [
    '王副校长讲话。',
    '朱总经理讲话。',
    '李总编辑讲话。',
    '马总经理表示。',
    '张三等教授出席会议。',
    '张三等任复旦大学教授。',
    '赵副院长发言。',
    '钱副书记讲话。',
    '孙副主任表示。',
    '周副教授指出。',
    '刘副研究员讲话。',
    '吴副总编辑发言。',
    '郑总工程师讲话。',
    '冯秘书长发言。',
    '陈理事长讲话。',
  ]
  for (const text of bad) {
    assert.deepEqual(extractClaims(makeBm([[text]])), [], `不应抽取：${text}`)
  }
  // 对照：正常人名 + 职务仍要命中
  const ok = claimsOf('张三教授指出问题。')
  assert.equal(ok.length, 1)
  assert.equal(ok[0]!.person, '张三')
  assert.equal(ok[0]!.position, '教授')
  const ok2 = claimsOf('李四校长讲话。')
  assert.equal(ok2.length, 1)
  assert.equal(ok2[0]!.person, '李四')
})

test('D2 连接词剥离不吃机构名首字：青年政治学院 / 青年文摘杂志社 / 青年报社 / 前海研究院 / 原道研究院 / 知名广告公司', () => {
  const cases: [string, string][] = [
    ['张三，青年政治学院教授。', '青年政治学院·教授'],
    ['张三，青年文摘杂志社总编辑。', '青年文摘杂志社·总编辑'],
    ['张三，青年报社社长。', '青年报社·社长'],
    ['张三，前海研究院研究员。', '前海研究院·研究员'],
    ['张三，前锋研究院研究员。', '前锋研究院·研究员'],
    ['张三，原道研究院研究员。', '原道研究院·研究员'],
    ['张三，原著研究院研究员。', '原著研究院·研究员'],
    ['张三，资深复旦大学教授。', '复旦大学·教授'],
    ['张三，兼职复旦大学教授。', '复旦大学·教授'],
    ['张三，特聘复旦大学教授。', '复旦大学·教授'],
    ['张三，全职复旦大学教授。', '复旦大学·教授'],
    ['张三，著名复旦大学教授。', '复旦大学·教授'],
  ]
  for (const [text, position] of cases) {
    const cs = claimsOf(text)
    assert.equal(cs.length, 1, text)
    assert.equal(cs[0]!.position, position, `${text} → ${cs[0]!.position}`)
  }
  // 单字连接词 guard：该院/该校不剥（指示代词开头不是机构名 → 该命中作废）
  assert.deepEqual(claimsOf('张三，该院教授。'), [])
  assert.deepEqual(claimsOf('张三，该校校长。'), [])
})

test('D4 连接词「曾为/历任/时为/此前为/身为」不再进 org，也不造成假跨章不一致', () => {
  const forms = ['曾为', '历任', '时为', '此前为', '身为', '先后为', '目前为', '现任', '曾任', '兼任', '出任', '担任', '受聘为', '获聘为', '被聘为', '聘为']
  for (const f of forms) {
    const cs = claimsOf(`张三，${f}复旦大学教授。`)
    assert.equal(cs.length, 1, `张三，${f}复旦大学教授。`)
    assert.equal(cs[0]!.position, '复旦大学·教授', f)
    assert.equal(cs[0]!.org, '复旦大学', f)
  }
  // 跨章：ch01「张三，曾为复旦大学教授。」+ ch02「张三，复旦大学教授。」→ 0 条（normalized=person 相同，value=position 相同）
  const bm = makeBm([['张三，曾为复旦大学教授。'], ['张三，复旦大学教授。']])
  const cs = extractClaims(bm)
  assert.equal(cs.length, 2)
  assert.equal(cs[0]!.position, cs[1]!.position)
  const l = createLedger()
  appendEntries(l, 'S2', { claims: claimsToLedgerEntries(cs, 'S2') })
  assert.deepEqual(crossChapterMismatches(l, bm), [])
})

test('D3 P5 纯职称 claim（无 org）不参与跨章取值比对：P5×P2 不误报；两条都带 org 不同才报', () => {
  // ch01: 张三教授指出…（P5 无 org）; ch02: 张三，复旦大学教授。（P2 有 org）→ 0 条
  const bm = makeBm([['张三教授指出，该问题值得研究。'], ['张三，复旦大学教授。']])
  const cs = extractClaims(bm)
  assert.equal(cs.length, 2)
  assert.equal(cs[0]!.org, undefined) // P5 无 org
  assert.equal(cs[1]!.org, '复旦大学')
  const entries = claimsToLedgerEntries(cs, 'S2')
  assert.equal(entries[0]!.value, undefined) // P5 不写 value
  assert.equal(entries[1]!.value, '复旦大学·教授')
  const l = createLedger()
  appendEntries(l, 'S2', { claims: entries })
  assert.deepEqual(crossChapterMismatches(l, bm), [])

  // 反向顺序也一样
  const bmRev = makeBm([['张三，复旦大学教授。'], ['张三教授指出。']])
  const csRev = extractClaims(bmRev)
  const lRev = createLedger()
  appendEntries(lRev, 'S2', { claims: claimsToLedgerEntries(csRev, 'S2') })
  assert.deepEqual(crossChapterMismatches(lRev, bmRev), [])

  // 两条都是 P5（都无 value）→ 不比
  const bmP5 = makeBm([['张三教授指出。'], ['张三教授表示。']])
  const lP5 = createLedger()
  appendEntries(lP5, 'S2', { claims: claimsToLedgerEntries(extractClaims(bmP5), 'S2') })
  assert.deepEqual(crossChapterMismatches(lP5, bmP5), [])

  // 两条都带 org 且不同 → 仍然报 1 条（a/b 原文仍是 slice）
  const bmDiff = makeBm([['张三，复旦大学教授。'], ['张三，北京大学教授。']])
  const lDiff = createLedger()
  appendEntries(lDiff, 'S2', { claims: claimsToLedgerEntries(extractClaims(bmDiff), 'S2') })
  const mm = crossChapterMismatches(lDiff, bmDiff)
  assert.equal(mm.length, 1)
  assert.equal(mm[0]!.term, '张三')
  assert.equal(mm[0]!.a.text, '张三，复旦大学教授')
  assert.equal(mm[0]!.b.text, '张三，北京大学教授')

  // 混合：ch01 P5（无 value）不参与；ch02 与 ch03 都是 P2 且不同 → 只出 ch02↔ch03 一对
  const bmMix = makeBm([['张三教授指出。'], ['张三，复旦大学教授。'], ['张三，北京大学教授。']])
  const lMix = createLedger()
  appendEntries(lMix, 'S2', { claims: claimsToLedgerEntries(extractClaims(bmMix), 'S2') })
  const mmMix = crossChapterMismatches(lMix, bmMix)
  assert.equal(mmMix.length, 1)
  assert.equal(mmMix[0]!.a.chapterId, 'ch02')
  assert.equal(mmMix[0]!.b.chapterId, 'ch03')
})


// ============================================================ review round 4 (R1 / R2 / R3 + 某大学)

test('R1 回归：姓+任 的真名不被封杀（动词回拨只对 ≥3 字人名生效，2 字名 李现 保留）', () => {
  const cases: [string, string, string][] = [
    ['王任教授指出。', '王任', '教授'],
    ['王任，复旦大学教授。', '王任', '复旦大学·教授'],
    ['王任重教授指出。', '王任重', '教授'],
    ['王任重同志任复旦大学教授。', '王任重', '复旦大学·教授'],
    ['张任民教授指出。', '张任民', '教授'],
    ['李任之任北京大学教授。', '李任之', '北京大学·教授'],
    ['陈任远，复旦大学教授。', '陈任远', '复旦大学·教授'],
    ['李现任复旦大学教授。', '李现', '复旦大学·教授'],
  ]
  for (const [text, person, position] of cases) {
    const cs = claimsOf(text)
    assert.equal(cs.length, 1, `${text} → ${JSON.stringify(cs.map((c) => c.person + '|' + c.position))}`)
    assert.equal(cs[0]!.person, person, text)
    assert.equal(cs[0]!.position, position, text)
    assert.equal(text.slice(cs[0]!.charStart, cs[0]!.charEnd), cs[0]!.asOfQuote)
  }
  // 动词回拨仍正确：三字人名 + 动词不被吃进 person
  const more: [string, string, string][] = [
    ['张三任复旦大学教授。', '张三', '复旦大学·教授'],
    ['任正非任华为公司总裁。', '任正非', '华为公司·总裁'],
    ['张三现任复旦大学教授。', '张三', '复旦大学·教授'],
    ['张三曾任复旦大学校长。', '张三', '复旦大学·校长'],
    ['张三兼任浙江大学副校长。', '张三', '浙江大学·副校长'],
    ['张三担任复旦大学教授。', '张三', '复旦大学·教授'],
    ['张三出任复旦大学校长。', '张三', '复旦大学·校长'],
    ['张三受聘为复旦大学教授。', '张三', '复旦大学·教授'],
    ['张三获聘为北京大学教授。', '张三', '北京大学·教授'],
    ['欧阳明现任中国科学院院士。', '欧阳明', '中国科学院·院士'],
  ]
  for (const [text, person, position] of more) {
    const cs = claimsOf(text)
    assert.equal(cs.length, 1, text)
    assert.equal(cs[0]!.person, person, text)
    assert.equal(cs[0]!.position, position, text)
  }
  // D1b 仍生效：职衔缩写字不能当人名末字
  for (const t of ['王副校长讲话。', '朱总经理讲话。', '李总编辑讲话。', '张三等教授出席会议。', '张三等任复旦大学教授。']) {
    assert.deepEqual(extractClaims(makeBm([[t]])), [], t)
  }
})

test('R2 回归：著名/资深/知名 + 3–4 字短机构剥得动（新华社/社科院/中科院），青年/前海 不剥', () => {
  const cases: [string, string, string][] = [
    ['张三，著名新华社教授。', '张三', '新华社·教授'],
    ['张三，资深社科院研究员。', '张三', '社科院·研究员'],
    ['张三，著名中科院研究员。', '张三', '中科院·研究员'],
    ['张三，知名复旦大学教授。', '张三', '复旦大学·教授'],
    ['张三，著名新华社社长。', '张三', '新华社·社长'],
    ['张三，新华社教授。', '张三', '新华社·教授'],
    ['张三，青年政治学院教授。', '张三', '青年政治学院·教授'],
    ['张三，青年文摘杂志社总编辑。', '张三', '青年文摘杂志社·总编辑'],
    ['张三，前海研究院研究员。', '张三', '前海研究院·研究员'],
    ['张三，前海研究院研究员。', '张三', '前海研究院·研究员'],
    ['张三，青年复旦大学教授。', '张三', '青年复旦大学·教授'],
    ['张三，知名广告公司总经理。', '张三', '广告公司·总经理'],
    ['张三，资深复旦大学教授。', '张三', '复旦大学·教授'],
    ['张三，特聘复旦大学教授。', '张三', '复旦大学·教授'],
    ['张三，兼职复旦大学教授。', '张三', '复旦大学·教授'],
    ['张三，全职复旦大学教授。', '张三', '复旦大学·教授'],
    ['张三，著名复旦大学教授。', '张三', '复旦大学·教授'],
  ]
  for (const [text, person, position] of cases) {
    const cs = claimsOf(text)
    assert.equal(cs.length, 1, text)
    assert.equal(cs[0]!.person, person, text)
    assert.equal(cs[0]!.position, position, `${text} → ${cs[0]!.position}`)
  }
  // 跨章：ch01「张三，著名新华社教授。」vs ch02「张三，新华社教授。」→ 0 条（同人同职，修饰词不进 org）
  const bm = makeBm([['张三，著名新华社教授。'], ['张三，新华社教授。']])
  const cs = extractClaims(bm)
  assert.equal(cs.length, 2)
  assert.equal(cs[0]!.position, cs[1]!.position)
  const l = createLedger()
  appendEntries(l, 'S2', { claims: claimsToLedgerEntries(cs, 'S2') })
  assert.deepEqual(crossChapterMismatches(l, bm), [])
})

test('R3 回归：P5 纯职称（无 org）不参与跨章比对，其余无 org 声明照常比 value；terms 本混 value/slice 仍可比', () => {
  // ① ch01「张三，教授，博士生导师。」(P2 无 org) vs ch02「张三教授在报告中指出。」(P5) → 0 条
  const bm1 = makeBm([['张三，教授，博士生导师。'], ['张三教授在报告中指出。']])
  const cs1 = extractClaims(bm1)
  assert.equal(cs1.length, 2)
  assert.equal(cs1[0]!.pattern, 'P2-COMMA')
  assert.equal(cs1[0]!.org, undefined)
  assert.equal(cs1[1]!.pattern, 'P5-TITLE')
  const e1 = claimsToLedgerEntries(cs1, 'S2')
  assert.equal(e1[0]!.value, '教授') // 无 org 的 P2 仍写 value
  assert.equal(e1[0]!.noCrossChapter, undefined)
  assert.equal(e1[1]!.value, undefined) // P5 纯职称不写 value
  assert.equal(e1[1]!.noCrossChapter, true)
  const l1 = createLedger()
  appendEntries(l1, 'S2', { claims: e1 })
  assert.deepEqual(crossChapterMismatches(l1, bm1), [])

  // ② ch01「张三教授指出。」(P5) + ch02「张三研究员表示。」(P5) + ch03「张三，复旦大学教授。」(P2)
  //    分桶比对：P5 纯职称称谓自成一桶（只在 P5 之间互比）→ 张三教授 vs 张三研究员 报 1 条；
  //    P2（带机构）单独成桶只有 1 个章代表 → 不参与；P5×P2 不互比（D3 口径）。
  const bm2 = makeBm([['张三教授指出。'], ['张三研究员表示。'], ['张三，复旦大学教授。']])
  const cs2 = extractClaims(bm2)
  assert.equal(cs2.length, 3)
  const l2 = createLedger()
  appendEntries(l2, 'S2', { claims: claimsToLedgerEntries(cs2, 'S2') })
  const mm2 = crossChapterMismatches(l2, bm2)
  assert.equal(mm2.length, 1)
  assert.equal(mm2[0]!.term, '张三')
  assert.equal(mm2[0]!.a.text, '张三教授')
  assert.equal(mm2[0]!.b.text, '张三研究员')
  assert.equal(mm2[0]!.a.chapterId, 'ch01')
  assert.equal(mm2[0]!.b.chapterId, 'ch02')

  // ②b 无 P5 参与时，「张三教授指出」类不成立 → 用两条都带 value 的无 org 声明比：P5 不参与、P2 之间能报
  const bm2b = makeBm([['张三，教授。'], ['张三，研究员。']])
  const cs2b = extractClaims(bm2b)
  assert.equal(cs2b[0]!.pattern, 'P2-COMMA')
  assert.equal(cs2b[0]!.org, undefined)
  const l2b = createLedger()
  appendEntries(l2b, 'S2', { claims: claimsToLedgerEntries(cs2b, 'S2') })
  const mm2b = crossChapterMismatches(l2b, bm2b)
  assert.equal(mm2b.length, 1)
  assert.equal(mm2b[0]!.term, '张三')
  assert.equal(mm2b[0]!.a.text, '张三，教授')
  assert.equal(mm2b[0]!.b.text, '张三，研究员')

  // ③ terms 本：ch01 value='3 页'、ch02 无 value（slice='5 页'）→ 仍报 1 条（value 缺失不被丢）
  const bm3 = makeBm([['见第 3 页。'], ['见第 5 页。']])
  const l3 = createLedger()
  appendEntries(l3, 'S2', {
    terms: [
      { claimId: 'tv-1', kind: 'mechanical', text: '3 页', normalized: '页码', value: '3 页', blockId: 'ch01.b001', charStart: 3, charEnd: 6 },
      { claimId: 'tv-2', kind: 'mechanical', text: '5 页', normalized: '页码', blockId: 'ch02.b001', charStart: 3, charEnd: 6 },
    ],
  })
  const mm3 = crossChapterMismatches(l3, bm3)
  assert.equal(mm3.length, 1)
  assert.equal(mm3[0]!.a.text, '3 页')
  assert.equal(mm3[0]!.b.text, '5 页')

  // ④ 同人同职（P2 有 org vs P2 无 org 同 position）→ 0 条
  const bm4 = makeBm([['张三，复旦大学教授。'], ['张三，教授。']])
  const cs4 = extractClaims(bm4)
  assert.equal(cs4.length, 2)
  const l4 = createLedger()
  appendEntries(l4, 'S2', { claims: claimsToLedgerEntries(cs4, 'S2') })
  // 「复旦大学·教授」 vs 「教授」：position 归一不同（前者含 org）→ 如实报 1 条同人不同职
  assert.equal(crossChapterMismatches(l4, bm4).length, 1)

  // ⑤ noCrossChapter 持久化往返 + 齐备率不受影响
  const dir = tmpDir('br-ledger-ncc-')
  try {
    saveLedger(dir, l1)
    const back = loadLedger(dir)
    assert.equal(back.claims[1]!.noCrossChapter, true)
    assert.equal(ledgerCompleteness(back).rate, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('某大学 / 某公司 / 某医院 等短机构（ORG_SRC 基础段最小长度 1）：王明任某大学校长 → 王明|某大学·校长', () => {
  const cases: [string, string, string][] = [
    ['王明任某大学校长。', '王明', '某大学·校长'],
    ['王明任某研究院研究员。', '王明', '某研究院·研究员'],
    ['王明任某学院教授。', '王明', '某学院·教授'],
    ['王明任某公司总经理。', '王明', '某公司·总经理'],
    ['王明任某医院院长。', '王明', '某医院·院长'],
    ['王明任某研究所所长。', '王明', '某研究所·所长'],
    ['王明任复旦大学教授。', '王明', '复旦大学·教授'],
    ['李四，某公司总经理。', '李四', '某公司·总经理'],
    ['张三，某大学教授。', '张三', '某大学·教授'],
    ['张三，某学院教授。', '张三', '某学院·教授'],
  ]
  for (const [text, person, position] of cases) {
    const cs = claimsOf(text)
    assert.equal(cs.length, 1, `${text} → ${JSON.stringify(cs.map((c) => c.person + '|' + c.position))}`)
    assert.equal(cs[0]!.person, person, text)
    assert.equal(cs[0]!.position, position, text)
    assert.equal(text.slice(cs[0]!.charStart, cs[0]!.charEnd), cs[0]!.asOfQuote)
  }
  // 纯机构词不是人名：某大学教授指出 → 0 条
  for (const t of ['某大学教授指出。', '某大学校长发表讲话。', '某公司总经理表示。']) {
    assert.deepEqual(extractClaims(makeBm([[t]])), [], t)
  }
  // 指示代词开头（该院 / 该校 / 本校）不当作机构名 → 不抽
  for (const t of ['张三，该院教授。', '张三，该校校长。', '张三，本校校长。']) {
    assert.deepEqual(extractClaims(makeBm([[t]])), [], t)
  }
})

test('D-048：person 尾部本身是完整任职动词 → 整条作废（可证明是动词片段，不依赖人名词典）', () => {
  // `周受聘担任…`：正则把 person 吃成 `周受聘`、verb 拿到 `担任`——末字+动词拼不出新动词，
  // 但 person 的尾部 `受聘` 本身就是一个完整任职动词 → 这几个字属于动词、不是人名。
  // 修复前会产出假人名 `周受聘` 并写进 claims 台账 normalized（污染跨章比对）。
  assert.equal(claimsOf('周受聘担任复旦大学教授。').length, 0, '尾部成动词 → 不抽')
  assert.equal(claimsOf('周受聘为复旦大学教授。').length, 0)
})

test('D-048 边界：2 字名 + 末字成动词一律保留（与 D-016 冲突，不引人名词典无法区分）', () => {
  // `李现`+`任`（拼成 `现任`，D-016 明确要保留的真名）与 `陈出`+`任`（拼成 `出任`，假人名）
  // 结构完全相同 → 一律保留，假人名 `陈出`/`王兼`/`赵现` 记为已知边界。
  const kept = claimsOf('李现任复旦大学教授。')
  assert.equal(kept.length, 1)
  assert.equal(kept[0]!.person, '李现', 'D-016 要求保留的真名不得被误杀')
  // 已知边界：假人名仍会被抽出（记录在案，不假装已修）
  const fake = claimsOf('陈出任复旦大学校长。')
  assert.equal(fake.length, 1)
  assert.equal(fake[0]!.person, '陈出', '已知边界：姓+动词首字仍会被当人名')
})

test('D-048：MODIFIER 剥不动时「修饰词+非机构词」不得当 org（org 作废 → 退回纯职称）', () => {
  // 根因：stripConnectors 要求 rest.length>=3 且以机构后缀结尾，单字后缀（部/局/厅/委/署/办/
  // 社/馆/系/所/院/台/站）过宽 + ORG_SRC {1,16} 放宽后，「修饰词+普通名词」整体满足后缀判定。
  // 修复：剥离后仍以连接词开头 → 不是机构名 → org 作废。
  const bad = ['张三，著名全部教授。', '张三，知名局部主任。', '张三，著名外部顾问。', '张三，著名本系教授。',
               '张三，知名该社社长。', '张三，著名总部部长。', '张三，著名支部书记。']
  for (const t of bad) {
    const cs = claimsOf(t)
    assert.equal(cs.length, 1, t)
    assert.equal(cs[0]!.org, undefined, `${t} → org 必须作废（实得 ${String(cs[0]!.org)}）`)
  }
  // 反例：能剥掉的必须仍然剥
  const good: [string, string][] = [
    ['张三，著名复旦大学教授。', '复旦大学'],
    ['李四，知名广告公司总经理。', '广告公司'],
    ['王五，青年政治学院院长。', '青年政治学院'],
    ['钱七，著名中科院院士。', '中科院'],
    ['孔八，著名现代文学研究所所长。', '现代文学研究所'],
  ]
  for (const [t, org] of good) {
    const cs = claimsOf(t)
    assert.equal(cs.length, 1, t)
    assert.equal(cs[0]!.org, org, `${t} → org 应剥成 ${org}`)
  }
})

// ============================================================ v2.0 task-56: four typed ledgers

test('v2.0 四本强类型台账：createLedger 默认三本不变，createLedgerV2 显式四本+旧三本', () => {
  const legacy = createLedger()
  assert.deepEqual(Object.keys(legacy), ['terms', 'claims', 'crossRefs'])
  assert.deepEqual(ledgerBooksOf(legacy), ['terms', 'claims', 'crossRefs'])
  const v2 = createLedgerV2()
  assert.deepEqual(ledgerBooksOf(v2), [...LEDGER_BOOKS_V2])
  assert.deepEqual(TYPED_LEDGER_BOOKS, ['entityTimeline', 'metricTable', 'symbolFormula', 'promiseXref'])
  for (const book of TYPED_LEDGER_BOOKS) assert.ok(Array.isArray(v2[book]) && v2[book].length === 0)
  assert.equal(typedLedgerCompleteness(v2).rate, 1)
})

test('v2.0 四本台账：appendEntries 去重、stage 盖章、齐备率、章卡回写文本', () => {
  const l = createLedgerV2()
  const r = appendEntriesDetailed(l, 'S4', {
    entityTimeline: [entry('e-1', '张三，2020 年任复旦大学教授', { chapterId: 'ch01', blockId: 'ch01.b001', charStart: 0, charEnd: 8 })],
    metricTable: [entry('m-1', '表 1-1 合计 100', { chapterId: 'ch01' })],
    symbolFormula: [entry('f-1', '变量 x 未定义', { chapterId: 'ch01' })],
    promiseXref: [entry('p-1', '详见第 3 章', { chapterId: 'ch01' })],
  })
  assert.equal(r.added, 4)
  assert.deepEqual(r.byBook, {
    terms: 0, claims: 0, crossRefs: 0,
    entityTimeline: 1, metricTable: 1, symbolFormula: 1, promiseXref: 1,
  })
  assert.equal(appendEntries(l, 'S5', { promiseXref: [entry('p-1', '重复')] }), 0)
  assert.equal(l.promiseXref[0]!.stage, 'S4')
  const comp = typedLedgerCompleteness(l)
  assert.equal(comp.total, 4)
  assert.equal(comp.rate, 1)
  const text = typedLedgerCardText(l, 'ch01', { maxEntriesPerBook: 5 })
  assert.match(text, /实体年表/)
  assert.match(text, /表格数值/)
  assert.match(text, /公式符号/)
  assert.match(text, /承诺交叉引用/)
  assert.match(text, /张三，2020 年任复旦大学教授/)
  const other = typedLedgerCardText(l, 'ch02')
  assert.ok(!other.includes('张三，2020 年任复旦大学教授'))
  assert.ok(!other.includes('详见第 3 章'))
  assert.equal(typedLedgerCardExcerpt(l, 'ch01', { maxEntriesPerBook: 0 }).length, 0)
})

test('v2.0 四本台账：save/load(mode=v2) 落盘 7 份；缺省仍只写三份（旧行为兼容）', () => {
  const dir = tmpDir('br-ledger-v2-')
  try {
    const l = createLedgerV2()
    appendEntries(l, 'S2', {
      terms: [entry('t-1', '术语', { blockId: 'ch01.b001', charStart: 0, charEnd: 2 })],
      entityTimeline: [entry('e-1', '张三 2020', { chapterId: 'ch01' })],
      metricTable: [entry('m-1', '表 1-1 合计', { chapterId: 'ch01' })],
      symbolFormula: [entry('f-1', 'x 量纲', { chapterId: 'ch01' })],
      promiseXref: [entry('p-1', '详见第 3 章', { chapterId: 'ch01' })],
    })
    const paths = saveLedger(dir, l, 'v2')
    assert.equal(Object.keys(paths).length, 7)
    for (const p of Object.values(paths)) assert.ok(p && existsSync(p), `missing ${p}`)
    assert.deepEqual(loadLedger(dir, 'v2'), l)
    const legacy = loadLedger(dir)
    assert.deepEqual(Object.keys(legacy), ['terms', 'claims', 'crossRefs'])
    assert.equal(legacy.terms.length, 1)

    const dir2 = tmpDir('br-ledger-v2-legacy-')
    try {
      const p2 = saveLedger(dir2, l)
      assert.deepEqual(Object.keys(p2), ['terms', 'claims', 'crossRefs'])
      assert.ok(!existsSync(join(dir2, 'ledger', 'entityTimeline.json')))
    } finally {
      rmSync(dir2, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})
