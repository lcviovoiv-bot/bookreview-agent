/**
 * src/doc/md.ts —— Markdown 解析（B0-02）。
 *
 * 口径（docs/CONTRACTS.md §1）：
 *  - `# `…`###### ` ATX 标题（1–6 个 #，其后须有空白）→ heading，headingLevel = # 个数；
 *    headingLevel==1 是章边界（由 index.ts 的 assembleChapters 切章）。标题文本不含 # 与收尾的 #。
 *  - 段落：连续非空行合成一个 paragraph 块（块 text 保留源行间的换行 \n；首尾空白 trim）。
 *  - `>` 引用块：连续的 `>` 行合成一个 `quote` 块，excluded:'quote'；去掉行首 `>` 与至多一个空格。
 *  - 围栏代码块：``` 或 ~~~（≥3 个）起止，含信息串；内部原样保留为 `code` 块，excluded:'code'。
 *    未闭合的围栏 → 余下全文算代码块。
 *  - 管道表格（连续以 | 开头且以 | 结尾的行）→ `table` 块（原样行，\n 连接）。
 *  - 列表项行（`- ` / `* ` / `+ ` / `1. `）各自开启一个 paragraph 块（保留行首标记原文）；
 *    列表项后的缩进续行（≥2 空格或 \t 起头）并回该列表项，顶格行另起普通段落。
 *  - 标题文本为「参考文献 / References …」时，其后到下一个标题之间的段落 → `reference`。
 *  - 无章边界 → assembleChapters 给整本 1 章 title='正文'。
 */
import { BrError } from '../util/errors.ts'
import { isReferenceHeading } from './assemble.ts'
import type { DocParseResult, RawBlock } from './types.ts'

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const ATX_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/
const ATX_CLOSE_RE = /[ \t]+#+[ \t]*$/
const QUOTE_RE = /^ {0,3}> ?(.*)$/
const TABLE_ROW_RE = /^\s*\|.*\|\s*$/
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d{1,9}[.)])[ \t]+\S/

function stripAtxClosing(s: string): string {
  return s.replace(ATX_CLOSE_RE, '').trim()
}

/** 解析 Markdown 文本 → 扁平块序（heading level 1 = 章边界）。 */
export function parseMdText(src: string): DocParseResult {
  const text = src.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const lines = text.split('\n')
  const blocks: RawBlock[] = []
  let refMode = false

  let para: string[] = []
  let quote: string[] = []
  let table: string[] = []

  const flushPara = (): void => {
    if (para.length === 0) return
    const t = para.join('\n').trim()
    para = []
    if (!t) return
    blocks.push({ type: refMode ? 'reference' : 'paragraph', text: t })
  }
  const flushQuote = (): void => {
    if (quote.length === 0) return
    const t = quote.join('\n').trim()
    quote = []
    if (t) blocks.push({ type: 'quote', text: t, excluded: 'quote' })
  }
  const flushTable = (): void => {
    if (table.length === 0) return
    const t = table.join('\n').trim()
    table = []
    if (t) blocks.push({ type: 'table', text: t })
  }
  const flushAll = (): void => { flushPara(); flushQuote(); flushTable(); inList = false }

  let inList = false
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    const fence = FENCE_RE.exec(line)
    if (fence) {
      flushAll()
      inList = false
      const marker = fence[1]!
      const closeRe = new RegExp(`^ {0,3}${marker[0] === '`' ? '`' : '~'}{${marker.length},}[ \\t]*$`)
      const body: string[] = []
      i++
      while (i < lines.length && !closeRe.test(lines[i]!)) { body.push(lines[i]!); i++ }
      if (i < lines.length) i++ // 跳过闭合围栏
      const t = body.join('\n').replace(/\s+$/, '').replace(/^\s*\n/, '').trim()
      if (t) blocks.push({ type: 'code', text: t, excluded: 'code' })
      continue
    }
    if (/^\s*$/.test(line)) { flushAll(); i++; continue }

    const atx = ATX_RE.exec(line)
    if (atx) {
      flushAll()
      const level = atx[1]!.length
      const title = stripAtxClosing(atx[2] ?? '')
      if (title) {
        blocks.push({ type: 'heading', headingLevel: level, text: title })
        refMode = isReferenceHeading(title)
      }
      i++
      continue
    }

    const q = QUOTE_RE.exec(line)
    if (q) {
      flushPara(); flushTable()
      quote.push(q[1] ?? '')
      i++
      continue
    }

    if (TABLE_ROW_RE.test(line)) {
      flushPara(); flushQuote()
      table.push(line.trim())
      i++
      continue
    }

    if (LIST_ITEM_RE.test(line)) {
      flushPara(); flushQuote(); flushTable()
      para.push(line)
      inList = true
      i++
      continue
    }

    // 普通段落行：列表项之后的行——**缩进续行**（≥2 空格或制表符起头）仍属于上一列表项（并回同一段）；
    // 其余（顶格）即 flush 列表块，另起普通段落（MAJOR-1 的 MINOR-1：`- 第一项\n  续行属于第一项\n- 第二项` → 2 块）
    if (inList && /^(?: {2,}|\t)/.test(line)) {
      para.push(line)
      i++
      continue
    }
    if (inList) { flushPara(); inList = false }
    flushQuote(); flushTable()
    para.push(line)
    i++
  }
  flushAll()

  return { blocks }
}

/** 读 .md 文件内容并解析（调用方已读出文本）。 */
export function parseMdTextOrThrow(src: string): DocParseResult {
  if (typeof src !== 'string') throw new BrError('MD_INVALID', 'md 输入必须是文本')
  return parseMdText(src)
}
