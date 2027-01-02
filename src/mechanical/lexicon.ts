/**
 * src/mechanical/lexicon.ts —— 词库加载与查询（零依赖，只读本地 TSV）。
 *
 * 词库位置（docs/CONTRACTS.md §3）：
 *   lexicon/混淆对表.tsv      wrong \t right \t reason             （kind = confusion）
 *   lexicon/异形词.tsv         wrong \t right \t reason             （kind = heteronym）
 *   lexicon/规范词.tsv         word \t kind(banned|caution) \t reason
 *   lexicon/单位表.tsv         symbol \t name \t space(space|thin|none) \t canonical \t note
 *   state/lexicon/社内词库.tsv kind(typo|banned|caution) \t word \t right \t reason   （运行态，存在才读，不入库）
 *
 * 约定：所有 TSV 首行 `#` 注释；以 `#` 开头的行一律跳过；行内空行跳过；坏行记 warnings 不抛。
 * 词库只由人审入库（红线 6）——本模块只读，不写。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { BannedHit, BannedWordEntry, Lexicon, TypoHit, TypoPair, UnitEntry } from './types.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
/** 仓库根（src/mechanical/lexicon.ts → ../../） */
export const REPO_ROOT = resolve(HERE, '../..')
export const LEXICON_DIR = resolve(REPO_ROOT, 'lexicon')
export const STATE_LEXICON_FILE = resolve(REPO_ROOT, 'state/lexicon/社内词库.tsv')

export const LEXICON_FILES = {
  confusion: '混淆对表.tsv',
  heteronym: '异形词.tsv',
  banned: '规范词.tsv',
  units: '单位表.tsv',
} as const

export interface LoadLexiconOptions {
  /** 运行态社内词库路径；传 null 关闭；不传 = dir 缺省时用 state/lexicon/社内词库.tsv，dir 指定时用 <dir>/社内词库.tsv（存在才读） */
  stateFile?: string | null
}

// ---------------------------------------------------------------- TSV 解析

interface TsvRow {
  line: number
  cells: string[]
}

export function parseTsv(content: string): TsvRow[] {
  const rows: TsvRow[] = []
  // D-117（F-12）：Excel / 记事本另存的 UTF-8 TSV 可能带 BOM（U+FEFF）——先剥掉，否则首行首列带 BOM 永不命中
  const body = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content
  const lines = body.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!
    if (raw.trim() === '') continue
    if (raw.trimStart().startsWith('#')) continue
    const cells = raw.split('\t').map((c) => c.trim())
    if (cells.length === 1 && cells[0] === '') continue
    rows.push({ line: i + 1, cells })
  }
  return rows
}

