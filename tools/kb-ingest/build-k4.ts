/**
 * tools/kb-ingest/build-k4.ts —— 构建 M-K4 生产知识包（出版国家标准与行业标准目录）。
 *
 * 合规依据：《中华人民共和国著作权法》第五条（国家机关规范性文件及公开标准目录元数据）。
 * 用法：node tools/kb-ingest/build-k4.ts [--out-dir packs-prod]
 */
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import type { PackEntry, PackOrigin } from '../../src/pack/types.ts'
import { buildAndVerifyProdPack, makeEntry, PROD_BUILT_AT } from './common.ts'

interface StandardSeed {
  code: string
  title: string
  effectiveFrom: string
  category: string
  aliases: string[]
  summary: string
}

const PUBLISHING_STANDARDS: readonly StandardSeed[] = [
  {
    code: 'GB/T 15834—2011',
    title: '标点符号用法',
    effectiveFrom: '2012-06-01',
    category: '文字与标点',
    aliases: ['GB/T 15834-2011', 'GB/T15834-2011', 'GB/T 15834'],
    summary: '规定现代汉语 17 种标点符号的定义、形式、基本用法及引号、括号、书名号、连接号、破折号、省略号等的配合规则。',
  },
  {
    code: 'GB/T 15835—2011',
    title: '出版物上数字用法',
    effectiveFrom: '2011-11-01',
    category: '数字用法',
    aliases: ['GB/T 15835-2011', 'GB/T15835-2011', 'GB/T 15835'],
    summary: '规定出版物上阿拉伯数字与汉字数字的使用原则、概数/定数/日期/时间/计量/编排及数值范围（～/—）表示法。',
  },
  {
    code: 'GB 3100—1993',
    title: '国际单位制及其应用',
    effectiveFrom: '1994-07-01',
    category: '量和单位',
    aliases: ['GB 3100-1993', 'GB3100-1993', 'GB 3100'],
    summary: '规定国际单位制（SI）基本单位、辅助单位、导出单位、词头及我国法定计量单位的符号书写规范（正体、大小写与数值空格）。',
  },
  {
    code: 'GB 3101—1993',
    title: '有关量、单位和符号的一般原则',
    effectiveFrom: '1994-07-01',
    category: '量和单位',
    aliases: ['GB 3101-1993', 'GB3101-1993', 'GB 3101'],
    summary: '规定物理量符号（斜体）、单位符号（正体）、数字符号、数学运算符号及上下标排印的一般原则。',
  },
  {
    code: 'GB 3102—1993',
    title: '量和单位（系列标准 GB 3102.1～13—1993）',
    effectiveFrom: '1994-07-01',
    category: '量和单位',
    aliases: ['GB 3102-1993', 'GB 3100～3102—1993', 'GB 3100-3102-1993'],
    summary: '涵盖空间和时间、周期现象、力学、热学、电学和磁学、光、声学、物理化学、原子核物理等 13 个分部的量与单位名称及符号。',
  },
  {
    code: 'GB/T 7714—2015',
    title: '信息与文献 参考文献著录规则',
    effectiveFrom: '2015-12-01',
    category: '参考文献',
    aliases: ['GB/T 7714-2015', 'GB/T7714-2015', 'GB/T 7714'],
    summary: '规定顺序编码制与著者-出版年制的参考文献著录项目、文献类型标识（M/J/C/D/R/S/N/EB/OL）、标点及正文引注对应规则。',
  },
  {
    code: 'GB/T 12450—2001',
    title: '图书书名页',
    effectiveFrom: '2002-01-01',
    category: '图书体例',
    aliases: ['GB/T 12450-2001', 'GB/T12450-2001', 'GB/T 12450'],
    summary: '规定图书主书名页（扉页）与版权页（CIP 在版编目数据、ISBN、版次、印次、印张、字数、定价、责任者等）的必备内容与排印格式。',
  },
  {
    code: 'GB/T 12451—2023',
    title: '图书在版编目数据',
    effectiveFrom: '2024-04-01',
    category: '图书体例',
    aliases: ['GB/T 12451-2023', 'GB/T12451-2023', 'GB/T 12451'],
    summary: '规定图书在版编目（CIP）数据的结构、著录项、中图法分类号、主题词、ISBN 与印刷格式，替代 GB/T 12451—2001。',
  },
  {
    code: 'CY/T 266—2023',
    title: '图书编校质量差错判定和计算方法',
    effectiveFrom: '2023-10-01',
    category: '编校质量',
    aliases: ['CY/T 266-2023', 'CY/T266-2023', 'CY/T 266'],
    summary: '规定图书编校差错的分类计分标准（文字差错 1 分/处、标点/格式 0.5 分/处、知识性/事实性/语法 2 分/处、政治性差错一票否决）及万分之一合格线。',
  },
  {
    code: 'GF 1001—2001',
    title: '第一批异形词整理表',
    effectiveFrom: '2002-03-31',
    category: '语言文字规范',
    aliases: ['GF 1001-2001', '第一批异形词整理表'],
    summary: '教育部与国家语委发布的 338 组现代汉语异形词推荐词形规范，明确出版物应优先采用推荐词形（如「按语」「笔画」「成分」「唯一」）。',
  },
  {
    code: '国发〔2013〕23号',
    title: '通用规范汉字表',
    effectiveFrom: '2013-06-05',
    category: '语言文字规范',
    aliases: ['通用规范汉字表', '8105字表'],
    summary: '国务院发布的 8,105 个通用规范汉字（一级 3,500 字、二级 3,000 字、三级 1,605 字），三级字主要用于姓氏人名、地名、科学技术术语及文言文。',
  },
  {
    code: 'GB/T 16159—2012',
    title: '汉语拼音正词法基本规则',
    effectiveFrom: '2012-10-01',
    category: '语言文字规范',
    aliases: ['GB/T 16159-2012', '汉语拼音正词法'],
    summary: '规定汉语拼音拼写现代汉语的分词连写、人名地名拼写、大小写、移行及标调基本规则。',
  },
  {
    code: 'GB/T 14706—1993',
    title: '校对符号及其用法',
    effectiveFrom: '1994-07-01',
    category: '编校质量',
    aliases: ['GB/T 14706-1993', '校对符号及其用法'],
    summary: '规定出版物校样校对所使用的字符改动、位置移动、行距字距调整、保留等标准校对符号及其使用方式。',
  },
  {
    code: 'GB/T 9851—2008',
    title: '印刷技术术语',
    effectiveFrom: '2009-01-01',
    category: '出版术语',
    aliases: ['GB/T 9851-2008', '印刷技术术语'],
    summary: '规定出版印刷领域基础术语、印前排版、制版、印刷及印后装订的标准中文术语及定义。',
  },
  {
    code: 'CY/T 119—2015',
    title: '学术出版规范 注释',
    effectiveFrom: '2015-01-29',
    category: '学术出版规范',
    aliases: ['CY/T 119-2015', '学术出版规范 注释'],
    summary: '规定学术图书与期刊中释义性注释、引文注释的标注位置、编号形式（脚注/尾注/夹注）及排印体例。',
  },
  {
    code: 'CY/T 121—2015',
    title: '学术出版规范 表格',
    effectiveFrom: '2015-01-29',
    category: '学术出版规范',
    aliases: ['CY/T 121-2015', '学术出版规范 表格'],
    summary: '规定学术出版物中三线表、表序、表题、表头、表身、表注、续表及数值对齐与单位标注规范。',
  },
  {
    code: 'CY/T 170—2019',
    title: '学术出版规范 图书脚注文献',
    effectiveFrom: '2019-07-01',
    category: '学术出版规范',
    aliases: ['CY/T 170-2019', '图书脚注文献'],
    summary: '规定学术图书采用脚注标注引文文献时的著录格式、古籍/外文文献著录及同页/隔页重复引用的简略规则。',
  },
  {
    code: 'CY/T 171—2019',
    title: '学术出版规范 插图',
    effectiveFrom: '2019-07-01',
    category: '学术出版规范',
    aliases: ['CY/T 171-2019', '学术出版规范 插图'],
    summary: '规定学术出版物中插图（含地图审图号、坐标轴量纲、图序、图题、图注、分图号）的编排与质量要求。',
  },
  {
    code: 'CY/T 172—2019',
    title: '学术出版规范 关键词',
    effectiveFrom: '2019-07-01',
    category: '学术出版规范',
    aliases: ['CY/T 172-2019', '学术出版规范 关键词'],
    summary: '规定学术出版物关键词的选取原则、数量范围、术语规范化及排序与分隔规则。',
  },
  {
    code: 'CY/T 173—2019',
    title: '学术出版规范 版权页',
    effectiveFrom: '2019-07-01',
    category: '学术出版规范',
    aliases: ['CY/T 173-2019', '学术出版规范 版权页'],
    summary: '规定学术图书版权页的必备项、基金项目标注、责任编辑与校对署名及版权声明规范。',
  },
]

