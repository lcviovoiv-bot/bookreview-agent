/**
 * src/stem/ocr-sidecar.ts —— 只读公式 OCR 侧车 JSON 接口（v2.0 §3.8 轨道 B）。
 *
 * 严格只读：只用 `node:fs` 读取本地 JSON 文件，不联网、不启动进程、不内置 OCR 引擎。
 * 侧车由外部（本地 ONNX / Helium / 人工后处理）产生；本模块加载、校验、归一并给出候选来源。
 * 低于 0.85 的候选一律仅作 `risk`，禁止升级为 BLOCKER/CRITICAL（方案 §3.8 护栏②）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { BrError } from '../util/errors.ts'
import type { FormulaLocation } from './symbol-ledger.ts'
import { formulaRegistryItemFromOcr } from './symbol-ledger.ts'

export const OCR_CONFIDENCE_FLOOR = 0.85
export const OCR_SIDECAR_FORMAT = 'bookreview/formula-ocr-sidecar/1'

export interface FormulaOcrCandidate {
  latex: string
  confidence: number
  source?: string
  /** 可选的原图/页面引用（仅作审计展示，不读取）。 */
  imageRef?: string
  /** 额外的只读元数据（调用方可用于披露）。 */
  meta?: Readonly<Record<string, unknown>>
}

export interface FormulaOcrSidecarEntry {
  blockId: string
  chapterId?: string
  /** OCR 候选（按置信度升序/降序均可；读取后按 confidence 降序稳定排序）。 */
  candidates: FormulaOcrCandidate[]
  /** 可选：外部已确认的候选；有则优先于最高置信度候选。 */
  chosen?: FormulaOcrCandidate
  /** 该公式所在块原文区间（可选，供 review.json 锚点）。 */
  charStart?: number
  charEnd?: number
  /** 公式原文/图像替代文本（可选）。 */
  quote?: string
}

export interface FormulaOcrSidecar {
  format: typeof OCR_SIDECAR_FORMAT
  /** sidecar 版本（字符串，可空）。 */
  version?: string
  /** ASCII 源标识；拒绝 http/https 与绝对路径式的 `source`，因为只读接口不执行调用。 */
  engine?: string
  /** 候选表：键为 BookBlock 的 blockId。 */
  formulas: Record<string, FormulaOcrSidecarEntry>
}

export interface LoadedOcrSidecar {
  path: string
  format: typeof OCR_SIDECAR_FORMAT
  version?: string
  engine?: string
  /** 按 blockId 排序的只读条目。 */
  entries: FormulaOcrSidecarEntry[]
  /** blockId → 条目（只读 Map，不要 mutate）。 */
  byBlockId: ReadonlyMap<string, FormulaOcrSidecarEntry>
  /** 载入时发现的格式问题（不抛错，供披露/审计）。 */
  warnings: string[]
}

export interface OcrCandidateLookup {
  blockId: string
  latex: string
  confidence: number
  source: string
  /** 低置信候选只进 risk，禁升 BLOCKER/CRITICAL。 */
  riskOnly: boolean
  chapterId?: string
  location: FormulaLocation
}

export interface OcrSidecarDisclosure {
  enabled: boolean
  path?: string
  engine?: string
  entries: number
  lowConfidence: number
  warnings: string[]
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function isSafeEngine(s: unknown): boolean {
  if (typeof s !== 'string' || !s.trim()) return false
  return !/^(?:https?:|file:|\/|\\\\)/i.test(s.trim())
}

function normalizeCandidate(raw: unknown, blockId: string, index: number, warnings: string[]): FormulaOcrCandidate | null {
  if (!isPlainObject(raw)) {
    warnings.push(`${blockId} 候选 #${index} 不是对象，已忽略`)
    return null
  }
  if (typeof raw.latex !== 'string' || !raw.latex.trim()) {
    warnings.push(`${blockId} 候选 #${index} 缺少 latex，已忽略`)
    return null
  }
  const confidence = raw.confidence
  if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    warnings.push(`${blockId} 候选 #${index} confidence 不在 [0,1]，已忽略`)
    return null
  }
  const source = typeof raw.source === 'string' && raw.source.trim() ? raw.source.trim() : 'sidecar'
  const out: FormulaOcrCandidate = { latex: raw.latex, confidence, source }
  if (typeof raw.imageRef === 'string' && raw.imageRef.trim()) out.imageRef = raw.imageRef.trim()
  if (isPlainObject(raw.meta)) out.meta = raw.meta
  return out
}

