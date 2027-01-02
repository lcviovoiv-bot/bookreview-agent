/**
 * src/pack/verify.ts —— .bpkg 验签（B2-03；v1.7 §5.2 签名与信任 / 防回滚）。
 *
 * verifyPack(file, trust) 做完全部确定性校验，任一项不符返回 `{ ok:false, reason }`（不抛错）：
 *   1. zip 可读；成员集合**恰为** 5 个固定成员 manifest.json / entries.jsonl.gz / index.sqlite / origins.jsonl / signature.bin（无重名 / 无多余 / 无缺失）
 *   2. manifest.json 结构合法（packId ∈ PACK_IDS、version / minPrevVersion 是合法版本号、builtAt、entries 计数、sha 表）
 *   3. manifest.sha 绑定：成员文件原始字节的 sha256 必须与 manifest.sha[成员名] 一致
 *   4. 签名：signature.bin 必须是 88 字节规范 base64（解码恰 64 字节、重新编码逐字符相同，不做 trim），
 *      且是 trust.current 公钥对 **manifest.json 原始字节** 的 ed25519 有效签名
 *   5. entries.jsonl.gz 可 gunzip、逐行 JSON 合法、每条 PackEntry 形状合法、entryId 唯一、
 *      packId 与 manifest.packId 一致、条数 === manifest.entries
 *   6. origins.jsonl 逐行 JSON 合法（每行一个对象）
 *   7. 版本合法：compareVersions(version, minPrevVersion) >= 0
 *
 * 审签（signedOff）不参与 ok/false 判定 —— 未审签包是「只读不裁决」，不是损坏包：
 *   - 非 M-K2N：验签通过即 signedOff:true（未给审签字段）。
 *   - M-K2N（以及任何给了审签字段的包）：需 signedOffBy + countersignedBy（A/B 角，二人不同）
 *     + signedOffAt（ISO 时间）+ signedOffSha256 === packContentSha256(entries 文本, origins 文本)；
 *     任一缺失 / 不符 → signedOff:false（不抛错；loadPack 照常返回）。
 */
import { gunzipSync } from 'node:zlib'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { sha256 } from '../util/hash.ts'
import { zipRead } from '../util/zip.ts'
import { currentPublicKey, verifySignature, validateTrustChain, ED25519_SIG_BASE64_LEN } from './trust.ts'
import { isPackId } from './types.ts'
import type { PackEntry, PackManifest, PackOrigin, TrustFile } from './types.ts'
import { compareVersions, isValidVersion } from './version.ts'
import { isIsoDateTime, isPlainObject } from './validate.ts'

export const MEMBER_MANIFEST = 'manifest.json'
export const MEMBER_ENTRIES = 'entries.jsonl.gz'
export const MEMBER_INDEX = 'index.sqlite'
export const MEMBER_ORIGINS = 'origins.jsonl'
export const MEMBER_SIGNATURE = 'signature.bin'

/** `.bpkg` 固定成员（5）：清单 / 条目 / 索引 / 来源 / 签名。 */
export const PACK_MEMBERS = [MEMBER_MANIFEST, MEMBER_ENTRIES, MEMBER_INDEX, MEMBER_ORIGINS, MEMBER_SIGNATURE] as const

export interface VerifyResult {
  ok: boolean
  /** 第一条失败原因（ok:false 时必填） */
  reason?: string
  /** 机器可判的失败类别（用于 installPack 区分回滚与验签失败） */
  code?: 'ZIP' | 'MISSING_MEMBER' | 'MANIFEST' | 'SHA' | 'SIGNATURE' | 'ENTRIES' | 'ORIGINS' | 'VERSION_BELOW_MIN' | 'READ'
  manifest?: PackManifest
  entries?: PackEntry[]
  origins?: PackOrigin[]
  /** 审签是否有效（仅 ok:true 时有意义） */
  signedOff?: boolean
  /** 整个 .bpkg 文件的 sha256（hex） */
  sha256?: string
  /** 解压后的 entries.jsonl 文本（审签 sha 的计算输入） */
  entriesText?: string
  /** origins.jsonl 文本（审签 sha 的计算输入） */
  originsText?: string
}

/** 审签内容 sha256：由 entries.jsonl 解压文本 + origins.jsonl 文本确定性计算（与 manifest 无关，可先算后签）。 */
export function packContentSha256(entriesText: string, originsText: string): string {
  return sha256(`bookreview.pack-content/1\n${entriesText}\n${originsText}`)
}

