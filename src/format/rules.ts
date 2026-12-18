/**
 * src/format/rules.ts —— 格式调整支线的规则目录与请求编译（B5F）。
 *
 * 铁律：format 支线**同源复用** mechanical 规则，本文件 0 处独立判定——
 * 任何字符级判定只能通过 `getRule(FORMAT_RULE_MAP[ruleId]).scan(text, params)` 得到；
 * JSON 解析与字段校验只用 typeof / Array.isArray / 字符串方法。
 *
 * 导出：FORMAT_RULES（13 条封闭目录）、listRules、getFormatRule、scanWithFormatRule、
 *       compileRequest，以及 FormatRuleDef / FormatHit / FormatRequest / FormatOverride / CompiledRequest 类型。
 */
import { FORMAT_RULE_IDS } from '../mechanical/types.ts'
import type { FormatRuleId, ReviewRuleId } from '../mechanical/types.ts'
import { FORMAT_RULE_MAP, getRule } from '../mechanical/rules/index.ts'
import { BrError } from '../util/errors.ts'

// ---------------------------------------------------------------- 目录

export interface FormatRuleDef {
  ruleId: FormatRuleId
  nameZh: string
  effect: string
  params: { name: string; values?: string[]; note?: string }[]
  defaultExclude: string[]
  mechanicalRuleId: ReviewRuleId
  example: { old: string; new: string }
}

