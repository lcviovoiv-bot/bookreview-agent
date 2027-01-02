/**
 * src/edit/export-from-actions.ts —— 改稿引擎导出：有效视图 + actions → changes.jsonl / skipped.jsonl /
 * unconfirmed-list.md + 修订 docx 或勘误表 xlsx（B5 导出，v1.7 §8 / §8A.4 双通道）。
 *
 * 红线：`fix` 只执行 A 类（auto && suggestedEdit）与已确认 B 类（confirm && adopted && confirmed）；未确认 B 类逐条跳过
 * （skipped.jsonl + unconfirmed-list.md，**绝不进 changes.jsonl**）；编辑手改走 human 通道且**不改 confirmState**；
 * 不覆盖原稿；非 .docx 输入只出勘误表。eng-edit-a 的写回 / 勘误 / 保真模块用动态 import 加载，缺失时只记 problems（不抛）。
 * **账本 == 成稿**：先写产物，再按写回模块实际写入的条目（`appliedIndexes`）落 `changes.jsonl`；
 * 未能写入的条目只进 problems，不进账本（否则后续「以输出为输入」的重跑会把漏改条目再改一遍）。
 * 运行时：Node 24 原生 TS（仅可擦除语法），只用 node:* 内置模块。
 */
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

import type { ActionRecord, BookMap, EffectiveDocument, ReviewComment } from '../contracts.ts'
import { applyAction, appendAction } from '../store/effective.ts'
import { readActionsLenient } from '../store/actions.ts'
import { OutLayout } from '../store/run-dir.ts'
import { stamp } from '../util/date.ts'
import { BrError } from '../util/errors.ts'
import { shortHash } from '../util/hash.ts'
import { canonical, writeText } from '../util/json.ts'
import { tableOffsetToCell } from './docx-locator.ts'
import type { ChangeRecord, ExportMode, ExportResult, SkippedRecord } from './types.ts'

export interface ExportFromActionsInput {
  effective: EffectiveDocument
  actions: ActionRecord[]
  bm: BookMap
  sourcePath: string
  outDir: string
  mode: ExportMode
  includeHumanEdits?: boolean
  requireAllConfirmed?: boolean
  autoAdoptA?: boolean
  now?: Date
}

type DocxLocatorLite = { partUri: string; paraIndexInPart: number; cellRef?: string; tblIndex?: number; noteId?: string; charStart?: number; charEnd?: number }
type TrackedChangeInput = Pick<ChangeRecord, 'commentId' | 'blockId' | 'charStart' | 'charEnd' | 'old' | 'new' | 'docxParagraph'> & { locator?: DocxLocatorLite }
/** docx-track 的返回形状（只用到这几个字段；unprocessed = 未处理区清单）。 */
interface TrackedExportLike {
  ok: boolean
  applied: number
  problems: string[]
  appliedIndexes?: number[]
  unprocessed?: { index: number; blockId: string; reason: string }[]
}
type ErrataRow = { 位置: string; 原文: string; 建议: string; 依据: string; 级别: string }

/** 被 undo 撤销的 actionId 集合（undo.targetActionId；同 batchId 的整批一并取消）。 */
function cancelledActionIds(actions: readonly ActionRecord[]): Set<string> {
  const cancelled = new Set<string>()
  const batchIds = new Set<string>()
  for (const a of actions) {
    if (a.action !== 'undo') continue
    if (a.targetActionId) cancelled.add(a.targetActionId)
    if (a.batchId) batchIds.add(a.batchId)
    const target = a.targetActionId ? actions.find(x => x.actionId === a.targetActionId) : undefined
    if (target?.batchId) batchIds.add(target.batchId)
  }
  if (batchIds.size > 0) {
    for (const a of actions) {
      if (a.action !== 'undo' && a.batchId && batchIds.has(a.batchId)) cancelled.add(a.actionId)
    }
  }
  return cancelled
}

function blockOf(bm: BookMap, blockId: string): { text: string; docxParagraph?: number } | undefined {
  const b = bm.blocks.find(x => x.blockId === blockId)
  return b ? { text: b.text ?? '', docxParagraph: b.docxParagraph } : undefined
}

