/**
 * tests/pack.test.ts —— B2-03 知识包层验收测试（node:test + node:assert）。
 *
 * 覆盖：
 *   1. ed25519：密钥生成 / signBytes → verifySignature 正反例（数据改一字节即验签失败）
 *   2. buildPack → verifyPack → loadPack 往返（manifest.sha 绑定、entries、origins、bytes 级确定性）
 *   3. 篡改：改 entries.jsonl.gz 字节 / 改 manifest.json 字节 / 自签一份带篡改内容的包 → 被拒
 *   4. 回滚：installPack 拒 version 较低 / 相等 / 低于 minPrevVersion（BrError PACK_ROLLBACK）
 *   5. 未审签 M-K2N → loadPack 标 signedOff:false（不抛错）；A/B 角同一人 / sha 不符亦 signedOff:false
 *   6. buildNewsPack 校验：缺 predecessor / position 空 / 未双签 / 超 40 条/日 → 拒（BrError PACK_NEWS）
 *   7. build-mock-packs：产出 packs/（M-K1 含 ≥5 条 non_authoritative definition、M-K2、M-K2N 已审签、
 *      M-K3 2 条、M-K4、trust.json、installed/index.json），幂等（二次运行 sha256 不变）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'

import { zipRead, zipWrite } from '../src/util/zip.ts'
import { BrError } from '../src/util/errors.ts'
import { sha256 } from '../src/util/hash.ts'
import { generateKeyPair, signBytes, verifySignature, createTrust, saveTrust, loadTrust, currentPublicKey } from '../src/pack/trust.ts'
import { verifyPack, packContentSha256, PACK_MEMBERS } from '../src/pack/verify.ts'
import { loadPack, installPack, listInstalled, readInstalledIndex } from '../src/pack/load.ts'
import { compareVersions, isValidVersion } from '../src/pack/version.ts'
import { isIsoDate, isIsoDateTime } from '../src/pack/validate.ts'
import { buildPack } from '../src/tools/build-pack.ts'
import type { PackEntry, PackManifest, TrustFile } from '../src/pack/types.ts'
import { buildNewsPack, validateNews, normalizePosition, validateSignoff, newsContentSha256, verifyOnly, EXACT_TEXT_MAX_CHARS } from '../tools/build-news-pack.ts'
import type { NewsItem, Signoff } from '../tools/build-news-pack.ts'
import { buildMockPacks, mockK2NNews, mockK2NSignoff, MOCK_BUILT_AT, MOCK_SIGNED_OFF_AT } from '../tools/build-mock-packs.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = dirname(HERE)

function tmp(prefix = 'bpkg-'): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function sha256File(p: string): string {
  return createHash('sha256').update(readFileSync(p)).digest('hex')
}

function readZipMap(file: string): Map<string, Buffer> {
  return new Map(zipRead(readFileSync(file)).map((e) => [e.name, e.data]))
}

function writeZipMap(file: string, m: Map<string, Buffer>): void {
  const entries = [...m.entries()].map(([name, data]) => ({ name, data }))
  writeFileSync(file, zipWrite(entries))
}

const KEY = generateKeyPair('test-key-1')
const TRUST: TrustFile = createTrust('test-key-1', KEY.publicKeyPem)

function sampleEntries(packId: 'M-K1' | 'M-K2' | 'M-K3' | 'M-K4' = 'M-K1', n = 3): PackEntry[] {
  const out: PackEntry[] = []
  for (let i = 0; i < n; i++) {
    out.push({
      entryId: `${packId}:e${i}`,
      packId,
      kind: 'typo_pair',
      text: `错词${i}`,
      pattern: `正词${i}`,
      meta: { effectiveFrom: null, note: `项 ${i}` },
    })
  }
  return out
}

interface BuiltPack {
  dir: string
  file: string
  sha256: string
  manifest: PackManifest
  inputDir: string
  trust: TrustFile
}

/** 用 entries.jsonl 目录走一遍 buildPack。opts 可覆盖 version/minPrevVersion/packId/signedOff... */
async function build(inputDir: string, opts: Record<string, unknown> = {}): Promise<BuiltPack> {
  const file = join(inputDir, 'out.bpkg')
  const r = await buildPack(inputDir, {
    outFile: file,
    keyId: KEY.keyId,
    privateKeyPem: KEY.privateKeyPem,
    version: '1.0.0',
    minPrevVersion: '0.0.0',
    packId: 'M-K1',
    builtAt: '2026-01-01T00:00:00.000Z',
    ...opts,
  } as never)
  const trust = (opts.trust as TrustFile | undefined) ?? TRUST
  return { dir: inputDir, file: r.file, sha256: r.sha256, manifest: r.manifest, inputDir, trust }
}

function entriesDir(entries: PackEntry[], extraFiles: Record<string, string> = {}): string {
  const d = tmp('bpkg-in-')
  writeFileSync(join(d, 'entries.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')
  for (const [name, content] of Object.entries(extraFiles)) writeFileSync(join(d, name), content, 'utf8')
  return d
}

// ---------------------------------------------------------------- 1. trust / ed25519

test('ed25519: keypair + signBytes/verifySignature 正反例', () => {
  const kp = generateKeyPair('k1')
  assert.ok(kp.publicKeyPem.includes('BEGIN PUBLIC KEY'))
  assert.ok(kp.privateKeyPem.includes('BEGIN PRIVATE KEY'))
  const data = Buffer.from('manifest-bytes\n', 'utf8')
  const sig = signBytes(kp.privateKeyPem, data)
  assert.ok(typeof sig === 'string' && sig.length > 20)
  assert.equal(verifySignature(kp.publicKeyPem, data, sig), true)
  // 数据改一字节 → 验签失败
  const bad = Buffer.from(data)
  bad[0] = bad[0]! ^ 0x01
  assert.equal(verifySignature(kp.publicKeyPem, bad, sig), false)
  // 用别的钥匙验 → 失败
  const other = generateKeyPair('k2')
  assert.equal(verifySignature(other.publicKeyPem, data, sig), false)
  // 坏签名 / 空签名 → false 不抛
  assert.equal(verifySignature(kp.publicKeyPem, data, 'not-base64!!'), false)
  assert.equal(verifySignature(kp.publicKeyPem, data, ''), false)
  // 签名字符串数据与 Buffer 等价
  assert.equal(verifySignature(kp.publicKeyPem, 'abc', signBytes(kp.privateKeyPem, 'abc')), true)
  // 确定性：同一私钥同一数据 → 同一签名（ed25519 纯函数）
  assert.equal(signBytes(kp.privateKeyPem, data), sig)
})

test('trust: saveTrust/loadTrust 往返，current 必须是已有 key', () => {
  const d = tmp('bpkg-trust-')
  const p = join(d, 'trust.json')
  const t: TrustFile = { keys: { 'k2': KEY.publicKeyPem, 'k1': KEY.publicKeyPem }, current: 'k1' }
  saveTrust(p, t)
  const raw = JSON.parse(readFileSync(p, 'utf8'))
  assert.deepEqual(Object.keys(raw.keys), ['k1', 'k2']) // 稳定键序
  assert.equal(raw.current, 'k1')
  const back = loadTrust(p)
  assert.equal(back.current, 'k1')
  assert.equal(back.keys['k1'], KEY.publicKeyPem)
  assert.equal(currentPublicKey(back), KEY.publicKeyPem)
  writeFileSync(p, JSON.stringify({ keys: {}, current: 'nope' }))
  assert.throws(() => loadTrust(p), (e: unknown) => e instanceof BrError && e.code === 'PACK_TRUST')
  assert.throws(() => saveTrust(p, { keys: {}, current: 'missing' }), (e: unknown) => e instanceof BrError && e.code === 'PACK_TRUST')
  assert.throws(() => loadTrust(join(d, 'nope.json')), (e: unknown) => e instanceof BrError && e.code === 'PACK_TRUST')
})

test('version: compareVersions / isValidVersion', () => {
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0)
  assert.equal(compareVersions('1.0.1', '1.0.0'), 1)
  assert.equal(compareVersions('1.0.0', '1.0.1'), -1)
  assert.equal(compareVersions('1.10.0', '1.9.0'), 1)
  assert.equal(compareVersions('2.0.0', '1.99.99'), 1)
  assert.equal(compareVersions('1.0', '1.0.0'), 0)
  assert.equal(compareVersions('1.0.0', '1.0'), 0)
  // semver：预发布后缀 < 无后缀
  assert.equal(compareVersions('1.0.0-rc1', '1.0.0'), -1)
  assert.equal(compareVersions('1.0.0', '1.0.0-rc1'), 1)
  assert.equal(compareVersions('1.0.0-rc1', '1.0.0-rc2'), -1)
  assert.equal(compareVersions('1.0.0-rc', '1.0.0-rc.1'), -1)
  assert.equal(compareVersions('1.0.0-alpha', '1.0.0-beta'), -1)
  assert.equal(compareVersions('1.0.0-1', '1.0.0-alpha'), -1) // 数字标识符 < 非数字
  assert.equal(compareVersions('1.0.0-rc1', '1.0.0-rc1'), 0)
  assert.equal(compareVersions('1.0.1-rc1', '1.0.0'), 1) // core 更大就是更大
  assert.equal(compareVersions('1.0.0-rc1', '0.9.9'), 1)
  assert.ok(isValidVersion('1.0.0'))
  assert.ok(isValidVersion('2026.01.15'))
  assert.ok(!isValidVersion(''))
  assert.ok(!isValidVersion('v1.0.0'))
  assert.ok(!isValidVersion('../etc'))
  assert.ok(!isValidVersion(1))
})

