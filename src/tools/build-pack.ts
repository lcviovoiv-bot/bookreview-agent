/**
 * src/tools/build-pack.ts —— 目录 → .bpkg 打包（B2-03；v1.7 §5 / §5.2）。
 *
 * 输入目录（inputDir）：
 *   entries.jsonl（或 entries.json：JSON 数组）+ 可选 origins.jsonl
 * 输出（opts.outFile）：zip，成员固定为
 *   manifest.json      固定字段序的 JSON（签名对象 = 其原始字节）
 *   entries.jsonl.gz   条目 JSONL 的 gzip（level 9）
 *   index.sqlite       FTS5 + 拼音/笔画/别名索引（node:sqlite 确定性构建）
 *   origins.jsonl      来源 / 录入 / 复核记录 JSONL
 *   signature.bin      ed25519(manifest.json 原始字节) 的 base64
 *
 * 确定性：同一输入 + 同一 opts（含 builtAt / version）→ 输出字节完全相同
 * （gzip 头 mtime=0、zip 固定 1980-01-01、JSON 字段序固定、ed25519 签名确定性）。
 *
 * 审签字段（可选，M-K2N 用）：signedOffBy / countersignedBy（A/B 角，二人不同）/ signedOffAt / signedOffSha256。
 * 若给了 signedOffBy 但没给 signedOffSha256，则自动用 packContentSha256(entriesText, originsText) 计算。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { BrError } from '../util/errors.ts'
import { sha256 } from '../util/hash.ts'
import { zipWrite } from '../util/zip.ts'
import { signBytes } from '../pack/trust.ts'
import { isPackId } from '../pack/types.ts'
import type { PackEntry, PackManifest, PackOrigin, PackId } from '../pack/types.ts'
import { isValidVersion } from '../pack/version.ts'
import { isPlainObject } from '../pack/validate.ts'
import { MEMBER_ENTRIES, MEMBER_INDEX, MEMBER_MANIFEST, MEMBER_ORIGINS, MEMBER_SIGNATURE, packContentSha256 } from '../pack/verify.ts'
import { buildIndexSqlite } from '../pack/index-sqlite.ts'
import { assertPackBaselines, type PackProfile } from '../spec/pack-baselines.spec.ts'

export interface BuildPackOptions {
  /** 输出 .bpkg 路径（相对 cwd 或绝对路径） */
  outFile: string
  /** 签名密钥 id（记入 manifest.keyId，仅供审计） */
  keyId: string
  /** ed25519 私钥 PEM（PKCS8）——只在发布方构建机，不入库 */
  privateKeyPem: string
  version: string
  /** 允许安装的最低已装版本（缺省 '0.0.0'） */
  minPrevVersion?: string
  packId: PackId
  /** 构建时间（ISO 8601）；写进 manifest.builtAt，并参与确定性 */
  builtAt: string
  /** entries 文件名（相对 inputDir；缺省依次找 entries.jsonl / entries.json） */
  entriesFile?: string
  /** 直接给条目数组（内存路径：build-news-pack / mock packs 用；给了就不读 inputDir） */
  entries?: unknown[]
  /** origins：数组（PackOrigin[]）或已序列化 JSONL 文本；缺省读 inputDir/origins.jsonl（无则空） */
  origins?: PackOrigin[] | string
  /** 可选包形态标记 */
  kind?: string
  /** 可选：包数据档位（'dev-mock' 缺省；'prod-baseline' 强制校验首版底线，不达标拒打包） */
  profile?: PackProfile
  /** 审签（M-K2N 必填 4 件套；见文件头） */
  signedOffBy?: string
  countersignedBy?: string
  signedOffAt?: string
  signedOffSha256?: string
}

export interface BuildPackResult {
  file: string
  sha256: string
  manifest: PackManifest
}

export const PACK_BUILD_SCHEMA = 'bookreview/bpkg/1'

/** 读 inputDir 的 entries：先 entriesFile，再 entries.jsonl，再 entries.json。 */
export function readEntriesInput(inputDir: string, entriesFile?: string): unknown[] {
  let file: string | null = null
  if (entriesFile) {
    file = isAbsolute(entriesFile) ? entriesFile : resolve(inputDir, entriesFile)
    if (!existsSync(file)) throw new BrError('PACK_BUILD', `entries file not found: ${file}`)
  } else {
    for (const name of ['entries.jsonl', 'entries.json']) {
      const p = resolve(inputDir, name)
      if (existsSync(p)) { file = p; break }
    }
    if (!file) throw new BrError('PACK_BUILD', `no entries.jsonl / entries.json in ${inputDir}`)
  }
  const text = readFileSync(file, 'utf8')
  if (file.endsWith('.json')) {
    let v: unknown
    try { v = JSON.parse(text) } catch (e) { throw new BrError('PACK_BUILD', `${file}: invalid JSON (${e instanceof Error ? e.message : String(e)})`) }
    if (!Array.isArray(v)) throw new BrError('PACK_BUILD', `${file}: JSON root must be an array of PackEntry`)
    return v
  }
  return parseJsonlText(text, file)
}

