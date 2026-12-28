/**
 * src/doc/index.ts —— doc 层统一入口（B0-02）。CONTRACTS.md §1 的签名真源。
 *
 *   export interface RawBlock { type, text, headingLevel?, docxParagraph?, excluded? }
 *   export interface ParsedDoc { source, sourcePath, sourceSha256, title, chapters, blocks }
 *   export function parseDocument(path: string): Promise<ParsedDoc>
 *   export function detectFormat(path: string): ParsedDoc['source']
 *
 * 行为：
 *  - detectFormat：按扩展名（.docx/.epub/.pdf/.md/.markdown/.txt；未知 → 看文件头魔数：PK → epub/docx 再判，
 *    %PDF → pdf，其余 → txt）。无法判定时抛 BrError('DOC_FORMAT_UNKNOWN')。
 *  - parseDocument：读文件（sha256 = 原始字节 sha256）→ 对应子解析器 → assembleChapters 切章
 *    （headingLevel==1 的 heading 开新章；无章边界 → 整本 1 章 title='正文'）→ blocks = chapters 展开。
 *  - title：docx docProps/core.xml dc:title / epub dc:title / pdf Info /Title；都没有 → 第一个章标题；
 *    再没有 → 文件名（去扩展名）。
 *  - 失败抛 BrError：'DOC_NOT_FOUND'（文件不存在/不可读）、'DOC_FORMAT_UNKNOWN'、'DOCX_INVALID'、
 *    'EPUB_INVALID'、'PDF_INVALID'。
 *  - 额外的可选字段 diagnostics / scanned（见 ./types.ts），不改变 §1 的必填形状。
 *  - v2.0 Phase 3：.tex 通过 detectFormatTex / parseDocumentTex 接入（source 仍标 'txt'，
 *    因 CONTRACTS §1 的 source 联合类型冻结在 src/contracts.ts，扩展需 lead 统一改）。
 *    tex 块带 texSourceStart/End 与 texProtected 元数据；数学环境 excluded:'code'（只读保护）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, extname } from 'node:path'
import { BrError } from '../util/errors.ts'
import { sha256 } from '../util/hash.ts'
import { assembleChapters } from './assemble.ts'
import { parseDocx } from './docx.ts'
import { parseDoc } from './doc.ts'
import { parseEpub } from './epub.ts'
import { parseMdText } from './md.ts'
import { parsePdf } from './pdf.ts'
import { parseTxtText } from './txt.ts'
import { expandTexIncludes, parseTexText, parseTexFile } from './tex.ts'
import type { TexParseResult, TexEditAction, TexPatchOptions, TexPatchResult } from './tex.ts'
import type { DocDiagnostics, DocParseResult, ParsedDoc, RawBlock, RawChapter } from './types.ts'

export type { ParsedDoc, RawBlock, RawChapter, DocDiagnostics, DocParseResult } from './types.ts'
export { assembleChapters, flattenChapters, isReferenceHeading } from './assemble.ts'
export { assessQuality, qualityGate, QUALITY_LIMITS } from './quality.ts'
export type { QualityReport } from './quality.ts'
export { parseDocx } from './docx.ts'
export { parseDoc } from './doc.ts'
export { parseEpub } from './epub.ts'
export { parseMdText } from './md.ts'
export { parseTxtText } from './txt.ts'
export { parsePdf } from './pdf.ts'
export { parseTexText, parseTexTextOrThrow, parseTexFile } from './tex.ts'
export { extractCitations, exportTexPatch, applyTexPatch, checkTexCompilable, writeTexPatch } from './tex.ts'
export { TEX_MATH_EXCLUDED } from './tex.ts'
export type { TexParseResult, TexEditAction, TexPatchOptions, TexPatchResult, TexBlock, TexCitation, TexMathKind, TexBlockMeta } from './tex.ts'

/** .tex 格式判定：扩展名 .tex / .latex / .sty → 'tex'（独立于 detectFormat 的返回联合类型）。 */
export function detectFormatTex(path: string): 'tex' | undefined {
  const ext = extname(path).toLowerCase()
  if (ext === '.tex' || ext === '.latex' || ext === '.sty') return 'tex'
  return undefined
}

/**
 * 解析 .tex 文件为 ParsedDoc（v2.0 Phase 3：source 标 'tex'，lead 已扩展 ParsedDoc['source'] 联合类型；
 * diagnostics.notes[0] 固定写 'source=tex' 供下游识别）。
 * 保留 texBlocks 的源偏移与数学保护元数据；chapters 由 assembleChapters 按 \chapter 切分。
 */
export async function parseDocumentTex(path: string): Promise<ParsedDoc & { texResult: TexParseResult }> {
  const { result, sourceSha256 } = parseTexFile(path)
  const blocks: RawBlock[] = result.blocks
  const chapters: RawChapter[] = assembleChapters(blocks)
  const flat: RawBlock[] = []
  for (const c of chapters) for (const b of c.blocks) flat.push(b)

  const firstNamedChapter = chapters.find(c => c.title && c.title !== '正文' && c.title.trim().length > 0)
  const title = (result.title && result.title.trim()) || firstNamedChapter?.title.trim() || stripExt(basename(path)) || '未命名'
  const notes = ['source=tex', ...result.diagnostics.notes]

  return {
    source: 'tex',
    sourcePath: path,
    sourceSha256,
    title,
    chapters,
    blocks: flat,
    diagnostics: { ...result.diagnostics, notes },
    texResult: result,
  }
}

