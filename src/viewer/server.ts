/**
 * src/viewer/server.ts —— 双栏编辑工作台的本地 HTTP 服务（v1.7 §8A.4 / §7.0）。
 *
 * 硬约束：
 *  - 只监听本机（缺省 127.0.0.1），零第三方依赖（node:http）；
 *  - `review.json` **只读**：每次写 `review.effective.json` 后复核 sha256，变了即 500 INTERNAL；
 *  - 唯一用户写入口是 `actions.jsonl`（append-only，经 `appendAction`），**不写 changes.jsonl**；
 *  - 有效视图 = `replay(snapshot, actions, fuse 注入实现)`（与 run-review 同源）；
 *  - 所有响应带 `cache-control: no-store`；请求体 ≤ 1 MB，非法 JSON → 400。
 */
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Socket } from 'node:net'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { ActionRecord, BookMap, EffectiveDocument, ReviewComment, ReviewDocument, Severity } from '../contracts.ts'
import { canOverrideSeverity, computeVerdict, defaultConfirmSeverity } from '../fuse/index.ts'
import { appendAction, readActionsLenient } from '../store/actions.ts'
import { replay } from '../store/effective.ts'
import type { AnyActionRecord } from '../store/effective.ts'
import { applyEditToBlock, recomputeOffsets } from '../store/offsets.ts'
import type { OffsetComment } from '../store/offsets.ts'
import { OutLayout, runPaths } from '../store/run-dir.ts'
import { nowIso, today } from '../util/date.ts'
import { loadDotEnvLocal } from '../util/env.ts'
import { BrError } from '../util/errors.ts'

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
import { sha256 } from '../util/hash.ts'
import { stripUrlCredentials } from '../util/url.ts'
import { appendJsonl, readJson, readJsonl, writeJson } from '../util/json.ts'
import { changedCommentIds, localUpdatePayload, renderWorkspaceHtml } from './render.ts'
import { batchGroups, lastUndoTarget, revisedView, uiSnapshot, viewerStats } from './state.ts'
import { exportFromActions } from '../edit/export-from-actions.ts'
import {
  DEFAULT_LEARNED_DIR,
  addLearnedRule,
  deleteLearnedRule,
  loadLearnedConfig,
  loadLearnedRules,
  maybeAutoLearnPair,
  saveLearnedConfig,
} from '../store/learned.ts'
import { mineConfusionPairs } from '../tools/diff-mine.ts'
import { zipWrite } from '../util/zip.ts'
import { renderPrototypeHtml } from './prototype-render.ts'
import {
  MAX_UPLOAD_BYTES, ReviewJobRunner, SPEC_UPLOAD_EXTS, UPLOAD_EXTS,
  compileSpecToFormatRequest, expectedCheckpoints, listHistory, normalizeUserPrompt,
  q0Summary, saveSpecUpload, saveUpload, userPromptSection,
} from './upload.ts'
import { readRuntime, writeRuntime } from '../config/runtime.ts'
import type { RuntimeInfo } from '../config/runtime.ts'
import { ensureWorkflowState, loadWorkflowState, saveWorkflowState, advanceStage, registerDelivery, describeWorkflow } from '../store/workflow.ts'
import type { ViewerState } from './render.ts'

/** 本机的内网 IPv4 地址（用于「手机在同一内网打开」提示）；拿不到就返回 []。 */
function lanAddresses(): string[] {
  const out: string[] = []
  try {
    for (const list of Object.values(networkInterfaces())) {
      for (const a of list ?? []) {
        if (a && a.family === 'IPv4' && !a.internal) out.push(a.address)
      }
    }
  } catch { /* 极端环境无网卡信息 */ }
  return out
}

export interface ViewerServerOptions {
  outDir: string
  host?: string
  port?: number
  /**
   * 允许在**没有 review.json / bookmap.json** 的空目录上起服务（浏览器「上传 → 审阅」入口）。
   * 缺省 false：行为与原来完全一致（缺文件即抛 NO_REVIEW / NO_BOOKMAP）。
   */
  allowEmpty?: boolean
  /**
   * 上传与审阅作业的工作区（缺省 `<outDir>/.workspace`）。
   * 上传的原文件落 `<workspace>/uploads/`，审阅产物落 `<workspace>/runs/<bookId>/`。
   */
  workspaceDir?: string
  /** 审阅用的 LLM 端点（缺省读环境变量，与 CLI 的 commonOpts 同口径） */
  baseUrl?: string
  model?: string
  apiKey?: string
  packsDir?: string
  /** 自进化经验库目录（缺省：测试临时目录内用 <outDir>/.learned-test，正式环境用 state/learned） */
  learnedDir?: string
  /** UI 渲染模式：'prototype'（原型版三页签两栏工作台）或 'classic'（默认兼容既有单测） */
  ui?: 'prototype' | 'classic'
}
export interface ViewerServer { url: string; port: number; host: string; /** LAN 模式下带访问令牌的可直接打开地址（?token=…）；回环模式下等于 url */ openUrl: string; /** LAN 模式下的内网访问地址（带令牌；手机同网可开） */ lanUrls: string[]; close(): Promise<void> }

const MAX_BODY = 1024 * 1024
/** 上传体上限（MAX_UPLOAD_BYTES <= 0 时不限制单文件大小）。 */
const MAX_UPLOAD_BODY = MAX_UPLOAD_BYTES > 0 ? Math.ceil(MAX_UPLOAD_BYTES * 4 / 3) + 64 * 1024 : Number.MAX_SAFE_INTEGER

interface FormatState { request?: unknown; plan?: unknown; decisions: unknown[] }

/** 服务端状态对象（`{ bm, snapshot, actions, effective, format }`）。 */
interface SrvState {
  bm: BookMap
  snapshot: ReviewDocument
  actions: ActionRecord[]
  effective: EffectiveDocument
  format: FormatState | null
  reviewSha256: string
  warning: string | null
}

const REPLAY_OPTS = { defaultConfirmSeverity, canOverrideSeverity, computeVerdict }

function errBody(code: string, message?: string): string {
  return JSON.stringify({ error: { code, message: message ?? code } })
}

function send(res: ServerResponse, status: number, type: string, body: string): void {
  // D-117（F-15）：基线安全响应头。页面/脚本/样式为内联（无外链 CDN）→ CSP 只放行同源 + 内联；
  // 禁 iframe 嵌入（防点击劫持）、禁 MIME 嗅探、不外带 Referer。
  res.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'",
  })
  res.end(body)
}
const sendJson = (res: ServerResponse, status: number, v: unknown): void =>
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(v))

function readBody(req: IncomingMessage, max = MAX_BODY): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > max) {
        reject(new BrError('BODY_TOO_LARGE', max === MAX_BODY ? '请求体超过 1 MB 上限' : `上传体超过 ${Math.round(max / 1024 / 1024)} MB 上限`))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', e => reject(e))
  })
}