test('validate: isIsoDate / isIsoDateTime', () => {
  assert.equal(isIsoDate('2026-01-15'), true)
  assert.equal(isIsoDate('2026-02-30'), false)
  assert.equal(isIsoDate('2026-13-01'), false)
  assert.equal(isIsoDate('2026/01/15'), false)
  assert.equal(isIsoDate('2026-1-5'), false)
  assert.equal(isIsoDateTime('2026-01-15T00:00:00.000Z'), true)
  assert.equal(isIsoDateTime('2026-01-15T08:30+08:00'), true)
  assert.equal(isIsoDateTime('2026-01-15'), false)
  assert.equal(isIsoDateTime('2026-02-30T00:00:00Z'), false)
})

// ---------------------------------------------------------------- 2. build → verify → load 往返

test('build → verify → load 往返：manifest.sha 绑定 + entries/origins 回读', async () => {
  const entries = sampleEntries('M-K1', 3)
  const inputDir = entriesDir(entries, { 'origins.jsonl': JSON.stringify({ entryId: 'M-K1:e0', license: 'internal-dev' }) + '\n' })
  const b = await build(inputDir)
  assert.ok(existsSync(b.file))

  const v = verifyPack(b.file, TRUST)
  assert.equal(v.ok, true, v.reason)
  assert.equal(v.signedOff, true) // 非 M-K2N：验签通过即 signedOff
  assert.equal(v.manifest!.packId, 'M-K1')
  assert.equal(v.manifest!.version, '1.0.0')
  assert.equal(v.manifest!.entries, 3)
  assert.equal(v.manifest!.builtAt, '2026-01-01T00:00:00.000Z')
  assert.equal(v.entries!.length, 3)
  assert.deepEqual(v.entries![0], entries[0])
  assert.equal(v.origins!.length, 1)

  // zip 成员固定 5 个（v1.7 §5：+ index.sqlite）
  const members = [...readZipMap(b.file).keys()].sort()
  assert.deepEqual(members, ['entries.jsonl.gz', 'index.sqlite', 'manifest.json', 'origins.jsonl', 'signature.bin'])
  // manifest.sha 绑定真实成员原始字节
  const map = readZipMap(b.file)
  assert.equal(v.manifest!.sha!['entries.jsonl.gz'], sha256(map.get('entries.jsonl.gz')!))
  assert.equal(v.manifest!.sha!['index.sqlite'], sha256(map.get('index.sqlite')!))
  assert.equal(v.manifest!.sha!['origins.jsonl'], sha256(map.get('origins.jsonl')!))

  const loaded = loadPack(b.file, TRUST)
  assert.equal(loaded.packId, 'M-K1')
  assert.equal(loaded.version, '1.0.0')
  assert.equal(loaded.signedOff, true)
  assert.deepEqual(loaded.entries, entries)
  assert.equal(loaded.manifest.builtAt, b.manifest.builtAt)

  const missing = join(inputDir, 'nope.bpkg')
  const vr = verifyPack(missing, TRUST)
  assert.equal(vr.ok, false)
  assert.ok(vr.reason && vr.reason.includes('cannot read'))
  assert.throws(() => loadPack(missing, TRUST), (e: unknown) => e instanceof BrError && e.code === 'PACK_VERIFY')
})

test('确定性：同输入同 builtAt → 字节完全相同；不同 builtAt → 不同', async () => {
  const entries = sampleEntries('M-K1', 3)
  const d1 = entriesDir(entries)
  const d2 = entriesDir(entries)
  const b1 = await build(d1)
  const b2 = await build(d2)
  assert.equal(b1.sha256, b2.sha256)
  assert.deepEqual(readFileSync(b1.file), readFileSync(b2.file))
  const b3 = await build(d1, { builtAt: '2026-01-02T00:00:00.000Z' })
  assert.notEqual(b3.sha256, b1.sha256)
})

test('buildPack 输入形态：entries.json（数组）+ entriesFile 指定 + origins 数组', async () => {
  const d = tmp('bpkg-json-')
  const entries = sampleEntries('M-K3', 2)
  writeFileSync(join(d, 'my-entries.json'), JSON.stringify(entries), 'utf8')
  const r = await buildPack(d, {
    outFile: join(d, 'm-k3.bpkg'),
    keyId: KEY.keyId,
    privateKeyPem: KEY.privateKeyPem,
    version: '2.0.0',
    minPrevVersion: '1.0.0',
    packId: 'M-K3',
    builtAt: '2026-02-01T00:00:00.000Z',
    entriesFile: 'my-entries.json',
    origins: [{ sourceUrl: 'https://example.gov.cn/law', license: 'public' }],
  })
  const v = verifyPack(r.file, TRUST)
  assert.equal(v.ok, true, v.reason)
  assert.equal(v.manifest!.packId, 'M-K3')
  assert.equal(v.entries!.length, 2)
  assert.equal(v.origins!.length, 1)
  assert.equal(v.origins![0]!.sourceUrl, 'https://example.gov.cn/law')

  // 缺 entries → PACK_BUILD
  const empty = tmp('bpkg-empty-')
  await assert.rejects(
    buildPack(empty, { outFile: join(empty, 'x.bpkg'), keyId: 'k', privateKeyPem: KEY.privateKeyPem, version: '1.0.0', packId: 'M-K1', builtAt: '2026-01-01T00:00:00Z' }),
    (e: unknown) => e instanceof BrError && e.code === 'PACK_BUILD',
  )
  // 非法 packId / 重复 entryId → PACK_BUILD
  await assert.rejects(build(d, { packId: 'M-K9' }), (e: unknown) => e instanceof BrError && e.code === 'PACK_BUILD')
  const dupDir = entriesDir([sampleEntries('M-K1', 1)[0]!, sampleEntries('M-K1', 1)[0]!])
  await assert.rejects(build(dupDir), (e: unknown) => e instanceof BrError && e.code === 'PACK_BUILD')
})

// ---------------------------------------------------------------- 3. 篡改被拒

test('篡改 entries.jsonl.gz 字节 → verify 拒（sha256 不符 / gunzip 失败）', async () => {
  const b = await build(entriesDir(sampleEntries('M-K1', 3)))
  const map = readZipMap(b.file)
  const gz = map.get('entries.jsonl.gz')!
  const tampered = Buffer.from(gz)
  tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff
  map.set('entries.jsonl.gz', tampered)
  const f = join(b.dir, 'tampered-entries.bpkg')
  writeZipMap(f, map)
  const v = verifyPack(f, TRUST)
  assert.equal(v.ok, false)
  assert.ok(v.reason && (v.reason.includes('sha256 mismatch') || v.reason.includes('gunzip')), v.reason)
  assert.throws(() => loadPack(f, TRUST), (e: unknown) => e instanceof BrError && e.code === 'PACK_VERIFY')
})

