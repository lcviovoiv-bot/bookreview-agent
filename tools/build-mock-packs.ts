/**
 * tools/build-mock-packs.ts —— 开发期小样知识包生成器（B2-03）。
 *
 * 生成到 packs/（.gitignore 内，运行时产物，不入库）：
 *   packs/keys/dev-key-1.json   开发期 ed25519 密钥对（首次生成后复用；私钥只在本机 packs/，不进仓库）
 *   packs/trust.json            { keys: { 'dev-key-1': 公钥 PEM }, current: 'dev-key-1' }
 *   packs/M-K1-1.0.0.bpkg       混淆对 / 规范词 / 纪年 / 地名 + definition 辞书基线 ≥5 条（标 non_authoritative）
 *   packs/M-K2-1.0.0.bpkg       领导人姓名 / 职务（org·title）/ 机构 / 讲话片段，均带 effectiveFrom
 *   packs/M-K2N-1.0.0.bpkg      2 条已审签时政事件（appointments + formulations；A/B 角双签）
 *   packs/M-K3-1.0.0.bpkg       法规 2 条（含文号 / 条款）
 *   packs/M-K4-1.0.0.bpkg       GB/T 15834 等出版标准
 *   packs/installed/index.json  已装清单（packs/installed/<packId>-<version>.bpkg 副本）
 *
 * 幂等：所有 builtAt / signedOffAt / installedAt 固定；密钥对存在就复用；重跑输出逐字节相同
 *（installed 目录先清空再按 buildPack 产物重装，不经回滚判定）。
 * 可直接运行：`node tools/build-mock-packs.ts`（省略路径时用 cwd/packs）。
 * 仅 node:* 内置模块 + 仓库内 src/ 模块。
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateKeyPair } from '../src/pack/trust.ts'
import { loadTrust, saveTrust } from '../src/pack/trust.ts'
import { installPack } from '../src/pack/load.ts'
import { verifyPack } from '../src/pack/verify.ts'
import type { PackEntry, PackOrigin, PackId } from '../src/pack/types.ts'
import { buildPack } from '../src/tools/build-pack.ts'
import { buildNewsPack, validateNews } from './build-news-pack.ts'
import type { NewsItem, Signoff } from './build-news-pack.ts'

export const MOCK_BUILT_AT = '2026-01-15T00:00:00.000Z'
export const MOCK_SIGNED_OFF_AT = '2026-01-15T00:00:00.000Z'
export const MOCK_KEY_ID = 'dev-key-1'
export const MOCK_VERSION = '1.0.0'

// tools/build-mock-packs.ts → repo root = dirname(dirname(import.meta.url))
const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

// ---------------------------------------------------------------- fixtures

/** 确定性的 entryId：`mk1:<kind>:<n>`。 */
function e(packId: PackId, kind: string, n: number, text: string, pattern: string | undefined, meta: Record<string, unknown>): PackEntry {
  // 字段序固定：entryId, packId, kind, text?, pattern?, meta
  return {
    entryId: `${packId.toLowerCase().replace(/-/g, '')}:${kind}:${String(n).padStart(3, '0')}`,
    packId,
    kind,
    ...(text !== '' ? { text } : {}),
    ...(pattern !== undefined ? { pattern } : {}),
    meta,
  }
}

