/**
 * src/format/apply.ts —— 格式调整支线的「勾选 → 写文件」（B5F；v1.7 §8C.3 ⑥–⑨）。
 *
 * 铁律：
 *  - 只有 `decision === 'apply'` 的 plan item 被应用；未勾选一律 skip（默认关闭）。
 *  - 不覆盖原稿 / 任何既有文件（output === input → BrError('FORMAT_OVERWRITE')）；不写 actions.jsonl；
 *    不改 review.json / review.effective.json（跑前跑后 sha256 校验，变了 → ok:false）。
 *  - 输入输出链：--input 缺省 = 最近一次未 reverted 的 apply 输出，否则原稿；连同 sha256 记入 format/run.json。
 *  - **实际模式**：`tracked` 只在输入是 `.docx` 时成立；否则自动降级为勘误表（`.xlsx`），并在 problems 留痕。
 *    输出扩展名与 `run.json.mode` 都按**实际模式**写——否则链式批次会把 xlsx 内容的 `.docx` 当文档读。
 *  - 幂等：每条 item 按**输入文档**块文本校验 `text.slice(charStart,charEnd) === old`，不匹配即跳过
 *    （以第一次输出为 input 重跑 → old 不再匹配 → applied 0）。
 *  - dedupOf 条目不应用、不写 changes.jsonl；conflicts.json 中未 forced 的条目跳过（dismissed 需 forceDismissed 并留痕）；
 *    needsReview 一律跳过；引文 / 古籍 / 代码块默认排除（includeQuotes 才打开）。
 *  - 写文件只经 src/edit/docx-track.ts / src/edit/errata.ts（动态 import；**导出抛错 / 没有产出文件 → 不写任何账本**）。
 *  - **账本 == 成稿**（rev-b5fc D1）：tracked 分支只按 `exportTrackedDocx` 实际写入的条目（`appliedIndexes`）记
 *    `changes.jsonl` 与 `run.json.applied`；有条目未能写入时 ok:false 且逐条进 problems，但账本与成稿仍一致。
 *  - 输入链按模式过滤（rev-b5fc D3）：只接**同 mode 且输出是可再扫描文档**（tracked → `.docx`；errata 的 `.xlsx`
 *    永不做输入）的最近未 reverted 记录；否则回退原稿并记 warning。
 *  - `requestId` 为空 → 直接失败，不写任何文件（rev-b5fc D4）。
 *  - 每条 change 记 `batchSeq`（= run.json 该批的 `batchSeq`，单调递增）与 `batchAt`（= 该批 `at`），
 *    回滚按批标记（rev-b5fc D2）；**批次键用 `batchSeq`**，时间戳可能相同不能当键（rev-b5fd 缺陷 1）。
 *  - 本文件不含任何字符级体例判定（判定全部来自 scan/plan 阶段，同源 mechanical 规则）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { extname, join, resolve } from 'node:path'
import { appendJsonl, readJson, readJsonl, writeJson } from '../util/json.ts'
import { BrError, errMsg } from '../util/errors.ts'
import { stamp } from '../util/date.ts'
import { sha256File } from '../store/run-dir.ts'
import { zipRead } from '../util/zip.ts'
import type { BookMap } from '../contracts.ts'
import type { FormatConflict, FormatPlanItem } from './scan.ts'

// ---------------------------------------------------------------- 类型

export interface FormatDecision { fmtId: string; requestId: string; decision: 'apply' | 'skip'; actor: string; at: string }

export interface FormatRunRecord {
  requestId: string; mode: 'tracked' | 'errata'
  input: string; inputSha256: string; output: string; outputSha256: string
  at: string; applied: number; skipped: number; revertedAt?: string
  /** 批次序号（run.json 内单调递增，1 起）。回滚按它逐批匹配——时间戳可能相同，不能当批次键（rev-b5fd 缺陷 1）。 */
  batchSeq?: number
}

export interface FormatApplyInput {
  outDir: string; requestId: string; sourcePath?: string; bm?: BookMap
  mode: 'tracked' | 'errata'
  includeQuotes?: boolean; forceDismissed?: string
  inputPath?: string; outputPath?: string; now?: Date; decisions?: FormatDecision[]
}

