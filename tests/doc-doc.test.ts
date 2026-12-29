import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { parseDoc } from '../src/doc/doc.ts'
import { detectFormat, parseDocument } from '../src/doc/index.ts'
import { isCfb } from '../src/util/cfb.ts'
import { BrError } from '../src/util/errors.ts'

const END = 0xfffffffe
const FREE = 0xffffffff
const FATSECT = 0xfffffffd
const SECTOR = 512
const DIR_ENTRY = 128

interface StreamSpec { name: string; data: Buffer }

/** 构造一个最小 v3 CFB（512 字节扇区，所有流走 FAT，不含迷你流），供 .doc 解析测试使用。 */
function buildCfb(streams: StreamSpec[]): Buffer {
  const padded = streams.map(s => {
    const sectors = Math.max(8, Math.ceil(s.data.length / SECTOR))
    const data = Buffer.alloc(sectors * SECTOR)
    s.data.copy(data)
    return { name: s.name, data, sectors }
  })
  // 扇区布局：[0] 目录 → 各流 → FAT
  let next = 1
  const starts: number[] = []
  for (const s of padded) { starts.push(next); next += s.sectors }
  const fatSector = next
  const totalSectors = next + 1

  const header = Buffer.alloc(SECTOR)
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(header, 0)
  header.writeUInt16LE(0x003e, 0x18) // minor version
  header.writeUInt16LE(0x0003, 0x1a) // major version
  header.writeUInt16LE(0xfffe, 0x1c) // little endian
  header.writeUInt16LE(9, 0x1e) // sector shift → 512
  header.writeUInt16LE(6, 0x20) // mini sector shift → 64
  header.writeUInt32LE(1, 0x2c) // num FAT sectors
  header.writeUInt32LE(0, 0x30) // first dir sector
  header.writeUInt32LE(4096, 0x38) // mini stream cutoff
  header.writeUInt32LE(END, 0x3c) // first mini FAT
  header.writeUInt32LE(0, 0x40)
  header.writeUInt32LE(END, 0x44) // first DIFAT
  header.writeUInt32LE(0, 0x48)
  for (let i = 0; i < 109; i++) header.writeUInt32LE(i === 0 ? fatSector : FREE, 0x4c + i * 4)

  // 目录扇区：4 个目录项（Root + 各流 + 空）
  const dir = Buffer.alloc(SECTOR)
  const writeEntry = (idx: number, name: string, type: number, start: number, size: number): void => {
    const off = idx * DIR_ENTRY
    const nameBytes = Buffer.from(name + '\0', 'utf16le')
    nameBytes.copy(dir, off)
    dir.writeUInt16LE(nameBytes.length, off + 0x40)
    dir.writeUInt8(type, off + 0x42)
    dir.writeUInt32LE(start, off + 0x74)
    dir.writeUInt32LE(size, off + 0x78)
  }
  writeEntry(0, 'Root Entry', 5, END, 0)
  padded.forEach((s, i) => writeEntry(i + 1, s.name, 2, starts[i]!, s.data.length))

  // FAT 扇区
  const fat = Buffer.alloc(SECTOR, 0xff)
  for (let i = 0; i < SECTOR / 4; i++) fat.writeUInt32LE(FREE, i * 4)
  fat.writeUInt32LE(END, 0) // 目录链
  padded.forEach((s, i) => {
    const start = starts[i]!
    for (let k = 0; k < s.sectors; k++) {
      fat.writeUInt32LE(k === s.sectors - 1 ? END : start + k + 1, (start + k) * 4)
    }
  })
  fat.writeUInt32LE(FATSECT, fatSector * 4)

  const parts: Buffer[] = [header, dir]
  for (const s of padded) parts.push(s.data)
  parts.push(fat)
  const out = Buffer.concat(parts)
  assert.equal(out.length, SECTOR + totalSectors * SECTOR)
  return out
}

interface DocFixtureOpts {
  /** 正文（CP 序列，直接按 UTF-16LE 写入 WordDocument 的 fc=2048） */
  text: string
  /** 各段起始 CP 对应的 istd（段落序号 → 样式索引）；缺省 0 */
  istds?: number[]
  /** 是否以压缩分片（CP1252）写入；默认 false（UTF-16LE） */
  compressed?: boolean
  /** 自定义流名（默认 1Table） */
  tableName?: '0Table' | '1Table'
  /** D-086：脚注文本段（不含 \x02 引导符） */
  footnotes?: string[]
}

