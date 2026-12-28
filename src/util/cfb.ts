/**
 * src/util/cfb.ts —— 最小 OLE2 复合文档（Compound File Binary, CFB）读取器。
 *
 * 只读、零依赖：解析 header / DIFAT / FAT / 目录 / MiniFAT，按名字取出根存储下的流。
 * 供 src/doc/doc.ts 解析 Word 97-2003 二进制 .doc 使用（.doc 是 CFB 容器，内含
 * `WordDocument` / `0Table` 或 `1Table` 流）。
 *
 * 安全边界：所有扇区号 / 长度均做越界与环检测；畸形文件抛 Error，由调用方转 BrError('DOC_INVALID')。
 */

const CFB_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const

/** 是否 OLE2 复合文档（前 8 字节魔数）。 */
export function isCfb(buf: Buffer): boolean {
  if (buf.length < 512) return false
  for (let i = 0; i < 8; i++) if (buf[i] !== CFB_MAGIC[i]) return false
  return true
}

interface DirEntry {
  name: string
  type: number
  startSector: number
  size: number
}

const FREESECT = 0xffffffff
const ENDOFCHAIN = 0xfffffffe
const FATSECT = 0xfffffffd
const DIFSECT = 0xfffffffc
const MAXREGSECT = 0xfffffffa

/**
 * 读取 CFB 中根存储下的所有流（仅 type=2 的流；嵌套存储不展开）。
 * 返回 Map<流名, 内容>；同名流保留首个。
 */