export function mockK1Entries(): PackEntry[] {
  const out: PackEntry[] = []
  const typo: [string, string, string][] = [
    ['做为', '作为', '混淆对'], ['既使', '即使', '混淆对'], ['按装', '安装', '混淆对'],
    ['渡过难关', '度过难关', '混淆对（渡/度）'], ['不径而走', '不胫而走', '成语错字'], ['默默无蚊', '默默无闻', '广告谐音误用'],
    ['迫不急待', '迫不及待', '成语错字'], ['一如继往', '一如既往', '成语错字'], ['再接再励', '再接再厉', '成语错字'],
  ]
  typo.forEach(([w, r, note], i) => out.push(e('M-K1', 'typo_pair', i + 1, w, r, { effectiveFrom: null, note })))
  const norm: [string, string, string][] = [
    ['其它', '其他', '规范词：推荐「其他」'], ['惟一', '唯一', '规范词：推荐「唯一」'], ['帐号', '账号', '规范词：推荐「账号」'],
    ['百分之百', '100%', '体例：统一用百分号'], ['Km', 'km', '单位符号大小写'], ['℃', '℃', '单位符号'],
  ]
  norm.forEach(([w, r, note], i) => out.push(e('M-K1', 'norm_word', i + 1, w, r, { effectiveFrom: null, note })))
  // 纪年（年号 / 干支 → 公元）
  const era: [string, string, string][] = [
    ['乾隆四十年', '1775年', '年号→公元（乾隆元年=1736）'], ['康熙二十三年', '1684年', '年号→公元（康熙元年=1662）'],
    ['光绪二十四年', '1898年', '年号→公元（光绪元年=1875）'], ['甲午年（1894）', '1894年', '干支→公元（示例）'],
  ]
  era.forEach(([w, r, note], i) => out.push(e('M-K1', 'era', i + 1, w, r, { effectiveFrom: null, note })))
  // 地名（行政区划 / 常用历史地名）
  const place: [string, string, string][] = [
    ['北平', '北京（1928–1949 称北平；1949-09-27 复称北京）', '历史地名'], ['奉天', '沈阳（清代旧称）', '历史地名'],
    ['江宁', '南京（清代旧称）', '历史地名'], ['番禺', '广州（古称）', '历史地名'],
  ]
  place.forEach(([w, r, note], i) => out.push(e('M-K1', 'place', i + 1, w, r, { effectiveFrom: null, note })))
  // 辞书释义基线（non_authoritative；命中一律 triage suspected / single_pass，不进 error）
  const defs: [string, string, string][] = [
    ['觊觎', '非分地希望得到（不应得到的东西）。', '非权威释义，待核辞书'],
    ['斡旋', '调解外交争端或调停。', '非权威释义，待核辞书'],
    ['菁华', '同「精华」，指事物最好的部分。', '非权威释义，待核辞书'],
    ['踌躇', '犹豫不决；亦指得意的样子。', '非权威释义，待核辞书'],
    ['荏苒', '（时间）渐渐过去。', '非权威释义，待核辞书'],
    ['徜徉', '闲游；安闲自在地步行。', '非权威释义，待核辞书'],
    ['龃龉', '上下牙齿不齐；比喻意见不合。', '非权威释义，待核辞书'],
  ]
  defs.forEach(([w, d, label], i) => out.push(e('M-K1', 'definition', i + 1, w, d, {
    effectiveFrom: null,
    source: 'non_authoritative',
    authority: 'non_authoritative',
    label,
    definition: d,
    sourceRef: 'Wikidata CC0 摘要 + 公开规范表释义（开发期小样）',
    requireConfirm: true,
  })))
  return out
}

export function mockK2Entries(): PackEntry[] {
  const out: PackEntry[] = []
  const eff = '2024-01-01'
  // 领导人姓名（带生效时间）
  const persons: [string, string, string][] = [
    ['张建国', '现任职务', '2024-01-01'], ['李海燕', '现任职务', '2024-01-01'], ['王立新', '现任职务', '2023-06-01'],
    ['陈思远', '曾任职务', '2020-01-01'],
  ]
  persons.forEach(([name, note, ef], i) => out.push(e('M-K2', 'person', i + 1, name, undefined, { effectiveFrom: ef, note })))
  // 领导人职务（position = org·title + 任职区间 + 生效时间）
  const positions: [string, string, string, string, string][] = [
    ['张建国', '某大学', '校长', '2024-01-01', ''],
    ['李海燕', '某大学', '副校长', '2024-01-01', ''],
    ['王立新', '某研究院', '院长', '2023-06-01', ''],
    ['陈思远', '某大学', '校长', '2020-01-01', '2024-01-01'],
  ]
  positions.forEach(([person, org, title, from, to], i) => out.push(e('M-K2', 'position', i + 1, `${org}·${title}`, undefined, {
    effectiveFrom: from,
    person, org, title, position: `${org}·${title}`, validFrom: from,
    validTo: to === '' ? null : to,
    supersededBy: to === '' ? null : '张建国',
  })))
  // 机构 / 会议 / 文件全称
  const orgs: [string, string, string][] = [
    ['某大学', '某大学', '2020-01-01'], ['某研究院', '某研究院', '2020-01-01'],
    ['全国高校教学工作会议', '全国高校教学工作会议', '2024-01-01'], ['《关于深化学科建设的若干意见》', '《关于深化学科建设的若干意见》', '2024-01-01'],
  ]
  orgs.forEach(([full, short, ef], i) => out.push(e('M-K2', 'org', i + 1, full, short, { effectiveFrom: ef, short })))
  // 讲话 / 文献片段（逐字片段 + 出处）
  const speeches: [string, string, string][] = [
    ['坚持把立德树人作为根本任务', '某大学 2024 年开学典礼讲话', '2024-09-01'],
    ['以高质量发展统揽全局，以改革创新为根本动力', '某研究院 2024 年工作会议', '2024-03-01'],
    ['把论文写在祖国的大地上', '某大学 2024 年教师节座谈会', '2024-09-10'],
  ]
  speeches.forEach(([quote, src, ef], i) => out.push(e('M-K2', 'speech', i + 1, quote, undefined, { effectiveFrom: ef, source: src })))
  return out
}

