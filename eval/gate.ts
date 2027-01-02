#!/usr/bin/env node
/**
 * eval/gate.ts —— 一键全门禁（B6-02）。
 *
 * 步骤（任一失败 → 最终 exit 1；依赖步骤失败后仍继续跑独立步骤，便于一次看全）：
 *   1. typecheck        node tools/typecheck.ts（tsc --noEmit；缺 typescript 时回退语法检查）
 *   2. unit-tests       node --test tests/*.test.ts
 *   3. ci-assert        node eval/ci-assert.ts
 *   4. fixtures         node tools/make-fixtures.ts + node tools/build-mock-packs.ts（幂等重建）
 *   5. e2e-smoke        起 tools/mock-dsapi.ts → cli doctor → review fixtures/sample-book.md
 *                       → audit-review → eval/replay-check.ts → export×4 → learn
 *   6. eval             eval/eval.ts --mock（缺失则 SKIP，不算失败）
 *   7. prod-profile     仅 `--prod`：已装知识包全部须为 prod-baseline（dev-mock 硬阻断；v2.0 §3.6 pack-baselines）
 *
 * 用法：`node eval/gate.ts [--skip-e2e] [--skip-eval] [--keep] [--prod] [--packs <dir>] [--exhaustive | --exhaustive-step]`
 *    `--packs <dir>`：知识包目录（读 `<dir>/installed`），缺省 `packs`（开发期 mock 包）。
 *      仓库内真实 prod-baseline 包在 `packs-prod/`（`tools/kb-ingest/` 灌的，gitignored）：
 *      `node eval/gate.ts --prod --packs packs-prod`。
 *      不带 `--packs` 且 `packs/installed` 全是 dev-mock → 仍然 FAIL（开发期默认装 mock 是事实，不放宽）。
 *      prod-profile 步骤按 `spec/waivers.json` 的未到期 `packId` 豁免放过并披露（D-118 起 M-K3 已凭官方三源达标，W-005 已删除；现无 packId 豁免）；
 *      `assertProdProfile` / `checkPackBaselines` 底线守卫本身一字未改。
 * 输出：每步一行 `PASS|FAIL|SKIP <step> <ms>ms <detail>`，末尾 JSON 汇总。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync } from 'node:zlib'
import type { PackEntry, PackManifest } from '../src/pack/types.ts'
import { checkProdProfileWithWaivers, loadWaiverLedger } from '../src/spec/waivers.spec.ts'
import type { ProdProfileCandidate } from '../src/spec/waivers.spec.ts'
import { zipRead } from '../src/util/zip.ts'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const NODE = process.execPath
const rawArgs = process.argv.slice(2)
const argv = new Set(rawArgs)

/** 取值型参数（`--packs <dir>`）：返回其后的值；缺值返回 null。 */
function flagValue(name: string): string | null {
  const i = rawArgs.indexOf(name)
  if (i < 0) return null
  const v = rawArgs[i + 1]
  return v === undefined || v.startsWith('--') ? null : v
}

/** `--packs <dir>` 的解析结果（缺省 `packs`，相对仓库根）。 */
function packsDirOf(): { dir: string; rel: string; explicit: boolean } {
  const v = flagValue('--packs')
  const rel = v ?? 'packs'
  return { dir: resolve(ROOT, rel), rel, explicit: v !== null }
}

interface StepResult { step: string; status: 'PASS' | 'FAIL' | 'SKIP'; ms: number; detail: string }
const results: StepResult[] = []

interface RunResult { ok: boolean; status: number | null; out: string; err: string }

function run(args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): RunResult {
  const r = spawnSync(NODE, args, {
    cwd: opts.cwd ?? ROOT,
    env: { ...process.env, ...opts.env },
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 600_000,
    maxBuffer: 64 * 1024 * 1024,
  })
  return { ok: r.status === 0, status: r.status, out: r.stdout ?? '', err: r.stderr ?? '' }
}

function tail(s: string, n = 400): string {
  const t = s.trim()
  return t.length <= n ? t : '…' + t.slice(-n)
}

