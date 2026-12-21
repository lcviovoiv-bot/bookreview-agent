/**
 * src/edit/fidelity.ts —— 改稿保真自检（B5）。
 *
 * 口径（v1.7 §8「写回约束」）：
 *  - 段落数必须相等；
 *  - delta = after.chars - original.chars；changedDelta = Σ(new.length - old.length)，**只统计 changes**；
 *  - skipped 不计统计；skipped 里出现的 commentId 若同时在**系统替换通道**（channel ≠ 'human'）的 changes 里
 *    → problem（同一批既跳过又改，账不一致）。人工手改通道（channel='human'）按设计可以与 skipped 共存：
 *    「被手改的未确认 B 类」既进 changes（human）又进 skipped（未确认清单），不算账不一致（rev-b5d 缺陷 1）；
 *  - delta !== changedDelta → problem。
 *  - fidelityFromDocx：用 zipRead 读两边 word/document.xml，段落数 = w:p 起始标签数，
 *    字数 = 全部 w:t 文本（不含 w:delText）长度之和（删除后长度自然减少；w:ins 里的 w:t 计入）。
 */
import { readFileSync } from 'node:fs'
import { zipRead } from '../util/zip.ts'
import { docxTextStats } from './docx-track.ts'
import type { ChangeRecord, SkippedRecord } from './types.ts'

export interface FidelityResult {
  ok: boolean
  problems: string[]
  delta: number
  changedDelta: number
}

const DOC_PART = 'word/document.xml'

/** v2.0 §3.4：可写文本部件（多部件写回范围；不含 word/comments.xml —— 批注正文不计入字数）。 */
const TEXT_PART_RE = /^word\/(document|footnotes|endnotes|header\d*|footer\d*)\.xml$/i

/** 读某 docx 全部可写文本部件的段落/字数合计（多部件口径）。 */
function readPackageTextStats(path: string): { paragraphs: number; chars: number } {
  const entries = zipRead(readFileSync(path))
  if (!entries.some(e => e.name === DOC_PART)) throw new Error(`包内缺少 ${DOC_PART}：${path}`)
  let paragraphs = 0
  let chars = 0
  for (const e of entries) {
    if (!TEXT_PART_RE.test(e.name)) continue
    const s = docxTextStats(e.data.toString('utf8'))
    paragraphs += s.paragraphs
    chars += s.chars
  }
  return { paragraphs, chars }
}

export function checkFidelity(
  original: { paragraphs: number; chars: number },
  after: { paragraphs: number; chars: number },
  changes: ChangeRecord[],
  skipped: { commentId: string }[],
): FidelityResult {
  const problems: string[] = []
  if (original.paragraphs !== after.paragraphs) {
    problems.push(`段落数不一致：原稿 ${original.paragraphs} → 改后 ${after.paragraphs}`)
  }
  // 只拿系统替换通道（auto / confirm）比对：human 通道与 skipped 共存是设计行为
  const changedIds = new Set(changes.filter(c => c.channel !== 'human').map(c => c.commentId))
  const seen = new Set<string>()
  for (const s of skipped) {
    if (changedIds.has(s.commentId) && !seen.has(s.commentId)) {
      seen.add(s.commentId)
      problems.push(`commentId ${s.commentId} 同时出现在 changes（系统替换通道）与 skipped 中`)
    }
  }
  const delta = after.chars - original.chars
  let changedDelta = 0
  for (const c of changes) changedDelta += c.new.length - c.old.length
  if (delta !== changedDelta) {
    problems.push(`字数变化不一致：实际 ${delta}，changes 预期 ${changedDelta}`)
  }
  return { ok: problems.length === 0, problems, delta, changedDelta }
}

export function fidelityFromDocx(
  sourcePath: string,
  outPath: string,
  changes: ChangeRecord[],
  skipped: SkippedRecord[],
): FidelityResult {
  // v2.0 §3.4：多部件口径 —— 段落数/字数 = document + footnotes + endnotes + header* + footer* 之和。
  // 单部件文档下与原口径（只读 word/document.xml）完全一致。
  const original = readPackageTextStats(sourcePath)
  const after = readPackageTextStats(outPath)
  return checkFidelity(original, after, changes, skipped)
}