/** M-K2N 的 2 条已审签时政事件（appointments + formulations；供 buildNewsPack 使用）。 */
export function mockK2NNews(): NewsItem[] {
  return [
    {
      eventId: 'ev-2026-0115-001',
      date: '2026-01-15',
      category: '人事',
      entityRefs: ['王明', '某大学', '校长'],
      exactText: '2026年1月15日，某大学召开干部大会，宣布王明任某大学校长。',
      effectiveFrom: '2020-01-01',
      supersedes: null,
      sourceUrl: 'https://www.example.gov.cn/news/2026-01/15/c_1001.htm',
      appointments: [
        { person: '王明', org: '某大学', title: '校长', validFrom: '2020-01-01', validTo: null, predecessor: null },
      ],
      formulations: [
        { oldPattern: '某大学校长由王明担任', newPattern: '王明任某大学校长', effectiveFrom: '2020-01-01', sourceEventId: 'ev-2026-0115-001' },
      ],
      enteredBy: '值班编辑A',
      reviewedBy: '复核编辑B',
      reviewedAt: MOCK_SIGNED_OFF_AT,
    },
    {
      eventId: 'ev-2026-0115-002',
      date: '2026-01-15',
      category: '口径',
      entityRefs: ['某研究院', '院长'],
      exactText: '某研究院2026年工作会议强调，坚持「高质量发展」的总体基调。',
      effectiveFrom: '2026-01-15',
      supersedes: null,
      sourceUrl: 'https://www.example.gov.cn/news/2026-01/15/c_1002.htm',
      appointments: [
        { person: '李海燕', org: '某研究院', title: '院长', validFrom: '2026-01-15', validTo: null, predecessor: '王立新' },
      ],
      formulations: [
        { oldPattern: '又快又好发展', newPattern: '高质量发展', effectiveFrom: '2026-01-15', sourceEventId: 'ev-2026-0115-002' },
      ],
      enteredBy: '值班编辑A',
      reviewedBy: '复核编辑B',
      reviewedAt: MOCK_SIGNED_OFF_AT,
    },
  ]
}

export function mockK2NSignoff(): Signoff {
  // A/B 角双签（二人不同）；signedOffSha256 由 buildNewsPack 自动按内容计算校验
  return { signedOffBy: '值班编辑A', countersignedBy: '复核编辑B', signedOffAt: MOCK_SIGNED_OFF_AT }
}

export function mockK3Entries(): PackEntry[] {
  const laws: { name: string; docNo: string; article: string; effectiveFrom: string; status: string }[] = [
    { name: '中华人民共和国著作权法', docNo: '中华人民共和国主席令第六十二号', article: '第二十四条（合理使用）', effectiveFrom: '2021-06-01', status: '现行有效' },
    { name: '出版管理条例', docNo: '国务院令第 343 号（2020 年修订）', article: '第二十五条（禁载内容）', effectiveFrom: '2002-02-01', status: '现行有效' },
  ]
  return laws.map((l, i) => e('M-K3', 'law', i + 1, l.name, l.docNo, {
    effectiveFrom: l.effectiveFrom,
    docNo: l.docNo,
    article: l.article,
    status: l.status,
    lawName: l.name,
    text: `${l.name}（${l.docNo}）${l.article}`,
  }))
}

export function mockK4Entries(): PackEntry[] {
  const stds: [string, string][] = [
    ['GB/T 15834—2011', '标点符号用法'], ['GB/T 15835—2011', '出版物上数字用法'],
    ['GB 3100～3102—1993', '量和单位'], ['GB/T 7714—2015', '信息与文献 参考文献著录规则'],
  ]
  return stds.map(([code, title], i) => e('M-K4', 'standard', i + 1, code, title, { effectiveFrom: null, title, note: '国标体例引用' }))
}

// ---------------------------------------------------------------- build

export interface MockBuildResult {
  packsDir: string
  files: { packId: PackId; file: string; sha256: string; version: string; entries: number; signedOff: boolean }[]
  trustFile: string
  indexFile: string
}

function mockOrigins(packId: PackId, n: number): PackOrigin[] {
  const rows: PackOrigin[] = []
  for (let i = 1; i <= n; i++) rows.push({ packId, note: '开发期小样（mock）', license: 'internal-dev' })
  return rows
}

