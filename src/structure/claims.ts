/**
 * structure/claims.ts —— 职务声明（人名 + 职务）规则抽取（B1-02）。
 *
 * 依据：docs/plan/...v1.7 §4 P3「职务声明抽取（v1.5）」/ §6 S2.5 / §7「P1 谓词 manuscriptClaim」。
 *  - extractClaims(bm)：纯规则（0 次 LLM）在 BookMap 上抽「人名 + 职务」模式 → Claim[]（source: 'rule'）。
 *  - addClaimsFromLlm(claims, suspects)：把 PROOF_BOOK 输出的 claim_suspect 补进来（source: 'llm'）。
 *    去重键 = blockId + person + position（与规则抽出的重复则丢弃，规则优先）。
 *  - position 归一口径：有 org → `${org}·${title}`；无 org → `${title}`。两侧均 NFKC（全半角统一）+ 去空白。
 *  - Claim.claimId = `clm-${hash8}`（内容哈希，确定性；同输入两次运行 id 相同）。
 *  - 偏移口径同 docs/CONTRACTS.md §0：UTF-16 code unit、半开区间 [charStart, charEnd)、相对块原文 block.text；
 *    asOfQuote === block.text.slice(charStart, charEnd)。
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
  re: RegExp
}

// ------------------------------------------------------------------ vocabularies

/** 常见单字姓（覆盖常用姓；「曾 / 任 / 于」等既是姓又是动词的字只在姓位生效）。 */
const SURNAMES =
  '王李张刘陈杨黄赵周吴徐孙马朱胡郭何高林罗郑梁谢宋唐许韩冯邓曹彭曾肖田董袁潘于蒋蔡余杜叶程苏魏吕丁任沈姚卢姜崔钟谭陆汪范金石廖贾夏韦付方白邹孟熊秦邱江尹薛闫段雷侯龙史陶黎贺顾毛郝龚邵万钱严覃武戴莫孔向汤'

/** 复姓（姓位优先按复姓匹配）。 */
const COMPOUND_SURNAMES = ['欧阳', '司马', '上官', '诸葛', '慕容', '东方', '皇甫', '尉迟', '长孙', '宇文', '司徒', '司空']

/**
 * 名用字排除集：这些字出现在名字之后是动词 / 助词 / 标点语境（如「张三任…」「李四，」「王五指出」），
 * 不能被人名通配吃掉。全角逗号等标点在 [\u4e00-\u9fff] 之外，天然不会命中。
 */
const NAME_STOP = '任现曾出受被担于是为的在和与及等所年日至起兼获评当选就已将拟说指认表写称'

/** 职务词表（长的排前面，避免「副校长」被「校长」截断）。 */
const TITLES: string[] = [
  '副教授', '副研究员', '助理教授', '高级工程师', '首席科学家', '首席经济学家', '首席执行官', '首席运营官',
  '总编辑', '副总编辑', '副主编', '副校长', '副院长', '副所长', '副主任', '副书记', '副主席', '副理事长',
  '副秘书长', '副总经理', '副总裁', '副部长', '副局长', '副厅长', '副处长', '副总会计师', '总工程师',
  '董事长', '总经理', '理事长', '秘书长', '总经理助理', '校长助理', '系主任', '教研部主任',
  '教授', '研究员', '院士', '校长', '院长', '所长', '主任', '主编', '社长', '书记', '部长', '局长',
  '厅长', '主席', '经理', '总裁', '总监', '处长', '科长', '讲师', '编辑', '委员', '常委', '理事', '监事',
  '顾问', '馆长助理', '副馆长', '馆长', 'CEO', 'CFO', 'CTO', 'COO',
]

function dedupeSortByLenDesc(list: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const w of list) if (w && !seen.has(w)) { seen.add(w); out.push(w) }
  return out.sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0))
}

const TITLE_ALT = dedupeSortByLenDesc(TITLES).map(escapeRe).join('|')
const TITLE_SRC = `(?<title>${TITLE_ALT})`

/**
 * 名用字：一个汉字，但不得是姓名停用字，也不得是某个职务词的开头（防「欧阳明副教授」被吃成 欧阳明副 + 教授）。
 */
const GIVEN = `(?:(?![${NAME_STOP}]|${TITLE_ALT})[\\u4e00-\\u9fff])`
/** 人名：常见姓（单字姓或复姓）+ 1–2 字名（合计 2–3 字）。 */
const NAME_SRC = `(?:${COMPOUND_SURNAMES.join('|')}|[${SURNAMES}])${GIVEN}{1,2}`