test('篡改 entries 内容但照实重算 sha（不重签）→ 签名仍拒', async () => {
  const b = await build(entriesDir(sampleEntries('M-K1', 3)))
  const map = readZipMap(b.file)
  const entriesText = readFileSync(join(b.dir, 'entries.jsonl'), 'utf8') + JSON.stringify({ entryId: 'M-K1:evil', packId: 'M-K1', kind: 'typo_pair', text: '偷换', pattern: '偷换', meta: {} }) + '\n'
  map.set('entries.jsonl.gz', gzipSync(Buffer.from(entriesText, 'utf8'), { level: 9 }))
  const manifest = JSON.parse(map.get('manifest.json')!.toString('utf8')) as PackManifest
  manifest.sha['entries.jsonl.gz'] = sha256(map.get('entries.jsonl.gz')!)
  manifest.entries = 4
  map.set('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8'))
  const f = join(b.dir, 'tampered-resha.bpkg')
  writeZipMap(f, map)
  const v = verifyPack(f, TRUST)
  assert.equal(v.ok, false)
  assert.ok(v.reason && v.reason.includes('signature invalid'), v.reason)
})

test('篡改 manifest.json 字节（版本号）→ 签名拒', async () => {
  const b = await build(entriesDir(sampleEntries('M-K1', 3)))
  const map = readZipMap(b.file)
  const text = map.get('manifest.json')!.toString('utf8')
  assert.ok(text.includes('"version": "1.0.0"'))
  map.set('manifest.json', Buffer.from(text.replace('"version": "1.0.0"', '"version": "9.9.9"'), 'utf8'))
  const f = join(b.dir, 'tampered-manifest.bpkg')
  writeZipMap(f, map)
  const v = verifyPack(f, TRUST)
  assert.equal(v.ok, false)
  assert.ok(v.reason && v.reason.includes('signature invalid'), v.reason)
})

test('换一把钥匙自签篡改内容 → 用原 trust 验签被拒', async () => {
  const evil = generateKeyPair('evil-key')
  const d = entriesDir(sampleEntries('M-K1', 3))
  const r = await buildPack(d, {
    outFile: join(d, 'evil.bpkg'), keyId: 'evil-key', privateKeyPem: evil.privateKeyPem,
    version: '1.0.0', packId: 'M-K1', builtAt: '2026-01-01T00:00:00.000Z',
  })
  const v = verifyPack(r.file, TRUST)
  assert.equal(v.ok, false)
  assert.ok(v.reason && v.reason.includes('signature invalid'))
  // 用 evil 自己的 trust 就能验过（证明只是 key 不对）
  assert.equal(verifyPack(r.file, createTrust('evil-key', evil.publicKeyPem)).ok, true)
})

test('缺成员 / 非 zip → ok:false 且给 reason', async () => {
  const b = await build(entriesDir(sampleEntries('M-K1', 2)))
  const map = readZipMap(b.file)
  map.delete('signature.bin')
  const f = join(b.dir, 'missing-sig.bpkg')
  writeZipMap(f, map)
  const v = verifyPack(f, TRUST)
  assert.equal(v.ok, false)
  assert.ok(v.reason && v.reason.includes('missing member'))
  const junk = join(b.dir, 'junk.bpkg')
  writeFileSync(junk, 'not a zip at all')
  const v2 = verifyPack(junk, TRUST)
  assert.equal(v2.ok, false)
  assert.ok(v2.reason && v2.reason.includes('not a valid .bpkg zip'))
})

// ---------------------------------------------------------------- 4. 防回滚 installPack

test('installPack：首次安装 → 升级成功；较低 / 相等版本被拒（PACK_ROLLBACK）', async () => {
  const dir = tmp('bpkg-installed-')
  const v1 = await build(entriesDir(sampleEntries('M-K1', 3)), { version: '1.0.0' })
  const r1 = installPack(v1.file, dir, TRUST, { installedAt: '2026-01-01T00:00:00.000Z' })
  assert.equal(r1.record.version, '1.0.0')
  assert.equal(r1.record.signedOff, true)
  assert.equal(r1.record.file, 'M-K1-1.0.0.bpkg')
  assert.ok(existsSync(join(dir, 'M-K1-1.0.0.bpkg')))
  assert.equal(listInstalled(dir).length, 1)

  const v2 = await build(entriesDir(sampleEntries('M-K1', 4)), { version: '1.1.0', minPrevVersion: '1.0.0' })
  const r2 = installPack(v2.file, dir, TRUST, { installedAt: '2026-01-02T00:00:00.000Z' })
  assert.equal(r2.record.version, '1.1.0')
  assert.equal(listInstalled(dir)[0]!.version, '1.1.0')

  // 回滚到 1.0.0 / 重装 1.1.0 → 拒
  for (const [where, pack] of [['lower', v1], ['equal', v2]] as const) {
    assert.throws(() => installPack(pack.file, dir, TRUST), (e: unknown) => e instanceof BrError && e.code === 'PACK_ROLLBACK', where)
  }
  assert.equal(readInstalledIndex(dir).installed['M-K1']!.version, '1.1.0') // 未被回滚污染
})

test('installPack：version < minPrevVersion 被拒（PACK_ROLLBACK）；篡改包拒不进索引（PACK_VERIFY）', async () => {
  const dir = tmp('bpkg-installed2-')
  const low = await build(entriesDir(sampleEntries('M-K1', 2)), { version: '1.0.0', minPrevVersion: '2.0.0' })
  assert.throws(() => installPack(low.file, dir, TRUST), (e: unknown) => e instanceof BrError && e.code === 'PACK_ROLLBACK')
  assert.equal(listInstalled(dir).length, 0)

  // 跳版：已装 1.0.0，新包 2.0.0 但 minPrevVersion=1.5.0（要求先升到 1.5）→ 契约口径 version >= minPrevVersion 成立 → 允许
  const a = await build(entriesDir(sampleEntries('M-K1', 2)), { version: '1.0.0', minPrevVersion: '0.0.0' })
  installPack(a.file, dir, TRUST)
  const b = await build(entriesDir(sampleEntries('M-K1', 2)), { version: '2.0.0', minPrevVersion: '1.5.0' })
  assert.equal(installPack(b.file, dir, TRUST).record.version, '2.0.0')

  // 篡改包 → PACK_VERIFY，索引不变
  const map = readZipMap(b.file)
  map.set('entries.jsonl.gz', Buffer.from('garbage'))
  const bad = join(dir, 'bad.bpkg')
  writeZipMap(bad, map)
  assert.throws(() => installPack(bad, dir, TRUST), (e: unknown) => e instanceof BrError && e.code === 'PACK_VERIFY')
  assert.equal(readInstalledIndex(dir).installed['M-K1']!.version, '2.0.0')
})

// ---------------------------------------------------------------- 5. 未审签 M-K2N → signedOff:false

function newsItem(over: Partial<NewsItem> = {}): NewsItem {
  return {
    eventId: 'ev-1',
    date: '2026-01-15',
    category: '人事',
    exactText: '某大学干部大会宣布，王明任某大学校长。',
    effectiveFrom: '2020-01-01',
    supersedes: null,
    sourceUrl: 'https://www.example.gov.cn/news/1.htm',
    appointments: [{ person: '王明', org: '某大学', title: '校长', validFrom: '2020-01-01', validTo: null, predecessor: null }],
    formulations: [{ oldPattern: '旧提法', newPattern: '新提法', effectiveFrom: '2020-01-01', sourceEventId: 'ev-1' }],
    enteredBy: '值班编辑A',
    reviewedBy: '复核编辑B',
    reviewedAt: '2026-01-15T01:00:00.000Z',
    ...over,
  }
}

const SIGNOFF: Signoff = { signedOffBy: '值班编辑A', countersignedBy: '复核编辑B', signedOffAt: '2026-01-15T00:00:00.000Z' }

async function buildNews(items: NewsItem[], signoff: Partial<Signoff> | undefined, outDir: string, extra: Record<string, unknown> = {}) {
  return buildNewsPack({
    items,
    outFile: join(outDir, 'news.bpkg'),
    privateKeyPem: KEY.privateKeyPem,
    keyId: KEY.keyId,
    version: '1.0.0',
    builtAt: '2026-01-15T00:00:00.000Z',
    signoff,
    ...extra,
  })
}

