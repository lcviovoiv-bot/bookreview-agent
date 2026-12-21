/**
 * src/pack/trust.ts —— ed25519 签名 / 验签 / 信任文件（B2-03；v1.7 §5.2 签名与信任）。
 *
 *  - 密钥：node:crypto generateKeyPairSync('ed25519')；私钥只在发布方构建机（不入库、不进编辑机），
 *    公钥 → packs/trust.json 的 keys[keyId]（PEM），current 指向当前验签公钥 id。
 *  - 签名对象：manifest.json 的**原始字节**（Buffer）；签名值 base64 存 signature.bin（ASCII）。
 *  - 验签只用 trust.current 的公钥（改 trust.keys 里别的条目不能绕过）。
 *  - 仅 node:* 内置模块。
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import type { KeyObject } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { BrError } from '../util/errors.ts'
import type { TrustFile, TrustKeyRecord } from './types.ts'
import { isPlainObject } from './validate.ts'

export interface PackKeyPair {
  keyId: string
  publicKeyPem: string
  privateKeyPem: string
}

/** 生成一对 ed25519 密钥（PEM / SPKI + PKCS8）。开发期 / 测试用；真实私钥不进仓库。 */
export function generateKeyPair(keyId = 'dev-key-1'): PackKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    keyId,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  }
}

function toBytes(data: string | Uint8Array): Buffer {
  return typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data)
}

function privateKey(pem: string): KeyObject {
  try {
    const k = createPrivateKey(pem)
    if (k.asymmetricKeyType !== 'ed25519') throw new Error(`unexpected key type ${String(k.asymmetricKeyType)}`)
    return k
  } catch (e) {
    throw new BrError('PACK_TRUST', `invalid ed25519 private key: ${e instanceof Error ? e.message : String(e)}`)
  }
}

function publicKey(pem: string): KeyObject {
  const k = createPublicKey(pem)
  if (k.asymmetricKeyType !== 'ed25519') throw new Error(`unexpected key type ${String(k.asymmetricKeyType)}`)
  return k
}

/** 用 ed25519 私钥对 data 的原始字节签名，返回 base64。 */
export function signBytes(privateKeyPem: string, data: string | Uint8Array): string {
  return sign(null, toBytes(data), privateKey(privateKeyPem)).toString('base64')
}

/** ed25519 原始签名长度（字节）。 */
export const ED25519_SIG_BYTES = 64
/** 64 字节规范 base64 的长度（88 字符，带 '==' 填充）。 */
export const ED25519_SIG_BASE64_LEN = 88

/**
 * 用 ed25519 公钥验签（sig 为 base64）。任何异常（坏公钥 / 坏 base64 / 空签名）→ false。
 * 严格：sig 必须是**规范 base64**（无空白 / 无换行 / 无尾随垃圾，重新编码后逐字符相同）且解码恰为 64 字节；
 * 否则一律 false（尾字节追加 / 改填充 / 加换行都拒）。
 */
export function verifySignature(publicKeyPem: string, data: string | Uint8Array, sig: string): boolean {
  if (typeof publicKeyPem !== 'string' || publicKeyPem.length === 0) return false
  if (typeof sig !== 'string' || sig.length === 0) return false
  if (sig.length !== ED25519_SIG_BASE64_LEN) return false
  try {
    const raw = Buffer.from(sig, 'base64')
    if (raw.length !== ED25519_SIG_BYTES) return false
    if (raw.toString('base64') !== sig) return false // 规范 base64 精确比对（宽松解码的别名一律拒）
    return verify(null, toBytes(data), publicKey(publicKeyPem), raw)
  } catch {
    return false
  }
}

/** 兼容旧 trust：PEM 字符串视为 bootstrap 公钥（验签继续可用）。 */
export function keyPemOf(v: string | TrustKeyRecord | undefined): string {
  if (typeof v === 'string') return v
  return v && typeof v.publicKeyPem === 'string' ? v.publicKeyPem : ''
}

/** 公钥记录签名消息（固定字段序 + LF；UTF-8 字节签名）。 */
export function trustKeyMessage(keyId: string, signedBy: string, publicKeyPem: string): string {
  return `bookreview.trust-key/1\n${keyId}\n${signedBy}\n${publicKeyPem}`
}

/** 取 trust.current 指向的验签公钥 PEM；trust 不合法抛 BrError('PACK_TRUST')。 */
export function currentPublicKey(trust: TrustFile): string {
  if (!isPlainObject(trust)) throw new BrError('PACK_TRUST', 'trust is not an object')
  const t = trust as unknown as TrustFile
  const pem = keyPemOf(t.keys?.[t.current])
  if (typeof t.current !== 'string' || !isPlainObject(t.keys) || pem.length === 0) {
    throw new BrError('PACK_TRUST', `trust.current '${String(t.current)}' has no public key`)
  }
  return pem
}