function parseJsonlText(text: string, where: string): unknown[] {
  const rows: unknown[] = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i]!.trim()
    if (!t) continue
    try { rows.push(JSON.parse(t)) } catch (e) { throw new BrError('PACK_BUILD', `${where}: line ${i + 1}: invalid JSON (${e instanceof Error ? e.message : String(e)})`) }
  }
  return rows
}

/** 归一化一条条目：固定字段序（entryId, packId, kind, text, pattern, meta）。 */
export function normalizeEntry(row: unknown, packId: string, index: number): PackEntry {
  if (!isPlainObject(row)) throw new BrError('PACK_BUILD', `entry #${index}: not an object`)
  const entryId = typeof row.entryId === 'string' && row.entryId.length > 0 ? row.entryId : null
  if (!entryId) throw new BrError('PACK_BUILD', `entry #${index}: entryId missing`)
  const rPackId = row.packId === undefined ? packId : row.packId
  if (rPackId !== packId) throw new BrError('PACK_BUILD', `entry #${index} (${entryId}): packId '${String(rPackId)}' != build packId '${packId}'`)
  if (typeof row.kind !== 'string' || row.kind.length === 0) throw new BrError('PACK_BUILD', `entry #${index} (${entryId}): kind missing`)
  if (row.text !== undefined && typeof row.text !== 'string') throw new BrError('PACK_BUILD', `entry #${index} (${entryId}): text must be a string`)
  if (row.pattern !== undefined && typeof row.pattern !== 'string') throw new BrError('PACK_BUILD', `entry #${index} (${entryId}): pattern must be a string`)
  const meta = row.meta === undefined ? {} : row.meta
  if (!isPlainObject(meta)) throw new BrError('PACK_BUILD', `entry #${index} (${entryId}): meta must be an object`)
  // 字段序固定：entryId, packId, kind, text?, pattern?, meta（与 entriesToJsonl / newsToEntries 一致，保证 content sha 稳定）
  return {
    entryId,
    packId,
    kind: row.kind,
    ...(typeof row.text === 'string' ? { text: row.text } : {}),
    ...(typeof row.pattern === 'string' ? { pattern: row.pattern } : {}),
    meta: meta as Record<string, unknown>,
  }
}

/** 条目数组 → entries.jsonl 文本（每条一行，字段序固定）。 */
export function entriesToJsonl(entries: PackEntry[]): string {
  return entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length > 0 ? '\n' : '')
}

/** origins 数组 → origins.jsonl 文本（稳定键序）。 */
export function originsToJsonl(origins: PackOrigin[]): string {
  return origins.map((o) => JSON.stringify(sortKeys(o))).join('\n') + (origins.length > 0 ? '\n' : '')
}

function sortKeys(v: unknown): unknown {
  if (v === null || typeof v !== 'object') return v
  if (Array.isArray(v)) return v.map(sortKeys)
  const o = v as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(o).sort()) if (o[k] !== undefined) out[k] = sortKeys(o[k])
  return out
}

function atomicWrite(p: string, data: Buffer | string): void {
  mkdirSync(dirname(p), { recursive: true })
  const tmp = `${p}.tmp-${process.pid}`
  writeFileSync(tmp, data)
  renameSync(tmp, p)
}

/**
 * 打包：inputDir → opts.outFile（.bpkg）。
 * 失败抛 BrError('PACK_BUILD')。
 */