test('M-K2N 未审签（无 signedOffBy）→ loadPack signedOff:false，不抛错', async () => {
  const out = tmp('bpkg-news-')
  // 没有审签字段也允许打包（只读不裁决），但要签名有效
  const d = entriesDir([{
    entryId: 'mk2n:ev-1', packId: 'M-K2N', kind: 'affairs', text: '未审签条目',
    meta: { eventId: 'ev-1', date: '2026-01-15', category: '人事', effectiveFrom: '2026-01-15', sourceUrl: 'https://x', exactText: '未审签条目' },
  }])
  const b = await build(d, { packId: 'M-K2N' })
  const v = verifyPack(b.file, TRUST)
  assert.equal(v.ok, true, v.reason) // 未审签不算损坏包
  assert.equal(v.signedOff, false)
  const loaded = loadPack(b.file, TRUST)
  assert.equal(loaded.signedOff, false)
  assert.equal(loaded.entries.length, 1)
  assert.ok(out.length > 0)
})

test('M-K2N 审签不完整：A/B 同一人 / sha 不符 / 缺 countersignedBy → signedOff:false', async () => {
  const entries = [{
    entryId: 'mk2n:ev-1', packId: 'M-K2N', kind: 'affairs', text: 't', meta: { eventId: 'ev-1' },
  }] as PackEntry[]
  const contentSha = packContentSha256(entries.map((e) => JSON.stringify(e)).join('\n') + '\n', '')
  // 正常双签 → signedOff:true（不再有 if 跳过断言；entriesDir 的 JSON 字段序与 normalizeEntry 一致，contentSha 必然匹配）
  const good = await build(entriesDir(entries), {
    packId: 'M-K2N', signedOffBy: 'A', countersignedBy: 'B', signedOffAt: '2026-01-15T00:00:00.000Z', signedOffSha256: contentSha,
  })
  const vg = verifyPack(good.file, TRUST)
  assert.equal(vg.ok, true, vg.reason)
  assert.equal(vg.signedOff, true)
  const samePerson = await build(entriesDir(entries), {
    packId: 'M-K2N', signedOffBy: 'A', countersignedBy: 'A', signedOffAt: '2026-01-15T00:00:00.000Z',
  })
  assert.equal(verifyPack(samePerson.file, TRUST).signedOff, false)
  const badSha = await build(entriesDir(entries), {
    packId: 'M-K2N', signedOffBy: 'A', countersignedBy: 'B', signedOffAt: '2026-01-15T00:00:00.000Z', signedOffSha256: '0'.repeat(64),
  })
  const vb = verifyPack(badSha.file, TRUST)
  assert.equal(vb.ok, true)
  assert.equal(vb.signedOff, false)
  const noCounter = await build(entriesDir(entries), { packId: 'M-K2N', signedOffBy: 'A', signedOffAt: '2026-01-15T00:00:00.000Z' })
  assert.equal(verifyPack(noCounter.file, TRUST).signedOff, false)
})

test('buildNewsPack 双签通过 → signedOff:true；manifest 带 signedOffBy/countersignedBy/signedOffAt/signedOffSha256', async () => {
  const out = tmp('bpkg-news2-')
  const r = await buildNews([newsItem()], SIGNOFF, out)
  const v = verifyPack(r.file, TRUST)
  assert.equal(v.ok, true, v.reason)
  assert.equal(v.signedOff, true)
  assert.equal(v.manifest!.packId, 'M-K2N')
  assert.equal(v.manifest!.signedOffBy, SIGNOFF.signedOffBy)
  assert.equal(v.manifest!.countersignedBy, SIGNOFF.countersignedBy)
  assert.equal(v.manifest!.signedOffAt, SIGNOFF.signedOffAt)
  assert.equal(v.manifest!.signedOffSha256, r.contentSha256)
  assert.equal(v.entries!.length, 1)
  const e = v.entries![0]!
  assert.equal(e.kind, 'affairs')
  assert.equal(e.packId, 'M-K2N')
  assert.equal(e.meta['category'], '人事')
  const aps = e.meta['appointments'] as { position: string; predecessor: string | null }[]
  assert.equal(aps[0]!.position, '某大学·校长')
  assert.equal(aps[0]!.predecessor, null)
  const loaded = loadPack(r.file, TRUST)
  assert.equal(loaded.signedOff, true)
})

// ---------------------------------------------------------------- 6. build-news-pack 校验拒绝

test('buildNewsPack 拒：缺 predecessor（字段缺失）', async () => {
  const out = tmp('bpkg-news3-')
  const bad = newsItem({ appointments: [{ person: '王明', org: '某大学', title: '校长', validFrom: '2020-01-01' } as never] })
  const v = validateNews([bad])
  assert.equal(v.ok, false)
  assert.ok(v.errors.some((e) => e.includes('predecessor')), v.errors.join('; '))
  await assert.rejects(buildNews([bad], SIGNOFF, out), (e: unknown) => e instanceof BrError && e.code === 'PACK_NEWS' && /predecessor/.test(e.message))
  assert.ok(!existsSync(join(out, 'news.bpkg')))
})

test('buildNewsPack 拒：predecessor 为空串；首任显式 null 允许；非首任给人名允许', async () => {
  const empty = newsItem({ appointments: [{ person: '王明', org: '某大学', title: '校长', validFrom: '2020-01-01', predecessor: '' }] })
  assert.equal(validateNews([empty]).ok, false)
  const firstHolder = newsItem({ appointments: [{ person: '王明', org: '某大学', title: '校长', validFrom: '2020-01-01', predecessor: null }] })
  assert.equal(validateNews([firstHolder]).ok, true, validateNews([firstHolder]).errors.join('; '))
  const successor = newsItem({ appointments: [{ person: '李四', org: '某大学', title: '校长', validFrom: '2024-01-01', predecessor: '王明' }] })
  assert.equal(validateNews([successor]).ok, true)
})

test('buildNewsPack 拒：position 空（org / title 缺失、position 与 org·title 不符）', async () => {
  const noOrg = newsItem({ appointments: [{ person: '王明', org: '', title: '校长', validFrom: '2020-01-01', predecessor: null }] })
  const v1 = validateNews([noOrg])
  assert.equal(v1.ok, false)
  assert.ok(v1.errors.some((e) => e.includes('org') || e.includes('position')), v1.errors.join('; '))

  const noTitle = newsItem({ appointments: [{ person: '王明', org: '某大学', title: '  ', validFrom: '2020-01-01', predecessor: null }] })
  assert.equal(validateNews([noTitle]).ok, false)

  const mismatch = newsItem({ appointments: [{ person: '王明', org: '某大学', title: '校长', position: '某大学·副校长', validFrom: '2020-01-01', predecessor: null }] })
  const v3 = validateNews([mismatch])
  assert.equal(v3.ok, false)
  assert.ok(v3.errors.some((e) => e.includes('position')), v3.errors.join('; '))

  assert.equal(normalizePosition(' 某大学 ', '校长'), '某大学·校长')
  assert.equal(normalizePosition('Ａ大学', '校长'), 'A大学·校长') // NFKC 全角→半角
  assert.equal(normalizePosition('', '校长'), '')
})

test('buildNewsPack 拒：未双签（缺 signedOffBy / 缺 countersignedBy / 同一人 / signedOffAt 非法 / sha 不符）', async () => {
  const out = tmp('bpkg-news4-')
  const items = [newsItem({ eventId: 'ev-sign' })]
  const expectReject = async (signoff: Partial<Signoff> | undefined) => {
    await assert.rejects(
      buildNews(items, signoff, tmp('bpkg-news-s-')),
      (e: unknown) => e instanceof BrError && e.code === 'PACK_NEWS' && /signoff/.test(e.message),
    )
  }
  await expectReject(undefined)
  await expectReject({ countersignedBy: '复核编辑B', signedOffAt: '2026-01-15T00:00:00.000Z' })
  await expectReject({ signedOffBy: '值班编辑A', signedOffAt: '2026-01-15T00:00:00.000Z' })
  await expectReject({ signedOffBy: '值班编辑A', countersignedBy: '值班编辑A', signedOffAt: '2026-01-15T00:00:00.000Z' })
  await expectReject({ signedOffBy: '值班编辑A', countersignedBy: '复核编辑B', signedOffAt: '2026-01-15' })
  await expectReject({ ...SIGNOFF, signedOffSha256: 'f'.repeat(64) })
  // validateSignoff 直接测
  assert.ok(validateSignoff({ signedOffBy: 'A', countersignedBy: 'B', signedOffAt: 'not-a-date' }, 'x').some((e) => e.includes('signedOffAt')))
  assert.deepEqual(validateSignoff({ signedOffBy: 'A', countersignedBy: 'B', signedOffAt: '2026-01-15T00:00:00Z', signedOffSha256: 'abc' }, 'abc'), [])
  assert.ok(!existsSync(join(out, 'news.bpkg')))
})

