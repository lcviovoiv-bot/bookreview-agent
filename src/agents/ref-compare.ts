/**
 * src/agents/ref-compare.ts —— 题录「程序解析 vs 模型抽取」逐字段比对（B3 / 方案 §6 S3）。
 *
 * ## 来源
 * 结构借鉴 MIT 仓库 lcviovoiv-bot/deepreview 的 `CitationReport.fieldComparisons`
 * （`{ fieldKey, match, detail }[]` 逐字段比对 + `finalVerdict`）。该仓用它做「联网检索元数据 vs 题录抽取元数据」
 * 的比对；本仓离线，改为**同一题录的两条独立解析路径**比对：
 *   - `regex`：`src/mechanical/checkers/refs.ts` 的 `parseRefEntry`（确定性、程序解析）；
 *   - `llm`：`src/agents/parse-ref.ts` 的 PARSE_REF（模型抽取，`provenance: 'llm'`）。
 *
 * ## 口径（方案 §6 S3「脏题录走 PARSE_REF → 程序 GB/T 7714 复核」）
 *   1. 只有**脏题录**（regex 解析缺 title / authors / year 之一）才送 PARSE_REF；
 *      每本 ≤ `PARSE_REF_LIMIT`（10）条，**另计**（不进 328 / 492 调用账）。
 *   2. 模型抽出的字段**不覆盖** regex 已解析出的非空字段——只**补空**（`llm` 只在 regex 为空时生效），
 *      冲突不改写数据，只记入 `fieldComparisons`（`match: false`）。
 *   3. 任何字段来自 llm → 条目 `provenance = 'llm'`、该字段 `fieldsProvenance[k] = 'llm'`；
 *      fuse 的 `isLlmRefFinding` 据此把相关 finding 归 **B 类 confirm / pending / suspected / MAJOR**
 *      （不得自动改、须编辑逐条确认）。
 *   4. 逐字段比对结果写进 `detail.fieldComparisons`（供报告与审查员核对），**不是**新的判定来源——
 *      格式对错仍由 `refs.ts` 的程序校验给（模型不判格式）。
 *
 * ## 不做
 *   - 不联网核查（`groundingUrls` / `searchVerdict` 等一律不做：本项目离线）；
 *   - 不让模型判格式（`parse-ref.md` 已写明「只抽取字段，不做格式评判」）；
 *   - 不因比对不一致而自动改题录（红线：确定性终判只由程序做，模型只出候选）。
 *
 * 运行时：Node 24 原生 TS（仅可擦除语法），只用 node:* 与仓内相对导入（带 .ts）。
 */
import type { RefEntry, RefProvenance } from '../mechanical/types.ts'
import type { MechFinding } from '../mechanical/types.ts'
import { mkFinding } from '../mechanical/checkers/common.ts'
import type { RefFields } from './parse-ref.ts'

/** 每本送 PARSE_REF 的题录上限（方案 §3「PARSE_REF ≤10/本（另计）」）。 */
export const PARSE_REF_LIMIT = 10

/** 逐字段比对的一项（与参考仓 `FieldComparison` 同形）。 */
export interface FieldComparison {
  /** 字段名（authors / title / year / journal / pages / docType） */
  fieldKey: string
  /** 两条解析路径的结果是否一致（一方为空不算不一致，只标 present:false） */
  match: boolean
  /** 人读说明（不一致时写清两边取值） */
  detail: string
  /** 该字段最终采用的来源 */
  source: RefProvenance | 'empty'
}

/** 比对涉及的字段（regex 侧字段名 → llm 侧字段名）。 */
const FIELD_MAP: ReadonlyArray<readonly [string, keyof RefFields]> = [
  ['authors', 'author'],
  ['title', 'title'],
  ['year', 'year'],
  ['journal', 'journal'],
  ['pages', 'pages'],
  ['docType', 'type'],
]

function norm(v: unknown): string {
  if (typeof v !== 'string') return ''
  return v.normalize('NFKC').replace(/\s+/g, '').replace(/[.,，。;；:：]/g, '').toLowerCase()
}

function regexSide(entry: RefEntry, key: string): string {
  if (key === 'authors') return (entry.authors ?? []).join(' / ')
  const v = (entry as unknown as Record<string, unknown>)[key]
  return typeof v === 'string' ? v : ''
}

function llmSide(fields: RefFields, key: keyof RefFields): string {
  const v = (fields as unknown as Record<string, unknown>)[key]
  // 与 parse-ref.ts 的 `s()` 同口径：数字转字符串（模型偶尔把 year 给成 2021）
  if (typeof v === 'string') return v
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return ''
}

/**
 * 两条解析路径的逐字段比对（纯函数）。
 * - 两边都空 → `source: 'empty'`、match=true（无冲突，只是都没有）；
 * - 一边空 → 不算冲突（`match: true`），`source` 记有值的一方；
 * - 两边都有值且归一化后相同 → match=true；不同 → match=false，**不改写数据**。
 */