type CellParaInfo = { paraIndexInPart: number; text: string }
interface LocatorInfo extends DocxLocatorLite { /** 表格块专用：cellRef → 该单元格内全部段落的定位（支持多段落单元格，按文档序） */ cells?: Map<string, CellParaInfo[]> }
type LocatorMap = Map<string, LocatorInfo>

/** 把单元格内偏移（基于 cellText 单空格拼接）精确映射到该单元格内的具体 w:p 段落及段内偏移（支持多段落单元格）。 */
function mapCellParasOffset(
  cellParas: readonly CellParaInfo[],
  localStart: number,
  localEnd: number,
): { paraIndexInPart: number; start: number; end: number } | undefined {
  if (!cellParas.length) return undefined
  if (cellParas.length === 1) {
    return { paraIndexInPart: cellParas[0]!.paraIndexInPart, start: localStart, end: localEnd }
  }
  let cursor = 0
  let nonEmptyCount = 0
  for (const cp of cellParas) {
    const trimmed = cp.text.trim()
    if (!trimmed) continue
    if (nonEmptyCount > 0) cursor += 1 // cellText() 段间单空格
    const pStart = cursor
    const pEnd = cursor + trimmed.length
    if (localStart >= pStart && localEnd <= pEnd) {
      const leadWs = cp.text.length - cp.text.trimStart().length
      return {
        paraIndexInPart: cp.paraIndexInPart,
        start: localStart - pStart + leadWs,
        end: localEnd - pStart + leadWs,
      }
    }
    cursor = pEnd
    nonEmptyCount++
  }
  return undefined
}

/**
 * v2.0 §3.4：为 BookMap 的块按顺序对齐多部件定位（blockId → DocxLocatorRef）。
 * 取值来源：parseDocxLocators(buf)（与 parseDocx 的 blocks 同序）按块序对齐；对不上则返回空表。
 * 表格块额外附 cells（cellRef → 单元格段落坐标），供 systemChange 做「块内偏移 → 单元格段内偏移」。
 */
async function locatorMapFor(sourcePath: string, bm: BookMap): Promise<LocatorMap> {
  const out: LocatorMap = new Map()
  if (!/\.docx$/i.test(sourcePath)) return out
  try {
    const fs = await import('node:fs')
    const mod = await tryImport<{ parseDocxLocators: (buf: Buffer) => ({ partUri: string; paraIndexInPart: number; cellRef?: string; noteId?: string } | undefined)[] }>('../doc/docx.ts')
    if (!mod?.parseDocxLocators) return out
    const buf = fs.readFileSync(sourcePath)
    const locs = mod.parseDocxLocators(buf)
    if (locs.length !== bm.blocks.length) return out // 对齐失败就不给（退回老口径）
    // 表格块 cells：从 docx-locator 的索引取（需要时再建；支持同单元格多个 w:p 段落，rev-docedit P2）
    let cellsByPara: Map<string, CellParaInfo[]> | null = null
    const getCells = async (): Promise<Map<string, CellParaInfo[]>> => {
      if (cellsByPara) return cellsByPara
      cellsByPara = new Map()
      const locMod = await tryImport<{ buildDocxIndex: (p: string) => { paragraphs: { kind: string; partUri: string; paraIndexInPart: number; cellRef?: string; tblIndex?: number; text: string }[] } }>('./docx-locator.ts')
      if (locMod?.buildDocxIndex) {
        try {
          const idx = locMod.buildDocxIndex(sourcePath)
          const firstTblForCell = new Map<string, number>()
          for (const p of idx.paragraphs) {
            if (p.kind === 'table-cell' && p.cellRef) {
              const tblIdx = p.tblIndex ?? 1
              const item: CellParaInfo = { paraIndexInPart: p.paraIndexInPart, text: p.text }
              // M-8：带 tblIndex 键（区分多表格同 R1C1），保留同单元格多段落顺序
              const fullKey = `${p.partUri}|${tblIdx}|${p.cellRef}`
              const list = cellsByPara.get(fullKey) ?? []
              list.push(item)
              cellsByPara.set(fullKey, list)
              // 无 tblIndex 回退键仅绑定首次出现该 cellRef 的表（不混入后续表的同 R1C1）
              const fallbackKey = `${p.partUri}|${p.cellRef}`
              if (!firstTblForCell.has(fallbackKey)) firstTblForCell.set(fallbackKey, tblIdx)
              if (firstTblForCell.get(fallbackKey) === tblIdx) {
                const flist = cellsByPara.get(fallbackKey) ?? []
                flist.push(item)
                cellsByPara.set(fallbackKey, flist)
              }
            }
          }
        } catch { /* ignore */ }
      }
      return cellsByPara
    }
    for (let i = 0; i < bm.blocks.length; i++) {
      const l = locs[i]
      if (!l) continue
      const info: LocatorInfo = { ...l }
      if (bm.blocks[i]!.type === 'table') info.cells = await getCells()
      out.set(bm.blocks[i]!.blockId, info)
    }
  } catch { /* 定位失败 → 空表（退回老口径） */ }
  return out
}