/** 构造最小 Word 97 .doc（FIB + 单分片 + STSH(正文/标题 1) + PAPX FKP）。 */
function buildDoc(opts: DocFixtureOpts): Buffer {
  const text = opts.text
  const tableName = opts.tableName ?? '1Table'
  const useCompressed = opts.compressed === true
  const fcText = 2048
  const footnotes = opts.footnotes ?? []

  // ---- WordDocument ----
  const wd = Buffer.alloc(4096)
  wd.writeUInt16LE(0xa5ec, 0) // wIdent
  wd.writeUInt16LE(0x00c1, 2) // nFib = Word 97
  wd.writeUInt16LE(tableName === '1Table' ? 0x0200 : 0x0000, 0x0a) // fWhichTblStm
  wd.writeUInt32LE(text.length, 0x4c) // ccpText

  const ftnText = footnotes.length ? '\x02' + footnotes.join('\r\x02') : ''
  const total = text + ftnText
  wd.writeUInt32LE(ftnText.length, 0x50) // ccpFtn
  // 分片文本
  if (useCompressed) {
    const bytes = Buffer.alloc(total.length)
    for (let i = 0; i < total.length; i++) bytes[i] = total.charCodeAt(i) & 0xff
    bytes.copy(wd, fcText)
  } else {
    Buffer.from(total, 'utf16le').copy(wd, fcText)
  }

  // 各段起始 CP：每个 \r 之后的 CP 即下一段起点
  const paraStarts: number[] = [0]
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 0x0d) paraStarts.push(i + 1)
  if (paraStarts[paraStarts.length - 1] === text.length) paraStarts.pop()
  const istds = opts.istds ?? []

  // PAPX FKP：page 6（偏移 3072），最多 3 段
  const fkpOff = 3072
  const crun = Math.min(3, paraStarts.length)
  const fcs: number[] = []
  for (let i = 0; i < crun; i++) {
    const cp = paraStarts[i]!
    fcs.push(fcText + (useCompressed ? cp : cp * 2))
  }
  const lastCp = crun < paraStarts.length ? paraStarts[crun]! : text.length
  fcs.push(fcText + (useCompressed ? lastCp : lastCp * 2))
  const rgbxOff = 4 * (crun + 1)
  let papxOff = 60
  for (let i = 0; i < crun; i++) {
    wd.writeUInt32LE(fcs[i]!, fkpOff + i * 4)
    wd.writeUInt8(papxOff / 2, fkpOff + rgbxOff + i * 13)
    const istd = istds[i] ?? 0
    wd.writeUInt8(2, fkpOff + papxOff) // cb = 2 → 4 字节 PAPX
    wd.writeUInt16LE(istd, fkpOff + papxOff + 1)
    papxOff += 8
  }
  wd.writeUInt32LE(fcs[crun]!, fkpOff + crun * 4)
  wd.writeUInt8(crun, fkpOff + 511)

  // ---- 表流：STSH + Clx + PlcfBtePapx ----
  const tb = Buffer.alloc(4096)
  // STSH：cbStshi=6，STSHI(cstd=3, cbSTDBase=18)，3 个 STD（正文 / 标题 1 / 普通段落）
  tb.writeUInt16LE(6, 0)
  tb.writeUInt16LE(3, 2) // cstd
  tb.writeUInt16LE(18, 4) // cbSTDBaseInFile
  const writeStd = (off: number, sti: number, stk: number, istdBase: number, name: string): number => {
    const cch = name.length
    const bodyLen = 18 + 2 + cch * 2 + 2
    tb.writeUInt16LE(bodyLen, off)
    const b = off + 2
    tb.writeUInt16LE(sti & 0x0fff, b)
    tb.writeUInt16LE(((istdBase & 0x0fff) << 4) | (stk & 0x0f), b + 2)
    tb.writeUInt16LE(cch, b + 18)
    Buffer.from(name, 'utf16le').copy(tb, b + 20)
    return off + 2 + bodyLen
  }
  let pos = 8
  pos = writeStd(pos, 0, 1, 0x0fff, '正文')
  pos = writeStd(pos, 1, 1, 0, '标题 1')
  pos = writeStd(pos, 0, 1, 0, '普通段落')
  const lcbStshf = pos

  // Clx：单个分片，cp [0, text.length]
  const fcClx = 512
  tb.writeUInt8(0x02, fcClx)
  tb.writeUInt32LE(16, fcClx + 1) // lcb = 4*(1+1) + 8
  const plc = fcClx + 5
  tb.writeUInt32LE(0, plc)
  tb.writeUInt32LE(total.length, plc + 4)
  const rawFc = useCompressed ? (0x40000000 | (fcText * 2)) >>> 0 : fcText
  tb.writeUInt32LE(rawFc, plc + 8 + 2)
  const lcbClx = 1 + 4 + 16

  // PlcfBtePapx：1 个 FKP 页（page 6）
  const fcPapx = 640
  tb.writeUInt32LE(0, fcPapx)
  tb.writeUInt32LE(total.length, fcPapx + 4)
  tb.writeUInt32LE(6, fcPapx + 8)
  const lcbPapx = 12

  wd.writeUInt32LE(0, 0xa2)
  wd.writeUInt32LE(lcbStshf, 0xa6)
  wd.writeUInt32LE(fcPapx, 0x102)
  wd.writeUInt32LE(lcbPapx, 0x106)
  wd.writeUInt32LE(fcClx, 0x1a2)
  wd.writeUInt32LE(lcbClx, 0x1a6)

  return buildCfb([
    { name: 'WordDocument', data: wd },
    { name: tableName, data: tb },
  ])
}

