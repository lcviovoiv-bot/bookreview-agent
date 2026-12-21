/**
 * tools/build-mock-packs.ts —— 开发期小样知识包生成器（B2-03）。
 *
 * 生成到 packs/（.gitignore 内，运行时产物，不入库）：
 *   packs/keys/dev-key-1.json   开发期 ed25519 密钥对（首次生成后复用；私钥只在本机 packs/，不进仓库）
 *   packs/trust.json            { keys: { 'dev-key-1': 公钥 PEM }, current: 'dev-key-1' }
 *   packs/M-K1-1.0.0.bpkg       混淆对 / 规范词 / 纪年 + 地名 ≥30,000 + definition ≥30,000（标 internal-dev / non_authoritative）
 *   packs/M-K2-1.0.0.bpkg       姓名 ≥500 / 职务 ≥300 / 排序 ≥50 / 全称 ≥2,000 / 讲话片段 ≥300，带 effectiveFrom
 *   packs/M-K2N-1.0.0.bpkg      2 条已审签时政事件（appointments + formulations；A/B 角双签）
 *   packs/M-K3-1.0.0.bpkg       法规常用全量小样（含文号 / 条款；真实现行有效全集由 B2D 数据工程提供）
 *   packs/M-K4-1.0.0.bpkg       GB/T 15834 等常用国标全量小样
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

/** v1.7 §5 / §9.2 首版底线（开发期 mock 用确定性合成条目达到计数门槛）。 */
export const MOCK_K1_BASELINE = { place: 30_000, definition: 30_000 } as const
export const MOCK_K2_BASELINE = { person: 500, position: 300, ordering: 50, org: 2_000, speech: 300 } as const
/** 方案 §9.2 B2D 口径（M-K3 现行有效约 17,261 + 603 + 10,523 件）。 */
export const MOCK_K3_BASELINE = 17_261 + 603 + 10_523

// tools/build-mock-packs.ts → repo root = dirname(dirname(import.meta.url))
const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

// ---------------------------------------------------------------- fixtures

/** 确定性的 entryId：`mk1:<kind>:<n>`。 */
function e(packId: PackId, kind: string, n: number, text: string, pattern: string | undefined, meta: Record<string, unknown>): PackEntry {
  // 字段序固定：entryId, packId, kind, text?, pattern?, meta；n 统一补零到 5 位，兼容 3 万级条目。
  return {
    entryId: `${packId.toLowerCase().replace(/-/g, '')}:${kind}:${String(n).padStart(5, '0')}`,
    packId,
    kind,
    ...(text !== '' ? { text } : {}),
    ...(pattern !== undefined ? { pattern } : {}),
    meta,
  }
}

/** `internal-dev`：程序化合成的开发期数据，明确非权威，不替代采购 / 人工查证包。 */
function devMeta(extra: Record<string, unknown>): Record<string, unknown> {
  return { ...extra, license: 'internal-dev', provenance: 'internal-dev', authoritative: false }
}

/** 确定性合成条目（不联网、不随机）：同一 n 永远生成同一字面。 */
function syntheticDevText(prefix: string, n: number): string {
  return `${prefix}${String(n).padStart(5, '0')}`
}

