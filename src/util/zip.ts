/** Minimal dependency-free ZIP reader/writer (store + deflate) used for .docx and .bpkg. */
import { deflateRawSync, inflateRawSync } from 'node:zlib'

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

export function crc32(buf: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

export interface ZipEntry { name: string; data: Buffer; method?: 'store' | 'deflate' }

/** Write a ZIP archive. `deflate` entries are compressed; directory entries not required. */
export function zipWrite(entries: ZipEntry[]): Buffer {
  const chunks: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8')
    const method = e.method === 'deflate' ? 8 : 0
    const body = method === 8 ? deflateRawSync(e.data) : e.data
    const crc = crc32(e.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)          // version needed
    local.writeUInt16LE(0x0800, 6)      // utf-8 names
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10)          // mod time
    local.writeUInt16LE(0x21, 12)       // mod date (1980-01-01)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(e.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    chunks.push(local, name, body)
    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(0x0800, 8)
    cd.writeUInt16LE(method, 10)
    cd.writeUInt16LE(0, 12)
    cd.writeUInt16LE(0x21, 14)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(body.length, 20)
    cd.writeUInt32LE(e.data.length, 24)
    cd.writeUInt16LE(name.length, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt16LE(0, 34)
    cd.writeUInt16LE(0, 36)
    cd.writeUInt32LE(0, 38)
    cd.writeUInt32LE(offset, 42)
    central.push(cd, name)
    offset += 30 + name.length + body.length
  }
  const cdBuf = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...chunks, cdBuf, eocd])
}

export interface ZipReadEntry { name: string; data: Buffer }

/** Read every entry of a ZIP archive (stored + deflate). Throws on unsupported method. */
export function zipRead(buf: Buffer): ZipReadEntry[] {
  // D-117（F-16）：所有按中央目录/本地头字段的读取都做边界检查（畸形/截断 zip 一律抛清晰 Error，不读越界）
  const need = (p: number, len: number, what: string): void => {
    if (!Number.isInteger(p) || p < 0 || len < 0 || p + len > buf.length) throw new Error(`zip: truncated ${what} (need ${len} bytes at ${p}, have ${buf.length})`)
  }
  // locate EOCD from the end
  let eocd = -1
  if (buf.length >= 22) {
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
    }
  }
  if (eocd < 0) throw new Error('zip: end of central directory not found')
  need(eocd, 22, 'EOCD')
  const count = buf.readUInt16LE(eocd + 10)
  let p = buf.readUInt32LE(eocd + 16)
  const out: ZipReadEntry[] = []
  for (let n = 0; n < count; n++) {
    need(p, 46, 'central directory entry')
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('zip: bad central directory')
    const method = buf.readUInt16LE(p + 10)
    const csize = buf.readUInt32LE(p + 20)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const localOff = buf.readUInt32LE(p + 42)
    need(p + 46, nameLen, 'central file name')
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8')
    p += 46 + nameLen + extraLen + commentLen
    if (name.endsWith('/')) continue
    need(localOff, 30, 'local file header')
    if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error(`zip: bad local header for ${name}`)
    const lNameLen = buf.readUInt16LE(localOff + 26)
    const lExtraLen = buf.readUInt16LE(localOff + 28)
    const start = localOff + 30 + lNameLen + lExtraLen
    need(start, csize, `entry data for ${name}`)
    const body = buf.subarray(start, start + csize)
    let data: Buffer
    if (method === 0) data = Buffer.from(body)
    else if (method === 8) data = inflateRawSync(body)
    else throw new Error(`zip: unsupported compression method ${method} for ${name}`)
    out.push({ name, data })
  }
  return out
}

export function zipReadMap(buf: Buffer): Map<string, Buffer> {
  return new Map(zipRead(buf).map(e => [e.name, e.data]))
}
