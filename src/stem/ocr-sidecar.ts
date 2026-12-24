/**
 * src/stem/ocr-sidecar.ts —— 只读公式 OCR 侧车 JSON 接口（v2.0 §3.8 轨道 B）。
 *
 * 严格只读：只用 `node:fs` 读取本地 JSON 文件，不联网、不启动进程、不内置 OCR 引擎。
 * 侧车由外部（本地 ONNX / Helium / 人工后处理）产生；本模块加载、校验、归一并给出候选来源。
 * 低于 0.85 的候选一律仅作 `risk`，禁止升级为 BLOCKER/CRITICAL（方案 §3.8 护栏②）。
 *
 * v2.0 §3.8 轨道 B 回环协议（M-12）：侧车也可经**回环 HTTP** 按需调用——
 *   FORMULA_OCR_URL=http://127.0.0.1:xxxx
 * 仅允许 loopback（127.0.0.1 / ::1 / localhost）、仅 http、**绝不外联**（外域 / https / 其它主机一律拒绝且不发起请求）。
 * 侧车未启（连接被拒 / 超时 / 非 2xx / 格式不符）→ 自动降级跳过并返回 `degraded:true` + `reason` 供报告披露；
 * 本模块永不抛错（降级路径），也永不读取响应以外的副作用。
 */
import { existsSync, readFileSync } from 'node:fs'
import { BrError } from '../util/errors.ts'
import type { FormulaLocation } from './symbol-ledger.ts'
import { formulaRegistryItemFromOcr } from './symbol-ledger.ts'
import { cmpStr } from '../util/text.ts'

export const OCR_CONFIDENCE_FLOOR = 0.85
export const OCR_SIDECAR_FORMAT = 'bookreview/formula-ocr-sidecar/1'
/** 回环 HTTP 侧车协议版本（请求体 format）。 */
export const OCR_HTTP_REQUEST_FORMAT = 'bookreview/formula-ocr-request/1'
/** 环境变量名：`FORMULA_OCR_URL=http://127.0.0.1:xxxx`（仅回环）。 */
export const OCR_URL_ENV = 'FORMULA_OCR_URL'
/** 回环 HTTP 侧车的默认超时（毫秒）。 */
export const OCR_HTTP_DEFAULT_TIMEOUT_MS = 2000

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
  /** v2.0 §3.8 轨道 B：回环 HTTP 侧车（FORMULA_OCR_URL）披露 */
  mode?: 'file' | 'http'
  /** 仅 mode='http' 时给出：已经过回环校验的 URL */
  url?: string
  /** 侧车未启 / 不可用 → 自动降级跳过（报告须披露） */
  degraded?: boolean
  /** 降级原因（人读；未降级时省略） */
  reason?: string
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
  return normalizeOcrSidecar(parsed, path)
}