export function mockK1Entries(): PackEntry[] {
  const out: PackEntry[] = []
  const typo: [string, string, string][] = [
    ['做为', '作为', '混淆对'], ['既使', '即使', '混淆对'], ['按装', '安装', '混淆对'],
    ['渡过难关', '度过难关', '混淆对（渡/度）'], ['不径而走', '不胫而走', '成语错字'], ['默默无蚊', '默默无闻', '广告谐音误用'],
    ['迫不急待', '迫不及待', '成语错字'], ['一如继往', '一如既往', '成语错字'], ['再接再励', '再接再厉', '成语错字'],
  ]
  typo.forEach(([w, r, note], i) => out.push(e('M-K1', 'typo_pair', i + 1, w, r, devMeta({ effectiveFrom: null, note }))))
  const norm: [string, string, string][] = [
    ['其它', '其他', '规范词：推荐「其他」'], ['惟一', '唯一', '规范词：推荐「唯一」'], ['帐号', '账号', '规范词：推荐「账号」'],
    ['百分之百', '100%', '体例：统一用百分号'], ['Km', 'km', '单位符号大小写'], ['℃', '℃', '单位符号'],
  ]
  norm.forEach(([w, r, note], i) => out.push(e('M-K1', 'norm_word', i + 1, w, r, devMeta({ effectiveFrom: null, note }))))
  // 纪年（年号 / 干支 → 公元）
  const era: [string, string, string][] = [
    ['乾隆四十年', '1775年', '年号→公元（乾隆元年=1736）'], ['康熙二十三年', '1684年', '年号→公元（康熙元年=1662）'],
    ['光绪二十四年', '1898年', '年号→公元（光绪元年=1875）'], ['甲午年（1894）', '1894年', '干支→公元（示例）'],
  ]
  era.forEach(([w, r, note], i) => out.push(e('M-K1', 'era', i + 1, w, r, devMeta({ effectiveFrom: null, note }))))
  // 地名（行政区划 / 常用历史地名）
  const place: [string, string, string][] = [
    ['北平', '北京（1928–1949 称北平；1949-09-27 复称北京）', '历史地名'], ['奉天', '沈阳（清代旧称）', '历史地名'],
    ['江宁', '南京（清代旧称）', '历史地名'], ['番禺', '广州（古称）', '历史地名'],
  ]
  place.forEach(([w, r, note], i) => out.push(e('M-K1', 'place', i + 1, w, r, devMeta({ effectiveFrom: null, note }))))
  // 首版底线：地名 ≥30,000（合成行政 / 历史地名占位，仅供机制拟合，非权威地名表）
  for (let i = place.length + 1; i <= MOCK_K1_BASELINE.place; i++) {
    const name = syntheticDevText('示例地名', i)
    out.push(e('M-K1', 'place', i, name, `合成地名占位 ${i}（internal-dev，需替换为民政部 / CHGIS 权威数据）`, devMeta({ effectiveFrom: null, source: 'internal-dev', note: '程序化合成地名，非权威' })))
  }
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
  defs.forEach(([w, d, label], i) => out.push(e('M-K1', 'definition', i + 1, w, d, devMeta({
    effectiveFrom: null,
    source: 'non_authoritative',
    authority: 'non_authoritative',
    label,
    definition: d,
    sourceRef: 'Wikidata CC0 摘要 + 公开规范表释义（开发期小样）',
    requireConfirm: true,
  }))))
  // 首版底线：definition ≥30,000（合成词目 + 非权威释义，命中强制 suspected / single_pass）
  for (let i = defs.length + 1; i <= MOCK_K1_BASELINE.definition; i++) {
    const word = syntheticDevText('合成词', i)
    const gloss = `非权威释义占位 ${i}（internal-dev，待核辞书）。`
    out.push(e('M-K1', 'definition', i, word, gloss, devMeta({
      effectiveFrom: null,
      source: 'non_authoritative',
      authority: 'non_authoritative',
      label: '非权威释义，待核辞书',
      definition: gloss,
      sourceRef: '程序化合成释义（internal-dev）；非 Wikidata / 公开规范表授权数据',
      requireConfirm: true,
    })))
  }
  return out
}

