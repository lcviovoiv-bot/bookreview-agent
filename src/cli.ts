#!/usr/bin/env node
/**
 * src/cli.ts —— bookreview 命令行入口（lead 拥有；所有子命令在这里会合）。
 *
 * 子命令（docs/CONTRACTS.md §10）：
 *   doctor | review | serve | fix | export | export-edits | replace | learn | pack | fixture | eval | format
 *   | audit-review | audit-fix
 *
 * 全局参数：
 *   --out <dir>            输出目录（缺省 out/<bookId>/）
 *   --book-id <id>         覆盖 bookId
 *   --base-url <url>       本地 dsapi 端点（缺省读 BOOKREVIEW_BASE_URL 或 http://127.0.0.1:8000/v1）
 *   --model <name>         模型名（缺省读 BOOKREVIEW_MODEL 或 dsapi）
 *   --api-key <key>        占位即可
 *   --as-of <YYYY-MM-DD>   基准日（缺省今天；显式给出需同时给 --confirm-as-of）
 *   --arm A|A+|B           三臂（缺省 B）
 *   --precision accurate|recall
 *   --resume               断点续跑
 *   --debug                打印堆栈
 *
 * 约定：结果写 stdout（JSON 或文本），日志写 stderr；出错打印 `error[CODE]: msg` 并以非 0 退出（--debug 才打印堆栈）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 仓库根（以本文件位置锚定）：跨盘符 / 任意 cwd 下都能正确解析仓内模块路径（Windows 兼容）。 */
const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

import { BrError, errMsg } from './util/errors.ts'
import { loadDotEnvLocal } from './util/env.ts'
import { logger, setLogLevel } from './util/logger.ts'
import type { ExhaustiveAuditInput } from './report/audit.ts'

loadDotEnvLocal(REPO_ROOT)

// ---------------------------------------------------------------- 参数解析

interface Args {
  _: string[]
  flags: Record<string, string | boolean>
}

function parseArgs(argv: string[]): Args {
  const _: string[] = []
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (!a.startsWith('--')) { _.push(a); continue }
    const eq = a.indexOf('=')
    if (eq > 0) { flags[a.slice(2, eq)] = a.slice(eq + 1); continue }
    const key = a.slice(2)
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) { flags[key] = next; i++ } else flags[key] = true
  }
  return { _, flags }
}