export interface FormatApplyResult {
  ok: boolean; applied: number; skipped: number
  outputFile: string | null; runFile: string; changesFile: string
  problems: string[]; dryRun: boolean
}

/** changes.jsonl 的一条（channel 固定 'format'）。 */
export interface FormatChangeRecord {
  channel: 'format'; requestId: string; ruleId: string; fmtId: string
  blockId: string; charStart: number; charEnd: number; old: string; new: string; at: string
  /** 所属批次（= format/run.json 该批记录的 `at`）；回滚按批标记，只作废这一批的条目 */
  batchAt?: string
  /** 所属批次序号（= run.json 该批的 `batchSeq`）；回滚**优先**按它匹配（`at` 可能相同） */
  batchSeq?: number
  dedupOf?: string
  forcedOverDismissed?: { commentId: string; reason: string }
}

interface PlanFile { sourcePath?: string; items?: FormatPlanItem[] }
interface ConflictFile { conflicts?: FormatConflict[] }
interface RunFile { records?: FormatRunRecord[] }
interface FixRunFile { fixAppliedAt?: string; fixOutput?: string }
/** 计划条目上可能带的写回定位（可选扩展；缺省取 BookMap 块的 docxParagraph）。 */
type PlanItemWithPara = FormatPlanItem & { docxParagraph?: number }
interface Forced { commentId: string; reason: string }

const QUOTE_LIKE = ['quote', 'classic', 'code']
const DOC_PART = 'word/document.xml'

// ---------------------------------------------------------------- fix 顺序闸门（§8C.4）

