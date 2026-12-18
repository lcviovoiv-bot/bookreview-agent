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

/**
 * 判断一行是否为章标题行；是则返回 headingLevel（1 章 / 2 节），否则 undefined。
 * 匹配前先把候选行 NFKC 归一（PDF 文本层里常见康熙部首「⼀」U+2F00 → 「一」，
 * 或全角数字 → 半角），但**不改块 text 本身**（原文照旧）。
 *
 * 中文标题的放宽与防误判：
 *  - `第一章 绪论`（分隔符 + 题名）→ 章；
 *  - `第一章绪论`（无分隔符，题名紧跟）→ 章（放宽，D7）；
 *  - `第一章节` / `第一章程` / `第二章节目单` → 不认（「章 + 节/程」复合词，防误判）；
 *  - 无分隔符且以句末标点结尾 / 题名 >30 字的行（正文句子「第一章介绍了……」）→ 不认。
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
  if (SEP_OR_SPACE_RE.test(first)) return level // 分隔符 + 题名
  // 无分隔符：防「章 + 节/程」复合词误判；且不接受句子 / 过长尾巴
  if (unit !== '节' && (first === '节' || first === '程')) return undefined
  if (SENTENCE_END_RE.test(tail) || tail.length > 30) return undefined
  return level
}

/** 解析 txt 文本 → 扁平块序（headingLevel 1 = 章边界）。 */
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

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '')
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
  }
  flush()

  return { blocks }
}

/** 便利入口：校验输入为字符串后解析。 */
export function parseTxtTextOrThrow(src: string): DocParseResult {
  if (typeof src !== 'string') throw new BrError('TXT_INVALID', 'txt 输入必须是文本')
  return parseTxtText(src)
}