function ensureDevKey(keysDir: string): { privateKeyPem: string; publicKeyPem: string; keyId: string } {
  const file = join(keysDir, `${MOCK_KEY_ID}.json`)
  if (existsSync(file)) {
    const k = JSON.parse(readFileSync(file, 'utf8')) as { privateKeyPem: string; publicKeyPem: string }
    return { ...k, keyId: MOCK_KEY_ID }
  }
  const kp = generateKeyPair(MOCK_KEY_ID)
  mkdirSync(keysDir, { recursive: true })
  writeFileSync(file, JSON.stringify({ keyId: kp.keyId, publicKeyPem: kp.publicKeyPem, privateKeyPem: kp.privateKeyPem }, null, 2) + '\n', 'utf8')
  return { privateKeyPem: kp.privateKeyPem, publicKeyPem: kp.publicKeyPem, keyId: MOCK_KEY_ID }
}

/** 生成全部开发期小样包到 packsDir（默认 REPO_ROOT/packs）。 */
export async function buildMockPacks(packsDir = join(REPO_ROOT, 'packs')): Promise<MockBuildResult> {
  const dir = resolve(packsDir)
  mkdirSync(dir, { recursive: true })
  const keys = ensureDevKey(join(dir, 'keys'))
  const trustFile = join(dir, 'trust.json')
  saveTrust(trustFile, { keys: { [keys.keyId]: keys.publicKeyPem }, current: keys.keyId })
  const trust = loadTrust(trustFile)

  const results: MockBuildResult['files'] = []

  const plainPacks: { packId: PackId; entries: PackEntry[]; kind: string }[] = [
    { packId: 'M-K1', entries: mockK1Entries(), kind: 'norms' },
    { packId: 'M-K2', entries: mockK2Entries(), kind: 'political' },
    { packId: 'M-K3', entries: mockK3Entries(), kind: 'law' },
    { packId: 'M-K4', entries: mockK4Entries(), kind: 'standard' },
  ]
  for (const p of plainPacks) {
    const outFile = join(dir, `${p.packId}-${MOCK_VERSION}.bpkg`)
    const built = await buildPack('', {
      outFile,
      keyId: keys.keyId,
      privateKeyPem: keys.privateKeyPem,
      version: MOCK_VERSION,
      minPrevVersion: '0.0.0',
      packId: p.packId,
      builtAt: MOCK_BUILT_AT,
      entries: p.entries,
      origins: mockOrigins(p.packId, p.entries.length),
      kind: p.kind,
    })
    results.push({ packId: p.packId, file: outFile, sha256: built.sha256, version: MOCK_VERSION, entries: p.entries.length, signedOff: true })
  }

  // M-K2N：2 条已审签时政事件（走 build-news-pack 的同一校验 + 审签路径）
  const news = mockK2NNews()
  const nv = validateNews(news)
  if (!nv.ok) throw new Error(`mock M-K2N news invalid: ${nv.errors.join('; ')}`)
  const newsOut = join(dir, `M-K2N-${MOCK_VERSION}.bpkg`)
  const nb = await buildNewsPack({
    items: news,
    outFile: newsOut,
    privateKeyPem: keys.privateKeyPem,
    keyId: keys.keyId,
    version: MOCK_VERSION,
    minPrevVersion: '0.0.0',
    builtAt: MOCK_BUILT_AT,
    signoff: mockK2NSignoff(),
  })
  results.push({ packId: 'M-K2N', file: nb.file, sha256: nb.sha256, version: MOCK_VERSION, entries: nb.entries, signedOff: true })

  // 重新安装到 packs/installed（确定性：先清空再装，installedAt 固定）
  const installedDir = join(dir, 'installed')
  rmSync(installedDir, { recursive: true, force: true })
  mkdirSync(installedDir, { recursive: true })
  for (const r of results) {
    const v = verifyPack(r.file, trust)
    if (!v.ok) throw new Error(`mock pack verify failed: ${r.packId} ${r.file}: ${v.reason}`)
    installPack(r.file, installedDir, trust, { installedAt: MOCK_BUILT_AT })
  }

  const indexFile = join(installedDir, 'index.json')
  return { packsDir: dir, files: results, trustFile, indexFile }
}

function isMain(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try { return resolve(entry) === fileURLToPath(import.meta.url) } catch { return false }
}

if (isMain()) {
  const outArg = process.argv.slice(2).find((a) => !a.startsWith('--'))
  buildMockPacks(outArg).then(
    (r) => {
      process.stdout.write(JSON.stringify({ ok: true, packsDir: r.packsDir, trustFile: r.trustFile, indexFile: r.indexFile, packs: r.files.map((f) => ({ packId: f.packId, version: f.version, entries: f.entries, signedOff: f.signedOff, sha256: f.sha256, file: f.file })) }, null, 2) + '\n')
    },
    (e: unknown) => {
      process.stderr.write(`build-mock-packs: failed: ${e instanceof Error ? e.message : String(e)}\n`)
      process.exitCode = 1
    },
  )
}

export type { MockBuildResult as BuildMockPacksResult }
