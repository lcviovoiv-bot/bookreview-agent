/**
 * src/doc/txt.ts —— 纯文本（.txt）解析（B0-02）。
 *
 * 口径（docs/CONTRACTS.md §1）：
 *  - 空行分段：连续非空行合成一个 paragraph 块（块内保留 \n，首尾 trim）。
 *  - 分章：独占一行的 `第X章 …`（X 为汉字数字或阿拉伯数字/全角数字，后接 章/回/卷/篇/部）
 *    或 `Chapter N …` 行 → heading 块，headingLevel = 1（章边界）；块 text 即整行 trim 后的原文。
 *  - 节标题：独占一行的 `第X节 …` / `Section N …` → heading 块，headingLevel = 2（不切章）。
 *  - 没有任何分章行 → 整本 1 章 title = '正文'（assembleChapters 处理）。
 *  - 行尾空白统一去掉；全角空格按普通空白处理（trim）。
 */
import { BrError } from '../util/errors.ts'
import { isReferenceHeading } from './assemble.ts'
import type { DocParseResult, RawBlock } from './types.ts'

const CN_NUM = '[零〇一二三四五六七八九十百千万两0-9０-９]+'
const ZH_HEADING_RE = new RegExp(`^第\\s*${CN_NUM}\\s*([章回卷篇部节])(.*)$`)
const CHAPTER_EN_RE = /^chapter\s+(?:\d+|[ivxlcdm]+)\b.*$/i
const SECTION_EN_RE = /^section\s+\d+\b.*$/i
const SEP_OR_SPACE_RE = /[\s：:、.．·—-]/
const SENTENCE_END_RE = /[。！？；.!?;]$/

// ---- 无分隔符章题（「第一章绪论」）的「整行是标题」正面证据（MAJOR-1） ----
// 没有分隔符时，`第X章` 后面紧跟的到底是题名还是正文句子，只能靠启发式：
//   1) 尾巴必须短（≤ NO_SPACE_TAIL_MAX 字）；
//   2) 尾巴不能是句子（不以句末标点收尾）；
//   3) 尾巴不能以常见的动词 / 助词 / 连词 / 代词起头
//      （「第一章介绍了研究背景」「第二章将讨论方法」「第三章是本文重点」这类正文行不认）。
// 只要有一条不满足 → 不认（宁可不切章，也不能把正文行切成章标题把全书切碎）。
const NO_SPACE_TAIL_MAX = 12
const TAIL_STOP_WORDS = [
  '介绍', '分析', '讨论', '论述', '描述', '说明', '概述', '阐述', '阐明', '阐释', '指出', '提出',
  '解释', '界定', '梳理', '考察', '论证', '证明', '回顾', '总结', '展望', '举例', '给出', '讲述',
  '叙述', '探讨', '包括', '主要', '通过', '关于', '对于', '由于', '为了', '根据', '按照', '依据',
  '作为', '成为', '具有', '存在', '出现', '认为', '表示', '强调', '我们', '本文', '本书', '作者',
  '笔者', '本节', '首先', '其次', '最后', '另外', '此外', '因此', '所以', '但是', '然而', '尽管',
  '虽然', '如果', '即使', '不仅', '而且', '同时', '以及', '或者', '其中', '以上', '以下',
]
// 单字起头：常见助词 / 连词 / 介词 / 系动词 / 副词 / 代词 / 能愿动词
const TAIL_STOP_CHARS = new Set('的了是在将对从为以及与和且而但也就都还又可都能会要需应该由把被让使给我这那此其之有没有不未无非如若虽因当每各某向往照按据依经向'.split(''))

/** 无分隔符章题的尾巴是否「像标题」（正面证据）。 */
function looksLikeNoSpaceTitle(tail: string): boolean {
  if (tail.length > NO_SPACE_TAIL_MAX) return false
  if (SENTENCE_END_RE.test(tail)) return false
  if (TAIL_STOP_CHARS.has(tail.charAt(0))) return false
  for (const w of TAIL_STOP_WORDS) if (tail.startsWith(w)) return false
  return true
}

/**
 * 判断一行是否为章标题行；是则返回 headingLevel（1 章 / 2 节），否则 undefined。
 * 匹配前先把候选行 NFKC 归一（PDF 文本层里常见康熙部首「⼀」U+2F00 → 「一」，
 * 或全角数字 → 半角），但**不改块 text 本身**（原文照旧）。
 *
 * 中文标题的放宽与防误判（D7 + MAJOR-1）：
 *  - `第一章 绪论`（分隔符 + 题名）→ 章（有分隔符就认，题名长短不限）；
 *  - `第一章绪论`（无分隔符，题名紧跟）→ 章，但须通过 looksLikeNoSpaceTitle 的正面证据：
 *    尾巴 ≤ 12 字、不以句末标点收尾、不以常见动词 / 助词 / 连词起头；
 *  - `第一章节` / `第一章程` / `第二章节目单` → 不认（「章 + 节/程」复合词，防误判）；
 *  - `第一章介绍了研究背景` / `第二章将讨论方法` / `第三章是本文重点` → 不认（正文句子）。
 */
export function txtChapterLevel(line: string): number | undefined {
  const raw = line.trim()
  if (!raw || raw.length > 80) return undefined
  const t = raw.normalize('NFKC')
  if (CHAPTER_EN_RE.test(t)) return 1
  if (SECTION_EN_RE.test(t)) return 2
  const m = ZH_HEADING_RE.exec(t)
  if (!m) return undefined
  const unit = m[1]!
  const tail = m[2]!
  const level = unit === '节' ? 2 : 1
  if (tail.length === 0) return level
  const first = tail.charAt(0)
  if (SEP_OR_SPACE_RE.test(first)) return level // 分隔符 + 题名：认
  // 无分隔符：防「章 + 节/程」复合词误判；并须通过「像标题」的正面证据
  if (unit !== '节' && (first === '节' || first === '程')) return undefined
  return looksLikeNoSpaceTitle(tail) ? level : undefined
}

