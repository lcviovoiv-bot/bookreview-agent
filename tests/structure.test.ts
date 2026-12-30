/**
 * tests/structure.test.ts —— B0-05 结构层验收测试（node:test + node:assert）。
 * 覆盖：bookmap id 规则 / 全书偏移连续 / 章统计 / 透传字段 / bookIdFromPath 稳定性 / notes；
 *       anchors raw 命中、多命中按 hintStart 与 prefix-suffix 消歧、NFKC 回定位、失配 null；
 *       makeBookLocation 的 ±24 字 quoteSelector；verifyLocation 正反例；blockById / chapterOfBlock。
 * 只使用内联的 ParsedDoc / RawBlock 结构类型（不 import src/doc 的实现）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync, symlinkSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { SCHEMA_VERSION } from '../src/contracts.ts'
import type { BlockType, BookBlock, BookLocation, BookMap } from '../src/contracts.ts'
import { BrError } from '../src/util/errors.ts'
import { nfkc } from '../src/util/text.ts'
import {
  buildBookmap,
  bookIdFromPath,
  chapterIdOf,
  blockIdOf,
  BOOK_OFFSET_NOTE,
} from '../src/structure/bookmap.ts'
import type { ParsedDocLike, RawBlockLike } from '../src/structure/bookmap.ts'
import {
  resolveQuote,
  makeBookLocation,
  verifyLocation,
  blockById,
  chapterOfBlock,
  QUOTE_CONTEXT,
} from '../src/structure/anchors.ts'

// ------------------------------------------------------------ fixtures

type RawBlock = RawBlockLike

interface ParsedDoc {
  source: 'docx' | 'epub' | 'pdf' | 'md' | 'txt'
  sourcePath: string
  sourceSha256: string
  title: string
  chapters: { title: string; blocks: RawBlock[] }[]
  blocks: RawBlock[]
}

function mkDoc(chapters: { title: string; blocks: RawBlock[] }[]): ParsedDoc {
  return {
    source: 'docx',
    sourcePath: '/fake/book/sample.docx',
    sourceSha256: 'a'.repeat(64),
    title: '合成样书',
    chapters,
    blocks: chapters.flatMap((c) => c.blocks),
  }
}

const b = (text: string, type: BlockType = 'paragraph', extra: Partial<RawBlock> = {}): RawBlock => ({
  type,
  text,
  ...extra,
})

/** 三章样书：ch01 3 块、ch02 1 块、ch03 2 块。 */
function sampleDoc(): ParsedDoc {
  return mkDoc([
    {
      title: '第一章 绪论',
      blocks: [
        b('第一章 绪论', 'heading', { headingLevel: 1, docxParagraph: 0 }),
        b('本书研究数字出版的质量控制问题。', 'paragraph', { docxParagraph: 1 }),
        b('“质量第一”是基本原则。', 'paragraph', { docxParagraph: 2 }),
      ],
    },
    {
      title: '第二章 方法',
      blocks: [b('方法如下：\n第一，抽样；\n第二，复核。', 'paragraph', { docxParagraph: 3 })],
    },
    {
      title: '第三章 结论',
      blocks: [
        b('结论部分。', 'paragraph', { docxParagraph: 4 }),
        b('> 引文：质量第一。', 'quote', { excluded: 'quote', docxParagraph: 5 }),
      ],
    },
  ])
}

// ------------------------------------------------------------ bookmap: id 规则

test('buildBookmap: chapterId 两位起（ch01..）、blockId = `${chapterId}.b${3位}`，章内序号 1 起', () => {
  const bm = buildBookmap(sampleDoc())
  assert.deepEqual(
    bm.chapters.map((c) => c.chapterId),
    ['ch01', 'ch02', 'ch03'],
  )
  assert.deepEqual(bm.chapters[0]!.blockIds, ['ch01.b001', 'ch01.b002', 'ch01.b003'])
  assert.deepEqual(bm.chapters[1]!.blockIds, ['ch02.b001'])
  assert.deepEqual(bm.chapters[2]!.blockIds, ['ch03.b001', 'ch03.b002'])
  assert.deepEqual(
    bm.blocks.map((x) => x.blockId),
    ['ch01.b001', 'ch01.b002', 'ch01.b003', 'ch02.b001', 'ch03.b001', 'ch03.b002'],
  )
  // 每块 chapterId 与其章一致
  for (const c of bm.chapters) for (const id of c.blockIds) assert.equal(blockById(bm, id)!.chapterId, c.chapterId)
  // 辅助函数与主函数口径一致
  assert.equal(chapterIdOf(0), 'ch01')
  assert.equal(chapterIdOf(99), 'ch100')
  assert.equal(blockIdOf('ch02', 0), 'ch02.b001')
  assert.equal(blockIdOf('ch02', 999), 'ch02.b1000')
  assert.equal(bm.blocks.length, bm.chapters.reduce((n, c) => n + c.blockIds.length, 0))
})

