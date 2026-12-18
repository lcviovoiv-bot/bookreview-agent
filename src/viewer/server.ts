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
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Socket } from 'node:net'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import type { ActionRecord, BookMap, EffectiveDocument, ReviewComment, ReviewDocument, Severity } from '../contracts.ts'
import { canOverrideSeverity, computeVerdict, defaultConfirmSeverity } from '../fuse/index.ts'
import { appendAction, readActionsLenient } from '../store/actions.ts'
import { replay } from '../store/effective.ts'
import type { AnyActionRecord } from '../store/effective.ts'
import { applyEditToBlock, recomputeOffsets } from '../store/offsets.ts'
import type { OffsetComment } from '../store/offsets.ts'
import { OutLayout, runPaths } from '../store/run-dir.ts'
import { nowIso } from '../util/date.ts'
import { BrError } from '../util/errors.ts'
import { sha256 } from '../util/hash.ts'
import { appendJsonl, readJson, readJsonl, writeJson } from '../util/json.ts'
import { renderWorkspaceHtml } from './render.ts'
import { MAX_UPLOAD_BYTES, ReviewJobRunner, UPLOAD_EXTS, expectedCheckpoints, saveUpload } from './upload.ts'
import type { ViewerState } from './state.ts'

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
}
export interface ViewerServer { url: string; port: number; close(): Promise<void> }