export function compareRefFields(entry: RefEntry, fields: RefFields): FieldComparison[] {
  const out: FieldComparison[] = []
  for (const [regexKey, llmKey] of FIELD_MAP) {
    const r = regexSide(entry, regexKey)
    const l = llmSide(fields, llmKey)
    const rn = norm(r)
    const ln = norm(l)
    if (rn === '' && ln === '') {
      out.push({ fieldKey: regexKey, match: true, detail: '两条路径均未解析出该字段', source: 'empty' })
    } else if (rn === '') {
      out.push({ fieldKey: regexKey, match: true, detail: `程序解析为空，模型抽取「${l}」（采用模型值，须编辑确认）`, source: 'llm' })
    } else if (ln === '') {
      out.push({ fieldKey: regexKey, match: true, detail: `程序解析「${r}」，模型未抽出该字段（采用程序值）`, source: 'regex' })
    } else if (rn === ln) {
      out.push({ fieldKey: regexKey, match: true, detail: `两条路径一致：「${r}」`, source: 'regex' })
    } else {
      out.push({
        fieldKey: regexKey,
        match: false,
        detail: `不一致：程序解析「${r}」 vs 模型抽取「${l}」（保留程序值，冲突须编辑核对）`,
        source: 'regex',
      })
    }
  }
  return out
}

/**
 * 把模型抽取的字段**补空**进 regex 条目（不覆盖非空字段），并标 provenance。
 * 返回新对象（不改入参）。
 */
export function mergeLlmRefFields(entry: RefEntry, fields: RefFields, comparisons?: FieldComparison[]): RefEntry {
  const fp: Record<string, RefProvenance> = { ...(entry.fieldsProvenance ?? {}) }
  const out: RefEntry = { ...entry, fieldsProvenance: fp }
  const byKey = new Map((comparisons ?? compareRefFields(entry, fields)).map((c) => [c.fieldKey, c]))
  let anyLlm = false
  for (const [regexKey, llmKey] of FIELD_MAP) {
    const c = byKey.get(regexKey)
    if (!c || c.source !== 'llm') continue
    const v = llmSide(fields, llmKey)
    if (v === '') continue
    if (regexKey === 'authors') {
      out.authors = v.split(/[,，;；、/]/).map((s) => s.trim()).filter((s) => s.length > 0 && s !== '等')
    } else {
      ;(out as unknown as Record<string, unknown>)[regexKey] = v
    }
    fp[regexKey] = 'llm'
    anyLlm = true
  }
  if (anyLlm) out.provenance = 'llm'
  return out
}

/** 一条题录是否为「脏题录」（regex 解析缺 title / authors / year 之一 → 才送 PARSE_REF）。 */
export function isDirtyRef(entry: RefEntry): boolean {
  return !entry.title || entry.authors.length === 0 || !entry.year
}

export interface RefLlmAudit {
  /** 合并后的题录（未送 PARSE_REF 的保持原样） */
  entries: RefEntry[]
  /** 逐条比对结果（仅送过 PARSE_REF 的有条目） */
  comparisons: { refId: number; raw: string; fields: FieldComparison[] }[]
  /** 实际发出的 PARSE_REF 调用数（另计，不进 328 / 492） */
  parseRefCalls: number
  /** 送 PARSE_REF 的条数（≤ PARSE_REF_LIMIT） */
  attempted: number
  /** 触顶（脏题录数 > PARSE_REF_LIMIT）时为 true */
  limitHit: boolean
  warnings: string[]
}

export interface RunRefLlmOptions {
  /** 覆盖上限（测试用） */
  limit?: number
  /** 单条 PARSE_REF 的重试次数（默认 1） */
  maxRetries?: number
}

/**
 * 对脏题录逐条跑 PARSE_REF 并合并结果。
 *
 * - 只送 `isDirtyRef` 为真的条目；上限 `PARSE_REF_LIMIT`（触顶只告警，不报错）；
 * - 单条失败（返回 null）→ 记 warning，该条保持 regex 结果（不阻断）；
 * - 调用数**另计**（`parseRefCalls`），由调用方写入 `audit.json`，不进 `baseCalls`。
 */