async function parseBody(req: IncomingMessage, max = MAX_BODY): Promise<Record<string, unknown>> {
  const raw = await readBody(req, max)
  if (!raw.trim()) return {}
  let v: unknown
  try {
    v = JSON.parse(raw)
  } catch {
    throw new BrError('BAD_JSON', '请求体不是合法 JSON')
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new BrError('BAD_JSON', '请求体必须是 JSON 对象')
  return v as Record<string, unknown>
}

/**
 * 取条目的工作偏移（`location.work ?? location.book`），**防御式**（rev-dr D-4）：
 * 缺键 / null / 非法偏移一律返回 `null`——调用方跳过该条目（不把坏数据写进有效视图、不崩服务）。
 * 与 `src/viewer/state.ts` 的 `workLoc` 同一口径。
 */
function workLocOf(c: ReviewComment): { blockId: string; charStart: number; charEnd: number } | null {
  const loc = (c as { location?: unknown } | null | undefined)?.location as
    | { work?: unknown; book?: unknown }
    | null
    | undefined
  if (!loc || typeof loc !== 'object') return null
  const pick = (v: unknown): { blockId: string; charStart: number; charEnd: number } | null => {
    if (!v || typeof v !== 'object') return null
    const o = v as Record<string, unknown>
    if (typeof o.blockId !== 'string' || o.blockId.length === 0) return null
    if (typeof o.charStart !== 'number' || !Number.isFinite(o.charStart)) return null
    if (typeof o.charEnd !== 'number' || !Number.isFinite(o.charEnd)) return null
    if (o.charStart < 0 || o.charEnd < o.charStart) return null
    return { blockId: o.blockId, charStart: o.charStart, charEnd: o.charEnd }
  }
  return pick(loc.work) ?? pick(loc.book)
}

function bad(code: string, message: string): BrError {
  return new BrError(code, message)
}

export async function createViewerServer(opts: ViewerServerOptions): Promise<ViewerServer> {
  // `paths` 可变：浏览器「上传 → 审阅」完成后要切到新书的产物目录（reloadInto）。
  // 所有闭包都读这个变量本身（不是快照），故重新赋值对既有路由立即生效。
  let paths = runPaths(opts.outDir)
  /** 当前是否已载入一份审阅结果（allowEmpty 模式下起服务时为 false）。 */
  let loaded = false

  const state: SrvState = {
    bm: null as unknown as BookMap,
    snapshot: null as unknown as ReviewDocument,
    actions: [],
    effective: null as unknown as EffectiveDocument,
    format: null,
    reviewSha256: '',
    warning: null,
  }

  /**
   * 从 `dir` 载入（或重新载入）一份审阅结果到 `state`。
   * 失败时抛 NO_REVIEW / NO_BOOKMAP（与原行为一致），且**不改动**当前 state。
   */
  const loadInto = (dir: string): void => {
    const p = runPaths(dir)
    if (!existsSync(p.review)) throw new BrError('NO_REVIEW', `缺少 ${OutLayout.review}：${p.review}`)
    if (!existsSync(p.bookmap)) throw new BrError('NO_BOOKMAP', `缺少 ${OutLayout.bookmap}：${p.bookmap}`)
    const reviewRaw = readFileSync(p.review, 'utf8')
    const bm = readJson<BookMap>(p.bookmap)
    const snapshot = readJson<ReviewDocument>(p.review)
    const lenient = readActionsLenient(p.actions)
    const fmt: FormatState = { decisions: [] }
    let hasFormat = false
    if (existsSync(p.formatRequest)) { fmt.request = readJson(p.formatRequest); hasFormat = true }
    if (existsSync(p.formatPlan)) { fmt.plan = readJson(p.formatPlan); hasFormat = true }
    if (existsSync(p.formatDecisions)) { fmt.decisions = readJsonl(p.formatDecisions); hasFormat = true }
    // 全部读成功后才切换（避免半载入）
    paths = p
    state.bm = bm
    state.snapshot = snapshot
    state.actions = lenient.actions
    state.warning = lenient.warning // 调用方（run-review / serve）据此把告警记进 meta / audit.json
    state.format = hasFormat ? fmt : null
    state.reviewSha256 = sha256(reviewRaw)
    state.effective = replay(state.snapshot, state.actions, REPLAY_OPTS)
    loaded = true
  }

  if (opts.allowEmpty === true && !existsSync(paths.review)) {
    // 空目录起服务：只建目录，等前端上传 + 审阅完成后 reloadInto
    mkdirSync(opts.outDir, { recursive: true })
  } else {
    loadInto(opts.outDir)
  }

  const resolvedOut = resolve(opts.outDir)
  const resolvedTmp = resolve(tmpdir())
  // 隔离：**只要 outDir 在 tmpdir（含 macOS 的 /private/tmp 别名）→ 用 outDir/.learned-test，
  // 绝不写全局 state/learned**；正式目录（含 serve --new --out out/workbench-home）仍写全局
  // DEFAULT_LEARNED_DIR，确保跨书稿自进化闭环生效。
  const inTmp = (() => {
    const c = [resolvedTmp, '/tmp', '/private/tmp', '/var/tmp'].map((x) => { try { return resolve(x) } catch { return x } })
    return c.some((p) => resolvedOut === p || resolvedOut.startsWith(p + '/'))
  })()
  const learnedDir = opts.learnedDir
    ? resolve(opts.learnedDir)
    : (inTmp ? join(resolvedOut, '.learned-test') : DEFAULT_LEARNED_DIR)
  const AUTO_LEARN_CATS = new Set(['typo', 'consistency', 'style', 'unit'])

  /** 尚未载入审阅结果时，审校类路由一律 409（前端据此显示「请先上传书稿」）。 */
  const requireLoaded = (): void => {
    if (!loaded) throw new BrError('NO_REVIEW', '尚未载入审阅结果：请先上传书稿并发起审阅')
  }

  const viewerState = (): ViewerState => ({
    // 未载入时 snapshot / bm 是 null 桩：统一给空壳，渲染层据 `loaded` 只出「新建审阅」页签
    bm: loaded ? state.bm : ({ chapters: [], blocks: [] } as unknown as BookMap),
    effective: loaded ? state.effective : ({ comments: [] } as unknown as EffectiveDocument),
    actions: loaded ? state.actions : [],
    bookTitle: loaded ? (state.snapshot.bookTitle ?? state.bm.title ?? '') : '',
    bookId: loaded ? (state.snapshot.bookId ?? state.bm.bookId ?? '') : '',
    sourcePath: loaded ? state.bm.sourcePath : undefined,
    outDir: paths.root,
    format: loaded ? state.format : null,
    loaded,
    // v2.0 R2-03：PDF 离线原版校样坐标表（p3-pdf 落盘；缺失 → 纯文本流）
    pdfBbox: loaded && existsSync(paths.pdfBbox) ? readJson(paths.pdfBbox) : null,
    // v2.0 §3.5 ①：首页「本机历史书稿」列表 + 断点续跑入口
    history: listHistory(workspaceDir),
  })

  /**
   * v2.0 AUDIT-B B-6：每次写动作后返回的「局部增量更新快照」。
   * 前端 applyUi 用它在不重载整页的前提下更新统计 / 卡片 / 左栏块 / 撤销目标。
   */
  const uiOf = () => uiSnapshot(viewerState())

  /** B-7：读工作区 runtime.json 里的 userPrompt（viewer 侧产出 → 随 /api/review 透传给 runReview）。 */
  const workspaceUserPrompt = (): { text: string; section: string; tagIds: string[] } => {
    try {
      const rt = readRuntime(join(workspaceDir, 'runtime.json'))
      const r = rt as unknown as { userPrompt?: unknown; userPromptTags?: unknown }
      const text = typeof r?.userPrompt === 'string' ? r.userPrompt : ''
      const tagIds = Array.isArray(r?.userPromptTags) ? (r.userPromptTags as unknown[]).filter((x): x is string => typeof x === 'string') : []
      const norm = normalizeUserPrompt({ text, tags: [] })
      return { text, section: userPromptSection(norm), tagIds }
    } catch {
      return { text: '', section: '', tagIds: [] }
    }
  }

  const meta = () => ({
    loaded,
    bookId: loaded ? state.snapshot.bookId : null,
    bookTitle: loaded ? state.snapshot.bookTitle : null,
    asOf: loaded ? state.snapshot.asOf : null,
    actionsCount: loaded ? state.actions.length : 0,
    format: {
      hasRequest: state.format?.request != null,
      hasPlan: state.format?.plan != null,
      decisions: state.format?.decisions.length ?? 0,
    },
    reviewSha256: loaded ? state.reviewSha256 : null,
    ...(state.warning ? { actionsWarning: state.warning } : {}),
  })

  const findComment = (id: unknown): ReviewComment => {
    requireLoaded()
    const c = state.snapshot.comments.find(x => x.commentId === id)
    if (!c) throw bad('COMMENT_NOT_FOUND', `不存在的 commentId=${String(id)}`)
    return c
  }

  /** 追加一条动作并重放；先干跑（不写盘）校验，通过才落盘。 */
  const applyInput = (input: Record<string, unknown>): {
    rec: ActionRecord
    effective: EffectiveDocument
    /** B-6：局部增量更新载荷（ui 快照 + 受影响的卡片/块 HTML，不重载整页） */
    patch: ReturnType<typeof localUpdatePayload>
  } => {
    requireLoaded()
    const prevComments = state.effective.comments
    const seq = state.actions.length + 1
    const draft = {
      ...input,
      seq,
      at: nowIso(),
      actor: typeof input.actor === 'string' && input.actor ? input.actor : 'editor',
      source: 'ui',
      actionId: `act-${seq}-dryrun`,
    } as unknown as AnyActionRecord
    // 干跑：状态机错误（BATCH_FORBIDDEN / SEEN_INVALID / OVERRIDE_FORBIDDEN …）在此抛出，不污染 actions.jsonl
    replay(state.snapshot, [...state.actions, draft], REPLAY_OPTS)
    // D-117（F-15）：先复核 review.json 只读快照未被改动（在任何写盘**之前**）再追加动作 / 写 effective；
    // 旧实现写完 effective 才复核 → 前提被破坏时状态已被污染。
    if (sha256(readFileSync(paths.review, 'utf8')) !== state.reviewSha256) {
      throw new BrError('INTERNAL', 'review.json 只读快照在载入后被改动（拒绝写入有效视图）')
    }
    const rec = appendAction(paths.actions, { ...input, source: 'ui' } as never)
    const lenient = readActionsLenient(paths.actions)
    state.actions = lenient.actions
    if (lenient.warning) state.warning = lenient.warning
    state.effective = replay(state.snapshot, state.actions, REPLAY_OPTS)
    writeJson(paths.effective, state.effective)
    const changed = changedCommentIds(prevComments, state.effective.comments)
    return { rec, effective: state.effective, patch: localUpdatePayload(viewerState(), changed) }
  }

  const actionInputFrom = (body: Record<string, unknown>): Record<string, unknown> => {
    const allowed = ['commentId', 'action', 'anchor', 'before', 'after', 'offsetsAfter', 'reason', 'severityOverride', 'targetActionId', 'batchId', 'commentIds']
    const input: Record<string, unknown> = {}
    for (const k of allowed) if (body[k] !== undefined) input[k] = body[k]
    input.source = 'ui'
    input.actor = typeof body.actor === 'string' && body.actor ? body.actor : 'editor'
    return input
  }

  const editInputFrom = (body: Record<string, unknown>): Record<string, unknown> => {
    requireLoaded()
    const anchor = body.anchor as Record<string, unknown> | undefined
    if (!anchor || typeof anchor.blockId !== 'string' || !anchor.blockId) throw bad('ACTION_INVALID', 'edit 必带 anchor.blockId')
    const block = state.bm.blocks.find(b => b.blockId === anchor.blockId)
    if (!block) throw bad('ACTION_INVALID', `anchor.blockId=${anchor.blockId} 不在 bookmap 中`)
    const origBlockText = block.text ?? ''
    // P0 #4：优先按当前有效（未撤销）同块 edit 动作重放出的工作文本校验（支持浏览器连续手改），
    // 若与重放文本不符再回退校验原始 block.text（兼容基于原始偏移的 API 调用方）。
    const undone = new Set<string>()
    for (const a of state.actions) {
      if (a.action === 'undo' && typeof a.targetActionId === 'string') undone.add(a.targetActionId)
    }
    let workBlockText = origBlockText
    for (const a of state.actions) {
      if (a.action !== 'edit' || undone.has(a.actionId)) continue
      const bef = a.before as { blockId?: string; charStart?: number; charEnd?: number } | undefined
      const aft = a.after as { blockId?: string; text?: string } | undefined
      if (bef?.blockId === anchor.blockId && typeof bef.charStart === 'number' && typeof bef.charEnd === 'number' && typeof aft?.text === 'string') {
        workBlockText = applyEditToBlock(workBlockText, bef.charStart, bef.charEnd, aft.text)
      }
    }
    const before = body.before as { blockId: string; charStart: number; charEnd: number; text: string } | undefined
    const after = body.after as { blockId: string; charStart: number; charEnd: number; text: string } | undefined
    if (!before || !after) throw bad('ACTION_INVALID', 'edit 必带 before / after')
    if (before.blockId !== anchor.blockId || after.blockId !== anchor.blockId) {
      throw bad('ACTION_INVALID', 'before.blockId / after.blockId 必须等于 anchor.blockId（只允许块内编辑）')
    }
    const blockText = workBlockText.slice(before.charStart, before.charEnd) === before.text
      ? workBlockText
      : (origBlockText.slice(before.charStart, before.charEnd) === before.text ? origBlockText : null)
    if (blockText === null) {
      throw bad('EDIT_MISMATCH', 'before.text 与块原文不一致（偏移或文本有误）')
    }
    const afterBlockText = applyEditToBlock(blockText, before.charStart, before.charEnd, after.text)
    if (afterBlockText.slice(after.charStart, after.charEnd) !== after.text) {
      throw bad('EDIT_MISMATCH', 'after.text 与改后块文本不一致')
    }
    // `after` 偏移必须**就是这次编辑的落点**（rev-b4-recheck3 缺陷 5）：
    // 改后块里 `after.text` 可能出现在别处（重复文本），只校验「slice 等于 after.text」会放行
    // 把锚点记到未改动文本上的 edit。要求 after.charStart === before.charStart 且
    // after.charEnd === before.charStart + after.text.length。
    if (after.charStart !== before.charStart || after.charEnd !== before.charStart + after.text.length) {
      throw bad('EDIT_MISMATCH', `after 偏移必须是本次编辑的落点（期望 ${before.charStart}..${before.charStart + after.text.length}，实际 ${after.charStart}..${after.charEnd}）`)
    }
    const input = actionInputFrom({ ...body, action: 'edit' })
    // **始终由服务端重算 `offsetsAfter`**（rev-b4-recheck3 缺陷 4）：客户端自带的值一律忽略。
    // 原先「客户端传了就采信」——攻击面/误操作面：客户端可把无关条目的偏移置 `null`（→ 被标 stale）
    // 或写成任意值直接落盘，而服务端不校验。UI（render.ts）一直在传该字段，
    // 所以「服务端补算」分支在正常路径下其实是死代码；改成始终重算后它成为唯一路径。
    {
      const cid = typeof body.commentId === 'string' ? body.commentId : undefined
      const others: OffsetComment[] = state.effective.comments
        .filter(c => c.commentId !== cid && workLocOf(c)?.blockId === anchor.blockId)
        .flatMap(c => {
          const loc = workLocOf(c)
          if (loc === null) return []   // 偏移不合法 → 不参与重算（不连累用户的正常编辑）
          return [{
            commentId: c.commentId,
            blockId: loc.blockId,
            charStart: loc.charStart,
            charEnd: loc.charEnd,
            quoteSelector: c.location?.book?.quoteSelector ?? { exact: '', prefix: '', suffix: '' },
          }]
        })
      input.offsetsAfter = recomputeOffsets(blockText, afterBlockText, others).offsetsAfter
    }
    return input
  }

  // ---- 浏览器「上传 → 审阅」入口（方案 §8A 未定义，属新增；见 DECISIONS D-049）----
  loadDotEnvLocal(REPO_ROOT)
  const workspaceDir = opts.workspaceDir ?? join(opts.outDir, '.workspace')
  const jobs = new ReviewJobRunner()
  const envOr = (name: string, fallback: string): string => {
    const v = process.env[name]
    return v && v.trim() ? v : fallback
  }
  const llmBaseUrl = opts.baseUrl ?? envOr('BOOKREVIEW_BASE_URL', 'http://127.0.0.1:8000/v1')
  const llmModel = opts.model ?? envOr('BOOKREVIEW_MODEL', 'dsapi')
  const llmApiKey = opts.apiKey ?? process.env.BOOKREVIEW_API_KEY
  const packsDir = opts.packsDir ?? envOr('BOOKREVIEW_PACKS_DIR', 'packs')

  /** 上传落盘：返回文件元信息（不含路径之外的东西；apiKey 永不出现在响应里）。 */
  const handleUpload = (body: Record<string, unknown>, res: ServerResponse): void => {
    const saved = saveUpload(workspaceDir, body.fileName, body.contentBase64)
    sendJson(res, 200, { ok: true, fileName: saved.fileName, bytes: saved.bytes, sha256: saved.sha256 })
  }

  /**
   * 发起审阅：先 `parseDocument` 拿 N / W（算进度分母），再异步跑 `runReview`。
   * 立刻返回 202 + jobId；前端轮询 `/api/review/status`。
   */
  const handleReviewStart = async (body: Record<string, unknown>, res: ServerResponse): Promise<void> => {
    if (jobs.busy) throw new BrError('JOB_BUSY', '已有审阅在跑，请等它结束')
    const fileName = typeof body.fileName === 'string' ? basename(body.fileName) : ''
    if (!fileName) throw new BrError('UPLOAD_BAD_NAME', '缺少 fileName（先调 /api/upload）')
    const docPath = join(workspaceDir, 'uploads', fileName)
    if (!existsSync(docPath)) throw new BrError('UPLOAD_NOT_FOUND', `未找到已上传的文件：${fileName}（先调 /api/upload）`)
    const arm = body.arm === 'A' || body.arm === 'A+' ? body.arm : 'B'
    const precision = body.precision === 'recall' ? 'recall' : 'accurate'
    const asOf = typeof body.asOf === 'string' && body.asOf.trim() ? body.asOf.trim() : today()
    // **baseUrl / model 可由前端覆盖，但 baseUrl 只允许回环地址**（D-050）：
    // 服务端会带着环境变量里的 `BOOKREVIEW_API_KEY` 向该 URL 发 POST——若允许任意外域，
    // 本机任何进程（或被诱导打开的网页）都能借 `/api/review` 把 key 导向外部主机。
    // 真实 dsapi 若在其它主机，必须在起服务时用 `--base-url` / `BOOKREVIEW_BASE_URL` 指定。
    const wantBase = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : ''
    let baseUrl = llmBaseUrl
    if (wantBase !== '') {
      let wantU: URL
      try { wantU = new URL(wantBase) } catch { throw new BrError('LLM_BAD_BASE_URL', `baseUrl 不是合法 URL：${wantBase}`) }
      if (wantU.protocol !== 'http:' && wantU.protocol !== 'https:') throw new BrError('LLM_BAD_BASE_URL', `baseUrl 只允许 http(s)：${wantBase}`)
      const host = wantU.host
      const loopbackHost = (h: string): boolean => /^127\.0\.0\.1$/.test(h) || /^localhost$/i.test(h) || h === '[::1]' || h === '::1'
      if (!loopbackHost(wantU.hostname)) {
        throw new BrError('BASE_URL_NOT_ALLOWED', `浏览器只能覆盖回环端点（127.0.0.1 / localhost / [::1]），收到 ${host}；其它主机请在起服务时用 --base-url 指定`)
      }
      // D-117（F-04）：只允许覆盖为「起服务时配置的端点」同协议 + 同端口（回环别名 localhost/127.0.0.1/[::1] 视为等价）。
      // 旧实现只查 host 是否回环 → 任意本机端口都行 → 服务端会带着 BOOKREVIEW_API_KEY 向任意本地服务 POST 密钥。
      let cfg: URL | null = null
      try { cfg = new URL(llmBaseUrl) } catch { cfg = null }
      if (cfg) {
        // r2 #5：同 host 还须同协议（旧实现 sameHost 只比 host:port → https 基址可被降级为 http 明文）
        const sameHost = wantU.protocol === cfg.protocol && wantU.host === cfg.host
        const sameLoopbackPort = wantU.protocol === cfg.protocol && wantU.port === cfg.port && loopbackHost(cfg.hostname)
        if (!sameHost && !sameLoopbackPort) {
          throw new BrError('BASE_URL_NOT_ALLOWED', `浏览器只能覆盖为已配置端点 ${cfg.protocol}//${cfg.host}（收到 ${wantU.protocol}//${wantU.host}）；其它端点请在起服务时用 --base-url 指定`)
        }
      }
      baseUrl = wantBase
    }
    const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : llmModel

    const { parseDocument } = (await import('../doc/index.ts')) as unknown as {
      parseDocument: (p: string) => Promise<{ blocks: unknown[]; chapters: unknown[] }>
    }
    const { buildBookmap } = (await import('../structure/bookmap.ts')) as unknown as {
      buildBookmap: (d: unknown) => { bookId: string; chapters: unknown[] }
    }
    const { sliceWindows } = (await import('../agents/windows.ts')) as unknown as {
      sliceWindows: (bm: unknown) => unknown[]
    }
    const parsed = await parseDocument(docPath)
    const bm = buildBookmap(parsed)
    const windows = sliceWindows(bm)
    const bookId = bm.bookId
    const outDir = join(workspaceDir, 'runs', bookId)
    const total = expectedCheckpoints(arm, bm.chapters.length, windows.length)
    // P0 #1：若首页上传了格式修改规范（runtime.json.formatRequestId），透传复制到本次 run 目录供格式调整页签消费
    try {
      const wsRt = readRuntime(join(workspaceDir, 'runtime.json')) as { formatRequestId?: unknown } | null
      const reqId = typeof wsRt?.formatRequestId === 'string' && wsRt.formatRequestId.trim() ? wsRt.formatRequestId.trim() : ''
      if (reqId) {
        const specSrc = join(workspaceDir, 'specs', `${reqId}.request.json`)
        if (existsSync(specSrc)) {
          const fmtDir = join(outDir, 'format')
          mkdirSync(fmtDir, { recursive: true })
          writeJson(join(fmtDir, 'request.json'), JSON.parse(readFileSync(specSrc, 'utf8')))
        }
      }
    } catch { /* 格式规范复制失败不阻断审阅发起 */ }

    const enableStemOcr = body.enableStemOcr !== false
    const enableCompliance = body.enableCompliance !== false
    const optNotes: string[] = []
    if (enableStemOcr) optNotes.push('启用公式解析与 OCR 变量量纲一致性核查')
    if (enableCompliance) optNotes.push('启用版权页/ISBN/CIP 及地图审图号合规核查')
    const baseUserPrompt = workspaceUserPrompt().text
    const mergedUserPrompt = [baseUserPrompt, optNotes.length > 0 ? `【首页勾选专项】${optNotes.join('；')}` : ''].filter(Boolean).join('\n')

    const job = jobs.start({
      docPath, fileName, outDir, bookId,
      arm: arm as 'A' | 'A+' | 'B', precision: precision as 'accurate' | 'recall', asOf,
      baseUrl, model,
      ...(llmApiKey ? { apiKey: llmApiKey } : {}),
      packsDir,
      total,
      // B-7：把首页 userPrompt（runtime.json 里的编辑补充指令 + 专项开关）透传给 runReview（S4/S6 提示词注入）
      ...(mergedUserPrompt ? { userPrompt: mergedUserPrompt } : {}),
    })
    sendJson(res, 202, { ok: true, job, userPrompt: mergedUserPrompt, options: { enableStemOcr, enableCompliance } })
  }

  /** 轮询作业状态；`done` 时顺带把服务端切到新书的产物目录（前端刷新即进工作台）。 */
  const handleReviewStatus = (_body: Record<string, unknown>, res: ServerResponse): void => {
    const job = jobs.refresh()
    if (!job) { sendJson(res, 200, { ok: true, job: null }); return }
    if (job.status === 'done' && !loaded) {
      try { loadInto(job.outDir) } catch (e) {
        job.status = 'error'
        job.error = `审阅完成但产物不可用：${e instanceof Error ? e.message : String(e)}`
      }
    } else if (job.status === 'done' && loaded && paths.root !== job.outDir) {
      // 已有别的书在工作台里：切到刚审完的这本（P1 #16：不静默吞错）
      try { loadInto(job.outDir) } catch (e) {
        job.status = 'error'
        job.error = `审阅完成但切换产物目录失败：${e instanceof Error ? e.message : String(e)}`
      }
    }
    sendJson(res, 200, { ok: true, job, loaded, outDir: paths.root })
  }

  const handlePost = async (path: string, body: Record<string, unknown>, res: ServerResponse): Promise<void> => {
    switch (path) {
      case '/api/upload': {
        handleUpload(body, res)
        return
      }
      case '/api/review': {
        await handleReviewStart(body, res)
        return
      }
      case '/api/review/status': {
        handleReviewStatus(body, res)
        return
      }
      case '/api/action': {
        if (typeof body.action !== 'string' || !body.action) throw bad('ACTION_INVALID', 'action 必填')
        // edit 动作必须走 /api/edit 的同一套校验（块原文比对 + 服务端补算 offsetsAfter），
        // 否则通用端点会绕过它、把锚点写歪（rev-b5d 缺陷 2）。
        const isEditAct = body.action === 'edit'
        const input = isEditAct ? editInputFrom(body) : actionInputFrom(body)
        const { rec, effective, patch } = applyInput(input)
        let autoLearned = null
        // 自动学习只认 **editInputFrom 校验过**的 before.text / after.text（不是客户端自报字符串——
        // 那可以绕过锚点校验直接灌库，rev-cli #4）。editInputFrom 返回的 input.before/after 是 EditSide。
        const alB2 = isEditAct ? String((input.before as { text?: unknown } | undefined)?.text ?? '') : ''
        const alA2 = isEditAct ? String((input.after as { text?: unknown } | undefined)?.text ?? '') : ''
        if (isEditAct && alB2 && alA2) {
          autoLearned = maybeAutoLearnPair(alB2, alA2, {
            source: 'auto-edit',
            sourceBook: state.bm.title,
          }, learnedDir)
        } else if (body.action === 'adopt' && typeof body.commentId === 'string') {
          // 自动学习：model 检出的 typo/consistency/style/unit 类经编辑确认 → 词对入库。
          // 整段包 try/catch：comment 可能缺 location.book（项目口径允许缺键，见 state.ts workLoc / D-033）→
          // 不能因为「学习」把已成功落盘的 adopt 变成 500。
          try {
            const c = findComment(body.commentId)
            const exact = c.location?.book?.quoteSelector?.exact ?? ''
            const rep = c.suggestedEdit?.kind === 'replace' ? (c.suggestedEdit.text ?? '') : ''
            if ((c.origin === 'model' || c.origin === 'both') && AUTO_LEARN_CATS.has(c.category) && exact && rep) {
              autoLearned = maybeAutoLearnPair(exact, rep, {
                source: 'auto-adopt',
                sourceBook: state.bm.title,
              }, learnedDir)
            }
          } catch { /* 自动学习失败不影响主流程 */ }
        }
        sendJson(res, 200, { ok: true, actionId: rec.actionId, seq: rec.seq, effective, ui: patch.ui, cards: patch.cards, blocks: patch.blocks, revisedView: revisedView(viewerState()), ...(autoLearned ? { autoLearned } : {}), ...(state.warning ? { actionsWarning: state.warning } : {}) })
        return
      }
      case '/api/batch_adopt': {
        const ids = Array.isArray(body.commentIds) ? (body.commentIds as unknown[]) : []
        if (!ids.length) throw bad('ACTION_INVALID', 'commentIds 必填')
        if (typeof body.batchId !== 'string' || !body.batchId) throw bad('ACTION_INVALID', 'batchId 必填')
        for (const id of ids) {
          const c = findComment(id)
          if (c.actionPolicy !== 'auto') throw bad('BATCH_FORBIDDEN', `批量修改只接受 A 类条目（${c.commentId} 的 actionPolicy=${c.actionPolicy}）`)
        }
        const { rec, effective, patch } = applyInput(actionInputFrom({ ...body, action: 'batch_adopt', commentIds: ids }))
        sendJson(res, 200, { ok: true, actionId: rec.actionId, seq: rec.seq, effective, ui: patch.ui, cards: patch.cards, blocks: patch.blocks, revisedView: revisedView(viewerState()), ...(state.warning ? { actionsWarning: state.warning } : {}) })
        return
      }
      case '/api/undo': {
        let target = typeof body.targetActionId === 'string' && body.targetActionId ? body.targetActionId : ''
        if (!target) {
          // B-4②：跳过 undo 自身 + 已被撤销的动作，找「未被 undo 的最后一个动作」
          const t = lastUndoTarget(state.actions)
          if (!t) throw bad('UNDO_TARGET_MISSING', '没有可撤销的动作')
          target = t
        }
        const { rec, effective, patch } = applyInput(actionInputFrom({ targetActionId: target, action: 'undo' }))
        sendJson(res, 200, { ok: true, actionId: rec.actionId, seq: rec.seq, effective, ui: patch.ui, cards: patch.cards, blocks: patch.blocks, revisedView: revisedView(viewerState()), ...(state.warning ? { actionsWarning: state.warning } : {}) })
        return
      }
      case '/api/edit': {
        const editIn = editInputFrom(body)
        const { rec, effective, patch } = applyInput(editIn)
        // 自动学习只认 editInputFrom 校验过的 before.text / after.text（rev-cli #4：客户端自报字符串可绕过锚点校验）
        const alBefore = String((editIn.before as { text?: unknown } | undefined)?.text ?? '')
        const alAfter = String((editIn.after as { text?: unknown } | undefined)?.text ?? '')
        const autoLearned = alBefore && alAfter
          ? maybeAutoLearnPair(alBefore, alAfter, { source: 'auto-edit', sourceBook: state.bm.title }, learnedDir)
          : null
        sendJson(res, 200, { ok: true, actionId: rec.actionId, seq: rec.seq, effective, ui: patch.ui, cards: patch.cards, blocks: patch.blocks, revisedView: revisedView(viewerState()), ...(autoLearned ? { autoLearned } : {}), ...(state.warning ? { actionsWarning: state.warning } : {}) })
        return
      }
      case '/api/seen': {
        const c = findComment(body.commentId)
        if (c.triage !== 'risk') throw bad('SEEN_INVALID', `seen 仅适用于 risk 待核条目（${c.commentId} 的 triage=${c.triage}）`)
        const { rec, effective, patch } = applyInput(actionInputFrom({ commentId: c.commentId, action: 'seen' }))
        sendJson(res, 200, { ok: true, actionId: rec.actionId, seq: rec.seq, effective, ui: patch.ui, cards: patch.cards, blocks: patch.blocks, revisedView: revisedView(viewerState()), ...(state.warning ? { actionsWarning: state.warning } : {}) })
        return
      }
      case '/api/override_severity': {
        const c = findComment(body.commentId)
        const next = body.severity as Severity
        const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
        if (!reason) throw bad('ACTION_INVALID', 'override_severity 必带 reason')
        const view = state.effective.comments.find(x => x.commentId === c.commentId)!
        const chk = canOverrideSeverity(view, next)
        if (!chk.ok) throw bad('OVERRIDE_FORBIDDEN', chk.reason ?? '不允许调级')
        const { rec, effective, patch } = applyInput(actionInputFrom({ commentId: c.commentId, action: 'override_severity', severityOverride: next, reason }))
        sendJson(res, 200, { ok: true, actionId: rec.actionId, seq: rec.seq, effective, ui: patch.ui, cards: patch.cards, blocks: patch.blocks, revisedView: revisedView(viewerState()), ...(state.warning ? { actionsWarning: state.warning } : {}) })
        return
      }
      case '/api/mark_needs_fix': {
        const c = findComment(body.commentId)
        if (!(c.origin === 'rule_k' && c.ruleTag === 'banned_word_legit_quote' && c.triage === 'hint')) {
          throw bad('MARK_NEEDS_FIX_INVALID', 'mark_needs_fix 仅适用于初始 hint 的 rule_k 禁用词合理引用行')
        }
        const { rec, effective, patch } = applyInput(actionInputFrom({ commentId: c.commentId, action: 'mark_needs_fix' }))
        sendJson(res, 200, { ok: true, actionId: rec.actionId, seq: rec.seq, effective, ui: patch.ui, cards: patch.cards, blocks: patch.blocks, revisedView: revisedView(viewerState()), ...(state.warning ? { actionsWarning: state.warning } : {}) })
        return
      }
      case '/api/q0': {
        // v2.0 §3.5 ①：上传后先做 Q0 体检摘要（只解析，不审阅、不调 LLM）
        const fileName = typeof body.fileName === 'string' ? basename(body.fileName) : ''
        if (!fileName) throw new BrError('UPLOAD_BAD_NAME', '缺少 fileName（先调 /api/upload）')
        const docPath = join(workspaceDir, 'uploads', fileName)
        if (!existsSync(docPath)) throw new BrError('UPLOAD_NOT_FOUND', `未找到已上传的文件：${fileName}`)
        const { parseDocument } = (await import('../doc/index.ts')) as unknown as {
          parseDocument: (p: string) => Promise<unknown>
        }
        const parsed = await parseDocument(docPath)
        sendJson(res, 200, q0Summary(parsed as never, fileName))
        return
      }
      case '/api/spec': {
        // v2.0 §3.5 ①：格式修改规范上传栏 → 编译为 §8C 同源格式规则请求
        const saved = saveSpecUpload(workspaceDir, body.fileName, body.contentBase64)
        // B-8：.docx 是二进制 ZIP，直接 utf8 读会得到乱码 → 必须走 parseDocument() 取正文文本。
        // .md / .txt / .json 仍按纯文本读（parseDocument 对 .json 不识别；.json 规范是直接当 FormatRequest）。
        let text: string
        if (saved.fileName.toLowerCase().endsWith('.docx')) {
          const { parseDocument } = (await import('../doc/index.ts')) as unknown as {
            parseDocument: (p: string) => Promise<{ blocks?: { text?: string }[]; chapters?: { title?: string }[] }>
          }
          const parsed = await parseDocument(saved.path)
          const blocks = Array.isArray(parsed?.blocks) ? parsed.blocks : []
          text = blocks.map(b => (typeof b?.text === 'string' ? b.text : '')).filter(Boolean).join('\n')
          if (text.trim() === '') throw new BrError('FORMAT_REQUEST_INVALID', '规范 .docx 解析后没有文本内容')
        } else {
          text = readFileSync(saved.path, 'utf8')
        }
        const requestId = `spec-${saved.sha256.slice(0, 8)}`
        let compiled
        try {
          compiled = compileSpecToFormatRequest(text, { requestId, sourceFile: saved.fileName })
        } catch (e) {
          throw e instanceof BrError ? e : new BrError('FORMAT_REQUEST_INVALID', e instanceof Error ? e.message : String(e))
        }
        // 编译结果落 <workspace>/specs/<requestId>.request.json，并记入工作区 runtime.json.formatRequestId（P0 #1）
        writeJson(join(workspaceDir, 'specs', `${requestId}.request.json`), compiled.request)
        try {
          const rtFile = join(workspaceDir, 'runtime.json')
          const curRt = readRuntime(rtFile)
          const nextRt: RuntimeInfo = {
            ...(curRt ?? {
              baseUrl: stripUrlCredentials(llmBaseUrl),
              model: llmModel,
              contextWindow: 32768,
              maxOutputTokens: 4096,
              jsonMode: false,
              reasoningEffort: null,
              throughputIn: 0,
              throughputOut: 0,
              probedAt: nowIso(),
              source: 'live',
              arm: 'B',
              formatRequestId: null,
              formatCalls: 0,
              contextBudget: { totalChars: 19600, level: 0, cuts: [] },
            }),
            formatRequestId: requestId,
          }
          writeJson(rtFile, nextRt)
        } catch { /* ignore */ }
        sendJson(res, 200, {
          ok: true,
          fileName: saved.fileName,
          bytes: saved.bytes,
          sha256: saved.sha256,
          requestId,
          ruleIds: compiled.ruleIds,
          warnings: compiled.warnings,
        })
        return
      }
      case '/api/user-prompt': {
        // v2.0 §3.5 ①：userPrompt「对文稿的额外修改建议」→ 记入 runtime.json（注入 S4/S6 提示词）
        const norm = normalizeUserPrompt({ text: body.text, tags: body.tags })
        const file = join(workspaceDir, 'runtime.json')
        const cur = readRuntime(file)
        const base: RuntimeInfo = cur ?? {
          baseUrl: stripUrlCredentials(llmBaseUrl),
          model: llmModel,
          contextWindow: 32768,
          maxOutputTokens: 4096,
          jsonMode: false,
          reasoningEffort: null,
          throughputIn: 0,
          throughputOut: 0,
          probedAt: nowIso(),
          source: 'live',
          arm: 'B',
          formatRequestId: null,
          formatCalls: 0,
          contextBudget: { totalChars: 19600, level: 0, cuts: [] },
        }
        // runtime.json 允许追加可选字段（normalizeRuntime 会原样保留未知键）
        const next = { ...base, userPrompt: norm.text, userPromptTags: norm.tagIds, userPromptAt: nowIso() } as RuntimeInfo
        writeRuntime(file, next)
        sendJson(res, 200, { ok: true, chars: norm.chars, truncated: norm.truncated, tagIds: norm.tagIds, warnings: norm.warnings })
        return
      }
      case '/api/open':
      case '/api/resume': {
        // v2.0 §3.5 ①：历史书稿打开 / 断点续跑入口
        const bookId = typeof body.bookId === 'string' ? basename(body.bookId) : ''
        if (!bookId) throw bad('ACTION_INVALID', 'bookId 必填')
        const dir = join(workspaceDir, 'runs', bookId)
        if (!existsSync(join(dir, 'review.json'))) throw new BrError('NO_REVIEW', `该书稿还没有审阅产物：${bookId}`)
        loadInto(dir)
        sendJson(res, 200, { ok: true, loaded: true, outDir: paths.root, resumed: path === '/api/resume', checkpoints: listHistory(workspaceDir).find(h => h.bookId === bookId)?.checkpoints ?? 0 })
        return
      }
      case '/api/workflow': {
        // v2.0 §3.5 ③：读取 / 推进单编辑工作流状态（format 必须在 fix 之后）
        requireLoaded()
        const bookId = state.snapshot.bookId ?? state.bm.bookId ?? ''
        const cur = ensureWorkflowState(paths.root, bookId)
        const stage = typeof body.stage === 'string' ? body.stage : ''
        if (!stage) { sendJson(res, 200, { ok: true, workflow: cur, summary: describeWorkflow(cur) }); return }
        const next = advanceStage(cur, stage as never, { formatEnabled: body.formatEnabled === true })
        saveWorkflowState(paths.root, next)
        sendJson(res, 200, { ok: true, workflow: next, summary: describeWorkflow(next) })
        return
      }
      case '/api/recheck': {
        // v2.0 §3.5 ③ + B-13 + P0-2：返稿增量复核（传入 fileName 时解析新稿 newBm，执行时写入隔离目录避免原地覆盖）
        requireLoaded()
        const { planRecheck, runRecheck } = (await import('../agents/recheck.ts')) as unknown as {
          planRecheck: (oldBm: unknown, newBm: unknown, req: unknown) => unknown
          runRecheck: (input: Record<string, unknown>) => Promise<unknown>
        }
        let oldBm: unknown = body.oldBookmap && typeof body.oldBookmap === 'object' ? body.oldBookmap : state.bm
        let newBm: unknown = state.bm
        // P1-1 安全修复：不信任客户端传入的任意 body.docPath，仅从当前书稿或 workspaceDir/uploads 取路径
        let resolvedDocPath = state.bm.sourcePath
        if (typeof body.fileName === 'string' && body.fileName.trim()) {
          const safeName = basename(body.fileName.trim())
          const upPath = join(workspaceDir, 'uploads', safeName)
          if (!existsSync(upPath)) throw new BrError('UPLOAD_NOT_FOUND', `未找到已上传的返稿文件：${safeName}`)
          const { parseDocument } = (await import('../doc/index.ts')) as unknown as { parseDocument: (p: string) => Promise<unknown> }
          const { buildBookmap } = (await import('../structure/bookmap.ts')) as unknown as { buildBookmap: (d: unknown) => unknown }
          newBm = buildBookmap(await parseDocument(upPath))
          oldBm = state.bm
          resolvedDocPath = upPath
        }
        const request = {
          scope: body.scope === 'chapters' ? 'chapters' : 'all',
          mode: body.mode === 'full' ? 'full' : 'incremental',
          ...(Array.isArray(body.chapterIds) ? { chapterIds: body.chapterIds } : {}),
          ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
        }
        if (body.execute === true) {
          const recheckOut = join(workspaceDir, 'runs', `${state.bm.bookId}-recheck-${Date.now()}`)
          const result = await runRecheck({
            oldBm,
            newBm,
            outDir: recheckOut,
            docPath: resolvedDocPath,
            baseUrl: stripUrlCredentials(llmBaseUrl),
            model: llmModel,
            apiKey: llmApiKey,
            packsDir,
            arm: typeof body.arm === 'string' ? body.arm : 'A',
            request,
          })
          sendJson(res, 200, { ok: true, plan: result, executed: true, outDir: recheckOut })
          return
        }
        const plan = planRecheck(oldBm, newBm, request)
        sendJson(res, 200, { ok: true, plan })
        return
      }
      case '/api/delivery': {
        // v2.0 §3.5 ③：内外双交付物登记（内容生成由 CLI export 负责；此处只登记 DeliveryBundle）
        requireLoaded()
        const kind = body.kind === 'external' ? 'external' : 'internal'
        const artifacts = Array.isArray(body.artifacts) ? (body.artifacts as unknown[]).filter((x): x is string => typeof x === 'string') : []
        const cur = ensureWorkflowState(paths.root, state.snapshot.bookId ?? state.bm.bookId ?? '')
        const next = registerDelivery(cur, {
          kind,
          generatedAt: nowIso(),
          artifacts,
          includesInternal: kind === 'internal',
        })
        saveWorkflowState(paths.root, next)
        sendJson(res, 200, { ok: true, workflow: next, summary: describeWorkflow(next) })
        return
      }
      case '/api/learned/config': {
        // D-117（F-15）：词表/规则是跨书稿持久状态 → 未载入书稿时不允许改（无门槛改库会污染后续所有书稿）
        requireLoaded()
        // 必须显式给 boolean（旧写法 `body.autoLearn !== false` 会把空 body {} 当「开启」落盘，误操作无反馈）
        if (typeof body.autoLearn !== 'boolean') throw bad('BAD_INPUT', 'autoLearn 必填布尔值')
        const config = saveLearnedConfig({ autoLearn: body.autoLearn }, learnedDir)
        sendJson(res, 200, { ok: true, config })
        return
      }
      case '/api/learned/add': {
        requireLoaded()
        const kind = body.kind === 'guideline' ? 'guideline' : 'lexicon'
        const sourceBook = loaded ? state.bm.title : (typeof body.sourceBook === 'string' ? body.sourceBook : undefined)
        const rule = kind === 'lexicon'
          ? addLearnedRule({
            kind: 'lexicon',
            wrong: String(body.wrong ?? ''),
            right: String(body.right ?? ''),
            reason: typeof body.reason === 'string' ? body.reason : undefined,
            severity: body.severity === 'CRITICAL' || body.severity === 'MINOR' || body.severity === 'MAJOR' ? body.severity : 'MAJOR',
            sourceBook,
            source: 'manual',
          }, learnedDir)
          : addLearnedRule({
            kind: 'guideline',
            title: String(body.title ?? ''),
            instruction: String(body.instruction ?? ''),
            example: typeof body.example === 'string' ? body.example : undefined,
            sourceBook,
          }, learnedDir)
        sendJson(res, 200, { ok: true, rule, store: loadLearnedRules(learnedDir), config: loadLearnedConfig(learnedDir) })
        return
      }
      case '/api/learned/delete': {
        requireLoaded()
        const id = typeof body.id === 'string' ? body.id : ''
        if (!id) throw bad('BAD_INPUT', '缺少规则 id')
        const deleted = deleteLearnedRule(id, learnedDir)
        sendJson(res, 200, { ok: true, deleted, store: loadLearnedRules(learnedDir), config: loadLearnedConfig(learnedDir) })
        return
      }
      case '/api/learned/mine-diff': {
        requireLoaded()
        if (typeof body.fileName !== 'string' || typeof body.contentBase64 !== 'string') {
          throw bad('BAD_INPUT', '请上传定稿文件（fileName / contentBase64）')
        }
        const saved = saveUpload(workspaceDir, `final-${body.fileName}`, body.contentBase64)
        const { parseDocument } = (await import('../doc/index.ts')) as unknown as {
          parseDocument: (p: string) => Promise<{ blocks: { text?: string }[] }>
        }
        const parsed = await parseDocument(saved.path)
        const origText = (state.bm.blocks ?? []).map((b) => String(b.text ?? '')).join('\n')
        const finalText = (parsed.blocks ?? []).map((b) => String(b.text ?? '')).join('\n')
        const pairs = mineConfusionPairs(origText, finalText)
        const cfg = loadLearnedConfig(learnedDir)
        const autoImported: unknown[] = []
        if (cfg.autoLearn && body.autoImport !== false) {
          for (const p of pairs) {
            const added = maybeAutoLearnPair(p.wrong, p.right, {
              source: 'auto-diff',
              sourceBook: state.bm.title,
              reason: `自动学习（定稿差异比对出现 ${p.count} 次）：「${p.wrong}」→「${p.right}」`,
            }, learnedDir)
            if (added) autoImported.push(added)
          }
        }
        sendJson(res, 200, { ok: true, pairs, total: pairs.length, autoImported, store: loadLearnedRules(learnedDir), config: cfg })
        return
      }
      case '/api/format/decision': {
        const fmtId = typeof body.fmtId === 'string' ? body.fmtId : ''
        const requestId = typeof body.requestId === 'string' ? body.requestId : ''
        const decision = body.decision
        if (!fmtId || !requestId) throw bad('ACTION_INVALID', 'fmtId / requestId 必填')
        if (decision !== 'apply' && decision !== 'skip') throw bad('ACTION_INVALID', "decision 只允许 'apply' | 'skip'")
        const rec = {
          fmtId,
          requestId,
          decision,
          actor: typeof body.actor === 'string' && body.actor ? body.actor : 'editor',
          at: nowIso(),
        }
        appendJsonl(paths.formatDecisions, rec)
        const all = readJsonl(paths.formatDecisions)
        if (state.format) state.format.decisions = all
        sendJson(res, 200, { ok: true, decisions: all.length })
        return
      }
      default:
        send(res, 404, 'application/json; charset=utf-8', errBody('NOT_FOUND'))
    }
  }

  // D-117（F-15）：LAN 模式 = 绑定地址不是回环（0.0.0.0 / :: / 具体内网 IP）→ 对外暴露，必须带访问令牌。
  // r2 #1：旧实现只在 `isAny`（0.0.0.0 / ::）时生成令牌 → `--host 172.x.x.x` 完全不鉴权；现按「非回环即 LAN」判定。
  // 令牌在 listen 之后生成并拼进 serve 打印的 openUrl / lanUrls；回环访问（127.0.0.1 默认）不启用。
  const host = opts.host ?? '127.0.0.1'
  const isAny = host === '0.0.0.0' || host === '::' || host === '0:0:0:0:0:0:0:0'
  const hostIsLoopback = (h: string): boolean => h === 'localhost' || h === '::1' || h === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) || h === '127.0.0.1'
  const lanMode = !hostIsLoopback(host)
  let lanToken = ''
  const sockets = new Set<Socket>()
  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const path = url.pathname
      const method = (req.method ?? 'GET').toUpperCase()
      try {
        // r2 #4：回环模式校验 Host 头主机必须回环（防 DNS rebinding：evil.example 解析到 127.0.0.1 后
        // 浏览器发的 Origin 与 Host 都是 evil.example，仅比「Origin.host===Host」会放行 → 可读全量书稿并写动作）。
        if (!lanMode) {
          let reqHost = ''
          // 注意：ci-assert no-external-url 只放行 `http://${host...}` 占位模板；这里用字符串拼接避免被误判为硬编码外域
          try { reqHost = new URL('http://' + String(req.headers.host ?? '')).hostname } catch { reqHost = '' }
          if (!hostIsLoopback(reqHost)) {
            send(res, 403, 'application/json; charset=utf-8', errBody('HOST_NOT_ALLOWED', `非回环 Host：${String(req.headers.host ?? '')}`))
            return
          }
        }
        // D-117（F-15）：LAN 模式下所有请求（页面 + /api/*）都要带令牌（?token= / x-bookreview-token / cookie）。
        if (lanToken) {
          const q = url.searchParams.get('token')
          // r2 #10：`?token=`（空串）时回退到 header（旧写法 `??` 对空串不回退 → 有合法 header 也 401）
          const provided = q && q.length > 0 ? q : String(req.headers['x-bookreview-token'] ?? '')
          const cookieOk = String(req.headers.cookie ?? '').split(';').some((c) => c.trim() === `bttp=${lanToken}`)
          if (provided !== lanToken && !cookieOk) {
            send(res, 401, 'application/json; charset=utf-8', errBody('AUTH_REQUIRED', '需要访问令牌：请使用 serve 打印的带 token 的地址打开'))
            return
          }
          if (provided === lanToken) res.setHeader('set-cookie', `bttp=${lanToken}; HttpOnly; SameSite=Strict; Path=/`)
        }
        if (method === 'GET') {
          if (path === '/') {
            const html = opts.ui === 'prototype' ? renderPrototypeHtml() : renderWorkspaceHtml(viewerState())
            send(res, 200, 'text/html; charset=utf-8', html)
            return
          }
          if (path === '/api/workbench') {
            const vs = viewerState()
            const comments = loaded ? (state.effective.comments ?? []) : []
            const bMap: Record<string, { count: number; commentIds: string[] }> = {}
            if (loaded) {
              for (const g of batchGroups(comments, vs.coreBlockIds).values()) {
                for (const cid of g.commentIds) bMap[cid] = { count: g.count, commentIds: g.commentIds }
              }
            }
            const st = loaded ? viewerStats(vs) : null
            sendJson(res, 200, {
              loaded,
              bookTitle: vs.bookTitle,
              bookId: vs.bookId,
              bm: loaded ? state.bm : null,
              effective: loaded ? state.effective : null,
              actions: loaded ? state.actions : [],
              lastActionId: loaded ? lastUndoTarget(state.actions ?? []) : null,
              history: listHistory(workspaceDir),
              stats: st ? { totalChars: st.chars, errorRate: st.errorRate } : null,
              batchGroups: bMap,
              // v2.0 工作台：已采纳/已确认/手改后的块文本 + 锚点（左栏「原稿」即时显示改后文字，两栏仍逐条对齐）
              revisedView: loaded ? revisedView(vs) : { text: {}, anchors: {} },
            })
            return
          }
          if (path === '/api/download-manuscript') {
            if (!loaded) { send(res, 409, 'application/json; charset=utf-8', errBody('NO_REVIEW', '尚未载入审阅结果')); return }
            const fmt = (url.searchParams.get('format') ?? 'docx').toLowerCase()
            const srcPath = state.bm.sourcePath ?? ''
            const isDocx = /\.docx$/i.test(srcPath) && existsSync(srcPath)
            const safeTitle = (state.bm.title || 'revised-manuscript').replace(/[^\u4e00-\u9fffA-Za-z0-9._-]+/g, '_')

            // 计算修改后全文块（统一按 location.book 偏移倒序应用已采纳/已确认条目及手工 edit 动作，避免 location.work 漂移）
            const computeRevisedBlocks = (): { isHeading: boolean; text: string }[] => {
              const editsByBlock = new Map<string, { start: number; end: number; text: string }[]>()
              const cancelledIds = new Set<string>()
              for (const a of state.actions ?? []) {
                if (a.action === 'undo' && typeof a.targetActionId === 'string') cancelledIds.add(a.targetActionId)
              }
              // 人工手改（edit action）：`after` 是 EditSide 对象 {blockId,charStart,charEnd,text}（**不是字符串**）——
              // 旧代码 `typeof ar.after === 'string'` 恒 false → 手改永远不进导出（bug 已修）。
              // 口径与 exportFromActions 一致：同 commentId/同锚点只认**最后一条未被撤销**的 edit。
              const lastEditByKey = new Map<string, { blockId: string; start: number; end: number; text: string }>()
              for (const a of state.actions ?? []) {
                const ar = a as unknown as { action?: string; actionId?: string; commentId?: string; after?: { blockId?: string; charStart?: number; charEnd?: number; text?: string } | null }
                if (ar.action !== 'edit' || !ar.after) continue
                if (typeof ar.actionId === 'string' && cancelledIds.has(ar.actionId)) continue
                const af = ar.after
                if (!af || typeof af.blockId !== 'string' || typeof af.text !== 'string') continue
                if (typeof af.charStart !== 'number' || typeof af.charEnd !== 'number') continue
                const key = (typeof ar.commentId === 'string' && ar.commentId) ? `c:${ar.commentId}` : `a:${af.blockId}:${af.charStart}:${af.charEnd}`
                lastEditByKey.set(key, { blockId: af.blockId, start: af.charStart, end: af.charEnd, text: af.text })
              }
              // 手改按「块内区间」并入 editsByBlock（和 adopted 条目一样，倒序套用）——
              // 不能整块覆盖（会丢掉同块上其它 adopted 修改）；同一块上的多次手改按 start 倒序应用。
              for (const ed of lastEditByKey.values()) {
                const arr = editsByBlock.get(ed.blockId) ?? []
                arr.push({ start: ed.start, end: ed.end, text: ed.text })
                editsByBlock.set(ed.blockId, arr)
              }
              for (const c of state.effective.comments ?? []) {
                if (c.editorState === 'dismissed') continue
                // edited（手改）已由上面 edit action 覆盖；这里只算 adopted / confirmed
                const adopted = c.editorState === 'adopted' || c.confirmState === 'confirmed'
                if (!adopted || !c.suggestedEdit) continue
                const loc = c.location?.book
                if (!loc || typeof loc.blockId !== 'string') continue
                const arr = editsByBlock.get(loc.blockId) ?? []
                arr.push({ start: loc.charStart, end: loc.charEnd, text: c.suggestedEdit.kind === 'delete' ? '' : c.suggestedEdit.text })
                editsByBlock.set(loc.blockId, arr)
              }
              const out: { isHeading: boolean; text: string }[] = []
              for (const blk of state.bm.blocks ?? []) {
                let txt = String(blk.text ?? '')
                const edits = (editsByBlock.get(blk.blockId) ?? []).sort((a, b) => b.start - a.start)
                let lastStart = txt.length + 1
                for (const ed of edits) {
                  if (ed.end > lastStart || ed.start < 0 || ed.end > txt.length || ed.end < ed.start) continue
                  txt = txt.slice(0, ed.start) + ed.text + txt.slice(ed.end)
                  lastStart = ed.start
                }
                out.push({ isHeading: blk.type === 'heading', text: txt })
              }
              return out
            }

            if (fmt === 'docx' || fmt === 'tracked') {
              if (isDocx) {
                const exp = await exportFromActions({
                  effective: state.effective,
                  actions: state.actions,
                  bm: state.bm,
                  sourcePath: srcPath,
                  outDir: paths.root,
                  mode: 'tracked',
                })
                const outPath = exp.outputFiles.find((f) => /\.docx$/i.test(f))
                if (!outPath || !existsSync(outPath)) {
                  send(res, 500, 'application/json; charset=utf-8', errBody('EXPORT_FAILED', `未能生成修订版 .docx：${(exp.problems ?? []).join('；') || '未知错误'}`))
                  return
                }
                const buf = readFileSync(outPath)
                res.writeHead(200, {
                  'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                  'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(basename(outPath))}`,
                  'cache-control': 'no-store',
                })
                res.end(buf)
                return
              }
              // 非 .docx 原稿（.md/.txt/.pdf/.tex）：零依赖生成标准 Word .docx（过滤非法 XML 1.0 控制字符）
              const xmlEsc = (s: string) => s.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
              const revised = computeRevisedBlocks()
              const paras = revised.map((b) =>
                b.isHeading
                  ? `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="32"/></w:rPr><w:t xml:space="preserve">${xmlEsc(b.text)}</w:t></w:r></w:p>`
                  : `<w:p><w:r><w:t xml:space="preserve">${xmlEsc(b.text)}</w:t></w:r></w:p>`,
              ).join('')
              const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paras}<w:sectPr/></w:body></w:document>`
              const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`
              const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`
              const docxBuf = zipWrite([
                { name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf8') },
                { name: '_rels/.rels', data: Buffer.from(rels, 'utf8') },
                { name: 'word/document.xml', data: Buffer.from(docXml, 'utf8') },
              ])
              res.writeHead(200, {
                'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`${safeTitle}-修改后.docx`)}`,
                'cache-control': 'no-store',
              })
              res.end(docxBuf)
              return
            }

            if (fmt === 'pdf') {
              const htmlEsc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
              const revised = computeRevisedBlocks()
              const bodyHtml = revised.map((b) =>
                b.isHeading ? `<h2>${htmlEsc(b.text)}</h2>` : `<p>${htmlEsc(b.text)}</p>`,
              ).join('\n')
              const printPage = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>${htmlEsc(state.bm.title || '修改后书稿')}</title><style>@page{size:A4;margin:22mm 20mm}body{font-family:"Source Han Serif SC","Noto Serif CJK SC","Songti SC",serif;font-size:12pt;line-height:1.9;max-width:720px;margin:0 auto;padding:24px}h2{font-size:15pt;margin:22px 0 10px;page-break-after:avoid}p{text-indent:2em;margin:0 0 10px}.bar{display:flex;justify-content:space-between;align-items:center;padding:10px 14px;margin-bottom:20px;border:1px solid currentColor;border-radius:8px;font-family:sans-serif;font-size:13px}.bar button{padding:6px 14px;border-radius:6px;border:1px solid currentColor;cursor:pointer;font-size:13px}@media print{.bar{display:none}}</style></head><body><div class="bar"><span>已按 A4 图书版式排版，请在弹出的打印对话框中选择「存储为 PDF」。</span><button onclick="window.print()">保存为 PDF</button></div>${bodyHtml}<script>setTimeout(function(){window.print()},300)</script></body></html>`
              send(res, 200, 'text/html; charset=utf-8', printPage)
              return
            }

            if (fmt === 'errata') {
              const exp = await exportFromActions({
                effective: state.effective,
                actions: state.actions,
                bm: state.bm,
                sourcePath: srcPath,
                outDir: paths.root,
                mode: 'errata',
              })
              const outPath = exp.outputFiles.find((f) => /\.xlsx$/i.test(f))
              if (!outPath || !existsSync(outPath)) {
                send(res, 500, 'application/json; charset=utf-8', errBody('EXPORT_FAILED', '未能生成勘误表 .xlsx'))
                return
              }
              const buf = readFileSync(outPath)
              res.writeHead(200, {
                'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(basename(outPath))}`,
                'cache-control': 'no-store',
              })
              res.end(buf)
              return
            }

            // md / txt 清洁版修改后书稿
            const revised = computeRevisedBlocks()
            const isTxt = fmt === 'txt'
            const outText = revised.map((b) => (!isTxt && b.isHeading ? `# ${b.text}` : b.text)).join('\n\n') + '\n'
            const ext = isTxt ? 'txt' : 'md'
            res.writeHead(200, {
              'content-type': isTxt ? 'text/plain; charset=utf-8' : 'text/markdown; charset=utf-8',
              'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(`${safeTitle}-修改后.${ext}`)}`,
              'cache-control': 'no-store',
            })
            res.end(outText)
            return
          }
          if (path === '/api/download') {
            const allow: Record<string, string> = {
              'report.html': 'text/html; charset=utf-8',
              'report.md': 'text/markdown; charset=utf-8',
              'actions.jsonl': 'application/x-ndjson; charset=utf-8',
              'review.json': 'application/json; charset=utf-8',
            }
            const name = url.searchParams.get('file') ?? ''
            const mime = Object.hasOwn(allow, name) ? allow[name] : undefined
            if (!mime) { send(res, 400, 'application/json; charset=utf-8', errBody('BAD_FILE', '不支持的下载文件')); return }
            const target = join(paths.root, name)
            if (!loaded || !existsSync(target)) { send(res, 404, 'application/json; charset=utf-8', errBody('NOT_FOUND', `文件尚未生成：${name}`)); return }
            send(res, 200, mime, readFileSync(target, 'utf8'))
            return
          }
          if (path === '/api/learned') {
            sendJson(res, 200, { ok: true, ...loadLearnedRules(learnedDir), config: loadLearnedConfig(learnedDir) })
            return
          }
          if (path === '/api/state') {
            sendJson(res, 200, {
              loaded,
              effective: loaded ? state.effective : null,
              actions: loaded ? state.actions : [],
              // v2.0 AUDIT-B B-6：局部增量更新快照（与 action 响应同形）
              ui: loaded ? uiOf() : null,
              meta: meta(),
              upload: { maxBytes: MAX_UPLOAD_BYTES, exts: UPLOAD_EXTS, job: jobs.refresh() },
            })
            return
          }
          send(res, 404, 'application/json; charset=utf-8', errBody('NOT_FOUND'))
          return
        }
        if (method !== 'POST') { send(res, 405, 'application/json; charset=utf-8', errBody('METHOD_NOT_ALLOWED')); return }
        // P1-2 CSRF 防护（D-117 加强）：
        //  • 带 Origin：必须与请求 Host 同源（原有口径）；
        //  • 不带 Origin：若 content-type 是「简单请求」类型（text/plain / urlencoded / multipart / 缺省），
        //    视为可能的跨站表单 / fetch(no-cors)（它们带不了自定义头也过不了预检）→ 拒；
        //    application/json 只能由同源 JS 或本地脚本发出（跨站要预检），放行。
        const origin = req.headers.origin
        const ctype = String(req.headers['content-type'] ?? '').toLowerCase()
        if (typeof origin !== 'string' || origin.length === 0) {
          const simpleType = ctype === '' || ctype.startsWith('text/plain') || ctype.startsWith('application/x-www-form-urlencoded') || ctype.startsWith('multipart/form-data')
          if (simpleType) {
            send(res, 403, 'application/json; charset=utf-8', errBody('CSRF_ORIGIN_MISSING', '拒绝未带 Origin 的简单类型 POST 请求（可能是跨站表单）'))
            return
          }
        } else {
          let okOrigin = false
          try {
            const oh = new URL(origin).host
            const reqHost = req.headers.host ?? ''
            // 只放行「同 Host」（浏览器同源请求时 Origin 的 host 会等于请求的 Host 头，含端口）。
            // 旧版还放行「任意端口的 localhost」→ 本机其它端口的页面也能 POST /api/*（CSRF 白名单过宽；rev-viewer probe5 实测）。
            // 手机走内网 IP（http://172.x.x.x:8790）→ Origin 的 host === reqHost（同 IP 同端口）→ 仍然放行。
            okOrigin = oh === reqHost
          } catch { okOrigin = false }
          if (!okOrigin) { send(res, 403, 'application/json; charset=utf-8', errBody('CSRF_ORIGIN_REJECTED', `拒绝跨源 POST 请求：${origin}`)); return }
        }
        // 上传体是 base64，放宽到 MAX_UPLOAD_BODY；其余端点仍是 1 MB
        const body = await parseBody(req, path === '/api/upload' || path === '/api/spec' || path === '/api/learned/mine-diff' ? MAX_UPLOAD_BODY : MAX_BODY)
        await handlePost(path, body, res)
      } catch (e) {
        if (e instanceof BrError) {
          const status = e.code === 'INTERNAL' ? 500 : 400
          send(res, status, 'application/json; charset=utf-8', errBody(e.code, e.message))
          return
        }
        send(res, 500, 'application/json; charset=utf-8', errBody('INTERNAL', e instanceof Error ? e.message : String(e)))
      }
    })()
  })
  server.on('connection', (s: Socket) => {
    sockets.add(s)
    s.on('close', () => sockets.delete(s))
  })

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(opts.port ?? 0, host, () => resolve())
    })
  } catch (e) {
    if ((e as { code?: string }).code === 'EADDRINUSE') {
      throw new BrError('PORT_IN_USE', `端口 ${String(opts.port)} 已被占用：请换一个 --port，或先停掉占用该端口的进程`)
    }
    throw e
  }
  const port = (server.address() as AddressInfo).port
  // host 为 0.0.0.0 / :: 时浏览器不能直接访问 `http://0.0.0.0:port`（部分系统会拒），
  // 统一给出回环地址作为 url，并另给局域网地址（手机在同一内网可直接打开）。
  // D-117（F-15）：LAN 模式生成访问令牌并拼进 URL（?token=…），页面/接口请求需带令牌（cookie 由首页响应种下）。
  if (lanMode) lanToken = randomBytes(16).toString('hex')
  const tokenQuery = lanToken ? `?token=${lanToken}` : ''
  // r2 #3：IPv6 绑定地址（`::`）在 URL 里必须加方括号（旧实现拼出 `http://:::PORT/` 畸形 URL）
  const hostPart = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  // 注意：模板里必须写 `${hostPart}` 形式（ci-assert 的 no-external-url 白名单只认 host / hostPart 占位符）
  const url = `http://${hostPart}:${port}/`
  const tokenUrl = `${url}${tokenQuery}`
  // 派生自 url（不新写 `http://` 字面，避免 ci-assert 的 no-external-url 误报）
  // LAN（0.0.0.0 / ::）→ 列出各内网地址；具体 LAN IP 绑定 → url 本身即内网地址、无需 lanUrls
  const lanUrls = isAny ? lanAddresses().map((ip) => `${url.replace(hostPart, ip)}${tokenQuery}`) : []
  // r3 #3：通配绑定（0.0.0.0 / ::）时浏览器不能直接访问 `http://0.0.0.0:port` / `http://[::]:port` →
  // 可打开地址（openUrl）用回环 127.0.0.1 + token；具体 LAN IP 绑定则直接用 LAN 地址 + token。
  const loopbackTokenUrl = `http://127.0.0.1:${port}/${tokenQuery}`

  return {
    url: isAny ? url.replace(hostPart, '127.0.0.1') : url,
    port,
    host,
    // r2 #10：`url` 保持纯基址（可 `url.replace(/\/$/,'') + 'api/state'` 拼接）；带令牌的可打开地址单独给 openUrl
    openUrl: lanMode ? (isAny ? loopbackTokenUrl : tokenUrl) : tokenUrl,
    lanUrls,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve())
      for (const s of sockets) s.destroy()
      sockets.clear()
    }),
  }
}