/** 返回审签无效的原因；有效返回 null。 */
export function signedOffProblem(manifest: PackManifest, entriesText: string, originsText: string): string | null {
  const m = manifest as unknown as Record<string, unknown>
  const hasAny = m.signedOffBy !== undefined || m.countersignedBy !== undefined || m.signedOffAt !== undefined || m.signedOffSha256 !== undefined
  if (!hasAny) return manifest.packId === 'M-K2N' ? 'M-K2N requires signedOffBy/countersignedBy/signedOffAt/signedOffSha256' : null
  if (typeof m.signedOffBy !== 'string' || m.signedOffBy.trim() === '') return 'signedOffBy missing'
  if (typeof m.countersignedBy !== 'string' || m.countersignedBy.trim() === '') return 'countersignedBy missing (A/B dual sign required)'
  if (m.countersignedBy.trim() === m.signedOffBy.trim()) return 'countersignedBy must differ from signedOffBy'
  if (!isIsoDateTime(m.signedOffAt)) return 'signedOffAt invalid (need ISO datetime)'
  if (typeof m.signedOffSha256 !== 'string' || m.signedOffSha256.length === 0) return 'signedOffSha256 missing'
  const actual = packContentSha256(entriesText, originsText)
  if (m.signedOffSha256 !== actual) return `signedOffSha256 mismatch (manifest ${m.signedOffSha256} != content ${actual})`
  return null
}

/** 把 JSONL 文本切成非空行并逐行 JSON.parse；坏行返回 error 位置。 */
function parseJsonl(text: string): { rows: unknown[]; error?: string } {
  const rows: unknown[] = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i]!.trim()
    if (!t) continue
    try {
      rows.push(JSON.parse(t))
    } catch (e) {
      return { rows, error: `line ${i + 1}: ${e instanceof Error ? e.message : String(e)}` }
    }
  }
  return { rows }
}

function validateEntryRow(v: unknown, manifestPackId: string, idx: number): string | null {
  if (!isPlainObject(v)) return `entry #${idx}: not an object`
  if (typeof v.entryId !== 'string' || v.entryId.length === 0) return `entry #${idx}: entryId missing`
  if (v.packId !== manifestPackId) return `entry #${idx} (${v.entryId}): packId '${String(v.packId)}' != manifest '${manifestPackId}'`
  if (typeof v.kind !== 'string' || v.kind.length === 0) return `entry #${idx} (${v.entryId}): kind missing`
  if (v.text !== undefined && typeof v.text !== 'string') return `entry #${idx} (${v.entryId}): text must be a string`
  if (v.pattern !== undefined && typeof v.pattern !== 'string') return `entry #${idx} (${v.entryId}): pattern must be a string`
  if (!isPlainObject(v.meta)) return `entry #${idx} (${v.entryId}): meta must be an object`
  return null
}

function validateManifestShape(m: unknown): string | null {
  if (!isPlainObject(m)) return 'manifest: not an object'
  if (!isPackId(m.packId)) return `manifest: invalid packId '${String(m.packId)}'`
  if (!isValidVersion(m.version)) return `manifest: invalid version '${String(m.version)}'`
  if (!isValidVersion(m.minPrevVersion)) return `manifest: invalid minPrevVersion '${String(m.minPrevVersion)}'`
  if (typeof m.builtAt !== 'string' || Number.isNaN(Date.parse(m.builtAt))) return `manifest: invalid builtAt '${String(m.builtAt)}'`
  if (typeof m.entries !== 'number' || !Number.isInteger(m.entries) || m.entries < 0) return 'manifest: entries must be a non-negative integer'
  if (!isPlainObject(m.sha)) return 'manifest: sha must be an object'
  for (const [k, v] of Object.entries(m.sha)) if (typeof v !== 'string') return `manifest: sha['${k}'] must be a hex string`
  return null
}

