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
 *  4. **书稿上传不限扩展名**：任意格式文件都允许落盘；解析阶段由 `detectFormat` 按扩展名 + 魔数识别，
 *     不支持的二进制在 Q0/审阅前给出明确报错（格式修改规范上传仍保留白名单）。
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
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'

import { assessQuality } from '../doc/quality.ts'
import { MAJOR_TOPIC_KEYWORDS, MAP_KEYWORDS } from '../compliance/rules.ts'
import { compileRequest, listRules } from '../format/rules.ts'
import { BrError } from '../util/errors.ts'
import { sha256 } from '../util/hash.ts'

/** 推荐 / 内置解析器完整支持的扩展名（小写，含点）。书稿上传本身不限制扩展名，其它格式按内容嗅探。 */
export const UPLOAD_EXTS: readonly string[] = ['.docx', '.doc', '.epub', '.pdf', '.md', '.markdown', '.txt', '.tex']

/** 格式修改规范上传栏允许的扩展名（v2.0 §3.5 ①：.md / .txt / .docx / .json）。 */
export const SPEC_UPLOAD_EXTS: readonly string[] = ['.md', '.txt', '.docx', '.json']

/** userPrompt「对文稿的额外修改建议」字数上限（v2.0 §3.5 ①：2,000 字）。 */
export const USER_PROMPT_MAX_CHARS = 2000

/** 首页快捷标签（v2.0 §3.5 ① 明确列出的四个）。 */
export const USER_PROMPT_TAGS: readonly { id: string; label: string; text: string }[] = [
  { id: 'cross-chapter-data', label: '跨章数据与表格', text: '请重点核查跨章数据与表格的一致性：同一数字、日期、表格合计在不同章节出现时必须逐一比对。' },
  { id: 'proper-nouns', label: '译名与专名统一', text: '请统一译名与专名：同一人名、地名、机构名、术语在全书不同章节的写法必须一致。' },
  { id: 'classic-exempt', label: '古籍引文豁免', text: '古籍引文与校勘记保持原貌，不做现代标点与用字规范化的改动（豁免项）。' },
  { id: 'gbt7714', label: '严查 GB/T 7714', text: '请严格按 GB/T 7714 核查参考文献题录的著录格式与正文引用配对。' },
]

/**
 * 单个上传文件的字节上限（解码后）。D-117（F-15）：此前为 0（不限制）→ 单个 POST 可无限堆内存（64 MiB 上传 RSS +472 MB）。
 * 取 64 MiB：足够容纳数十万字书稿的 docx / pdf，也不会让 base64 请求体（≈86 MiB）击穿内存。
 */
export const MAX_UPLOAD_BYTES = 64 * 1024 * 1024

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
 * - 文件名清洗：只取 basename、去掉路径分隔符与控制字符；**不限制扩展名**（任意格式书稿都可上传）；
 * - 大小护栏：解码后 > `MAX_UPLOAD_BYTES` → 400（前端先自查，服务端再兜一层）；
 * - 同名不覆盖：追加 `-2` / `-3`…；
 * - 目录穿越：`..` / 绝对路径一律拒绝（basename 之后不可能越界，但仍显式拒一次）。
 */
export function saveUpload(workspaceDir: string, rawName: unknown, base64: unknown): SavedUpload {
  return saveUploadWithExts(workspaceDir, rawName, base64, null, 'uploads')
}

/**
 * 格式修改规范上传栏落盘（v2.0 §3.5 ①）：落 `<workspaceDir>/specs/`，扩展名白名单 `SPEC_UPLOAD_EXTS`。
 * 落盘后由 `compileSpecToFormatRequest` 编译为 §8C 同源格式规则请求。
 */
export function saveSpecUpload(workspaceDir: string, rawName: unknown, base64: unknown): SavedUpload {
  return saveUploadWithExts(workspaceDir, rawName, base64, SPEC_UPLOAD_EXTS, 'specs')
}