test('buildNewsPack 拒：appointments+formulations 合计 >40 条/日；40 条整通过', async () => {
  const make = (n: number): NewsItem => newsItem({
    eventId: `ev-${n}`,
    appointments: Array.from({ length: n }, (_, i) => ({ person: `人员${i}`, org: '某大学', title: '校长', validFrom: '2020-01-01', predecessor: null })),
    formulations: [],
  })
  const at = validateNews([make(40)])
  assert.equal(at.ok, true, at.errors.join('; '))
  const over = validateNews([make(41)])
  assert.equal(over.ok, false)
  assert.ok(over.errors.some((e) => e.includes('daily entry limit')), over.errors.join('; '))

  // 跨两条事件同日合计 41 → 拒；不同日 → 各自 ≤40 允许
  const a = newsItem({
    eventId: 'ev-a', date: '2026-01-15',
    appointments: Array.from({ length: 25 }, (_, i) => ({ person: `甲${i}`, org: '某大学', title: '校长', validFrom: '2020-01-01', predecessor: null })),
    formulations: [],
  })
  const b = newsItem({
    eventId: 'ev-b', date: '2026-01-15',
    appointments: [],
    formulations: Array.from({ length: 16 }, (_, i) => ({ oldPattern: `旧${i}`, newPattern: `新${i}`, effectiveFrom: '2026-01-15', sourceEventId: 'ev-b' })),
  })
  const sameDay = validateNews([a, b])
  assert.equal(sameDay.ok, false)
  assert.ok(sameDay.errors.some((e) => e.includes('2026-01-15') && e.includes('41')), sameDay.errors.join('; '))
  const nextDay = validateNews([a, { ...b, date: '2026-01-16', reviewedAt: '2026-01-17' }])
  assert.equal(nextDay.ok, true, nextDay.errors.join('; '))

  await assert.rejects(
    buildNews([make(41)], SIGNOFF, tmp('bpkg-news5-')),
    (e: unknown) => e instanceof BrError && e.code === 'PACK_NEWS' && /daily entry limit/.test(e.message),
  )
})

test('buildNewsPack 拒：日期非法 / 缺结构化字段 / category 非法 / 重复 eventId / 无 sourceUrl', async () => {
  const out = tmp('bpkg-news6-')
  const cases: [string, NewsItem][] = [
    ['bad date', newsItem({ date: '2026-02-30' })],
    ['bad effectiveFrom', newsItem({ effectiveFrom: '2026/01/15' })],
    ['bad validFrom', newsItem({ appointments: [{ person: '王明', org: '某大学', title: '校长', validFrom: '2020-13-01', predecessor: null }] })],
    ['bad validTo < validFrom', newsItem({ appointments: [{ person: '王明', org: '某大学', title: '校长', validFrom: '2024-01-01', validTo: '2020-01-01', predecessor: null }] })],
    ['no structured', newsItem({ appointments: [], formulations: [] })],
    ['bad category', newsItem({ category: '其他' })],
    ['no exactText', newsItem({ exactText: ' ' })],
    ['no sourceUrl', newsItem({ sourceUrl: '' })],
    ['bad formulation', newsItem({ formulations: [{ oldPattern: '同', newPattern: '同', effectiveFrom: '2026-01-15', sourceEventId: 'ev-1' }] })],
  ]
  for (const [label, item] of cases) {
    const v = validateNews([item])
    assert.equal(v.ok, false, `${label}: should be rejected`)
    assert.ok(v.errors.length > 0)
  }
  const dup = validateNews([newsItem({ eventId: 'dup' }), newsItem({ eventId: 'dup' })])
  assert.equal(dup.ok, false)
  assert.ok(dup.errors.some((e) => e.includes('duplicate eventId')))
  assert.equal(validateNews('not-an-array').ok, false)
  await assert.rejects(buildNews([newsItem({ date: '2026-02-30' })], SIGNOFF, out), (e: unknown) => e instanceof BrError && e.code === 'PACK_NEWS')
  assert.ok(!existsSync(join(out, 'news.bpkg')))
})

test('buildNewsPack 确定性：同输入同 builtAt → 同 sha256', async () => {
  const a = await buildNews([newsItem()], SIGNOFF, tmp('bpkg-det-a-'))
  const b = await buildNews([newsItem()], SIGNOFF, tmp('bpkg-det-b-'))
  assert.equal(a.sha256, b.sha256)
  assert.equal(a.contentSha256, b.contentSha256)
})

// ---------------------------------------------------------------- 7. build-mock-packs

test('buildMockPacks：产出 packs/（5 个包 + trust + installed/index.json），条目/审签/来源达标', async () => {
  const dir = tmp('bpkg-mock-')
  const r = await buildMockPacks(dir)
  assert.equal(r.packsDir, resolve(dir))
  for (const id of ['M-K1', 'M-K2', 'M-K2N', 'M-K3', 'M-K4']) {
    assert.ok(existsSync(join(dir, `${id}-1.0.0.bpkg`)), `${id} bpkg exists`)
  }
  assert.ok(existsSync(join(dir, 'trust.json')))
  assert.ok(existsSync(join(dir, 'installed', 'index.json')))

  const trust = loadTrust(join(dir, 'trust.json'))
  assert.equal(trust.current, 'dev-key-1')

  const idx = readInstalledIndex(join(dir, 'installed'))
  assert.deepEqual(Object.keys(idx.installed).sort(), ['M-K1', 'M-K2', 'M-K2N', 'M-K3', 'M-K4'])
  const installed = listInstalled(join(dir, 'installed'))
  assert.equal(installed.length, 5)
  for (const rec of installed) assert.equal(rec.signedOff, true, `${rec.packId} installed signedOff`)
  assert.equal(installed[0]!.installedAt, MOCK_BUILT_AT)

  const k1 = loadPack(join(dir, 'M-K1-1.0.0.bpkg'), trust)
  assert.equal(k1.signedOff, true)
  const defs = k1.entries.filter((e) => e.kind === 'definition')
  assert.ok(defs.length >= 5, `definition entries >= 5 (got ${defs.length})`)
  for (const d of defs) {
    assert.equal(d.meta['source'], 'non_authoritative')
    assert.equal(d.meta['requireConfirm'], true)
  }
  const kinds1 = new Set(k1.entries.map((e) => e.kind))
  for (const k of ['typo_pair', 'norm_word', 'era', 'place']) assert.ok(kinds1.has(k), `M-K1 has ${k}`)

  const k2 = loadPack(join(dir, 'M-K2-1.0.0.bpkg'), trust)
  assert.ok(k2.entries.length > 0)
  for (const e of k2.entries) assert.ok(typeof e.meta['effectiveFrom'] === 'string' && isIsoDate(e.meta['effectiveFrom']), `${e.entryId} effectiveFrom`)
  const kinds2 = new Set(k2.entries.map((e) => e.kind))
  for (const k of ['person', 'position', 'org', 'speech']) assert.ok(kinds2.has(k), `M-K2 has ${k}`)

  const k2n = loadPack(join(dir, 'M-K2N-1.0.0.bpkg'), trust)
  assert.equal(k2n.signedOff, true)
  assert.equal(k2n.manifest.signedOffBy, '值班编辑A')
  assert.equal(k2n.manifest.countersignedBy, '复核编辑B')
  assert.equal(k2n.manifest.signedOffSha256, packContentSha256(readGzText(dir, 'M-K2N-1.0.0.bpkg', 'entries.jsonl.gz'), readZipMap(join(dir, 'M-K2N-1.0.0.bpkg')).get('origins.jsonl')!.toString('utf8')))
  assert.equal(k2n.entries.length, 2)
  const hasAppointments = k2n.entries.some((e) => Array.isArray(e.meta['appointments']) && (e.meta['appointments'] as unknown[]).length > 0)
  const hasFormulations = k2n.entries.some((e) => Array.isArray(e.meta['formulations']) && (e.meta['formulations'] as unknown[]).length > 0)
  assert.ok(hasAppointments && hasFormulations)
  // 审签来源可审计
  assert.ok(k2n.origins.length === 2)
  assert.equal(k2n.origins[0]!.enteredBy, '值班编辑A')
  assert.equal(k2n.origins[0]!.reviewedBy, '复核编辑B')

  const k3 = loadPack(join(dir, 'M-K3-1.0.0.bpkg'), trust)
  assert.equal(k3.entries.length, 28387)
  for (const e of k3.entries) {
    assert.ok(typeof e.meta['docNo'] === 'string' && (e.meta['docNo'] as string).length > 0)
    assert.ok(typeof e.meta['article'] === 'string' && (e.meta['article'] as string).length > 0)
  }
  const k4 = loadPack(join(dir, 'M-K4-1.0.0.bpkg'), trust)
  assert.ok(k4.entries.some((e) => (e.text ?? '').includes('GB/T 15834')))
})

