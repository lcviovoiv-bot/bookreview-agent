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
const CHAPTER_LINE_RE = new RegExp(`^第\\s*${CN_NUM}\\s*[章回卷篇部](?:[\\s：:、.．·—-].*)?$`)
const CHAPTER_EN_RE = /^chapter\s+(?:\d+|[ivxlcdm]+)\b.*$/i
const SECTION_LINE_RE = new RegExp(`^第\\s*${CN_NUM}\\s*节(?:[\\s：:、.．·—-].*)?$`)
const SECTION_EN_RE = /^section\s+\d+\b.*$/i

/** 判断一行是否为章标题行；是则返回 headingLevel（1），否则 undefined。 */
export function txtChapterLevel(line: string): number | undefined {
  const t = line.trim()
  if (!t || t.length > 80) return undefined
  if (CHAPTER_LINE_RE.test(t) || CHAPTER_EN_RE.test(t)) return 1
  if (SECTION_LINE_RE.test(t) || SECTION_EN_RE.test(t)) return 2
  return undefined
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