const PARA_TERMINAL_RE = /[。！？…”’）)》】.!?:："'\/0-9]$/
const STANDALONE_SHORT_HEADING_RE = /^(?:[一二三四五六七八九十百千万]+、|[（(][一二三四五六七八九十0-9]+[)）]|【[^】]+】|\d+[.．、])/

/**
 * D-102 通用「句中/词中 PDF 硬折行」判定（零特定词硬编码）：
 * 当前行不以句末终止标点结尾、非独立编号小标题，且含句内停顿标点或长度 ≥ 18；
 * 同时下一行开头是 1..3 个汉字紧接标点（如 `…为核\n心。`、`…技术创\n新，`），即判定当前行与下一行同段续接。
 */
function isMidClauseHardWrap(cur: string, next: string | undefined): boolean {
  if (!cur || !next) return false
  if (txtChapterLevel(cur) !== undefined || txtChapterLevel(next) !== undefined) return false
  if (PARA_TERMINAL_RE.test(cur)) return false
  if (STANDALONE_SHORT_HEADING_RE.test(cur) || STANDALONE_SHORT_HEADING_RE.test(next)) return false
  const looksLikeBrokenProse = /[，,、；;]/.test(cur) || cur.length >= 18
  if (!looksLikeBrokenProse) return false
  return /^[\u4e00-\u9fff]{1,3}[，,。；;：:！？!?、]/.test(next)
}

/** D-100/D-102：判定无空行的一组行是否为「一行一自然段」（排除逗号/引号内普遍硬折行的文本）。 */
function isSingleNewlineParagraphTxt(lines: readonly string[]): boolean {
  const trimmed = lines.map(l => l.trim())
  const nonEmptyIndices: number[] = []
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i]!.length > 0) nonEmptyIndices.push(i)
  }
  if (nonEmptyIndices.length < 3) return false
  for (let k = 0; k < nonEmptyIndices.length; k++) {
    const idx = nonEmptyIndices[k]!
    const line = trimmed[idx]!
    const nextLine = k + 1 < nonEmptyIndices.length ? trimmed[nonEmptyIndices[k + 1]!] : undefined
    if (txtChapterLevel(line) !== undefined) continue
    // 硬折行特征：行末停在句中停顿点号（顿号/逗号/分号；冒号 `：/:` 可为合法领起段结尾）
    if (/[，,、；;]$/.test(line)) return false
    const opens = (line.match(/“/g) ?? []).length
    const closes = (line.match(/”/g) ?? []).length
    if (opens !== closes) return false
    const endsSentence = PARA_TERMINAL_RE.test(line)
    const isMidWrap = isMidClauseHardWrap(line, nextLine)
    const isShortTitle = line.length <= 35 && !isMidWrap
    if (!endsSentence && !isShortTitle && !isMidWrap) return false
  }
  return true
}

/** D-102：找出单换行节内局部词中硬折行的行下标（与下一行合为同一自然段，零字词硬编码）。 */
function midWordBreakContinuations(lines: readonly string[]): Set<number> {
  const trimmed = lines.map(l => l.trim())
  const out = new Set<number>()
  for (let k = 0; k + 1 < trimmed.length; k++) {
    if (isMidClauseHardWrap(trimmed[k]!, trimmed[k + 1])) out.add(k)
  }
  return out
}

export function parseTxtText(src: string): DocParseResult {
  const text = src.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const lines = text.split('\n')
  const blocks: RawBlock[] = []
  let para: string[] = []
  let refMode = false

  const flush = (): void => {
    if (para.length === 0) return
    const t = para.join('\n').trim()
    para = []
    if (!t) return
    blocks.push({ type: refMode ? 'reference' : 'paragraph', text: t })
  }

  // 按空行切成若干无空行「节」：每节独立判断是否一行一段，
  // 既保留既有空行分段口径，又兼容「题干空行 + 正文无空行单换行」的真题格式。
  const sections: Array<{ start: number; lines: string[] }> = []
  let cur: string[] = []
  let start = 0
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.trim() === '') {
      if (cur.length > 0) { sections.push({ start, lines: cur }); cur = [] }
      start = i + 1
      continue
    }
    if (cur.length === 0) start = i
    cur.push(lines[i]!)
  }
  if (cur.length > 0) sections.push({ start, lines: cur })

  for (const sec of sections) {
    const singleLineMode = isSingleNewlineParagraphTxt(sec.lines)
    const continuations = singleLineMode ? midWordBreakContinuations(sec.lines) : new Set<number>()
    for (let li = 0; li < sec.lines.length; li++) {
      const line = sec.lines[li]!.replace(/\s+$/, '')
      if (!line.trim()) { flush(); continue }
      const lvl = txtChapterLevel(line)
      if (lvl !== undefined) {
        flush()
        const title = line.trim()
        blocks.push({ type: 'heading', headingLevel: lvl, text: title })
        if (lvl === 1) refMode = isReferenceHeading(title)
        continue
      }
      para.push(line)
      if (singleLineMode && !continuations.has(li)) flush()
    }
    flush()
  }

  return { blocks }
}

/** 便利入口：校验输入为字符串后解析。 */
export function parseTxtTextOrThrow(src: string): DocParseResult {
  if (typeof src !== 'string') throw new BrError('TXT_INVALID', 'txt 输入必须是文本')
  return parseTxtText(src)
}
