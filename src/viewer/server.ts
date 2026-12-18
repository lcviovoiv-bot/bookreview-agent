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
import { existsSync, readFileSync } from 'node:fs'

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
import type { ViewerState } from './state.ts'

export interface ViewerServerOptions { outDir: string; host?: string; port?: number }
export interface ViewerServer { url: string; port: number; close(): Promise<void> }

const MAX_BODY = 1024 * 1024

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

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) {
        reject(new BrError('BODY_TOO_LARGE', '请求体超过 1 MB 上限'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', e => reject(e))
  })
}

async function parseBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req)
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
  const paths = runPaths(opts.outDir)
  if (!existsSync(paths.review)) throw new BrError('NO_REVIEW', `缺少 ${OutLayout.review}：${paths.review}`)
  if (!existsSync(paths.bookmap)) throw new BrError('NO_BOOKMAP', `缺少 ${OutLayout.bookmap}：${paths.bookmap}`)

  const reviewRaw = readFileSync(paths.review, 'utf8')
  const state: SrvState = {
    bm: readJson<BookMap>(paths.bookmap),
    snapshot: readJson<ReviewDocument>(paths.review),
    actions: [],
    effective: null as unknown as EffectiveDocument,
    format: null,
    reviewSha256: sha256(reviewRaw),
    warning: null,
  }
  const lenient = readActionsLenient(paths.actions)
  state.actions = lenient.actions
  state.warning = lenient.warning // 调用方（run-review / serve）据此把告警记进 meta / audit.json

  const fmt: FormatState = { decisions: [] }
  let hasFormat = false
  if (existsSync(paths.formatRequest)) { fmt.request = readJson(paths.formatRequest); hasFormat = true }
  if (existsSync(paths.formatPlan)) { fmt.plan = readJson(paths.formatPlan); hasFormat = true }
  if (existsSync(paths.formatDecisions)) { fmt.decisions = readJsonl(paths.formatDecisions); hasFormat = true }
  state.format = hasFormat ? fmt : null
  state.effective = replay(state.snapshot, state.actions, REPLAY_OPTS)

  const viewerState = (): ViewerState => ({
    bm: state.bm,
    effective: state.effective,
    actions: state.actions,
    bookTitle: state.snapshot.bookTitle ?? state.bm.title ?? '',
    bookId: state.snapshot.bookId ?? state.bm.bookId ?? '',
    sourcePath: state.bm.sourcePath,
    outDir: opts.outDir,
    format: state.format,
  })

  const meta = () => ({
    bookId: state.snapshot.bookId,
    bookTitle: state.snapshot.bookTitle,
    asOf: state.snapshot.asOf,
    actionsCount: state.actions.length,
    format: {
      hasRequest: state.format?.request != null,
      hasPlan: state.format?.plan != null,
      decisions: state.format?.decisions.length ?? 0,
    },
    reviewSha256: state.reviewSha256,
    ...(state.warning ? { actionsWarning: state.warning } : {}),
  })

  const findComment = (id: unknown): ReviewComment => {
    const c = state.snapshot.comments.find(x => x.commentId === id)
    if (!c) throw bad('COMMENT_NOT_FOUND', `不存在的 commentId=${String(id)}`)
    return c
  }

  /** 追加一条动作并重放；先干跑（不写盘）校验，通过才落盘。 */
  const applyInput = (input: Record<string, unknown>): { rec: ActionRecord; effective: EffectiveDocument } => {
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

  const handlePost = async (path: string, body: Record<string, unknown>, res: ServerResponse): Promise<void> => {
    switch (path) {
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
          if (path === '/api/state') { sendJson(res, 200, { effective: state.effective, actions: state.actions, meta: meta() }); return }
          send(res, 404, 'application/json; charset=utf-8', errBody('NOT_FOUND'))
          return
        }
        if (method !== 'POST') { send(res, 405, 'application/json; charset=utf-8', errBody('METHOD_NOT_ALLOWED')); return }
        const body = await parseBody(req)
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