function readTextOrNull(file: string): string | null {
  try {
    if (!existsSync(file)) return null
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

// ---------------------------------------------------------------- 行 → 结构

function addTypoRows(rows: TsvRow[], kind: TypoPair['kind'], source: string, out: TypoPair[], warnings: string[]): void {
  for (const r of rows) {
    const [wrong, right, reason] = r.cells
    if (!wrong || !right) {
      warnings.push(`${source}:${r.line}: 混淆对行缺列（需 wrong\\tright\\treason）`)
      continue
    }
    if (wrong === right) continue
    out.push({ wrong, right, reason: reason ?? '', kind, source })
  }
}

function addBannedRows(rows: TsvRow[], source: string, out: BannedWordEntry[], warnings: string[]): void {
  for (const r of rows) {
    const [word, kind, reason] = r.cells
    if (!word) {
      warnings.push(`${source}:${r.line}: 规范词行缺 word`)
      continue
    }
    if (kind !== 'banned' && kind !== 'caution') {
      warnings.push(`${source}:${r.line}: 规范词 kind 非 banned|caution，已跳过`)
      continue
    }
    out.push({ word, kind, reason: reason ?? '', source })
  }
}

function addUnitRows(rows: TsvRow[], source: string, out: UnitEntry[], warnings: string[]): void {
  for (const r of rows) {
    const [symbol, name, space, canonical, note] = r.cells
    if (!symbol) {
      warnings.push(`${source}:${r.line}: 单位行缺 symbol`)
      continue
    }
    const sp = space === 'none' || space === 'thin' || space === 'space' ? space : 'space'
    if (space !== sp) warnings.push(`${source}:${r.line}: 单位 space 非法（${space ?? ''}），按 space 处理`)
    const e: UnitEntry = { symbol, name: name ?? '', space: sp, source }
    if (canonical) e.canonical = canonical
    if (note) e.note = note
    out.push(e)
  }
}

function addCustomRows(rows: TsvRow[], source: string, lex: { typoPairs: TypoPair[]; bannedWords: BannedWordEntry[] }, warnings: string[]): void {
  for (const r of rows) {
    const [kind, word, right, reason] = r.cells
    if (!kind || !word) {
      warnings.push(`${source}:${r.line}: 社内词库行缺列（kind\\tword\\tright\\treason）`)
      continue
    }
    if (kind === 'typo') {
      if (!right) {
        warnings.push(`${source}:${r.line}: typo 行缺 right`)
        continue
      }
      if (word === right) continue
      lex.typoPairs.push({ wrong: word, right, reason: reason ?? '', kind: 'custom', source })
    } else if (kind === 'banned' || kind === 'caution') {
      lex.bannedWords.push({ word, kind, reason: reason ?? '', source })
    } else {
      warnings.push(`${source}:${r.line}: 社内词库 kind 非 typo|banned|caution，已跳过`)
    }
  }
}

// ---------------------------------------------------------------- loadLexicon

function buildLexicon(dir: string, stateFile: string | null | undefined): Lexicon {
  const lex: Lexicon = { typoPairs: [], bannedWords: [], units: [], sources: [], warnings: [] }
  const read = (name: string): TsvRow[] | null => {
    const file = resolve(dir, name)
    const txt = readTextOrNull(file)
    if (txt === null) return null
    lex.sources.push(file)
    return parseTsv(txt)
  }
  const confusion = read(LEXICON_FILES.confusion)
  if (confusion) addTypoRows(confusion, 'confusion', `${LEXICON_FILES.confusion}`, lex.typoPairs, lex.warnings)
  const heteronym = read(LEXICON_FILES.heteronym)
  if (heteronym) addTypoRows(heteronym, 'heteronym', `${LEXICON_FILES.heteronym}`, lex.typoPairs, lex.warnings)
  const banned = read(LEXICON_FILES.banned)
  if (banned) addBannedRows(banned, `${LEXICON_FILES.banned}`, lex.bannedWords, lex.warnings)
  const units = read(LEXICON_FILES.units)
  if (units) addUnitRows(units, `${LEXICON_FILES.units}`, lex.units, lex.warnings)

  // 运行态社内词库（存在才读；覆盖/追加入内存结果）
  // stateFile 三态：undefined = 默认（仓库 lexicon 用 state/lexicon/社内词库.tsv；自定义 dir 用 <dir>/社内词库.tsv）；
  //                 null = 关闭；string = 指定路径。不能用 ?? 判，否则显式 null 会被当成默认（D19）。
  let statePath: string | null
  if (stateFile === null) statePath = null
  else if (typeof stateFile === 'string') statePath = stateFile
  else statePath = dir === LEXICON_DIR ? STATE_LEXICON_FILE : resolve(dir, '社内词库.tsv')
  if (statePath) {
    const txt = readTextOrNull(statePath)
    if (txt !== null) {
      lex.sources.push(statePath)
      addCustomRows(parseTsv(txt), '社内词库', lex, lex.warnings)
    }
  }
  return lex
}

const cache = new Map<string, Lexicon>()

/**
 * 加载词库。缺省读仓库 `lexicon/` + 运行态 `state/lexicon/社内词库.tsv`（存在才读）。
 * 传 dir 时读 `<dir>/混淆对表.tsv` 等，社内词库默认读 `<dir>/社内词库.tsv`（可用 opts.stateFile 指定 / 传 null 关闭）。
 * 同一 (dir, stateFile) 结果缓存；词库变更（如学完写入 state）后调用 clearLexiconCache()。
 */
export function loadLexicon(dir?: string, opts?: LoadLexiconOptions): Lexicon {
  const d = dir ? resolve(dir) : LEXICON_DIR
  const key = `${d}\u0000${opts?.stateFile === undefined ? '<default>' : (opts.stateFile === null ? '<none>' : opts.stateFile)}`
  const hit = cache.get(key)
  if (hit) return hit
  const lex = buildLexicon(d, opts?.stateFile)
  cache.set(key, lex)
  return lex
}

let defaultLex: Lexicon | null = null

export function clearLexiconCache(): void {
  cache.clear()
  defaultLex = null // D20：清缓存时一并清掉默认词库引用，learn() 写 state 后能重读
}

/** 规则层用的缺省词库（缓存）。 */
export function getDefaultLexicon(): Lexicon {
  if (!defaultLex) defaultLex = loadLexicon()
  return defaultLex
}

// ---------------------------------------------------------------- 查询函数

/** 词库条目的稳定键（用于白名单 / detail.lexiconEntry）。 */
export function typoEntryKey(pair: Pick<TypoPair, 'wrong' | 'right'>): string {
  return `${pair.wrong}→${pair.right}`
}

function inSpan(spans: Array<{ start: number; end: number }>, idx: number): boolean {
  for (const s of spans) {
    if (idx < s.start) return false
    if (idx < s.end) return true
  }
  return false
}

/** 需要跳过的受保护区（URL / 邮箱 / 行内代码 / DOI）。 */
function protectedSpans(text: string): Array<{ start: number; end: number }> {
  const pats = [
    /https?:\/\/[^\s<>"'，。；：、）】》]+/g,
    /ftp:\/\/[^\s<>"']+/g,
    /www\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+[^\s<>"']*/g,
    /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g,
    /`[^`\n]*`/g,
  ]
  const raw: Array<{ start: number; end: number }> = []
  for (const re of pats) {
    re.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex++
        continue
      }
      raw.push({ start: m.index, end: m.index + m[0].length })
    }
  }
  if (raw.length === 0) return []
  raw.sort((a, b) => a.start - b.start || b.end - a.end)
  const merged = [raw[0]!]
  for (let i = 1; i < raw.length; i++) {
    const cur = raw[i]!
    const last = merged[merged.length - 1]!
    if (cur.start <= last.end) last.end = Math.max(last.end, cur.end)
    else merged.push({ start: cur.start, end: cur.end })
  }
  return merged
}

function findAll(text: string, needle: string): number[] {
  const out: number[] = []
  if (!needle) return out
  let from = 0
  for (;;) {
    const i = text.indexOf(needle, from)
    if (i < 0) break
    out.push(i)
    from = i + 1
  }
  return out
}

/**
 * 文本中的混淆对 / 异形词 / 社内词库 typo 命中。
 * 最长优先（同一位置取最长的 wrong），重叠只留第一条；受保护区（URL/邮箱/代码）不报；
 * 2 字词条命中带 `short: true`（D3：2 字词条只提示 hint，不自动改——宁可不报，不可改错）。
 */
export function findTypoHits(text: string, lex: Lexicon = getDefaultLexicon(), opts?: { skipProtected?: boolean }): TypoHit[] {
  if (!text) return []
  const spans = opts?.skipProtected === false ? [] : protectedSpans(text)
  const pairs = lex.typoPairs.slice().sort((a, b) => b.wrong.length - a.wrong.length)
  const raw: TypoHit[] = []
  for (const pair of pairs) {
    for (const i of findAll(text, pair.wrong)) {
      if (spans.length && inSpan(spans, i)) continue
      if (pair.wrong.length === 2 && shortTypoBlocked(text, pair.wrong, i)) continue
      raw.push({ pair, charStart: i, charEnd: i + pair.wrong.length })
    }
  }
  raw.sort((a, b) => a.charStart - b.charStart || b.charEnd - a.charEnd)
  const out: TypoHit[] = []
  let lastEnd = -1
  for (const h of raw) {
    if (h.charStart < lastEnd) continue
    if (h.pair.wrong.length === 2) h.short = true
    out.push(h)
    lastEnd = h.charEnd
  }
  return out
}

/**
 * 高置信的 2 字词条白名单（wrong 全串 → 仍按 error / MINOR 自动可改）。
 * 其余 2 字词条一律降为 hint（仅提示，不自动改）：2 字只有两个字符，跨词相撞无法穷举，
 * 按「宁可不报，不可改错」默认不自动（rev-b2-01 D3）。
 */
export const SHORT_TYPO_HIGH_CONFIDENCE: ReadonlySet<string> = new Set([
  '做为', '既使', '布署', '防碍', '自已',
  '帐号', '帐户', '记帐', '结帐', '报帐', '呆帐', '坏帐', '欠帐', '付帐',
  '寒喧', '松驰', '渲泄', '沉缅',
  '藩离', '返哺', '沟画',
])
// 注：按排/按装/安照 等虽也是常见错写，但「按排列」「按装置」会撞正常搭配 → 归 hint 不自动

/** 词条的两字短词标记：2 字词条（不在高置信白名单内）易撞正常搭配 → 规则层只提示（triage hint）不自动改。 */
export function isShortTypo(hit: TypoHit): boolean {
  return hit.pair.wrong.length === 2 && !SHORT_TYPO_HIGH_CONFIDENCE.has(hit.pair.wrong)
}

/**
 * 2 字高置信词条的上下文边界（B3，宁可不报不可改错）：
 *  - 既使：后一字为「用」→ 既使用（既 + 使用），不是「即使」
 *  - 自已：前一字为 各/独/亲/自 → 各自已 / 独自已 / 亲自已；后一字为 经/有 → 自已经济？…
 * 命中边界 → 该处不报（不是 error 也不是 hint）。
 */
const SHORT_TYPO_GUARD: Record<string, { left?: string; right?: string }> = {
  既使: { right: '用' },
  自已: { left: '各独亲自' },
}

/**
 * 该位置（wrong 起点 i，长 2）是否触发上下文保护（触发 → 不报）。
 * M1：自已 的右 guard（经/有）已删除——「他自已经常迟到」「他自已有一辆车」是真错字，应报 error；
 *     只在左邻为 各/独/亲 时组合生效（各自已 / 独自已 / 亲自已 → 跳过）。
 */
export function shortTypoBlocked(text: string, wrong: string, i: number): boolean {
  const g = SHORT_TYPO_GUARD[wrong]
  if (!g) return false
  const l = text[i - 1]
  const r = text[i + wrong.length]
  if (g.left !== undefined && l !== undefined && g.left.includes(l)) return true
  if (g.right !== undefined && r !== undefined && g.right.includes(r)) return true
  return false
}

/** 文本中的规范词（禁用 / 慎用）命中。 */
export function findBannedHits(text: string, lex: Lexicon = getDefaultLexicon(), opts?: { skipProtected?: boolean }): BannedHit[] {
  if (!text) return []
  const spans = opts?.skipProtected === false ? [] : protectedSpans(text)
  const words = lex.bannedWords.slice().sort((a, b) => b.word.length - a.word.length)
  const raw: BannedHit[] = []
  for (const entry of words) {
    for (const i of findAll(text, entry.word)) {
      if (spans.length && inSpan(spans, i)) continue
      raw.push({ entry, charStart: i, charEnd: i + entry.word.length })
    }
  }
  raw.sort((a, b) => a.charStart - b.charStart || b.charEnd - a.charEnd)
  const out: BannedHit[] = []
  let lastEnd = -1
  for (const h of raw) {
    if (h.charStart < lastEnd) continue
    out.push(h)
    lastEnd = h.charEnd
  }
  return out
}

/** 按符号查单位表（大小写敏感；精确匹配）。 */
export function lookupUnit(lex: Lexicon, symbol: string): UnitEntry | undefined {
  for (const u of lex.units) if (u.symbol === symbol) return u
  return undefined
}

/** 按名字查单位（如 '千米' → km）。 */
export function lookupUnitByName(lex: Lexicon, name: string): UnitEntry | undefined {
  for (const u of lex.units) if (u.name === name) return u
  return undefined
}

/** 词库统计（describe / 报告用）。 */
export function lexiconStats(lex: Lexicon): { typoPairs: number; bannedWords: number; units: number } {
  return { typoPairs: lex.typoPairs.length, bannedWords: lex.bannedWords.length, units: lex.units.length }
}
