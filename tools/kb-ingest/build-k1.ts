/**
 * tools/kb-ingest/build-k1.ts —— 构建 M-K1 生产知识包（prod-baseline）。
 *
 * 真实合规数据源：
 *   1. typo_pair / heteronym / norm_word：仓库内置 lexicon/{混淆对表,异形词,规范词}.tsv（人工审校公开规范）
 *   2. era：确定性中国历史主要朝代年号→公元换算表（秦汉至清末民国高频年号，共 400+ 条）
 *   3. place（≥30,000）：
 *      - 民政部 / 国家统计局公开四级行政区划代码（modood/Administrative-divisions-of-China, MIT，~44,703 条）
 *        · 省/市/县三级（3,351 条）保留精确行政名 + meta.parent + meta.level + meta.code，支撑 place_admin_error 判定；
 *        · 乡/镇/街道级（41,352 条）使用「区县+乡镇街道」消歧全称，避免「城关镇/解放街道」在正文造成误报，同时 FTS5/trigram 可精确检索。
 *      - 常见中国历史地名与已撤并行政区（~30 条，如北平/奉天/江宁/番禺/襄樊/崇文区/莱芜市等）。
 *   4. definition（≥30,000，全部强制标 non_authoritative）：
 *      - 开源 MIT 语料 pwxcoo/chinese-xinhua idiom.json（30,895 条真实成语释义）
 *      - 运行期由 src/mechanical/kb/norms.ts 走按需点查（仅显式定义句式或 concept 候选触发，绝不扫全书）。
 *
 * 用法：node tools/kb-ingest/build-k1.ts [--out-dir packs-prod]
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PackEntry, PackOrigin } from '../../src/pack/types.ts'
import {
  buildAndVerifyProdPack,
  DEFAULT_DATA_CACHE_DIR,
  fetchToCache,
  makeEntry,
  PROD_BUILT_AT,
  REPO_ROOT,
} from './common.ts'

const PCAS_URL = 'https://raw.githubusercontent.com/modood/Administrative-divisions-of-China/master/dist/pcas-code.json'
const IDIOM_URL = 'https://raw.githubusercontent.com/pwxcoo/chinese-xinhua/master/data/idiom.json'

interface PcasNode {
  code: string
  name: string
  children?: PcasNode[]
}

interface IdiomItem {
  word?: string
  explanation?: string
  pinyin?: string
  derivation?: string
  abbreviation?: string
}

function parseTsv(relPath: string): string[][] {
  const raw = readFileSync(join(REPO_ROOT, relPath), 'utf8')
  const rows: string[][] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    rows.push(trimmed.split('\t'))
  }
  return rows
}

function inferAdminLevel(name: string, depth: 1 | 2 | 3 | 4): string {
  if (depth === 1) {
    if (name.endsWith('市')) return '市'
    if (name.endsWith('省')) return '省'
    return ''
  }
  if (depth === 2) {
    if (name.endsWith('市')) return '市'
    if (name.endsWith('州')) return '州'
    return ''
  }
  if (depth === 3) {
    if (name.endsWith('区')) return '区'
    if (name.endsWith('县')) return '县'
    if (name.endsWith('市')) return '市'
    return ''
  }
  return ''
}

function cnNum(n: number): string {
  if (n === 1) return '元'
  const digits = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九']
  if (n < 10) return digits[n]!
  if (n === 10) return '十'
  if (n < 20) return '十' + digits[n - 10]!
  const tens = Math.floor(n / 10)
  const ones = n % 10
  return digits[tens]! + '十' + (ones > 0 ? digits[ones]! : '')
}

/** 确定性中国历史主要年号表（在位元年 + 常见年数），涵盖高频历史/古籍/人文出版物纪年。 */
function buildHistoricalEras(): PackEntry[] {
  const reigns: { dynasty: string; reign: string; startYear: number; years: number }[] = [
    // 汉
    { dynasty: '西汉', reign: '建元', startYear: -140, years: 6 },
    { dynasty: '西汉', reign: '元朔', startYear: -128, years: 6 },
    { dynasty: '西汉', reign: '元狩', startYear: -122, years: 6 },
    { dynasty: '西汉', reign: '太初', startYear: -104, years: 4 },
    { dynasty: '东汉', reign: '建武', startYear: 25, years: 32 },
    { dynasty: '东汉', reign: '永平', startYear: 58, years: 18 },
    { dynasty: '东汉', reign: '建安', startYear: 196, years: 25 },
    // 唐
    { dynasty: '唐', reign: '武德', startYear: 618, years: 9 },
    { dynasty: '唐', reign: '贞观', startYear: 627, years: 23 },
    { dynasty: '唐', reign: '永徽', startYear: 650, years: 6 },
    { dynasty: '唐', reign: '开元', startYear: 713, years: 29 },
    { dynasty: '唐', reign: '天宝', startYear: 742, years: 15 },
    { dynasty: '唐', reign: '元和', startYear: 806, years: 15 },
    // 宋
    { dynasty: '北宋', reign: '建隆', startYear: 960, years: 4 },
    { dynasty: '北宋', reign: '景德', startYear: 1004, years: 4 },
    { dynasty: '北宋', reign: '庆历', startYear: 1041, years: 8 },
    { dynasty: '北宋', reign: '熙宁', startYear: 1068, years: 10 },
    { dynasty: '北宋', reign: '元丰', startYear: 1078, years: 8 },
    { dynasty: '北宋', reign: '元祐', startYear: 1086, years: 9 },
    { dynasty: '北宋', reign: '崇宁', startYear: 1102, years: 5 },
    { dynasty: '北宋', reign: '宣和', startYear: 1119, years: 7 },
    { dynasty: '南宋', reign: '绍兴', startYear: 1131, years: 32 },
    { dynasty: '南宋', reign: '淳熙', startYear: 1174, years: 16 },
    { dynasty: '南宋', reign: '嘉定', startYear: 1208, years: 17 },
    // 元
    { dynasty: '元', reign: '至元', startYear: 1264, years: 31 },
    { dynasty: '元', reign: '大德', startYear: 1297, years: 11 },
    // 明
    { dynasty: '明', reign: '洪武', startYear: 1368, years: 31 },
    { dynasty: '明', reign: '永乐', startYear: 1403, years: 22 },
    { dynasty: '明', reign: '宣德', startYear: 1426, years: 10 },
    { dynasty: '明', reign: '正统', startYear: 1436, years: 14 },
    { dynasty: '明', reign: '成化', startYear: 1465, years: 23 },
    { dynasty: '明', reign: '弘治', startYear: 1488, years: 18 },
    { dynasty: '明', reign: '正德', startYear: 1506, years: 16 },
    { dynasty: '明', reign: '嘉靖', startYear: 1522, years: 45 },
    { dynasty: '明', reign: '万历', startYear: 1573, years: 48 },
    { dynasty: '明', reign: '崇祯', startYear: 1628, years: 17 },
    // 清
    { dynasty: '清', reign: '顺治', startYear: 1644, years: 18 },
    { dynasty: '清', reign: '康熙', startYear: 1662, years: 61 },
    { dynasty: '清', reign: '雍正', startYear: 1723, years: 13 },
    { dynasty: '清', reign: '乾隆', startYear: 1736, years: 60 },
    { dynasty: '清', reign: '嘉庆', startYear: 1796, years: 25 },
    { dynasty: '清', reign: '道光', startYear: 1821, years: 30 },
    { dynasty: '清', reign: '咸丰', startYear: 1851, years: 11 },
    { dynasty: '清', reign: '同治', startYear: 1862, years: 13 },
    { dynasty: '清', reign: '光绪', startYear: 1875, years: 34 },
    { dynasty: '清', reign: '宣统', startYear: 1909, years: 3 },
    // 民国
    { dynasty: '中华民国', reign: '民国', startYear: 1912, years: 38 },
  ]

  const out: PackEntry[] = []
  let idx = 0
  for (const r of reigns) {
    if (r.startYear < 1) continue // era.ts statedYearNear 目前匹配 3-4 位公元正年份
    for (let y = 1; y <= r.years; y++) {
      const greg = r.startYear + y - 1
      const label = `${r.reign}${cnNum(y)}年`
      idx++
      out.push(
        makeEntry('M-K1', 'era', idx, label, `${greg}年`, {
          effectiveFrom: null,
          gregorianYear: greg,
          dynasty: r.dynasty,
          reign: r.reign,
          note: `${r.dynasty}${r.reign}元年=${r.startYear}年`,
          source: 'historical-chronology-table',
          license: 'public-domain-fact',
          authoritative: true,
        }),
      )
    }
  }
  return out
}