export async function buildPack(inputDir: string, opts: BuildPackOptions): Promise<BuildPackResult> {
  if (!isPackId(opts.packId)) throw new BrError('PACK_BUILD', `invalid packId '${String(opts.packId)}'`)
  if (!isValidVersion(opts.version)) throw new BrError('PACK_BUILD', `invalid version '${String(opts.version)}'`)
  const minPrevVersion = opts.minPrevVersion ?? '0.0.0'
  if (!isValidVersion(minPrevVersion)) throw new BrError('PACK_BUILD', `invalid minPrevVersion '${String(minPrevVersion)}'`)
  if (typeof opts.builtAt !== 'string' || Number.isNaN(Date.parse(opts.builtAt))) throw new BrError('PACK_BUILD', `invalid builtAt '${String(opts.builtAt)}'`)
  if (typeof opts.privateKeyPem !== 'string' || opts.privateKeyPem.length === 0) throw new BrError('PACK_BUILD', 'privateKeyPem is required')
  if (typeof opts.keyId !== 'string' || opts.keyId.length === 0) throw new BrError('PACK_BUILD', 'keyId is required')

  const rawRows: unknown = opts.entries !== undefined ? opts.entries : readEntriesInput(inputDir, opts.entriesFile ?? '')
  if (!Array.isArray(rawRows)) throw new BrError('PACK_BUILD', `entries must be an array (got ${Array.isArray(rawRows) ? 'array' : typeof rawRows})`)
  const entries = rawRows.map((r: unknown, i: number) => normalizeEntry(r, opts.packId, i))
  const ids = new Set<string>()
  for (const e of entries) {
    if (ids.has(e.entryId)) throw new BrError('PACK_BUILD', `duplicate entryId '${e.entryId}'`)
    ids.add(e.entryId)
  }
  const entriesText = entriesToJsonl(entries)

  let originsText: string
  if (typeof opts.origins === 'string') originsText = opts.origins
  else if (Array.isArray(opts.origins)) {
    opts.origins.forEach((o, i) => {
      if (!isPlainObject(o)) throw new BrError('PACK_BUILD', `origins[${i}]: not an object`)
    })
    originsText = originsToJsonl(opts.origins as PackOrigin[])
  } else if (opts.origins !== undefined) {
    throw new BrError('PACK_BUILD', `origins must be an array or JSONL string (got ${typeof opts.origins})`)
  } else {
    const p = resolve(inputDir, 'origins.jsonl')
    originsText = existsSync(p) ? readFileSync(p, 'utf8') : ''
  }
  // origins 每行必须是 JSON object（空行允许）——与 verifyPack 同口径，避免「buildPack 成功但 verify 拒」
  const originRows = parseJsonlText(originsText, 'origins.jsonl')
  for (let i = 0; i < originRows.length; i++) {
    if (!isPlainObject(originRows[i])) throw new BrError('PACK_BUILD', `origins.jsonl: line ${i + 1} is not a JSON object`)
  }

  const entriesGz = gzipSync(Buffer.from(entriesText, 'utf8'), { level: 9 })
  const indexSqlite = buildIndexSqlite(entries)

  const sha: Record<string, string> = {
    [MEMBER_ENTRIES]: sha256(entriesGz),
    [MEMBER_INDEX]: sha256(indexSqlite),
    [MEMBER_ORIGINS]: sha256(Buffer.from(originsText, 'utf8')),
  }

  const manifest: PackManifest = {
    packId: opts.packId,
    version: opts.version,
    minPrevVersion,
    builtAt: opts.builtAt,
    entries: entries.length,
    sha,
  }
  if (opts.kind !== undefined) manifest.kind = opts.kind
  if (opts.profile !== undefined) manifest.profile = opts.profile
  manifest.keyId = opts.keyId
  if (opts.profile !== undefined) {
    const baseline = assertPackBaselines(manifest, entries)
    if (!baseline.ok) {
      throw new BrError('PACK_BUILD', `pack baseline gate failed (${opts.packId}/${opts.profile}): ${baseline.gaps.join('; ')}`)
    }
  }
  if (opts.signedOffBy !== undefined) manifest.signedOffBy = opts.signedOffBy
  if (opts.countersignedBy !== undefined) manifest.countersignedBy = opts.countersignedBy
  if (opts.signedOffAt !== undefined) manifest.signedOffAt = opts.signedOffAt
  if (opts.signedOffBy !== undefined) {
    const given = opts.signedOffSha256
    manifest.signedOffSha256 = given !== undefined ? given : packContentSha256(entriesText, originsText)
  } else if (opts.signedOffSha256 !== undefined) {
    manifest.signedOffSha256 = opts.signedOffSha256
  }

  const manifestRaw = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  const signature = signBytes(opts.privateKeyPem, manifestRaw) // base64
  const zip = zipWrite([
    { name: MEMBER_MANIFEST, data: manifestRaw },
    { name: MEMBER_ENTRIES, data: entriesGz },
    { name: MEMBER_INDEX, data: indexSqlite },
    { name: MEMBER_ORIGINS, data: Buffer.from(originsText, 'utf8') },
    { name: MEMBER_SIGNATURE, data: Buffer.from(signature, 'utf8') },
  ])
  const outFile = resolve(opts.outFile)
  atomicWrite(outFile, zip)
  return { file: outFile, sha256: sha256(zip), manifest }
}
