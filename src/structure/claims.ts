/**
 * structure/claims.ts —— 职务声明（人名 + 职务）规则抽取（B1-02）。
 *
 * 依据：docs/plan/...v1.7 §4 P3「职务声明抽取（v1.5）」/ §6 S2.5 / §7「P1 谓词 manuscriptClaim」。
 *  - extractClaims(bm)：纯规则（0 次 LLM）在 BookMap 上抽「人名 + 职务」模式 → Claim[]（source: 'rule'）。
 *  - addClaimsFromLlm(claims, suspects, bm?)：把 PROOF_BOOK 输出的 claim_suspect 补进来（source: 'llm'）。
 *    去重键 = blockId + person + position（与规则抽出的重复则丢弃，规则优先）。
 *  - position 归一口径：有 org → `${org}·${title}`；无 org → `${title}`。两侧均 NFKC（全半角统一）+ 去空白。
 *  - Claim.claimId = `clm-${hash8}`（内容哈希，确定性；同输入两次运行 id 相同）。
 *  - 偏移口径同 docs/CONTRACTS.md §0：UTF-16 code unit、半开区间 [charStart, charEnd)、相对块原文 block.text；
 *    asOfQuote === block.text.slice(charStart, charEnd)。
 *  - 匹配在 NFKC 规范化文本上进行（全角 ＣＥＯ 也能命中），偏移经字符映射回原 block.text。
 *  - 受保护 / 默认排除块（block.excluded：quote / classic / code / textbox / field / revision）不抽：
 *    引文与代码里的「人名 + 职务」不是书稿作者的职务声明。
 *  - 运行时：Node 24 原生 TS（仅可擦除语法），只用 node:* 内置模块。
 */
import type { BookMap } from '../contracts.ts'
import { shortHash } from '../util/hash.ts'
import { nfkc } from '../util/text.ts'
import type { LedgerEntryInput } from './ledger.ts'

// ------------------------------------------------------------------ types

export interface Claim {
  /** `clm-${hash8}`（内容哈希，确定性）。 */
  claimId: string
  /** 人名（归一：NFKC + 去空白）。 */
  person: string
  /** 归一职务：有 org → `org·title`；无 org → `title`。 */
  position: string
  org?: string
  title?: string
  /** 稿件原文中的职务声明引文（=== block.text.slice(charStart, charEnd)）。 */
  asOfQuote: string
  blockId: string
  charStart: number
  charEnd: number
  source: 'rule' | 'llm'
  /** 规则抽取命中的模式 id（source: 'rule' 时给出，便于追溯）。 */
  pattern?: string
}

/** PROOF_BOOK `claim_suspect` 的输入形状（字段尽量宽松，缺 person / position 的条目会被丢弃）。 */
export interface ClaimSuspect {
  person?: string
  position?: string
  org?: string
  title?: string
  blockId?: string
  charStart?: number
  charEnd?: number
  asOfQuote?: string
  quote?: string
}

export interface ClaimPattern {
  id: string
  /** 人类可读的模式说明（中文）。 */
  description: string
  /** 示例句。 */
  example: string
  /** 在 NFKC 规范化文本上运行的全局正则（命名组 person / org / title / pretitle）。 */
  re: RegExp
}

// ------------------------------------------------------------------ vocabularies

/** 常见单字姓（覆盖常用姓；「曾 / 任 / 于」等既是姓又是动词的字只在姓位生效）。 */
const SURNAMES =
  '王李张刘陈杨黄赵周吴徐孙马朱胡郭何高林罗郑梁谢宋唐许韩冯邓曹彭曾肖田董袁潘于蒋蔡余杜叶程苏魏吕丁任沈姚卢姜崔钟谭陆汪范金石廖贾夏韦付方白邹孟熊秦邱江尹薛闫段雷侯龙史陶黎贺顾毛郝龚邵万钱严覃武戴莫孔向汤'

/** 复姓（姓位优先按复姓匹配）。 */
const COMPOUND_SURNAMES = ['欧阳', '司马', '上官', '诸葛', '慕容', '东方', '皇甫', '尉迟', '长孙', '宇文', '司徒', '司空']

/**
 * 职务词表（长的排前面，避免「副校长」被「校长」截断）。
 * 说明：名字用字不再用「停用字黑名单」排除（那会把 张为民 / 李在明 / 张和平 这类名字整批封杀）；
 * 改为人名整串匹配后再做「职务前缀回拨」（rebalanceTitle，如 欧阳明副+教授 → 欧阳明+副教授）。
 */
const TITLES: string[] = [
  '博士生导师', '硕士生导师', '副研究员', '助理教授', '高级工程师', '首席科学家', '首席经济学家',
  '首席执行官', '首席运营官', '副总编辑', '副主编', '副校长', '副院长', '副所长', '副主任', '副书记',
  '副主席', '副理事长', '副秘书长', '副总经理', '副总裁', '副部长', '副局长', '副厅长', '副处长',
  '副总会计师', '总工程师', '总编辑', '理事长', '秘书长', '总经理助理', '校长助理', '教研部主任',
  '馆长助理', '副馆长', '董事长', '总经理', '理事长', '系主任', '副教授', '研究员', '院士', '校长',
  '院长', '所长', '主任', '主编', '社长', '书记', '部长', '局长', '厅长', '主席', '经理', '总裁',
  '总监', '处长', '科长', '讲师', '编辑', '委员', '常委', '理事', '监事', '顾问', '馆长', '教授',
  '博导', 'CEO', 'CFO', 'CTO', 'COO',
]