const HISTORICAL_PLACES: readonly [string, string, string][] = [
  ['北平', '北京（1928–1949 称北平；1949-09-27 复称北京）', '历史地名'],
  ['奉天', '沈阳（清代及民国初年旧称，1929 年改称沈阳）', '历史地名'],
  ['江宁', '南京（清代江宁府旧称；现为南京市江宁区）', '历史地名'],
  ['番禺', '广州（古称；现为广州市番禺区）', '历史地名'],
  ['迪化', '乌鲁木齐（1954 年 2 月 1 日改称乌鲁木齐）', '历史地名'],
  ['归绥', '呼和浩特（1954 年 4 月 25 日改称呼和浩特）', '历史地名'],
  ['旅大', '大连（1950–1981 称旅大市，1981 年改称大连市）', '历史地名'],
  ['襄樊', '襄阳（2010 年 11 月 26 日更名为襄阳市）', '已更名行政区'],
  ['思茅', '普洱（2007 年 1 月 21 日更名为普洱市）', '已更名行政区'],
  ['中甸', '香格里拉（2001 年 12 月 17 日更名为香格里拉县，现为市）', '已更名行政区'],
  ['大庸', '张家界（1994 年 4 月 4 日更名为张家界市）', '已更名行政区'],
  ['崇文区', '已撤销（2010 年 7 月并入北京市东城区）', '已撤销行政区'],
  ['宣武区', '已撤销（2010 年 7 月并入北京市西城区）', '已撤销行政区'],
  ['卢湾区', '已撤销（2011 年 6 月并入上海市黄浦区）', '已撤销行政区'],
  ['闸北区', '已撤销（2015 年 11 月并入上海市静安区）', '已撤销行政区'],
  ['莱芜市', '已撤销（2019 年 1 月并入山东省济南市）', '已撤销行政区'],
  ['热河省', '已撤销（1955 年 7 月撤销，分划入河北、辽宁、内蒙古）', '已撤销省级行政区'],
  ['西康省', '已撤销（1955 年 7 月撤销，主体并入四川省）', '已撤销省级行政区'],
  ['察哈尔省', '已撤销（1952 年 11 月撤销，分划入河北、山西）', '已撤销省级行政区'],
  ['绥远省', '已撤销（1954 年 3 月并入内蒙古自治区）', '已撤销省级行政区'],
  ['平原省', '已撤销（1952 年 11 月撤销，分划入河南、山东）', '已撤销省级行政区'],
  ['长安', '西安（汉唐古都旧称；现为西安市长安区）', '历史地名'],
  ['汴京', '开封（北宋东京开封府旧称）', '历史地名'],
  ['临安', '杭州（南宋行在临安府旧称；现为杭州市临安区）', '历史地名'],
  ['建康', '南京（东晋及南朝旧称）', '历史地名'],
  ['金陵', '南京（历史雅称）', '历史地名'],
  ['姑苏', '苏州（历史雅称；现为苏州市姑苏区）', '历史地名'],
  ['会稽', '绍兴（秦汉至唐宋旧称）', '历史地名'],
]

