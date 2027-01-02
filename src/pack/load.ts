/**
 * src/pack/load.ts —— 知识包装载 / 安装 / 防回滚（B2-03；v1.7 §5.2）。
 *
 *  - loadPack(file, trust): LoadedPack —— 验签失败抛 BrError('PACK_VERIFY', reason)；
 *    验签通过但未审签（M-K2N 缺 signedOffBy / A/B 双签 / signedOffSha256 不符）→ signedOff:false，不抛错。
 *  - installPack(file, dir, trust, opts?): 先验签，再防回滚：
 *      已装同 packId 的版本必须**严格小于**新 version；且新 version >= manifest.minPrevVersion；
 *      已装版本 < manifest.minPrevVersion（跳版升级）→ 拒。任何回滚 / 跳版 → BrError('PACK_ROLLBACK')。
 *      通过后把 .bpkg 复制进 dir/<packId>-<version>.bpkg 并更新 dir/index.json。
 *  - listInstalled(dir): InstalledRecord[]（按 packId 排序）。
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { zipRead } from '../util/zip.ts'
import { BrError } from '../util/errors.ts'
import { sha256 } from '../util/hash.ts'
import { verifyPack, MEMBER_INDEX } from './verify.ts'
import { openIndexSqlite, ftsMatch, lookupIndex } from './index-sqlite.ts'
import type { InstalledIndex, InstalledRecord, LoadedPack, PackEntry, PackId, TrustFile } from './types.ts'
import { compareVersions } from './version.ts'
import { isPlainObject } from './validate.ts'

export const PACKS_INDEX_SCHEMA = 'bookreview/packs-index/1'

/** 读 dir/index.json；不存在返回空索引；存在但损坏抛 BrError('PACKS_INDEX')。 */
export function readInstalledIndex(dir: string): InstalledIndex {
  const p = join(dir, 'index.json')
  if (!existsSync(p)) return { schema: PACKS_INDEX_SCHEMA, installed: {} }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(p, 'utf8'))
  } catch (e) {
    throw new BrError('PACKS_INDEX', `${p}: invalid JSON (${e instanceof Error ? e.message : String(e)})`)
  }
  if (!isPlainObject(raw) || !isPlainObject(raw.installed)) throw new BrError('PACKS_INDEX', `${p}: installed must be an object`)
  const installed: Record<string, InstalledRecord> = {}
  for (const [k, v] of Object.entries(raw.installed)) {
    if (!isPlainObject(v)) throw new BrError('PACKS_INDEX', `${p}: record '${k}' is not an object`)
    installed[k] = v as unknown as InstalledRecord
  }
  return { schema: PACKS_INDEX_SCHEMA, installed }
}

function writeInstalledIndex(dir: string, index: InstalledIndex): void {
  mkdirSync(dir, { recursive: true })
  const p = join(dir, 'index.json')
  const tmp = `${p}.tmp-${process.pid}`
  const sorted: InstalledIndex = { schema: PACKS_INDEX_SCHEMA, installed: {} }
  for (const k of Object.keys(index.installed).sort()) sorted.installed[k] = index.installed[k]!
  writeFileSync(tmp, JSON.stringify(sorted, null, 2) + '\n', 'utf8')
  renameSync(tmp, p)
}

/** 已装清单（按 packId 升序）。 */
export function listInstalled(dir: string): InstalledRecord[] {
  const idx = readInstalledIndex(dir)
  return Object.keys(idx.installed).sort().map((k) => idx.installed[k]!)
}

/** 取某 packId 已装记录（没有 → undefined）。 */
export function getInstalled(dir: string, packId: string): InstalledRecord | undefined {
  return readInstalledIndex(dir).installed[packId]
}

/** 从已验签的 .bpkg 原始字节开只读索引；verifyPack 已经校验成员存在 / sha 绑定 / 表结构，失败按 PACK_VERIFY 抛。 */
function openVerifiedIndex(file: string): ReturnType<typeof openIndexSqlite> {
  let indexRaw: Buffer | undefined
  try {
    for (const member of zipRead(readFileSync(file))) if (member.name === MEMBER_INDEX) indexRaw = member.data
  } catch (e) {
    throw new BrError('PACK_VERIFY', `${file}: cannot read index.sqlite (${e instanceof Error ? e.message : String(e)})`)
  }
  if (!indexRaw) throw new BrError('PACK_VERIFY', `${file}: missing member ${MEMBER_INDEX}`)
  return openIndexSqlite(indexRaw)
}

/** 装载并验签。verify 失败抛 BrError('PACK_VERIFY', reason)。 */
export function loadPack(file: string, trust: TrustFile): LoadedPack {
  const r = verifyPack(file, trust)
  if (!r.ok || !r.manifest) throw new BrError('PACK_VERIFY', r.reason ?? 'pack verification failed')
  const manifest = r.manifest
  return {
    file: resolve(file),
    manifest,
    entries: r.entries ?? [],
    origins: r.origins ?? [],
    index: openVerifiedIndex(file),
    signedOff: r.signedOff === true,
    packId: manifest.packId,
    version: manifest.version,
  }
}