export const FORMAT_RULES: readonly FormatRuleDef[] = [
  {
    ruleId: 'F-QUOTE-CURLY',
    nameZh: '引号统一',
    effect: '中文语境下的直引号统一为中文弯引号（按语境配对，配不上不报）。',
    params: [],
    defaultExclude: ['英文引文', '代码', '网址', '缩略语'],
    mechanicalRuleId: FORMAT_RULE_MAP['F-QUOTE-CURLY'],
    example: { old: '他说"甲"。', new: '他说“甲”。' },
  },
  {
    ruleId: 'F-BRACKET-HALF2FULL',
    nameZh: '括号全半角',
    effect: '中文语境下的半角圆括号统一为全角括号。',
    params: [],
    defaultExclude: ['英文语境', '公式与函数调用', '英文作者-年份夹注'],
    mechanicalRuleId: FORMAT_RULE_MAP['F-BRACKET-HALF2FULL'],
    example: { old: '见附录(甲)。', new: '见附录（甲）。' },
  },
  {
    ruleId: 'F-ELLIPSIS',
    nameZh: '省略号统一',
    effect: '三个及以上英文句点或单个省略号统一为「……」。',
    params: [],
    defaultExclude: ['代码', '网址'],
    mechanicalRuleId: FORMAT_RULE_MAP['F-ELLIPSIS'],
    example: { old: '甲...乙', new: '甲……乙' },
  },
  {
    ruleId: 'F-DASH',
    nameZh: '破折号统一',
    effect: '连字符或单个破折号统一为占两个汉字位的「——」。',
    params: [],
    defaultExclude: ['代码', '网址', 'markdown 分隔线', '数字区间'],
    mechanicalRuleId: FORMAT_RULE_MAP['F-DASH'],
    example: { old: '甲--乙', new: '甲——乙' },
  },
  {
    ruleId: 'F-PUNCT-WIDTH',
    nameZh: '标点全半角',
    effect: '中文句内的半角标点统一为全角（不动小数点、缩写、网址与题录行）。',
    params: [],
    defaultExclude: ['数字小数点与千分位', '英文缩写', '网址', '代码', '题录行'],
    mechanicalRuleId: FORMAT_RULE_MAP['F-PUNCT-WIDTH'],
    example: { old: '甲,乙', new: '甲，乙' },
  },
  {
    ruleId: 'F-SPACE-CJK-LATIN',
    nameZh: '中英文空格',
    effect: '中文与英文、数字之间按目标形态加或删一个空格。',
    params: [{ name: 'mode', values: ['on', 'off'], note: 'on=加空格（默认）；off=删空格' }],
    defaultExclude: ['代码', '网址', '邮箱', '编号与日期习惯写法'],
    mechanicalRuleId: FORMAT_RULE_MAP['F-SPACE-CJK-LATIN'],
    example: { old: '中文English', new: '中文 English' },
  },
  {
    ruleId: 'F-SPACE-REDUNDANT',
    nameZh: '冗余空白',
    effect: '删除行首行尾多余空白，句中连续多空格合并为一个。',
    params: [],
    defaultExclude: ['段首缩进', '代码', '含制表符的表格行', '表格块'],
    mechanicalRuleId: FORMAT_RULE_MAP['F-SPACE-REDUNDANT'],
    example: { old: '甲  乙', new: '甲 乙' },
  },
  {
    ruleId: 'F-NUM-THOUSAND',
    nameZh: '千分位',
    effect: '四位以上数字按目标形态加或去千分位分节。',
    params: [{ name: 'mode', values: ['on', 'off'], note: 'on=加分节（默认）；off=去分节' }],
    defaultExclude: ['年份', '编号与页码', '标准号', '电话', '小数', '题录行'],
    mechanicalRuleId: FORMAT_RULE_MAP['F-NUM-THOUSAND'],
    example: { old: '共128000册', new: '共128,000册' },
  },
  {
    ruleId: 'F-UNIT-SPACE',
    nameZh: '单位与符号',
    effect: '数值与单位符号之间按单位表留空格或去空格。',
    params: [],
    defaultExclude: ['代码', '网址', '百分号与度数符号', '单字母弱单位'],
    mechanicalRuleId: FORMAT_RULE_MAP['F-UNIT-SPACE'],
    example: { old: '长10km', new: '长10 km' },
  },
  {
    ruleId: 'F-SEQ-STYLE',
    nameZh: '序号层级',
    effect: '各级标题序号按给定层级样式统一。',
    params: [{ name: 'pattern', note: 'string[]，按层级给出目标样式，如 ["一、","（一）","1.","（1）"]' }],
    defaultExclude: ['代码', '表格单元格'],
    mechanicalRuleId: FORMAT_RULE_MAP['F-SEQ-STYLE'],
    example: { old: '1、甲', new: '1. 甲' },
  },
  {
    ruleId: 'F-DATE-FORMAT',
    nameZh: '日期格式',
    effect: '点号或斜杠分隔的日期统一写作「YYYY年M月D日」。',
    params: [],
    defaultExclude: ['版本号', '编号', '文号', '页码', '表格日期列'],
    mechanicalRuleId: FORMAT_RULE_MAP['F-DATE-FORMAT'],
    example: { old: '2026.12.18', new: '2026年12月18日' },
  },
  {
    ruleId: 'F-REF-GBT7714',
    nameZh: '题录著录',
    effect: '参考文献题录按国标体例统一著录标点与字段分隔。',
    params: [{ name: 'edition', note: 'string，目标体例版本，如 "GB/T 7714-2015"' }],
    defaultExclude: ['正文叙述', '含 llm 字段的题录'],
    mechanicalRuleId: FORMAT_RULE_MAP['F-REF-GBT7714'],
    example: { old: '[1] 张三. 题名[M]. 北京: 出版社, 2021.', new: '[1] 张三. 题名[M]. 北京: 出版社, 2021.' },
  },
  {
    ruleId: 'F-LITERAL-PAIR',
    nameZh: '字面替换对',
    effect: '按编辑给定的对照表做块内字面替换（不跨块）。',
    params: [{ name: 'pairs', note: '{from,to}[]，如 [{"from":"甲","to":"乙"}]' }],
    defaultExclude: ['代码', '网址'],
    mechanicalRuleId: FORMAT_RULE_MAP['F-LITERAL-PAIR'],
    example: { old: '甲', new: '乙' },
  },
]

/** 各规则的默认参数（合并顺序：默认 → 请求参数 → 块类型上下文）。 */
const DEFAULT_PARAMS: Record<string, Record<string, unknown>> = {
  'F-SPACE-CJK-LATIN': { mode: 'on' },
  'F-NUM-THOUSAND': { mode: 'on' },
  'F-SEQ-STYLE': { pattern: ['一、', '（一）', '1.', '（1）'] },
  'F-REF-GBT7714': { edition: 'GB/T 7714-2015' },
}

/** 目录副本（调用方改动不影响冻结目录）。 */
export function listRules(): FormatRuleDef[] {
  return FORMAT_RULES.map((r) => ({
    ...r,
    params: r.params.map((p) => ({ ...p, ...(p.values ? { values: p.values.slice() } : {}) })),
    defaultExclude: r.defaultExclude.slice(),
    example: { ...r.example },
  }))
}

export function getFormatRule(ruleId: string): FormatRuleDef | undefined {
  for (const r of FORMAT_RULES) if (r.ruleId === ruleId) return r
  return undefined
}

// ---------------------------------------------------------------- 单块扫描

export interface FormatHit {
  ruleId: string
  charStart: number
  charEnd: number
  old: string
  new: string
  context: { before: string; after: string }
}