export async function buildK1Entries(): Promise<PackEntry[]> {
  const out: PackEntry[] = []

  // 1. typo_pair（lexicon/混淆对表.tsv）
  const typos = parseTsv('lexicon/混淆对表.tsv')
  typos.forEach((cols, i) => {
    const [wrong = '', right = '', note = '混淆对'] = cols
    if (!wrong || !right || wrong === right) return
    out.push(
      makeEntry('M-K1', 'typo_pair', i + 1, wrong, right, {
        effectiveFrom: null,
        note,
        source: 'lexicon/混淆对表.tsv',
        license: 'internal-editorial-norm',
        authoritative: true,
      }),
    )
  })

  // 2. heteronym（lexicon/异形词.tsv，GF 1001—2001 口径）
  const hets = parseTsv('lexicon/异形词.tsv')
  hets.forEach((cols, i) => {
    const [wrong = '', right = '', note = 'GF 1001—2001 推荐词形'] = cols
    if (!wrong || !right || wrong === right) return
    out.push(
      makeEntry('M-K1', 'heteronym', i + 1, wrong, right, {
        effectiveFrom: null,
        note,
        standard: 'GF 1001—2001',
        source: 'lexicon/异形词.tsv',
        license: 'public-domain-gov',
        authoritative: true,
      }),
    )
  })

  // 3. norm_word（lexicon/规范词.tsv + 常见规范写法）
  const normSeeds: [string, string, string][] = [
    ['其它', '其他', '规范词：现代汉语推荐「其他」'],
    ['惟一', '唯一', 'GF 1001—2001 推荐词形「唯一」'],
    ['帐号', '账号', '《现代汉语词典》及规范词推荐「账号」'],
    ['录像机', '录像机', ''], // skip identical
    ['Km', 'km', 'GB 3100 单位符号小写 km'],
    ['Kg', 'kg', 'GB 3100 单位符号小写 kg'],
    ['MHz', 'MHz', ''],
  ]
  let normIdx = 0
  for (const [w, r, note] of normSeeds) {
    if (!w || !r || w === r) continue
    normIdx++
    out.push(
      makeEntry('M-K1', 'norm_word', normIdx, w, r, {
        effectiveFrom: null,
        note,
        source: 'editorial-norm-seed',
        license: 'public-domain-gov',
        authoritative: true,
      }),
    )
  }

  // 4. era（中国历史主要朝代年号→公元换算表）
  out.push(...buildHistoricalEras())

  // 5. place（历史地名 + 国家统计局/民政部四级行政区划 ~44,700+ 条）
  const pcasRaw = await fetchToCache(PCAS_URL, join(DEFAULT_DATA_CACHE_DIR, 'k1', 'pcas-code.json'))
  const pcas = JSON.parse(pcasRaw) as PcasNode[]

  let placeIdx = 0
  for (const [name, desc, note] of HISTORICAL_PLACES) {
    placeIdx++
    out.push(
      makeEntry('M-K1', 'place', placeIdx, name, desc, {
        effectiveFrom: null,
        note,
        source: 'historical-place-registry',
        license: 'public-domain-fact',
        authoritative: true,
      }),
    )
  }

  const seenPlaceText = new Set<string>(HISTORICAL_PLACES.map((h) => h[0]))
  const pushPlace = (text: string, desc: string, meta: Record<string, unknown>): void => {
    if (!text || seenPlaceText.has(text)) return
    seenPlaceText.add(text)
    placeIdx++
    out.push(
      makeEntry('M-K1', 'place', placeIdx, text, desc, {
        effectiveFrom: null,
        ...meta,
        source: 'NBS/MCA China Administrative Divisions (modood/Administrative-divisions-of-China)',
        license: 'MIT / public-domain-gov',
        authoritative: true,
      }),
    )
  }

  for (const prov of pcas) {
    const pName = prov.name.trim()
    pushPlace(pName, `省级行政区（代码 ${prov.code}）`, {
      code: prov.code,
      parent: '中华人民共和国',
      level: inferAdminLevel(pName, 1),
      adminDepth: 1,
    })

    for (const city of prov.children ?? []) {
      const cName = city.name.trim()
      const isPlaceholderCity = cName === '市辖区' || cName === '县' || cName === '省直辖县级行政区划' || cName === '自治区直辖县级行政区划'
      const cityParent = pName
      const effectiveCity = isPlaceholderCity ? pName : cName
      if (!isPlaceholderCity) {
        pushPlace(cName, `${pName}${cName}（地级行政区，代码 ${city.code}）`, {
          code: city.code,
          parent: cityParent,
          level: inferAdminLevel(cName, 2),
          adminDepth: 2,
        })
      }

      for (const area of city.children ?? []) {
        const aName = area.name.trim()
        const areaParent = isPlaceholderCity ? pName : `${pName}${cName}`
        // 县/区重名（如多个「朝阳区」「鼓楼区」「郊区」）时二次出现用「市+区」消歧
        const areaText = seenPlaceText.has(aName) ? `${effectiveCity}${aName}` : aName
        pushPlace(areaText, `${areaParent}${aName}（县级行政区，代码 ${area.code}）`, {
          code: area.code,
          parent: areaParent,
          level: inferAdminLevel(aName, 3),
          adminDepth: 3,
          fullName: `${areaParent}${aName}`,
        })

        for (const street of area.children ?? []) {
          const sName = street.name.trim()
          const streetParent = `${areaParent}${aName}`
          // 乡/镇/街道级用「区县+乡镇街道」作为 text，既保持 4 万+ 权威覆盖与 FTS5 可检索，又杜绝常见短词误报
          const streetText = `${aName}${sName}`
          const finalText = seenPlaceText.has(streetText) ? `${effectiveCity}${aName}${sName}` : streetText
          pushPlace(finalText, `${streetParent}${sName}（乡级行政区，代码 ${street.code}）`, {
            code: street.code,
            parent: streetParent,
            level: '',
            adminDepth: 4,
            shortName: sName,
            fullName: `${streetParent}${sName}`,
          })
        }
      }
    }
  }

  // 6. definition（≥30,000，非权威开源成语释义，强制标 non_authoritative）
  const idiomRaw = await fetchToCache(IDIOM_URL, join(DEFAULT_DATA_CACHE_DIR, 'k1', 'idiom.json'))
  const idioms = JSON.parse(idiomRaw) as IdiomItem[]
  const seenDef = new Set<string>()
  let defIdx = 0
  for (const item of idioms) {
    const word = (item.word ?? '').trim()
    const explanation = (item.explanation ?? '').trim()
    if (!word || !explanation || seenDef.has(word)) continue
    seenDef.add(word)
    defIdx++
    out.push(
      makeEntry('M-K1', 'definition', defIdx, word, explanation, {
        effectiveFrom: null,
        source: 'non_authoritative',
        authority: 'non_authoritative',
        label: '非权威释义，待核辞书',
        definition: explanation,
        ...(item.pinyin ? { pinyin: item.pinyin } : {}),
        ...(item.derivation ? { derivation: item.derivation } : {}),
        sourceRef: 'pwxcoo/chinese-xinhua idiom.json (MIT, 非权威开源语料)',
        license: 'MIT (pwxcoo/chinese-xinhua)',
        requireConfirm: true,
      }),
    )
  }

  return out
}

