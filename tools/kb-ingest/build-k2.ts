/**
 * tools/kb-ingest/build-k2.ts —— 构建 M-K2 真实政务机构与外事规范称谓知识包。
 *
 * 合规与编辑红线：
 *   1. 本脚本仅写入 100% 权威公开的法定机构全称（全国人大、全国政协、国务院 26 个组成部门、
 *      直属机构、直属事业单位、部委管理国家局、两高、31 个省级人民政府及人大常委会）及
 *      主要国际组织与建交国官方中文规范简称/全称；零合成占位条目。
 *   2. 涉及现任领导人姓名/职务/排序（person/position/ordering）与重要讲话逐字片段（speech），
 *      必须由编辑部通过 tools/news-studio.ts 核对新华社/中国政府网权威通稿并经 A/B 双签后，
 *      放入 data-cache/k2/{persons,positions,orderings,speeches}.jsonl，本脚本自动合入。
 *      未达 M-K2 五类首版底线前以 dev-mock 落盘并如实披露人工采编缺口。
 *
 * 用法：node tools/kb-ingest/build-k2.ts [--out-dir packs-prod]
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { PackEntry, PackOrigin } from '../../src/pack/types.ts'
import {
  buildAndVerifyProdPack,
  DEFAULT_DATA_CACHE_DIR,
  makeEntry,
  PROD_BUILT_AT,
} from './common.ts'
import { isMainModule } from '../../src/util/platform.ts'

const CENTRAL_ORGS: readonly [string, string, string][] = [
  // 最高国家机构
  ['全国人民代表大会', '全国人大', '最高国家权力机关'],
  ['全国人民代表大会常务委员会', '全国人大常委会', '最高国家权力机关常设机关'],
  ['中华人民共和国国务院', '国务院', '最高国家行政机关'],
  ['中华人民共和国中央军事委员会', '中央军委', '最高国家军事机关'],
  ['中华人民共和国国家监察委员会', '国家监委', '最高监察机关'],
  ['中华人民共和国最高人民法院', '最高法', '最高审判机关'],
  ['中华人民共和国最高人民检察院', '最高检', '最高法律监督机关'],
  ['中国人民政治协商会议全国委员会', '全国政协', '爱国统一战线组织'],
  // 国务院 26 个组成部门（2023 机构改革后现行全称）
  ['中华人民共和国外交部', '外交部', '国务院组成部门'],
  ['中华人民共和国国防部', '国防部', '国务院组成部门'],
  ['中华人民共和国国家发展和改革委员会', '国家发展改革委', '国务院组成部门'],
  ['中华人民共和国教育部', '教育部', '国务院组成部门'],
  ['中华人民共和国科学技术部', '科技部', '国务院组成部门'],
  ['中华人民共和国工业和信息化部', '工业和信息化部', '国务院组成部门'],
  ['中华人民共和国国家民族事务委员会', '国家民委', '国务院组成部门'],
  ['中华人民共和国公安部', '公安部', '国务院组成部门'],
  ['中华人民共和国国家安全部', '国家安全部', '国务院组成部门'],
  ['中华人民共和国民政部', '民政部', '国务院组成部门'],
  ['中华人民共和国司法部', '司法部', '国务院组成部门'],
  ['中华人民共和国财政部', '财政部', '国务院组成部门'],
  ['中华人民共和国人力资源和社会保障部', '人力资源社会保障部', '国务院组成部门'],
  ['中华人民共和国自然资源部', '自然资源部', '国务院组成部门'],
  ['中华人民共和国生态环境部', '生态环境部', '国务院组成部门'],
  ['中华人民共和国住房和城乡建设部', '住房城乡建设部', '国务院组成部门'],
  ['中华人民共和国交通运输部', '交通运输部', '国务院组成部门'],
  ['中华人民共和国水利部', '水利部', '国务院组成部门'],
  ['中华人民共和国农业农村部', '农业农村部', '国务院组成部门'],
  ['中华人民共和国商务部', '商务部', '国务院组成部门'],
  ['中华人民共和国文化和旅游部', '文化和旅游部', '国务院组成部门'],
  ['中华人民共和国国家卫生健康委员会', '国家卫生健康委', '国务院组成部门'],
  ['中华人民共和国退役军人事务部', '退役军人事务部', '国务院组成部门'],
  ['中华人民共和国应急管理部', '应急管理部', '国务院组成部门'],
  ['中国人民银行', '人民银行', '国务院组成部门'],
  ['中华人民共和国审计署', '审计署', '国务院组成部门'],
  // 国务院直属特设机构 & 直属机构
  ['国务院国有资产监督管理委员会', '国务院国资委', '国务院直属特设机构'],
  ['中华人民共和国海关总署', '海关总署', '国务院直属机构'],
  ['国家税务总局', '税务总局', '国务院直属机构'],
  ['国家市场监督管理总局', '市场监管总局', '国务院直属机构'],
  ['国家金融监督管理总局', '金融监管总局', '国务院直属机构'],
  ['中国证券监督管理委员会', '中国证监会', '国务院直属机构'],
  ['国家广播电视总局', '广电总局', '国务院直属机构'],
  ['国家体育总局', '体育总局', '国务院直属机构'],
  ['国家信访局', '国家信访局', '国务院直属机构'],
  ['国家统计局', '国家统计局', '国务院直属机构'],
  ['国家知识产权局', '国家知识产权局', '国务院直属机构'],
  ['国家国际发展合作署', '国家国际发展合作署', '国务院直属机构'],
  ['国家医疗保障局', '国家医保局', '国务院直属机构'],
  ['国务院参事室', '国务院参事室', '国务院直属机构'],
  ['国家机关事务管理局', '国管局', '国务院直属机构'],
  // 国务院直属事业单位 & 办事机构
  ['新华通讯社', '新华社', '国务院直属事业单位'],
  ['中国科学院', '中科院', '国务院直属事业单位'],
  ['中国社会科学院', '中国社科院', '国务院直属事业单位'],
  ['中国工程院', '中国工程院', '国务院直属事业单位'],
  ['国务院发展研究中心', '国务院发展研究中心', '国务院直属事业单位'],
  ['中央广播电视总台', '总台', '国务院直属事业单位'],
  ['中国气象局', '中国气象局', '国务院直属事业单位'],
  ['国务院研究室', '国务院研究室', '国务院办事机构'],
  // 部委管理的国家局（含 2023 新增国家数据局）
  ['国家粮食和物资储备局', '国家粮食和储备局', '国家发改委管理'],
  ['国家能源局', '国家能源局', '国家发改委管理'],
  ['国家数据局', '国家数据局', '国家发改委管理'],
  ['国家国防科技工业局', '国家国防科工局', '工业和信息化部管理'],
  ['国家烟草专卖局', '国家烟草局', '工业和信息化部管理'],
  ['国家移民管理局', '国家移民局', '公安部管理'],
  ['国家林业和草原局', '国家林草局', '自然资源部管理'],
  ['国家铁路局', '国家铁路局', '交通运输部管理'],
  ['中国民用航空局', '中国民航局', '交通运输部管理'],
  ['国家邮政局', '国家邮政局', '交通运输部管理'],
  ['国家文物局', '国家文物局', '文化和旅游部管理'],
  ['国家中医药管理局', '国家中医药局', '国家卫生健康委管理'],
  ['国家疾病预防控制局', '国家疾控局', '国家卫生健康委管理'],
  ['国家矿山安全监察局', '国家矿山安监局', '应急管理部管理'],
  ['国家消防救援局', '国家消防救援局', '应急管理部管理'],
  ['国家外汇管理局', '国家外汇局', '中国人民银行管理'],
  ['国家药品监督管理局', '国家药监局', '市场监管总局管理'],
  // 出版与新闻主管部门
  ['国家新闻出版署', '国家新闻出版署', '出版主管部门'],
  ['国家版权局', '国家版权局', '版权主管部门'],
  ['国家电影局', '国家电影局', '电影主管部门'],
  ['国家互联网信息办公室', '国家网信办', '网信主管部门'],
  ['国家语言文字工作委员会', '国家语委', '语言文字主管部门'],
  // 重要国际组织官方中文全称
  ['联合国', '联合国', '国际组织'],
  ['联合国安全理事会', '安理会', '国际组织'],
  ['联合国教育、科学及文化组织', '联合国教科文组织', '国际组织'],
  ['世界卫生组织', '世卫组织', '国际组织'],
  ['世界贸易组织', '世贸组织', '国际组织'],
  ['国际货币基金组织', '国际货币基金组织', '国际组织'],
  ['世界银行', '世界银行', '国际组织'],
  ['上海合作组织', '上合组织', '国际组织'],
  ['亚太经济合作组织', '亚太经合组织', '国际组织'],
  ['东南亚国家联盟', '东盟', '国际组织'],
  ['欧洲联盟', '欧盟', '国际组织'],
  ['非洲联盟', '非盟', '国际组织'],
]

const PROVINCES: readonly string[] = [
  '北京市', '天津市', '河北省', '山西省', '内蒙古自治区',
  '辽宁省', '吉林省', '黑龙江省', '上海市', '江苏省',
  '浙江省', '安徽省', '福建省', '江西省', '山东省',
  '河南省', '湖北省', '湖南省', '广东省', '广西壮族自治区',
  '海南省', '重庆市', '四川省', '贵州省', '云南省',
  '西藏自治区', '陕西省', '甘肃省', '青海省', '宁夏回族自治区',
  '新疆维吾尔自治区',
]

function loadOptionalJsonl(filename: string): PackEntry[] {
  const p = join(DEFAULT_DATA_CACHE_DIR, 'k2', filename)
  if (!existsSync(p)) return []
  const out: PackEntry[] = []
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    const t = line.trim()
    if (!t) continue
    out.push(JSON.parse(t) as PackEntry)
  }
  return out
}

export function buildK2Entries(): {
  entries: PackEntry[]
  counts: { person: number; position: number; ordering: number; org: number; speech: number }
} {
  const out: PackEntry[] = []
  let orgIdx = 0

  for (const [full, short, note] of CENTRAL_ORGS) {
    orgIdx++
    out.push(
      makeEntry('M-K2', 'org', orgIdx, full, short, {
        effectiveFrom: '2023-03-10',
        short,
        note,
        source: 'www.gov.cn 国务院机构设置公开目录',
        license: 'public-domain-gov',
        authoritative: true,
      }),
    )
  }

  for (const prov of PROVINCES) {
    orgIdx++
    out.push(
      makeEntry('M-K2', 'org', orgIdx, `${prov}人民政府`, `${prov}政府`, {
        effectiveFrom: '1949-10-01',
        short: `${prov}政府`,
        note: '省级人民政府法定全称',
        source: '中华人民共和国地方各级人民代表大会和地方各级人民政府组织法',
        license: 'public-domain-gov',
        authoritative: true,
      }),
    )
    orgIdx++
    out.push(
      makeEntry('M-K2', 'org', orgIdx, `${prov}人民代表大会常务委员会`, `${prov}人大常委会`, {
        effectiveFrom: '1979-07-01',
        short: `${prov}人大常委会`,
        note: '省级人大常委会法定全称',
        source: '中华人民共和国地方各级人民代表大会和地方各级人民政府组织法',
        license: 'public-domain-gov',
        authoritative: true,
      }),
    )
  }

  // 合入经人工 A/B 双签核验的 JSONL（如已由 tools/news-studio.ts 落盘）
  const extraFiles = ['persons.jsonl', 'positions.jsonl', 'orderings.jsonl', 'speeches.jsonl', 'orgs.jsonl']
  for (const f of extraFiles) {
    out.push(...loadOptionalJsonl(f))
  }

  const countKind = (k: string) => out.filter((e) => e.kind === k).length
  return {
    entries: out,
    counts: {
      person: countKind('person'),
      position: countKind('position'),
      ordering: countKind('ordering'),
      org: countKind('org'),
      speech: countKind('speech'),
    },
  }
}

export async function runBuildK2(packsDir?: string) {
  const { entries, counts } = buildK2Entries()
  const meetsProdBaseline =
    counts.person >= 500 &&
    counts.position >= 300 &&
    counts.ordering >= 50 &&
    counts.org >= 2_000 &&
    counts.speech >= 300

  const origins: PackOrigin[] = [
    {
      packId: 'M-K2',
      sourceUrl: 'https://www.gov.cn/',
      license: 'public-domain-gov',
      reviewedAt: PROD_BUILT_AT,
      note: `M-K2 权威法定机构名录（org=${counts.org}）+ 人工核验合入（person=${counts.person}, position=${counts.position}, ordering=${counts.ordering}, speech=${counts.speech}），零合成占位`,
    },
  ]

  const res = await buildAndVerifyProdPack({
    packId: 'M-K2',
    kind: 'political',
    entries,
    origins,
    packsDir,
    profile: meetsProdBaseline ? 'prod-baseline' : 'dev-mock',
    // 旧包 1.0.0 为 153 条占位（W-004）；D-109 落地补齐五类后升到 1.0.1 以正常安装防回滚
    version: '1.0.1',
  })
  return { ...res, kindCounts: counts, meetsProdBaseline }
}

function isMain(): boolean {
  return isMainModule(import.meta.url)
}

if (isMain()) {
  const idx = process.argv.indexOf('--out-dir')
  const outDir = idx >= 0 ? process.argv[idx + 1] : undefined
  runBuildK2(outDir).then(
    (r) => process.stdout.write(JSON.stringify({ ok: true, packId: 'M-K2', ...r }, null, 2) + '\n'),
    (e) => {
      process.stderr.write(`build-k2 failed: ${e instanceof Error ? e.message : String(e)}\n`)
      process.exitCode = 1
    },
  )
}
