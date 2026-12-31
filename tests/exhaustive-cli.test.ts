/**
 * tests/exhaustive-cli.test.ts —— v2.2 exhaustive CLI 端到端验收（EX-04）。
 *
 * 覆盖（plan §1 / §8.1 / §8.3）：
 *  - `review --exhaustive`：calls.hardCap=null、hitCap=false；audit.json / runtime.json / review.json
 *    三处一致；audit-review.json 29 条（旧 21 + D-116 1 + 新 7）全过；集 `--max-recall` 等价；
 *  - `--exhaustive --arm A` / `--arm A+` 退出 2；
 *  - 缺输入文件（audit.json / exhaustive-stats.json / coverage-audit.json / coverage.json）→
 *    `audit-review` exit 7 且 7 条新检查全 FAIL；
 *  - `review` 审计失败（exit 3）：mock 7 条审计用可注入失败（见 auditFailureHook）或由缺文件失败触发；
 *  - 旧模式（不带 --exhaustive）不触发 7 条新检查、audit-review 仍 exit 0（21 条）。
 *
 * 运行：node --test tests/exhaustive-cli.test.ts（Node 24；本子进程）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { startMockDsapi } from '../tools/mock-dsapi.ts'

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url))

const TINY_DOC = [
  '# 第一章 导论',
  '',
  '地方文献整理是地方社会的记忆工程，具有重要的学术价值。',
  '',
  '第二段讨论地方文献的数字化方法及其现实意义。',
  '',
  '# 第二章 方法',
  '',
  '研究方法包括文献检索、田野调查与比较分析三种路径。',
  '',
  '研究结论应当建立在扎实的文献基础之上。',
  '',
].join('\n')

interface CliResult { status: number | null; stdout: string; stderr: string }
type Json = Record<string, unknown>

/** 异步起子进程（不能 spawnSync：mock 服务器跑在本进程事件循环里，同步阻塞会让它无法应答）。 */
function runCli(args: string[], opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<CliResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: opts.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString() })
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString() })
    const timer = setTimeout(() => { child.kill('SIGKILL') }, opts.timeoutMs ?? 120_000)
    child.on('close', (code) => { clearTimeout(timer); resolve({ status: code, stdout, stderr }) })
    child.on('error', (e) => { clearTimeout(timer); resolve({ status: null, stdout, stderr: String(e) }) })
  })
}

function parseJsonOut(s: string): Record<string, unknown> {
  // CLI 会在 stdout 输出单行 JSON；容错容忍日志前后夹带
  const i = s.indexOf('{')
  const j = s.lastIndexOf('}')
  assert.ok(i >= 0 && j > i, `stdout 不是 JSON：${s.slice(0, 300)}`)
  return JSON.parse(s.slice(i, j + 1)) as Record<string, unknown>
}

function readJson(dir: string, rel: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, rel), 'utf8')) as Record<string, unknown>
}

function tempDir(tag: string): string {
  return mkdtempSync(join(tmpdir(), `br-excli-${tag}-`))
}

const SCENARIO = {
  candidates: [
    {
      quote: '地方文献整理是地方社会的记忆工程',
      summary: '整体论证存在跳跃',
      bodyMarkdown: '论证依据',
      category: 'logic',
      suggestedTriage: 'suspected',
      suggestedSeverity: 'MAJOR',
      confidence: 0.8,
      evidence: [{ claim: '依据', support: '原文' }],
    },
  ],
}

// ------------------------------------------------------------------ 1) 主链路：exhaustive review + audit-review