export async function runRefLlmParse(
  llm: { chatJson: unknown },
  entries: readonly RefEntry[],
  parseOne: (raw: string) => Promise<{ value: RefFields | null; calls: number; warning: string | null }>,
  opts: RunRefLlmOptions = {},
): Promise<RefLlmAudit> {
  void llm
  const limit = typeof opts.limit === 'number' && opts.limit >= 0 ? Math.floor(opts.limit) : PARSE_REF_LIMIT
  const warnings: string[] = []
  const comparisons: RefLlmAudit['comparisons'] = []
  const out: RefEntry[] = entries.map((e) => ({ ...e }))
  const dirtyIdx = out.map((e, i) => (isDirtyRef(e) ? i : -1)).filter((i) => i >= 0)
  const limitHit = dirtyIdx.length > limit
  const todo = limitHit ? dirtyIdx.slice(0, limit) : dirtyIdx
  if (limitHit) {
    warnings.push(`脏题录 ${dirtyIdx.length} 条超过 PARSE_REF 上限 ${limit}：只送前 ${limit} 条，其余保持程序解析结果（记为待人工核对）`)
  }
  let parseRefCalls = 0
  for (const i of todo) {
    const e = out[i]!
    const r = await parseOne(e.raw)
    parseRefCalls += Math.max(0, r.calls)
    if (r.warning) warnings.push(`题录 [${e.id}] PARSE_REF：${r.warning}`)
    if (!r.value) continue
    const fields = compareRefFields(e, r.value)
    out[i] = mergeLlmRefFields(e, r.value, fields)
    comparisons.push({ refId: e.id, raw: e.raw, fields })
  }
  return { entries: out, comparisons, parseRefCalls, attempted: todo.length, limitHit, warnings }
}

/**
 * 由比对结果产出 MechFinding（ruleTag `ref_llm` → fuse 归 B 类 confirm / pending / suspected / MAJOR）。
 *
 * 每条送过 PARSE_REF 的题录出 1 条：锚点 = 该题录在 reference 块里的区间；
 * `detail` 带 `provenance: 'llm'` + `fieldsProvenance` + `fieldComparisons` + `mismatches`（fuse 的 isLlmRefFinding 读这些）。
 * **不是**格式判定——只是「该题录字段含模型抽取结果，须编辑逐条确认」。
 */
export function buildRefLlmFindings(
  bm: { blocks: readonly { blockId: string; text: string }[] },
  entries: readonly RefEntry[],
  comparisons: RefLlmAudit['comparisons'],
): MechFinding[] {
  const findings: MechFinding[] = []
  const blockText = new Map(bm.blocks.map((b) => [b.blockId, b.text]))
  for (const c of comparisons) {
    const e = entries.find((x) => x.id === c.refId)
    if (!e || !e.blockId) continue
    const text = blockText.get(e.blockId)
    if (typeof text !== 'string') continue
    // 锚点（rev-dr D-8）：`parseRefEntry` 会把题录原文做空白归一化（多空格 / 换行 → 单空格），
    // 所以 `e.raw` 未必逐字等于块文本。优先用**原区间**（charStart/charEnd）并校验 `old` 非空；
    // 区间不可用时退回块内 `indexOf(raw)`；两者都对不上才跳过（不猜位置）。
    let start = -1
    let end = -1
    if (typeof e.charStart === 'number' && typeof e.charEnd === 'number' && e.charStart >= 0 && e.charEnd > e.charStart && e.charEnd <= text.length) {
      const slice = text.slice(e.charStart, e.charEnd)
      // 原区间必须「归一化后等于 raw」（容忍空白差异），否则不用
      if (slice.replace(/\s+/g, ' ') === e.raw.replace(/\s+/g, ' ')) { start = e.charStart; end = e.charEnd }
    }
    if (start < 0) {
      const at = text.indexOf(e.raw)
      if (at >= 0) { start = at; end = at + e.raw.length }
    }
    if (start < 0 || end > text.length || end <= start) continue
    const old = text.slice(start, end)
    if (old.replace(/\s+/g, ' ') !== e.raw.replace(/\s+/g, ' ')) continue // 归一化后仍对不上 → 不出 finding
    const mismatches = c.fields.filter((f) => !f.match)
    const llmFields = c.fields.filter((f) => f.source === 'llm').map((f) => f.fieldKey)
    if (llmFields.length === 0) continue // 模型没补上任何字段 → 无需编辑确认，不出 finding
    const message =
      `题录 [${e.id}] 字段含模型抽取结果（${llmFields.join('、')}），须编辑逐条确认后采用` +
      (mismatches.length > 0 ? `；另有 ${mismatches.length} 处两条解析路径不一致（${mismatches.map((m) => m.fieldKey).join('、')}）` : '')
    findings.push(
      mkFinding({
        checkerId: 'refs',
        ruleId: 'C-REF-LLM',
        ruleTag: 'ref_llm',
        blockId: e.blockId,
        charStart: start,
        charEnd: end,
        old,
        message,
        category: 'citation',
        severity: 'MAJOR',
        triage: 'suspected',
        confidence: 'single_pass',
        detail: {
          provenance: 'llm',
          fieldsProvenance: e.fieldsProvenance ?? {},
          fieldComparisons: c.fields,
          mismatches: mismatches.map((m) => m.fieldKey),
          refId: e.id,
        },
      }),
    )
  }
  return findings
}