const MAX_BODY = 1024 * 1024
/** 上传体是 base64（膨胀 4/3）：上限 = MAX_UPLOAD_BYTES × 4/3 + 余量。 */
const MAX_UPLOAD_BODY = Math.ceil(MAX_UPLOAD_BYTES * 4 / 3) + 64 * 1024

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
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' })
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
  })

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
  const applyInput = (input: Record<string, unknown>): { rec: ActionRecord; effective: EffectiveDocument } => {
    requireLoaded()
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
    const rec = appendAction(paths.actions, { ...input, source: 'ui' } as never)
    state.actions = readActionsLenient(paths.actions).actions
    state.effective = replay(state.snapshot, state.actions, REPLAY_OPTS)
    writeJson(paths.effective, state.effective)
    // review.json 只读快照：写完 effective 复核 sha256，变了即视为内部错误
    if (sha256(readFileSync(paths.review, 'utf8')) !== state.reviewSha256) {
      throw new BrError('INTERNAL', 'review.json 在写入有效视图期间被改动')
    }
    return { rec, effective: state.effective }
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
    const blockText = block.text ?? ''
    const before = body.before as { blockId: string; charStart: number; charEnd: number; text: string } | undefined
    const after = body.after as { blockId: string; charStart: number; charEnd: number; text: string } | undefined
    if (!before || !after) throw bad('ACTION_INVALID', 'edit 必带 before / after')
    if (before.blockId !== anchor.blockId || after.blockId !== anchor.blockId) {
      throw bad('ACTION_INVALID', 'before.blockId / after.blockId 必须等于 anchor.blockId（只允许块内编辑）')
    }
    if (blockText.slice(before.charStart, before.charEnd) !== before.text) {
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
  const workspaceDir = opts.workspaceDir ?? join(opts.outDir, '.workspace')
  const jobs = new ReviewJobRunner()
  const envOr = (name: string, fallback: string): string => {
    const v = process.env[name]
    return v && v.trim() ? v : fallback
  }
  const llmBaseUrl = opts.baseUrl ?? envOr('BOOKREVIEW_BASE_URL', 'http://127.0.0.1:8000/v1')
  const llmModel = opts.model ?? envOr('BOOKREVIEW_MODEL', 'dsapi')
  const llmApiKey = opts.apiKey ?? process.env.BOOKREVIEW_API_KEY
  const packsDir = opts.packsDir ?? 'packs'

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
    const asOf = typeof body.asOf === 'string' && body.asOf.trim() ? body.asOf.trim() : new Date().toISOString().slice(0, 10)
    // **baseUrl / model 可由前端覆盖，但 baseUrl 只允许回环地址**（D-050）：
    // 服务端会带着环境变量里的 `BOOKREVIEW_API_KEY` 向该 URL 发 POST——若允许任意外域，
    // 本机任何进程（或被诱导打开的网页）都能借 `/api/review` 把 key 导向外部主机。
    // 真实 dsapi 若在其它主机，必须在起服务时用 `--base-url` / `BOOKREVIEW_BASE_URL` 指定。
    const wantBase = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : ''
    let baseUrl = llmBaseUrl
    if (wantBase !== '') {
      let host = ''
      try { host = new URL(wantBase).host } catch { throw new BrError('LLM_BAD_BASE_URL', `baseUrl 不是合法 URL：${wantBase}`) }
      const loopback = /^127\.0\.0\.1(:\d+)?$/.test(host) || /^localhost(:\d+)?$/i.test(host) || /^\[::1\](:\d+)?$/.test(host)
      if (!loopback) {
        throw new BrError('BASE_URL_NOT_ALLOWED', `浏览器只能覆盖回环端点（127.0.0.1 / localhost / [::1]），收到 ${host}；其它主机请在起服务时用 --base-url 指定`)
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

    const job = jobs.start({
      docPath, fileName, outDir, bookId,
      arm: arm as 'A' | 'A+' | 'B', precision: precision as 'accurate' | 'recall', asOf,
      baseUrl, model,
      ...(llmApiKey ? { apiKey: llmApiKey } : {}),
      packsDir,
      total,
    })
    sendJson(res, 202, { ok: true, job })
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
      // 已有别的书在工作台里：切到刚审完的这本
      try { loadInto(job.outDir) } catch { /* 保留当前书，前端会看到 job.outDir */ }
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
        const { rec, effective } = applyInput(body.action === 'edit' ? editInputFrom(body) : actionInputFrom(body))
        sendJson(res, 200, { ok: true, actionId: rec.actionId, seq: rec.seq, effective })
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
        const { rec, effective } = applyInput(actionInputFrom({ ...body, action: 'batch_adopt', commentIds: ids }))
        sendJson(res, 200, { ok: true, actionId: rec.actionId, seq: rec.seq, effective })
        return
      }
      case '/api/undo': {
        let target = typeof body.targetActionId === 'string' && body.targetActionId ? body.targetActionId : ''
        if (!target) {
          const last = [...state.actions].reverse().find(a => a.action !== 'undo')
          if (!last) throw bad('UNDO_TARGET_MISSING', '没有可撤销的动作')
          target = last.actionId
        }
        const { rec, effective } = applyInput(actionInputFrom({ targetActionId: target, action: 'undo' }))
        sendJson(res, 200, { ok: true, actionId: rec.actionId, seq: rec.seq, effective })
        return
      }
      case '/api/edit': {
        const { rec, effective } = applyInput(editInputFrom(body))
        sendJson(res, 200, { ok: true, actionId: rec.actionId, seq: rec.seq, effective })
        return
      }
      case '/api/seen': {
        const c = findComment(body.commentId)
        if (c.triage !== 'risk') throw bad('SEEN_INVALID', `seen 仅适用于 risk 待核条目（${c.commentId} 的 triage=${c.triage}）`)
        const { rec, effective } = applyInput(actionInputFrom({ commentId: c.commentId, action: 'seen' }))
        sendJson(res, 200, { ok: true, actionId: rec.actionId, seq: rec.seq, effective })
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
        const { rec, effective } = applyInput(actionInputFrom({ commentId: c.commentId, action: 'override_severity', severityOverride: next, reason }))
        sendJson(res, 200, { ok: true, actionId: rec.actionId, seq: rec.seq, effective })
        return
      }
      case '/api/mark_needs_fix': {
        const c = findComment(body.commentId)
        if (!(c.origin === 'rule_k' && c.ruleTag === 'banned_word_legit_quote' && c.triage === 'hint')) {
          throw bad('MARK_NEEDS_FIX_INVALID', 'mark_needs_fix 仅适用于初始 hint 的 rule_k 禁用词合理引用行')
        }
        const { rec, effective } = applyInput(actionInputFrom({ commentId: c.commentId, action: 'mark_needs_fix' }))
        sendJson(res, 200, { ok: true, actionId: rec.actionId, seq: rec.seq, effective })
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

  const sockets = new Set<Socket>()
  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const path = url.pathname
      const method = (req.method ?? 'GET').toUpperCase()
      try {
        if (method === 'GET') {
          if (path === '/') { send(res, 200, 'text/html; charset=utf-8', renderWorkspaceHtml(viewerState())); return }
          if (path === '/api/state') {
            sendJson(res, 200, {
              loaded,
              effective: loaded ? state.effective : null,
              actions: loaded ? state.actions : [],
              meta: meta(),
              upload: { maxBytes: MAX_UPLOAD_BYTES, exts: UPLOAD_EXTS, job: jobs.refresh() },
            })
            return
          }
          send(res, 404, 'application/json; charset=utf-8', errBody('NOT_FOUND'))
          return
        }
        if (method !== 'POST') { send(res, 405, 'application/json; charset=utf-8', errBody('METHOD_NOT_ALLOWED')); return }
        // 上传体是 base64，放宽到 MAX_UPLOAD_BODY；其余端点仍是 1 MB
        const body = await parseBody(req, path === '/api/upload' ? MAX_UPLOAD_BODY : MAX_BODY)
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

  const host = opts.host ?? '127.0.0.1'
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port ?? 0, host, () => resolve())
  })
  const port = (server.address() as AddressInfo).port
  const url = `http://${host}:${port}/`

  return {
    url,
    port,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve())
      for (const s of sockets) s.destroy()
      sockets.clear()
    }),
  }
}