/** 机构后缀（长的排前面）。 */
const ORG_SUFFIXES: string[] = [
  '大学', '学院', '研究院', '研究所', '科学院', '出版社', '杂志社', '编辑部', '委员会', '基金会', '实验室',
  '集团', '公司', '医院', '中心', '协会', '学会', '政府', '报社', '通讯社', '办公厅',
  '部', '局', '厅', '委', '署', '办', '社', '馆', '系', '所', '院', '台', '站',
]
const ORG_SUFFIX_ALT = dedupeSortByLenDesc(ORG_SUFFIXES).map(escapeRe).join('|')
/** 机构：2–16 个汉字 / 拉丁字母 / 间隔号 + 机构后缀（惰性匹配，靠后缀定界，允许回溯到更长的机构名）。 */
const ORG_SRC = `(?<org>[\\u4e00-\\u9fffA-Za-z·]{2,16}?(?:${ORG_SUFFIX_ALT}))`
const ORG_OPT = `(?:${ORG_SRC})?`

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 任职动词（「任」类，P1）。 */
const ACT_VERBS = ['现任', '曾任', '兼任', '任']
/** 任职动词（「担任」类，P3，必须带明确动词，可带前置职称）。 */
const SERVE_VERBS = ['受聘担任', '受聘为', '获聘为', '被聘为', '聘为', '担任', '出任']
const ACT_VERB_ALT = dedupeSortByLenDesc(ACT_VERBS).map(escapeRe).join('|')
const SERVE_VERB_ALT = dedupeSortByLenDesc(SERVE_VERBS).map(escapeRe).join('|')

/** 人名与任职动词之间可选的称谓 / 头衔（「张三同志任…」「王芳博士现任…」）。 */
const HONORIFIC_OPT = '(?:同志|先生|女士|博士)?'
/** 人名与任职动词之间可选的时间副词（「李明先后任…」「目前任…」）。 */
const ADVERB_OPT = '(?:先后|此前|目前|后来)?'
/** 人名之后、任职动词之前的可选修饰串：称谓 + 前置职称 + 副词。 */
const PRE_VERB = `${HONORIFIC_OPT}(?:${TITLE_ALT})?${ADVERB_OPT}`

// ------------------------------------------------------------------ patterns (5 条中文模式)

/**
 * 5 条中文「人名 + 职务」模式：
 *  P1-REN    人名 + [前置职称] + 任/现任/出任… + [机构] + 职务   例：张三任复旦大学教授 / 欧阳明副教授现任中国科学院院士
 *  P2-COMMA  人名 + ， + [机构] + 职务                        例：李四，复旦大学校长
 *  P3-SERVE  人名 + [前置职称] + 担任/出任… + [机构] + 职务     例：王五教授担任浙江大学校长
 *  P4-PAREN  人名 + （ + [机构] + 职务 + ）                   例：张三（复旦大学教授）
 *  P5-TITLE  人名 + 职称（无机构 → position = title）           例：王五教授指出……
 * 命中后统一做「包含抑制」：被更长的命中区间严格包住的短命中丢弃（如 P5「江大学校长」被 P3 整句包住）。
 */