test('CLI review --exhaustive：hardCap=null/hitCap=false；三文件一致；audit 29 条；audit-review exit 0', async () => {
  const mock = await startMockDsapi({ port: 0, quiet: true, scenario: SCENARIO })
  const work = tempDir('ok')
  const packDir = join(work, 'packs-empty')
  mkdirSync(packDir, { recursive: true })
  const doc = join(work, 'doc.md')
  writeFileSync(doc, TINY_DOC, 'utf8')
  const outDir = join(work, 'out')
  try {
    const r = await runCli(['review', doc, '--out', outDir, '--base-url', mock.baseUrl, '--model', 'mock', '--exhaustive', '--packs', packDir, '--as-of', '2026-12-18', '--confirm-as-of'])
    assert.equal(r.status, 0, `review 应 exit 0，stderr=${r.stderr}`)
    const out = parseJsonOut(r.stdout)
    const calls = out.calls as Record<string, unknown>
    assert.equal(calls.hardCap, null, 'CLI 输出 calls.hardCap=null')
    assert.equal(calls.hitCap, false, 'CLI 输出 calls.hitCap=false')
    assert.equal(calls.budgetMode, 'unbounded')
    assert.equal((out.audit as { ok: boolean }).ok, true, `audit 应通过：${JSON.stringify(out.audit)}`)

    // 三文件一致：audit.json / runtime.json / review.json
    const audit = readJson(outDir, 'audit.json')
    assert.equal(audit.exhaustive, true)
    assert.equal(audit.rounds, 2)
    const auditCalls = audit.calls as Record<string, unknown>
    assert.equal(auditCalls.hardCap, null)
    assert.equal(auditCalls.hitCap, false)
    assert.equal(auditCalls.budgetMode, 'unbounded')
    assert.equal(auditCalls.exhaustive, true)

    const rt = readJson(outDir, 'runtime.json')
    assert.equal(rt.exhaustive, true)
    assert.equal(rt.rounds, 2)
    assert.equal(rt.precision, 'recall')
    assert.equal(rt.contextWindow, 32000)
    assert.deepEqual(rt.callBudget, { mode: 'unbounded', hardCap: null, hitCap: false })

    const review = readJson(outDir, 'review.json')
    assert.deepEqual(review.run, { mode: 'exhaustive', budget: { mode: 'unbounded', hardCap: null, billing: 'llm-requests' }, rounds: 2 })

    // 全量文件齐
    for (const rel of [
      'exhaustive-stats.json',
      'exhaustive/exhaustive-stats.json',
      'exhaustive-chunks.json',
      'exhaustive/exhaustive-chunks.json',
      'exhaustive/candidates.raw.jsonl',
      'exhaustive/candidates.dispositions.jsonl',
      'exhaustive/candidates.rejected.jsonl',
      'exhaustive/candidates.unanchored.jsonl',
      'exhaustive/round-01.jsonl',
      'exhaustive/round-02.jsonl',
      'exhaustive/unknowns.jsonl',
      'exhaustive/probe.jsonl',
      'exhaustive/coverage-audit.json',
    ]) {
      assert.ok(existsSync(join(outDir, rel)), `缺产出 ${rel}`)
    }

    // EX-06：mock 探针逐轮逐窗产出（probe.jsonl）；confirmed 记录带 reason，未知 unknown 为显式
    const probeLines = readFileSync(join(outDir, 'exhaustive', 'probe.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>)
    assert.ok(probeLines.length > 0, 'probe.jsonl 应有每轮每窗探针记录')
    assert.ok(probeLines.every((p) => Array.isArray(p.questions) && p.questions.length === 6))
    assert.ok(probeLines.every((p) => p.confirmed_no_issue === true && typeof p.reason === 'string' && p.reason.length > 0 && Array.isArray(p.unknowns) && p.unknowns.length === 0))
    const stStats = readJson(outDir, 'exhaustive/exhaustive-stats.json')
    assert.equal((stStats.probe as Record<string, unknown>).probes, probeLines.length)
    assert.equal(stStats.unknowns, 0)

    // audit-review：0 0 退出；旧 21 + D-116 1 + 新 7 = 29；7 条全过
    const ar = await runCli(['audit-review', '--out', outDir])
    assert.equal(ar.status, 0, `audit-review 应 exit 0，stderr=${ar.stderr}`)
    const ares = parseJsonOut(ar.stdout)
    assert.equal(ares.ok, true, `audit-review 应 ok：${JSON.stringify(ares.failures)}`)
    const checks = ares.checks as Array<{ id: string; ok: boolean }>
    assert.equal(checks.length, 29, '旧 21 + D-116 1 + 新 7 = 29')
    const exIds = checks.filter((c) => c.id.startsWith('exhaustive-')).map((c) => c.id)
    assert.deepEqual(exIds, [
      'exhaustive-no-hitcap',
      'exhaustive-coverage',
      'exhaustive-all-channels-finished',
      'exhaustive-all-windows-finished',
      'exhaustive-candidates-retained',
      'exhaustive-unknowns-disclosed',
      'exhaustive-no-silent-truncation',
    ])
    for (const c of checks) assert.equal(c.ok, true, `check ${c.id} 应过：${JSON.stringify(c)}`)
  } finally {
    await mock.close()
    try { rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }) } catch { /* ignore */ }
  }
})