/** 扩展名 → 格式。未知返回 undefined。 */
function formatFromExt(ext: string): ParsedDoc['source'] | undefined {
  switch (ext.toLowerCase()) {
    case '.docx': return 'docx'
    case '.doc': case '.dot': return 'doc'
    case '.epub': return 'epub'
    case '.pdf': return 'pdf'
    case '.md': case '.markdown': case '.mdown': case '.mkd': return 'md'
    case '.txt': case '.text': return 'txt'
    case '.tex': case '.latex': case '.sty': return 'tex'
    default: return undefined
  }
}

/** 按魔数嗅探格式（扩展名缺失或未知时用）。 */
function sniffFormat(buf: Buffer): ParsedDoc['source'] | undefined {
  if (buf.length >= 4 && buf.toString('latin1', 0, 4) === '%PDF') return 'pdf'
  // OLE2 复合文档：Word 97-2003 .doc（或其它 OLE 文档，交给 parseDoc 再校验 WordDocument 流）
  if (buf.length >= 8 && buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0 && buf[4] === 0xa1 && buf[5] === 0xb1 && buf[6] === 0x1a && buf[7] === 0xe1) return 'doc'
  if (buf.length >= 2 && buf[0] === 0x50 && buf[1] === 0x4b) {
    // zip 包：有 mimetype=application/epub+zip → epub；否则按 docx 试
    const head = buf.toString('latin1', 0, Math.min(buf.length, 2048))
    if (head.includes('application/epub+zip')) return 'epub'
    return 'docx'
  }
  const utf = buf.toString('utf8', 0, Math.min(buf.length, 4096))
  if (/[\u0000-\u0008\u000E-\u001F]/.test(utf)) return undefined
  return 'txt'
}

/**
 * 按路径判定格式（只看扩展名；扩展名未知时尝试用文件头魔数，再不行抛 BrError）。
 */
export function detectFormat(path: string): ParsedDoc['source'] {
  const ext = extname(path)
  const byExt = formatFromExt(ext)
  if (byExt) return byExt
  try {
    if (existsSync(path)) {
      const fd = readFileSync(path).subarray(0, 4096)
      const sniffed = sniffFormat(Buffer.from(fd))
      if (sniffed) return sniffed
    }
  } catch { /* fallthrough */ }
  throw new BrError('DOC_FORMAT_UNKNOWN', `无法识别文档格式：${path}（支持 .docx / .doc / .epub / .pdf / .md / .txt / .tex）`)
}

function normalizeDiagnostics(p: DocParseResult): DocDiagnostics {
  const d = p.diagnostics ?? {}
  const pages = typeof d.pages === 'number' && d.pages > 0 ? d.pages : 1
  const scannedPages = typeof d.scannedPages === 'number' ? Math.max(0, Math.min(pages, d.scannedPages)) : (p.scanned ? pages : 0)
  return {
    pages,
    scannedPages,
    fontDamage: Boolean(d.fontDamage),
    notes: Array.isArray(d.notes) ? d.notes.filter(n => typeof n === 'string' && n.length > 0) : [],
  }
}

function stripExt(name: string): string {
  const e = extname(name)
  return e ? name.slice(0, name.length - e.length) : name
}

/**
 * 解析文档 → ParsedDoc（CONTRACTS §1）。
 * 输出完全确定性：同输入两次调用逐字段相同（无时间戳 / 随机数）。
 */
export async function parseDocument(path: string): Promise<ParsedDoc> {
  let buf: Buffer
  try {
    buf = readFileSync(path)
  } catch (e) {
    throw new BrError('DOC_NOT_FOUND', `无法读取文档：${path}`, e)
  }
  const source = detectFormat(path)
  const sourceSha256 = sha256(buf)

  let result: DocParseResult
  switch (source) {
    case 'docx': result = parseDocx(buf); break
    case 'doc': result = parseDoc(buf); break
    case 'epub': result = parseEpub(buf); break
    case 'pdf': result = parsePdf(buf); break
    case 'md': result = parseMdText(buf.toString('utf8')); break
    case 'txt': result = parseTxtText(buf.toString('utf8')); break
    case 'tex': {
      const expanded = expandTexIncludes(buf.toString('utf8'), dirname(path))
      const tex = parseTexText(expanded.text)
      result = {
        blocks: tex.blocks,
        title: tex.title,
        diagnostics: {
          notes: [
            'source=tex',
            ...(expanded.includedFiles.length > 0 ? [`texIncludes=${expanded.includedFiles.join(',')}`] : []),
            ...expanded.warnings,
            ...tex.diagnostics.notes,
          ],
        },
      }
      break
    }
    default: throw new BrError('DOC_FORMAT_UNKNOWN', `无法识别文档格式：${path}`)
  }

  const blocks: RawBlock[] = result.blocks
  const chapters: RawChapter[] = assembleChapters(blocks)
  // chapters 展开 === blocks（assembleChapters 不改块对象，仅分组）
  const flat: RawBlock[] = []
  for (const c of chapters) for (const b of c.blocks) flat.push(b)

  // 无显式书名：取第一个「有名字」的章标题（跳过 fallback '正文'）；再没有 → 文件名
  const firstNamedChapter = chapters.find(c => c.title && c.title !== '正文' && c.title.trim().length > 0)
  const title = (result.title && result.title.trim()) || firstNamedChapter?.title.trim() || stripExt(basename(path)) || '未命名'

  const parsed: ParsedDoc = {
    source,
    sourcePath: path,
    sourceSha256,
    title,
    chapters,
    blocks: flat,
    diagnostics: normalizeDiagnostics(result),
  }
  if (result.scanned) parsed.scanned = true
  return parsed
}