/** 系统替换（auto / confirm）的一条 change。 */
function systemChange(
  c: ReviewComment,
  channel: 'auto' | 'confirm',
  mode: ExportMode,
  bm: BookMap,
  appliedAt: string,
  seq: number,
  batchId?: string,
  locatorMap?: LocatorMap,
): ChangeRecord {
  const loc = c.location.book
  const blk = blockOf(bm, loc.blockId)
  const old = blk ? blk.text.slice(loc.charStart, loc.charEnd) : (loc.quoteSelector?.exact ?? '')
  const edit = c.suggestedEdit
  const next = edit ? (edit.kind === 'delete' ? '' : edit.text) : ''
  const basisText = [c.basis?.ruleId, c.basis?.lexiconEntry, c.basis?.pack?.refText].filter(Boolean).join(' · ') || c.summary
  const rec: ChangeRecord = {
    changeId: `chg-${seq}-${shortHash(canonical({ cid: c.commentId, old, next, channel }), 8)}`,
    commentId: c.commentId,
    channel,
    mode,
    policy: channel === 'auto' ? 'auto' : 'confirm',
    blockId: loc.blockId,
    charStart: loc.charStart,
    charEnd: loc.charEnd,
    old,
    new: next,
    basis: basisText,
    source: c.origin,
    appliedAt,
    severity: c.severity,
    origin: c.origin,
  }
  if (c.basis?.ruleId) rec.ruleId = c.basis.ruleId
  if (c.basis?.lexiconEntry) rec.lexiconEntry = c.basis.lexiconEntry
  if (blk?.docxParagraph !== undefined) rec.docxParagraph = blk.docxParagraph
  const dl = locatorMap?.get(loc.blockId)
  if (dl) {
    // 表格块：块文本是整表拼接（行\n 列\t），需把块内偏移映射到单个单元格的具体 w:p 段内偏移（M-8 + 多段落单元格）
    if (blk && dl.cells && dl.cells.size > 0) {
      const m = tableOffsetToCell(blk.text, loc.charStart, loc.charEnd)
      const tblIdx = (dl as { tblIndex?: number }).tblIndex ?? 1
      const cellParas = m
        ? (dl.cells.get(`${dl.partUri}|${tblIdx}|${m.cellRef}`) ?? dl.cells.get(`${dl.partUri}|${m.cellRef}`))
        : undefined
      if (m && cellParas && cellParas.length > 0) {
        const hitPara = mapCellParasOffset(cellParas, m.localStart, m.localEnd)
        if (hitPara) {
          rec.docxLocator = { partUri: dl.partUri, paraIndexInPart: hitPara.paraIndexInPart, cellRef: m.cellRef, ...(dl.tblIndex !== undefined ? { tblIndex: dl.tblIndex } : {}), charStart: hitPara.start, charEnd: hitPara.end }
        } else {
          rec.docxLocator = { ...dl, cellRef: m.cellRef } // 跨单元格内段落：退回未精确匹配，安全跳过
        }
      } else {
        rec.docxLocator = { ...dl, cellRef: dl.cellRef } // 跨单元格 / 越界：退回整表首个单元格（不精确处理会跳过）
      }
    } else {
      rec.docxLocator = { partUri: dl.partUri, paraIndexInPart: dl.paraIndexInPart, ...(dl.cellRef ? { cellRef: dl.cellRef } : {}), ...(dl.tblIndex !== undefined ? { tblIndex: dl.tblIndex } : {}), ...(dl.noteId !== undefined ? { noteId: dl.noteId } : {}) }
    }
  }
  if (batchId) rec.batchId = batchId
  return rec
}