// ------------------------------------------------------------------ 2) --max-recall 等价

test('CLI --max-recall 等价于 --exhaustive --precision recall', async () => {
  const mock = await startMockDsapi({ port: 0, quiet: true, scenario: { candidates: [] } })
  const work = tempDir('maxrecall')
  const packDir = join(work, 'packs-empty')
  mkdirSync(packDir, { recursive: true })
  const doc = join(work, 'doc.md')
  writeFileSync(doc, '# 第一章 导论\n\n地方文献整理是地方社会的记忆工程。\n', 'utf8')
  const outDir = join(work, 'out')
  try {
    const r = await runCli(['review', doc, '--out', outDir, '--base-url', mock.baseUrl, '--model', 'mock', '--max-recall', '--packs', packDir, '--as-of', '2026-12-18', '--confirm-as-of'])
    assert.equal(r.status, 0, `--max-recall 应 exit 0，stderr=${r.stderr}`)
    const rt = readJson(outDir, 'runtime.json')
    assert.equal(rt.exhaustive, true)
    assert.equal(rt.precision, 'recall')
    assert.equal(rt.rounds, 2)
    assert.deepEqual(rt.callBudget, { mode: 'unbounded', hardCap: null, hitCap: false })
    const review = readJson(outDir, 'review.json')
    assert.equal((review.run as { mode: string }).mode, 'exhaustive')
    const audit = readJson(outDir, 'audit.json')
    assert.equal((audit.calls as Record<string, unknown>).hardCap, null)
  } finally {
    await mock.close()
    try { rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }) } catch { /* ignore */ }
  }
})

// ------------------------------------------------------------------ 3) --exhaustive --arm A|A+ 拒绝 exit 2

test('CLI --exhaustive 与 --arm A｜A+ 冲突时拒绝 exit 2（不发起运行）', async () => {
  const work = tempDir('conflict')
  const doc = join(work, 'doc.md')
  writeFileSync(doc, TINY_DOC, 'utf8')
  const outDir = join(work, 'out')
  try {
    for (const arm of ['A', 'A+']) {
      const r = await runCli(['review', doc, '--out', outDir, '--exhaustive', '--arm', arm, '--base-url', 'http://127.0.0.1:1/v1', '--model', 'mock'])
      assert.equal(r.status, 2, `--exhaustive --arm ${arm} 应 exit 2，实际 ${r.status}；stderr=${r.stderr}`)
      assert.match(r.stderr, /exhaustive|arm|冲突/i)
      assert.equal(existsSync(join(outDir, 'review.json')), false, '冲突拒绝时不应创建运行产物')
    }
    // --max-recall 同样arm 冲突 exit 2
    const r2 = await runCli(['review', doc, '--out', outDir, '--max-recall', '--arm', 'A'])
    assert.equal(r2.status, 2)
  } finally {
    try { rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }) } catch { /* ignore */ }
  }
})

// ------------------------------------------------------------------ 4) 缺输入 → audit-review exit 7