/** 人名前可选的称谓 / 头衔（「张三同志任…」「王芳博士现任…」）。 */
const HONORIFICS = ['同志', '先生', '女士', '博士']
/** 人名与任职动词之间可选的时间副词（「李明先后任…」「目前任…」）。 */
const ADVERBS = ['先后', '此前', '目前', '后来']
/**
 * 机构名前的连接 / 修饰词（「张三，现任复旦大学教授」「张三，著名复旦大学教授」）。
 * 在 org 捕获之后做剥离（不进正则），避免把「前沿交叉研究院」「现代文学研究所」这类机构名吃掉首字。
 *  - TIME_CONNECTORS：明确的时间 / 状态副词（现任 / 曾为 / 历任 / 时任 / 身为 …），见即剥。
 *  - MODIFIER_CONNECTORS：修饰性形容词（著名 / 资深 / 特聘 / 兼职 / 全职），只有在剥掉后剩下的
 *    仍是一个合法机构名（长度 ≥ 4 且以机构后缀结尾）时才剥（「资深复旦大学」→ 复旦大学；
 *    「知名广告公司」「青年政治学院」不在列表里，整词保留为机构名）。
 *  - SINGLE_CONNECTORS：单字连接词（系 / 是 / 为 / 原 / 前 / 任 / 现 / 该），剥离后仍须是合法机构名，
 *    且不能破坏机构名首字（前海 / 前沿 / 前锋 / 前进 / 原子 / 原道 / 原著 / 现代 / 系统 …）。
 */
const TIME_CONNECTORS = [
  '现任', '现为', '曾任', '曾为', '原任', '时任', '时为', '新任', '新聘', '前任', '历任',
  '此前为', '此后为', '目前为', '身为', '此前', '目前', '先后为', '先后',
  // 逗号后接任职动词（「张三，兼任复旦大学教授」「张三，出任复旦大学校长」）同样不能进 org
  '兼任', '出任', '担任', '受聘担任', '受聘为', '获聘为', '被聘为', '聘为', '受聘',
]
const MODIFIER_CONNECTORS = ['著名', '资深', '特聘', '兼职', '全职', '知名']
const SINGLE_CONNECTORS = ['系', '是', '为', '原', '前', '任', '现', '该']
/** 剥离后仍以这些连接词开头 → 剥不动，不是机构名（rev-b1-02f 缺陷 2）。 */
const CONNECTOR_PREFIX_RE = new RegExp(`^(?:${[...TIME_CONNECTORS, ...MODIFIER_CONNECTORS].map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`)
/** 单字连接词与机构名首字冲突的例外（out 去掉连接词后若以这些字打头，则视为机构名，不剥离）。 */
const SINGLE_CONNECTOR_GUARD: Record<string, string[]> = {
  '系': ['统'], '现': ['代'], '前': ['沿', '海', '锋', '进'], '原': ['子', '道', '著'], '任': ['何'], '该': ['校', '院'],
}
/** 任职动词（「任」类，P1）。 */
const ACT_VERBS = ['现任', '曾任', '兼任', '任']
/** 任职动词（「担任」类，P3；必须带明确动词）。 */
const SERVE_VERBS = ['受聘担任', '受聘为', '获聘为', '被聘为', '聘为', '担任', '出任']

/**
 * 人名停用词 / 非人名词：这些词由「姓字 + 名用字」误拼而来（高校 / 高教社 / 高级 / 任高级 …）。
 * 命中（相等或包含）即判定不是人名，丢弃该命中。
 */
const NON_PERSON_WORDS: string[] = [
  '高校', '高教', '高教社', '大学', '学校', '学院', '公司', '集团', '医院', '委员', '理事', '顾问',
  '高级', '资深', '各级', '全国', '各地', '该校', '本校', '我国', '他们', '我们', '大家', '政府',
  '协会', '学会', '中心', '单位', '部门', '机构', '人员', '学生', '教师', '校长', '院长', '教授',
  '主任', '主编', '社长', '书记', '部长', '局长', '厅长', '主席', '经理', '总裁', '总监', '处长',
  '科长', '讲师', '编辑', '常委', '监事', '馆长', '博导', '院士', '研究员', '工程师', '董事长',
  '理事长', '秘书长', '专家', '学者', '教授们', '人员', '代表', '委员们',
]
/**
 * 人名末字不可能是这些（机构/职务类词尾 + 职衔缩写 等/副/总/编）：
 * 「王副校长」「朱总经理」「李总编辑」「马总经理」「张三等教授」里的人名末字只能属于职务词。
 */
const NON_PERSON_END = '校社团院馆局部厅署委长师者们级等副总编'

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function dedupeSortByLenDesc(list: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const w of list) if (w && !seen.has(w)) { seen.add(w); out.push(w) }
  return out.sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0))
}