function fileSha256(path: string): string | null {
  if (!existsSync(path)) return null
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** 最近一次 fix 输出：优先 run.json.fixOutput，其次从 changes.jsonl 的最后一条 outputFile 反查。 */
function latestFixOutput(outDir: string): string | null {
  const fixRunPath = join(outDir, 'run.json')
  if (existsSync(fixRunPath)) {
    try {
      const r = readJson<FixRunFile>(fixRunPath)
      if (typeof r.fixOutput === 'string' && r.fixOutput !== '' && existsSync(r.fixOutput)) return r.fixOutput
    } catch { /* 畸形 run.json 不阻断，继续从 changes 反查 */ }
  }
  for (const name of ['changes.jsonl']) {
    const p = join(outDir, name)
    if (!existsSync(p)) continue
    try {
      const rows = readJsonl<Record<string, unknown>>(p)
      for (let i = rows.length - 1; i >= 0; i--) {
        const v = rows[i]?.outputFile
        if (typeof v === 'string' && v !== '' && existsSync(v)) return v
      }
    } catch { /* 畸形账本按无 fix 输出处理 */ }
  }
  return null
}

/**
 * format 只能在 fix 之后：无 fix 产物 → FORMAT_BEFORE_FIX；
 * 有 fix 产物时返回缺省输入（最近 fix 输出），显式 --input 为原稿则拒绝。
 * 反向顺序（先 format 再 review）无偏移映射：旧 review 快照可能过期，在本运行目录会提示失效。
 */
function requireFixOrder(outDir: string, explicitInput: string | undefined, sourcePath: string | undefined): string | null {
  const fixChanges = existsSync(join(outDir, 'changes.jsonl'))
  const fixSkipped = existsSync(join(outDir, 'skipped.jsonl'))
  let fixMarked = false
  const fixRunPath = join(outDir, 'run.json')
  if (existsSync(fixRunPath)) {
    try { fixMarked = typeof readJson<FixRunFile>(fixRunPath).fixAppliedAt === 'string' } catch { /* ignore */ }
  }
  if (!fixChanges && !fixSkipped && !fixMarked) {
    const formatRunPath = join(outDir, 'format', 'run.json')
    const reverse = existsSync(formatRunPath)
      ? '；检测到已有 format/run.json：若这是先 format 再 review 的反向顺序，旧 review 快照不可复用，请以 format 输出为输入重新 review'
      : ''
    throw new BrError('FORMAT_BEFORE_FIX', `format 必须在审校 fix 之后执行：未找到 fix 产物（changes.jsonl / skipped.jsonl / run.json.fixAppliedAt）；请先 fix，再以 fix 输出为 --input 运行 format${reverse}`)
  }
  const fixOutput = latestFixOutput(outDir)
  const source = sourcePath
  if (explicitInput !== undefined) {
    const inSha = fileSha256(explicitInput)
    const srcSha = source ? fileSha256(source) : null
    if (inSha !== null && srcSha !== null && inSha === srcSha) {
      throw new BrError('FORMAT_BEFORE_FIX', 'format 输入为原稿（与 bookmap.sourcePath 的 sha256 相同）：须以 fix 输出为 --input，或以 fix 输出为输入重新 review')
    }
    return explicitInput
  }
  return fixOutput ?? null
}

// ---------------------------------------------------------------- 输入文档的段落文本（只读，不判定）

interface Tag { name: string; local: string; prefix: string; start: number; end: number; innerEnd: number; parent: number }

/** 极简标签扫描（只为取段落文本；引号内的 `>` 不会截断标签）。 */
function scanTags(xml: string): Tag[] {
  const out: Tag[] = []
  const stack: number[] = []
  const re = /<(\/?)([^\s/>]+)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g
  let m = re.exec(xml)
  while (m !== null) {
    const [, closing, rawName, , selfClose] = m
    const start = m.index
    const end = start + m[0].length
    re.lastIndex = end
    if (rawName!.startsWith('?') || rawName!.startsWith('!')) { m = re.exec(xml); continue }
    if (closing === '/') {
      for (let k = stack.length - 1; k >= 0; k--) {
        if (out[stack[k]!]!.name === rawName) { out[stack[k]!]!.innerEnd = start; stack.length = k; break }
      }
    } else {
      const c = rawName!.lastIndexOf(':')
      out.push({
        name: rawName!,
        local: c < 0 ? rawName! : rawName!.slice(c + 1),
        prefix: c < 0 ? '' : rawName!.slice(0, c),
        start, end, innerEnd: end,
        parent: stack.length > 0 ? stack[stack.length - 1]! : -1,
      })
      if (selfClose !== '/') stack.push(out.length - 1)
    }
    m = re.exec(xml)
  }
  for (const idx of stack) out[idx]!.innerEnd = xml.length
  return out
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }

function decodeEntities(s: string): string {
  return s.replace(/&(lt|gt|quot|apos|amp|#\d+|#x[0-9a-fA-F]+);/g, (_m, e: string) => {
    if (e in ENTITIES) return ENTITIES[e]!
    return e.startsWith('#x') ? String.fromCodePoint(parseInt(e.slice(2), 16)) : String.fromCodePoint(Number(e.slice(1)))
  })
}

function hasAncestor(tags: Tag[], j: number, stop: number, locals: string[]): boolean {
  for (let k = tags[j]!.parent; k >= 0 && k !== stop; k = tags[k]!.parent) if (locals.includes(tags[k]!.local)) return true
  return false
}

/** 文档序段落文本（与 docx-track 口径一致：只取直接 w:r 下的 w:t，跳过文本框 / 域 / 修订删除文本）。 */
export function docxParagraphTexts(path: string): string[] | null {
  try {
    const part = zipRead(readFileSync(path)).find((e) => e.name === DOC_PART)
    if (!part) return null
    const xml = part.data.toString('utf8')
    const tags = scanTags(xml)
    const out: string[] = []
    for (let i = 0; i < tags.length; i++) {
      const p = tags[i]!
      if (p.local !== 'p') continue
      let text = ''
      for (let j = i + 1; j < tags.length && tags[j]!.start < p.innerEnd; j++) {
        const t = tags[j]!
        if (t.local !== 't' || t.parent < 0) continue
        const par = tags[t.parent]!
        if (par.local !== 'r' || par.prefix !== t.prefix) continue
        if (hasAncestor(tags, j, i, ['txbxContent', 'p', 'tbl'])) continue
        text += decodeEntities(xml.slice(t.end, t.innerEnd))
      }
      out.push(text)
    }
    return out
  } catch {
    return null
  }
}

// ---------------------------------------------------------------- 主入口

function decisionMapOf(rows: readonly FormatDecision[], requestId: string): Map<string, 'apply' | 'skip'> {
  const map = new Map<string, 'apply' | 'skip'>()
  for (const d of rows) {
    if (!d || typeof d.fmtId !== 'string' || d.requestId !== requestId) continue
    if (d.decision === 'apply' || d.decision === 'skip') map.set(d.fmtId, d.decision)   // 同 fmtId 取最后一条
  }
  return map
}

function fail(problems: string[], runFile: string, changesFile: string, skipped: number): FormatApplyResult {
  return { ok: false, applied: 0, skipped, outputFile: null, runFile, changesFile, problems, dryRun: false }
}

export async function applyFormat(input: FormatApplyInput): Promise<FormatApplyResult> {
  const outDir = input.outDir
  const fmtDir = join(outDir, 'format')
  const planPath = join(fmtDir, 'plan.json')
  const runFile = join(fmtDir, 'run.json')
  const changesFile = join(fmtDir, 'changes.jsonl')
  const problems: string[] = []

  if (!existsSync(planPath)) {
    // 默认关闭：没有需求单 / 没有计划 → 不写任何文件（连 format/ 目录都不建）。
    return {
      ok: false, applied: 0, skipped: 0, outputFile: null, runFile, changesFile, dryRun: true,
      problems: ['未找到 format/plan.json：先运行 format plan（未提供需求单时 format 默认关闭，不做任何修改）'],
    }
  }

  const requestId = input.requestId
  if (typeof requestId !== 'string' || requestId.trim() === '') {
    // 没有需求单 id 就无从谈「勾选」：直接失败，不写任何文件（与 compileRequest 的非空校验对齐）。
    return {
      ok: false, applied: 0, skipped: 0, outputFile: null, runFile, changesFile, dryRun: true,
      problems: ['requestId 为空：format 必须指定需求单 id（--request-id），未指定时不做任何修改'],
    }
  }
  const now = input.now ?? new Date()
  const at = now.toISOString()
  const orderedInput = requireFixOrder(outDir, input.inputPath, input.sourcePath)
  const plan = readJson<PlanFile>(planPath)
  const items = (Array.isArray(plan.items) ? plan.items : []).filter((it) => it && it.requestId === requestId)

  const conflictFile = existsSync(join(fmtDir, 'conflicts.json')) ? readJson<ConflictFile>(join(fmtDir, 'conflicts.json')) : {}
  const conflictByFmt = new Map<string, FormatConflict>()
  for (const c of conflictFile.conflicts ?? []) if (c && typeof c.fmtId === 'string') conflictByFmt.set(c.fmtId, c)
  const forcedForbidden = new Set<string>()
  for (const c of conflictFile.conflicts ?? []) {
    if (c && typeof c.fmtId === 'string' && c.forceForbidden === true) forcedForbidden.add(c.fmtId)
  }

  const decisions = input.decisions
    ? decisionMapOf(input.decisions, requestId)
    : decisionMapOf(readJsonl<FormatDecision>(join(fmtDir, 'decisions.jsonl')), requestId)

  const run = existsSync(runFile) ? readJson<RunFile>(runFile) : {}
  const records: FormatRunRecord[] = Array.isArray(run.records) ? run.records : []

  // ---- 输入输出链
  // 只接「同 mode + 输出是可再扫描文档」的最近未 reverted 记录：
  //   · tracked 的输出是 .docx（可作下一批输入）；errata 的输出是 .xlsx（勘误表，不是文档，永不做输入）。
  // 被过滤掉的最近记录要留 warning，避免「悄悄读错输入」。
  const chainable = (r: FormatRunRecord): boolean => {
    if (!r || r.revertedAt !== undefined || typeof r.output !== 'string' || !existsSync(r.output)) return false
    if (r.mode !== input.mode) return false
    const ext = extname(r.output).toLowerCase()
    return input.mode === 'tracked' ? ext === '.docx' : ext !== '.xlsx'
  }
  const chainCandidates = records.filter(chainable)
  const lastOut = chainCandidates.length > 0 ? chainCandidates[chainCandidates.length - 1]! : undefined
  if (input.inputPath === undefined && orderedInput === null && lastOut === undefined) {
    const foreign = [...records].reverse().find((r) => r && r.revertedAt === undefined && typeof r.output === 'string' && existsSync(r.output))
    if (foreign) {
      problems.push(`输入链回退：最近一次 apply 输出为 ${foreign.mode} 模式（${foreign.output}），与本次 mode=${input.mode} 不兼容 → 改用原稿`)
    }
  }
  const inputPath = orderedInput ?? lastOut?.output ?? input.sourcePath ?? plan.sourcePath ?? input.bm?.sourcePath
  if (!inputPath) problems.push('找不到输入文档（未给 --input / sourcePath，run.json 也无历史输出）')
  if (!inputPath || !existsSync(inputPath)) return fail(problems.concat(inputPath ? [`输入文档不存在：${inputPath}`] : []), runFile, changesFile, 0)

  const st = stamp(now)
  // 实际模式：tracked 需要 docx 输入；否则降级勘误表（与 fix 导出通道同口径）。
  const isDocxInput = extname(inputPath).toLowerCase() === '.docx'
  const effectiveMode: 'tracked' | 'errata' = input.mode === 'tracked' && isDocxInput ? 'tracked' : 'errata'
  let outputPath = input.outputPath
  if (outputPath === undefined) {
    const base = join(fmtDir, effectiveMode === 'errata' ? `格式调整_勘误表_${st}.xlsx` : `格式调整_${st}.docx`)
    outputPath = base
    // 缺省名撞上输入文档或既有产物时换后缀（-2、-3…），绝不覆盖任何既有文件。
    for (let n = 2; resolve(outputPath) === resolve(inputPath) || existsSync(outputPath); n++) {
      outputPath = base.replace(/(\.(?:docx|xlsx))$/, `-${n}$1`)
    }
  } else if (effectiveMode === 'errata' && /\.docx$/i.test(outputPath)) {
    // 显式给了 .docx 但实际只能出勘误表：换成 .xlsx，绝不产出「xlsx 内容的 .docx」。
    outputPath = outputPath.replace(/\.docx$/i, '.xlsx')
  }
  if (resolve(outputPath) === resolve(inputPath)) throw new BrError('FORMAT_OVERWRITE', `拒绝覆盖输入文档：${outputPath}`)
  if (effectiveMode !== input.mode) {
    problems.push(`输入文档不是 .docx（${inputPath}）：mode=tracked 无法写修订痕迹，按口径降级为勘误表`)
  }

  const reviewBefore = [sha256File(join(outDir, 'review.json')), sha256File(join(outDir, 'review.effective.json'))]

  // ---- 逐条判定（只做区间 / 状态比较，不做体例判定）
  const isDocx = isDocxInput
  const paraTexts = isDocx ? docxParagraphTexts(inputPath) : null
  const blockById = new Map<string, BookMap['blocks'][number]>()
  for (const b of input.bm?.blocks ?? []) blockById.set(b.blockId, b)

  const paraIndexOf = (item: PlanItemWithPara): number | undefined => {
    if (typeof item.docxParagraph === 'number') return item.docxParagraph
    const b = blockById.get(item.blockId)
    return typeof b?.docxParagraph === 'number' ? b.docxParagraph : undefined
  }
  const blockTextOf = (item: PlanItemWithPara): string | null => {
    const idx = paraIndexOf(item)
    if (paraTexts && idx !== undefined && idx >= 0 && idx < paraTexts.length) return paraTexts[idx]!
    return blockById.get(item.blockId)?.text ?? null
  }
  const matches = (text: string, item: FormatPlanItem): boolean => {
    if (text.slice(item.charStart, item.charEnd) === item.old) return true
    const lead = text.length - text.trimStart().length   // 块文本首部空白被裁掉时平移偏移再比一次
    return lead > 0 && text.slice(item.charStart + lead, item.charEnd + lead) === item.old
  }

  const toApply: { item: PlanItemWithPara; forced?: Forced }[] = []
  let skipped = 0
  for (const raw of items) {
    const item = raw as PlanItemWithPara
    const label = `${item.fmtId} ${item.ruleId} ${item.blockId}[${item.charStart},${item.charEnd})`
    if (item.dedupOf !== undefined) { skipped++; continue }                        // 去重：审校侧已改，不写
    if (item.needsReview === true) { problems.push(`${label}：needsReview，须人工核对，跳过`); skipped++; continue }
    if (forcedForbidden.has(item.fmtId)) {
      problems.push(`${label}：命中 K 包区间，须二次确认（conflicts.json forceForbidden=true），--force 不可覆盖，跳过`)
      skipped++
      continue
    }
    const conflict = conflictByFmt.get(item.fmtId)
    let forced: Forced | undefined
    if (conflict) {
      if (conflict.forcedOverDismissed) forced = conflict.forcedOverDismissed
      else if (conflict.editorState === 'dismissed' && typeof input.forceDismissed === 'string' && input.forceDismissed.length > 0) {
        forced = { commentId: conflict.commentId, reason: input.forceDismissed }
      } else {
        problems.push(`${label}：与审校条目 ${conflict.commentId}（${conflict.editorState}）冲突，跳过`)
        skipped++
        continue
      }
    }
    if (decisions.get(item.fmtId) !== 'apply') { skipped++; continue }             // 未勾选一律 skip
    const block = blockById.get(item.blockId)
    if (block?.excluded !== undefined && QUOTE_LIKE.includes(block.excluded) && input.includeQuotes !== true) {
      problems.push(`${label}：块 ${item.blockId} 为 ${block.excluded}（默认排除），跳过`)
      skipped++
      continue
    }
    const text = blockTextOf(item)
    if (text === null) { problems.push(`${label}：无法取输入文档块文本（缺 bm / docxParagraph），跳过`); skipped++; continue }
    if (!matches(text, item)) {
      problems.push(`${label}：old 与输入文档块文本不匹配（期望 "${item.old}"，实际 "${text.slice(item.charStart, item.charEnd)}"），跳过`)
      skipped++
      continue
    }
    if (effectiveMode === 'tracked' && isDocx && paraIndexOf(item) === undefined) {
      problems.push(`${label}：缺 docxParagraph 定位，跳过`)
      skipped++
      continue
    }
    toApply.push(forced ? { item, forced } : { item })
  }

  // 块内偏移从后往前（避免偏移漂移）
  toApply.sort((a, b) => (a.item.blockId < b.item.blockId ? -1 : a.item.blockId > b.item.blockId ? 1 : b.item.charStart - a.item.charStart || b.item.charEnd - a.item.charEnd))

  // ---- 写文件（动态 import；导出抛错 / 无产出 → 整体失败，不写账本）
  let exportProblems: string[] = []
  let exported = false
  /** 实际写入成稿的 toApply 下标（升序）；null = 全部写入（errata 分支） */
  let appliedIdx: number[] | null = null
  try {
    if (effectiveMode === 'tracked' && isDocx) {
      const mod = await import('../edit/docx-track.ts')
      const r = mod.exportTrackedDocx({
        sourcePath: inputPath,
        outPath: outputPath,
        bm: input.bm,
        changes: toApply.map(({ item }) => {
          const para = paraIndexOf(item)
          return { blockId: item.blockId, charStart: item.charStart, charEnd: item.charEnd, old: item.old, new: item.new, ...(para === undefined ? {} : { docxParagraph: para }) }
        }),
      })
      exported = true
      exportProblems = r.problems ?? []
      // 未处理区（§8：文本框 / 域代码 / 已有修订区）：不算失败，逐条记入 skipped 供披露，不写账本。
      const unproc = new Map<number, string>()
      for (const u of r.unprocessed ?? []) unproc.set(u.index, u.reason)
      for (let i = 0; i < toApply.length; i++) {
        const why = unproc.get(i)
        if (why === undefined) continue
        const it = toApply[i]!.item
        problems.push(`${it.fmtId} ${it.ruleId} ${it.blockId}[${it.charStart},${it.charEnd})：落在${why}，按 §8 写回约束默认跳过（列入未处理区，不写账本）`)
      }
      // 账本 == 成稿：只记实际写入的条目。appliedIndexes 缺失（老实现）时退回「条数相等才全记」。
      if (Array.isArray(r.appliedIndexes)) {
        appliedIdx = r.appliedIndexes.filter((i) => Number.isInteger(i) && i >= 0 && i < toApply.length)
      } else if (r.applied === toApply.length) {
        appliedIdx = toApply.map((_, i) => i)
      } else {
        exportProblems.push(`导出条数 ${r.applied} ≠ 计划应用条数 ${toApply.length}（写回模块未返回 appliedIndexes，无法确定实际写入的条目）`)
        appliedIdx = []
      }
      const written = appliedIdx.length
      if (written !== toApply.length) {
        const done = new Set(appliedIdx)
        for (let i = 0; i < toApply.length; i++) {
          if (done.has(i) || unproc.has(i)) continue   // 未处理区已在上面披露，不重复报「未能写入」
          const it = toApply[i]!.item
          exportProblems.push(`${it.fmtId} ${it.ruleId} ${it.blockId}[${it.charStart},${it.charEnd})：未能写入成稿（见写回模块的 problems），本次不记账`)
        }
        // 全部差额都来自未处理区 → 不算失败（ok 仍可为 true）；否则报条数不符。
        if (written + unproc.size !== toApply.length) {
          exportProblems.push(`导出条数 ${written} ≠ 计划应用条数 ${toApply.length}`)
        }
      }
    } else {
      const mod = await import('../edit/errata.ts')
      mod.writeErrataXlsx(outputPath, toApply.map(({ item, forced }) => ({
        位置: `${item.blockId} [${item.charStart},${item.charEnd})`,
        原文: item.old,
        建议: item.new,
        依据: forced ? `${item.ruleId}（覆盖已忽略条目 ${forced.commentId}）` : item.ruleId,
        级别: 'MINOR',
      })))
      exported = true
    }
  } catch (e) {
    exportProblems.push(`导出失败：${errMsg(e)}`)
  }
  if (!exported || !existsSync(outputPath)) {
    problems.push(...exportProblems)
    return fail(problems, runFile, changesFile, skipped)
  }
  problems.push(...exportProblems)

  // ---- 记账（只记实际写入成稿的条目；batchSeq / batchAt 供回滚按批标记）
  // batchSeq = run.json 内已有最大序号 + 1（单调递增，与时间戳是否相同无关）。
  const batchSeq = records.reduce((m, r) => (typeof r.batchSeq === 'number' && r.batchSeq > m ? r.batchSeq : m), 0) + 1
  const appliedSet = new Set(appliedIdx ?? toApply.map((_, i) => i))
  const appliedList = toApply.filter((_, i) => appliedSet.has(i))
  const applied = appliedList.length
  for (const { item, forced } of appliedList) {
    const rec: FormatChangeRecord = {
      channel: 'format', requestId, ruleId: item.ruleId, fmtId: item.fmtId,
      blockId: item.blockId, charStart: item.charStart, charEnd: item.charEnd, old: item.old, new: item.new, at,
      batchAt: at,
      batchSeq,
      ...(forced ? { forcedOverDismissed: forced } : {}),
    }
    appendJsonl(changesFile, rec)
  }
  const notWritten = toApply.length - applied
  records.push({
    requestId, mode: effectiveMode, input: inputPath, inputSha256: sha256File(inputPath) ?? '',
    output: outputPath, outputSha256: sha256File(outputPath) ?? '', at, applied, skipped: skipped + notWritten,
    batchSeq,
  })
  writeJson(runFile, { records })

  const reviewAfter = [sha256File(join(outDir, 'review.json')), sha256File(join(outDir, 'review.effective.json'))]
  let ok = exportProblems.length === 0
  if (reviewBefore[0] !== reviewAfter[0] || reviewBefore[1] !== reviewAfter[1]) {
    problems.push('review.json / review.effective.json 在本次运行中被改动（format 不得触碰审校快照）')
    ok = false
  }
  return { ok, applied, skipped: skipped + notWritten, outputFile: outputPath, runFile, changesFile, problems, dryRun: false }
}