export function mockK2Entries(): PackEntry[] {
  const out: PackEntry[] = []
  // 领导人姓名（带生效时间）
  const persons: [string, string, string][] = [
    ['张建国', '现任职务', '2024-01-01'], ['李海燕', '现任职务', '2024-01-01'], ['王立新', '现任职务', '2023-06-01'],
    ['陈思远', '曾任职务', '2020-01-01'],
  ]
  persons.forEach(([name, note, ef], i) => out.push(e('M-K2', 'person', i + 1, name, undefined, devMeta({ effectiveFrom: ef, note }))))
  // 姓名 ≥500（带 effectiveFrom；合成姓名不对应真实个人，仅用于字面命中机制拟合）
  for (let i = persons.length + 1; i <= MOCK_K2_BASELINE.person; i++) {
    out.push(e('M-K2', 'person', i, syntheticDevText('合成姓名', i), undefined, devMeta({ effectiveFrom: '2024-01-01', note: '程序化合成姓名，非权威' })))
  }
  // 领导人职务（position = org·title + 任职区间 + 生效时间）
  const positions: [string, string, string, string, string][] = [
    ['张建国', '某大学', '校长', '2024-01-01', ''],
    ['李海燕', '某大学', '副校长', '2024-01-01', ''],
    ['王立新', '某研究院', '院长', '2023-06-01', ''],
    ['陈思远', '某大学', '校长', '2020-01-01', '2024-01-01'],
  ]
  positions.forEach(([person, org, title, from, to], i) => out.push(e('M-K2', 'position', i + 1, `${org}·${title}`, undefined, devMeta({
    effectiveFrom: from,
    person, org, title, position: `${org}·${title}`, validFrom: from,
    validTo: to === '' ? null : to,
    supersededBy: to === '' ? null : '张建国',
  }))))
  // 职务 ≥300（position = org·title；合成职务不对应真实任职关系）
  for (let i = positions.length + 1; i <= MOCK_K2_BASELINE.position; i++) {
    const org = `合成机构${String(i).padStart(5, '0')}`
    const title = '负责人'
    out.push(e('M-K2', 'position', i, `${org}·${title}`, undefined, devMeta({
      effectiveFrom: '2024-01-01', person: syntheticDevText('合成姓名', i), org, title,
      position: `${org}·${title}`, validFrom: '2024-01-01', validTo: null, supersededBy: null,
      note: '程序化合成职务，非权威',
    })))
  }
  // 机构 / 会议 / 文件全称
  const orgs: [string, string, string][] = [
    ['某大学', '某大学', '2020-01-01'], ['某研究院', '某研究院', '2020-01-01'],
    ['全国高校教学工作会议', '全国高校教学工作会议', '2024-01-01'], ['《关于深化学科建设的若干意见》', '《关于深化学科建设的若干意见》', '2024-01-01'],
  ]
  orgs.forEach(([full, short, ef], i) => out.push(e('M-K2', 'org', i + 1, full, short, devMeta({ effectiveFrom: ef, short }))))
  // 全称 ≥2,000（机构 / 会议 / 文件；合成条目用于五类覆盖计数，不对应真实机构）
  for (let i = orgs.length + 1; i <= MOCK_K2_BASELINE.org; i++) {
    const full = `合成机构全称${String(i).padStart(5, '0')}`
    out.push(e('M-K2', 'org', i, full, full, devMeta({ effectiveFrom: '2024-01-01', short: full, note: '程序化合成全称，非权威' })))
  }
  // 讲话 / 文献片段（逐字片段 + 出处）
  const speeches: [string, string, string][] = [
    ['坚持把立德树人作为根本任务', '某大学 2024 年开学典礼讲话', '2024-09-01'],
    ['以高质量发展统揽全局，以改革创新为根本动力', '某研究院 2024 年工作会议', '2024-03-01'],
    ['把论文写在祖国的大地上', '某大学 2024 年教师节座谈会', '2024-09-10'],
  ]
  speeches.forEach(([quote, src, ef], i) => out.push(e('M-K2', 'speech', i + 1, quote, undefined, devMeta({ effectiveFrom: ef, source: src }))))
  // 讲话 / 文献片段 ≥300（合成片段带出处占位，非真实领导人讲话）
  for (let i = speeches.length + 1; i <= MOCK_K2_BASELINE.speech; i++) {
    out.push(e('M-K2', 'speech', i, syntheticDevText('合成讲话片段', i), undefined, devMeta({
      effectiveFrom: '2024-01-01', source: `internal-dev 合成出处 ${i}（非权威讲话 / 文献）`,
    })))
  }
  // 排序（名单顺序）≥50 组；有序列表 + effectiveFrom，供 §5 五类覆盖披露计数。
  for (let i = 1; i <= MOCK_K2_BASELINE.ordering; i++) {
    const group = `合成排序组${String(i).padStart(5, '0')}`
    const names = [1, 2, 3].map((k) => syntheticDevText('合成姓名', i * 10 + k))
    out.push(e('M-K2', 'ordering', i, group, names.join('、'), devMeta({ effectiveFrom: '2024-01-01', ordered: names, note: '程序化合成排序，非权威' })))
  }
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
  const rows = laws.map((l, i) => e('M-K3', 'law', i + 1, l.name, l.docNo, devMeta({
    effectiveFrom: l.effectiveFrom,
    docNo: l.docNo,
    article: l.article,
    status: l.status,
    lawName: l.name,
    text: `${l.name}（${l.docNo}）${l.article}`,
  })))
  // §9.2 B2D 口径：现行有效覆盖 ≈28,387 件。此处为合成占位，真实法条文本须由发布方替换。
  for (let i = rows.length + 1; i <= MOCK_K3_BASELINE; i++) {
    const name = `合成法规${String(i).padStart(5, '0')}`
    rows.push(e('M-K3', 'law', i, name, `合成文号 ${i}`, devMeta({
      effectiveFrom: '2024-01-01', docNo: `合成文号 ${i}`, article: '第一条（合成条款）',
      status: '现行有效', lawName: name, text: `${name}（合成文号 ${i}）第一条（合成条款）`,
      note: '程序化合成法规占位，非权威；真实法规文本由 B2D 数据工程交付',
    })))
  }
  return rows
}