const TITLE_LIST = dedupeSortByLenDesc(TITLES.map((t) => nfkc(t)))
const TITLE_SET = new Set(TITLE_LIST)
/** 职务词规范大小写映射（ｃｅｏ / ceo → CEO）。 */
const TITLE_BY_LOWER = new Map(TITLE_LIST.map((t) => [t.toLowerCase(), t]))
const TITLE_ALT = TITLE_LIST.map(escapeRe).join('|')
const TITLE_SRC = `(?<title>${TITLE_ALT})`
const TITLE_NG = `(?:${TITLE_ALT})`

const HONORIFIC_ALT = dedupeSortByLenDesc(HONORIFICS).map(escapeRe).join('|')
const ADVERB_ALT = dedupeSortByLenDesc(ADVERBS).map(escapeRe).join('|')
const ACT_VERB_ALT = dedupeSortByLenDesc(ACT_VERBS).map(escapeRe).join('|')
const SERVE_VERB_ALT = dedupeSortByLenDesc(SERVE_VERBS).map(escapeRe).join('|')

/** 人名与任职动词之间：可选称谓 + 可选前置职称（捕获为 pretitle）+ 可选时间副词。 */
const PRE_VERB = `(?:${HONORIFIC_ALT})?(?<pretitle>${TITLE_ALT})?(?:${ADVERB_ALT})?`

/**
 * 任职动词全集（ACT / SERVE 两族 + 当选/获评/获聘/被聘/受聘 等谓词）。
 * 人名用字不设停用字黑名单（张为民 / 李在明 / 张和平 / 王任 / 王任重 这些名字不能被封杀）；
 * 人名与动词的边界改由「命中后动词回拨」处理：person 末字 + 已匹配动词 若能拼成更长的任职动词，
 * 则该字属于动词（张三现+任 → 张三+现任；张三担+任 → 张三+担任；欧阳明现+任 → 欧阳明+现任）。
 * 2 字人名不回拨（李现+任 → 李现，保留「李现」这个真名）。
 */
const ALL_VERB_SET = new Set(
  [...ACT_VERBS, ...SERVE_VERBS, '当选', '获评', '获聘', '被聘', '受聘', '受聘担任'].map((v) => nfkc(v)),
)
/** 人名用字：任意汉字（不用停用字黑名单，见上）。 */
const GIVEN = '[\\u4e00-\\u9fff]'
/** 人名：常见姓（单字姓或复姓）+ 1–2 个汉字（合计 2–3 字；复姓 3–4 字）。 */
const NAME_SRC = `(?:${COMPOUND_SURNAMES.join('|')}|[${SURNAMES}])${GIVEN}{1,2}`

/** 机构后缀（长的排前面）。 */
const ORG_SUFFIXES: string[] = [
  '大学', '学院', '研究院', '研究所', '科学院', '出版社', '杂志社', '编辑部', '委员会', '基金会', '实验室',
  '集团', '公司', '医院', '中心', '协会', '学会', '政府', '报社', '通讯社', '办公厅',
  '部', '局', '厅', '委', '署', '办', '社', '馆', '系', '所', '院', '台', '站',
]
const ORG_SUFFIX_ALT = dedupeSortByLenDesc(ORG_SUFFIXES).map(escapeRe).join('|')
/** 机构：2–16 个汉字 / 拉丁字母 / 间隔号 + 机构后缀（惰性匹配，靠后缀定界）。 */
const ORG_SRC = `(?<org>[\\u4e00-\\u9fffA-Za-z·]{1,16}?(?:${ORG_SUFFIX_ALT}))`
const ORG_OPT = `(?:${ORG_SRC})?`

/** 作者简介插叙：≤3 个「不含逗号/句号的短语 + 逗号」（男 / 汉族 / 1960年2月生 / 博士 / 某某基金获得者 …）。 */
const BIO_PHRASE = `[^，,。；;（）()]{1,24}[，,]\\s*`
const BIO_OPT = `(?:${BIO_PHRASE}){0,3}?`
/**
 * 并列职务尾——不进入 position，但保留在命中区间内。
 *  - TITLE_TAIL_COMMA（P2 行内）：允许「、博士生导师」或「，博士生导师」；
 *    但逗号后可并列的职务词排除同时可作动词的 主编 / 编辑 / 顾问（「中华书局总编辑，主编了多部丛书」不能被吞）。
 *  - TITLE_TAIL_PAREN（P4 括号内）：「（复旦大学教授，博导）」「（复旦大学教授、博士生导师）」。
 */
const TITLE_COMMA_TAIL_ALT = dedupeSortByLenDesc(
  TITLE_LIST.filter((t) => !['主编', '编辑', '顾问'].includes(t)),
).map(escapeRe).join('|')
const TITLE_TAIL_COMMA = `(?:、\\s*${TITLE_NG}|[，,]\\s*(?:${TITLE_COMMA_TAIL_ALT}))*`
const TITLE_TAIL_PAREN = `(?:[、,，]\\s*${TITLE_NG})*`

// ------------------------------------------------------------------ patterns (5 条中文模式)

