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
 *
 * 用法：`node eval/gate.ts [--skip-e2e] [--skip-eval] [--keep]`
 * 输出：每步一行 `PASS|FAIL|SKIP <step> <ms>ms <detail>`，末尾 JSON 汇总。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const NODE = process.execPath
const argv = new Set(process.argv.slice(2))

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
    if (!existsSync(join(ROOT, 'eval', 'eval.ts'))) return { status: 'SKIP', detail: 'eval/eval.ts 未落盘' }
    // --as-of 2026-01-20：mock 知识包的 builtAt/dataAsOf = 2026-01-15；按 today 跑会因「asOf > 90 天 → 包过期」
    // 被设计性地降为 risk（正确行为，非缺陷），使 K 组召回不可测。用包的数据日期跑，K 组才有意义。
    const r = run([join(ROOT, 'eval', 'eval.ts'), '--mock', '--as-of', '2026-01-20'], { timeoutMs: 900_000 })
    return { status: r.ok ? 'PASS' : 'FAIL', detail: r.ok ? tail(r.out, 200) : tail(r.out + r.err) }
  })
}

// ---------------------------------------------------------------- summary

const ok = results.every((r) => r.status !== 'FAIL')
process.stdout.write(JSON.stringify({ ok, steps: results }, null, 2) + '\n')
process.exitCode = ok ? 0 : 1