function step(name: string, fn: () => { status: StepResult['status']; detail: string }): void {
  const t0 = Date.now()
  let status: StepResult['status'] = 'FAIL'
  let detail = ''
  try {
    const r = fn()
    status = r.status
    detail = r.detail
  } catch (e) {
    status = 'FAIL'
    detail = e instanceof Error ? e.message : String(e)
  }
  const ms = Date.now() - t0
  results.push({ step: name, status, ms, detail })
  process.stdout.write(`${status} ${name} ${ms}ms ${detail}\n`)
}

function sleep(ms: number): void {
  spawnSync(NODE, ['-e', `setTimeout(() => {}, ${ms})`], { timeout: ms + 2000 })
}

function ping(url: string): boolean {
  const r = spawnSync(NODE, ['-e', `fetch(${JSON.stringify(url)}).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))`], { encoding: 'utf8', timeout: 3000 })
  return r.status === 0
}

// ---------------------------------------------------------------- 1–4

step('typecheck', () => {
  const r = run([join(ROOT, 'tools', 'typecheck.ts')])
  return { status: r.ok ? 'PASS' : 'FAIL', detail: r.ok ? tail(r.out, 120) || 'ok' : tail(r.err || r.out) }
})

step('unit-tests', () => {
  const r = run(['--test', 'tests/*.test.ts'], { timeoutMs: 900_000 })
  const m = /ℹ tests (\d+)[\s\S]*?ℹ pass (\d+)[\s\S]*?ℹ fail (\d+)/.exec(r.out + r.err)
  return { status: r.ok ? 'PASS' : 'FAIL', detail: m ? `tests ${m[1]} pass ${m[2]} fail ${m[3]}` : tail(r.out + r.err) }
})

step('ci-assert', () => {
  const r = run([join(ROOT, 'eval', 'ci-assert.ts')])
  return { status: r.ok ? 'PASS' : 'FAIL', detail: r.ok ? 'all checks ok' : tail(r.out + r.err) }
})

step('fixtures', () => {
  const a = run([join(ROOT, 'tools', 'make-fixtures.ts')])
  if (!a.ok) return { status: 'FAIL', detail: 'make-fixtures: ' + tail(a.err || a.out) }
  const b = run([join(ROOT, 'tools', 'build-mock-packs.ts')])
  if (!b.ok) return { status: 'FAIL', detail: 'build-mock-packs: ' + tail(b.err || b.out) }
  return { status: 'PASS', detail: 'fixtures + mock packs rebuilt' }
})

// ---------------------------------------------------------------- 5 e2e

if (!argv.has('--skip-e2e')) {
  step('e2e-smoke', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'br-gate-'))
    const port = 18000 + (process.pid % 2000)
    const mock = spawn(NODE, [join(ROOT, 'tools', 'mock-dsapi.ts'), '--port', String(port), '--quiet'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
    let mockErr = ''
    mock.stderr?.on('data', (d: Buffer) => { mockErr += String(d) })
    const baseUrl = `http://127.0.0.1:${port}/v1`
    const env = { BOOKREVIEW_BASE_URL: baseUrl, BOOKREVIEW_MODEL: 'mock' }
    try {
      let up = false
      for (let i = 0; i < 25; i++) {
        if (ping(`http://127.0.0.1:${port}/health`)) { up = true; break }
        sleep(200)
      }
      if (!up) return { status: 'FAIL', detail: 'mock-dsapi 未在 5s 内就绪：' + tail(mockErr) }

      const doctor = run(['src/cli.ts', 'doctor', '--base-url', baseUrl, '--model', 'mock', '--out', join(outDir, 'doctor')], { env })
      if (!doctor.ok) return { status: 'FAIL', detail: 'doctor: ' + tail(doctor.err || doctor.out) }

      const review = run(['src/cli.ts', 'review', 'fixtures/sample-book.md', '--base-url', baseUrl, '--model', 'mock', '--as-of', '2026-12-18', '--confirm-as-of', '--out', outDir], { env, timeoutMs: 900_000 })
      if (!review.ok) return { status: 'FAIL', detail: 'review: ' + tail(review.err || review.out) }

      const audit = run(['src/cli.ts', 'audit-review', '--out', outDir], { env })
      if (!audit.ok) return { status: 'FAIL', detail: 'audit-review: ' + tail(audit.err || audit.out) }

      const replay = run([join(ROOT, 'eval', 'replay-check.ts'), outDir], { env })
      if (!replay.ok) return { status: 'FAIL', detail: 'replay-check: ' + tail(replay.out + replay.err) }

      for (const f of ['review_letter', 'author_list', 'author_report', 'errata']) {
        const ex = run(['src/cli.ts', 'export', '--out', outDir, '--format', f], { env })
        if (!ex.ok) return { status: 'FAIL', detail: `export ${f}: ` + tail(ex.err || ex.out) }
      }

      const learn = run(['src/cli.ts', 'learn', '--out', outDir], { env })
      if (!learn.ok) return { status: 'FAIL', detail: 'learn: ' + tail(learn.err || learn.out) }

      return { status: 'PASS', detail: 'doctor + review + audit-review + replay-check + export×4 + learn 全部通过' }
    } finally {
      mock.kill('SIGTERM')
      if (!argv.has('--keep')) { try { rmSync(outDir, { recursive: true, force: true }) } catch { /* ignore */ } }
    }
  })
}