export function buildK4Entries(): PackEntry[] {
  return PUBLISHING_STANDARDS.map((s, idx) =>
    makeEntry('M-K4', 'standard', idx + 1, s.code, s.title, {
      effectiveFrom: s.effectiveFrom,
      title: s.title,
      category: s.category,
      aliases: s.aliases,
      summary: s.summary,
      source: 'public-standard-catalog',
      license: 'public-domain-gov',
      authoritative: true,
    }),
  )
}

export async function runBuildK4(packsDir?: string) {
  const entries = buildK4Entries()
  const origins: PackOrigin[] = [
    {
      packId: 'M-K4',
      sourceUrl: 'https://openstd.samr.gov.cn/',
      license: 'public-domain-gov',
      reviewedAt: PROD_BUILT_AT,
      note: `M-K4: ${entries.length} 项中国出版国家标准与新闻出版行业标准目录元数据（依据《著作权法》第五条公开标准目录信息整理）`,
    },
  ]
  return buildAndVerifyProdPack({
    packId: 'M-K4',
    kind: 'standard',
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
  runBuildK4(outDir).then(
    (r) => process.stdout.write(JSON.stringify({ ok: true, packId: 'M-K4', ...r }, null, 2) + '\n'),
    (e) => {
      process.stderr.write(`build-k4 failed: ${e instanceof Error ? e.message : String(e)}\n`)
      process.exitCode = 1
    },
  )
}