test('audit-review 缺 exhaustive 输入文件：exit 7，7 条新检查全 FAIL（旧 21 + D-116 1 条仍在）', async () => {
  const mock = await startMockDsapi({ port: 0, quiet: true, scenario: { candidates: [] } })
  const work = tempDir('missing')
  const packDir = join(work, 'packs-empty')
  mkdirSync(packDir, { recursive: true })
  const doc = join(work, 'doc.md')
  writeFileSync(doc, TINY_DOC, 'utf8')
  const outDir = join(work, 'out')
  try {
    const r = await runCli(['review', doc, '--out', outDir, '--base-url', mock.baseUrl, '--model', 'mock', '--exhaustive', '--packs', packDir, '--as-of', '2026-12-18', '--confirm-as-of'])
    assert.equal(r.status, 0, `基线 review 应 exit 0，stderr=${r.stderr}`)
    assert.equal((await runCli(['audit-review', '--out', outDir])).status, 0)

    const cases: Array<{ name: string; remove: string[] }> = [
      { name: 'exhaustive-stats.json', remove: ['exhaustive/exhaustive-stats.json', 'exhaustive-stats.json'] },
      { name: 'coverage-audit.json', remove: ['exhaustive/coverage-audit.json', 'coverage-audit.json'] },
      { name: 'audit.json', remove: ['audit.json'] },
      { name: 'coverage.json', remove: ['coverage.json'] },
    ]
    for (const c of cases) {
      const bad = join(work, `bad-${c.name.replace(/[^a-z0-9]+/gi, '-')}`)
      cpSync(outDir, bad, { recursive: true })
      for (const rel of c.remove) rmSync(join(bad, rel), { force: true })
      const ar = await runCli(['audit-review', '--out', bad])
      assert.equal(ar.status, 7, `缺 ${c.name}：audit-review 应 exit 7，实际 ${ar.status}；stderr=${ar.stderr}`)
      const ares = parseJsonOut(ar.stdout)
      assert.equal(ares.ok, false)
      const checks = ares.checks as Array<{ id: string; ok: boolean }>
      const ex = checks.filter((x) => x.id.startsWith('exhaustive-'))
      assert.equal(ex.length, 7, `缺 ${c.name} 时仍应有 7 条 exhaustive 检查（实际 ${ex.length}）`)
      for (const x of ex) assert.equal(x.ok, false, `缺 ${c.name}：${x.id} 应 FAIL`)
      assert.equal(checks.filter((x) => !x.id.startsWith('exhaustive-')).length, 22, '旧 21 + D-116 1 条仍保留')
    }
  } finally {
    await mock.close()
    try { rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }) } catch { /* ignore */ }
  }
})

// ------------------------------------------------------------------ 4b) 旧模式兼容：audit-review 仍 exit 0、22 条、无 exhaustive-*

test('CLI 旧模式（不带 --exhaustive）：audit-review 仍 exit 0 / 21 条 / 无 exhaustive-* 检查', async () => {
  const mock = await startMockDsapi({ port: 0, quiet: true, scenario: { candidates: [] } })
  const work = tempDir('legacy')
  const packDir = join(work, 'packs-empty')
  mkdirSync(packDir, { recursive: true })
  const doc = join(work, 'doc.md')
  writeFileSync(doc, TINY_DOC, 'utf8')
  const outDir = join(work, 'out')
  try {
    const r = await runCli(['review', doc, '--out', outDir, '--base-url', mock.baseUrl, '--model', 'mock', '--packs', packDir, '--as-of', '2026-12-18', '--confirm-as-of'])
    assert.equal(r.status, 0, `旧模式 review 应 exit 0，stderr=${r.stderr.slice(0, 300)}`)
    const out = parseJsonOut(r.stdout)
    assert.equal((out.calls as Json).hardCap, 492, '旧模式 hardCap 仍 492')
    assert.equal((out.calls as Json).hitCap, false)
    const audit = readJson(outDir, 'audit.json')
    assert.equal(audit.exhaustive, undefined, '旧模式 audit.json 不带 exhaustive:true')
    assert.equal((audit.calls as Json).hardCap, 492)
    const rt = readJson(outDir, 'runtime.json')
    assert.equal(rt.exhaustive, undefined)
    assert.equal(existsSync(join(outDir, 'exhaustive-stats.json')), false, '旧模式不产 exhaustive-stats.json')
    const ar = await runCli(['audit-review', '--out', outDir])
    assert.equal(ar.status, 0, `旧模式 audit-review 应 exit 0；stderr=${ar.stderr.slice(0, 300)}`)
    const ares = parseJsonOut(ar.stdout)
    assert.equal(ares.ok, true)
    const checks = ares.checks as Array<{ id: string; ok: boolean }>
    assert.equal(checks.length, 22, '旧模式仍为 21 条旧检查 + D-116 的 suggestedEdit-not-placeholder = 22')
    assert.equal(checks.some((c) => c.id.startsWith('exhaustive-')), false)
  } finally {
    await mock.close()
    try { rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }) } catch { /* ignore */ }
  }
})