// ---------------------------------------------------------------- 6 eval

if (!argv.has('--skip-eval')) {
  step('eval', () => {
    if (!existsSync(join(ROOT, 'eval', 'eval.ts'))) return { status: 'FAIL', detail: 'eval/eval.ts 未落盘（Phase 1 必需评测脚本，不许 SKIP）' }
    // --as-of 2026-01-20：mock 知识包的 builtAt/dataAsOf = 2026-01-15；按 today 跑会因「asOf > 90 天 → 包过期」
    // 被设计性地降为 risk（正确行为，非缺陷），使 K 组召回不可测。用包的数据日期跑，K 组才有意义。
    const r = run([join(ROOT, 'eval', 'eval.ts'), '--mock', '--as-of', '2026-01-20'], { timeoutMs: 900_000 })
    return { status: r.ok ? 'PASS' : 'FAIL', detail: r.ok ? tail(r.out, 200) : tail(r.out + r.err) }
  })
}

// ---------------------------------------------------------------- 7 prod（--prod：生产交付门禁）

if (argv.has('--prod')) {
  step('prod-profile', () => {
    // v2.0 §3.6 pack-baselines：生产交付不得带 dev-mock 知识包（硬阻断）。
    // 只读已装包（不重新打包、不改 packs/）；`--packs <dir>` 指定已装目录（缺省 packs）。
    // 带豁免（spec/waivers.json 的未到期 packId 豁免）的包在该步骤被放过并如实披露。
    const pk = packsDirOf()
    const installed = join(pk.dir, 'installed')
    const hint = pk.explicit
      ? ''
      : existsSync(join(ROOT, 'packs-prod', 'installed'))
        ? '｜提示：仓库内有 prod-baseline 包，可跑 node eval/gate.ts --prod --packs packs-prod'
        : ''
    try {
      if (!existsSync(installed)) {
        // 缺省 packs/ 未构建 → SKIP（历史口径）；显式 --packs 指向无效目录 → FAIL（不能靠打错路径绕过门禁）
        return pk.explicit
          ? { status: 'FAIL', detail: `--packs ${pk.rel} 无效：${pk.rel}/installed 不存在` }
          : { status: 'SKIP', detail: `${pk.rel}/installed 不存在（未构建知识包）${hint}` }
      }
      // D-117（F-08）：只取 `installed/index.json` 当前记录的版本（同 packId 的历史版本 .bpkg 残留不再当候选——
      // 旧实现枚举目录全部 .bpkg，旧 dev-mock 包会把整体判 FAIL）；index 缺失/损坏/空 → 退回目录枚举（保持旧口径）。
      let files: string[] = []
      const idxFile = join(installed, 'index.json')
      if (existsSync(idxFile)) {
        try {
          const idx = JSON.parse(readFileSync(idxFile, 'utf8')) as { installed?: Record<string, { file?: unknown }> }
          const current = Object.values(idx.installed ?? {})
            .map((r) => (r && typeof r.file === 'string' ? r.file : ''))
            .filter((f) => f.length > 0 && f.endsWith('.bpkg') && existsSync(join(installed, f)))
          if (current.length > 0) files = current
        } catch { /* fall through to readdir */ }
      }
      if (files.length === 0) files = readdirSync(installed).filter((f) => f.endsWith('.bpkg'))
      if (files.length === 0) {
        return pk.explicit
          ? { status: 'FAIL', detail: `--packs ${pk.rel} 无效：${pk.rel}/installed 下无 .bpkg` }
          : { status: 'SKIP', detail: `${pk.rel}/installed 下无 .bpkg` }
      }
      const candidates: ProdProfileCandidate[] = []
      for (const f of files) {
        try {
          const buf = readFileSync(join(installed, f))
          const z = zipRead(buf)
          const m = z.find((e) => e.name === 'manifest.json')
          if (!m) return { status: 'FAIL', detail: `读 ${f} 失败：缺 manifest.json` }
          const manifest = JSON.parse(m.data.toString('utf8')) as PackManifest
          const e = z.find((x) => x.name === 'entries.jsonl.gz')
          if (!e) return { status: 'FAIL', detail: `读 ${f} 失败：缺 entries.jsonl.gz` }
          const text = gunzipSync(e.data).toString('utf8')
          const entries: PackEntry[] = []
          for (const line of text.split('\n')) {
            const t = line.trim()
            if (t) entries.push(JSON.parse(t) as PackEntry)
          }
          candidates.push({ manifest, entries })
        } catch (e) {
          return { status: 'FAIL', detail: `读 ${f} 失败：${e instanceof Error ? e.message : String(e)}` }
        }
      }
      let ledger: ReturnType<typeof loadWaiverLedger>
      try {
        ledger = loadWaiverLedger()
      } catch (e) {
        return { status: 'FAIL', detail: `读 spec/waivers.json 失败：${e instanceof Error ? e.message : String(e)}${hint}` }
      }
      const r = checkProdProfileWithWaivers(candidates, ledger, basename(pk.dir))
      const presentIds = new Set(candidates.map((c) => c.manifest.packId))
      // D-117（F-08）：必备生产包 = 4 个有首版底线的基线包（M-K1/M-K2/M-K3/M-K4）。
      // M-K2N 是时政增量包（审签驱动、无首版底线；D-098 起 packs-prod 以 M-K2 五类名录替代并清除 M-K2N 开发包噪声）→ 不作必备。
      const requiredProdPacks = ['M-K1', 'M-K2', 'M-K3', 'M-K4']
      const missingPacks = requiredProdPacks.filter((id) => !presentIds.has(id as PackManifest['packId']))
      if (missingPacks.length > 0) {
        r.blockers.push(`缺少必备知识包：${missingPacks.join('、')}`)
        r.ok = false
      }
      if (!r.ok) {
        const waivedNote = r.waived.length > 0
          ? `（已按豁免放过：${r.waived.map((w) => `${w.packId}←${w.waiverId}`).join('、')}）`
          : ''
        return { status: 'FAIL', detail: `prod-profile（${pk.rel}）阻断：${r.blockers.join('；')}${waivedNote}${hint}` }
      }
      if (r.waived.length === 0) {
        return { status: 'PASS', detail: `${pk.rel}：${candidates.length} 个已装包均为 prod-baseline 且达首版底线` }
      }
      const waivedNote = r.waived
        .map((w) => `${w.packId} 凭 ${w.waiverId}（${w.decision}，expiresAt ${w.expiresAt}）豁免放过：${w.reasons.join('；')}`)
        .join('｜')
      return {
        status: 'PASS',
        detail: `${pk.rel}：${candidates.length} 个已装包 prod-profile 通过（${candidates.length - r.waived.length} 个达首版底线）｜带豁免放过：${waivedNote}`,
      }
    } catch (e) {
      return { status: 'FAIL', detail: `${e instanceof Error ? e.message : String(e)}${hint}` }
    }
  })
}