/** 通用落盘（目录名由调用方给；`exts=null` 表示不限扩展名）。 */
export function saveUploadWithExts(
  workspaceDir: string,
  rawName: unknown,
  base64: unknown,
  exts: readonly string[] | null,
  subDir: string,
): SavedUpload {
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
  if (exts !== null && !exts.includes(ext)) {
    throw new BrError('UPLOAD_BAD_EXT', `不支持的格式 ${ext || '（无扩展名）'}；支持 ${exts.join(' / ')}`)
  }
  const buf = Buffer.from(payload, 'base64')
  if (buf.length === 0) throw new BrError('UPLOAD_EMPTY', '文件内容为空（base64 解码后 0 字节）')
  if (MAX_UPLOAD_BYTES > 0 && buf.length > MAX_UPLOAD_BYTES) {
    throw new BrError('UPLOAD_TOO_LARGE', `文件 ${buf.length} 字节，超过上限 ${MAX_UPLOAD_BYTES} 字节（${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB）`)
  }

  const dir = resolve(workspaceDir, subDir)
  mkdirSync(dir, { recursive: true })
  // 同名不覆盖：foo.docx → foo-2.docx → foo-3.docx
  const stem = name.slice(0, name.length - ext.length)
  let fileName = name
  for (let n = 2; existsSync(join(dir, fileName)); n++) fileName = `${stem}-${n}${ext}`
  const path = join(dir, fileName)
  writeFileSync(path, buf)
  return { path, fileName, bytes: buf.length, sha256: sha256(buf) }
}

// ---------------------------------------------------------------- userPrompt（v2.0 §3.5 ①）

export interface UserPromptInput {
  /** 编辑自由输入的补充指令 */
  text?: unknown
  /** 选中的快捷标签 id（可多选） */
  tags?: unknown
}

/** 归一化后的 userPrompt（记入 runtime.json；也是注入 S4/S6 提示词的原文）。 */
export interface NormalizedUserPrompt {
  text: string
  tagIds: string[]
  /** 有效字符数（已裁剪到上限内） */
  chars: number
  /** 被裁掉的字符数（>0 说明超上限） */
  truncated: number
  warnings: string[]
}

/**
 * 归一化 userPrompt：合并快捷标签文本 + 自由输入，裁到 `USER_PROMPT_MAX_CHARS` 字。
 * 纯函数、确定性；**不做语义判断**，只做长度与类型护栏（内容由编辑负责）。
 * 未知标签 id 记 warning 并忽略（不静默丢弃）。
 */
export function normalizeUserPrompt(input: UserPromptInput = {}): NormalizedUserPrompt {
  const warnings: string[] = []
  const tagIds: string[] = []
  const parts: string[] = []
  const rawTags = Array.isArray(input.tags) ? input.tags : []
  for (const t of rawTags) {
    const id = typeof t === 'string' ? t : ''
    const tag = USER_PROMPT_TAGS.find(x => x.id === id)
    if (!tag) { warnings.push(`未知快捷标签：${String(t)}（已忽略）`); continue }
    if (tagIds.includes(tag.id)) continue
    tagIds.push(tag.id)
    parts.push(tag.text)
  }
  const text = typeof input.text === 'string' ? input.text : ''
  if (text.trim() !== '') parts.push(text.trim())
  const joined = parts.join('\n')
  const truncated = Math.max(0, joined.length - USER_PROMPT_MAX_CHARS)
  const clipped = truncated > 0 ? joined.slice(0, USER_PROMPT_MAX_CHARS) : joined
  if (truncated > 0) warnings.push(`补充指令超过 ${USER_PROMPT_MAX_CHARS} 字，已裁掉 ${truncated} 字`)
  return { text: clipped, tagIds, chars: clipped.length, truncated, warnings }
}