// ------------------------------------------------------------------ 5) review 审计失败 exit 3

test('CLI review：审计失败时 exit 3（BOOKREVIEW_TEST_FAIL_AUDIT=1 钩子注入 7 条 FAIL）', async () => {
  const mock = await startMockDsapi({ port: 0, quiet: true, scenario: { candidates: [] } })
  const work = tempDir('exit3')
  const packDir = join(work, 'packs-empty')
  mkdirSync(packDir, { recursive: true })
  const doc = join(work, 'doc.md')
  writeFileSync(doc, TINY_DOC, 'utf8')
  const outDir = join(work, 'out')
  try {
    const r = await runCli(['review', doc, '--out', outDir, '--base-url', mock.baseUrl, '--model', 'mock', '--exhaustive', '--packs', packDir, '--as-of', '2026-12-18', '--confirm-as-of'])
    assert.equal(r.status, 0, `基线 review 应 exit 0，stderr=${r.stderr}`)
    assert.equal((parseJsonOut(r.stdout).audit as { ok: boolean }).ok, true)

    // 注入失败：audit 全 7 条 FAIL → review 返回 3（退出码 3 专属 review，audit-review 用 7）
    const env = { ...process.env, BOOKREVIEW_TEST_FAIL_AUDIT: '1' }
    const r3 = await runCli(['review', doc, '--out', outDir, '--resume', '--base-url', mock.baseUrl, '--model', 'mock', '--exhaustive', '--packs', packDir, '--as-of', '2026-12-18', '--confirm-as-of'], { env })
    assert.equal(r3.status, 3, `review 审计失败应 exit 3，实际 ${r3.status}；stderr=${r3.stderr.slice(0, 300)}`)
    const out3 = parseJsonOut(r3.stdout)
    const audit3 = out3.audit as { ok: boolean; failures: string[] }
    assert.equal(audit3.ok, false)
    const fails = audit3.failures
    assert.equal(fails.filter((f) => f.startsWith('exhaustive-')).length, 7, `7 条新检查应全失败：${JSON.stringify(fails)}`)
    for (const id of [
      'exhaustive-no-hitcap',
      'exhaustive-coverage',
      'exhaustive-all-channels-finished',
      'exhaustive-all-windows-finished',
      'exhaustive-candidates-retained',
      'exhaustive-unknowns-disclosed',
      'exhaustive-no-silent-truncation',
    ]) {
      assert.ok(fails.some((f) => f.startsWith(id)), `缺 ${id} 失败：${JSON.stringify(fails)}`)
    }
    // 同一产物不注入时，audit-review 走 7 号退出码（audit 文件本身仍失败时）；看 audit-review 的缺退出码不区分正常
    // 用 review 的产物再做 audit-review：文件完整 7 条全过，exit 0
    const ar = await runCli(['audit-review', '--out', outDir])
    assert.equal(ar.status, 0, `audit-review 应 exit 0；stderr=${ar.stderr.slice(0, 200)}`)
  } finally {
    await mock.close()
    try { rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }) } catch { /* ignore */ }
  }
})

// ------------------------------------------------------------------ 7) EX-06 语义探针 unknown 全链路