// ---------------------------------------------------------------- 7–9 v2.0 Phase 1 验收（只加严）

if (!argv.has('--skip-phase1')) {
  step('adversarial', () => {
    if (!existsSync(join(ROOT, 'eval', 'adversarial.ts'))) return { status: 'FAIL', detail: 'eval/adversarial.ts 未落盘（Phase 1 必需评测脚本，不许 SKIP）' }
    const r = run([join(ROOT, 'eval', 'adversarial.ts'), '--json'], { timeoutMs: 600_000 })
    let detail = tail(r.out + r.err)
    try {
      const j = JSON.parse(r.out) as { chars?: number; hits?: number; per10k?: number; ok?: boolean }
      detail = `${j.hits ?? '?'} 条误报 / ${j.chars ?? '?'} 字 = ${(j.per10k ?? -1).toFixed(3)} 条/万字（门槛 ≤0.8）；ok=${String(j.ok)}`
    } catch { /* 解析失败就回退到 tail */ }
    return { status: r.ok ? 'PASS' : 'FAIL', detail }
  })

  step('latechapter', () => {
    if (!existsSync(join(ROOT, 'eval', 'latechapter.ts'))) return { status: 'FAIL', detail: 'eval/latechapter.ts 未落盘（Phase 1 必需评测脚本，不许 SKIP）' }
    const r = run([join(ROOT, 'eval', 'latechapter.ts'), '--json'], { timeoutMs: 1_800_000 })
    let detail = tail(r.out + r.err)
    try {
      const j = JSON.parse(r.out) as { hit?: number; probes?: number; recall?: number; fullReadDiagnostic?: { recall?: number } | null }
      detail = `默认模式 ${j.hit ?? '?'}/${j.probes ?? '?'} = ${(((j.recall ?? 0)) * 100).toFixed(1)}%（门槛 ≥85%）；直读诊断 ${(((j.fullReadDiagnostic?.recall ?? 0)) * 100).toFixed(1)}%`
    } catch { /* 解析失败就回退到 tail */ }
    return { status: r.ok ? 'PASS' : 'FAIL', detail }
  })

  step('perf', () => {
    if (!existsSync(join(ROOT, 'eval', 'perf.ts'))) return { status: 'FAIL', detail: 'eval/perf.ts 未落盘（Phase 1 必需评测脚本，不许 SKIP）' }
    const r = run([join(ROOT, 'eval', 'perf.ts'), '--json'], { timeoutMs: 1_800_000 })
    let detail = tail(r.out + r.err)
    try {
      const j = JSON.parse(r.out) as { rounds?: number; calls?: number; roundReduction?: number }
      detail = `${j.rounds ?? '?'} 轮 / ${j.calls ?? '?'} 次调用 → 压降 ${(((j.roundReduction ?? 0)) * 100).toFixed(1)}%（门槛 ≥75%）`
    } catch { /* 解析失败就回退到 tail */ }
    return { status: r.ok ? 'PASS' : 'FAIL', detail }
  })
}