/** 未确认清单 markdown（commentId｜类别｜级别｜原因｜是否手改）。 */
function renderUnconfirmedMd(skipped: readonly SkippedRecord[], comments: readonly ReviewComment[], at: string): string {
  const byId = new Map(comments.map(c => [c.commentId, c]))
  const lines: string[] = []
  lines.push('# 未确认条目清单')
  lines.push('')
  lines.push(`- 生成时间：${at}`)
  lines.push(`- 条数：${skipped.length}`)
  lines.push('- 说明：以下条目**未确认**，按红线不进入 changes.jsonl、未被系统替换。')
  lines.push('')
  lines.push('| commentId | 类别 | 级别 | 原因 | 是否手改 |')
  lines.push('| --- | --- | --- | --- | --- |')
  for (const s of skipped) {
    const c = byId.get(s.commentId)
    const cells = [
      s.commentId,
      c?.category ?? '',
      c?.severity ?? s.severity ?? '',
      s.reason,
      s.handEdited ? '是' : '否',
    ].map(x => String(x).replace(/\|/g, '\\|').replace(/\n/g, ' '))
    lines.push(`| ${cells.join(' | ')} |`)
  }
  lines.push('')
  return lines.join('\n')
}

async function tryImport<T>(spec: string): Promise<T | null> {
  try {
    return (await import(spec)) as T
  } catch {
    return null
  }
}

/**
 * 导出入口。返回 ExportResult；`requireAllConfirmed` 且存在未确认 B 类时抛 BrError('UNCONFIRMED_PENDING')（先不写任何文件）。
 */
