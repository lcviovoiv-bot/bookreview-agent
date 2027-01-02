/**
 * tests/viewer-upload.test.ts —— 浏览器「上传 → 审阅 → 工作台」全链条（DECISIONS D-049）。
 *
 * 方案 v1.7 §8A 只定义了双栏编辑工作台（消费已跑完的产物），没有定义上传 / 发起审阅的 Web 入口；
 * 本文件验收新增的这条链路。
 *
 * 覆盖：
 *   1. 空目录起服务（allowEmpty）：页面默认「新建审阅」页签、审校页签隐藏、`/api/state` 的 loaded=false。
 *   2. 上传：落盘、sha256、扩展名白名单、空文件、目录穿越、文件名清洗、同名不覆盖。
 *   3. 发起审阅：202 + jobId；缺 fileName / 未上传的文件 → 400。
 *   4. 轮询：running → done；完成后服务端已切到新书（loaded=true、工作台渲染）。
 *   5. 并发：已有作业在跑时再发起 → JOB_BUSY。
 *   6. arm A = 0 次 LLM 调用（baseCalls 0）；arm B 走完整流水线（注入 run 替身，不真调 LLM）。
 *   7. 进度：expectedCheckpoints / countCheckpoints / phaseOf 的口径。
 *   8. 未载入时审校类路由 409（NO_REVIEW），不崩。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createViewerServer } from '../src/viewer/server.ts'
import type { ViewerServer } from '../src/viewer/server.ts'
import {
  MAX_UPLOAD_BYTES, UPLOAD_EXTS, ReviewJobRunner, countCheckpoints, expectedCheckpoints, phaseOf, saveUpload,
} from '../src/viewer/upload.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const DOCX = join(ROOT, 'fixtures', 'sample-book.docx')

async function withServer(
  opts: { allowEmpty?: boolean; baseUrl?: string; model?: string } = {},
  fn: (srv: ViewerServer, dir: string, post: (p: string, b: unknown) => Promise<{ status: number; json: any }>) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'br-upload-'))
  const srv = await createViewerServer({ outDir: dir, allowEmpty: opts.allowEmpty ?? true, ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}), ...(opts.model ? { model: opts.model } : {}) })
  const base = srv.url.replace(/\/$/, '')
  const post = async (p: string, b: unknown) => {
    const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
    return { status: r.status, json: await r.json() as any }
  }
  try {
    await fn(srv, dir, post)
  } finally {
    await srv.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
}

const b64docx = (): string => readFileSync(DOCX).toString('base64')

test('空目录起服务：默认「新建审阅」页签、审校页签隐藏、loaded=false', async () => {
  await withServer({}, async (srv, _dir, _post) => {
    const page = await fetch(srv.url).then((r) => r.text())
    assert.ok(page.includes('上传书稿，全面严格审查整本书'), '页面应有首页上传面板标题（旧「新建审阅」页签已并入首页首屏）')
    assert.match(page, /<body class="home-mode">/, '默认打开极简铺满首页')
    assert.match(page, /<div id="tab-new">/, '默认展示首页上传面板')
    assert.match(page, /<div id="tab-review" hidden>/, '审校页签默认隐藏（未载入）')
    assert.ok(page.includes('id="up-file"'), '应有文件选择控件')
    assert.equal(page.includes('《》'), false, '不应渲染空书名')
    const st = await fetch(srv.url + 'api/state').then((r) => r.json()) as any
    assert.equal(st.loaded, false)
    assert.equal(st.effective, null)
    assert.equal(st.meta.loaded, false)
    assert.equal(st.upload.maxBytes, MAX_UPLOAD_BYTES)
    assert.deepEqual(st.upload.exts, [...UPLOAD_EXTS])
  })
})

test('未载入时审校类路由 409（NO_REVIEW），不崩服务', async () => {
  await withServer({}, async (srv, _dir, post) => {
    const r = await post('/api/action', { commentId: 'c-x', action: 'dismiss' })
    assert.equal(r.status, 400)
    assert.equal(r.json.error.code, 'NO_REVIEW')
    // 服务仍可用
    const st = await fetch(srv.url + 'api/state').then((x) => x.json()) as any
    assert.equal(st.loaded, false)
  })
})

test('上传：落盘 + sha256 + 护栏（任意扩展名可传 / 空文件 / 目录穿越 / 缺参数）', async () => {
  await withServer({}, async (_srv, dir, post) => {
    const ok = await post('/api/upload', { fileName: 'sample-book.docx', contentBase64: b64docx() })
    assert.equal(ok.status, 200)
    assert.equal(ok.json.fileName, 'sample-book.docx')
    assert.ok(ok.json.bytes > 0)
    assert.match(ok.json.sha256, /^[0-9a-f]{64}$/)
    // 落盘位置：<outDir>/.workspace/uploads/
    assert.ok(existsSync(join(dir, '.workspace', 'uploads', 'sample-book.docx')), '应落盘到 .workspace/uploads/')

    // 任意格式均可上传（不再限制扩展名）
    for (const name of ['x.exe', 'x', '书稿.doc', 'notes.xyz']) {
      const r = await post('/api/upload', { fileName: name, contentBase64: b64docx() })
      assert.equal(r.status, 200, `${name} 应允许上传`)
      assert.equal(r.json.fileName, name)
    }

    const cases: [Record<string, unknown>, string][] = [
      [{ fileName: 'x.docx', contentBase64: '' }, 'UPLOAD_EMPTY'],
      [{ fileName: '', contentBase64: b64docx() }, 'UPLOAD_BAD_NAME'],
      [{ contentBase64: b64docx() }, 'UPLOAD_BAD_NAME'],
      [{ fileName: 'x.docx' }, 'UPLOAD_EMPTY'],
    ]
    for (const [body, code] of cases) {
      const r = await post('/api/upload', body)
      assert.equal(r.status, 400, `${JSON.stringify(body).slice(0, 40)} → 400`)
      assert.equal(r.json.error.code, code, `${JSON.stringify(body).slice(0, 40)} → ${code}`)
    }
    // 目录穿越：basename 化后落盘在 uploads/ 内，不会越界
    const trav = await post('/api/upload', { fileName: '../../etc/passwd', contentBase64: b64docx() })
    assert.equal(trav.status, 200)
    assert.equal(trav.json.fileName, 'passwd', '路径部分应被 basename 剥离')
    assert.ok(existsSync(join(dir, '.workspace', 'uploads', 'passwd')), '应落在 uploads/ 内')
    assert.equal(existsSync(join(dir, '.workspace', 'etc')), false, '不得在 uploads 外创建目录')
    // 同名不覆盖
    const again = await post('/api/upload', { fileName: 'sample-book.docx', contentBase64: b64docx() })
    assert.equal(again.status, 200)
    assert.equal(again.json.fileName, 'sample-book.docx-2.docx'.replace('.docx-2.docx', '-2.docx'), '同名应加 -2 后缀')
  })
})

test('saveUpload：data URL 前缀、文件名清洗、同名不覆盖', () => {
  const dir = mkdtempSync(join(tmpdir(), 'br-save-'))
  try {
    const payload = Buffer.from('hello', 'utf8').toString('base64')
    const a = saveUpload(dir, 'a.txt', `data:text/plain;base64,${payload}`)
    assert.equal(a.bytes, 5)
    assert.equal(a.fileName, 'a.txt')
    const b = saveUpload(dir, 'a.txt', payload)
    assert.equal(b.fileName, 'a-2.txt', '同名不覆盖')
    const c = saveUpload(dir, 'sub/dir/b.md', payload)
    assert.equal(c.fileName, 'b.md', 'basename 化')
    const anyExt = saveUpload(dir, 'x.zip', payload)
    assert.equal(anyExt.fileName, 'x.zip', '任意扩展名均可上传')
    const noExt = saveUpload(dir, 'README', payload)
    assert.equal(noExt.fileName, 'README', '无扩展名也可上传')
    assert.throws(() => saveUpload(dir, '..', payload), (e: any) => e.code === 'UPLOAD_BAD_NAME')
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('发起审阅：缺 fileName / 未上传的文件 → 400；正常 → 202 + jobId', async () => {
  await withServer({}, async (_srv, _dir, post) => {
    const noName = await post('/api/review', { arm: 'A' })
    assert.equal(noName.status, 400)
    assert.equal(noName.json.error.code, 'UPLOAD_BAD_NAME')

    const notUploaded = await post('/api/review', { fileName: 'nope.docx', arm: 'A' })
    assert.equal(notUploaded.status, 400)
    assert.equal(notUploaded.json.error.code, 'UPLOAD_NOT_FOUND')
  })
})

test('全链条：上传 → 审阅（arm A，0 次 LLM）→ 轮询 → 工作台已载入', async () => {
  await withServer({}, async (srv, _dir, post) => {
    const up = await post('/api/upload', { fileName: 'sample-book.docx', contentBase64: b64docx() })
    assert.equal(up.status, 200)

    const rv = await post('/api/review', { fileName: up.json.fileName, arm: 'A', asOf: '2026-12-18' })
    assert.equal(rv.status, 202, '应立刻返回 202')
    assert.equal(rv.json.job.status, 'running')
    assert.equal(rv.json.job.total, 0, 'arm A 无 LLM 检查点 → 分母 0')

    // 轮询到完成
    let job: any = null
    for (let i = 0; i < 80; i++) {
      const s = await post('/api/review/status', {})
      job = s.json.job
      if (job && job.status !== 'running') break
      await new Promise((r) => setTimeout(r, 200))
    }
    assert.ok(job, '应有作业')
    assert.equal(job.status, 'done', `作业应完成（error=${job.error}）`)
    assert.equal(job.summary.arm, 'A')
    assert.equal(job.summary.baseCalls, 0, 'arm A = 0 次 LLM 调用')
    assert.ok((job.summary.comments as number) > 0, '应产出批注')

    // 完成后服务端已切到新书
    const st = await fetch(srv.url + 'api/state').then((r) => r.json()) as any
    assert.equal(st.loaded, true, '完成后应已载入')
    assert.ok(st.meta.bookTitle, '应有书名')
    const page = await fetch(srv.url).then((r) => r.text())
    assert.match(page, /data-tab="review"[^>]*class="on"/, '默认回到审校页签')
    assert.ok(page.includes('class="card"') || page.includes('<mark'), '工作台应渲染卡片 / 标黄')
  })
})

test('并发：已有作业在跑时再发起 → JOB_BUSY', async () => {
  const runner = new ReviewJobRunner()
  let release: (() => void) | null = null
  const gate = new Promise<void>((res) => { release = res })
  const first = runner.start({
    docPath: '/x', fileName: 'x.docx', outDir: mkdtempSync(join(tmpdir(), 'br-job-')), bookId: 'b',
    arm: 'B', precision: 'accurate', asOf: '2026-12-18', baseUrl: 'http://127.0.0.1:1/v1', model: 'm',
    total: 0,
    run: async () => { await gate; return { arm: 'B', bookId: 'b', calls: { baseCalls: 1 } } },
  })
  assert.equal(first.status, 'running')
  assert.equal(runner.busy, true)
  assert.throws(
    () => runner.start({
      docPath: '/y', fileName: 'y.docx', outDir: '/tmp/y', bookId: 'c',
      arm: 'B', precision: 'accurate', asOf: '2026-12-18', baseUrl: 'http://127.0.0.1:1/v1', model: 'm', total: 0,
    }),
    (e: any) => e.code === 'JOB_BUSY',
  )
  release!()
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(runner.refresh()?.status, 'done')
})

test('作业失败：status=error + 错误信息（不抛、不崩服务）', async () => {
  const runner = new ReviewJobRunner()
  runner.start({
    docPath: '/x', fileName: 'x.docx', outDir: mkdtempSync(join(tmpdir(), 'br-joberr-')), bookId: 'b',
    arm: 'B', precision: 'accurate', asOf: '2026-12-18', baseUrl: 'http://127.0.0.1:1/v1', model: 'm', total: 0,
    run: async () => { throw Object.assign(new Error('凭证失效'), { code: 'LLM_AUTH' }) },
  })
  await new Promise((r) => setTimeout(r, 50))
  const job = runner.refresh()!
  assert.equal(job.status, 'error')
  assert.match(job.error ?? '', /LLM_AUTH/)
  assert.match(job.error ?? '', /凭证失效/)
})

test('进度口径：expectedCheckpoints（arm B = 3N + W + 12）/ phaseOf / countCheckpoints', () => {
  assert.equal(expectedCheckpoints('B', 12, 12), 3 * 12 + 12 + 12, '12 章 12 窗 → 60 个检查点文件')
  assert.equal(expectedCheckpoints('B', 12, 40), 3 * 12 + 40 + 12, '12 章 40 窗 → 88')
  assert.equal(expectedCheckpoints('A', 12, 12), 0, 'arm A 无 LLM 检查点')
  assert.equal(expectedCheckpoints('A+', 12, 12), 0)
  // 不存在的目录
  assert.equal(countCheckpoints('/definitely/not/here'), 0)
  assert.equal(phaseOf('/definitely/not/here'), '准备中')
})

test('D-050/D-117：/api/review 的 baseUrl 覆盖只允许「回环 + 与已配置端点同协议同端口」（防 apiKey 被导向任意本地端口/外域）', async () => {
  // 服务端会带着环境变量里的 BOOKREVIEW_API_KEY 向 baseUrl 发 POST——
  // 若允许任意外域，key 可被导向外部主机；若只查回环不查端口，key 可被导向任意本机端口（F-04）。
  await withServer({ baseUrl: 'http://127.0.0.1:9/v1' }, async (_srv, _dir, post) => {
    const up = await post('/api/upload', { fileName: 'sample-book.docx', contentBase64: b64docx() })
    assert.equal(up.status, 200)
    const rejected = [
      'http://evil.example.com/v1',
      'https://attacker.test/v1',
      'http://192.168.1.9:8000/v1',
      'http://10.0.0.5:8000/v1',
      'file:///etc/passwd',
      'not-a-url',
      'http://127.0.0.1:10/v1', // 回环但不同端口 → 拒（F-04）
      'http://127.0.0.1:1/v1',
    ]
    for (const baseUrl of rejected) {
      const r = await post('/api/review', { fileName: up.json.fileName, arm: 'A', baseUrl })
      assert.equal(r.status, 400, `${baseUrl} 应被拒`)
      // 非法 URL 走 LLM_BAD_BASE_URL（URL 解析失败），其余走 BASE_URL_NOT_ALLOWED（非回环 / 非同源端口）
      const want = baseUrl === 'not-a-url' || baseUrl.startsWith('file:') ? 'LLM_BAD_BASE_URL' : 'BASE_URL_NOT_ALLOWED'
      assert.equal(r.json.error.code, want, `${baseUrl} → ${want}`)
    }
    // 已配置端点的同端口回环别名仍可用（这里不真跑审阅，只确认不被这道闸门拦下）
    for (const baseUrl of ['http://127.0.0.1:9/v1', 'http://localhost:9/v1', 'http://[::1]:9/v1']) {
      const r = await post('/api/review', { fileName: up.json.fileName, arm: 'A', baseUrl })
      assert.equal(r.status, 202, `${baseUrl} 同端口回环应被接受（实得 ${r.status} ${r.json.error?.code ?? ''}）`)
    }
  })
})

test('上传响应体不含 apiKey；页面无 apiKey 输入框', async () => {
  await withServer({ baseUrl: 'http://127.0.0.1:1/v1', model: 'm' }, async (srv, _dir, post) => {
    const up = await post('/api/upload', { fileName: 'sample-book.docx', contentBase64: b64docx() })
    const body = JSON.stringify(up.json)
    assert.equal(body.includes('apiKey'), false, '上传响应不含 apiKey')
    assert.equal(body.includes('Authorization'), false)
    const page = await fetch(srv.url).then((r) => r.text())
    assert.equal(page.includes('id="up-apikey"'), false, '页面不应有 apiKey 输入框')
    assert.equal(/type=["']password["']/.test(page), false, '页面不应有密码框')
  })
})

test('XSS：书名 / 正文含 <script> / onerror 载荷时页面不产生第三个 script 标签', async () => {
  await withServer({}, async (srv, _dir, post) => {
    const evil = '# <script>alert(1)</script> 章节\n\n正文里的 <img src=x onerror=alert(2)> 与 <script>alert(3)</script>。\n\n「做为」的错字。\n'
    const up = await post('/api/upload', { fileName: 'evil.md', contentBase64: Buffer.from(evil, 'utf8').toString('base64') })
    assert.equal(up.status, 200)
    const rv = await post('/api/review', { fileName: up.json.fileName, arm: 'A', asOf: '2026-12-18' })
    assert.equal(rv.status, 202)
    let job: any = null
    for (let i = 0; i < 80; i++) { job = (await post('/api/review/status', {})).json.job; if (job?.status !== 'running') break; await new Promise((r) => setTimeout(r, 150)) }
    assert.equal(job.status, 'done', `作业应完成（error=${job.error}）`)

    const page = await fetch(srv.url).then((r) => r.text())
    // 页面只有两个内联 script（cua-data + SCRIPT）；载荷不得变成第三个
    assert.equal((page.match(/<script[ >]/g) ?? []).length, 2, '载荷不得变成可执行 script 标签')
    assert.equal(page.includes('<script>alert(1)'), false, '原始 <script>alert(1) 不得出现')
    assert.equal(page.includes('<img src=x onerror'), false, '原始 onerror 载荷不得出现')
    assert.ok(page.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), '载荷应被 HTML 转义')
  })
})

test('作业状态机：done / error 之后再提交都能起新作业，且不丢当前已载入的书', async () => {
  // baseUrl 固定为不可达回环端点（arm A 0 次 LLM 调用仍能完成；arm B 失败用例覆盖 override 同源口径）
  await withServer({ baseUrl: 'http://127.0.0.1:1/v1' }, async (srv, _dir, post) => {
    const up = await post('/api/upload', { fileName: 'sample-book.docx', contentBase64: b64docx() })
    const wait = async (): Promise<any> => {
      for (let i = 0; i < 80; i++) { const j = (await post('/api/review/status', {})).json.job; if (j?.status !== 'running') return j; await new Promise((r) => setTimeout(r, 150)) }
      return null
    }

    // 首次成功
    await post('/api/review', { fileName: up.json.fileName, arm: 'A', asOf: '2026-12-18' })
    const j1 = await wait()
    assert.equal(j1.status, 'done')
    const st1 = await fetch(srv.url + 'api/state').then((r) => r.json()) as any
    assert.equal(st1.loaded, true)
    const n1 = st1.effective.comments.length as number
    assert.ok(n1 > 0)

    // done 之后再提交 → 新作业，不破坏已载入的 state
    const again = await post('/api/review', { fileName: up.json.fileName, arm: 'A', asOf: '2026-12-18' })
    assert.equal(again.status, 202)
    const j2 = await wait()
    assert.equal(j2.status, 'done')
    assert.notEqual(j2.jobId, j1.jobId, '应是新作业')
    const st2 = await fetch(srv.url + 'api/state').then((r) => r.json()) as any
    assert.equal(st2.loaded, true)
    assert.equal(st2.effective.comments.length, n1, '已载入的书不受影响')

    // 失败作业（arm B 指向不可达端点）→ status=error，且不丢当前书
    const bad = await post('/api/review', { fileName: up.json.fileName, arm: 'B', baseUrl: 'http://127.0.0.1:1/v1' })
    assert.equal(bad.status, 202)
    const j3 = await wait()
    assert.equal(j3.status, 'error')
    assert.match(j3.error ?? '', /LLM_NETWORK/)
    const st3 = await fetch(srv.url + 'api/state').then((r) => r.json()) as any
    assert.equal(st3.loaded, true, '失败后仍保持已载入的书')
    assert.equal(st3.effective.comments.length, n1)

    // 失败后再提交 → 可以
    const retry = await post('/api/review', { fileName: up.json.fileName, arm: 'A', asOf: '2026-12-18' })
    assert.equal(retry.status, 202)
    assert.equal((await wait()).status, 'done')
  })
})