// ---------------------------------------------------------------- 8 exhaustive（v2.2；编辑全量，只加不删）

if (argv.has('--exhaustive') || argv.has('--exhaustive-step')) {
  step('exhaustive-e2e', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'br-gate-ex-'))
    const port = 20000 + (process.pid % 2000)
    const mock = spawn(NODE, [join(ROOT, 'tools', 'mock-dsapi.ts'), '--port', String(port), '--quiet'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
    let mockErr = ''
    mock.stderr?.on('data', (d: Buffer) => { mockErr += String(d) })
    const baseUrl = `http://127.0.0.1:${port}/v1`
    const env = { BOOKREVIEW_BASE_URL: baseUrl, BOOKREVIEW_MODEL: 'mock' }
    try {
      let up = false
      for (let i = 0; i < 25; i++) {
        if (ping(`http://127.0.0.1:${port}/health`)) { up = true; break }
        sleep(200)
      }
      if (!up) return { status: 'FAIL', detail: 'mock-dsapi 未在 5s 内就绪：' + tail(mockErr) }

      const review = run(['src/cli.ts', 'review', 'fixtures/sample-book.md', '--base-url', baseUrl, '--model', 'mock', '--as-of', '2026-12-18', '--confirm-as-of', '--exhaustive', '--out', outDir], { env, timeoutMs: 900_000 })
      if (!review.ok) return { status: 'FAIL', detail: 'review --exhaustive: ' + tail(review.err || review.out) }

      const audit = run(['src/cli.ts', 'audit-review', '--out', outDir], { env })
      if (!audit.ok) return { status: 'FAIL', detail: 'audit-review: ' + tail(audit.err || audit.out) }

      const ex = run(['src/cli.ts', 'export', '--out', outDir, '--format', 'review_exhaustive'], { env })
      if (!ex.ok) return { status: 'FAIL', detail: 'export review_exhaustive: ' + tail(ex.err || ex.out) }

      const st = JSON.parse(readFileSync(join(outDir, 'exhaustive-stats.json'), 'utf8')) as {
        calls?: { hardCap?: unknown; hitCap?: unknown }
        rounds?: unknown
        coverage?: { perRound?: unknown[] }
        candidate?: { total?: number }
        probe?: { probes?: number; answered?: number; confirmedNoIssue?: number; unknowns?: number; failed?: number }
      }
      const hard = st.calls?.hardCap
      const hit = st.calls?.hitCap
      const rounds = st.rounds
      const perRound = st.coverage?.perRound?.length ?? 0
      const probe = st.probe
      const probeExists = existsSync(join(outDir, 'exhaustive', 'probe.jsonl'))
      const probeOk = probeExists && typeof probe?.probes === 'number' && probe.probes > 0 &&
        probe?.answered === probe?.probes && probe?.failed === 0
      const ok = hard === null && hit === false && rounds === 2 && perRound === 2 && probeOk
      return {
        status: ok ? 'PASS' : 'FAIL',
        detail: `review --exhaustive + audit-review + export review_exhaustive 全部通过；hardCap=${String(hard)} hitCap=${String(hit)} rounds=${String(rounds)} perRound=${perRound} candidates=${String(st.candidate?.total ?? '?')} probes=${String(probe?.probes ?? '?')} confirmed=${String(probe?.confirmedNoIssue ?? '?')} unknown=${String(probe?.unknowns ?? '?')}`,
      }
    } finally {
      mock.kill('SIGTERM')
      if (!argv.has('--keep')) { try { rmSync(outDir, { recursive: true, force: true }) } catch { /* ignore */ } }
    }
  })
}