const CONTEXT_CHARS = 24

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/** 上下文起点：若切点落在代理对中间，向内收 1。 */
function safeStart(text: string, i: number): number {
  if (i > 0 && i < text.length) {
    const prev = text.charCodeAt(i - 1)
    const cur = text.charCodeAt(i)
    if (isHighSurrogate(prev) && isLowSurrogate(cur)) return i + 1
  }
  return i
}

/** 上下文终点：若切点落在代理对中间，向内收 1。 */
function safeEnd(text: string, i: number): number {
  if (i > 0 && i < text.length) {
    const prev = text.charCodeAt(i - 1)
    const cur = text.charCodeAt(i)
    if (isHighSurrogate(prev) && isLowSurrogate(cur)) return i - 1
  }
  return i
}

function contextOf(text: string, start: number, end: number): { before: string; after: string } {
  const s = safeStart(text, Math.max(0, start - CONTEXT_CHARS))
  const e = safeEnd(text, Math.min(text.length, end + CONTEXT_CHARS))
  return { before: text.slice(s, start), after: text.slice(end, e) }
}

/**
 * 用某条格式规则扫描一个块的文本。判定全部委托给同源 mechanical 规则。
 * ctx.excluded 存在（引文块 / 古籍 / 代码 / 文本框 / 域 / 修订）→ 一律不动，返回 []。
 * ctx.blockType === 'reference' 且非 F-REF-GBT7714 → []（题录块只跑题录规则）。
 */
export function scanWithFormatRule(
  ruleId: string,
  text: string,
  params?: Record<string, unknown>,
  ctx?: { blockType?: string; excluded?: string },
): FormatHit[] {
  if (ctx?.excluded !== undefined && ctx.excluded !== '') return []
  const def = getFormatRule(ruleId)
  if (!def) return []
  if (ctx?.blockType === 'reference' && ruleId !== 'F-REF-GBT7714') return []
  const rule = getRule(def.mechanicalRuleId)
  if (!rule) throw new BrError('FORMAT_RULE_MISSING', `格式规则 ${ruleId} 的同源规则 ${def.mechanicalRuleId} 不存在`)
  const merged: Record<string, unknown> = { ...(DEFAULT_PARAMS[ruleId] ?? {}), ...(params ?? {}) }
  if (ctx?.blockType) merged.blockType = ctx.blockType
  const hits = rule.scan(text, merged)
  const out: FormatHit[] = []
  for (const h of hits) {
    out.push({
      ruleId,
      charStart: h.charStart,
      charEnd: h.charEnd,
      old: h.old,
      new: h.newText,
      context: contextOf(text, h.charStart, h.charEnd),
    })
  }
  return out
}

// ---------------------------------------------------------------- 请求编译

export interface FormatRequest {
  requestId: string
  title?: string
  scope: { type: 'book' } | { type: 'chapters'; chapterIds: string[] } | { type: 'blocks'; blockIds: string[] }
  outputMode: 'tracked' | 'errata'
  rules: { ruleId: string; params?: Record<string, unknown> }[]
  note?: string
  providedBy?: string
  at?: string
}

export interface FormatOverride {
  ruleId: string
  param: string
  value: unknown
  deviatesFrom: string
  reason: string
  providedBy: string
  at: string
}

export interface CompiledRequest {
  requestId: string
  title?: string
  scope: FormatRequest['scope']
  outputMode: 'tracked' | 'errata'
  rules: { ruleId: FormatRuleId; mechanicalRuleId: ReviewRuleId; params: Record<string, unknown> }[]
  overrides: FormatOverride[]
  warnings: string[]
}

const SCOPE_TYPES = ['book', 'chapters', 'blocks']
const OUTPUT_MODES = ['tracked', 'errata']

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function invalid(message: string): BrError {
  return new BrError('FORMAT_REQUEST_INVALID', message)
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0
}

function isNonEmptyStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.length > 0 && v.every((x) => isNonEmptyString(x))
}