/** 新建 trust 文件（单钥）。 */
export function createTrust(keyId: string, publicKeyPem: string): TrustFile {
  if (typeof keyId !== 'string' || keyId.length === 0) throw new BrError('PACK_TRUST', 'keyId is required')
  if (typeof publicKeyPem !== 'string' || !publicKeyPem.includes('BEGIN PUBLIC KEY')) throw new BrError('PACK_TRUST', 'publicKeyPem must be an SPKI PEM')
  return { keys: { [keyId]: publicKeyPem }, current: keyId }
}

/** 校验 trust 的「旧钥签新钥」链完整性（创世钥自签或 bootstrap 标记；旧格式 PEM 兼容为 bootstrap）。 */
export function validateTrustChain(trust: TrustFile): string[] {
  const errors: string[] = []
  if (!isPlainObject(trust) || !isPlainObject(trust.keys)) return ['trust.keys must be an object']
  const keys = trust.keys as Record<string, string | TrustKeyRecord>
  for (const [kid, v] of Object.entries(keys)) {
    if (typeof v === 'string') {
      if (!v.includes('BEGIN PUBLIC KEY')) errors.push(`trust.keys['${kid}']: invalid PEM`)
      continue // 旧格式单钥 trust：bootstrap 兼容
    }
    if (!isPlainObject(v)) { errors.push(`trust.keys['${kid}']: invalid record`); continue }
    const r = v as TrustKeyRecord
    if (typeof r.publicKeyPem !== 'string' || !r.publicKeyPem.includes('BEGIN PUBLIC KEY')) errors.push(`trust.keys['${kid}']: publicKeyPem invalid`)
    if (typeof r.signedBy !== 'string' || r.signedBy.length === 0) { errors.push(`trust.keys['${kid}']: signedBy missing`); continue }
    const self = r.signedBy === kid
    if (!self && !Object.prototype.hasOwnProperty.call(keys, r.signedBy)) {
      errors.push(`trust.keys['${kid}']: signedBy '${r.signedBy}' missing (broken chain)`)
      continue
    }
    if (self && r.bootstrap === true) continue
    const signerPem = keyPemOf(keys[r.signedBy])
    if (!signerPem) { errors.push(`trust.keys['${kid}']: signer public key missing`); continue }
    const msg = trustKeyMessage(kid, r.signedBy, r.publicKeyPem)
    if (!verifySignature(signerPem, msg, r.signature)) errors.push(`trust.keys['${kid}']: signature invalid (not signed by '${r.signedBy}')`)
  }
  if (typeof trust.current !== 'string' || !Object.prototype.hasOwnProperty.call(keys, trust.current)) errors.push('trust.current missing from keys')
  return errors
}

/** 读 packs/trust.json。结构不合法 / 文件缺失都抛 BrError('PACK_TRUST')。 */
export function loadTrust(path: string): TrustFile {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (e) {
    throw new BrError('PACK_TRUST', `cannot read trust file ${path}: ${e instanceof Error ? e.message : String(e)}`)
  }
  if (!isPlainObject(raw)) throw new BrError('PACK_TRUST', `trust file ${path}: not an object`)
  const keys = raw.keys
  if (!isPlainObject(keys)) throw new BrError('PACK_TRUST', `trust file ${path}: keys must be an object`)
  for (const [k, v] of Object.entries(keys)) {
    if (typeof v !== 'string' && !isPlainObject(v)) throw new BrError('PACK_TRUST', `trust file ${path}: key '${k}' is not a PEM string or record`)
  }
  const current = raw.current
  if (typeof current !== 'string' || (typeof keys[current] !== 'string' && !isPlainObject(keys[current]))) {
    throw new BrError('PACK_TRUST', `trust file ${path}: current must name an existing key`)
  }
  const out: TrustFile = { keys: keys as Record<string, string | TrustKeyRecord>, current }
  if (typeof raw.rotatedAt === 'string') out.rotatedAt = raw.rotatedAt
  const bad = validateTrustChain(out)
  if (bad.length > 0) throw new BrError('PACK_TRUST', `trust file ${path}: ${bad[0]}`)
  return out
}

/** 原子写 packs/trust.json（稳定键序 keys 按 keyId 字典序）。 */
export function saveTrust(path: string, trust: TrustFile): void {
  const t: TrustFile = { keys: {}, current: trust.current }
  for (const k of Object.keys(trust.keys).sort()) t.keys[k] = trust.keys[k]!
  if (trust.rotatedAt !== undefined) t.rotatedAt = trust.rotatedAt
  if (typeof t.keys[t.current] !== 'string' && !isPlainObject(t.keys[t.current])) throw new BrError('PACK_TRUST', 'saveTrust: current must name an existing key')
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(t, null, 2) + '\n', 'utf8')
  renameSync(tmp, path)
}
