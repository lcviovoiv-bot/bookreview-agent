/**
 * src/viewer/upload.ts —— 浏览器端「上传书稿 → 发起审阅」的落盘与作业编排。
 *
 * ## 为什么需要
 * 方案 v1.7 §8A 只定义了**双栏编辑工作台**（消费已跑完的 `out/<bookId>/` 产物），
 * 没有定义「上传 / 发起审阅」的 Web 入口——审阅原本只能由 CLI 发起。本模块补上这条链路的**服务端**部分，
 * 让编辑在浏览器里完成「传文件 → 审阅 → 工作台」全流程。
 *
 * ## 边界（不得越界）
 *  1. **不碰红线**：`review.json` 仍只读；`actions.jsonl` 仍是唯一用户写入口；本模块只写
 *     `<workspace>/uploads/`（原文件）与 `<workspace>/runs/<bookId>/`（runReview 的产物目录）。
 *  2. **apiKey 不落盘**：只透传给 `runReview` → `LlmClient`（内存）；不写任何产物、不回显给前端。
 *  3. **不引网络库**：本模块**不 import `node:http`**（ci-assert 的 `no-network-in-runtime` 只放行
 *     `src/viewer/server.ts`）；HTTP 解析在 server.ts。
 *  4. **只接受已知扩展名**：不靠 `detectFormat` 的魔数兜底——让用户明确知道支持什么格式。
 *  5. **上传文件不覆盖**：同名加 `-2` / `-3` 后缀（与 format 支线的 outputPath 撞名策略同口径）。
 *
 * ## 作业模型
 * 审阅可能跑几分钟到二十几分钟（真实 dsapi 下 132 次调用 × 数秒/次），所以**不能同步等**：
 * `POST /api/review` 立刻返回 `202` + `jobId`，前端轮询 `GET /api/review/status`。
 * 进度用**检查点文件数**做分子（`checkpoint/` 下每完成一个 S2/S4/S5/S6 单元落一个文件），
 * 分母在启动前由 `parseDocument` + `sliceWindows` 算出（`3N + W + 12`，arm B）。
 *
 * 运行时：Node 24 原生 TS（仅可擦除语法），只用 node:* 与仓内相对导入（带 .ts）。
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'

import { BrError } from '../util/errors.ts'
import { sha256 } from '../util/hash.ts'

/** 允许上传的扩展名（小写，含点）。与 `src/doc/index.ts` 的 `detectFormat` 支持集一致。 */
export const UPLOAD_EXTS: readonly string[] = ['.docx', '.epub', '.pdf', '.md', '.markdown', '.txt']

/** 单个上传文件的字节上限（解码后）。30 万字 docx 压缩后约 200 KB，32 MB 留足余量。 */
export const MAX_UPLOAD_BYTES = 32 * 1024 * 1024

export interface SavedUpload {
  /** 落盘绝对路径 */
  path: string
  /** 落盘文件名（已清洗） */
  fileName: string
  /** 解码后的字节数 */
  bytes: number
  /** 内容 sha256（与 parseDocument 内部算的一致，可用于去重提示） */
  sha256: string
}

/**
 * 把 base64 上传体落盘到 `<workspaceDir>/uploads/`。
 *
 * - 文件名清洗：只取 basename、去掉路径分隔符与控制字符；扩展名不在白名单 → 400；
 * - 大小护栏：解码后 > `MAX_UPLOAD_BYTES` → 400（前端先自查，服务端再兜一层）；
 * - 同名不覆盖：追加 `-2` / `-3`…；
 * - 目录穿越：`..` / 绝对路径一律拒绝（basename 之后不可能越界，但仍显式拒一次）。
 */