/** 从磁盘只读加载 sidecar JSON；文件不存在返回 null，格式错误抛 BrError（不静默吞掉 OCR 结果）。 */
export function loadOcrSidecar(path: string): LoadedOcrSidecar | null {
  if (typeof path !== 'string' || !path.trim()) throw new BrError('E_STEM_OCR_PATH', 'sidecar 路径不能为空')
  if (!existsSync(path)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (e) {
    throw new BrError('E_STEM_OCR_JSON', `sidecar JSON 解析失败：${e instanceof Error ? e.message : String(e)}`)
  }
  if (!isPlainObject(parsed)) throw new BrError('E_STEM_OCR_FORMAT', 'sidecar 顶层必须是对象')
  if (parsed.format !== OCR_SIDECAR_FORMAT) {
    throw new BrError('E_STEM_OCR_FORMAT', `sidecar format 必须是 ${OCR_SIDECAR_FORMAT}`)
  }
  if (!isPlainObject(parsed.formulas)) throw new BrError('E_STEM_OCR_FORMAT', 'sidecar.formulas 必须是对象')

  const warnings: string[] = []
  const entries: FormulaOcrSidecarEntry[] = []
  for (const [key, value] of Object.entries(parsed.formulas)) {
    if (!isPlainObject(value)) {
      warnings.push(`${key} 条目不是对象，已忽略`)
      continue
    }
    const blockId = typeof value.blockId === 'string' && value.blockId.trim() ? value.blockId.trim() : key
    if (!blockId) {
      warnings.push(`${key} 缺少 blockId，已忽略`)
      continue
    }
    const rawCandidates = Array.isArray(value.candidates) ? value.candidates : []
    const candidates = rawCandidates.map((c, i) => normalizeCandidate(c, blockId, i, warnings))
      .filter((c): c is FormulaOcrCandidate => c !== null)
      .sort((a, b) => b.confidence - a.confidence || a.latex.localeCompare(b.latex))
    const chosen = value.chosen ? normalizeCandidate(value.chosen, blockId, -1, warnings) : undefined
    if (!candidates.length && !chosen) {
      warnings.push(`${blockId} 没有可用候选，已忽略`)
      continue
    }
    const entry: FormulaOcrSidecarEntry = { blockId, candidates }
    if (chosen) entry.chosen = chosen
    if (typeof value.chapterId === 'string' && value.chapterId) entry.chapterId = value.chapterId
    if (typeof value.charStart === 'number' && Number.isFinite(value.charStart)) entry.charStart = value.charStart
    if (typeof value.charEnd === 'number' && Number.isFinite(value.charEnd)) entry.charEnd = value.charEnd
    if (typeof value.quote === 'string' && value.quote) entry.quote = value.quote
    entries.push(entry)
  }
  entries.sort((a, b) => a.blockId.localeCompare(b.blockId))
  const byBlockId = new Map(entries.map((e) => [e.blockId, e]))
  const engine = typeof parsed.engine === 'string' && isSafeEngine(parsed.engine) ? parsed.engine.trim() : undefined
  if (typeof parsed.engine === 'string' && !engine) warnings.push('sidecar.engine 含 URL/绝对路径，已按未标注处理')
  const version = typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : undefined
  return { path, format: OCR_SIDECAR_FORMAT, version, engine, entries, byBlockId, warnings }
}

/** 取某块的最高置信候选；未命中返回 null。仅返回一个来源，不做猜测。 */
export function lookupOcrCandidate(sidecar: LoadedOcrSidecar | null, blockId: string): OcrCandidateLookup | null {
  if (!sidecar) return null
  const entry = sidecar.byBlockId.get(blockId)
  if (!entry) return null
  const chosen = entry.chosen ?? entry.candidates[0]
  if (!chosen) return null
  const location: FormulaLocation = {
    blockId,
    chapterId: entry.chapterId ?? '',
    charStart: entry.charStart,
    charEnd: entry.charEnd,
    quote: entry.quote,
  }
  return {
    blockId,
    latex: chosen.latex,
    confidence: chosen.confidence,
    source: chosen.source ?? 'sidecar',
    riskOnly: chosen.confidence < OCR_CONFIDENCE_FLOOR,
    chapterId: entry.chapterId,
    location,
  }
}

/** 列出所有低置信候选（方案 §3.8 护栏②：仅供 risk 披露）。 */
export function lowConfidenceCandidates(sidecar: LoadedOcrSidecar | null): OcrCandidateLookup[] {
  if (!sidecar) return []
  return sidecar.entries.map((e) => lookupOcrCandidate(sidecar, e.blockId)!).filter((r) => r && r.riskOnly)
}

/** 转换为符号台账可用的公式登记项（只做格式归一，不执行 OCR）。 */
export function toFormulaRegistryItem(sidecar: LoadedOcrSidecar | null, blockId: string) {
  const hit = lookupOcrCandidate(sidecar, blockId)
  if (!hit) return null
  if (!hit.location.chapterId) throw new BrError('E_STEM_OCR_CHAPTER', `sidecar 条目 ${blockId} 缺少 chapterId，无法入符号台账`)
  return formulaRegistryItemFromOcr({
    formulaId: blockId,
    candidates: [{ latex: hit.latex, confidence: hit.confidence, source: hit.source }],
    location: hit.location,
    chosen: { latex: hit.latex, confidence: hit.confidence, source: hit.source },
  })
}

/** 报告披露用的摘要（sidecar 未配置为 null 时表示“未启用”）。 */
export function ocrSidecarDisclosure(sidecar: LoadedOcrSidecar | null): OcrSidecarDisclosure {
  if (!sidecar) return { enabled: false, entries: 0, lowConfidence: 0, warnings: [] }
  return {
    enabled: true,
    path: sidecar.path,
    engine: sidecar.engine,
    entries: sidecar.entries.length,
    lowConfidence: lowConfidenceCandidates(sidecar).length,
    warnings: [...sidecar.warnings],
  }
}

/** 只读入口的显式别名。 */
export const readOcrSidecar = loadOcrSidecar