/**
 * 5 条中文「人名 + 职务」模式：
 *  P1-REN    人名 + [称谓/前置职称/副词] + 任/现任/曾任/兼任 + [连接词] + [机构] + 职务
 *  P2-COMMA  人名 + ， +（≤3 个简介短语 + 逗号）+ [连接词] + [机构] + 职务 + [并列职务尾]
 *  P3-SERVE  人名 + [称谓/前置职称/副词] + 担任/出任/受聘为/获聘为/被聘为/聘为 + [连接词] + [机构] + 职务
 *  P4-PAREN  人名 + （ +（≤3 个简介短语 + 逗号）+ [连接词] + [机构] + 职务 + [并列职务尾] + ）
 *  P5-TITLE  人名 + 职称（无机构 → position = title）
 * 统一后处理：职务前缀回拨（欧阳明副+教授 → 欧阳明+副教授）、人名合理性过滤（高校/高级/任高级 等丢弃）、
 * 包含抑制（被更长命中严格包住的短命中丢弃）。
 */
export const CLAIM_PATTERNS: ClaimPattern[] = [
  {
    id: 'P1-REN',
    description: '人名 + [称谓/前置职称/副词] + 任/现任/曾任/兼任 + [机构]（可带 现任/著名/原 等连接词前缀，后处理剥离）+ 职务',
    example: '张三任复旦大学教授',
    re: new RegExp(`(?<person>${NAME_SRC})${PRE_VERB}(?<verb>${ACT_VERB_ALT})${ORG_OPT}${TITLE_SRC}`, 'gui'),
  },
  {
    id: 'P2-COMMA',
    description: '人名 + ， +（≤3 个简介短语）+ [机构]（可带连接词前缀）+ 职务 + [并列职务尾]',
    example: '李四，复旦大学校长',
    re: new RegExp(
      `(?<person>${NAME_SRC})[，,]\\s*${BIO_OPT}${ORG_OPT}${TITLE_SRC}${TITLE_TAIL_COMMA}`,
      'gui',
    ),
  },
  {
    id: 'P3-SERVE',
    description: '人名 + [称谓/前置职称/副词] + 担任/出任/受聘为/获聘为/被聘为/聘为 + [机构]（可带连接词前缀）+ 职务',
    example: '王五教授担任浙江大学校长',
    re: new RegExp(`(?<person>${NAME_SRC})${PRE_VERB}(?<verb>${SERVE_VERB_ALT})${ORG_OPT}${TITLE_SRC}`, 'gui'),
  },
  {
    id: 'P4-PAREN',
    description: '人名 + （ +（≤3 个简介短语）+ [机构]（可带连接词前缀）+ 职务 + [并列职务尾] + ）',
    example: '张三（复旦大学教授）',
    re: new RegExp(
      `(?<person>${NAME_SRC})[（(]\\s*${BIO_OPT}${ORG_OPT}${TITLE_SRC}${TITLE_TAIL_PAREN}\\s*[）)]`,
      'gui',
    ),
  },
  {
    id: 'P5-TITLE',
    description: '人名 + 职称（无机构，position = title）',
    example: '王五教授指出……',
    re: new RegExp(`(?<person>${NAME_SRC})${TITLE_SRC}`, 'gui'),
  },
]

// ------------------------------------------------------------------ normalization

/** 归一人名：NFKC（全半角统一）+ 去全部空白。 */
export function normalizePerson(s: string | undefined | null): string {
  return typeof s === 'string' ? nfkc(s).replace(/\s+/g, '').trim() : ''
}

function cleanPart(s: string | undefined | null): string {
  if (typeof s !== 'string') return ''
  return nfkc(s)
    .replace(/\s+/g, '')
    .replace(/^[·、，,。.;；:：]+/, '')
    .replace(/[·、，,。.;；:：]+$/, '')
}

/** 归一职务：有 org → `org·title`；无 org → `title`（两侧 NFKC 全半角统一 + 去空白）。 */
export function normalizePosition(org: string | undefined | null, title: string | undefined | null): string {
  const t = cleanPart(title)
  const o = cleanPart(org)
  if (!t) return o
  return o ? `${o}·${t}` : t
}

/** 归一任意 position 串（用于 LLM 直接给 position 的情况）：NFKC + 去空白 + 规范化间隔号。 */
export function normalizePositionText(s: string | undefined | null): string {
  if (typeof s !== 'string') return ''
  const parts = nfkc(s).split(/[·•・]/).map((p) => p.replace(/\s+/g, '').trim()).filter((p) => p.length > 0)
  return parts.join('·')
}

/** 由归一 position 拆出 { org, title }（最后一个间隔号前是 org，其后是 title；无间隔号则只有 title）。 */
export function splitPosition(position: string): { org?: string; title: string } {
  const p = normalizePositionText(position)
  const i = p.lastIndexOf('·')
  if (i < 0) return { title: p }
  return { org: p.slice(0, i), title: p.slice(i + 1) }
}

/** claimId = `clm-${hash8}`（内容哈希，确定性）。 */
export function claimIdOf(blockId: string, person: string, position: string): string {
  return `clm-${shortHash(`${blockId}|${person}|${position}`, 8)}`
}

/** 单条职务声明引文的长度上限（字符）；超过视为 LLM 幻觉区间，丢弃。 */
const MAX_CLAIM_QUOTE = 200