test('buildBookmap: bookStart/bookEnd 为扁平全书连续累积偏移（UTF-16 code unit，块间无分隔）', () => {
  const doc = sampleDoc()
  const bm = buildBookmap(doc)
  let cursor = 0
  for (let i = 0; i < bm.blocks.length; i++) {
    const blk = bm.blocks[i]!
    assert.equal(blk.bookStart, cursor)
    assert.equal(blk.bookEnd, cursor + blk.text.length)
    assert.equal(blk.bookEnd - blk.bookStart, blk.text.length)
    assert.equal(blk.text, doc.blocks[i]!.text)
    if (i > 0) assert.equal(blk.bookStart, bm.blocks[i - 1]!.bookEnd, '相邻块偏移必须首尾相接')
    cursor = blk.bookEnd
  }
  assert.equal(cursor, doc.blocks.reduce((n, x) => n + x.text.length, 0))
  assert.equal(bm.blocks[0]!.bookStart, 0)
  assert.equal(bm.blocks[bm.blocks.length - 1]!.bookEnd, cursor)
})

test('buildBookmap: 章 charCount = 章内块 text.length 之和；含非 BMP 字符时按 UTF-16 长度', () => {
  const doc = mkDoc([
    { title: '甲', blocks: [b('ab'), b('𠀀c')] }, // 𠀀 占 2 个 code unit
    { title: '乙', blocks: [b('')] },
  ])
  const bm = buildBookmap(doc)
  assert.equal(bm.chapters[0]!.charCount, 2 + 3)
  assert.equal(bm.chapters[1]!.charCount, 0)
  assert.equal(bm.blocks[1]!.bookEnd - bm.blocks[1]!.bookStart, 3)
  assert.equal(bm.blocks[2]!.bookStart, bm.blocks[1]!.bookEnd)
  assert.ok(bm.notes.some((n) => n.includes('空文本块')))
})

test('buildBookmap: title/source/sourceSha256/sourcePath 透传；schemaVersion；默认 bookId = bookIdFromPath(sourcePath)', () => {
  const doc = sampleDoc()
  const bm = buildBookmap(doc)
  assert.equal(bm.schemaVersion, SCHEMA_VERSION)
  assert.equal(bm.schemaVersion, 'bookreview/1.7')
  assert.equal(bm.source, 'docx')
  assert.equal(bm.sourcePath, '/fake/book/sample.docx')
  assert.equal(bm.sourceSha256, 'a'.repeat(64))
  assert.equal(bm.title, '合成样书')
  assert.equal(bm.bookId, bookIdFromPath('/fake/book/sample.docx'))
  assert.match(bm.bookId, /^[0-9a-f]{10}$/)
  // 显式 opts.bookId 覆盖
  assert.equal(buildBookmap(doc, { bookId: 'custom-id' }).bookId, 'custom-id')
  // 章标题透传（未 trim 的原文保留）
  assert.equal(bm.chapters[0]!.title, '第一章 绪论')
})

test('buildBookmap: 块字段透传（type/headingLevel/docxParagraph/excluded），未设置的键不出现；章标题 trim 后为空时兜底', () => {
  const doc = mkDoc([
    {
      title: '第一章 绪论',
      blocks: [
        b('标题', 'heading', { headingLevel: 2, docxParagraph: 7 }),
        b('正文', 'paragraph', { docxParagraph: 8 }),
        b('引文', 'quote', { excluded: 'quote' }),
      ],
    },
    { title: '第三章 结论', blocks: [b('x')] },
  ])
  const bm = buildBookmap(doc)
  const [h, p, q] = bm.blocks as [BookBlock, BookBlock, BookBlock]
  assert.equal(h.type, 'heading')
  assert.equal(h.headingLevel, 2)
  assert.equal(h.docxParagraph, 7)
  assert.equal(h.excluded, undefined)
  assert.ok(!('headingLevel' in p) && !('excluded' in p) && !('docxParagraph' in q))
  assert.equal(p.docxParagraph, 8)
  assert.equal(q.type, 'quote')
  assert.equal(q.excluded, 'quote')
  // 章标题为空白 → 无信息兜底（多章时用「第N章」）
  assert.equal(bm.chapters[1]!.chapterId, 'ch02')
})

