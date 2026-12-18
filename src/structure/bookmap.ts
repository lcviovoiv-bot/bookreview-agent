/**
 * structure/bookmap.ts —— 扁平全书书图（BookMap）构建（B0-05）。
 *
 * 口径（docs/CONTRACTS.md §2）：
 *  - chapterId = 'ch01'..（两位，1 起；超过 99 章自然进位为 ch100）
 *  - blockId   = `${chapterId}.b${3 位章内序号}`（章内 1 起，如 ch01.b001）
 *  - bookStart/bookEnd = 全部块 text 依扁平顺序直接拼接（块间无分隔符）的 UTF-16 累积偏移；
 *    仅用于统计 / 排序，定位一律用 blockId + 块内偏移。
 *  - 章内 charCount = Σ block.text.length（UTF-16 code unit，与偏移同单位）。
 *  - title / source / sourceSha256 原样来自 parsed；bookId 默认 bookIdFromPath(parsed.sourcePath)。
 *
 * 类型：本模块只依赖 contracts.ts；ParsedDoc 以结构类型 ParsedDocLike 声明（与 CONTRACTS §1 的
 * ParsedDoc 形状一致，src/doc 的实现可结构性赋值），避免与并行开发的 src/doc 产生耦合。
 * 运行时：Node 24 原生 TS（仅可擦除语法），只 import node:* 内置模块。
 */
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import { SCHEMA_VERSION } from '../contracts.ts'
import type { BlockType, BookBlock, BookMap, Chapter } from '../contracts.ts'

/** CONTRACTS §1 RawBlock 的结构子集（与 src/doc/index.ts 的 RawBlock 同形）。 */
export interface RawBlockLike {
  type: BlockType
  text: string
  headingLevel?: number
  docxParagraph?: number
  excluded?: BookBlock['excluded']
}

/** CONTRACTS §1 ParsedDoc 的结构子集（与 src/doc/index.ts 的 ParsedDoc 同形）。 */
export interface ParsedDocLike {
  source: BookMap['source']
  sourcePath: string
  sourceSha256: string
  title: string
  chapters: { title: string; blocks: RawBlockLike[] }[]
  blocks: RawBlockLike[]
}

/** bookStart/bookEnd 的拼接口径说明：始终写入 notes[0]，供下游与审计确认。 */
export const BOOK_OFFSET_NOTE =
  '偏移单位 UTF-16 code unit（半开区间）；bookStart/bookEnd 为全部块 text 依扁平顺序直接拼接（块间无分隔符）的累积偏移；charCount = Σ block.text.length'

/** 章 id：1 起，两位补零（ch01、ch02、…、ch100）。 */
export function chapterIdOf(chapterIndex: number): string {
  return 'ch' + String(chapterIndex + 1).padStart(2, '0')
}

/** 块 id：`${chapterId}.b${3 位章内序号}`（章内 1 起）。 */
export function blockIdOf(chapterId: string, blockIndex: number): string {
  return `${chapterId}.b${String(blockIndex + 1).padStart(3, '0')}`
}

/**
 * 由源文件路径生成稳定 bookId：sha1(realpath).slice(0, 10)（小写 hex）。
 * 同一路径（含指向同一文件的符号链接 / 相对路径写法）恒得同一 id；路径不存在时退回 path.resolve 后的字符串。
 */
export function bookIdFromPath(path: string): string {
  let real = path
  try {
    real = realpathSync(path)
  } catch {
    real = resolvePath(path)
  }
  return createHash('sha1').update(real, 'utf8').digest('hex').slice(0, 10)
}

/**
 * 由 ParsedDoc 构建 BookMap。纯函数、确定性：同输入两次调用逐字段相同（键序亦固定）。
 * 以 parsed.chapters 为结构真源（章边界决定 chapterId / blockId）；parsed.blocks 仅用于一致性核对并记入 notes。
 */
export function buildBookmap(parsed: ParsedDocLike, opts: { bookId?: string } = {}): BookMap {
  const notes: string[] = [BOOK_OFFSET_NOTE]

  const rawChapters = Array.isArray(parsed.chapters) ? parsed.chapters : []
  let chapterInputs: { title: string; blocks: RawBlockLike[] }[] = rawChapters.map((c) => ({
    title: typeof c?.title === 'string' ? c.title : '',
    blocks: Array.isArray(c?.blocks) ? c.blocks : [],
  }))
  const flatGiven: RawBlockLike[] = Array.isArray(parsed.blocks) ? parsed.blocks : []

  if (chapterInputs.length === 0) {
    if (flatGiven.length > 0) {
      chapterInputs = [{ title: '正文', blocks: flatGiven }]
      notes.push(`parsed.chapters 为空，回退为单章「正文」（${flatGiven.length} 块）`)
    } else {
      notes.push('空文档：0 章 0 块')
    }
  }

  const flatFromChapters: RawBlockLike[] = []
  for (const c of chapterInputs) for (const b of c.blocks) flatFromChapters.push(b)

  if (flatGiven.length !== flatFromChapters.length) {
    notes.push(
      `parsed.blocks（${flatGiven.length} 块）与 chapters 展开（${flatFromChapters.length} 块）数量不一致，本次以 chapters 为准`,
    )
  } else {
    for (let i = 0; i < flatGiven.length; i++) {
      if (flatGiven[i]!.text !== flatFromChapters[i]!.text) {
        notes.push(`parsed.blocks 与 chapters 展开自第 ${i} 块（0 起）起文本不一致，本次以 chapters 为准`)
        break
      }
    }
  }

  const chapters: Chapter[] = []
  const blocks: BookBlock[] = []
  let cursor = 0
  let emptyBlocks = 0

  for (let ci = 0; ci < chapterInputs.length; ci++) {
    const chapterId = chapterIdOf(ci)
    const input = chapterInputs[ci]!
    const rawTitle = input.title
    const title = rawTitle.trim().length > 0 ? rawTitle : chapterInputs.length === 1 ? '正文' : `第${ci + 1}章`
    const blockIds: string[] = []
    let charCount = 0

    for (let bi = 0; bi < input.blocks.length; bi++) {
      const rb = input.blocks[bi]!
      const text = typeof rb.text === 'string' ? rb.text : ''
      if (text.length === 0) emptyBlocks++
      const blockId = blockIdOf(chapterId, bi)
      const block: BookBlock = {
        blockId,
        chapterId,
        type: rb.type ?? 'paragraph',
        text,
        bookStart: cursor,
        bookEnd: cursor + text.length,
        ...(rb.headingLevel !== undefined ? { headingLevel: rb.headingLevel } : {}),
        ...(rb.docxParagraph !== undefined ? { docxParagraph: rb.docxParagraph } : {}),
        ...(rb.excluded !== undefined ? { excluded: rb.excluded } : {}),
      }
      cursor += text.length
      blockIds.push(blockId)
      charCount += text.length
      blocks.push(block)
    }

    chapters.push({ chapterId, title, blockIds, charCount })
  }

  if (emptyBlocks > 0) notes.push(`空文本块 ${emptyBlocks} 个（保留占位，不删）`)

  const bookId = opts.bookId && opts.bookId.length > 0 ? opts.bookId : bookIdFromPath(parsed.sourcePath)

  return {
    schemaVersion: SCHEMA_VERSION,
    source: parsed.source,
    sourcePath: parsed.sourcePath,
    sourceSha256: parsed.sourceSha256,
    bookId,
    title: parsed.title,
    chapters,
    blocks,
    notes,
  }
}