function readGzText(dir: string, file: string, member: string): string {
  const map = readZipMap(join(dir, file))
  const data = map.get(member)!
  // gunzip via zlib
  return gunzipSync(data).toString('utf8')
}


test('buildMockPacks 幂等：二次运行字节完全一致（固定 builtAt / 复用密钥）', async () => {
  const dir = tmp('bpkg-mock-idem-')
  await buildMockPacks(dir)
  const snap = () => {
    const out: Record<string, string> = {}
    for (const f of ['M-K1-1.0.0.bpkg', 'M-K2-1.0.0.bpkg', 'M-K2N-1.0.0.bpkg', 'M-K3-1.0.0.bpkg', 'M-K4-1.0.0.bpkg', 'trust.json', 'keys/dev-key-1.json', 'installed/index.json', 'installed/M-K2N-1.0.0.bpkg']) {
      out[f] = sha256File(join(dir, f))
    }
    return out
  }
  const s1 = snap()
  await buildMockPacks(dir)
  const s2 = snap()
  assert.deepEqual(s1, s2)
})

test('buildMockPacks 产物：trust.json 可载，5 包验签 + 已审签，installed 索引含 5 包，同版本重装被拒（防回滚）', async () => {
  // packs/ 是 gitignored 的开发产物：这里在临时目录自建，干净树上也能跑（不再 skip）
  const packsDir = tmp('bpkg-built-')
  await buildMockPacks(packsDir)
  const trust = loadTrust(join(packsDir, 'trust.json'))
  for (const id of ['M-K1', 'M-K2', 'M-K3', 'M-K4', 'M-K2N']) {
    const f = join(packsDir, `${id}-1.0.0.bpkg`)
    assert.ok(existsSync(f), `${id} 未生成`)
    const v = verifyPack(f, trust)
    assert.equal(v.ok, true, `${id}: ${v.reason}`)
    assert.equal(v.signedOff, true, `${id} signedOff`)
  }
  const idx = readInstalledIndex(join(packsDir, 'installed'))
  assert.equal(Object.keys(idx.installed).length, 5)
  // 同版本再装一次 → 防回滚拒绝
  const copy = tmp('bpkg-built-copy-')
  cpSync(packsDir, copy, { recursive: true })
  assert.throws(
    () => installPack(join(copy, 'M-K2N-1.0.0.bpkg'), join(copy, 'installed'), trust),
    (e: unknown) => e instanceof BrError && e.code === 'PACK_ROLLBACK',
  )
})

test('mock K2N 夹具：validateNews(mockK2NNews()) 通过，2 条事件均带 appointments+formulations', () => {
  const news = mockK2NNews()
  assert.equal(news.length, 2)
  const v = validateNews(news)
  assert.equal(v.ok, true, v.errors.join('; '))
  for (const n of news) {
    assert.ok(Array.isArray(n.appointments) && n.appointments!.length > 0)
    assert.ok(Array.isArray(n.formulations) && n.formulations!.length > 0)
  }
  const so = mockK2NSignoff()
  assert.notEqual(so.signedOffBy, so.countersignedBy)
  assert.equal(so.signedOffAt, MOCK_SIGNED_OFF_AT)
  // 首任显式 predecessor:null，第二任带前任人名
  assert.equal(news[0]!.appointments![0]!.predecessor, null)
  assert.equal(news[1]!.appointments![0]!.predecessor, '王立新')
})


// ================================================================ 审查员加固轮（rev-b2-03 D-1 … D-11）

const NODE = process.execPath
const NEWS_CLI = join(REPO_ROOT, 'tools', 'build-news-pack.ts')

/** 改 zip 里某个成员的原始字节（不做重签）→ 写回新文件。 */
async function tamperMember(built: BuiltPack, member: string, mutate: (data: Buffer) => Buffer, name: string): Promise<string> {
  const map = readZipMap(built.file)
  const cur = map.get(member)!
  map.set(member, mutate(cur))
  const f = join(built.dir, name)
  writeZipMap(f, map)
  return f
}

// ---------------- D-1 signature.bin 严格规范 base64

test('D-1 signature.bin 尾字节改一格 / 追加垃圾 / 前后换行 / 丢填充 → 全部拒（不再 trim、不靠宽松 base64）', async () => {
  const b = await build(entriesDir(sampleEntries('M-K1', 3)))
  const sig = readZipMap(b.file).get('signature.bin')!.toString('utf8')
  assert.equal(sig.length, 88)
  assert.equal(Buffer.from(sig, 'base64').length, 64)
  assert.equal(Buffer.from(sig, 'base64').toString('base64'), sig)
  assert.equal(verifyPack(b.file, TRUST).signedOff, true)

  const last = sig[sig.length - 1]!
  const swapped = last === '=' ? 'A' : '='
  const variants: [string, () => Buffer][] = [
    ['last-char-flipped-padding', () => Buffer.from(sig.slice(0, -1) + 'A', 'utf8')], // 末位 '=' → 'A'（末字节被改）
    ['last-char-flipped-byte', () => Buffer.from(sig.slice(0, 86) + (sig[86] === 'A' ? 'B' : 'A') + '==', 'utf8')], // 末数据字符改一格
    ['append-garbage', () => Buffer.from(sig + 'GARBAGE', 'utf8')],
    ['append-newline', () => Buffer.from(sig + '\n', 'utf8')],
    ['leading-newline', () => Buffer.from('\n' + sig, 'utf8')],
    ['strip-padding', () => Buffer.from(sig.replace(/==$/, ''), 'utf8')],
    ['spaces', () => Buffer.from(sig.slice(0, 10) + ' ' + sig.slice(11), 'utf8')],
  ]
  for (const [label, mutate] of variants) {
    const f = await tamperMember(b, 'signature.bin', mutate, `sig-${label}.bpkg`)
    const v = verifyPack(f, TRUST)
    assert.equal(v.ok, false, `${label}: should be rejected (got ok:true)`)
    assert.equal(v.code, 'SIGNATURE', `${label}: code=${String(v.code)} reason=${String(v.reason)}`)
    assert.ok(v.reason && v.reason.includes('signature'), `${label}: ${v.reason}`)
  }
  assert.notEqual(swapped, last) // 上面的 'A' 分支确保真的改了一个字符
  // verifySignature 直接调用同样严格
  const kp = generateKeyPair('strict')
  const data = Buffer.from('x')
  const goodSig = signBytes(kp.privateKeyPem, data)
  assert.equal(verifySignature(kp.publicKeyPem, data, goodSig), true)
  assert.equal(verifySignature(kp.publicKeyPem, data, goodSig + '\n'), false)
  assert.equal(verifySignature(kp.publicKeyPem, data, goodSig + 'AAAA'), false)
  assert.equal(verifySignature(kp.publicKeyPem, data, ' ' + goodSig), false)
  assert.equal(verifySignature(kp.publicKeyPem, data, goodSig.slice(0, -1) + 'A'), false)
  assert.equal(verifySignature(kp.publicKeyPem, data, goodSig.replace(/=$/, '')), false)
})

// ---------------- D-2 预发布后缀

