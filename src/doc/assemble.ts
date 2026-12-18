/**
 * src/doc/assemble.ts —— 把扁平 RawBlock[] 切成章（所有格式共用）。
 *
 * 口径（docs/CONTRACTS.md §1）：
 *  - 章边界 = `type === 'heading' && headingLevel === chapterLevel`（默认 1）且未被 excluded 的块；
 *    该 heading 块本身是该章的第一个块，章 title = heading 文本（trim 后）。
 *  - 没有任何章边界 → 整本 1 章，title = '正文'（全部块都在里面）。
 *  - 第一个章边界之前若还有块 → 它们构成前置的一章，title = '正文'。
 *  - 空文档 → 仍返回 1 章（title = '正文'，0 块）——契约要求「至少 1 章」。
 *  - 章标题为「参考文献 / References / Bibliography …」的 heading 之后的普通段落归为 `reference`
 *    （docx / md 等在解析时使用 isReferenceHeading 切换该状态）。
 */

import type { RawBlock, RawChapter } from './types.ts'

const REFERENCE_HEADING_RE = /^(参考文献|参考书目|主要参考文献|references|bibliography)$/i

/** 标题文本是否为「参考文献」类标题（去尾部冒号 / 空白后整串匹配）。 */
export function isReferenceHeading(text: string): boolean {
  const t = text.trim().replace(/[\s：:]+$/, '')
  return REFERENCE_HEADING_RE.test(t)
}

export interface AssembleOptions {
  /** 开新章的 headingLevel；缺省 1（docx / md / txt 固定用 1） */
  chapterLevel?: number
  /** 无章边界时的唯一章标题；缺省 '正文' */
  fallbackTitle?: string
}

/** 扁平块 → 章数组（保持块序不变；blocks 展开 === 入参数组，顺序一致）。 */
export function assembleChapters(blocks: RawBlock[], opts: AssembleOptions = {}): RawChapter[] {
  const level = opts.chapterLevel && opts.chapterLevel >= 1 ? opts.chapterLevel : 1
  const fallback = opts.fallbackTitle && opts.fallbackTitle.length > 0 ? opts.fallbackTitle : '正文'
  const chapters: RawChapter[] = []
  let cur: RawChapter | null = null
  let leading = false

  const open = (title: string): RawChapter => {
    cur = { title, blocks: [] }
    chapters.push(cur)
    return cur
  }

  for (const b of blocks) {
    const isBoundary =
      b.type === 'heading' && b.headingLevel === level && b.excluded === undefined && b.text.trim().length > 0
    if (isBoundary) {
      open(b.text.trim())
      cur!.blocks.push(b)
      leading = false
      continue
    }
    if (cur === null) {
      open(fallback)
      leading = true
    }
    cur!.blocks.push(b)
  }

  if (chapters.length === 0) {
    chapters.push({ title: fallback, blocks: [] })
  } else if (leading && chapters.length > 1) {
    // 前置章保持 '正文'（即使有多个前置段也只一章）
  }
  return chapters
}

/** 章数组展开回扁平块序（与入参 blocks 同序同元素）。 */
export function flattenChapters(chapters: RawChapter[]): RawBlock[] {
  const out: RawBlock[] = []
  for (const c of chapters) for (const b of c.blocks) out.push(b)
  return out
}