/** 去重键：blockId + person + position（claim_suspect 合并去重口径，见 §4 P3）。 */
export function claimDedupeKey(c: Pick<Claim, 'blockId' | 'person' | 'position'>): string {
  return `${c.blockId}|${normalizePerson(c.person)}|${normalizePositionText(c.position)}`
}

// ------------------------------------------------------------------ extraction helpers

/** NFKC 规范化 + 每个规范化字符到原文的 UTF-16 区间映射（用于把匹配偏移映射回 block.text）。 */
function nfkcWithMap(s: string): { norm: string; starts: number[]; ends: number[] } {
  let norm = ''
  const starts: number[] = []
  const ends: number[] = []
  let i = 0
  for (const ch of s) {
    const n = nfkc(ch)
    for (let k = 0; k < n.length; k++) {
      starts.push(i)
      ends.push(i + ch.length)
    }
    norm += n
    i += ch.length
  }
  return { norm, starts, ends }
}

/** 职务前缀回拨：person 末字 + title 构得成更长的职务词时，把末字还给 title（欧阳明副+教授 → 欧阳明+副教授）。 */
function rebalanceTitle(person: string, title: string): { person: string; title: string } {
  let p = person
  let t = title
  while (p.length > 2 && t.length > 0 && TITLE_SET.has(p.slice(-1) + t)) {
    t = p.slice(-1) + t
    p = p.slice(0, -1)
  }
  return { person: p, title: t }
}

/** 人名合理性：长度 2–4、不含机构/职务类停用词、末字不是机构/职务词尾。 */
function isPlausiblePerson(p: string): boolean {
  if (p.length < 2 || p.length > 4) return false
  for (const w of NON_PERSON_WORDS) if (p.includes(w)) return false
  if (NON_PERSON_END.includes(p[p.length - 1]!)) return false
  return true
}

const TIME_CONNECTORS_SORTED = dedupeSortByLenDesc(TIME_CONNECTORS.map((c) => nfkc(c)))
const MODIFIER_CONNECTORS_SORTED = dedupeSortByLenDesc(MODIFIER_CONNECTORS.map((c) => nfkc(c)))

function endsWithOrgSuffix(s: string): boolean {
  return ORG_SUFFIXES.some((suf) => s.endsWith(suf))
}

/**
 * 剥离 org 前面的连接 / 修饰词（现任 / 著名 / 曾任 / 曾为 / 历任 / 原 / 系 …）。
 *  1. 时间 / 状态副词（TIME_CONNECTORS）见即剥；
 *  2. 修饰性形容词（MODIFIER_CONNECTORS）只在剩余部分仍是合法机构名（长度 ≥ 4 且以机构后缀结尾）时剥；
 *  3. 单字连接词（SINGLE_CONNECTORS）只在剩余部分仍是合法机构名、且不触发机构名首字 guard 时剥。
 */
function stripConnectors(s: string): string {
  let out = s
  for (;;) {
    let hit = false
    for (const c of TIME_CONNECTORS_SORTED) {
      if (out.startsWith(c) && out.length > c.length + 1) {
        out = out.slice(c.length)
        hit = true
        break
      }
    }
    if (hit) continue
    for (const c of MODIFIER_CONNECTORS_SORTED) {
      if (out.startsWith(c)) {
        const rest = out.slice(c.length)
        if (rest.length >= 3 && endsWithOrgSuffix(rest)) {
          out = rest
          hit = true
          break
        }
      }
    }
    if (hit) continue
    const first = out.slice(0, 1)
    if (SINGLE_CONNECTORS.includes(first) && out.length >= 3) {
      const rest = out.slice(1)
      const guard = SINGLE_CONNECTOR_GUARD[first] ?? []
      const restLooksOrg = rest.length >= 2 && endsWithOrgSuffix(rest)
      if (restLooksOrg && !guard.includes(rest.slice(0, 1))) {
        out = rest
        continue
      }
    }
    break
  }
  return out
}

interface RawHit {
  patternId: string
  start: number
  end: number
  person: string
  org?: string
  title: string
}

function matchOf(re: RegExp, text: string): RegExpExecArray[] {
  const out: RegExpExecArray[] = []
  re.lastIndex = 0
  for (;;) {
    const m = re.exec(text)
    if (!m) break
    if (m[0].length === 0) {
      re.lastIndex++
      continue
    }
    out.push(m)
  }
  return out
}

/**
 * 规则抽取「人名 + 职务」→ Claim[]（source: 'rule'）。
 *  - 遍历 bm.blocks（跳过 block.excluded 的受保护块）；在 NFKC 文本上按 CLAIM_PATTERNS 逐块匹配，偏移映射回原 block.text。
 *  - 后处理：职务前缀回拨 → 人名合理性过滤 → 只保留有 title 的命中 → 按 (charStart, 模式序) 排序 → 包含抑制。
 *  - 同一 block 内 (person, position) 相同只保留首次（位次靠前者）。
 *  - 纯函数、确定性：同 bm 两次调用结果逐字段相同（无随机 id、无时间）。
 */