export const CLAIM_PATTERNS: ClaimPattern[] = [
  {
    id: 'P1-REN',
    description: '人名 + [前置职称] + 任/现任/曾任/兼任 + [机构] + 职务',
    example: '张三任复旦大学教授',
    re: new RegExp(`(?<person>${NAME_SRC})${PRE_VERB}(?:${ACT_VERB_ALT})${ORG_OPT}${TITLE_SRC}`, 'gu'),
  },
  {
    id: 'P2-COMMA',
    description: '人名 + ， +（可插叙 性别/出生年）+ [机构] + 职务',
    example: '李四，复旦大学校长',
    // 可选插叙：性别 / 出生年（「陈刚，男，1960年生，复旦大学教授」这类作者简介句式）
    re: new RegExp(
      `(?<person>${NAME_SRC})[，,]\\s*(?:[男女][，,]\\s*)?(?:\\d{4}\\s*年(?:生|出生)[，,]\\s*)?${ORG_OPT}${TITLE_SRC}`,
      'gu',
    ),
  },
  {
    id: 'P3-SERVE',
    description: '人名 + [职称] + 担任/出任/受聘为/获聘为/聘为 + [机构] + 职务',
    example: '王五教授担任浙江大学校长',
    re: new RegExp(
      `(?<person>${NAME_SRC})${PRE_VERB}(?:${SERVE_VERB_ALT})${ORG_OPT}${TITLE_SRC}`,
      'gu',
    ),
  },
  {
    id: 'P4-PAREN',
    description: '人名 + （ + [机构] + 职务 + ）',
    example: '张三（复旦大学教授）',
    re: new RegExp(`(?<person>${NAME_SRC})[（(]\\s*${ORG_OPT}${TITLE_SRC}\\s*[）)]`, 'gu'),
  },
  {
    id: 'P5-TITLE',
    description: '人名 + 职称（无机构，position = title）',
    example: '王五教授指出……',
    re: new RegExp(`(?<person>${NAME_SRC})${TITLE_SRC}`, 'gu'),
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

// ------------------------------------------------------------------ extraction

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
 *  - 遍历 bm.blocks（跳过 block.excluded 的受保护块），按 CLAIM_PATTERNS 顺序逐块匹配，再按 (charStart, 模式序) 排序。
 *  - 同一 block 内 (person, position) 相同只保留首次（位次靠前者）。
 *  - P5-TITLE（无机构）若与同块同人的「带机构」声明区间重叠（被包含），丢弃 P5 的冗余命中：
 *    例如「王五教授担任浙江大学校长」只产出 王五 / 浙江大学·校长 一条。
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
    const hits: RawHit[] = []

    for (let pi = 0; pi < CLAIM_PATTERNS.length; pi++) {
      const pat = CLAIM_PATTERNS[pi]!
      for (const m of matchOf(pat.re, text)) {
        const g = m.groups ?? {}
        const person = normalizePerson(g.person)
        const title = cleanPart(g.title)
        const org = g.org !== undefined ? cleanPart(g.org) : undefined
        if (!person || !title) continue
        if (ORG_SUFFIXES.includes(title)) continue // 防误配：title 不可能等于机构后缀
        hits.push({
          patternId: pat.id,
          start: m.index,
          end: m.index + m[0].length,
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
 *  - 若 suspect 未给 charStart/charEnd，则退回在 bm 块文本里回定位 asOfQuote/quote（给了 bm 才做）；找不到即丢。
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

    let charStart: number
    let charEnd: number
    if (Number.isInteger(s.charStart) && Number.isInteger(s.charEnd)) {
      charStart = s.charStart as number
      charEnd = s.charEnd as number
    } else {
      const quote = typeof s.asOfQuote === 'string' && s.asOfQuote.length > 0 ? s.asOfQuote : typeof s.quote === 'string' ? s.quote : ''
      const text = blockById.get(blockId)
      if (!quote || text === undefined) continue
      const at = text.indexOf(quote)
      if (at < 0) continue
      charStart = at
      charEnd = at + quote.length
    }
    const text = blockById.get(blockId)
    if (text !== undefined && (charStart < 0 || charEnd > text.length || charEnd <= charStart)) continue
    if (charStart < 0 || charEnd <= charStart) continue
    if (charEnd - charStart > MAX_CLAIM_QUOTE) continue // 职务声明引文不会超过 200 字（无 bm 时的防御性上限）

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
      asOfQuote: text !== undefined ? text.slice(charStart, charEnd) : typeof s.asOfQuote === 'string' ? s.asOfQuote : typeof s.quote === 'string' ? s.quote : '',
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

/** 把 Claim[] 转成台账 claims 分册条目（stage 默认 S2），供 appendEntries(ledger, stage, ...) 直接追加。 */
export function claimsToLedgerEntries(claims: Claim[], stage: 'S2' | 'S4' | 'S5' = 'S2'): LedgerEntryInput[] {
  const out: LedgerEntryInput[] = []
  for (const c of claims ?? []) {
    if (!c || !c.claimId) continue
    out.push({
      claimId: c.claimId,
      kind: 'mechanical',
      stage,
      text: c.asOfQuote,
      normalized: `${c.person}|${c.position}`,
      blockId: c.blockId,
      charStart: c.charStart,
      charEnd: c.charEnd,
      note: `claim:${c.source}${c.pattern ? ':' + c.pattern : ''}`,
    })
  }
  return out
}
