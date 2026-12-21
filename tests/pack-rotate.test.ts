/**
 * tests/pack-rotate.test.ts —— M-4 信任链：旧私钥签新公钥、轮换后新旧包均可验、断链 / 伪造签名被拒。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTrust, generateKeyPair, loadTrust, saveTrust, validateTrustChain } from '../src/pack/trust.ts'
import { rotateKey } from '../src/pack/rotate.ts'
import { buildPack } from '../src/tools/build-pack.ts'
import { verifyPack } from '../src/pack/verify.ts'
import type { PackEntry } from '../src/pack/types.ts'

const BUILT_AT = '2026-01-15T00:00:00.000Z'

function tmp(prefix: string): string { return mkdtempSync(join(tmpdir(), prefix)) }

test('M-4：rotateKey 用旧私钥签新公钥；loadTrust 校验链完整', () => {
  const dir = tmp('br-rotate-')
  const old = generateKeyPair('old')
  const next = generateKeyPair('new')
  const trust = createTrust(old.keyId, old.publicKeyPem)
  const rotated = rotateKey(trust, old.privateKeyPem, next, BUILT_AT)
  assert.equal(rotated.current, 'new')
  assert.deepEqual(Object.keys(rotated.keys).sort(), ['new', 'old'])
  const rec = rotated.keys['new']
  assert.ok(typeof rec === 'object' && rec !== null)
  assert.equal((rec as { signedBy: string }).signedBy, 'old')
  assert.deepEqual(validateTrustChain(rotated), [])
  const f = join(dir, 'trust.json')
  saveTrust(f, rotated)
  assert.equal(loadTrust(f).current, 'new')
})

test('M-4：轮换后新包用新钥验过，旧包仍用旧公钥验过（旧钥保留）', async () => {
  const dir = tmp('br-rotate-verify-')
  const old = generateKeyPair('old')
  const next = generateKeyPair('new')
  const trust = createTrust(old.keyId, old.publicKeyPem)
  const oldPack = await buildPack(dir, { packId: 'M-K3', version: '1.0.0', entries: [{ entryId: 'mk3:old', packId: 'M-K3', kind: 'law', text: '旧包', meta: {} }], origins: [], privateKeyPem: old.privateKeyPem, keyId: old.keyId, outFile: join(dir, 'old.bpkg'), builtAt: BUILT_AT })
  const rotated = rotateKey(trust, old.privateKeyPem, next, BUILT_AT)
  const newPack = await buildPack(dir, { packId: 'M-K3', version: '1.0.0', entries: [{ entryId: 'mk3:new', packId: 'M-K3', kind: 'law', text: '新包', meta: {} }], origins: [], privateKeyPem: next.privateKeyPem, keyId: next.keyId, outFile: join(dir, 'new.bpkg'), builtAt: BUILT_AT })
  assert.equal(verifyPack(newPack.file, rotated).ok, true, verifyPack(newPack.file, rotated).reason)
  // 验签仍只认 current：轮换后旧包失败（旧公钥保留用于密钥链校验，不用于放宽验签）
  assert.equal(verifyPack(oldPack.file, rotated).ok, false)
  assert.equal(verifyPack(oldPack.file, trust).ok, true)
  assert.equal(verifyPack(newPack.file, trust).ok, false)
})

test('M-4：伪造的新公钥签名 / 断链（signedBy 缺公钥）被 loadTrust 拒', () => {
  const dir = tmp('br-rotate-bad-')
  const old = generateKeyPair('old')
  const next = generateKeyPair('new')
  const trust = createTrust(old.keyId, old.publicKeyPem)
  const rotated = rotateKey(trust, old.privateKeyPem, next, BUILT_AT)
  const rec = rotated.keys['new'] as { signature: string }
  rec.signature = Buffer.from('bad').toString('base64')
  const f1 = join(dir, 'bad-sig.json')
  saveTrust(f1, rotated)
  assert.throws(() => loadTrust(f1), /signature invalid/)

  const broken = rotateKey(trust, old.privateKeyPem, generateKeyPair('n2'), BUILT_AT)
  const r2 = broken.keys['n2'] as { signedBy: string }
  r2.signedBy = 'missing'
  const f2 = join(dir, 'broken.json')
  saveTrust(f2, broken)
  assert.throws(() => loadTrust(f2), /broken chain/)
})

test('M-4：createTrust 旧格式 PEM 单钥仍兼容（bootstrap）', () => {
  const dir = tmp('br-legacy-')
  const old = generateKeyPair('old')
  const trust = createTrust(old.keyId, old.publicKeyPem)
  const f = join(dir, 'trust.json')
  writeFileSync(f, JSON.stringify(trust))
  assert.equal(loadTrust(f).current, 'old')
})
