/**
 * tests/pack-index.test.ts —— `.bpkg` 内 index.sqlite（v1.7 §5 / v1.1 §4.2）验收：
 *   1. 5 成员集合 + manifest.sha 绑定 index.sqlite 原始字节 + 验签通过
 *   2. node:sqlite 索引可查询：entries / FTS5（unicode61 + trigram）/ 拼音 / 笔画 / 别名
 *   3. 确定性：同输入两次 buildIndexSqlite 字节相同；同输入两次 buildPack 的 .bpkg 字节相同
 *   4. 旧 4 成员包（无 index.sqlite）必须被拒；缺 / 篡改 index.sqlite 必须被拒
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

import { zipRead, zipWrite } from '../src/util/zip.ts'
import { sha256 } from '../src/util/hash.ts'
import { buildPack } from '../src/tools/build-pack.ts'
import { generateKeyPair, createTrust } from '../src/pack/trust.ts'
import { verifyPack, PACK_MEMBERS, MEMBER_INDEX } from '../src/pack/verify.ts'
import {
  buildIndexSqlite, openIndexSqlite, ftsMatch, lookupIndex,
  pinyinInitial, strokeCount, entryAliases, INDEX_SCHEMA_VERSION,
} from '../src/pack/index-sqlite.ts'
import type { PackEntry, TrustFile } from '../src/pack/types.ts'

const KEY = generateKeyPair('idx-key')
const TRUST: TrustFile = createTrust('idx-key', KEY.publicKeyPem)

function tmp(): string { return mkdtempSync(join(tmpdir(), 'bpkg-idx-')) }

const ENTRIES: PackEntry[] = [
  { entryId: 'M-K1:e2', packId: 'M-K1', kind: 'typo_pair', text: '做为', pattern: '作为', meta: { aliases: ['做為'], short: '做' } },
  { entryId: 'M-K1:e1', packId: 'M-K1', kind: 'norm_word', text: '安装', pattern: '按装', meta: { short: '安' } },
  { entryId: 'M-K1:e3', packId: 'M-K1', kind: 'place', text: '北京', pattern: '北京市', meta: { aliases: ['京城', '帝都'] } },
]

async function build(entries: PackEntry[] = ENTRIES, out = join(tmp(), 'p.bpkg')) {
  const r = await buildPack('', {
    outFile: out, keyId: KEY.keyId, privateKeyPem: KEY.privateKeyPem,
    version: '1.0.0', minPrevVersion: '0.0.0', packId: 'M-K1',
    builtAt: '2026-01-01T00:00:00.000Z', entries,
  })
  return { ...r, map: new Map(zipRead(readFileSync(r.file)).map((e) => [e.name, e.data])) }
}

test('index.sqlite：schema 版本 / 内置拼音/笔画映射 / 别名提取', () => {
  assert.equal(INDEX_SCHEMA_VERSION, 'bookreview/pack-index/1')
  assert.equal(pinyinInitial('安'), 'a')
  assert.equal(pinyinInitial('作'), 'z')
  assert.equal(pinyinInitial('𠀀'), '') // 表外字留空，不联网补词库
  assert.equal(strokeCount('安'), '6')
  assert.equal(strokeCount('𠀀'), '')
  assert.deepEqual(entryAliases(ENTRIES[0]!), ['做', '做為'])
})

test('index.sqlite：表结构齐全 + FTS5 / 拼音 / 笔画 / 别名可查', () => {
  const bytes = buildIndexSqlite(ENTRIES)
  const db = openIndexSqlite(bytes)
  try {
    // 必需表 / 虚表
    for (const t of ['entries', 'entries_fts', 'entries_fts_trigram', 'pinyin_index', 'stroke_index', 'alias_index']) {
      const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(t)
      assert.ok(row, `table ${t} exists`)
    }
    // FTS5 精确匹配（unicode61 + trigram 双表）
    assert.deepEqual(ftsMatch(db, '做为'), ['M-K1:e2'])
    assert.deepEqual(ftsMatch(db, '北京市'), ['M-K1:e3'])
    // 拼音 / 笔画 / 别名候选（精确等值）
    assert.deepEqual(lookupIndex(db, 'pinyin', 'zw'), ['M-K1:e2'])
    assert.deepEqual(lookupIndex(db, 'pinyin', 'a?'), ['M-K1:e1'])
    assert.deepEqual(lookupIndex(db, 'stroke', '6?'), ['M-K1:e1'])
    assert.deepEqual(lookupIndex(db, 'alias', '做為'), ['M-K1:e2'])
    assert.deepEqual(lookupIndex(db, 'alias', '京城'), ['M-K1:e3'])
    // 行按 entryId 升序
    assert.deepEqual(db.prepare('SELECT entryId FROM entries ORDER BY entryId').all().map((r) => r['entryId']), ['M-K1:e1', 'M-K1:e2', 'M-K1:e3'])
  } finally {
    db.close()
  }
})

test('index.sqlite 确定性：同输入同字节（无时间戳），乱序输入归一', () => {
  const a = buildIndexSqlite(ENTRIES)
  const b = buildIndexSqlite(ENTRIES)
  assert.equal(Buffer.compare(a, b), 0)
  assert.deepEqual(a, buildIndexSqlite([...ENTRIES].reverse()))
  // 不写入 builtAt / 时间戳字面量
  assert.ok(!a.toString('latin1').includes('2026-01-01'))
  assert.throws(() => buildIndexSqlite([ENTRIES[0]!, ENTRIES[0]!]), /duplicate entryId/)
})

test('buildPack：5 成员 + manifest.sha 绑定 index.sqlite + 验签通过 + 索引可查', async () => {
  const r = await build()
  assert.deepEqual([...r.map.keys()].sort(), [...PACK_MEMBERS].sort())
  assert.equal(r.manifest.sha[MEMBER_INDEX], sha256(r.map.get(MEMBER_INDEX)!))
  assert.equal(r.manifest.sha[MEMBER_INDEX], createHash('sha256').update(r.map.get(MEMBER_INDEX)!).digest('hex'))
  const v = verifyPack(r.file, TRUST)
  assert.equal(v.ok, true, v.reason)
  assert.equal(v.signedOff, true)
  const db = openIndexSqlite(r.map.get(MEMBER_INDEX)!)
  try {
    assert.deepEqual(ftsMatch(db, '做为'), ['M-K1:e2'])
  } finally { db.close() }
})

test('buildPack 字节确定性：重跑两次 .bpkg sha256 完全一致', async () => {
  const a = await build(ENTRIES, join(tmp(), 'a.bpkg'))
  const b = await build(ENTRIES, join(tmp(), 'b.bpkg'))
  assert.equal(a.sha256, b.sha256)
  assert.deepEqual(readFileSync(a.file), readFileSync(b.file))
})

test('旧 4 成员包（无 index.sqlite）必须被拒；缺 / 篡改 index.sqlite 必须被拒', async () => {
  const r = await build()
  const raw = r.map

  // 旧 4 成员包：manifest 字段不变，只删 index.sqlite → 先缺成员拒
  const old = new Map(raw)
  old.delete(MEMBER_INDEX)
  const oldFile = join(tmp(), 'legacy-4.bpkg')
  writeFileSync(oldFile, zipWrite([...old].map(([name, data]) => ({ name, data }))))
  const vOld = verifyPack(oldFile, TRUST)
  assert.equal(vOld.ok, false)
  assert.equal(vOld.code, 'MISSING_MEMBER')

  // 篡改 index.sqlite 原始字节（sha 未更新）→ SHA 拒
  const bad = new Map(raw)
  const idx = Buffer.from(bad.get(MEMBER_INDEX)!)
  idx[idx.length - 1] = idx[idx.length - 1]! ^ 0xff
  bad.set(MEMBER_INDEX, idx)
  const badFile = join(tmp(), 'tampered-index.bpkg')
  writeFileSync(badFile, zipWrite([...bad].map(([name, data]) => ({ name, data }))))
  const vBad = verifyPack(badFile, TRUST)
  assert.equal(vBad.ok, false)
  assert.equal(vBad.code, 'SHA')

  // 用非法 SQLite 字节替换并重算 sha（签名仍拒；即使重签，索引结构校验也会拒）
  const junk = new Map(raw)
  junk.set(MEMBER_INDEX, Buffer.from('not a sqlite database'))
  const junkFile = join(tmp(), 'junk-index.bpkg')
  writeFileSync(junkFile, zipWrite([...junk].map(([name, data]) => ({ name, data }))))
  const vJunk = verifyPack(junkFile, TRUST)
  assert.equal(vJunk.ok, false)
  assert.ok(vJunk.code === 'SHA' || vJunk.code === 'SIGNATURE')

  // 重签后仍应因索引结构损坏被拒（验证 verify 真正检查索引，而非只靠 sha）
  const manifest = JSON.parse(raw.get('manifest.json')!.toString('utf8')) as Record<string, unknown>
  ;(manifest['sha'] as Record<string, string>)[MEMBER_INDEX] = sha256(junk.get(MEMBER_INDEX)!)
  const resigned = new Map(junk)
  resigned.set('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8'))
  const { signBytes } = await import('../src/pack/trust.ts')
  resigned.set('signature.bin', Buffer.from(signBytes(KEY.privateKeyPem, resigned.get('manifest.json')!), 'utf8'))
  const resignedFile = join(tmp(), 'junk-resigned.bpkg')
  writeFileSync(resignedFile, zipWrite([...resigned].map(([name, data]) => ({ name, data }))))
  const vResigned = verifyPack(resignedFile, TRUST)
  assert.equal(vResigned.ok, false)
  assert.ok(/index\.sqlite/.test(vResigned.reason ?? ''), vResigned.reason)
})