test('D-2 预发布版本不算升级：已装 1.0.0 后装 1.0.0-rc1 → PACK_ROLLBACK；1.0.0-rc1 → 1.0.0 可升', async () => {
  const dir = tmp('bpkg-prerelease-')
  const rel = await build(entriesDir(sampleEntries('M-K1', 2)), { version: '1.0.0' })
  installPack(rel.file, dir, TRUST)
  const rc = await build(entriesDir(sampleEntries('M-K1', 2)), { version: '1.0.0-rc1' })
  assert.equal(verifyPack(rc.file, TRUST).ok, true) // 包本身签名有效（rc >= minPrevVersion 0.0.0）
  assert.throws(() => installPack(rc.file, dir, TRUST), (e: unknown) => e instanceof BrError && e.code === 'PACK_ROLLBACK')
  assert.equal(listInstalled(dir)[0]!.version, '1.0.0')

  // rc 先装 → 正式版可升
  const dir2 = tmp('bpkg-prerelease2-')
  installPack(rc.file, dir2, TRUST)
  assert.equal(listInstalled(dir2)[0]!.version, '1.0.0-rc1')
  assert.equal(installPack(rel.file, dir2, TRUST).record.version, '1.0.0')
  // 再装 rc1 → 回滚拒
  assert.throws(() => installPack(rc.file, dir2, TRUST), (e: unknown) => e instanceof BrError && e.code === 'PACK_ROLLBACK')
  // 版本串 rc1 vs rc2 可升
  const rc2 = await build(entriesDir(sampleEntries('M-K1', 2)), { version: '1.0.0-rc2' })
  installPack(rc2.file, tmp('bpkg-prerelease3-'), TRUST) // 空目录首装 rc2 ok
  const dir3 = tmp('bpkg-prerelease4-')
  installPack(rc.file, dir3, TRUST)
  assert.equal(installPack(rc2.file, dir3, TRUST).record.version, '1.0.0-rc2')
})

// ---------------- D-3 contentSha 与审签人无关

test('D-3 contentSha256 与审签人无关：--dump-sha（不带审签 flags）== 实际打包的 signedOffSha256 == newsContentSha256', async () => {
  const w = tmp('bpkg-dump-')
  const newsFile = join(w, 'news.json')
  writeFileSync(newsFile, JSON.stringify([newsItem({ eventId: 'ev-dump' })]), 'utf8')

  const dump = spawnSync(NODE, [NEWS_CLI, newsFile, '--dump-sha'], { encoding: 'utf8' })
  assert.equal(dump.status, 0, dump.stderr)
  const dumped = JSON.parse(dump.stdout) as { contentSha256: string; validationErrors: string[] }
  assert.deepEqual(dumped.validationErrors, [])
  assert.ok(dump.stderr.includes('independent of signers'), dump.stderr)

  // 不带审签 flags 的 dump == 带审签 flags 的 dump
  const dumpSigned = spawnSync(NODE, [NEWS_CLI, newsFile, '--dump-sha', '--signed-by', '甲', '--countersigned-by', '乙', '--signed-at', '2026-01-15T00:00:00.000Z'], { encoding: 'utf8' })
  assert.equal(dumpSigned.status, 0, dumpSigned.stderr)
  assert.equal((JSON.parse(dumpSigned.stdout) as { contentSha256: string }).contentSha256, dumped.contentSha256)

  // 与库函数 / 实际打包一致
  assert.equal(newsContentSha256([newsItem({ eventId: 'ev-dump' })]).contentSha256, dumped.contentSha256)
  const out = join(w, 'news.bpkg')
  writeFileSync(join(w, 'priv.pem'), KEY.privateKeyPem, 'utf8')
  // 用 dump 出来的 sha 当 --sha 打包（先 dump 后签的真实流程）
  const pack = spawnSync(NODE, [NEWS_CLI, newsFile, '--out', out, '--key', join(w, 'priv.pem'), '--version', '1.0.0', '--built-at', '2026-01-15T00:00:00.000Z', '--signed-by', '值班编辑A', '--countersigned-by', '复核编辑B', '--signed-at', '2026-01-15T00:00:00.000Z', '--sha', dumped.contentSha256, '--no-signoff-sidecar'], { encoding: 'utf8' })
  assert.equal(pack.status, 0, pack.stderr)
  const r = JSON.parse(pack.stdout) as { contentSha256: string; sha256: string; file: string }
  assert.equal(r.contentSha256, dumped.contentSha256)
  const v = verifyPack(out, TRUST)
  assert.equal(v.ok, true, v.reason)
  assert.equal(v.signedOff, true)
  assert.equal(v.manifest!.signedOffSha256, dumped.contentSha256)

  // 反过来：给一个「不带 --sha、只给审签 flags」的打包，其 signedOffSha256 也等于 dump 值
  const out2 = join(w, 'news2.bpkg')
  const pack2 = spawnSync(NODE, [NEWS_CLI, newsFile, '--out', out2, '--key', join(w, 'priv.pem'), '--version', '1.0.0', '--built-at', '2026-01-15T00:00:00.000Z', '--signed-by', '别的审签人', '--countersigned-by', '另一个复核人', '--signed-at', '2026-02-01T00:00:00.000Z', '--no-signoff-sidecar'], { encoding: 'utf8' })
  assert.equal(pack2.status, 0, pack2.stderr)
  assert.equal((JSON.parse(pack2.stdout) as { contentSha256: string }).contentSha256, dumped.contentSha256)
  assert.equal(verifyPack(out2, TRUST).signedOff, true)
})

// ---------------- D-4 buildPack origins 行必须是对象

test('D-4 buildPack：origins 行不是对象 / 非法 JSON → BrError PACK_BUILD（不再出现 build 成功 verify 拒）', async () => {
  const d1 = tmp('bpkg-orig-')
  writeFileSync(join(d1, 'entries.jsonl'), sampleEntries('M-K1', 1).map((e) => JSON.stringify(e)).join('\n') + '\n')
  writeFileSync(join(d1, 'origins.jsonl'), JSON.stringify({ entryId: 'M-K1:e0' }) + '\n' + '"just-a-string"\n', 'utf8')
  await assert.rejects(build(d1), (e: unknown) => e instanceof BrError && e.code === 'PACK_BUILD' && /origins/.test(e.message))

  const d2 = tmp('bpkg-orig2-')
  writeFileSync(join(d2, 'entries.jsonl'), sampleEntries('M-K1', 1).map((e) => JSON.stringify(e)).join('\n') + '\n')
  writeFileSync(join(d2, 'origins.jsonl'), '{not json}\n', 'utf8')
  await assert.rejects(build(d2), (e: unknown) => e instanceof BrError && e.code === 'PACK_BUILD')

  // origins 数组里塞非对象
  const d3 = entriesDir(sampleEntries('M-K1', 1))
  await assert.rejects(build(d3, { origins: ['nope'] }), (e: unknown) => e instanceof BrError && e.code === 'PACK_BUILD')
  // 合法 origins 仍过
  const ok = await build(entriesDir(sampleEntries('M-K1', 1)), { origins: [{ entryId: 'M-K1:e0', license: 'internal-dev' }] })
  assert.equal(verifyPack(ok.file, TRUST).ok, true)
})

// ---------------- D-5 --pack-id 不再被忽略

test('D-5 buildNewsPack / CLI 的 packId：M-K2N 通过；别的 packId → PACK_NEWS（CLI exit 2）', async () => {
  const out = tmp('bpkg-pid-')
  await assert.rejects(buildNews([newsItem()], SIGNOFF, out, { packId: 'M-K1' }), (e: unknown) => e instanceof BrError && e.code === 'PACK_NEWS' && /M-K2N/.test(e.message))
  const ok = await buildNews([newsItem()], SIGNOFF, out, { packId: 'M-K2N' })
  assert.equal(verifyPack(ok.file, TRUST).manifest!.packId, 'M-K2N')

  const w = tmp('bpkg-pid-cli-')
  const newsFile = join(w, 'news.json')
  writeFileSync(newsFile, JSON.stringify([newsItem()]), 'utf8')
  writeFileSync(join(w, 'priv.pem'), KEY.privateKeyPem, 'utf8')
  const bad = spawnSync(NODE, [NEWS_CLI, newsFile, '--out', join(w, 'x.bpkg'), '--key', join(w, 'priv.pem'), '--pack-id', 'M-K1', '--signed-by', 'A', '--countersigned-by', 'B', '--signed-at', '2026-01-15T00:00:00Z'], { encoding: 'utf8' })
  assert.equal(bad.status, 2, bad.stderr)
  assert.ok(bad.stderr.includes('pack-id must be M-K2N'))
  assert.ok(!existsSync(join(w, 'x.bpkg')))
})