export function extractClaims(bm: BookMap): Claim[] {
  const blocks = Array.isArray(bm?.blocks) ? bm.blocks : []
  const out: Claim[] = []
  const seenKey = new Set<string>()

  for (const block of blocks) {
    if (!block || typeof block.text !== 'string' || block.text.length === 0) continue
    if (block.excluded !== undefined) continue
    const text = block.text
    const { norm, starts, ends } = nfkcWithMap(text)
    const hits: RawHit[] = []

    for (let pi = 0; pi < CLAIM_PATTERNS.length; pi++) {
      const pat = CLAIM_PATTERNS[pi]!
      for (const m of matchOf(pat.re, norm)) {
        const g = m.groups ?? {}
        const rawPerson = normalizePerson(g.person)
        if (!rawPerson) continue
        let title = cleanPart(g.title)
        if (!title) continue
        title = TITLE_BY_LOWER.get(title.toLowerCase()) ?? title
        const pretitle = g.pretitle !== undefined ? cleanPart(g.pretitle) : undefined

        // 动词回拨：person 末字 + 已匹配动词 能拼成更长的任职动词 → 末字还给动词
        // （张三现+任 → 张三+现任；张三担+任 → 张三+担任；欧阳明现+任 → 欧阳明+现任）。2 字人名不回拨（李现+任 → 李现）。
        let person = rawPerson
        let dropped = false
        const rawVerb = g.verb !== undefined ? cleanPart(g.verb) : ''
        if (rawVerb && person.length >= 3 && ALL_VERB_SET.has(person.slice(-1) + rawVerb)) {
          person = person.slice(0, -1)
        }
        // **2 字「人名」+ 多字任职动词 = 假人名**（rev-b1-02f 缺陷 1）：
        // `陈出任…` → person 被拼成 `陈出`；`王兼任…` → `王兼`；`周受聘担任…` → `周受聘`。
        // 根因：NAME_SRC 把「单姓 + 动词首字」当人名，而 2 字名按 D-016 不回拨（为保住「李现」「王任」这类真名）。
        // 但「姓 + 多字动词」几乎不可能是真名（真 2 字名 + 多字动词的组合极罕见），
        // 造假人名的代价（污染 claims 台账 normalized → 跨章比对误报）远大于漏抽一条。
        // 判据：person.length === 2 && rawVerb.length >= 2 && ALL_VERB_SET.has(person.slice(-1) + rawVerb)
        //       → 整条命中作废。`李现担任…`（person=`李现`、末字「现」+「担任」不在动词集）不受影响。
        // **多字动词被拆开匹配时的假人名**（rev-b1-02f 缺陷 1）：
        // 正则的 `verb` 捕获组只拿到动词的**剩余部分**——`陈出任…` → person=`陈出`/verb=`任`、
        // `赵现担任…` → person=`赵现担`/verb=`任`、`周受聘担任…` → person=`周受聘`/verb=`担任`。
        // 判据不能看 `rawVerb.length`（上例 verbLen 分别是 1/1/2），要看
        // **person 末字 + rawVerb 是否拼成一个完整的多字任职动词**（`出任`/`兼任`/`担任`/`获聘为`…）。
        // 拼得出 → 这几个字属于动词、不是人名：
        //   · person 去掉末字后只剩 1 字（单姓）→ 整条命中作废（宁可漏抽，不造假人名 `陈出`）；
        //   · 否则回拨末字（`赵现担` → `赵现`）——但 `赵现`/`周受聘` 仍是「姓+动词首字」的假人名，
        //     故同样按「回拨后仍只剩 2 字且首字是姓」作废。
        // 2 字名 + 末字成动词：**一律保留**（D-016 明确要求保留 `李现`/`王任` 这类真名）：
        // `李现`+`任`（拼成 `现任`）与 `陈出`+`任`（拼成 `出任`）结构完全相同，
        // 不引入人名用字词典无法区分——误杀 D-016 已确认的真名与造假人名代价相当，
        // 故保留，`陈出`/`王兼`/`赵现` 记为已知边界（D-048）。
        //
        // **例外**：拼出的动词是**多字**的（`受`+`聘为`= `受聘为`、`获`+`聘为`= `获聘为`、
        // `被`+`聘为`= `被聘为`）——这些动词的首字（受/获/被/聘）不是常见名字用字，
        // 「姓+受」「姓+获」「姓+被」几乎不可能是真名；而 `现`/`出`/`兼` 这类首字与真名冲突的
        // 单字动词（`现任`/`出任`/`兼任`）仍保留 D-016 的口径。
        const tailVerb = rawVerb ? person.slice(-1) + rawVerb : ''
        if (rawVerb && person.length === 2 && ALL_VERB_SET.has(tailVerb) && tailVerb.length >= 3) {
          continue
        }
        // P3-SERVE 路径：verb 捕获组拿到**完整多字动词**（`担任`），person 已被正则吃成
        // 「姓 + 动词前缀」（`周受聘`+`担任`）——末字+动词拼不出新动词，上面判据抓不到。
        // 补一条**可证明**的判据：person 的**尾部本身就是一个完整任职动词**（`受聘`）→
        // 这几个字属于动词、不是人名 → 整条作废。
        //
        // **不**对「多字动词前的 2 字人名」一刀切作废：`赵现担任…`（假人名）与 `李现担任…`
        // （D-016 明确要保留的真名）结构完全相同，不引入人名用字词典无法区分。
        // 取舍：只作废**可证明是动词片段**的情形（尾部成动词 / 末字+动词成动词），
        // `赵现` 这类「姓 + 非动词首字」记为已知边界（D-048），宁可留一个可疑人名，
        // 也不误杀 D-016 已确认的真名（漏抽会静默丢声明，误杀同样静默）。
        // person 的**尾部本身就是一个完整任职动词**（`周受聘` 的 `受聘`）→ 这几个字属于动词、
        // 不是人名 → 整条作废。这是**可证明**的判据，不依赖人名用字词典。
        for (let k = 2; k <= person.length - 1; k++) {
          if (ALL_VERB_SET.has(person.slice(person.length - k))) { dropped = true; break }
        }
        if (dropped) continue
        // 职务前缀回拨：把被人名误吃的职务前缀字还给 title（欧阳明副+教授 → 欧阳明+副教授）
        if (pretitle) {
          const p0 = TITLE_BY_LOWER.get(pretitle.toLowerCase()) ?? pretitle
          person = rebalanceTitle(person, p0).person
        } else {
          const rb = rebalanceTitle(person, title)
          person = rb.person
          title = rb.title
        }
        if (!isPlausiblePerson(person)) continue

        // org 合法性：
        //  - 指示代词开头（该院 / 本校 / 此校）不是机构名 → 整条命中作废（与「该院教授」不抽的历史口径一致）；
        //  - 剥离连接词后只剩机构后缀词（研究所 / 出版社 / 大学 …）→ 不算 org，退回「纯职称」claim（position = title）；
        //  - 其他非法（不到 2 字 / 不以机构后缀结尾）→ 同样作废 org。
        let org = g.org !== undefined ? stripConnectors(cleanPart(g.org)) : undefined
        if (org !== undefined) {
          if (/^[该本此]/.test(org)) continue
          // **剥离后仍以连接词开头 = 剥不动，不是机构名**（rev-b1-02f 缺陷 2）：
          // `张三，著名全部教授` → stripConnectors 剥不掉「著名」（rest「全部」不以机构后缀结尾），
          // 于是 org 变成 `著名全部` 并通过单字后缀判定（部/局/厅/委/署/办/社/馆/系/所/院/台/站 过宽）。
          // 真实机构名不会以「著名/知名/资深/现任/曾任…」开头——这类 org 一律作废，退回纯职称 claim。
          if (CONNECTOR_PREFIX_RE.test(org)) { org = undefined }
          else {
            const badOrg = org.length < 2 || ORG_SUFFIXES.includes(org) || !ORG_SUFFIXES.some((suf) => org!.endsWith(suf))
            if (badOrg) org = undefined
          }
        }
        // 防误配：title 不可能等于机构后缀
        if (ORG_SUFFIXES.includes(title)) continue

        const ns = m.index
        const ne = m.index + m[0].length
        const charStart = starts[ns]!
        const charEnd = ends[ne - 1]!

        hits.push({
          patternId: pat.id,
          start: charStart,
          end: charEnd,
          person,
          ...(org ? { org } : {}),
          title,
        })
      }
    }

    hits.sort((a, b) => a.start - b.start || b.end - a.end || (a.patternId < b.patternId ? -1 : a.patternId > b.patternId ? 1 : 0))

    // 包含抑制：更长的命中区间先占位，被其严格包住的短命中丢弃（同区间保留排序在前者）
    const kept: RawHit[] = []
    for (const h of hits) {
      const inside = kept.some((k) => k.start <= h.start && h.end <= k.end && k.end - k.start >= h.end - h.start)
      if (inside) continue
      kept.push(h)
    }

    for (const h of kept) {
      const position = normalizePosition(h.org, h.title)
      if (!position) continue
      const key = `${block.blockId}|${h.person}|${position}`
      if (seenKey.has(key)) continue
      seenKey.add(key)
      const claim: Claim = {
        claimId: claimIdOf(block.blockId, h.person, position),
        person: h.person,
        position,
        ...(h.org ? { org: h.org } : {}),
        title: h.title,
        asOfQuote: text.slice(h.start, h.end),
        blockId: block.blockId,
        charStart: h.start,
        charEnd: h.end,
        source: 'rule',
        pattern: h.patternId,
      }
      out.push(claim)
    }
  }

  return out
}