function str(v: string | boolean | undefined): string | undefined {
  return typeof v === 'string' ? v : undefined
}
function bool(v: string | boolean | undefined): boolean {
  return v === true || v === 'true' || v === '1'
}
function num(v: string | boolean | undefined): number | undefined {
  if (typeof v !== 'string') return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

const USAGE = `bookreview v1.7 —— 面向出版社编辑的离线图书审读智能体

用法：node src/cli.ts <command> [options]

命令：
  doctor                      探测本地 dsapi 端点能力 → runtime.json
  review <doc>                全流程 S0–S7（解析 → 机械层 → K 包 → 审读层 → 裁决 → 报告）
  serve                       本地双栏编辑工作台（127.0.0.1）
  fix                         改稿导出（确认通道 + 可选人工手改通道）
  replace                     仅系统替换通道（A 类 + 已确认 B 类）→ 修订痕迹 docx
  export-edits                仅人工手改通道
  export                      导出审稿意见书 / 作者问题清单 / 作者版报告 / 勘误表
  learn                       S8 反馈闭环（白名单 / 词库 / 规则候选）
  pack <verify|install|list>  知识包验签 / 安装 / 列表
  fixture                     重建合成样书夹具
  eval                        评测（植入书 + 探针）
  format                      格式调整支线（默认关闭；需 --request）
  audit-review                评审后终检
  audit-fix                   改稿后终检

通用选项：
  --out <dir>  --book-id <id>  --base-url <url>  --model <name>  --api-key <key>
  --as-of <YYYY-MM-DD>  --arm A|A+|B  --precision accurate|recall  --resume  --confirm-as-of  --exhaustive  --max-recall  --debug
`

// ---------------------------------------------------------------- 公共

function envOr(name: string, fallback: string): string {
  const v = process.env[name]
  return v && v.trim() ? v : fallback
}

function commonOpts(a: Args) {
  return {
    baseUrl: str(a.flags['base-url']) ?? envOr('BOOKREVIEW_BASE_URL', 'http://127.0.0.1:8000/v1'),
    model: str(a.flags.model) ?? envOr('BOOKREVIEW_MODEL', 'dsapi'),
    apiKey: str(a.flags['api-key']) ?? process.env.BOOKREVIEW_API_KEY,
    asOf: str(a.flags['as-of']),
    arm: str(a.flags.arm) as 'A' | 'A+' | 'B' | undefined,
    precision: str(a.flags.precision) as 'accurate' | 'recall' | undefined,
    resume: bool(a.flags.resume),
    packsDir: str(a.flags.packs) ?? envOr('BOOKREVIEW_PACKS_DIR', 'packs'),
    bookId: str(a.flags['book-id']),
    exhaustive: bool(a.flags.exhaustive) || bool(a.flags['max-recall']),
  }
}

function outJson(v: unknown): void {
  process.stdout.write(JSON.stringify(v, null, 2) + '\n')
}

/** 动态导入可选模块：缺失时抛 BrError('MODULE_MISSING')，不打印堆栈。 */
async function load<T>(spec: string): Promise<T> {
  try {
    return (await import(spec)) as T
  } catch (e) {
    throw new BrError('MODULE_MISSING', `模块不可用：${spec}（${errMsg(e)}）`)
  }
}

function readJsonFile<T>(p: string): T {
  return JSON.parse(readFileSync(p, 'utf8')) as T
}

async function resolveOutDir(a: Args, docPath?: string): Promise<string> {
  const explicit = str(a.flags.out)
  if (explicit) return resolve(explicit)
  if (docPath) {
    const { bookIdFromPath } = await load<{ bookIdFromPath: (p: string) => string }>('./structure/bookmap.ts')
    return resolve('out', str(a.flags['book-id']) ?? bookIdFromPath(docPath))
  }
  throw new BrError('CLI_ARGS', '需要 --out <dir>')
}

async function loadSnapshot(outDir: string) {
  const p = join(outDir, 'review.json')
  if (!existsSync(p)) throw new BrError('NO_REVIEW', `未找到 ${p}；先运行 review`)
  return readJsonFile<import('./contracts.ts').ReviewDocument>(p)
}

// ---------------------------------------------------------------- doctor

async function cmdDoctor(a: Args): Promise<number> {
  const o = commonOpts(a)
  const { runDoctor } = await load<typeof import('./llm/index.ts')>('./llm/index.ts')
  const { writeRuntime } = await load<typeof import('./config/runtime.ts')>('./config/runtime.ts')
  const info = await runDoctor(o.baseUrl, o.model, o.apiKey)
  const outDir = str(a.flags.out)
  if (outDir) {
    const { mkdirSync } = await import('node:fs')
    mkdirSync(resolve(outDir), { recursive: true })
    writeRuntime(resolve(outDir), info)
  }
  outJson(info)
  // rev-cli #9：结构化判活（runDoctor 的 probeOk = 至少一次 chat 2xx）。
  // 单个能力探针降级（response_format / reasoning_effort / throughput 4xx）属正常，不判死；
  // 仅全部 chat 探针失败 / 整体异常 → exit 1。
  return info.probeOk === false ? 1 : 0
}

// ---------------------------------------------------------------- review

async function cmdReview(a: Args): Promise<number> {
  const docPath = a._[1]
  if (!docPath) throw new BrError('CLI_ARGS', 'review 需要 <doc> 路径')
  const o = commonOpts(a)
  const exhaustive = o.exhaustive === true
  if (exhaustive && o.arm && o.arm !== 'B') {
    throw new BrError('CLI_ARGS', '--exhaustive 强制 arm B；与 --arm A / --arm A+ 冲突')
  }
  // 方案 §5 行 268：显式 --as-of 须确认一次（离线 CLI 用 --confirm-as-of 显式闸门替代交互确认）
  if (o.asOf && !bool(a.flags['confirm-as-of'])) {
    throw new BrError('CLI_ARGS', '显式 --as-of 需同时给出 --confirm-as-of（历史基准日会改变时政过滤与数据新鲜度判断；方案 §5 行 268）')
  }
  const outDir = await resolveOutDir(a, docPath)
  const { runReview } = await load<typeof import('./agents/run-review.ts')>('./agents/run-review.ts')
  // 若该 outDir 已有 doctor 探测结果（runtime.json），把 contextWindow / maxOutputTokens 传给单窗 token 预检；
  // 没有就用默认值（RUNTIME_DEFAULTS）。只影响告警，不影响预算。
  const { readRuntime } = await load<typeof import('./config/runtime.ts')>('./config/runtime.ts')
  let probed: { contextWindow?: number; maxOutputTokens?: number } = {}
  try {
    const rt = readRuntime(outDir)
    if (rt && rt.model === o.model) probed = { contextWindow: rt.contextWindow, maxOutputTokens: rt.maxOutputTokens }
  } catch { /* runtime.json 损坏 / 不存在：按默认值走 */ }
  const res = await runReview({
    docPath: resolve(docPath),
    outDir,
    baseUrl: o.baseUrl,
    model: o.model,
    apiKey: o.apiKey,
    asOf: o.asOf,
    asOfConfirmed: o.asOf ? bool(a.flags['confirm-as-of']) : false,
    arm: o.arm,
    precision: o.precision,
    exhaustive,
    resume: o.resume,
    packsDir: o.packsDir,
    scanOnly: bool(a.flags['scan-only']),
    bookId: o.bookId,
    ...(str(a.flags['formula-ocr']) ? { formulaOcrSidecar: resolve(str(a.flags['formula-ocr'])!) } : {}),
    ...probed,
  })
  const { auditReview } = await load<typeof import('./report/audit.ts')>('./report/audit.ts')
  const bm = readJsonFile<import('./contracts.ts').BookMap>(join(outDir, 'bookmap.json'))
  const reportMd = readFileSync(join(outDir, 'report.md'), 'utf8')
  // v2.2 exhaustive：审计必须从落盘新文件（exhaustive-stats.json / coverage-audit.json / audit.json /
  // coverage.json）构造数据；不能只靠 report.md / 内存结果。读取失败 → audit 7 条 FAIL → review exit 3。
  let exhaustiveAudit = exhaustive ? loadExhaustiveAuditInput(outDir) : undefined
  // 测试钩子（EX-04 exhaustive-cli.test.ts）：显式注入 audit 失败，验证 review 失败 → exit 3。
  // 仅设置 env=1 时生效；正常路径完全不受影响。审计读盘失败本身也会走得到同样的 exit 3。
  if (exhaustive && process.env.BOOKREVIEW_TEST_FAIL_AUDIT === '1') {
    exhaustiveAudit = failedExhaustiveInput('BOOKREVIEW_TEST_FAIL_AUDIT=1（测试注入的审计失败）')
  }
  const audit = auditReview({
    doc: res.doc!,
    bm,
    reportMd,
    unanchored: res.unanchored ?? [],
    disagreement: res.disagreement ?? [],
    unfinishedChannels: res.unfinishedChannels ?? [],
    ...(exhaustiveAudit ? { exhaustive: exhaustiveAudit } : {}),
  })
  outJson({
    outDir: res.outDir,
    bookId: res.bookId,
    arm: res.arm,
    precision: res.precision,
    asOf: res.asOf,
    calls: res.calls,
    skipped: res.skipped,
    ran: res.ran,
    fuse: res.fuse,
    comments: res.doc?.comments.length ?? 0,
    verdict: res.doc?.verdict,
    audit: { ok: audit.ok, failures: audit.failures, warnings: audit.warnings },
    warnings: res.warnings,
  })
  return audit.ok ? 0 : 3
}

// ---------------------------------------------------------------- serve

async function cmdServe(a: Args): Promise<number> {
  const outDir = await resolveOutDir(a)
  // viewer 由 B5-02 提供；用运行时路径动态导入（类型在本地声明，避免静态解析未落盘模块）
  const mod = await load<{
    createViewerServer: (o: {
      outDir: string; host?: string; port?: number; allowEmpty?: boolean
      baseUrl?: string; model?: string; apiKey?: string; packsDir?: string; ui?: 'prototype' | 'classic'
    }) => Promise<{ url: string; openUrl?: string; port: number; host?: string; lanUrls?: string[]; close(): Promise<void> }>
  }>(pathToFileURL(resolve(REPO_ROOT, 'src/viewer/index.ts')).href)
  const port = num(a.flags.port)
  const o = commonOpts(a)
  // `--new`（或该 outDir 还没有 review.json）→ 空目录起服务，浏览器里「上传 → 审阅 → 工作台」。
  // 不传 `--new` 且目录里已有审阅结果时行为与原来完全一致（直接进工作台）。
  const { existsSync } = await import('node:fs')
  const allowEmpty = bool(a.flags.new) || !existsSync(join(outDir, 'review.json'))
  const srv = await mod.createViewerServer({
    outDir,
    host: str(a.flags.host) ?? '127.0.0.1',
    port,
    allowEmpty,
    baseUrl: o.baseUrl,
    model: o.model,
    ...(o.apiKey ? { apiKey: o.apiKey } : {}),
    packsDir: o.packsDir,
    ui: str(a.flags.ui) === 'classic' ? 'classic' : 'prototype',
  })
  process.stdout.write(`serve: ${srv.openUrl ?? srv.url}${allowEmpty ? '（新建审阅：浏览器里上传书稿）' : ''}\n`)
  if (Array.isArray((srv as { lanUrls?: string[] }).lanUrls) && (srv as { lanUrls?: string[] }).lanUrls!.length > 0) {
    for (const u of (srv as { lanUrls?: string[] }).lanUrls!) process.stdout.write(`内网: ${u}（手机与电脑同一 Wi-Fi 时直接打开）\n`)
  }
  await new Promise<void>((done) => {
    const stop = () => { void srv.close().then(() => done()) }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
  })
  return 0
}

// ---------------------------------------------------------------- fix / replace / export-edits

async function cmdFix(a: Args, channel: 'both' | 'confirm' | 'human'): Promise<number> {
  const outDir = await resolveOutDir(a)
  const snapshot = await loadSnapshot(outDir)
  const { replay } = await load<typeof import('./store/effective.ts')>('./store/effective.ts')
  const { readActionsLenient } = await load<typeof import('./store/actions.ts')>('./store/actions.ts')
  const { runPaths } = await load<typeof import('./store/run-dir.ts')>('./store/run-dir.ts')
  const mod = await load<typeof import('./edit/export-from-actions.ts')>('./edit/export-from-actions.ts')
  const p = runPaths(outDir)
  const len = readActionsLenient(p.actions)
  if (len.warning) logger.warn(`actions.jsonl: ${len.warning}`)
  const effective = replay(snapshot, len.actions)
  const bm = readJsonFile<import('./contracts.ts').BookMap>(p.bookmap)
  const sourcePath = str(a.flags.source) ?? bm.sourcePath
  const mode = (str(a.flags.mode) === 'errata' ? 'errata' : 'tracked') as 'tracked' | 'errata'
  // replace 子命令走 src/edit/replace.ts 的 confirm-channel 封装（方案 §4 行 223）；
  // 其余通道（fix both / export-edits human）仍直接调 exportFromActions。
  const input = {
    effective,
    actions: len.actions,
    bm,
    sourcePath,
    outDir,
    mode,
    requireAllConfirmed: bool(a.flags['require-all-confirmed']),
    autoAdoptA: bool(a.flags['auto-adopt-a']),
  }
  const res = channel === 'confirm'
    ? await (await load<typeof import('./edit/replace.ts')>('./edit/replace.ts')).replaceFromActions({
        ...input,
        includeHumanEdits: false,
      })
    : await mod.exportFromActions({
        ...input,
        includeHumanEdits: channel === 'both' ? bool(a.flags['include-human-edits']) : true,
      })
  outJson(res)
  return res.ok ? 0 : 4
}

// ---------------------------------------------------------------- export

async function cmdExport(a: Args): Promise<number> {
  const outDir = await resolveOutDir(a)
  const snapshot = await loadSnapshot(outDir)
  const { replay } = await load<typeof import('./store/effective.ts')>('./store/effective.ts')
  const { readActionsLenient } = await load<typeof import('./store/actions.ts')>('./store/actions.ts')
  const { runPaths } = await load<typeof import('./store/run-dir.ts')>('./store/run-dir.ts')
  const rep = await load<typeof import('./report/index.ts')>('./report/index.ts')
  const p = runPaths(outDir)
  const len = readActionsLenient(p.actions)
  const doc = replay(snapshot, len.actions)
  const fmt = (str(a.flags.format) ?? 'review_letter') as 'review_letter' | 'author_list' | 'author_report' | 'errata' | 'review_exhaustive'
  const ctx: Record<string, unknown> = {}
  for (const [flag, key, file] of [
    ['quality', 'quality', 'quality.json'],
    ['coverage', 'coverage', 'coverage.json'],
    ['citation-audit', 'citationAudit', 'citation-audit.json'],
    ['disagreement', 'disagreement', 'disagreement.json'],
  ] as const) {
    if (bool(a.flags[flag]) && existsSync(join(outDir, file))) ctx[key] = readJsonFile(join(outDir, file))
  }
  const { name, content } = rep.exportReportFile(doc, fmt, ctx as never)
  const dest = str(a.flags.dest)
  if (dest) {
    const { writeFileSync, mkdirSync } = await import('node:fs')
    const { dirname } = await import('node:path')
    mkdirSync(dirname(resolve(dest)), { recursive: true })
    writeFileSync(resolve(dest), content, 'utf8')
    process.stdout.write(`export: ${resolve(dest)}\n`)
  } else {
    process.stdout.write(content)
  }
  logger.info(`export ${fmt} → ${name}`)
  return 0
}

// ---------------------------------------------------------------- learn

async function cmdLearn(a: Args): Promise<number> {
  const outDir = await resolveOutDir(a)
  const { readActionsLenient } = await load<typeof import('./store/actions.ts')>('./store/actions.ts')
  const { readJsonl } = await load<typeof import('./util/json.ts')>('./util/json.ts')
  const { runPaths } = await load<typeof import('./store/run-dir.ts')>('./store/run-dir.ts')
  const mod = await load<typeof import('./agents/learn.ts')>('./agents/learn.ts')
  const p = runPaths(outDir)
  const actions = readActionsLenient(p.actions).actions
  const changes = existsSync(p.changes) ? readJsonl<import('./edit/types.ts').ChangeRecord>(p.changes) : []
  const res = await mod.runLearn({ outDir, actions, changes })
  outJson(res)
  return 0
}

// ---------------------------------------------------------------- pack

async function cmdPack(a: Args): Promise<number> {
  const sub = a._[1] ?? 'list'
  const packsDir = str(a.flags.packs) ?? 'packs'
  const trustPath = str(a.flags.trust) ?? join(packsDir, 'trust.json')
  const installedDir = join(packsDir, 'installed')
  const { loadTrust } = await load<typeof import('./pack/trust.ts')>('./pack/trust.ts')
  const { verifyPack } = await load<typeof import('./pack/verify.ts')>('./pack/verify.ts')
  const { installPack, listInstalled } = await load<typeof import('./pack/load.ts')>('./pack/load.ts')
  if (sub === 'list') { outJson(listInstalled(installedDir)); return 0 }
  const file = a._[2]
  if (!file) throw new BrError('CLI_ARGS', `pack ${sub} 需要 <file.bpkg>`)
  const trust = loadTrust(trustPath)
  if (sub === 'verify') {
    const r = verifyPack(resolve(file), trust)
    outJson(r)
    return r.ok ? 0 : 5
  }
  if (sub === 'install') {
    const r = installPack(resolve(file), installedDir, trust)
    outJson({ record: r.record, installed: r.installed.length, signedOff: r.pack.signedOff })
    return 0
  }
  throw new BrError('CLI_ARGS', `未知 pack 子命令：${sub}（verify | install | list）`)
}

// ---------------------------------------------------------------- fixture

async function cmdFixture(): Promise<number> {
  const mod = await load<{ generateFixtures: (dir?: string) => { outDir: string; files: { name: string; bytes: number; sha256: string }[] } }>(
    pathToFileURL(resolve(REPO_ROOT, 'tools/make-fixtures.ts')).href,
  )
  const r = mod.generateFixtures()
  outJson(r)
  return 0
}

// ---------------------------------------------------------------- eval

async function cmdEval(a: Args): Promise<number> {
  const mod = await load<{ runEval?: (opts: Record<string, unknown>) => Promise<unknown> }>(
    pathToFileURL(resolve(REPO_ROOT, 'eval/eval.ts')).href,
  )
  if (typeof mod.runEval !== 'function') throw new BrError('MODULE_MISSING', 'eval/eval.ts 未导出 runEval')
  // rev-cli #7：此前只转发 outDir / mock / arm → --as-of / --precision / --packs 全丢 →
  // CLI eval 用 today() 跑，知识包过期 → kb 24/24 掉 8/24，与 gate 里的结果相反。
  const precision = str(a.flags.precision)
  const res = (await mod.runEval({
    outDir: str(a.flags.out),
    mock: bool(a.flags.mock),
    arm: str(a.flags.arm),
    ...(precision === 'accurate' || precision === 'recall' ? { precision } : {}),
    ...(str(a.flags['as-of']) ? { asOf: str(a.flags['as-of']) } : {}),
    ...(str(a.flags.packs) ? { packsDir: str(a.flags.packs) } : {}),
    ...(str(a.flags.planted) ? { plantedDir: str(a.flags.planted) } : {}),
    ...(str(a.flags.probes) ? { probesDir: str(a.flags.probes) } : {}),
    ...(a.flags['no-scenario'] ? { scenarioPath: null } : (str(a.flags.scenario) ? { scenarioPath: str(a.flags.scenario) } : {})),
  })) as { ok?: boolean } | undefined
  outJson(res)
  // rev-cli #8：此前恒 return 0 即使 ok=false → `npm run eval` 永绿（同 recheck 也恒 0，先只改 eval）
  return res && res.ok === true ? 0 : 1
}

// ---------------------------------------------------------------- format

async function cmdFormat(a: Args): Promise<number> {
  const sub = a._[1] ?? 'list-rules'
  // format 由 B5F-01 提供；本地声明最小接口形状（避免静态解析未落盘模块）
  interface FormatRequestLike { requestId: string; rules: unknown[]; scope?: unknown; outputMode?: unknown }
  interface FormatScanLike { plan: unknown[]; conflicts: unknown[]; needsReview: unknown[]; coverage: unknown; unprocessed: unknown[] }
  const mod = await load<{
    listRules: () => unknown[]
    compileRequest: (r: FormatRequestLike, overrides?: unknown[]) => { requestId: string; rules: unknown[] }
    scanBook: (bm: unknown, c: unknown, o: { includeQuotes?: boolean; effective?: unknown }) => FormatScanLike
    writePlanArtifacts: (outDir: string, id: string, scan: FormatScanLike, compiled: unknown) => string[]
    applyFormat: (o: Record<string, unknown>) => Promise<{ ok: boolean; applied: number; skipped: number; outputFile?: string; problems?: string[] }>
    rollbackFormat: (outDir: string, id: string) => { ok: boolean; reverted: number; problems: string[] }
    draftFormatSpec: (llm: unknown, text: string, outDir: string) => Promise<unknown>
  }>(pathToFileURL(resolve(REPO_ROOT, 'src/format/index.ts')).href)
  // list-rules 不需要输出目录（format 默认关闭，未给 --out 时也不建任何目录）
  if (sub === 'list-rules') { outJson(mod.listRules()); return 0 }
  const outDir = await resolveOutDir(a)
  const request = str(a.flags.request)
  if (sub === 'plan' || sub === 'scan') {
    if (!request) throw new BrError('FORMAT_DEFAULT_OFF', '未提供 --request <format/request.json>：format 默认关闭，不做任何修改')
    const bm = readJsonFile<import('./contracts.ts').BookMap>(join(outDir, 'bookmap.json'))
    const req = readJsonFile<FormatRequestLike>(resolve(request))
    const overrides = existsSync(join(outDir, 'format/overrides.json')) ? readJsonFile<never[]>(join(outDir, 'format/overrides.json')) : []
    const compiled = mod.compileRequest(req, overrides)
    const effective = existsSync(join(outDir, 'review.effective.json'))
      ? readJsonFile<import('./contracts.ts').EffectiveDocument>(join(outDir, 'review.effective.json'))
      : null
    const scan = mod.scanBook(bm, compiled, { includeQuotes: bool(a.flags['include-quotes']), effective })
    const files = mod.writePlanArtifacts(outDir, compiled.requestId, scan, compiled)
    outJson({ requestId: compiled.requestId, plan: scan.plan.length, conflicts: scan.conflicts.length, needsReview: scan.needsReview.length, coverage: scan.coverage, files })
    return 0
  }
  if (sub === 'apply') {
    // 非 docx 输入也要能按 blockId 取块文本校验 old → 传入 bookmap（apply 不改 review.json / effective）
    const bmPath = join(outDir, 'bookmap.json')
    const bm = existsSync(bmPath) ? readJsonFile<import('./contracts.ts').BookMap>(bmPath) : undefined
    const res = await mod.applyFormat({
      outDir,
      requestId: str(a.flags['request-id']) ?? '',
      sourcePath: str(a.flags.source) ?? bm?.sourcePath ?? '',
      bm,
      mode: (str(a.flags.mode) === 'errata' ? 'errata' : 'tracked') as 'tracked' | 'errata',
      includeQuotes: bool(a.flags['include-quotes']),
      forceDismissed: str(a.flags['force-dismissed']),
      inputPath: str(a.flags.input),
      outputPath: str(a.flags.output),
    })
    outJson(res)
    return res.ok ? 0 : 6
  }
  if (sub === 'rollback') {
    const id = str(a.flags['request-id'])
    if (!id) throw new BrError('CLI_ARGS', 'format rollback 需要 --request-id')
    outJson(mod.rollbackFormat(outDir, id))
    return 0
  }
  if (sub === 'draft') {
    const { LlmClient } = await load<typeof import('./llm/index.ts')>('./llm/index.ts')
    const o = commonOpts(a)
    const llm = new LlmClient({ baseUrl: o.baseUrl, model: o.model, apiKey: o.apiKey })
    const text = a._[2] ? readFileSync(resolve(a._[2]), 'utf8') : String(a.flags.text ?? '')
    outJson(await mod.draftFormatSpec(llm, text, outDir))
    return 0
  }
  throw new BrError('CLI_ARGS', `未知 format 子命令：${sub}（list-rules | plan | apply | rollback | draft）`)
}

// ---------------------------------------------------------------- audit

type JsonObj = Record<string, unknown>

function asObj(v: unknown): JsonObj | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as JsonObj) : null
}