export function cfbRead(buf: Buffer): Map<string, Buffer> {
  if (!isCfb(buf)) throw new Error('不是有效的 OLE2 复合文档')
  const sectorShift = buf.readUInt16LE(0x1e)
  const miniSectorShift = buf.readUInt16LE(0x20)
  if (sectorShift !== 9 && sectorShift !== 12) throw new Error(`CFB 扇区大小非法（shift=${sectorShift}）`)
  if (miniSectorShift < 1 || miniSectorShift > sectorShift) throw new Error(`CFB 迷你扇区大小非法（shift=${miniSectorShift}）`)
  const sectorSize = 1 << sectorShift
  const miniSize = 1 << miniSectorShift
  const numFatSectors = buf.readUInt32LE(0x2c)
  const firstDirSector = buf.readUInt32LE(0x30)
  const miniCutoff = buf.readUInt32LE(0x38)
  const firstMiniFatSector = buf.readUInt32LE(0x3c)
  const numMiniFatSectors = buf.readUInt32LE(0x40)
  const firstDifatSector = buf.readUInt32LE(0x44)
  const numDifatSectors = buf.readUInt32LE(0x48)
  if (numFatSectors > 1_000_000) throw new Error(`CFB FAT 扇区数异常（${numFatSectors}）`)
  if (numDifatSectors > 1_000_000) throw new Error(`CFB DIFAT 扇区数异常（${numDifatSectors}）`)

  const totalSectors = Math.max(0, Math.ceil((buf.length - sectorSize) / sectorSize))
  const maxChain = totalSectors + 2
  const readSector = (n: number): Buffer => {
    if (n > MAXREGSECT || n >= totalSectors) throw new Error(`CFB 扇区号越界（${n}）`)
    const off = sectorSize + n * sectorSize
    if (off >= buf.length) throw new Error(`CFB 扇区越界（${n}）`)
    // 文件末尾允许最后一个扇区不完整（部分写入/截断）
    return buf.subarray(off, Math.min(off + sectorSize, buf.length))
  }

  // ---- DIFAT：前 109 项在 header，其余在 DIFAT 扇区链里 ----
  const fatSectorIds: number[] = []
  for (let i = 0; i < 109 && fatSectorIds.length < numFatSectors; i++) {
    const v = buf.readUInt32LE(0x4c + i * 4)
    if (v <= MAXREGSECT) fatSectorIds.push(v)
  }
  let difat = firstDifatSector
  let guard = 0
  const perSector = sectorSize / 4
  while (fatSectorIds.length < numFatSectors && difat <= MAXREGSECT && guard++ < maxChain) {
    const sec = readSector(difat)
    for (let i = 0; i < perSector - 1 && fatSectorIds.length < numFatSectors; i++) {
      const v = sec.readUInt32LE(i * 4)
      if (v <= MAXREGSECT) fatSectorIds.push(v)
    }
    difat = sec.readUInt32LE((perSector - 1) * 4)
  }
  if (fatSectorIds.length === 0) throw new Error('CFB 缺少 FAT')

  // ---- FAT ----
  const fat = new Uint32Array(fatSectorIds.length * perSector)
  for (let i = 0; i < fatSectorIds.length; i++) {
    const sec = readSector(fatSectorIds[i]!)
    for (let k = 0; k < perSector; k++) fat[i * perSector + k] = sec.readUInt32LE(k * 4)
  }

  /** 沿 FAT 链读扇区；size 为上限（Infinity 表示读到链尾）。 */
  const readChain = (start: number, size: number): Buffer => {
    const chunks: Buffer[] = []
    const seen = new Set<number>()
    let s = start
    let remaining = size
    while (s <= MAXREGSECT && remaining > 0) {
      if (seen.has(s)) throw new Error('CFB FAT 链存在环')
      if (seen.size > maxChain) throw new Error('CFB FAT 链过长')
      seen.add(s)
      chunks.push(readSector(s))
      remaining -= sectorSize
      s = s < fat.length ? fat[s]! : ENDOFCHAIN
    }
    const out = Buffer.concat(chunks)
    return out.length > size ? out.subarray(0, size) : out
  }

  // ---- 目录 ----
  const dirBuf = readChain(firstDirSector, Infinity)
  const entries: DirEntry[] = []
  for (let off = 0; off + 128 <= dirBuf.length; off += 128) {
    const e = dirBuf.subarray(off, off + 128)
    const nameLen = e.readUInt16LE(0x40)
    const type = e.readUInt8(0x42)
    const startSector = e.readUInt32LE(0x74)
    let size: number
    if (sectorShift === 12) {
      // v4：64 位大小；超出安全整数范围的按 0 处理
      const lo = e.readUInt32LE(0x78)
      const hi = e.readUInt32LE(0x7c)
      size = hi > 0x1fffff ? 0 : hi * 0x100000000 + lo
    } else {
      size = e.readUInt32LE(0x78)
    }
    let name = ''
    if (type !== 0) {
      const n = Math.max(0, Math.min(64, nameLen) - 2)
      name = e.subarray(0, n).toString('utf16le')
    }
    entries.push({ name, type, startSector, size })
  }
  if (entries.length === 0 || entries[0]!.type !== 5) throw new Error('CFB 缺少根目录项')

  // ---- MiniFAT / 迷你流（< miniCutoff 的流） ----
  const root = entries[0]!
  const miniStream = root.size > 0 && root.startSector <= MAXREGSECT ? readChain(root.startSector, root.size) : Buffer.alloc(0)
  const miniFat = new Uint32Array(Math.max(1, numMiniFatSectors) * perSector)
  if (firstMiniFatSector <= MAXREGSECT && numMiniFatSectors > 0) {
    const raw = readChain(firstMiniFatSector, numMiniFatSectors * sectorSize)
    const cnt = Math.floor(raw.length / 4)
    for (let i = 0; i < cnt; i++) miniFat[i] = raw.readUInt32LE(i * 4)
  }
  const readMini = (entry: DirEntry): Buffer => {
    const chunks: Buffer[] = []
    const seen = new Set<number>()
    let s = entry.startSector
    let remaining = entry.size
    while (s <= MAXREGSECT && remaining > 0) {
      if (seen.has(s)) throw new Error('CFB MiniFAT 链存在环')
      if (seen.size > maxChain) throw new Error('CFB MiniFAT 链过长')
      seen.add(s)
      const off = s * miniSize
      if (off + miniSize > miniStream.length) throw new Error(`CFB 迷你扇区越界（${s}）`)
      chunks.push(miniStream.subarray(off, off + miniSize))
      remaining -= miniSize
      s = s < miniFat.length ? miniFat[s]! : ENDOFCHAIN
    }
    const out = Buffer.concat(chunks)
    return out.length > entry.size ? out.subarray(0, entry.size) : out
  }

  const streams = new Map<string, Buffer>()
  for (const e of entries) {
    if (e.type !== 2) continue
    if (e.size === 0) {
      if (!streams.has(e.name)) streams.set(e.name, Buffer.alloc(0))
      continue
    }
    const data = e.size < miniCutoff && root.size > 0 ? readMini(e) : readChain(e.startSector, e.size)
    if (!streams.has(e.name)) streams.set(e.name, data)
  }
  return streams
}

/** 取单个流（名字精确匹配，失败再大小写不敏感匹配）。 */
export function cfbStream(buf: Buffer, name: string): Buffer | undefined {
  const streams = cfbRead(buf)
  const exact = streams.get(name)
  if (exact) return exact
  const lower = name.toLowerCase()
  for (const [k, v] of streams) if (k.toLowerCase() === lower) return v
  return undefined
}

export { FREESECT, ENDOFCHAIN, FATSECT, DIFSECT }