/**
 * 合并 PROOF_BOOK 的 claim_suspect → Claim[]（source: 'llm'）。
 *  - 原地追加到 claims 并返回同一个数组引用。
 *  - 去重键 = blockId + person + position（归一后）；已存在（含规则抽出的）则丢弃，规则优先。
 *  - 缺 person / position / blockId 或区间非法的 suspect 直接丢弃（LLM 输出防御，不抛错）。
 *  - 偏移只给一半（有 charStart 无 charEnd 或反之）→ 显式拒绝，不静默走回定位。
 *  - 无偏移 → 只有在给了 bm 且能在块文本里回定位 asOfQuote/quote 时才接受。
 *  - 无 bm（拿不到块原文）且给不出非空 asOfQuote/quote → 丢弃（绝不产出 asOfQuote 为空的 Claim）。
 *  - claimId 仍由内容哈希生成：`clm-${hash8}`（blockId|person|position）。
 */
export function addClaimsFromLlm(claims: Claim[], suspects: ClaimSuspect[] | null | undefined, bm?: BookMap): Claim[] {
  if (!Array.isArray(claims)) return claims
  if (!Array.isArray(suspects)) return claims
  const seen = new Set<string>(claims.map((c) => claimDedupeKey(c)))
  const blockById = new Map<string, string>()
  if (bm && Array.isArray(bm.blocks)) {
    for (const b of bm.blocks) if (b && typeof b.blockId === 'string') blockById.set(b.blockId, typeof b.text === 'string' ? b.text : '')
  }

  for (const s of suspects) {
    if (!s || typeof s !== 'object') continue
    const person = normalizePerson(s.person)
    if (!person) continue
    let position = ''
    if (typeof s.position === 'string' && s.position.trim().length > 0) {
      position = normalizePositionText(s.position)
    } else {
      position = normalizePosition(s.org, s.title)
    }
    if (!position) continue
    const blockId = typeof s.blockId === 'string' ? s.blockId.trim() : ''
    if (!blockId) continue

    const quoteIn = typeof s.asOfQuote === 'string' && s.asOfQuote.length > 0 ? s.asOfQuote : typeof s.quote === 'string' ? s.quote : ''
    const text = blockById.get(blockId)
    const hasS = s.charStart !== undefined && s.charStart !== null
    const hasE = s.charEnd !== undefined && s.charEnd !== null
    if (hasS !== hasE) continue // 只给一半偏移 → 显式拒绝

    let charStart: number
    let charEnd: number
    let asOfQuote: string
    if (hasS && hasE) {
      if (!Number.isInteger(s.charStart) || !Number.isInteger(s.charEnd)) continue
      charStart = s.charStart as number
      charEnd = s.charEnd as number
      if (charStart < 0 || charEnd <= charStart || charEnd - charStart > MAX_CLAIM_QUOTE) continue
      if (text !== undefined) {
        if (charEnd > text.length) continue
        asOfQuote = text.slice(charStart, charEnd)
      } else {
        asOfQuote = quoteIn
      }
    } else {
      // 无偏移：必须给 bm + quote，在块文本里回定位
      if (text === undefined) continue
      if (!quoteIn) continue
      if (quoteIn.length > MAX_CLAIM_QUOTE) continue
      const at = text.indexOf(quoteIn)
      if (at < 0) continue
      charStart = at
      charEnd = at + quoteIn.length
      asOfQuote = quoteIn
    }
    if (!asOfQuote) continue // 绝不产出空 asOfQuote

    const key = `${blockId}|${person}|${position}`
    if (seen.has(key)) continue
    seen.add(key)

    const split = splitPosition(position)
    const claim: Claim = {
      claimId: claimIdOf(blockId, person, position),
      person,
      position,
      ...(split.org ? { org: split.org } : {}),
      title: split.title,
      asOfQuote,
      blockId,
      charStart,
      charEnd,
      source: 'llm',
    }
    claims.push(claim)
  }
  return claims
}