/** 把 userPrompt 渲染成注入 S4/S6 提示词的段落（空则返回 ''，调用方据此不注入）。 */
export function userPromptSection(p: NormalizedUserPrompt | null | undefined): string {
  const text = (p?.text ?? '').trim()
  if (text === '') return ''
  return `【编辑补充指令（userPrompt）】\n${text}`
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
    /** v2.0 AUDIT-B B-7：首页 userPrompt（「对文稿的额外修改建议」）——透传 runReview 注入 S4/S6 提示词 */
    userPrompt?: string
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
          ...(input.userPrompt ? { userPrompt: input.userPrompt } : {}),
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

// ---------------------------------------------------------------- Q0 体检摘要（v2.0 §3.5 ①）

/** 上传后立刻展示的 Q0 体检摘要（确定性；全部来自解析结果 + compliance 关键词表）。 */
export interface Q0Summary {
  fileName: string
  source: string
  title: string
  chapters: number
  blocks: number
  chars: number
  /** 乱码率（0..1） */
  garbledRate: number
  /** 扫描页占比（0..1） */
  scannedRatio: number
  emptyBlocks: number
  fontDamage: boolean
  /** 是否通过 Q0 门禁（可审校） */
  acceptable: boolean
  tables: number
  footnotes: number
  /** 公式块数（OMML / tex 数学环境；解析层标 excluded:'code' 的数学块 + 文本特征） */
  formulas: number
  /** 地图 / 疆域 / 国界 / 政区 / 示意图 图注命中（只预警，不下结论） */
  mapCaptions: string[]
  /** 重大选题关键词命中（只预警） */
  majorTopics: string[]
  warnings: string[]
}

interface ParsedLike {
  source?: string
  title?: string
  chapters?: { blocks?: unknown[] }[]
  blocks?: { type?: string; text?: string; excluded?: string }[]
  diagnostics?: { pages?: number; scannedPages?: number; fontDamage?: boolean; notes?: string[] }
  scanned?: boolean
}

/**
 * 由解析结果产出 Q0 体检摘要（纯函数）。
 *
 * 口径：
 *  - 乱码率 / 扫描页 / 空块 / 字体损坏：与 `src/doc/quality.ts` 的 `assessQuality` **同一实现**（直接调用，不另起判定）；
 *  - 表格 / 脚注：按块类型计数；
 *  - 公式：tex 数学环境与 docx OMML 在解析层标 `excluded:'code'`；这里只在**文本特征**上补一层确定性识别
 *    （含 `=` 且含 LaTeX 控制序列或上下标记号的块），只做计数展示，不参与任何判定；
 *  - 地图图注 / 重大选题：复用 `src/compliance/rules.ts` 的关键词表，只作预警（triage: risk 的上游信号）。
 */
export function q0Summary(parsed: ParsedLike, fileName: string): Q0Summary {
  const blocks = Array.isArray(parsed.blocks) ? parsed.blocks : []
  const texts = blocks.map(b => (typeof b.text === 'string' ? b.text : ''))
  const chars = texts.reduce((a, t) => a + t.length, 0)
  const count = (pred: (b: { type?: string; excluded?: string; text?: string }) => boolean): number => blocks.filter(pred).length
  const formulaRe = /\\[a-zA-Z]{2,}|\$[^$]{1,200}\$|[∑∫√±×÷≤≥≠]/
  const mapHits = new Set<string>()
  const topicHits = new Set<string>()
  for (const t of texts) {
    for (const k of MAP_KEYWORDS) if (t.includes(k)) mapHits.add(k)
    for (const k of MAJOR_TOPIC_KEYWORDS) if (t.includes(k)) topicHits.add(k)
  }
  const quality = assessQuality(parsed as never)
  const warnings = [...quality.warnings]
  if (mapHits.size > 0) warnings.push(`检出地图 / 疆域类表述 ${mapHits.size} 类：须核查版权页与图注是否有合法审图号（待核，不下结论）`)
  if (topicHits.size > 0) warnings.push(`检出重大选题关键词 ${topicHits.size} 类：须确认是否已履行重大选题备案（待核，不下结论）`)
  return {
    fileName,
    source: parsed.source ?? '',
    title: parsed.title ?? '',
    chapters: Array.isArray(parsed.chapters) ? parsed.chapters.length : 0,
    blocks: blocks.length,
    chars,
    garbledRate: quality.garbledRate,
    scannedRatio: quality.scannedRatio,
    emptyBlocks: quality.emptyBlocks,
    fontDamage: quality.fontDamage,
    acceptable: quality.acceptable,
    tables: count(b => b.type === 'table'),
    footnotes: count(b => b.type === 'footnote'),
    formulas: count(b => b.type === 'formula' || (b.excluded === 'code' && formulaRe.test(b.text ?? '')) || formulaRe.test(b.text ?? '')),
    mapCaptions: [...mapHits],
    majorTopics: [...topicHits],
    warnings,
  }
}

// ---------------------------------------------------------------- 格式规范编译（v2.0 §3.5 ①「编译为 §8C 同源格式规则」）

/** 编译结果（与 `src/format/rules.ts` 的 `CompiledRequest` 同形 + 溯源）。 */
export interface SpecCompileResult {
  request: Record<string, unknown>
  /** 命中的 F-* 规则（来自 FORMAT_RULES 目录） */
  ruleIds: string[]
  warnings: string[]
  sourceFile: string
}

const SPEC_RULE_HINTS: readonly { ruleId: string; keywords: readonly string[] }[] = [
  { ruleId: 'F-QUOTE-CURLY', keywords: ['引号', '弯引号', '直引号'] },
  { ruleId: 'F-BRACKET-HALF2FULL', keywords: ['括号', '全角括号', '半角括号'] },
  { ruleId: 'F-ELLIPSIS', keywords: ['省略号'] },
  { ruleId: 'F-DASH', keywords: ['破折号'] },
  { ruleId: 'F-PUNCT-WIDTH', keywords: ['标点', '全角标点', '半角标点'] },
  { ruleId: 'F-SPACE-CJK-LATIN', keywords: ['中英文空格', '中西文空格', '盘古之白'] },
  { ruleId: 'F-SPACE-REDUNDANT', keywords: ['冗余空格', '多余空格', '连续空格'] },
  { ruleId: 'F-NUM-THOUSAND', keywords: ['千分位'] },
  { ruleId: 'F-UNIT-SPACE', keywords: ['单位', '计量'] },
  { ruleId: 'F-SEQ-STYLE', keywords: ['序号', '层级', '编号样式'] },
  { ruleId: 'F-DATE-FORMAT', keywords: ['日期'] },
  { ruleId: 'F-REF-GBT7714', keywords: ['题录', '参考文献', 'GB/T 7714', 'GB/T7714'] },
  { ruleId: 'F-LITERAL-PAIR', keywords: ['字面替换', '对照表', '替换对'] },
]

/**
 * 把「格式修改规范」文本编译成 §8C 同源格式规则请求。
 *
 * - `.json` 规范：直接当 `FormatRequest`（`rules[].ruleId` 必须是 13 条 F-* 之一）交 `compileRequest` 校验；
 * - 文本规范（.md / .txt / .docx 抽出的纯文本）：按关键词命中 F-* 目录，**不做任何独立判定**——
 *   具体命中判定仍由 `src/format/rules.ts` → `src/mechanical/rules` 同源执行；
 * - 规范里显式写了 `F-XXX` 规则号的，以显式号为准（关键词只是兜底）。
 * 编译失败（未知规则 / 非法参数）→ 抛 `BrError('FORMAT_REQUEST_INVALID')`（由调用方回显给编辑）。
 */
export function compileSpecToFormatRequest(text: string, opts: { requestId: string; sourceFile: string; title?: string }): SpecCompileResult {
  const warnings: string[] = []
  const body = String(text ?? '')
  const explicit = [...body.matchAll(/\bF-[A-Z0-9-]+\b/g)].map(m => m[0]!)
  const ids: string[] = []
  for (const id of explicit) if (!ids.includes(id)) ids.push(id)
  const known = new Set<string>(listRules().map(r => String(r.ruleId)))
  for (const id of [...ids]) if (!known.has(id)) { warnings.push(`规范里的 ${id} 不在 13 条 F-* 目录内（已忽略）`); ids.splice(ids.indexOf(id), 1) }
  if (ids.length === 0) {
    for (const hint of SPEC_RULE_HINTS) {
      if (hint.keywords.some(k => body.includes(k))) ids.push(hint.ruleId)
    }
  }
  if (ids.length === 0) {
    throw new BrError('FORMAT_REQUEST_INVALID', '规范里没有识别到任何格式规则（可写「引号统一」「千分位」等，或直接写 F-* 规则号）')
  }
  const request = {
    requestId: opts.requestId,
    ...(opts.title ? { title: opts.title } : {}),
    scope: { type: 'book' as const },
    outputMode: 'tracked' as const,
    rules: ids.map(ruleId => ({ ruleId })),
    note: `由格式规范文件编译：${opts.sourceFile}`,
    providedBy: 'editor',
  }
  const compiled = compileRequest(request)
  return { request: request as unknown as Record<string, unknown>, ruleIds: compiled.rules.map(r => r.ruleId), warnings, sourceFile: opts.sourceFile }
}

// ---------------------------------------------------------------- 历史书稿列表 + 断点续跑入口（v2.0 §3.5 ①）

export interface HistoryEntry {
  bookId: string
  outDir: string
  title: string
  /** 是否已产出 review.json（可进工作台） */
  hasReview: boolean
  /** 是否存在 checkpoint 目录且非空（可断点续跑） */
  resumable: boolean
  /** 已完成的检查点数 */
  checkpoints: number
  sourcePath: string | null
  /** workflow-state.json 的 currentStage（没有则 null） */
  stage: string | null
}

/**
 * 列出 `<workspaceDir>/runs/` 下已审过的书稿（确定性：按 bookId 升序）。
 * 目录读不到 → 空数组（首页不该因为一个坏目录打不开）。
 */
export function listHistory(workspaceDir: string): HistoryEntry[] {
  const runsDir = join(resolve(workspaceDir), 'runs')
  let names: string[] = []
  try {
    names = readdirSync(runsDir).filter(n => !n.startsWith('.'))
  } catch {
    return []
  }
  const out: HistoryEntry[] = []
  for (const bookId of names.slice().sort()) {
    const outDir = join(runsDir, bookId)
    let isDir = false
    try { isDir = statSync(outDir).isDirectory() } catch { isDir = false }
    if (!isDir) continue
    const checkpoints = countCheckpoints(outDir)
    let title = bookId
    let sourcePath: string | null = null
    try {
      const bm = JSON.parse(readFileSync(join(outDir, 'bookmap.json'), 'utf8')) as { title?: string; sourcePath?: string }
      if (typeof bm.title === 'string' && bm.title) title = bm.title
      if (typeof bm.sourcePath === 'string') sourcePath = bm.sourcePath
    } catch { /* 没有 bookmap 就用 bookId */ }
    let stage: string | null = null
    try {
      const wf = JSON.parse(readFileSync(join(outDir, 'workflow-state.json'), 'utf8')) as { currentStage?: string }
      if (typeof wf.currentStage === 'string') stage = wf.currentStage
    } catch { /* 未登记工作流 */ }
    out.push({
      bookId,
      outDir,
      title,
      hasReview: existsSync(join(outDir, 'review.json')),
      resumable: checkpoints > 0,
      checkpoints,
      sourcePath,
      stage,
    })
  }
  return out
}