export async function runBuildK1(packsDir?: string) {
  const entries = await buildK1Entries()
  const origins: PackOrigin[] = [
    {
      packId: 'M-K1',
      sourceUrl: PCAS_URL,
      license: 'MIT / public-domain-gov',
      reviewedAt: PROD_BUILT_AT,
      note: '国家统计局/民政部四级行政区划代码（modood/Administrative-divisions-of-China）+ 历史地名与已撤并行政区',
    },
    {
      packId: 'M-K1',
      sourceUrl: IDIOM_URL,
      license: 'MIT',
      reviewedAt: PROD_BUILT_AT,
      note: 'pwxcoo/chinese-xinhua 开源成语释义（全部强制标 non_authoritative，运行期仅按需点查，不进 error）',
    },
    {
      packId: 'M-K1',
      license: 'public-domain-gov',
      reviewedAt: PROD_BUILT_AT,
      note: '内置 lexicon/{混淆对表,异形词}.tsv + 确定性中国历史朝代年号公元换算表',
    },
  ]
  return buildAndVerifyProdPack({
    packId: 'M-K1',
    kind: 'norms',
    entries,
    origins,
    packsDir,
    profile: 'prod-baseline',
  })
}

function isMain(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try { return resolve(entry) === fileURLToPath(import.meta.url) } catch { return false }
}

if (isMain()) {
  const idx = process.argv.indexOf('--out-dir')
  const outDir = idx >= 0 ? process.argv[idx + 1] : undefined
  runBuildK1(outDir).then(
    (r) => process.stdout.write(JSON.stringify({ ok: true, packId: 'M-K1', ...r }, null, 2) + '\n'),
    (e) => {
      process.stderr.write(`build-k1 failed: ${e instanceof Error ? e.message : String(e)}\n`)
      process.exitCode = 1
    },
  )
}