test('buildBookmap: 单章空标题兜底为「正文」；notes 恒有偏移口径说明；两次调用逐字节相同', () => {
  const doc = mkDoc([{ title: '   ', blocks: [b('只有一章')] }])
  const bm = buildBookmap(doc)
  assert.equal(bm.chapters[0]!.title, '正文')
  assert.equal(bm.notes[0], BOOK_OFFSET_NOTE)
  assert.ok(bm.notes.length >= 1)

  const a = JSON.stringify(buildBookmap(sampleDoc()))
  const c = JSON.stringify(buildBookmap(sampleDoc()))
  assert.equal(a, c)
})

test('buildBookmap: 0 章回退（有扁平 blocks → 单章「正文」；全空 → 0 章 0 块并记 notes）', () => {
  const flatOnly: ParsedDoc = {
    source: 'txt',
    sourcePath: '/fake/flat.txt',
    sourceSha256: 'b'.repeat(64),
    title: '扁平稿',
    chapters: [],
    blocks: [b('第一段。'), b('第二段。')],
  }
  const bm1 = buildBookmap(flatOnly)
  assert.equal(bm1.chapters.length, 1)
  assert.equal(bm1.chapters[0]!.title, '正文')
  assert.deepEqual(bm1.chapters[0]!.blockIds, ['ch01.b001', 'ch01.b002'])
  assert.equal(bm1.blocks[1]!.bookStart, bm1.blocks[0]!.bookEnd)
  assert.ok(bm1.notes.some((n) => n.includes('回退')))

  const empty: ParsedDoc = { ...flatOnly, blocks: [], chapters: [] }
  const bm2 = buildBookmap(empty)
  assert.equal(bm2.chapters.length, 0)
  assert.equal(bm2.blocks.length, 0)
  assert.ok(bm2.notes.some((n) => n.includes('空文档')))
})

test('buildBookmap: parsed.blocks 与 chapters 展开数量不一致时以 chapters 为准并记 notes', () => {
  const doc = sampleDoc()
  const bad: ParsedDoc = { ...doc, blocks: doc.blocks.slice(0, 2) }
  const bm = buildBookmap(bad)
  assert.equal(bm.blocks.length, 6)
  assert.ok(bm.notes.some((n) => n.includes('不一致')))
})

// ------------------------------------------------------------ bookIdFromPath

