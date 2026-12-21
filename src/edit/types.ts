/**
 * src/edit/types.ts —— 改稿引擎（B5-01）共享类型：`changes.jsonl` 记录 / `skipped.jsonl` 记录 / 导出结果。
 *
 * 依据：v1.7 §8「写回约束」与 §8A.4「双通道导出」：
 *   changes.jsonl 每条字段：changeId、commentId、channel（confirm/auto/human）、mode、policy、ruleId?、
 *   blockId、charStart、charEnd、old、new、basis、source、batchId?、confirmedBy?、appliedAt。
 *   skipped.jsonl：{commentId, reason: 'unconfirmed', at}（**不进 changes.jsonl、不计保真统计**）。
 *
 * 口径：
 *  - 确认通道（系统替换）：channel ∈ {'auto'(A 类), 'confirm'(已确认 B 类)}；policy = 'auto' | 'confirm'；
 *  - 人工手改通道：channel = 'human'，source = 'human'，policy = 'manual'，tool = 'none'；
 *    **不带 confirmedBy**（auditFix：human 记录不得带 confirmedBy / 不得标 confirmed）；
 *  - old = 原稿块文本 [charStart, charEnd) 的切片；new = 替换文本（删除类为 ''）。
 */
import type { Severity } from '../contracts.ts'

export type ChangeChannel = 'confirm' | 'auto' | 'human'
export type ChangePolicy = 'auto' | 'confirm' | 'manual'
export type ExportMode = 'tracked' | 'errata'

/** changes.jsonl 的单条记录（字段顺序即落盘顺序）。 */
export interface ChangeRecord {
  changeId: string
  commentId: string
  channel: ChangeChannel
  mode: ExportMode
  policy: ChangePolicy
  ruleId?: string
  blockId: string
  charStart: number
  charEnd: number
  old: string
  new: string
  /** 依据（人读文本：规则 ID · 词表条目 / K 包条目 refText / 来源） */
  basis: string
  /** 来源：rule | mechanical | rule_k | model | both | human */
  source: string
  batchId?: string
  confirmedBy?: string
  appliedAt: string
  // ---- 以下为可选扩展（不改冻结契约） ----
  /** 人工手改通道固定 'none'（系统替换不带此字段） */
  tool?: string
  /** 确认后的 severity（errata 表「级别」列用） */
  severity?: Severity
  /** 词表条目（如 `做为→作为`），供 S8 白名单键使用 */
  lexiconEntry?: string
  /** 原稿 docxParagraph 索引（docx 来源才有） */
  docxParagraph?: number
  /** v2.0 §3.4：多部件定位坐标（正文 / 表格单元格 / 脚注尾注 / 页眉页脚）；charStart/charEnd 为段内偏移（可选，覆盖块内偏移） */
  docxLocator?: { partUri: string; paraIndexInPart: number; cellRef?: string; noteId?: string; charStart?: number; charEnd?: number }
  /** 该条 change 的 comment 所属 origin */
  origin?: string
}

/** skipped.jsonl 的单条记录（未确认被跳过）。 */
export interface SkippedRecord {
  commentId: string
  reason: string
  at: string
  /** 该条是否已被编辑手改（unconfirmed-list.md「是否手改」列） */
  handEdited?: boolean
  actionPolicy?: string
  severity?: string
}

/** exportFromActions 的返回摘要（+ 可选明细，便于调用方 / 测试核对）。 */
export interface ExportResult {
  ok: boolean
  /** 实际写入产物的改动条数 */
  applied: number
  /** 未确认被跳过的条数 */
  skipped: number
  /** changes.jsonl 记录条数 */
  changes: number
  /** 本次写出的产物文件（绝对路径） */
  outputFiles: string[]
  problems: string[]
  // ---- 可选扩展 ----
  errorCode?: string
  modeUsed?: ExportMode
  warnings?: string[]
  changeRecords?: ChangeRecord[]
  skippedRecords?: SkippedRecord[]
}