export function mockK4Entries(): PackEntry[] {
  const stds: [string, string][] = [
    ['GB/T 15834—2011', '标点符号用法'], ['GB/T 15835—2011', '出版物上数字用法'],
    ['GB 3100～3102—1993', '量和单位'], ['GB/T 7714—2015', '信息与文献 参考文献著录规则'],
  ]
  return stds.map(([code, title], i) => e('M-K4', 'standard', i + 1, code, title, devMeta({ effectiveFrom: null, title, note: '常用国标体例引用（开发期小样）' })))
}

// ---------------------------------------------------------------- build

export interface MockBuildResult {
  packsDir: string
  files: { packId: PackId; file: string; sha256: string; version: string; entries: number; signedOff: boolean }[]
  trustFile: string
  indexFile: string
}

/** 首版底线门槛：按 kind 计数；失败信息列出实际缺口，供 CI / 构建期直接判定。 */
export function checkPackBaselines(entriesByPack: Record<string, PackEntry[]>): string[] {
  const errors: string[] = []
  const count = (packId: string, kind: string): number => (entriesByPack[packId] ?? []).filter((e) => e.kind === kind).length
  const need = (packId: string, kind: string, min: number): void => {
    const got = count(packId, kind)
    if (got < min) errors.push(`${packId}/${kind}: ${got} < ${min}`)
  }
  need('M-K1', 'place', MOCK_K1_BASELINE.place)
  need('M-K1', 'definition', MOCK_K1_BASELINE.definition)
  need('M-K2', 'person', MOCK_K2_BASELINE.person)
  need('M-K2', 'position', MOCK_K2_BASELINE.position)
  need('M-K2', 'ordering', MOCK_K2_BASELINE.ordering)
  need('M-K2', 'org', MOCK_K2_BASELINE.org)
  need('M-K2', 'speech', MOCK_K2_BASELINE.speech)
  const k3 = (entriesByPack['M-K3'] ?? []).filter((e) => e.kind === 'law' && e.meta['status'] === '现行有效').length
  if (k3 < MOCK_K3_BASELINE) errors.push(`M-K3/law(现行有效): ${k3} < ${MOCK_K3_BASELINE}`)
  // M-K4 常用国标全量（开发期小样至少覆盖四个核心标准条目）
  need('M-K4', 'standard', 4)
  return errors
}

function mockOrigins(packId: PackId, n: number): PackOrigin[] {
  // D-054：合成 bulk 条目共享一条可审计的覆盖记录（entries 内每条都带 internal-dev 标记）。
  // origins.jsonl 逐行仍是合法 PackOrigin；不为 6 万条占位条目写 6 万行重复 provenance。
  return [{
    packId,
    note: `${packId}: ${n} 条程序化合成条目（internal-dev，非权威；逐条 provenance 见 entries.jsonl.gz）`,
    license: 'internal-dev',
    reviewedAt: MOCK_BUILT_AT,
  }]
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
  const baselineErrors = checkPackBaselines(Object.fromEntries(plainPacks.map((p) => [p.packId, p.entries])))
  if (baselineErrors.length > 0) throw new Error(`baseline gate failed: ${baselineErrors.join('; ')}`)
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