function numOr(v: unknown, fallback: number): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    if (Number.isFinite(n)) return n
  }
  return fallback
}

function readJsonIfExists<T>(p: string): T | undefined {
  if (!existsSync(p)) return undefined
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as T
  } catch {
    return undefined
  }
}

function readJsonlIfExists(p: string): Record<string, unknown>[] | undefined {
  if (!existsSync(p)) return undefined
  try {
    const out: Record<string, unknown>[] = []
    for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue
      const rec = asObj(JSON.parse(line))
      if (rec) out.push(rec)
    }
    return out
  } catch {
    return undefined
  }
}

function firstExisting(outDir: string, names: readonly string[]): string | undefined {
  for (const n of names) {
    const p = join(outDir, n)
    if (existsSync(p)) return p
  }
  return undefined
}

/** 缺文件 / 坏文件时的 sentinel：7 条 exhaustive 检查全部 FAIL（由 audit 的 error 字段区分）。 */
function failedExhaustiveInput(error: string): ExhaustiveAuditInput {
  return {
    mode: 'exhaustive',
    rounds: 0,
    calls: { hardCap: 0, hitCap: true, used: 0 },
    coverage: [],
    context: { contextWindow: 0, anyOverflow: true, chunks: 0 },
    candidates: { raw: 0, kept: 0, rejected: 0, merged: 0, unanchored: 0, unknown: 0 },
    dispositionsTotal: 0,
    unknowns: [],
    truncations: [],
    files: { exhaustive: false },
    error,
  }
}