/** 对已读入内存的 .bpkg 字节做全部校验。 */
export function verifyPackBytes(buf: Buffer, trust: TrustFile, file = '<memory>'): VerifyResult {
  const fail = (reason: string, code: VerifyResult['code'] = 'MANIFEST'): VerifyResult => ({ ok: false, code, reason, sha256: sha256(buf) })
  let rawEntries: { name: string; data: Buffer }[]
  try {
    rawEntries = zipRead(buf)
  } catch (e) {
    return fail(`not a valid .bpkg zip (${file}): ${e instanceof Error ? e.message : String(e)}`, 'ZIP')
  }
  // 成员集合必须恰为 5 个固定成员：无重名、无多余成员、无缺失
  const seenNames = new Set<string>()
  for (const e of rawEntries) {
    if (seenNames.has(e.name)) return fail(`duplicate zip member: ${e.name}`, 'ZIP')
    seenNames.add(e.name)
  }
  for (const name of PACK_MEMBERS) if (!seenNames.has(name)) return fail(`missing member: ${name}`, 'MISSING_MEMBER')
  for (const name of seenNames) {
    if (!(PACK_MEMBERS as readonly string[]).includes(name)) return fail(`unexpected zip member: ${name} (only ${PACK_MEMBERS.join(' / ')} allowed)`, 'ZIP')
  }
  const members = new Map(rawEntries.map((e) => [e.name, e.data]))
  if (rawEntries.length !== PACK_MEMBERS.length) return fail(`zip has ${rawEntries.length} members, expected exactly ${PACK_MEMBERS.length}`, 'ZIP')

  const manifestRaw = members.get(MEMBER_MANIFEST)!
  let parsedManifest: unknown
  try {
    parsedManifest = JSON.parse(manifestRaw.toString('utf8'))
  } catch (e) {
    return fail(`manifest.json is not valid JSON: ${e instanceof Error ? e.message : String(e)}`)
  }
  const shape = validateManifestShape(parsedManifest)
  if (shape) return fail(shape)
  const manifest = parsedManifest as unknown as PackManifest

  // manifest.sha 绑定：成员原始字节 sha256
  for (const name of [MEMBER_ENTRIES, MEMBER_INDEX, MEMBER_ORIGINS] as const) {
    const declared = manifest.sha[name]
    if (typeof declared !== 'string' || declared.length === 0) return fail(`manifest.sha['${name}'] missing`)
    const actual = sha256(members.get(name)!)
    if (declared !== actual) return fail(`sha256 mismatch for ${name}: manifest ${declared} != actual ${actual}`, 'SHA')
  }
  // D-117（F-16）：manifest.sha 只允许绑定三个内容成员（entries / index / origins）。
  // manifest.json 不能对自己声明 sha（旧实现静默跳过）；signature.bin 由「对 manifest 原始字节验签」绑定，
  // 也不得出现在 sha 表里（否则循环自证）。表里出现其它名字 → 拒。
  const SHA_BOUND = new Set<string>([MEMBER_ENTRIES, MEMBER_INDEX, MEMBER_ORIGINS])
  for (const [name, declared] of Object.entries(manifest.sha)) {
    if (name === MEMBER_MANIFEST) return fail(`manifest.sha must not declare '${MEMBER_MANIFEST}' (manifest cannot hash itself)`, 'SHA')
    if (name === MEMBER_SIGNATURE) return fail(`manifest.sha must not declare '${MEMBER_SIGNATURE}' (signature is bound by signing the manifest)`, 'SHA')
    const data = members.get(name)
    if (!data) return fail(`manifest.sha declares unknown member '${name}'`)
    if (!SHA_BOUND.has(name)) return fail(`manifest.sha declares non-content member '${name}'`)
    if (sha256(data) !== declared) return fail(`sha256 mismatch for ${name}`, 'SHA')
  }

  // 签名：trust.current 公钥对 manifest.json 原始字节验签
  // D-117（F-16）：传入的内存 trust 对象同样要走「旧钥签新钥」链校验（此前只有 loadTrust 读盘时校验）
  const chainErrors = validateTrustChain(trust)
  if (chainErrors.length > 0) return fail(`trust chain invalid: ${chainErrors.join('；')}`, 'SIGNATURE')
  let pub: string
  try {
    pub = currentPublicKey(trust)
  } catch (e) {
    return fail(`trust: ${e instanceof Error ? e.message : String(e)}`)
  }
  // signature.bin 严格校验：不加 trim、不靠宽松 base64 —— 字节必须恰为 64 字节规范 base64（88 字符），
  // 重新编码后逐字符相同；尾字节改一格 / 追加垃圾 / 前后换行一律拒。
  const sigRaw = members.get(MEMBER_SIGNATURE)!
  if (sigRaw.length === 0) return fail('signature.bin is empty', 'SIGNATURE')
  const sig = sigRaw.toString('utf8')
  if (Buffer.byteLength(sig, 'utf8') !== sigRaw.length || sigRaw.length !== ED25519_SIG_BASE64_LEN) {
    return fail(`signature.bin: must be exactly ${ED25519_SIG_BASE64_LEN} bytes of canonical base64 (got ${sigRaw.length} bytes)`, 'SIGNATURE')
  }
  if (!/^[A-Za-z0-9+/]{86}==$/.test(sig) || Buffer.from(sig, 'base64').toString('base64') !== sig) {
    return fail('signature.bin: not canonical base64 for a 64-byte ed25519 signature', 'SIGNATURE')
  }
  if (!verifySignature(pub, manifestRaw, sig)) return fail(`signature invalid: manifest.json is not signed by trust.current ('${String(trust?.current)}')`, 'SIGNATURE')

  // entries.jsonl.gz
  let entriesRaw: Buffer
  try {
    entriesRaw = gunzipSync(members.get(MEMBER_ENTRIES)!)
  } catch (e) {
    return fail(`entries.jsonl.gz: gunzip failed (${e instanceof Error ? e.message : String(e)})`, 'ENTRIES')
  }
  const entriesText = entriesRaw.toString('utf8')
  const entriesParsed = parseJsonl(entriesText)
  if (entriesParsed.error) return fail(`entries.jsonl: invalid JSON at ${entriesParsed.error}`, 'ENTRIES')
  const seen = new Set<string>()
  for (let i = 0; i < entriesParsed.rows.length; i++) {
    const r = entriesParsed.rows[i]
    const bad = validateEntryRow(r, manifest.packId, i)
    if (bad) return fail(bad, 'ENTRIES')
    const id = (r as PackEntry).entryId
    if (seen.has(id)) return fail(`entries.jsonl: duplicate entryId '${id}'`, 'ENTRIES')
    seen.add(id)
  }
  if (entriesParsed.rows.length !== manifest.entries) {
    return fail(`manifest.entries (${manifest.entries}) != actual entries (${entriesParsed.rows.length})`, 'ENTRIES')
  }

  // origins.jsonl
  const originsText = members.get(MEMBER_ORIGINS)!.toString('utf8')
  const originsParsed = parseJsonl(originsText)
  if (originsParsed.error) return fail(`origins.jsonl: invalid JSON at ${originsParsed.error}`, 'ORIGINS')
  for (let i = 0; i < originsParsed.rows.length; i++) {
    if (!isPlainObject(originsParsed.rows[i])) return fail(`origins.jsonl: line ${i + 1} is not an object`, 'ORIGINS')
  }

  // index.sqlite：node:sqlite 可读 + 表结构齐全（FTS5 + 拼音/笔画/别名），entryId 必须属于本包条目
  const indexRaw = members.get(MEMBER_INDEX)!
  let indexDb: DatabaseSync | null = null
  try {
    indexDb = new DatabaseSync(':memory:')
    indexDb.deserialize(new Uint8Array(indexRaw))
    for (const table of ['entries', 'entries_fts', 'pinyin_index', 'stroke_index', 'alias_index']) {
      const row = indexDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)
      if (!row) return fail(`index.sqlite: missing table '${table}'`, 'ENTRIES')
    }
    const indexed = new Set(indexDb.prepare('SELECT entryId FROM entries').all().map((r) => String(r['entryId'])))
    for (const id of seen) if (!indexed.has(id)) return fail(`index.sqlite: missing entryId '${id}'`, 'ENTRIES')
    for (const id of indexed) if (!seen.has(id)) return fail(`index.sqlite: unexpected entryId '${id}'`, 'ENTRIES')
  } catch (e) {
    return fail(`index.sqlite: invalid database (${e instanceof Error ? e.message : String(e)})`, 'ENTRIES')
  } finally {
    indexDb?.close()
  }

  // 版本合法：version >= minPrevVersion
  if (compareVersions(manifest.version, manifest.minPrevVersion) < 0) {
    const reason = `version ${manifest.version} is below minPrevVersion ${manifest.minPrevVersion}`
    return { ok: false, code: 'VERSION_BELOW_MIN', reason, sha256: sha256(buf) }
  }

  const signedOff = signedOffProblem(manifest, entriesText, originsText) === null
  return {
    ok: true,
    manifest,
    entries: entriesParsed.rows as PackEntry[],
    origins: originsParsed.rows as PackOrigin[],
    signedOff,
    sha256: sha256(buf),
    entriesText,
    originsText,
  }
}

/** 验签入口：只读文件 + trust（trust.current 公钥），不抛错。 */
export function verifyPack(file: string, trust: TrustFile): VerifyResult {
  let buf: Buffer
  try {
    buf = readFileSync(file)
  } catch (e) {
    return { ok: false, code: 'READ', reason: `cannot read pack file ${file}: ${e instanceof Error ? e.message : String(e)}` }
  }
  return verifyPackBytes(buf, trust, file)
}