/** 把 sidecar JSON（已解析）归一为 LoadedOcrSidecar；格式错误抛 BrError（文件与 HTTP 两条轨道共用）。 */
export function normalizeOcrSidecar(parsed: unknown, label: string): LoadedOcrSidecar {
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
      .sort((a, b) => b.confidence - a.confidence || cmpStr(a.latex, b.latex))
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
  entries.sort((a, b) => cmpStr(a.blockId, b.blockId))
  const byBlockId = new Map(entries.map((e) => [e.blockId, e]))
  const engine = typeof parsed.engine === 'string' && isSafeEngine(parsed.engine) ? parsed.engine.trim() : undefined
  if (typeof parsed.engine === 'string' && !engine) warnings.push('sidecar.engine 含 URL/绝对路径，已按未标注处理')
  const version = typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : undefined
  return { path: label, format: OCR_SIDECAR_FORMAT, version, engine, entries, byBlockId, warnings }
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

/** 报告披露用的摘要（sidecar 未配置为 null 时表示"未启用"）。 */
export function ocrSidecarDisclosure(sidecar: LoadedOcrSidecar | null): OcrSidecarDisclosure {
  if (!sidecar) return { enabled: false, entries: 0, lowConfidence: 0, warnings: [] }
  return {
    enabled: true,
    mode: sidecar.path.startsWith('http') ? 'http' : 'file',
    path: sidecar.path,
    engine: sidecar.engine,
    entries: sidecar.entries.length,
    lowConfidence: lowConfidenceCandidates(sidecar).length,
    warnings: [...sidecar.warnings],
  }
}

/** 只读入口的显式别名。 */
export const readOcrSidecar = loadOcrSidecar

// ------------------------------------------------------------------ v2.0 §3.8 轨道 B：回环 HTTP 侧车协议（M-12）

export interface LoopbackUrlCheck {
  ok: boolean
  /** 规范化后的 URL（仅 ok 时给出） */
  url?: string
  reason?: string
}

/**
 * 校验 `FORMULA_OCR_URL`：**只允许** http://127.0.0.1:PORT / http://[::1]:PORT / http://localhost:PORT（回环）。
 * 外域主机、非 http 协议（https / file / data…）、URL 内嵌用户名密码、非 URL 字符串 → 一律拒绝（不发起任何请求）。
 */
export function checkLoopbackOcrUrl(raw: unknown): LoopbackUrlCheck {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, reason: `${OCR_URL_ENV} 为空或不是字符串` }
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    return { ok: false, reason: `${OCR_URL_ENV} 不是合法 URL：${raw.trim()}` }
  }
  if (u.protocol !== 'http:') return { ok: false, reason: `仅允许 http 回环（拒绝 ${u.protocol}）：${raw.trim()}` }
  const host = u.hostname.toLowerCase()
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1'
  if (!loopback) return { ok: false, reason: `仅允许回环主机 127.0.0.1 / ::1 / localhost（拒绝 ${host}）` }
  if (u.username || u.password) return { ok: false, reason: 'URL 不得内嵌用户名 / 密码' }
  if (u.protocol === 'http:' && !u.port) return { ok: false, reason: `回环 HTTP 侧车必须显式给出端口（如 http://127.0.0.1:8080）` }
  // 去掉 hash；保留 path + query（侧车端点可自选，默认 /formula-ocr）
  u.hash = ''
  const pathname = u.pathname === '' || u.pathname === '/' ? '/formula-ocr' : u.pathname
  return { ok: true, url: `${u.protocol}//${u.host}${pathname}${u.search}` }
}

export interface OcrHttpFetchResult {
  /** 侧车是否可用并返回了合法 sidecar（false → 自动降级跳过） */
  ok: boolean
  /** 成功时：归一后的 sidecar（path 为回环 URL） */
  sidecar?: LoadedOcrSidecar
  /** 失败 / 降级原因（人读，供报告披露） */
  reason?: string
  /** 是否发生了降级（未配置 / 不可用 / 超时 / 非 2xx / 格式不符） */
  degraded: boolean
  /** 已通过回环校验的 URL（仅校验通过时） */
  url?: string
}

/**
 * 轨道 B：按需调用**本机回环**公式 OCR 侧车（`FORMULA_OCR_URL=http://127.0.0.1:xxxx`）。
 *
 * 请求：`POST <url>`，JSON body `{ format: 'bookreview/formula-ocr-request/1', blockIds, chapterId?, quote?, imageRef? }`
 * 响应：`200` + `bookreview/formula-ocr-sidecar/1` JSON（与 `loadOcrSidecar` 同一格式）。
 *
 * 安全：只在 `checkLoopbackOcrUrl` 通过后才 `fetch`（仅回环，绝不外联）；`redirect:'error'` 防回环跳转；
 * 超时默认 2000ms（AbortController）。任何失败（未配置 / 连接被拒 / 超时 / 非 2xx / JSON 坏 / 格式不符）
 * **不抛错**，返回 `{ ok:false, degraded:true, reason }` —— 调用方自动降级跳过并在报告披露。
 */