/**  * 判断 outDir 是否为 exhaustive 运行（旧模式保持 false，不追加 7 条）。
 * detect 依据均为 v2.2 文件：audit.json / runtime.json / review*.json / exhaustive/ 文件。
 */
function isExhaustiveOutDir(outDir: string): boolean {
  const audit = readJsonIfExists<JsonObj>(join(outDir, 'audit.json'))
  if (audit) {
    if (audit.exhaustive === true) return true
    const calls = asObj(audit.calls)
    if (calls && (calls.exhaustive === true || calls.budgetMode === 'unbounded' || calls.hardCap === null)) return true
    if (audit.budgetMode === 'unbounded') return true
  }
  const rt = readJsonIfExists<JsonObj>(join(outDir, 'runtime.json'))
  if (rt) {
    if (rt.exhaustive === true) return true
    if (asObj(rt.callBudget)?.mode === 'unbounded') return true
  }
  for (const name of ['review.json', 'review.effective.json']) {
    const doc = readJsonIfExists<JsonObj>(join(outDir, name))
    const run = asObj(doc?.run)
    if (run && (run.mode === 'exhaustive' || asObj(run.budget)?.mode === 'unbounded')) return true
  }
  const names = [
    'exhaustive/exhaustive-stats.json',
    'exhaustive-stats.json',
    'exhaustive/coverage-audit.json',
    'coverage-audit.json',
  ]
  return names.some((n) => existsSync(join(outDir, n)))
}