/** 按归一 position 查声明（供 P1 谓词「该 position 有 appointments 却无 claim → 强制 risk 待核」用）。 */
export function findClaimsByPosition(claims: Claim[], position: string): Claim[] {
  const want = normalizePositionText(position)
  if (!want) return []
  return (claims ?? []).filter((c) => normalizePositionText(c.position) === want)
}

/**
 * 把 Claim[] 转成台账 claims 分册条目（stage 默认 S2），供 appendEntries(ledger, stage, ...) 直接追加。
 * 跨章比对口径：normalized = person（同名键：同一个人），value = position（取值：他声明的职务）。
 * 这样「同人同职不同措辞」不误报、「同人不同职」能报（见 ledger.crossChapterMismatches）。
 * 跨章可比性：只有 P5-TITLE 来源且无机构的「纯职称称谓」（张三教授…）不写 value 并标 noCrossChapter:true，
 * 只与同为 P5 纯职称的声明互比；其余（P1/P2/P3/P4，有无机构都算）都写 value = position 参与比对。
 */
export function claimsToLedgerEntries(claims: Claim[], stage: 'S2' | 'S4' | 'S5' = 'S2'): LedgerEntryInput[] {
  const out: LedgerEntryInput[] = []
  for (const c of claims ?? []) {
    if (!c || !c.claimId) continue
    // P5-TITLE 且无机构：纯职称称谓（「张三教授指出」），不参与与带机构声明的跨章比对
    const titleOnly = !c.org && typeof c.pattern === 'string' && c.pattern.startsWith('P5')
    out.push({
      claimId: c.claimId,
      kind: 'mechanical',
      stage,
      text: c.asOfQuote,
      normalized: c.person,
      ...(titleOnly ? { noCrossChapter: true as const } : { value: c.position }),
      blockId: c.blockId,
      charStart: c.charStart,
      charEnd: c.charEnd,
      note: `claim:${c.source}${c.pattern ? ':' + c.pattern : ''}`,
    })
  }
  return out
}