// ---------------------------------------------------------------- 9 answer-key（D-116 P1-3；可选披露步，不扳门）

// 用法：`node eval/gate.ts --answer-key-dir <审校结果父目录>`（目录下应有 审校结果_01 ... 审校结果_08）。
// 没有这个参数 → SKIP（不依赖本机桌面路径，不进 CI）。
// 这一步只做「对照标准答案」的披露（hit/near/miss + hitRate），FAIL 不倒灌 ok（见下方 ok 计算）。
if (flagValue('--answer-key-dir')) {
  step('answer-key', () => {
    const dir = flagValue('--answer-key-dir')!
    const rows: string[] = []
    for (const paper of ['01','02','03','04','05','06','07','08']) {
      const keyPath = join(ROOT, 'eval', 'answer-key', `${paper}.json`)
      if (!existsSync(keyPath)) continue
      // 审校结果目录可能在 dir 下或其子目录下（01–06 / 07–08 分属 two 子目录）：逐层找 `审校结果_<NN>`
      let outDir = ''
      const cands = [resolve(dir, `审校结果_${paper}`), resolve(dir, '01_出版资格考试_编辑加工题', `审校结果_${paper}`), resolve(dir, '02_公文改稿_原稿', `审校结果_${paper}`)]
      for (const c of cands) if (existsSync(join(c, 'review.json'))) { outDir = c; break }
      if (!outDir || !existsSync(join(outDir, 'review.json'))) continue
      const r = run([join(ROOT, 'eval', 'answer-key.ts'), '--out', outDir, '--key', keyPath])
      try {
        const j = JSON.parse(r.out) as { hit?: number; near?: number; miss?: number; total?: number; hitRate?: number }
        rows.push(`${paper}:${j.hit}/${j.total}(${((j.hitRate ?? 0) * 100).toFixed(0)}%)`)
      } catch { rows.push(`${paper}:ERR`) }
    }
    return { status: rows.length > 0 ? 'PASS' : 'SKIP', detail: rows.join(' ') || '无可用审校结果（跳过）' }
  })
}

// ---------------------------------------------------------------- summary

// rev-cli #13：Phase 1 的 4 项评测不许 SKIP；其余 SKIP（未构建知识包）保留历史口径
const ok = results.every((r) => r.status !== 'FAIL') && results.every((r) => r.status !== 'SKIP' || !['eval','adversarial','latechapter','perf'].includes(r.step))
process.stdout.write(JSON.stringify({ ok, steps: results }, null, 2) + '\n')
process.exitCode = ok ? 0 : 1