const COVERAGE_ROUND_FIELDS = ['round', 'blocks', 'blocksWithCoverage', 'blocksWithPass4', 'windows', 'windowsFinished', 'channelsFinished'] as const

/**  * 读取 exhaustive 所需文件并映射为 AuditReviewInput.exhaustive（v2.2 §6.2）。
 * 读取优先级：优先 outDir/exhaustive/<name>，兼容 outDir/<name>；另需 audit.json、coverage.json。
 * 任一必需文件缺失或 JSON 坏 → 返回带 error 的 sentinel（audit 7 条全 FAIL，check 仍 28 条）。
 */
function loadExhaustiveAuditInput(outDir: string): ExhaustiveAuditInput {
  const errors: string[] = []
  const auditPath = join(outDir, 'audit.json')
  const audit = existsSync(auditPath) ? readJsonIfExists<JsonObj>(auditPath) : undefined
  if (!audit) errors.push('audit.json 缺失或无法解析')

  const statsPath = firstExisting(outDir, ['exhaustive/exhaustive-stats.json', 'exhaustive-stats.json'])
  const stats = statsPath ? readJsonIfExists<JsonObj>(statsPath) : undefined
  if (!stats) errors.push('exhaustive/exhaustive-stats.json 缺失或无法解析')

  const covAuditPath = firstExisting(outDir, ['exhaustive/coverage-audit.json', 'coverage-audit.json'])
  const covAudit = covAuditPath ? readJsonIfExists<JsonObj>(covAuditPath) : undefined
  if (!covAudit) errors.push('exhaustive/coverage-audit.json 缺失或无法解析')

  const coveragePath = join(outDir, 'coverage.json')
  const coverageJson = existsSync(coveragePath) ? readJsonIfExists<JsonObj>(coveragePath) : undefined
  if (!coverageJson) errors.push('coverage.json 缺失或无法解析')

  if (errors.length > 0 || !audit || !stats || !covAudit) return failedExhaustiveInput(errors.join('；'))

  // ---- calls：audit.json 是 hardCap/hitCap 的权威来源；used 来自 stats.json 的 calls.total
  const auditCalls = asObj(audit.calls) ?? {}
  const hardCapRaw = auditCalls.hardCap
  const hardCap: number | null = hardCapRaw === null ? null : typeof hardCapRaw === 'number' ? hardCapRaw : Number.NaN
  const hitCap = auditCalls.hitCap === false ? false : true
  const statsCalls = asObj(stats.calls) ?? {}
  const usedStats = Number.isFinite(statsCalls.total)
    ? (statsCalls.total as number)
    : numOr(auditCalls.baseCalls, 0) + numOr(auditCalls.retryCalls, 0) + numOr(auditCalls.rerunCalls, 0)

  // ---- coverage：stats.coverage.perRound 与 coverage-audit.json 的 rounds 都读并保持一致
  const statsCov = asObj(stats.coverage)
  const statsPerRound = Array.isArray(statsCov?.perRound) ? (statsCov.perRound as unknown[]) : []
  const covAuditRounds = Array.isArray(covAudit.rounds) ? (covAudit.rounds as unknown[]) : []
  const normRound = (raw: unknown): Record<string, unknown> | null => asObj(raw)
  const statsRounds = statsPerRound.map(normRound).filter((r): r is Record<string, unknown> => r !== null)
  const auditRounds = covAuditRounds.map(normRound).filter((r): r is Record<string, unknown> => r !== null)
  let coverageAuditOk = covAudit.ok === true
  if (statsRounds.length > 0 && auditRounds.length > 0) {
    // 两处必须同账（任一文件被改坏/审计单边不一致 → audit 失败）
    const same =
      statsRounds.length === auditRounds.length &&
      statsRounds.every((r, i) => COVERAGE_ROUND_FIELDS.every((f) => numOr(r[f], Number.NaN) === numOr(auditRounds[i]?.[f], Number.NaN)))
    if (!same) coverageAuditOk = false
  }
  const coverageRoundsCheck = statsRounds.length > 0 ? statsRounds : auditRounds
  const coverage = coverageRoundsCheck.map((r) => {
    const out: Record<string, unknown> = {
      round: numOr(r.round, Number.NaN),
      blocks: numOr(r.blocks, Number.NaN),
      blocksWithCoverage: numOr(r.blocksWithCoverage, Number.NaN),
      blocksWithPass4: numOr(r.blocksWithPass4, Number.NaN),
      windows: numOr(r.windows, Number.NaN),
      windowsFinished: numOr(r.windowsFinished, Number.NaN),
      channelsFinished: numOr(r.channelsFinished, Number.NaN),
    }
    if (Array.isArray(r.unfinishedChannels)) out.unfinishedChannels = r.unfinishedChannels.filter((x) => typeof x === 'string')
    if (Array.isArray(r.unfinishedWindows)) out.unfinishedWindows = r.unfinishedWindows.filter((x) => typeof x === 'string')
    return out
  }) as unknown as ExhaustiveAuditInput['coverage']

  // ---- candidates：raw 优先 candidates.raw.jsonl 行数；dispositions 行数优先；
  // 文件缺失时回退 stats（当前 run-review 尚未写入 dispositions/unknowns 时的实际字段兼容）。
  const candRaw = asObj(stats.candidate) ?? {}
  const rawPath = firstExisting(outDir, ['exhaustive/candidates.raw.jsonl', 'candidates.raw.jsonl'])
  const dispPath = firstExisting(outDir, ['exhaustive/candidates.dispositions.jsonl', 'candidates.dispositions.jsonl'])
  const rawLines = rawPath ? readJsonlIfExists(rawPath) : undefined
  const dispLines = dispPath ? readJsonlIfExists(dispPath) : undefined
  const rawStats = numOr(candRaw.total, Number.NaN)
  const raw = rawLines && rawLines.length > 0 ? rawLines.length : rawStats
  const dispositionsTotal = dispLines !== undefined ? dispLines.length : rawStats
  const statsUnknowns = numOr(stats.unknowns, 0)
  const candUnknown = numOr(candRaw.unknown, 0)
  const candidateRounds = Array.isArray(candRaw.rounds)
    ? (candRaw.rounds as unknown[]).map((r) => {
        const rr = asObj(r) ?? {}
        const out: Record<string, unknown> = { round: numOr(rr.round, Number.NaN), raw: numOr(rr.raw, Number.NaN), kept: numOr(rr.kept, Number.NaN) }
        for (const k of ['rejected', 'unanchored', 'unknown', 'merged'] as const) {
          if (rr[k] !== undefined) out[k] = numOr(rr[k], Number.NaN)
        }
        return out
      })
    : undefined
  // mergedFrom：仅当 dispositions 有 mergedFrom 时透传；merged>0 而不可追溯时 audit 会 fail
  const mergedFrom: string[] = []
  for (const rec of dispLines ?? []) {
    if (Array.isArray(rec.mergedFrom)) {
      for (const x of rec.mergedFrom) if (typeof x === 'string' && x.trim()) mergedFrom.push(x)
    }
  }
  const candidates: ExhaustiveAuditInput['candidates'] = {
    raw,
    kept: numOr(candRaw.kept, Number.NaN),
    rejected: numOr(candRaw.rejected, Number.NaN),
    merged: numOr(candRaw.merged, Number.NaN),
    unanchored: numOr(candRaw.unanchored, Number.NaN),
    // 严格区分「候选账里的 unknown」（raw 科目之一）与「全书 unknown 总数」（覆盖/探针）；
    // 之前用 max 会把后一种非候选 unknown 塞进候选科目求和，导致 raw 对账失败。
    unknown: candUnknown,
    ...(candidateRounds ? { rounds: candidateRounds as unknown as ExhaustiveAuditInput['candidates']['rounds'] } : {}),
    ...(mergedFrom.length > 0 ? { mergedFrom } : {}),
  }

  // ---- unknowns：逐行读 unknowns.jsonl；unknowns=0 也必须有显式记录
  const unknownPath = firstExisting(outDir, ['exhaustive/unknowns.jsonl', 'unknowns.jsonl'])
  const unknownLines = unknownPath ? readJsonlIfExists(unknownPath) : undefined
  const unknowns: ExhaustiveAuditInput['unknowns'] =
    unknownLines && unknownLines.length > 0
      ? unknownLines.map((rec) => ({
          // 逐条记录 disclosed=1；聚合记录（如 blocks:overflow）保留真实计数，否则审计计数会小于 unknown。
          disclosed: typeof rec.disclosed === 'number' && Number.isFinite(rec.disclosed) && rec.disclosed >= 0
            ? Math.floor(rec.disclosed)
            : 1,
          ...(typeof rec.scope === 'string' ? { scope: rec.scope } : {}),
          ...(typeof rec.round === 'number' ? { round: rec.round } : {}),
        }))
      : [{ disclosed: 0 }]

  // ---- context / truncations / files
  const ctxStats = asObj(stats.context)
  const context = {
    contextWindow: numOr(ctxStats?.contextWindow, Number.NaN),
    anyOverflow: ctxStats?.anyOverflow !== false,
    chunks: numOr(ctxStats?.chunks, Number.NaN),
  }
  const truncations = (Array.isArray(stats.truncations)
    ? stats.truncations
    : Array.isArray(audit.truncations)
      ? audit.truncations
      : []) as ExhaustiveAuditInput['truncations']
  const files: ExhaustiveAuditInput['files'] = { exhaustive: Boolean(rawPath) || (existsSync(join(outDir, 'exhaustive')) && statsPath !== undefined) }

  const roundsDone = Array.isArray(stats.roundsDone) ? stats.roundsDone.filter((x): x is number => typeof x === 'number') : undefined
  const roundCount = numOrNull(stats.rounds)
  const mode: 'exhaustive' = 'exhaustive'
  const out: ExhaustiveAuditInput = {
    mode,
    rounds: roundCount,
    ...(roundsDone ? { roundsDone } : {}),
    calls: { hardCap, hitCap, used: usedStats },
    coverage,
    context,
    candidates,
    // 非候选 unknown 总数（unfinished windows/channels、coverage、semantic probe）：仅供 unknowns-disclosed 审计，
    // 不进入 candidate 科目的 raw 对账。
    ...(Number.isFinite(statsUnknowns) ? { unknown: statsUnknowns } : {}),
    dispositionsTotal,
    unknowns,
    truncations,
    files,
    coverageAuditOk,
    ...(Array.isArray(audit.unfinishedChannels) ? { unfinishedChannels: audit.unfinishedChannels.filter((x): x is string => typeof x === 'string') } : {}),
    ...(Array.isArray(audit.unfinishedWindows) ? { unfinishedWindows: audit.unfinishedWindows.filter((x): x is string => typeof x === 'string') } : {}),
  }
  return out
}