export async function fetchOcrSidecarViaHttp(
  urlOrEnv: string | undefined,
  opts: {
    blockIds?: string[]
    chapterId?: string
    quote?: string
    imageRef?: string
    timeoutMs?: number
    /** 测试注入：默认用全局 fetch（Node 24 内置） */
    fetchImpl?: typeof fetch
  } = {},
): Promise<OcrHttpFetchResult> {
  const check = checkLoopbackOcrUrl(urlOrEnv)
  if (!check.ok) return { ok: false, degraded: true, reason: `OCR 侧车未启用（${check.reason ?? 'URL 非法'}）` }
  const url = check.url!
  const timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? Math.floor(opts.timeoutMs) : OCR_HTTP_DEFAULT_TIMEOUT_MS
  const doFetch = opts.fetchImpl ?? fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const body = JSON.stringify({
      format: OCR_HTTP_REQUEST_FORMAT,
      blockIds: Array.isArray(opts.blockIds) ? opts.blockIds : [],
      ...(opts.chapterId ? { chapterId: opts.chapterId } : {}),
      ...(opts.quote ? { quote: opts.quote } : {}),
      ...(opts.imageRef ? { imageRef: opts.imageRef } : {}),
    })
    const res = await doFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      signal: controller.signal,
      redirect: 'error',
    })
    if (!res || !res.ok) {
      return { ok: false, degraded: true, reason: `OCR 侧车返回非 2xx（${res ? res.status : '无响应'}）已降级跳过`, url }
    }
    let parsed: unknown
    try {
      parsed = await res.json()
    } catch {
      return { ok: false, degraded: true, reason: 'OCR 侧车响应不是合法 JSON，已降级跳过', url }
    }
    try {
      const sidecar = normalizeOcrSidecar(parsed, url)
      return { ok: true, sidecar, degraded: false, url }
    } catch (e) {
      return { ok: false, degraded: true, reason: `OCR 侧车响应格式不符：${e instanceof Error ? e.message : String(e)}`, url }
    }
  } catch (e) {
    const aborted = e instanceof Error && (e.name === 'AbortError' || /abort/i.test(e.message))
    return {
      ok: false,
      degraded: true,
      reason: aborted ? `OCR 侧车超时（${timeoutMs}ms）已降级跳过` : `OCR 侧车不可用已降级跳过（${e instanceof Error ? e.message : String(e)}）`,
      url,
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 轨道 B 统一入口：按 `FORMULA_OCR_URL`（显式传入或 `process.env.FORMULA_OCR_URL`）调用回环侧车；
 * 未配置 / 不可用 → 返回 null 且 `disclosure.degraded = true`（报告须披露「公式 OCR 侧车未启用，已降级跳过」）。
 * **零外联**：非回环 URL 永不发起请求。
 */
export async function loadOcrSidecarViaHttp(
  opts: {
    url?: string
    blockIds?: string[]
    chapterId?: string
    quote?: string
    imageRef?: string
    timeoutMs?: number
    fetchImpl?: typeof fetch
  } = {},
): Promise<{ sidecar: LoadedOcrSidecar | null; disclosure: OcrSidecarDisclosure; reason?: string }> {
  const raw = opts.url ?? (typeof process !== 'undefined' ? process.env?.[OCR_URL_ENV] : undefined)
  const r = await fetchOcrSidecarViaHttp(raw, opts)
  if (r.ok && r.sidecar) {
    const disclosure: OcrSidecarDisclosure = { ...ocrSidecarDisclosure(r.sidecar), mode: 'http', url: r.url, degraded: false }
    return { sidecar: r.sidecar, disclosure }
  }
  return {
    sidecar: null,
    disclosure: { enabled: false, entries: 0, lowConfidence: 0, warnings: [], mode: 'http', ...(r.url ? { url: r.url } : {}), degraded: true, reason: r.reason },
    ...(r.reason ? { reason: r.reason } : {}),
  }
}