test('CLI 语义探针：unknowns 入 unknowns.jsonl/probe.jsonl；audit 仍 29/29，通过且不吞 unknown', async () => {
  const questions = [1, 2, 3, 4, 5].map((n) => ({ id: `q${n}`, answer: 'mock：需确认' }))
  const answer = {
    questions,
    confirmed_no_issue: false,
    reason: '语义探针发现待核项',
    unknowns: [{ question: 'q2', reason: '隐性遗漏疑点证据不足，需编辑核对' }],
  }
  const mock = await startMockDsapi({ port: 0, quiet: true, scenario: { candidates: [], answers: { PROBE: answer } } })
  const work = tempDir('probe-unknown')
  const packDir = join(work, 'packs-empty')
  mkdirSync(packDir, { recursive: true })
  const doc = join(work, 'doc.md')
  writeFileSync(doc, TINY_DOC, 'utf8')
  const outDir = join(work, 'out')
  try {
    const r = await runCli(['review', doc, '--out', outDir, '--base-url', mock.baseUrl, '--model', 'mock', '--exhaustive', '--packs', packDir, '--as-of', '2026-12-18', '--confirm-as-of'])
    assert.equal(r.status, 0, `review 应 exit 0；stderr=${r.stderr.slice(0, 400)}`)
    const out = parseJsonOut(r.stdout)
    assert.equal((out.audit as { ok: boolean }).ok, true, 'unknown>0 但证据充分时 audit 应通过')
    const stats = readJson(outDir, 'exhaustive/exhaustive-stats.json')
    const p = stats.probe as Record<string, unknown>
    assert.equal(p.probes, 4, 'TINY_DOC 2 窗 × 2 轮 = 4 次探针')
    assert.equal(p.confirmedNoIssue, 0)
    assert.equal(p.unknowns, 4)
    assert.equal(stats.unknowns, 4)
    const probeRows = readFileSync(join(outDir, 'exhaustive', 'probe.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>)
    assert.equal(probeRows.length, 4)
    const unknownRows = readFileSync(join(outDir, 'exhaustive', 'unknowns.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>)
    const semantically = unknownRows.filter((u) => u.kind === 'semantic_probe')
    assert.equal(semantically.length, 4)
    assert.ok(semantically.every((u) => u.scope === 'ch01-w01' || u.scope === 'ch02-w01'))
    assert.ok(semantically.every((u) => u.round === 1 || u.round === 2))
    // §13 的「还欠什么」必须等于总 unknown（不能直接拼 candidate.unknown=0）；语义与未决同源
    const reportMd = readFileSync(join(outDir, 'report.md'), 'utf8')
    assert.ok(reportMd.includes('- 还欠什么（未知 / 未决）：**4** 条'), '§13 还欠什么 = 4（总 unknown），不能写成 candidate.unknown=0')
    assert.ok(reportMd.includes('- 语义反问（§4.4）：每轮每窗 6 问，共 **4** 次；确认无问题 **0** 条，未决 **4** 条，失败/未跑 **0** 条'), '§13 语义反问句与 probe 同源')
    // audit.json artifacts 也哈希 probe.jsonl / unknowns.jsonl / exhaustive-stats.json，防事后篡改
    const auditFile = readJson(outDir, 'audit.json')
    const artifacts = auditFile.artifacts as Record<string, unknown>
    for (const rel of ['exhaustive/exhaustive-stats.json', 'exhaustive/unknowns.jsonl', 'exhaustive/probe.jsonl']) {
      assert.equal(typeof artifacts[rel], 'string', `audit.json.artifacts 应包含 ${rel}`)
    }
    // audit 不因 unknown>0 而失败；unknown 数披露在审计结果中
    const ar = await runCli(['audit-review', '--out', outDir])
    assert.equal(ar.status, 0, `audit-review 应 exit 0；stderr=${ar.stderr.slice(0, 300)}`)
    const ares = parseJsonOut(ar.stdout)
    assert.equal(ares.ok, true)
    const checks = ares.checks as Array<{ id: string; ok: boolean }>
    assert.equal(checks.length, 29)
    assert.equal(checks.find((c) => c.id === 'exhaustive-unknowns-disclosed')?.ok, true)
  } finally {
    await mock.close()
    try { rmSync(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }) } catch { /* ignore */ }
  }
})