function numOrNull(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : Number.NaN
}

async function cmdAuditReview(a: Args): Promise<number> {
  const outDir = await resolveOutDir(a)
  const { auditReview } = await load<typeof import('./report/audit.ts')>('./report/audit.ts')
  const doc = readJsonFile<import('./contracts.ts').ReviewDocument>(join(outDir, 'review.effective.json'))
  const bm = existsSync(join(outDir, 'bookmap.json')) ? readJsonFile<import('./contracts.ts').BookMap>(join(outDir, 'bookmap.json')) : undefined
  const reportMd = existsSync(join(outDir, 'report.md')) ? readFileSync(join(outDir, 'report.md'), 'utf8') : undefined
  const exhaustive = isExhaustiveOutDir(outDir) ? loadExhaustiveAuditInput(outDir) : undefined
  const res = auditReview({ doc, bm, reportMd, ...(exhaustive ? { exhaustive } : {}) })
  outJson(res)
  return res.ok ? 0 : 7
}

async function cmdAuditFix(a: Args): Promise<number> {
  const outDir = await resolveOutDir(a)
  const { auditFix } = await load<typeof import('./report/audit.ts')>('./report/audit.ts')
  const { readJsonl } = await load<typeof import('./util/json.ts')>('./util/json.ts')
  const effective = readJsonFile<import('./contracts.ts').EffectiveDocument>(join(outDir, 'review.effective.json'))
  const changes = existsSync(join(outDir, 'changes.jsonl')) ? readJsonl<never>(join(outDir, 'changes.jsonl')) : []
  const skipped = existsSync(join(outDir, 'skipped.jsonl')) ? readJsonl<never>(join(outDir, 'skipped.jsonl')) : []
  const md = existsSync(join(outDir, 'unconfirmed-list.md')) ? readFileSync(join(outDir, 'unconfirmed-list.md'), 'utf8') : undefined
  const res = auditFix({ effective, changes, skipped, unconfirmedListMd: md })
  outJson(res)
  return res.ok ? 0 : 8
}