export function saveUpload(workspaceDir: string, rawName: unknown, base64: unknown): SavedUpload {
  if (typeof rawName !== 'string' || rawName.trim() === '') {
    throw new BrError('UPLOAD_BAD_NAME', '缺少文件名')
  }
  if (typeof base64 !== 'string' || base64.trim() === '') {
    throw new BrError('UPLOAD_EMPTY', '文件内容为空')
  }
  // 允许带 data URL 前缀（`data:...;base64,XXXX`）
  const payload = base64.includes(';base64,') ? base64.slice(base64.indexOf(';base64,') + 8) : base64
  const name = basename(rawName.trim()).replace(/[\u0000-\u001f\u007f]/g, '')
  if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    throw new BrError('UPLOAD_BAD_NAME', `文件名不合法：${rawName}`)
  }
  const ext = extname(name).toLowerCase()
  if (!UPLOAD_EXTS.includes(ext)) {
    throw new BrError('UPLOAD_BAD_EXT', `不支持的格式 ${ext || '（无扩展名）'}；支持 ${UPLOAD_EXTS.join(' / ')}`)
  }
  const buf = Buffer.from(payload, 'base64')
  if (buf.length === 0) throw new BrError('UPLOAD_EMPTY', '文件内容为空（base64 解码后 0 字节）')
  if (buf.length > MAX_UPLOAD_BYTES) {
    throw new BrError('UPLOAD_TOO_LARGE', `文件 ${buf.length} 字节，超过上限 ${MAX_UPLOAD_BYTES} 字节（${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB）`)
  }

  const dir = resolve(workspaceDir, 'uploads')
  mkdirSync(dir, { recursive: true })
  // 同名不覆盖：foo.docx → foo-2.docx → foo-3.docx
  const stem = name.slice(0, name.length - ext.length)
  let fileName = name
  for (let n = 2; existsSync(join(dir, fileName)); n++) fileName = `${stem}-${n}${ext}`
  const path = join(dir, fileName)
  writeFileSync(path, buf)
  return { path, fileName, bytes: buf.length, sha256: sha256(buf) }
}

// ---------------------------------------------------------------- 审阅作业

export type JobStatus = 'idle' | 'running' | 'done' | 'error'

export interface ReviewJob {
  jobId: string
  status: JobStatus
  /** 上传文件绝对路径 */
  docPath: string
  fileName: string
  /** 本次审阅的产物目录（完成后工作台切到它） */
  outDir: string
  bookId: string
  arm: 'A' | 'A+' | 'B'
  precision: 'accurate' | 'recall'
  asOf: string
  startedAt: string
  finishedAt: string | null
  /** 进度分子（已落检查点数）/ 分母（预期总数）；arm A 无 LLM 调用 → 分母 0 */
  done: number
  total: number
  /** 当前阶段（人读） */
  phase: string
  error: string | null
  /** 完成后的摘要（baseCalls / 批注数等） */
  summary: Record<string, unknown> | null
}

/** 检查点文件计数 → 进度分子。目录不存在返回 0。 */
export function countCheckpoints(outDir: string): number {
  try {
    return readdirSync(join(outDir, 'checkpoint')).filter((f) => f.endsWith('.json')).length
  } catch {
    return 0
  }
}

/**
 * arm B 的预期检查点总数：`S2` 1 书卡 + N 章卡 + N 台账，`S4` W 窗，`S5` N 章，`S6` 11 通道
 * = `3N + W + 12`（与调用账 `3N + 7W + 12` 同源，但这里是**文件数**不是调用数）。
 * arm A / A+ 不落 LLM 检查点 → 0（前端显示「机械层 + K 包，无 LLM 调用」）。
 */
export function expectedCheckpoints(arm: string, chapters: number, windows: number): number {
  if (arm !== 'B') return 0
  return 3 * chapters + windows + 12
}

/** 进度阶段文案（按检查点文件名前缀粗分）。 */
export function phaseOf(outDir: string): string {
  let names: string[] = []
  try {
    names = readdirSync(join(outDir, 'checkpoint'))
  } catch {
    return '准备中'
  }
  if (names.length === 0) return 'S0–S3 解析与机械层'
  let s2 = 0, s4 = 0, s5 = 0, s6 = 0
  for (const n of names) {
    if (n.startsWith('S2_')) s2++
    else if (n.startsWith('S4_')) s4++
    else if (n.startsWith('S5_')) s5++
    else if (n.startsWith('S6_')) s6++
  }
  if (s6 > 0) return 'S6 全书通道'
  if (s5 > 0) return 'S5 章级归并'
  if (s4 > 0) return 'S4 窗口评审'
  if (s2 > 0) return 'S2 章卡与台账'
  return 'S0–S3 解析与机械层'
}