// ---------------- D-6 --verify-only 实现

test('D-6 --verify-only：有效包 exit 0 打印 ok:true；篡改包 exit 1 打印 ok:false + reason', async () => {
  const w = tmp('bpkg-verifyonly-')
  const trustFile = join(w, 'trust.json')
  saveTrust(trustFile, TRUST)
  const b = await build(entriesDir(sampleEntries('M-K1', 2)))
  const good = spawnSync(NODE, [NEWS_CLI, '--verify-only', b.file, '--trust', trustFile], { encoding: 'utf8' })
  assert.equal(good.status, 0, good.stderr)
  const goodJson = JSON.parse(good.stdout) as Record<string, unknown>
  assert.equal(goodJson.ok, true)
  assert.equal(goodJson.packId, 'M-K1')
  assert.equal(goodJson.version, '1.0.0')
  assert.equal(goodJson.signedOff, true)
  assert.equal(goodJson.entries, 2)

  const badFile = await tamperMember(b, 'entries.jsonl.gz', (d) => Buffer.concat([d, Buffer.from([0])]), 'tampered.bpkg')
  const bad = spawnSync(NODE, [NEWS_CLI, '--verify-only', badFile, '--trust', trustFile], { encoding: 'utf8' })
  assert.equal(bad.status, 1, bad.stdout)
  const badJson = JSON.parse(bad.stdout) as Record<string, unknown>
  assert.equal(badJson.ok, false)
  assert.ok(typeof badJson.reason === 'string' && badJson.reason.length > 0)
  // 库函数同口径
  assert.equal(verifyOnly(b.file, trustFile).ok, true)
  assert.equal(verifyOnly(badFile, trustFile).ok, false)
  // 缺参数 → usage exit 2
  const noArgs = spawnSync(NODE, [NEWS_CLI, '--verify-only'], { encoding: 'utf8' })
  assert.equal(noArgs.status, 2)
})

// ---------------- D-7 多余成员 / 重名成员 / 成员集合必须恰为 5 个

test('D-7 verify：多余成员 / 重名成员 / 成员集合不恰为 5 → 拒（ZIP 类）', async () => {
  const b = await build(entriesDir(sampleEntries('M-K1', 2)))
  const raw = readZipMap(b.file)

  // 多余成员
  const extra = new Map(raw)
  extra.set('extra.txt', Buffer.from('hi'))
  const f1 = join(b.dir, 'extra-member.bpkg')
  writeZipMap(f1, extra)
  const v1 = verifyPack(f1, TRUST)
  assert.equal(v1.ok, false)
  assert.equal(v1.code, 'ZIP')
  assert.ok(v1.reason && v1.reason.includes('unexpected zip member'), v1.reason)

  // 重名成员（同名两份，内容同）
  const dup = join(b.dir, 'dup-member.bpkg')
  writeFileSync(dup, zipWrite([
    { name: 'manifest.json', data: raw.get('manifest.json')! },
    { name: 'manifest.json', data: raw.get('manifest.json')! },
    { name: 'entries.jsonl.gz', data: raw.get('entries.jsonl.gz')! },
    { name: 'index.sqlite', data: raw.get('index.sqlite')! },
    { name: 'origins.jsonl', data: raw.get('origins.jsonl')! },
    { name: 'signature.bin', data: raw.get('signature.bin')! },
  ]))
  const v2 = verifyPack(dup, TRUST)
  assert.equal(v2.ok, false)
  assert.ok(v2.reason && v2.reason.includes('duplicate zip member'), v2.reason)

  // 成员名集合恰为 5（正常包）
  assert.deepEqual([...raw.keys()].sort(), [...PACK_MEMBERS].sort())

  // 缺一个成员
  const missing = new Map(raw)
  missing.delete('origins.jsonl')
  const f3 = join(b.dir, 'missing-origins.bpkg')
  writeZipMap(f3, missing)
  const v3 = verifyPack(f3, TRUST)
  assert.equal(v3.ok, false)
  assert.equal(v3.code, 'MISSING_MEMBER')
})

// ---------------- D-8 空数组 / D-9 exactText 超长

test('D-8 validateNews([]) 拒（至少一条事件）；buildNewsPack 同样拒', async () => {
  const v = validateNews([])
  assert.equal(v.ok, false)
  assert.ok(v.errors.some((e) => e.includes('at least one event')), v.errors.join('; '))
  await assert.rejects(buildNews([], SIGNOFF, tmp('bpkg-empty-news-')), (e: unknown) => e instanceof BrError && e.code === 'PACK_NEWS' && /at least one event/.test(e.message))
})

test('D-9 exactText 超 400 字（AFFAIRS.entryMaxChars）→ 拒；400 字整通过', async () => {
  assert.equal(EXACT_TEXT_MAX_CHARS, 400)
  const ok400 = newsItem({ eventId: 'ev-len-ok', exactText: '字'.repeat(400) })
  assert.equal(validateNews([ok400]).ok, true, validateNews([ok400]).errors.join('; '))
  const tooLong = newsItem({ eventId: 'ev-len-bad', exactText: '字'.repeat(401) })
  const v = validateNews([tooLong])
  assert.equal(v.ok, false)
  assert.ok(v.errors.some((e) => e.includes('exactText too long')), v.errors.join('; '))
  await assert.rejects(buildNews([tooLong], SIGNOFF, tmp('bpkg-long-news-')), (e: unknown) => e instanceof BrError && e.code === 'PACK_NEWS' && /exactText too long/.test(e.message))
  // emoji / 代理对按码点计数（401 个 emoji 也算超）
  const emoji = newsItem({ eventId: 'ev-len-emoji', exactText: '😀'.repeat(401) })
  assert.equal(validateNews([emoji]).ok, false)
})

// ---------------- D-11 entries 非数组

test('D-11 buildPack：opts.entries 非数组 / opts.origins 非数组非字符串 → BrError PACK_BUILD（不是 TypeError）', async () => {
  const d = entriesDir(sampleEntries('M-K1', 1))
  await assert.rejects(build(d, { entries: { not: 'array' } }), (e: unknown) => e instanceof BrError && e.code === 'PACK_BUILD')
  await assert.rejects(build(d, { entries: 'nope' }), (e: unknown) => e instanceof BrError && e.code === 'PACK_BUILD')
  await assert.rejects(build(d, { entries: 42 }), (e: unknown) => e instanceof BrError && e.code === 'PACK_BUILD')
  await assert.rejects(build(d, { origins: 42 }), (e: unknown) => e instanceof BrError && e.code === 'PACK_BUILD')
})

// ---------------- mock packs 仍可验签（加固后回归）

test('回归：加固后 buildMockPacks 产物仍全部验签通过且审签有效；M-K2N 内容 sha 与 newsContentSha256 一致', async () => {
  const dir = tmp('bpkg-mock-hard-')
  await buildMockPacks(dir)
  const trust = loadTrust(join(dir, 'trust.json'))
  for (const id of ['M-K1', 'M-K2', 'M-K3', 'M-K4', 'M-K2N']) {
    const v = verifyPack(join(dir, `${id}-1.0.0.bpkg`), trust)
    assert.equal(v.ok, true, `${id}: ${v.reason}`)
    assert.equal(v.signedOff, true, `${id} signedOff`)
  }
  const k2n = loadPack(join(dir, 'M-K2N-1.0.0.bpkg'), trust)
  assert.equal(k2n.manifest.signedOffSha256, newsContentSha256(mockK2NNews()).contentSha256)
  // 负控：把 M-K2N 的 signature.bin 尾位改一格 → 拒
  const map = readZipMap(join(dir, 'M-K2N-1.0.0.bpkg'))
  const sig = map.get('signature.bin')!.toString('utf8')
  map.set('signature.bin', Buffer.from(sig.slice(0, -1) + 'A', 'utf8'))
  const bad = join(dir, 'bad-sig.bpkg')
  writeZipMap(bad, map)
  assert.equal(verifyPack(bad, trust).ok, false)
})
