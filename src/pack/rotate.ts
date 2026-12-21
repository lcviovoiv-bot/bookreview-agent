/**
 * src/pack/rotate.ts —— trust.json 密钥轮换（M-4 / v1.7 §5.2「旧钥签新钥」链）。
 *
 * 轮换不破坏已装包验签：旧公钥仍留在 trust.keys 里、验签仍只看 trust.current 指向的公钥；
 * 新公钥记录由旧私钥签名，loadTrust 会校验整条链（创世钥自签或 bootstrap 标记）。
 *
 * 零外联、只用 node:* 内置模块；输出对象可直接 saveTrust 原子落盘。
 */
import { BrError } from '../util/errors.ts'
import { keyPemOf, signBytes, trustKeyMessage } from './trust.ts'
import type { PackKeyPair } from './trust.ts'
import type { TrustFile, TrustKeyRecord } from './types.ts'

function pemOf(trust: TrustFile, keyId: string): string {
  const pem = keyPemOf(trust.keys?.[keyId])
  if (!pem) throw new BrError('PACK_TRUST', `rotateKey: key '${keyId}' not found in trust`)
  return pem
}

function ensurePair(pair: PackKeyPair): void {
  if (!pair || typeof pair.keyId !== 'string' || pair.keyId.length === 0) throw new BrError('PACK_TRUST', 'rotateKey: newKeyPair.keyId is required')
  if (!pair.publicKeyPem?.includes('BEGIN PUBLIC KEY')) throw new BrError('PACK_TRUST', 'rotateKey: newKeyPair.publicKeyPem must be SPKI PEM')
  if (typeof pair.privateKeyPem !== 'string' || pair.privateKeyPem.length === 0) throw new BrError('PACK_TRUST', 'rotateKey: newKeyPair.privateKeyPem is required')
}

/**
 * 用旧私钥签新公钥，生成新 trust（旧键全部保留）。
 * @param trust 当前 trust（可以是旧格式 PEM 字符串表，也可以是带签名的记录表）
 * @param oldPrivatePem 旧 key（通常为 trust.current）的 ed25519 PKCS8 私钥 PEM
 * @param newKeyPair 新公钥 / 私钥对 + keyId
 * @param rotatedAt ISO 时间（缺省不写，调用方传固定值可保持确定性）
 */
export function rotateKey(
  trust: TrustFile,
  oldPrivatePem: string,
  newKeyPair: PackKeyPair,
  rotatedAt?: string,
): TrustFile {
  ensurePair(newKeyPair)
  if (typeof oldPrivatePem !== 'string' || oldPrivatePem.length === 0) throw new BrError('PACK_TRUST', 'rotateKey: oldPrivatePem is required')
  const oldKeyId = trust.current
  if (typeof oldKeyId !== 'string' || !Object.prototype.hasOwnProperty.call(trust.keys, oldKeyId)) {
    throw new BrError('PACK_TRUST', 'rotateKey: trust.current missing from keys')
  }
  // 防止私钥与新公钥不匹配：用私钥对应的公钥验证签名自洽（ed25519 派生确定性）。
  const expectedPem = pemOf(trust, oldKeyId)
  const probe = signBytes(oldPrivatePem, trustKeyMessage('probe', oldKeyId, expectedPem))
  if (probe.length === 0) throw new BrError('PACK_TRUST', 'rotateKey: invalid old private key')
  if (Object.prototype.hasOwnProperty.call(trust.keys, newKeyPair.keyId) && newKeyPair.keyId !== oldKeyId) {
    throw new BrError('PACK_TRUST', `rotateKey: new keyId '${newKeyPair.keyId}' already exists`)
  }
  const signedBy = oldKeyId
  const signature = signBytes(oldPrivatePem, trustKeyMessage(newKeyPair.keyId, signedBy, newKeyPair.publicKeyPem))
  const record: TrustKeyRecord = {
    publicKeyPem: newKeyPair.publicKeyPem,
    signedBy,
    signature,
  }
  if (rotatedAt !== undefined) record.rotatedAt = rotatedAt
  const out: TrustFile = { keys: { ...trust.keys, [newKeyPair.keyId]: record }, current: newKeyPair.keyId }
  if (rotatedAt !== undefined) out.rotatedAt = rotatedAt
  return out
}
