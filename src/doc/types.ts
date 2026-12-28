/**
 * src/doc/types.ts —— doc 层共享类型（CONTRACTS.md §1 的 RawBlock / ParsedDoc 真源）。
 *
 * 冻结签名（docs/CONTRACTS.md §1）：
 *   RawBlock { type, text, headingLevel?, docxParagraph?, excluded? }
 *   ParsedDoc { source, sourcePath, sourceSha256, title, chapters, blocks }
 * 按「只可新增可选字段」的变更规则，ParsedDoc 追加了两个**可选**字段：
 *   - diagnostics?: DocDiagnostics  解析器诊断（quality.ts 的 scannedRatio / fontDamage 数据来源）
 *   - scanned?: boolean             pdf 无文本层（扫描件）时为 true
 * 不传这两个字段时，ParsedDoc 与 CONTRACTS §1 的形状逐字段一致。
 */
import type { BlockType, BookBlock } from '../contracts.ts'

/** 解析出的原始块（尚未编号；structure/bookmap 负责 blockId / 全书偏移）。 */
export interface RawBlock {
  type: BlockType
  text: string
  /** heading 才有（1 = 章） */
  headingLevel?: number
  /** docx 原始段落索引（0 起，document.xml 中 w:p 的文档序；表格块为 -1；非 docx 来源 undefined） */
  docxParagraph?: number
  /** 引文块 / 古籍 / 代码 / 文本框 / 域代码 / 已有修订区 */
  excluded?: BookBlock['excluded']
}

/** 解析器诊断（可选，供 quality.ts 使用）。 */
export interface DocDiagnostics {
  /** 估计总页数（docx：分页符数 + 1；pdf：/Type /Page 计数；其它默认 1） */
  pages: number
  /** 估计无文本层的页数（扫描页） */
  scannedPages: number
  /** 是否观察到字体 / 编码损坏（pdf：出现 U+FFFD 替换字符） */
  fontDamage: boolean
  /** 解析器提示（确定性、去重后） */
  notes: string[]
}

export interface RawChapter {
  title: string
  blocks: RawBlock[]
}

export interface ParsedDoc {
  source: 'docx' | 'doc' | 'epub' | 'pdf' | 'md' | 'txt' | 'tex'
  sourcePath: string
  sourceSha256: string
  title: string
  /** 至少 1 章；无目录 → 整本 1 章 title='正文' */
  chapters: RawChapter[]
  /** 扁平序（= chapters 展开，仅用于偏移） */
  blocks: RawBlock[]
  /** 可选：解析器诊断（quality.ts 用） */
  diagnostics?: DocDiagnostics
  /** 可选：pdf 无文本层（扫描件）→ true */
  scanned?: boolean
  /** B-10：可选公式抽取记录（OMML / LaTeX / OCR 侧车），供 STEM 符号台账消费 */
  formulas?: { formulaId: string; latex: string; blockIndex: number; source: 'omml' | 'tex' | 'ocr' }[]
}

/**
 * 各格式子解析器的统一返回（index.ts 负责加 source/sourcePath/sha256、拼 title、分章）。
 * 子解析器不抛业务性错误以外的异常：读不出文本的 pdf 返回空 blocks + scanned:true。
 */
export interface DocParseResult {
  /** 扁平块序（headingLevel==1 的 heading 即章边界，由 assembleChapters 切章） */
  blocks: RawBlock[]
  /** 文档内显式标题（docx docProps/core.xml dc:title、epub dc:title、pdf Info /Title）；无则 undefined */
  title?: string
  /** 部分诊断；缺省项由 index.ts 归一化 */
  diagnostics?: Partial<DocDiagnostics>
  /** pdf 无文本层（扫描件） */
  scanned?: boolean
}