test('doc: 解析段落 + 样式标题（STSH sti=1 → headingLevel=1）', () => {
  const buf = buildDoc({
    text: '第一章 引言\r这是正文第一段。\r这是正文第二段。\r',
    istds: [1, 0, 0],
  })
  assert.equal(isCfb(buf), true)
  const r = parseDoc(buf)
  assert.deepEqual(r.blocks, [
    { type: 'heading', text: '第一章 引言', headingLevel: 1 },
    { type: 'paragraph', text: '这是正文第一段。' },
    { type: 'paragraph', text: '这是正文第二段。' },
  ])
  assert.ok(r.diagnostics?.notes?.includes('source=doc'))
})

test('doc: 压缩分片（CP1252）+ 域代码只留结果 + 表格块', () => {
  // 第一段含 HYPERLINK 域（0x13 指令 0x14 结果 0x15）；第二段为 2 列表格行（0x07 单元格 / 0x07 行尾）
  const text = 'A \x13HYPERLINK "x"\x14link\x15 B\rc1\x07c2\x07\x07\r'
  const buf = buildDoc({ text, compressed: true })
  const r = parseDoc(buf)
  assert.deepEqual(r.blocks, [
    { type: 'paragraph', text: 'A link B' },
    { type: 'table', text: 'c1\tc2' },
  ])
})

test('doc: detectFormat 识别 .doc 扩展名与 OLE2 魔数；parseDocument 切章', async () => {
  assert.equal(detectFormat('book.DOC'), 'doc')
  assert.equal(detectFormat('book.dot'), 'doc')
  const buf = buildDoc({ text: '第一章 引言\r正文内容。\r', istds: [1, 0] })
  const dir = mkdtempSync(join(tmpdir(), 'br-doc-'))
  try {
    const p = join(dir, '样书.doc')
    writeFileSync(p, buf)
    const parsed = await parseDocument(p)
    assert.equal(parsed.source, 'doc')
    assert.equal(parsed.title, '第一章 引言')
    assert.equal(parsed.chapters.length, 1)
    assert.equal(parsed.chapters[0]!.title, '第一章 引言')
    assert.equal(parsed.blocks.length, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('doc: 非 CFB / 缺 WordDocument 流 / 旧版 Word 6 抛 BrError(DOC_INVALID)', () => {
  assert.throws(() => parseDoc(Buffer.from('not a doc file')), (e: unknown) => e instanceof BrError && e.code === 'DOC_INVALID')
  const noWord = buildCfb([{ name: 'Workbook', data: Buffer.alloc(4096) }])
  assert.throws(() => parseDoc(noWord), (e: unknown) => e instanceof BrError && e.code === 'DOC_INVALID')
  const old = buildDoc({ text: '旧版\r' })
  old.writeUInt16LE(0xa5dc, 2 * SECTOR) // WordDocument 流在扇区 1（文件偏移 512+512），覆盖 wIdent
  assert.throws(() => parseDoc(old), (e: unknown) => e instanceof BrError && e.code === 'DOC_INVALID' && /Word 6\/95/.test(e.message))
})

test('doc: D-086 页下注按 ccpFtn 确定性抽取，正文 \\x02 引用标记不计入正文', () => {
  const buf = buildDoc({
    text: '正文引用一\x02，继续。\r正文引用二\x02。\r',
    footnotes: ['段勃.新闻采访学新论[M].北京：新华出版社，2021：3.', '梁一高.现代新闻采访学教程[M].北京：中国广播电视出版社，2001：132.'],
  })
  const r = parseDoc(buf)
  assert.deepEqual(r.blocks, [
    { type: 'paragraph', text: '正文引用一，继续。' },
    { type: 'paragraph', text: '正文引用二。' },
    { type: 'footnote', text: '段勃.新闻采访学新论[M].北京：新华出版社，2021：3.' },
    { type: 'footnote', text: '梁一高.现代新闻采访学教程[M].北京：中国广播电视出版社，2001：132.' },
  ])
  assert.ok(r.diagnostics?.notes?.includes('docFootnotes=2'))
})

test('doc: D-086 脚注数与正文引用数不一致时不附加（不猜测）', () => {
  const buf = buildDoc({ text: '正文无引用。\r', footnotes: ['孤立脚注'] })
  const r = parseDoc(buf)
  assert.deepEqual(r.blocks, [{ type: 'paragraph', text: '正文无引用。' }])
  assert.ok(r.diagnostics?.notes?.includes('docFootnotes=0'))
})
