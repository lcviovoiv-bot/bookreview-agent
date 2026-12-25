/**
 * tools/kb-ingest/common.ts —— 生产知识包（prod-baseline）构建公共工具。
 *
 * 仅使用 Node 24 内置模块 + 仓库内 src/ 模块，零第三方依赖。
 * 默认输出到 packs-prod/（.gitignore 内），不覆盖开发期 mock 包（packs/），
 * 避免破坏 eval/eval.ts --mock 与 eval/gate.ts 的 mock 回归基准。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateKeyPair, loadTrust, saveTrust } from '../../src/pack/trust.ts'
import { installPack } from '../../src/pack/load.ts'
import { verifyPack } from '../../src/pack/verify.ts'
import type { PackEntry, PackId, PackOrigin } from '../../src/pack/types.ts'
import { buildPack } from '../../src/tools/build-pack.ts'
import { assertPackBaselines } from '../../src/spec/pack-baselines.spec.ts'

export const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
export const DEFAULT_PROD_PACKS_DIR = join(REPO_ROOT, 'packs-prod')
export const DEFAULT_DATA_CACHE_DIR = join(REPO_ROOT, 'data-cache')
export const PROD_KEY_ID = 'prod-key-1'
export const PROD_VERSION = '1.0.0'
export const PROD_BUILT_AT = '2026-12-22T00:00:00.000Z'

export interface KeyBundle {
  keyId: string
  privateKeyPem: string
  publicKeyPem: string
}

export function ensureKey(keysDir: string, keyId = PROD_KEY_ID): KeyBundle {
  const file = join(keysDir, `${keyId}.json`)
  if (existsSync(file)) {
    const k = JSON.parse(readFileSync(file, 'utf8')) as { privateKeyPem: string; publicKeyPem: string }
    return { ...k, keyId }
  }
  const kp = generateKeyPair(keyId)
  mkdirSync(keysDir, { recursive: true })
  writeFileSync(
    file,
    JSON.stringify({ keyId: kp.keyId, publicKeyPem: kp.publicKeyPem, privateKeyPem: kp.privateKeyPem }, null, 2) + '\n',
    { encoding: 'utf8', mode: 0o600 },
  )
  return { keyId: kp.keyId, privateKeyPem: kp.privateKeyPem, publicKeyPem: kp.publicKeyPem }
}

export function makeEntry(
  packId: PackId,
  kind: string,
  n: number,
  text: string,
  pattern: string | undefined,
  meta: Record<string, unknown>,
): PackEntry {
  return {
    entryId: `${packId.toLowerCase().replace(/-/g, '')}:${kind}:${String(n).padStart(6, '0')}`,
    packId,
    kind,
    ...(text !== '' ? { text } : {}),
    ...(pattern !== undefined ? { pattern } : {}),
    meta,
  }
}

export interface BuildProdPackArgs {
  packId: PackId
  kind: string
  entries: PackEntry[]
  origins: PackOrigin[]
  packsDir?: string
  version?: string
  builtAt?: string
  profile?: 'prod-baseline' | 'dev-mock'
  install?: boolean
}

export async function buildAndVerifyProdPack(args: BuildProdPackArgs): Promise<{
  file: string
  sha256: string
  entries: number
  profile: string
  counts: { packId: PackId; kind: string; got: number; min: number }[]
  warnings: string[]
}> {
  const packsDir = resolve(args.packsDir ?? DEFAULT_PROD_PACKS_DIR)
  mkdirSync(packsDir, { recursive: true })
  const keys = ensureKey(join(packsDir, 'keys'))
  const trustFile = join(packsDir, 'trust.json')
  saveTrust(trustFile, { keys: { [keys.keyId]: keys.publicKeyPem }, current: keys.keyId })
  const trust = loadTrust(trustFile)

  const version = args.version ?? PROD_VERSION
  const builtAt = args.builtAt ?? PROD_BUILT_AT
  const profile = args.profile ?? 'prod-baseline'
  const outFile = join(packsDir, `${args.packId}-${version}.bpkg`)

  const built = await buildPack('', {
    outFile,
    keyId: keys.keyId,
    privateKeyPem: keys.privateKeyPem,
    version,
    minPrevVersion: '0.0.0',
    packId: args.packId,
    builtAt,
    entries: args.entries,
    origins: args.origins,
    kind: args.kind,
    profile,
  })

  const verified = verifyPack(outFile, trust)
  if (!verified.ok) {
    throw new Error(`verifyPack failed for ${args.packId}: ${verified.reason}`)
  }

  const baseline = assertPackBaselines(built.manifest, args.entries)
  if (args.install !== false) {
    const installedDir = join(packsDir, 'installed')
    mkdirSync(installedDir, { recursive: true })
    try {
      installPack(outFile, installedDir, trust, { installedAt: builtAt })
    } catch (e) {
      // 同版本幂等重跑时允许跳过已装防回滚报错（.bpkg 已重新签名输出并验签）
      const code = (e as { code?: string } | null)?.code
      const msg = e instanceof Error ? e.message : String(e)
      if (code !== 'PACK_ROLLBACK' && !msg.includes('rollback rejected') && !msg.includes('already installed')) {
        throw e
      }
    }
  }

  return {
    file: outFile,
    sha256: built.sha256,
    entries: args.entries.length,
    profile,
    counts: baseline.counts,
    warnings: baseline.warnings,
  }
}

export async function fetchToCache(url: string, cachePath: string): Promise<string> {
  if (existsSync(cachePath)) return readFileSync(cachePath, 'utf8')
  mkdirSync(dirname(cachePath), { recursive: true })
  const res = await fetch(url, { headers: { 'User-Agent': 'bookreview-kb-ingest/1.0' } })
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`)
  const text = await res.text()
  writeFileSync(cachePath, text, 'utf8')
  return text
}