// ---------------------------------------------------------------- recheck（B-13）

async function cmdRecheck(a: Args): Promise<number> {
  const oldDir = str(a.flags.old) ?? a._[1]
  const newDoc = str(a.flags.doc) ?? a._[2]
  if (!oldDir || !newDoc) {
    throw new BrError('CLI_ARGS', '用法：bookreview recheck <旧运行目录> <返稿文件路径> [--out <目录>] [--mode incremental|full] [--scope all|chapters] [--chapters ch01,ch02] [--reason <理由>] [--plan-only]')
  }
  const oldBmPath = join(resolve(oldDir), 'bookmap.json')
  if (!existsSync(oldBmPath)) throw new BrError('CLI_ARGS', `旧运行目录缺少 bookmap.json：${oldBmPath}`)
  const oldBm = readJsonFile<import('./contracts.ts').BookMap>(oldBmPath)
  const { parseDocument } = await load<typeof import('./doc/index.ts')>('./doc/index.ts')
  const { buildBookmap } = await load<typeof import('./structure/bookmap.ts')>('./structure/bookmap.ts')
  const { runRecheck } = await load<typeof import('./agents/recheck.ts')>('./agents/recheck.ts')
  const parsed = await parseDocument(resolve(newDoc))
  const newBm = buildBookmap(parsed)
  const o = commonOpts(a)
  const resolvedOldDir = resolve(oldDir)
  const defaultOutDir = `${resolvedOldDir}-recheck-${new Date().toISOString().replace(/[:.]/g, '-')}`
  const outDir = resolve(str(a.flags.out) ?? defaultOutDir)
  if (!bool(a.flags['plan-only']) && outDir === resolvedOldDir && existsSync(join(resolvedOldDir, 'review.json'))) {
    throw new BrError('RECHECK_OUTDIR_CONFLICT', `禁止将返稿复核输出原地覆盖已有 review.json 的旧目录（会破坏 actions.jsonl 重放）；请指定新的 --out 目录`)
  }
  const mode = str(a.flags.mode) === 'full' ? 'full' : 'incremental'
  const scope = str(a.flags.scope) === 'chapters' ? 'chapters' : 'all'
  const chaptersRaw = str(a.flags.chapters) ?? ''
  const chapterIds = chaptersRaw ? chaptersRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined
  const reason = str(a.flags.reason)
  const planOnly = bool(a.flags['plan-only'])
  const res = await runRecheck({
    oldBm,
    newBm,
    outDir,
    docPath: resolve(newDoc),
    baseUrl: o.baseUrl,
    model: o.model,
    apiKey: o.apiKey,
    asOf: o.asOf,
    arm: o.arm,
    precision: o.precision,
    packsDir: o.packsDir,
    ...(planOnly ? { run: null } : {}),
    request: {
      scope,
      mode,
      ...(chapterIds ? { chapterIds } : {}),
      ...(reason ? { reason } : {}),
    },
  })
  outJson(res)
  // rev-cli #8：recheck 实质重跑失败时（runResult.ok===false）不再恒 exit 0；plan-only 仍为 0
  const runOk = res.runResult && typeof res.runResult === 'object' ? res.runResult.ok : undefined
  return runOk === false ? 1 : 0
}