export async function exportFromActions(input: ExportFromActionsInput): Promise<ExportResult> {
  const now = input.now ?? new Date()
  const appliedAt = now.toISOString()
  const ts = stamp(now)
  const outDir = resolve(input.outDir)
  const problems: string[] = []
  const { effective, actions, bm } = input

  const cancelled = cancelledActionIds(actions)

  // ---- 未确认 B 类（先判后写：requireAllConfirmed 时不写任何文件） ----
  const isConfirmedB = (c: ReviewComment): boolean =>
    c.actionPolicy === 'confirm' && c.editorState === 'adopted' && c.confirmState === 'confirmed'
  const pendingB = effective.comments.filter(c => c.actionPolicy === 'confirm' && !isConfirmedB(c))
  if (input.requireAllConfirmed && pendingB.length > 0) {
    const ids = pendingB.map(c => c.commentId).slice(0, 20).join('、')
    throw new BrError(
      'UNCONFIRMED_PENDING',
      `未确认 ${pendingB.length} 条 B 类条目，requireAllConfirmed 下不导出（${ids}${pendingB.length > 20 ? ' …' : ''}）`,
    )
  }

  // ---- A 类自动采纳（可关闭）：先落 actions.jsonl，再在本地 effective 副本上置 adopted ----
  let doc = effective
  let batchId: string | undefined
  if (input.autoAdoptA) {
    let ids = doc.comments
      .filter(c => c.actionPolicy === 'auto' && !!c.suggestedEdit && c.editorState !== 'adopted' && c.editorState !== 'dismissed')
      .map(c => c.commentId)
    // D-117（F-18）：若 outDir/actions.jsonl 里已有覆盖这些 commentId 的 batch_adopt（重复导出 / 传入陈旧 effective），
    // 不再重复追加同批动作（旧实现每次导出都追加一条 batch_adopt → 账本出现重复批次）。
    try {
      const ledPath = join(outDir, OutLayout.actions)
      if (existsSync(ledPath)) {
        const already = new Set<string>()
        for (const a of readActionsLenient(ledPath).actions as unknown as Array<Record<string, unknown>>) {
          if (a && a.action === 'batch_adopt' && Array.isArray(a.commentIds)) for (const id of a.commentIds) already.add(String(id))
        }
        ids = ids.filter((id) => !already.has(id))
      }
    } catch { /* 读账本失败不影响导出（按原口径追加） */ }
    if (ids.length > 0) {
      batchId = `batch-${ts}`
      const written = appendAction(join(outDir, OutLayout.actions), {
        action: 'batch_adopt',
        commentIds: ids,
        batchId,
        source: 'cli',
        actor: 'cli',
        at: appliedAt,
      })
      // effective 若带重放历史，追加动作的 seq 必须接在既有动作之后（outDir 里没有 actions.jsonl 时
      // appendAction 会从 1 起编号，与历史不一致 → 退回到按既有最大 seq + 1 的副本重放）。
      const maxSeq = actions.reduce((m, a) => (typeof a.seq === 'number' && a.seq > m ? a.seq : m), 0)
      const forReplay = written.seq === maxSeq + 1 ? written : { ...written, seq: maxSeq + 1 }
      doc = applyAction(doc, forReplay)
    }
  }

  const changes: ChangeRecord[] = []
  const skipped: SkippedRecord[] = []
  let seq = 0
  // v2.0 §3.4：多部件定位（blockId → DocxLocatorRef），供 docx-track 精确写回 表/注/眉/脚
  const locatorMap = await locatorMapFor(input.sourcePath, bm)

  for (const c of doc.comments) {
    if (c.actionPolicy === 'auto' && c.suggestedEdit && c.editorState !== 'dismissed') {
      changes.push(systemChange(c, 'auto', input.mode, bm, appliedAt, ++seq, batchId, locatorMap))
      continue
    }
    if (isConfirmedB(c)) {
      changes.push(systemChange(c, 'confirm', input.mode, bm, appliedAt, ++seq, undefined, locatorMap))
      continue
    }
    if (c.actionPolicy === 'confirm') {
      skipped.push({
        commentId: c.commentId,
        reason: 'unconfirmed',
        at: appliedAt,
        handEdited: c.editorState === 'edited',
        actionPolicy: c.actionPolicy,
        severity: c.severity,
      })
    }
  }

  // ---- 人工手改通道（不改 confirmState） ----
  if (input.includeHumanEdits) {
    const lastEdit = new Map<string, ActionRecord>()
    for (const a of actions) {
      if (a.action !== 'edit' || !a.after) continue
      if (cancelled.has(a.actionId)) continue
      const key = a.commentId ?? `anchor:${a.after.blockId}:${a.after.charStart}:${a.after.charEnd}`
      lastEdit.set(key, a)
    }
    for (const a of lastEdit.values()) {
      const after = a.after!
      const before = a.before ?? null
      const blk = blockOf(bm, after.blockId)
      const rec: ChangeRecord = {
        changeId: `chg-${++seq}-${shortHash(canonical({ cid: a.commentId ?? '', old: before?.text ?? '', next: after.text }), 8)}`,
        commentId: a.commentId ?? '',
        channel: 'human',
        mode: input.mode,
        policy: 'manual',
        blockId: after.blockId,
        charStart: after.charStart,
        charEnd: after.charEnd,
        old: before?.text ?? '',
        new: after.text,
        basis: '编辑手改',
        source: 'human',
        appliedAt,
        tool: 'none',
        severity: a.commentId ? doc.comments.find(c => c.commentId === a.commentId)?.severity : undefined,
      }
      if (blk?.docxParagraph !== undefined) rec.docxParagraph = blk.docxParagraph
      const dl = locatorMap.get(after.blockId)
      if (dl) rec.docxLocator = dl
      changes.push(rec)
    }
  }

  // ---- 产物：tracked + .docx → 修订_<ts>.docx；否则勘误表_<ts>.xlsx ----
  // 顺序：**先写产物，再按「实际写入的条目」落账本**（账本 == 成稿；rev-b5fc D1 同源缺陷）。
  const isDocx = /\.docx$/i.test(input.sourcePath ?? '')
  const modeUsed: ExportMode = input.mode === 'tracked' && isDocx ? 'tracked' : 'errata'
  if (input.mode === 'tracked' && !isDocx) {
    problems.push(`sourcePath 不是 .docx（${input.sourcePath}），按口径只出勘误表`)
  }

  mkdirSync(outDir, { recursive: true })
  const outputFiles: string[] = []
  /** 实际写入产物的改动（账本只记这些） */
  let written: ChangeRecord[] = changes

  if (modeUsed === 'tracked') {
    const authorKindOf = (c: ChangeRecord): 'auto' | 'compliance' | 'human' | 'format' => {
      if (c.channel === 'human') return 'human'
      if (c.ruleId?.startsWith('F-')) return 'format'
      if (c.origin === 'rule_k' || c.channel === 'confirm') return 'compliance'
      return 'auto'
    }
    const trackedInputs: (TrackedChangeInput & { authorKind?: 'auto' | 'compliance' | 'human' | 'format' })[] = changes.map(c => ({
      commentId: c.commentId, blockId: c.blockId, charStart: c.charStart, charEnd: c.charEnd, old: c.old, new: c.new,
      authorKind: authorKindOf(c),
      ...(c.docxParagraph !== undefined ? { docxParagraph: c.docxParagraph } : {}),
      ...(c.docxLocator ? { locator: c.docxLocator } : {}),
    }))
    const mod = await tryImport<{
      exportTrackedDocx: (o: {
        sourcePath: string
        outPath: string
        changes: (TrackedChangeInput & { authorKind?: 'auto' | 'compliance' | 'human' | 'format' })[]
        comments?: unknown[]
        bm?: BookMap
      }) => Promise<TrackedExportLike> | TrackedExportLike
      reviewCommentsToDocxComments?: (
        review: unknown,
        opts?: { blockLocator?: (blockId: string, charStart?: number, charEnd?: number) => unknown },
      ) => unknown[]
    }>('../edit/docx-track.ts')
    const outPath = join(outDir, `修订_${ts}.docx`)
    if (typeof mod?.exportTrackedDocx !== 'function') {
      problems.push('edit/docx-track.ts 不可用（缺失或未导出 exportTrackedDocx），未写出修订 docx')
      written = []
    } else if (!existsSync(input.sourcePath)) {
      problems.push(`原稿不存在：${input.sourcePath}，未写出修订 docx`)
      written = []
    } else {
      try {
        // B-11 + M-9：把未关闭批注转成原生 word/comments.xml 批注（含表格单元格映射）一并写入修订稿
        const docxComments = typeof mod.reviewCommentsToDocxComments === 'function' && doc.comments.length > 0
          ? mod.reviewCommentsToDocxComments(doc, {
              blockLocator: (blockId: string, charStart?: number, charEnd?: number) => {
                const dl = locatorMap.get(blockId)
                if (!dl) return undefined
                const blk = blockOf(bm, blockId)
                if (blk && dl.cells && dl.cells.size > 0 && typeof charStart === 'number' && typeof charEnd === 'number') {
                  const m = tableOffsetToCell(blk.text, charStart, charEnd)
                  const tblIdx = (dl as { tblIndex?: number }).tblIndex ?? 1
                  const cellParas = m
                    ? (dl.cells.get(`${dl.partUri}|${tblIdx}|${m.cellRef}`) ?? dl.cells.get(`${dl.partUri}|${m.cellRef}`))
                    : undefined
                  const hitPara = m && cellParas ? mapCellParasOffset(cellParas, m.localStart, m.localEnd) : undefined
                  if (m && hitPara) {
                    return { partUri: dl.partUri, paraIndexInPart: hitPara.paraIndexInPart, cellRef: m.cellRef, charStart: hitPara.start, charEnd: hitPara.end }
                  }
                }
                return { partUri: dl.partUri, paraIndexInPart: dl.paraIndexInPart, ...(dl.cellRef ? { cellRef: dl.cellRef } : {}), ...(dl.noteId !== undefined ? { noteId: dl.noteId } : {}) }
              },
            })
          : undefined
        const r = await mod.exportTrackedDocx({
          sourcePath: input.sourcePath,
          outPath,
          changes: trackedInputs,
          ...(docxComments && docxComments.length > 0 ? { comments: docxComments } : {}),
          bm,
        })
        if (Array.isArray(r?.problems)) problems.push(...r.problems)
        // 只记实际写入修订稿的条目；写回模块没给 appliedIndexes 时退回「条数相等才全记」。
        const idx = Array.isArray(r?.appliedIndexes)
          ? r.appliedIndexes
          : (r?.applied === changes.length ? changes.map((_, i) => i) : null)
        if (idx === null) {
          problems.push(`exportTrackedDocx 实际写入 ${String(r?.applied)} 条 ≠ 计划 ${changes.length} 条，且未返回 appliedIndexes：本次不记账`)
          written = []
        } else {
          const done = new Set(idx)
          written = changes.filter((_, i) => done.has(i))
          // 未处理区（§8：文本框 / 域代码 / 已有修订区）不算失败：记入 skipped 供披露，不进 problems、不进账本。
          const unproc = new Map<number, string>()
          for (const u of r?.unprocessed ?? []) unproc.set(u.index, u.reason)
          for (let i = 0; i < changes.length; i++) {
            if (done.has(i)) continue
            const c = changes[i]!
            const why = unproc.get(i)
            if (why !== undefined) {
              skipped.push({ commentId: c.commentId, reason: `unprocessed:${why}`, at: appliedAt, actionPolicy: 'auto' })
              continue
            }
            problems.push(`change#${i}（${c.commentId || c.changeId}，${c.blockId}[${c.charStart},${c.charEnd})）：未能写入修订稿，本次不记账`)
          }
        }
        if (existsSync(outPath)) outputFiles.push(outPath)
      } catch (e) {
        problems.push(`exportTrackedDocx 失败：${e instanceof Error ? e.message : String(e)}`)
        written = []
      }
    }
  } else {
    const mod = await tryImport<{
      writeErrataXlsx: (outPath: string, rows: ErrataRow[]) => unknown
      errataRowsFromChanges?: (changes: ChangeRecord[], opts?: unknown) => ErrataRow[]
    }>('../edit/errata.ts')
    const outPath = join(outDir, `勘误表_${ts}.xlsx`)
    if (typeof mod?.writeErrataXlsx !== 'function') {
      problems.push('edit/errata.ts 不可用（缺失或未导出 writeErrataXlsx），未写出勘误表')
      written = []
    } else {
      try {
        const rows = typeof mod.errataRowsFromChanges === 'function'
          ? mod.errataRowsFromChanges(changes, { mode: modeUsed })
          : changes.map(c => ({ 位置: `${c.blockId} [${c.charStart}, ${c.charEnd})`, 原文: c.old, 建议: c.new, 依据: c.basis, 级别: c.severity ?? '' }))
        await mod.writeErrataXlsx(outPath, rows)
        if (existsSync(outPath)) outputFiles.push(outPath)
        else { problems.push(`勘误表未生成：${outPath}`); written = [] }
      } catch (e) {
        problems.push(`writeErrataXlsx 失败：${e instanceof Error ? e.message : String(e)}`)
        written = []
      }
    }
  }

  // ---- 账本（只记实际写入产物的条目；skipped 与未确认清单照常全量） ----
  const changesPath = join(outDir, OutLayout.changes)
  writeText(changesPath, written.map(c => JSON.stringify(c)).join('\n') + (written.length ? '\n' : ''))
  outputFiles.unshift(changesPath)

  const skippedPath = join(outDir, OutLayout.skipped)
  writeText(skippedPath, skipped.map(s => JSON.stringify(s)).join('\n') + (skipped.length ? '\n' : ''))
  outputFiles.push(skippedPath)

  const mdPath = join(outDir, OutLayout.unconfirmedList)
  writeText(mdPath, renderUnconfirmedMd(skipped, doc.comments, appliedAt))
  outputFiles.push(mdPath)

  // ---- 保真自检（edit/fidelity.ts 缺失或失败时只记 problem，不抛） ----
  const outDocx = outputFiles.find(f => f.endsWith('.docx'))
  if (modeUsed === 'tracked' && outDocx) {
    const fid = await tryImport<{
      fidelityFromDocx: (sourcePath: string, outPath: string, changes: ChangeRecord[], skipped: SkippedRecord[]) =>
        Promise<{ ok: boolean; problems: string[] }> | { ok: boolean; problems: string[] }
    }>('../edit/fidelity.ts')
    if (typeof fid?.fidelityFromDocx === 'function') {
      try {
        const r = await fid.fidelityFromDocx(input.sourcePath, outDocx, written, skipped)
        if (Array.isArray(r?.problems)) problems.push(...r.problems)
      } catch (e) {
        problems.push(`保真自检失败：${e instanceof Error ? e.message : String(e)}`)
      }
    }
  }

  const result: ExportResult = {
    ok: problems.length === 0,
    // applied / changes = **实际写入产物**的条数（账本与成稿一致）
    applied: written.length,
    skipped: skipped.length,
    changes: written.length,
    outputFiles,
    problems,
    modeUsed,
    changeRecords: written,
    skippedRecords: skipped,
  }
  return result
}