/** 作业状态容器（单进程单作业：本地单机工具，不做并发作业）。 */
export class ReviewJobRunner {
  private job: ReviewJob | null = null
  private seq = 0

  get current(): ReviewJob | null {
    return this.job
  }

  /** 是否已有作业在跑（拒绝并发提交）。 */
  get busy(): boolean {
    return this.job?.status === 'running'
  }

  /** 启动一个审阅作业；立刻返回（不 await 审阅本身）。 */
  start(input: {
    docPath: string
    fileName: string
    outDir: string
    bookId: string
    arm: 'A' | 'A+' | 'B'
    precision: 'accurate' | 'recall'
    asOf: string
    baseUrl: string
    model: string
    apiKey?: string
    packsDir?: string
    /** 预期检查点总数（调用方先 parse 算 N / W） */
    total: number
    /** 实际执行（注入以便测试；缺省动态 import run-review） */
    run?: (o: Record<string, unknown>) => Promise<Record<string, unknown>>
  }): ReviewJob {
    if (this.busy) throw new BrError('JOB_BUSY', '已有审阅在跑，请等它结束或刷新页面')
    this.seq += 1
    const job: ReviewJob = {
      jobId: `job-${this.seq}`,
      status: 'running',
      docPath: input.docPath,
      fileName: input.fileName,
      outDir: input.outDir,
      bookId: input.bookId,
      arm: input.arm,
      precision: input.precision,
      asOf: input.asOf,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      done: 0,
      total: input.total,
      phase: 'S0–S3 解析与机械层',
      error: null,
      summary: null,
    }
    this.job = job

    const exec = input.run ?? (async (o: Record<string, unknown>) => {
      const mod = (await import('../agents/run-review.ts')) as unknown as {
        runReview: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>
      }
      return await mod.runReview(o)
    })

    void (async () => {
      try {
        const res = await exec({
          docPath: input.docPath,
          outDir: input.outDir,
          baseUrl: input.baseUrl,
          model: input.model,
          ...(input.apiKey ? { apiKey: input.apiKey } : {}),
          asOf: input.asOf,
          arm: input.arm,
          precision: input.precision,
          ...(input.packsDir ? { packsDir: input.packsDir } : {}),
        })
        job.status = 'done'
        job.finishedAt = new Date().toISOString()
        job.done = job.total
        job.phase = '完成'
        job.summary = {
          arm: res.arm,
          bookId: res.bookId,
          baseCalls: (res.calls as { baseCalls?: number } | undefined)?.baseCalls ?? null,
          retryCalls: (res.calls as { retryCalls?: number } | undefined)?.retryCalls ?? null,
          mergeCalls: res.mergeCalls ?? null,
          parseRefCalls: res.parseRefCalls ?? null,
          authAborted: res.authAborted ?? false,
          comments: (res.doc as { comments?: unknown[] } | undefined)?.comments?.length ?? null,
          unfinishedWindows: (res.unfinishedWindows as unknown[] | undefined)?.length ?? 0,
          unfinishedChannels: (res.unfinishedChannels as unknown[] | undefined)?.length ?? 0,
          unfinishedMergeChapters: (res.unfinishedMergeChapters as unknown[] | undefined)?.length ?? 0,
        }
      } catch (e) {
        job.status = 'error'
        job.finishedAt = new Date().toISOString()
        job.phase = '失败'
        job.error = e instanceof Error ? `${(e as { code?: string }).code ? `[${(e as { code?: string }).code}] ` : ''}${e.message}` : String(e)
      }
    })()

    return job
  }

  /** 刷新进度（running 时按检查点文件数更新 done / phase）。 */
  refresh(): ReviewJob | null {
    const job = this.job
    if (!job) return null
    if (job.status === 'running') {
      job.done = Math.min(job.total, countCheckpoints(job.outDir))
      job.phase = phaseOf(job.outDir)
    }
    return { ...job }
  }
}