// ---------------------------------------------------------------- main

async function main(): Promise<number> {
  // rev-cli #10：parseArgs 会把 `--help` / `--version` 吸收成 flag → 必须在 parseArgs 之前看原始 argv。
  const argv = process.argv.slice(2)
  if (argv.includes('--version') || argv.includes('-v')) {
    let version = '1.7.0'
    try {
      const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8')) as { version?: string }
      if (typeof pkg.version === 'string') version = pkg.version
    } catch { /* 读不到时回退常量 */ }
    process.stdout.write(`${version}\n`)
    return 0
  }
  if (argv.length === 0 || argv[0] === 'help' || argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE)
    return argv.length === 0 ? 1 : 0
  }
  const a = parseArgs(argv)
  const cmd = a._[0]
  if (bool(a.flags.debug)) setLogLevel('debug')
  switch (cmd) {
    case 'doctor': return cmdDoctor(a)
    case 'review': return cmdReview(a)
    case 'serve': return cmdServe(a)
    case 'fix': return cmdFix(a, 'both')
    case 'replace': return cmdFix(a, 'confirm')
    case 'export-edits': return cmdFix(a, 'human')
    case 'export': return cmdExport(a)
    case 'learn': return cmdLearn(a)
    case 'pack': return cmdPack(a)
    case 'fixture': return cmdFixture()
    case 'eval': return cmdEval(a)
    case 'format': return cmdFormat(a)
    case 'audit-review': return cmdAuditReview(a)
    case 'audit-fix': return cmdAuditFix(a)
    case 'recheck': return cmdRecheck(a)
    default:
      throw new BrError('CLI_ARGS', `未知命令：${cmd}\n\n${USAGE}`)
  }
}

main().then(
  (code) => { process.exitCode = code },
  (e: unknown) => {
    if (e instanceof BrError) {
      process.stderr.write(`error[${e.code}]: ${e.message}\n`)
      if (bool(parseArgs(process.argv.slice(2)).flags.debug) && e.stack) process.stderr.write(e.stack + '\n')
    } else {
      process.stderr.write(`error[UNEXPECTED]: ${errMsg(e)}\n`)
      if (e instanceof Error && e.stack) process.stderr.write(e.stack + '\n')
    }
    // v2.2 §1：--exhaustive 与 --arm A|A+ 冲突属参数错误 → exit 2（旧代码一律 1；仅该冲突改 2，其余 CLI_ARGS 保持旧行为）。
    process.exitCode =
      e instanceof BrError && e.code === 'CLI_ARGS' && /--exhaustive/.test(e.message) && /--arm/.test(e.message) ? 2 : 1
  },
)