test('bookIdFromPath: sha1(realpath).slice(0,10)；同路径稳定、相对/绝对等价、符号链接等价、异文件不同', () => {
  const dir = mkdtempSync(join(tmpdir(), 'br-b0-05-'))
  try {
    const f1 = join(dir, 'a.docx')
    const f2 = join(dir, 'b.docx')
    writeFileSync(f1, 'x')
    writeFileSync(f2, 'y')
    // Windows 普通权限创建文件符号链接会 EPERM；改用指向同目录的 junction（无需提权，realpathSync 同样解析到 f1）
    let link: string
    if (process.platform === 'win32') {
      const junction = join(dir, 'link-dir')
      symlinkSync(dir, junction, 'junction')
      link = join(junction, 'a.docx')
    } else {
      link = join(dir, 'link-a.docx')
      symlinkSync(f1, link)
    }

    const expected = createHash('sha1').update(realpathSync(f1), 'utf8').digest('hex').slice(0, 10)
    const id1 = bookIdFromPath(f1)
    assert.equal(id1, expected)
    assert.equal(bookIdFromPath(f1), id1, '同一路径两次调用必须稳定')
    assert.equal(bookIdFromPath(link), id1, '符号链接指向同一文件 → 同一 id')
    assert.equal(bookIdFromPath(join(dir, '.', 'a.docx')), id1, '等价路径写法 → 同一 id')
    assert.notEqual(bookIdFromPath(f2), id1)
    assert.match(id1, /^[0-9a-f]{10}$/)

    // 不存在的路径不抛错，仍为 10 位 hex 且稳定
    const ghost = join(dir, 'nope', 'ghost.docx')
    const gid = bookIdFromPath(ghost)
    assert.match(gid, /^[0-9a-f]{10}$/)
    assert.equal(bookIdFromPath(ghost), gid)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

// ------------------------------------------------------------ resolveQuote

test('resolveQuote: raw 命中（单次出现）返回精确偏移；空 exact / 空块 → null', () => {
  const text = '本书研究数字出版的质量控制问题。'
  const exact = '质量控制'
  const hit = resolveQuote(text, exact)
  assert.deepEqual(hit, { start: text.indexOf(exact), end: text.indexOf(exact) + exact.length })
  assert.equal(text.slice(hit!.start, hit!.end), exact)
  assert.equal(resolveQuote(text, ''), null)
  assert.equal(resolveQuote('', '质量'), null)
})

test('resolveQuote: 多命中无 hint → 首个；hintStart 取最近；prefix/suffix 消歧', () => {
  const text = '甲说：质量第一。乙说：质量第一。丙说：质量第一。'
  const exact = '质量第一'
  const h1 = text.indexOf(exact)
  const h2 = text.indexOf(exact, h1 + 1)
  const h3 = text.indexOf(exact, h2 + 1)
  assert.equal(resolveQuote(text, exact)!.start, h1)
  assert.equal(resolveQuote(text, exact, undefined, undefined, h3)!.start, h3)
  assert.equal(resolveQuote(text, exact, undefined, undefined, h2 + 2)!.start, h2)
  // prefix 消歧
  assert.equal(resolveQuote(text, exact, '乙说：')!.start, h2)
  // suffix 消歧（'。丙说' 只出现在第 2 处引文之后；第 3 处引文之后只有 '。'）
  assert.equal(resolveQuote(text, exact, undefined, '。丙说')!.start, h2)
  assert.equal(resolveQuote(text, exact, undefined, '。乙说')!.start, h1)
  // prefix + suffix 同时给出
  assert.equal(resolveQuote(text, exact, '丙说：', '。')!.start, h3)
  // 多命中时 hintStart 优先于位置（无 prefix/suffix 时 hint 生效）
  assert.equal(resolveQuote(text, exact, '', '', h2)!.start, h2)
})

test('resolveQuote: raw 命中优先于 NFKC 命中（即使 NFKC 命在更前）', () => {
  const text = 'ＡＢＣ版式；后面是 ABC 原文。'
  const hit = resolveQuote(text, 'ABC')
  assert.equal(hit!.start, text.indexOf('ABC'))
  assert.equal(text.slice(hit!.start, hit!.end), 'ABC')
})

test('resolveQuote: NFKC 回定位（全角字母/数字/冒号）映射回原偏移，slice 原文经 NFKC 等于 exact', () => {
  const text = '第一段：ＡＢＣ公司２０２４年报告。'
  const exact = 'ABC公司2024年报告'
  const hit = resolveQuote(text, exact)
  assert.ok(hit, 'NFKC 命中必须非 null')
  assert.equal(hit!.start, 4)
  assert.equal(hit!.end, 16)
  assert.equal(nfkc(text.slice(hit!.start, hit!.end)), nfkc(exact))
  assert.equal(hit!.end - hit!.start, exact.length)
})

test('resolveQuote: NFKC 跨字符合并（ﬁ 连字 → fi）映射回原码元偏移', () => {
  const text = '这是一份ﬁle文档'
  const exact = 'file'
  const hit = resolveQuote(text, exact)
  assert.ok(hit)
  assert.equal(text.slice(hit!.start, hit!.end), 'ﬁle')
  assert.equal(nfkc(text.slice(hit!.start, hit!.end)), 'file')
  assert.equal(hit!.start, 4)
  assert.equal(hit!.end, 7)
})

test('resolveQuote: 失配返回 null（非 NFKC 可消除的差异）', () => {
  const text = '本书研究数字出版的质量控制问题。'
  assert.equal(resolveQuote(text, '质量控制体系'), null)
  assert.equal(resolveQuote(text, '完全不存在的话'), null)
  assert.equal(resolveQuote(text, 'quality'), null)
  // 直引号与弯引号不是 NFKC 等价
  assert.equal(resolveQuote('他说“好”。', '"好"'), null)
})

// ------------------------------------------------------------ makeBookLocation / verifyLocation

function locFixture(): BookMap {
  const long = '甲'.repeat(40) + '质量第一' + '乙'.repeat(40)
  return buildBookmap(
    mkDoc([
      { title: '第一章', blocks: [b(long, 'paragraph'), b('第二块：质量第一。')] },
      { title: '第二章', blocks: [b('其他内容。')] },
    ]),
  )
}

test('makeBookLocation: quoteSelector 自动取 ±24 字上下文（exact 为切片原文）', () => {
  const bm = locFixture()
  const blk = bm.blocks[0]!
  const start = blk.text.indexOf('质量第一')
  const end = start + 4
  const loc = makeBookLocation(bm, blk.blockId, start, end)
  assert.equal(loc.chapterId, 'ch01')
  assert.equal(loc.blockId, 'ch01.b001')
  assert.equal(loc.charStart, start)
  assert.equal(loc.charEnd, end)
  assert.equal(QUOTE_CONTEXT, 24)
  assert.equal(loc.quoteSelector.exact, '质量第一')
  assert.equal(loc.quoteSelector.prefix, blk.text.slice(start - 24, start))
  assert.equal(loc.quoteSelector.suffix, blk.text.slice(end, end + 24))
  assert.equal(loc.quoteSelector.prefix.length, 24)
  assert.equal(loc.quoteSelector.suffix.length, 24)
  assert.equal(verifyLocation(bm, loc), true)
  // 确定性：同参两次逐字段相同
  assert.deepEqual(makeBookLocation(bm, blk.blockId, start, end), loc)
})

test('makeBookLocation: 块首/块尾上下文截断到边界；短块 prefix/suffix 可为空', () => {
  const bm = locFixture()
  const blk0 = bm.blocks[0]!
  const first = makeBookLocation(bm, blk0.blockId, 0, 1)
  assert.equal(first.quoteSelector.prefix, '')
  assert.equal(first.quoteSelector.exact, blk0.text.slice(0, 1))
  assert.equal(verifyLocation(bm, first), true)

  const last = makeBookLocation(bm, blk0.blockId, blk0.text.length - 2, blk0.text.length)
  assert.equal(last.quoteSelector.suffix, '')
  assert.equal(verifyLocation(bm, last), true)

  const small = makeBookLocation(bm, 'ch02.b001', 0, 5)
  assert.equal(small.quoteSelector.exact, '其他内容。')
  assert.equal(small.quoteSelector.prefix, '')
  assert.equal(small.quoteSelector.suffix, '')
  assert.equal(verifyLocation(bm, small), true)
})

test('makeBookLocation: 未知块抛 BrError(ANCHOR_BLOCK_NOT_FOUND)；非法区间抛 BrError(ANCHOR_RANGE_INVALID)', () => {
  const bm = locFixture()
  const len = bm.blocks[0]!.text.length
  const isCode = (code: string) => (e: unknown) => e instanceof BrError && e.code === code
  assert.throws(() => makeBookLocation(bm, 'ch99.b001', 0, 1), isCode('ANCHOR_BLOCK_NOT_FOUND'))
  assert.throws(() => makeBookLocation(bm, 'bogus', 0, 1), isCode('ANCHOR_BLOCK_NOT_FOUND'))
  assert.throws(() => makeBookLocation(bm, 'ch01.b001', -1, 3), isCode('ANCHOR_RANGE_INVALID'))
  assert.throws(() => makeBookLocation(bm, 'ch01.b001', 0, len + 1), isCode('ANCHOR_RANGE_INVALID'))
  assert.throws(() => makeBookLocation(bm, 'ch01.b001', 5, 5), isCode('ANCHOR_RANGE_INVALID'))
  assert.throws(() => makeBookLocation(bm, 'ch01.b001', 6, 5), isCode('ANCHOR_RANGE_INVALID'))
  assert.throws(() => makeBookLocation(bm, 'ch01.b001', 1.5, 3), isCode('ANCHOR_RANGE_INVALID'))
  assert.throws(() => makeBookLocation(bm, 'ch01.b001', NaN, 3), isCode('ANCHOR_RANGE_INVALID'))
})

test('verifyLocation 正例：makeBookLocation 产出的 location 全部通过；resolveQuote 结果接续成立', () => {
  const bm = locFixture()
  for (const blk of bm.blocks) {
    const loc = makeBookLocation(bm, blk.blockId, 0, Math.min(3, blk.text.length))
    assert.equal(verifyLocation(bm, loc), true)
  }
  const blk = bm.blocks[1]!
  const hit = resolveQuote(blk.text, '质量第一')
  assert.ok(hit)
  const loc = makeBookLocation(bm, blk.blockId, hit!.start, hit!.end)
  assert.equal(verifyLocation(bm, loc), true)
  assert.equal(loc.quoteSelector.exact, '质量第一')
})

test('verifyLocation 反例：未知块 / 区间越界或倒置 / 非整数 / exact 与 slice 不等 / chapterId 不符 / exact 为空', () => {
  const bm = locFixture()
  const blk = bm.blocks[0]!
  const good = makeBookLocation(bm, blk.blockId, 40, 44)
  assert.equal(verifyLocation(bm, good), true)

  const clone = (patch: Partial<BookLocation>): BookLocation => ({ ...good, ...patch })
  const cloneSel = (patch: Partial<BookLocation['quoteSelector']>): BookLocation => ({
    ...good,
    quoteSelector: { ...good.quoteSelector, ...patch },
  })

  assert.equal(verifyLocation(bm, clone({ blockId: 'ch99.b001' })), false)
  assert.equal(verifyLocation(bm, clone({ blockId: 'nope' })), false)
  assert.equal(verifyLocation(bm, clone({ charStart: -1 })), false)
  assert.equal(verifyLocation(bm, clone({ charEnd: blk.text.length + 1 })), false)
  assert.equal(verifyLocation(bm, clone({ charStart: 44, charEnd: 40 })), false)
  assert.equal(verifyLocation(bm, clone({ charStart: 40, charEnd: 40 })), false)
  assert.equal(verifyLocation(bm, clone({ charStart: 40.5 })), false)
  assert.equal(verifyLocation(bm, clone({ charEnd: NaN })), false)
  assert.equal(verifyLocation(bm, clone({ chapterId: 'ch02' })), false, 'chapterId 与块所属章不符')
  assert.equal(verifyLocation(bm, cloneSel({ exact: '质量第一!' })), false, 'exact 与 slice 不等')
  assert.equal(verifyLocation(bm, cloneSel({ exact: '' })), false)
  assert.equal(verifyLocation(bm, cloneSel({ exact: '质量' })), false, 'exact 比区间短')
  // 区间移位但 exact 没变 → slice 不等
  assert.equal(verifyLocation(bm, clone({ charStart: 41, charEnd: 45 })), false)
  // 缺 quoteSelector 的畸形输入不抛错
  assert.equal(verifyLocation(bm, { ...good, quoteSelector: undefined as unknown as BookLocation['quoteSelector'] }), false)
})

// ------------------------------------------------------------ 查找辅助

test('blockById / chapterOfBlock：命中与未命中', () => {
  const bm = buildBookmap(sampleDoc())
  const blk = blockById(bm, 'ch02.b001')
  assert.ok(blk)
  assert.equal(blk!.type, 'paragraph')
  assert.equal(blockById(bm, 'ch02.b002'), undefined)
  assert.equal(blockById(bm, ''), undefined)

  const ch = chapterOfBlock(bm, 'ch03.b002')
  assert.ok(ch)
  assert.equal(ch!.chapterId, 'ch03')
  assert.equal(ch!.title, '第三章 结论')
  assert.deepEqual(ch!.blockIds, ['ch03.b001', 'ch03.b002'])
  assert.equal(chapterOfBlock(bm, 'ch09.b001'), undefined)
})

test('端到端：同文重复引文 → 用 prefix 消歧 → makeBookLocation → 稳定通过 verify', () => {
  const doc = mkDoc([
    {
      title: '第一章',
      blocks: [b('甲说：质量第一。乙说：质量第一。')],
    },
  ])
  const bm = buildBookmap(doc)
  const blk = bm.blocks[0]!
  const hit = resolveQuote(blk.text, '质量第一', '乙说：', '。')
  assert.equal(hit!.start, blk.text.lastIndexOf('质量第一'))
  const loc = makeBookLocation(bm, blk.blockId, hit!.start, hit!.end)
  assert.equal(loc.quoteSelector.prefix.endsWith('乙说：'), true)
  assert.equal(verifyLocation(bm, loc), true)
})