/** 校验并编译格式调整请求；overrides 中命中的 param 覆盖请求参数并留痕，未命中的只记 warning。 */
export function compileRequest(request: unknown, overrides: readonly FormatOverride[] = []): CompiledRequest {
  if (!isPlainObject(request)) throw invalid('请求必须是 JSON 对象')

  const requestId = request.requestId
  if (!isNonEmptyString(requestId)) throw invalid('requestId 必须是非空字符串')

  const scopeRaw = request.scope
  if (!isPlainObject(scopeRaw)) throw invalid('scope 必须是对象')
  const scopeType = scopeRaw.type
  if (typeof scopeType !== 'string' || !SCOPE_TYPES.includes(scopeType)) {
    throw invalid(`scope.type 非法：${String(scopeType)}；合法：${SCOPE_TYPES.join(', ')}`)
  }
  let scope: FormatRequest['scope']
  if (scopeType === 'book') {
    scope = { type: 'book' }
  } else if (scopeType === 'chapters') {
    if (!isNonEmptyStringArray(scopeRaw.chapterIds)) throw invalid('scope.chapterIds 必须是非空字符串数组')
    scope = { type: 'chapters', chapterIds: (scopeRaw.chapterIds as string[]).slice() }
  } else {
    if (!isNonEmptyStringArray(scopeRaw.blockIds)) throw invalid('scope.blockIds 必须是非空字符串数组')
    scope = { type: 'blocks', blockIds: (scopeRaw.blockIds as string[]).slice() }
  }

  const outputMode = request.outputMode
  if (typeof outputMode !== 'string' || !OUTPUT_MODES.includes(outputMode)) {
    throw invalid(`outputMode 非法：${String(outputMode)}；合法：${OUTPUT_MODES.join(', ')}`)
  }

  const rulesRaw = request.rules
  if (!Array.isArray(rulesRaw) || rulesRaw.length === 0) throw invalid('rules 必须是非空数组')

  const known = FORMAT_RULE_IDS as readonly string[]
  const seen = new Set<string>()
  const rules: CompiledRequest['rules'] = []
  for (const item of rulesRaw) {
    if (!isPlainObject(item)) throw invalid('rules 的每一项必须是对象')
    const ruleId = item.ruleId
    if (typeof ruleId !== 'string' || !known.includes(ruleId)) {
      throw invalid(`未知规则 ${String(ruleId)}；合法：${known.join(', ')}`)
    }
    if (seen.has(ruleId)) throw invalid(`规则重复：${ruleId}`)
    seen.add(ruleId)
    const def = getFormatRule(ruleId)!
    const params: Record<string, unknown> = { ...(DEFAULT_PARAMS[ruleId] ?? {}) }
    const rawParams = item.params
    if (rawParams !== undefined) {
      if (!isPlainObject(rawParams)) throw invalid(`规则 ${ruleId} 的 params 必须是对象`)
      for (const key of Object.keys(rawParams)) {
        const decl = def.params.find((p) => p.name === key)
        if (!decl) {
          const allowed = def.params.map((p) => p.name)
          throw invalid(`规则 ${ruleId} 不接受参数 ${key}；合法：${allowed.length > 0 ? allowed.join(', ') : '（无）'}`)
        }
        const value = rawParams[key]
        if (decl.values && (typeof value !== 'string' || !decl.values.includes(value))) {
          throw invalid(`规则 ${ruleId} 的参数 ${key} 取值非法：${String(value)}；合法：${decl.values.join(', ')}`)
        }
        params[key] = value
      }
    }
    rules.push({ ruleId: ruleId as FormatRuleId, mechanicalRuleId: def.mechanicalRuleId, params })
  }

  const warnings: string[] = []
  const applied: FormatOverride[] = []
  for (const ov of overrides ?? []) {
    if (!isPlainObject(ov)) {
      warnings.push('override 不是对象，已忽略')
      continue
    }
    const ovRuleId = ov.ruleId
    const ovParam = ov.param
    const entry = rules.find((r) => r.ruleId === ovRuleId)
    if (!entry) {
      warnings.push(`override 的规则 ${String(ovRuleId)} 不在本次请求的 rules 内，未生效`)
      continue
    }
    const decl = entry.params && getFormatRule(entry.ruleId)!.params.find((p) => p.name === ovParam)
    if (!decl) {
      warnings.push(`override 的参数 ${String(ovParam)} 未在规则 ${entry.ruleId} 中声明，未生效`)
      continue
    }
    entry.params[ovParam as string] = ov.value
    applied.push({
      ruleId: entry.ruleId,
      param: ovParam as string,
      value: ov.value,
      deviatesFrom: typeof ov.deviatesFrom === 'string' ? ov.deviatesFrom : '',
      reason: typeof ov.reason === 'string' ? ov.reason : '',
      providedBy: typeof ov.providedBy === 'string' ? ov.providedBy : '',
      at: typeof ov.at === 'string' ? ov.at : '',
    })
  }

  const compiled: CompiledRequest = {
    requestId,
    scope,
    outputMode: outputMode as 'tracked' | 'errata',
    rules,
    overrides: applied,
    warnings,
  }
  if (isNonEmptyString(request.title)) compiled.title = request.title
  return compiled
}