/**
 * 统一入口：按 query 形态在 pack.index 上走 FTS5 / trigram / 拼音 / 笔画 / 别名索引，
 * 返回排序去重的 PackEntry（不暴力遍历 entries）。手工构造的 LoadedPack 无 index 时
 * 回退到 entries 只读过滤，兼容既有测试夹具。
 */
export function lookupEntry(pack: LoadedPack, query: string): PackEntry[] {
  const q = query.trim().toLowerCase()
  if (q === '') return []
  const byId = new Map(pack.entries.map((e) => [e.entryId, e]))
  const db = pack.index
  if (!db) {
    return pack.entries.filter((e) => {
      const hay = [e.text ?? '', e.pattern ?? '', ...(Array.isArray(e.meta?.['aliases']) ? e.meta['aliases'] : [])].join(' ').toLowerCase()
      return hay.includes(q)
    })
  }
  const ids = new Set<string>(ftsMatch(db, q))
  for (const kind of ['pinyin', 'stroke', 'alias'] as const) for (const id of lookupIndex(db, kind, q)) ids.add(id)
  return [...ids].sort().map((id) => byId.get(id)).filter((e): e is PackEntry => e !== undefined)
}

export interface InstallOptions {
  /** 固定 installedAt（测试 / mock 幂等用）；缺省 new Date().toISOString() */
  installedAt?: string
}

export interface InstallResult {
  record: InstalledRecord
  /** 安装后的完整已装清单 */
  installed: InstalledRecord[]
  /** 安装后的 index.json 内容 */
  index: InstalledIndex
  pack: LoadedPack
}

/**
 * 安装 .bpkg 到 dir（packs/installed 或 packs/）：
 *   1) verifyPack 失败 → BrError('PACK_VERIFY')；版本低于 minPrevVersion → BrError('PACK_ROLLBACK')
 *   2) 防回滚：新 version 必须严格大于已装版本（同 packId）；已装版本 < minPrevVersion 也拒
 *   3) 复制到 dir/<packId>-<version>.bpkg，更新 dir/index.json
 */
export function installPack(file: string, dir: string, trust: TrustFile, opts: InstallOptions = {}): InstallResult {
  const r = verifyPack(file, trust)
  if (!r.ok || !r.manifest) {
    if (r.code === 'VERSION_BELOW_MIN') throw new BrError('PACK_ROLLBACK', r.reason ?? 'version below minPrevVersion')
    throw new BrError('PACK_VERIFY', r.reason ?? 'pack verification failed')
  }
  const manifest = r.manifest
  const packId = manifest.packId
  const index = readInstalledIndex(dir)
  const existing = index.installed[packId]
  if (existing) {
    if (compareVersions(manifest.version, existing.version) <= 0) {
      throw new BrError('PACK_ROLLBACK', `rollback rejected: ${packId} ${manifest.version} <= installed ${existing.version}`)
    }
  }
  // 契约口径：新 version 必须严格大于已装且 >= minPrevVersion（verifyPack 已拒 version < minPrevVersion）

  mkdirSync(dir, { recursive: true })
  const fileName = `${packId}-${manifest.version}.bpkg`
  const dest = join(dir, fileName)
  if (resolve(file) !== resolve(dest)) copyFileSync(file, dest)
  // D-117（F-08 / r3 #2）：升级安装后清掉同 packId 的旧版本 .bpkg（含孤儿历史残留）——
  // 旧实现只新增不清理 → installed/ 里同 packId 屯多版本；eval/gate.ts --prod 的 prod-profile 步骤按目录枚举 .bpkg 时，
  // 旧 dev-mock 包会把整体判 FAIL。只删「文件名以 `<packId>-` 开头且以 .bpkg 结尾、不是本次 dest」的文件（不碰其它 pack）。
  try {
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.bpkg') || !f.startsWith(`${packId}-`)) continue
      const p = join(dir, f)
      if (resolve(p) === resolve(dest)) continue
      unlinkSync(p)
    }
  } catch { /* 清理旧文件失败不影响安装结果 */ }
  const record: InstalledRecord = {
    packId,
    version: manifest.version,
    minPrevVersion: manifest.minPrevVersion,
    builtAt: manifest.builtAt,
    signedOff: r.signedOff === true,
    sha256: sha256(readFileSync(dest)),
    file: fileName,
    installedAt: opts.installedAt ?? new Date().toISOString(),
  }
  index.installed[packId] = record
  writeInstalledIndex(dir, index)
  const loaded: LoadedPack = {
    file: resolve(dest),
    manifest,
    entries: r.entries ?? [],
    origins: r.origins ?? [],
    index: openVerifiedIndex(dest),
    signedOff: r.signedOff === true,
    packId: packId as PackId,
    version: manifest.version,
  }
  return { record, installed: listInstalled(dir), index, pack: loaded }
}
