FAIL

# rev-viewer 审查结论（双栏工作台 viewer + 本地 HTTP server）

范围：src/viewer/{server,prototype-render,state,upload,app,render}.ts + src/cli.ts 的 serve 子命令
方法：静态读码 + /tmp/rev-viewer 下实测（node 原生跑 .ts），`node --test tests/viewer*.test.ts` 110/110 通过，`tsc --noEmit` 0 错。
只读审查，未改仓库（`git status` 干净）。

## 缺陷清单（按严重度）

### 1. [严重] 无 Origin 头的 POST 可被任意网页跨站触发（CSRF 防护可绕过，改工作台状态 / 上传 / 问 LLM）
- 文件:行：src/viewer/server.ts:1170-1183（`const origin = req.headers.origin; if (typeof origin === 'string' && origin.length > 0) { ... okOrigin = oh === reqHost ... }`）
- 描述：CSRF 校验只在**请求带 Origin 头**时才做；`if (typeof origin === 'string' && origin.length > 0)` 对「没有 Origin 头」的请求直接放行。浏览器 `<form>` POST（`enctype=text/plain` 可构造合法 JSON 体）、`fetch(..., {method:'POST', mode:'no-cors', headers:{'content-type':'text/plain'}})` 等**简单请求（CORS-preflight 不触发）不一定带 Origin**；且服务端对 content-type 不做任何校验（`parseBody` 只 `JSON.parse`）。任何网页都能静默 POST 到 `http://127.0.0.1:<port>/api/action` → 改 `actions.jsonl`/有效裁决；`/api/upload` 落盘任意文件名；`/api/review` 触发一次 server 侧带 `BOOKREVIEW_API_KEY` 的 LLM 调用（放大到缺陷 2 的 key 外泄面）。服务同时支持 `--host 0.0.0.0`（内网同网段任何人也是「同源对手」）。
- 证据（/tmp/rev-viewer/p01-csrf.ts）：
  - `POST /api/action`，header 只有 `content-type: text/plain`、**无 Origin** → `200 {"ok":true,"actionId":"act-1-b0cd7cba","seq":1 ...}`，actions.jsonl 追加成功；
  - `POST /api/upload` 同法 → `200 {"ok":true,"fileName":"evil.txt","bytes":1,...}`；
  - 对照：带 `origin: http://evil.example` → `403 CSRF_ORIGIN_REJECTED`（说明防线本身存在，只是「没带头就跳过」）。
  - body 无需是 application/json：parseBody 不做 content-type 检查。

### 2. [严重] `/api/review` 的 `baseUrl` 只校验 host 是否回环（正则+URL.host），可把 `BOOKREVIEW_API_KEY` 发到任意本机端口
- 文件:行：src/viewer/server.ts:465-475（`const loopback = /^127\.0\.0\.1(:\d+)?$/.test(host) || /^localhost(:\d+)?$/i.test(host) ...`）
- 描述：D-050 的「只允许回环」只验 host 名，不验**端口**也不验**路径**。攻击者只需 `baseUrl: "http://localhost:<任意端口>/…"`（或 `http://127.0.0.1:<port>/…`），server 就会带着环境变量里的 `BOOKREVIEW_API_KEY`（Authorization: Bearer）向该端口发 POST —— 同机其它服务（DSH 本地代理 127.0.0.1:57899、DSH Web GUI 127.0.0.1:50560、任何本机 HTTP 服务）都能收到 key；也构成对本机服务的 SSRF 写面。`http://127.0.0.1:1@127.0.0.1:<port>/v1` 这类 userinfo 写法也一样过正则（host 取的是 `127.0.0.1:<port>`，witness: p02/p02b 里 `n.host==="127.0.0.1:58528"` 时 loopback regex 为 true；注：Node fetch 对带 credentials 的 URL 会抛 `Request cannot be constructed from a URL that includes credentials`，所以 userinfo 变体实际走不通；**真正可用的是改端口那条**）。
- 证据（/tmp/rev-viewer/p02c.ts，api key 走环境变量）：
  - 起一个 127.0.0.1 随机端口服务 → `POST /api/review {baseUrl:"http://localhost:<lport>/admin", arm:"B"}` → 202；
  - 该「本地服务」收到：`{"url":"/admin/chat/completions","auth":"Bearer sk-TEST-SECRET-123","body":"{\"model\":\"m\",\"messages\":[{\"role\":\"system\",...\"你是图书审读智能体 bookreview ..."}` —— 密钥原样外发、且带着完整系统提示词；
  - 端点只要求 `http://localhost:<port>`（`127.0.0.1` 同）。
- 相关：LlmClient.guardUrl 只比 `u.host !== this.base.host`，所以同一端口内还能打任意 path。

### 3. [严重] 上传体无大小上限（MAX_UPLOAD_BYTES=0 ⇒ MAX_UPLOAD_BODY=Number.MAX_SAFE_INTEGER）→ 单请求即可 OOM
- 文件:行：src/viewer/upload.ts:54（`export const MAX_UPLOAD_BYTES = 0`）+ src/viewer/server.ts:99-101（`const MAX_UPLOAD_BODY = MAX_UPLOAD_BYTES > 0 ? ... : Number.MAX_SAFE_INTEGER`）+ server.ts:129-145（readBody 全量 `chunks.push(c)` 缓冲）+ 1185（`/api/upload`、`/api/spec`、`/api/learned/mine-diff` 三端点用这个上限）
- 描述：`MAX_UPLOAD_BYTES=0` 把读体上限设成 `MAX_SAFE_INTEGER`，`readBody` 无上限累积 Buffer，再 `Buffer.concat` 再 base64 解码（峰值 ≈ 3~4× 体量），随后 `writeFileSync` 落盘。任何本机进程 / 上条 CSRF 网页都能一次性把服务撑爆（Node 默认堆 ~4GB，RSS 涨到 GB 级即被 OOM kill）；同时服务端无并发/配额限制。前端只做了提示，服务端「兜一层」的那层被 0 关掉。
- 证据（/tmp/rev-viewer/p04-big.ts）：`GET /api/state` → `upload.maxBytes = 0`；发 64 MiB base64（48 MiB 文件）→ `200 {bytes: 50331648}`，进程 **rss +472 MB**（一个请求）；没到上限，说明理论上可继续加。

### 4. [中-高] `--host 0.0.0.0` 时完全无鉴权也无 Host 校验：同网段任何人可读全量 review/书稿并任意写
- 文件:行：src/viewer/server.ts:1202-1214（host 取 opts.host，`lanUrls` 直接给内网 IP）+ 全部路由无 token 校验；CSRF 只比 Origin 与 `host` 头（1176-1180）
- 描述：`serve --host 0.0.0.0` 的用途是「手机同一内网打开」（cli.ts:282-284 还会打印内网地址）。但无任何口令/token/一次性配对码；也没校验 `Host` 头（CSRF 的对比基准 `req.headers.host` 来自请求本身 → 伪造 Host 一样过）。内网任意设备 curl 即可：`GET /api/state` 拿全书 review + 有效裁决，`POST /api/action` 改 `actions.jsonl`（真实编辑动作/裁决），`POST /api/review` 触发带 key 的 LLM 调用，`GET /api/download?file=report.html` 拿报告。等同把「唯一用户写入口」暴露到 LAN。
- 证据（/tmp/rev-viewer/p07-listen.ts，`host:'0.0.0.0'` → `lanUrls: ['http://172.16.32.108:64658/','http://198.18.0.1:64658/']`）：
  - 带伪造 `Host: attacker.example:80` 的 `GET /api/state` → `200`, body 含 `"effective"`（全量有效视图）；
  - 同法 `POST /api/action`（content-type text/plain）→ `200 {"ok":true,"actionId":"act-1-96666adc","seq":1,...}`（写盘成功）。

### 5. [中] `/api/workflow` 状态机可非法回退 / 跳级：`advanceStage` 只查前置、不查「不能回头」，且可从任意阶段一路回到 upload/review
- 文件:行：src/viewer/server.ts:773-784 + src/store/workflow.ts:96-130（`assertCanEnter`：只有 `format`/`fix`/`export`/`recheck` 的前置校验，`upload` 无前置 → 任何已到后期也能「回退到 upload」；`export` 只要求 review 完成过一次，之后 `currentStage` 可倒回 `review`）
- 描述：`GET /api/workflow` 是只读的，但 `POST /api/workflow {stage}` 直接 `advanceStage(cur, stage as never)` 并 `saveWorkflowState`。`assertCanEnter` 对 `upload` 无任何限制、对已完成的阶段也不限制「已过才可回头」。实测：`review → fix → upload` 被接受（`currentStage:'upload'`，`completed:["upload","review","fix"]`）；`export` 之后 `stage:'review'` 也被接受（`currentStage:'review'`），把「format 必须在 fix 之后」的闸门状态搅乱（`fixDone` 仍为 true）。本任务是「工作流状态迁转是否可能非法/回退」的直接反例。`stage as never` 强转也绕开了类型守卫（未知 stage 靠 `STAGE_ORDER.includes` 抛 `WORKFLOW_STAGE_UNKNOWN`，这一点没问题）。
- 证据（/tmp/rev-viewer/p03-workflow.ts 输出）：
  - `to review 200 review` → `to fix 200 fix` → **`back to upload 200 upload ["upload","review","fix"]`** → `format after fix 200 format` →（recheck 被正确拒：`recheck 必须在 export 之后`）→ `export 200 export` → **`back to review after export 200 review`**。

### 6. [中] `readActionsLenient` 在末行截断/坏行时会**原地重写 actions.jsonl 并丢弃该行之后的全部合法记录**，且 warning 只在 meta 里、无 HTTP 可见告警
- 文件:行：src/store/actions.ts:253-290（`readActionsLenient`：`copyFileSync` 备份 → `writeFileSync(tmp, keptText)` → `renameSync`）+ src/viewer/server.ts:215-226（loadInto 用 lenient，`state.warning` 塞进 meta.actionsWarning 与 audit；`/api/state` 的 meta 会带）
- 描述：append-only 的 `actions.jsonl` 在「某一行为因崩溃截断的残行」时被 lenient 读法**永久截断**（备份到 `actions.corrupt-*.jsonl`）。这是有意的（v1.7 §8A.4 口径）但风险点在于：① 该行之后的**合法**动作（用户已确认的采纳/裁决）也一起丢掉——不是只丢坏行；② 服务端 `applyInput` 每次都会 `readActionsLenient(paths.actions)`（339 行）→ 第一次动作的 loadInto 之后如果文件里出现坏行，会在用户下一次点击时静默改写文件；③ 截断后 `state.actions.length` 变小 → `seq = state.actions.length + 1` 可能撞上备份里已用过的 seq/actionId（备份不参与 → 只靠 new seq 连续，逻辑上不冲突，但审计链断了，且 `state.warning` 在 `/api/action` 的响应里不返回（只有 GET /api/state 的 meta 有））。
- 证据（/tmp/rev-viewer/p14-trunc.ts）：2 条合法动作，把第 2 行截成 40 字符（模拟写一半崩溃）→ 重载后 `actions 1`、`meta.actionsWarning = actions.jsonl: dropped 1 line(s) from line 2 (invalid JSON); backup → actions.corrupt-20270101-114250.jsonl`，**磁盘上原文件只剩 1 行**（第 2 条合法动作没了）。`POST /api/action` 的响应体里**没有**这个 warning。

### 7. [中] `review.json` 的只读 sha256 复核在**写完**之后才做，且是抛错而非回滚——一旦发现被改，effective 已落盘
- 文件:行：src/viewer/server.ts:338-345（`appendAction` → `state.effective = replay(...)` → `writeJson(paths.effective, ...)` → `if (sha256(readFileSync(paths.review)) !== state.reviewSha256) throw BrError('INTERNAL', ...)`）
- 描述：复核是「事后」的：`review.json` 被改的前提下，`appendAction` 已经把动作写进 `actions.jsonl`、`review.effective.json` 也已经用新快照重放落盘（state.effective 已被覆盖），然后才抛 500。后续请求的 `state.effective` 就是「基于被改的 review.json」的视图——虽然请求 500，但状态已经被污染，后续 `GET /api/state` / `GET /api/workbench` 返回污染后的 effective。另外 `state.reviewSha256` 只在 loadInto 时取，若 review.json 在服务运行期被外部改（另一进程重跑 review）→ 下一次任何写动作才报 INTERNAL，但那时已写入。
- 证据：代码路径直读（338→340→341→343）。`/api/state` 的 `meta.reviewSha256` 是 load 时的值，可对照（p11 中 `state.reviewSha256` 字段存在）。注：这条是设计缺陷（fail-late），无法从 API 外部轻易触发（需改 review.json 后立刻发动作）——已用代码路径确认，未做对抗实测。

### 8. [中] 全局 `state/learned` 经验库可在浏览器侧无门槛写入（`/api/learned/add|delete|config` 不要求 loaded、也无二次确认）→ 持久污染后续所有书稿的「规则/词表」
- 文件:行：src/viewer/server.ts:849-885（`/api/learned/config`、`/api/learned/add`、`/api/learned/delete` 直接 `addLearnedRule(...learnedDir)` / `deleteLearnedRule`）+ server.ts:249-251（非 tmp outDir → `DEFAULT_LEARNED_DIR` 即仓库 `state/learned`）
- 描述：这三条路由没有 `requireLoaded()`、没有来源校验；`POST /api/learned/add {kind:'lexicon', wrong:'…', right:'…'}` 会直接写进持久化的经验库（state/learned），后续所有书稿的机械层都按它批改（即「词库与知识包只由人审入库」这条红线的口子：任意能 POST 到 localhost 的人/网页（见缺陷 1）都能入库）。同文件 `/api/learned/mine-diff` 也会在 `autoLearn` 打开时自动批量入库。叠加缺陷 1（无 Origin 的 CSRF）→ 外部网页可静默往词库灌规则。
- 证据：p01 同法可 POST（无 Origin 即过）；代码路径直读 849-885 无 requireLoaded。⚠️ 这是「设计上允许编辑手录」，但缺闸门这一点仍需 lead 判。

### 9. [中] `upload.ts` `saveUpload` 的一处误报/过严：Windows 风格路径 `..\..\evil.txt` 被 400 拒绝（不影响安全），但 `basename` 在 POSIX 下对反斜杠不剥离 → 允许含 `\` 的文件名落盘；`/api/q0`、`/api/review` 用 `basename(body.fileName)` 取回，同样口径
- 文件:行：src/viewer/upload.ts:103-106（`const name = basename(rawName.trim()).replace(...)`; `if (name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) throw`）
- 描述：路径穿越**已挡住**（p13：`../../evil.txt` → 落盘 `evil.txt`；`/etc/passwd` → `passwd`；`..`/`.` → 400）。但 `\` 在 POSIX 的 basename 不会被切，`..\..\evil.txt` 走到 `includes('\\')` 那行才 400（提示 UPLOAD_BAD_NAME），属行为不一致的小坑；不影响安全（仍拒）。另：`fileName` 里的 `%`/控制字符被替换/清除；`upload` 后 `GET /api/q0 {fileName}` 取 `basename` 一致。无安全漏洞，记低。

### 10. [低-中] 数百条 `escapeHtml` 之外的缺失：`/api/download-manuscript?format=pdf` 的 HTML 用 `htmlEsc` 只转 `& < >`，标题插在 `<title>` 里（文本节点，OK），但 `onclick="window.print()"` 内联 script 在 CSP 缺失下仍可执行；下载 `report.html` 是 LLM 生成的 HTML → 依赖 report/render-html.ts 自己的 escape
- 文件:行：src/viewer/server.ts:1088（`const htmlEsc = (s) => s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')`——不转引号，仅用于文本节点），1093（printPage 里内联 `<script>setTimeout(...window.print()...)</script>`），1147（`report.html` 以 `text/html` 直接回，内容由 report/ 生成）
- 描述：无 `Content-Security-Policy` 头；pdf 视图页内联脚本 + `onclick="window.print()"` 由服务端拼（非用户输入，安全）；`report.html` 的转义由 report 模块负责（render-html.ts 有 escapeHtml）。**未发现可达的 XSS**：实测把 `<img src=x onerror=alert(1)>` 塞进 comment summary / bodyMarkdown / bookTitle / 书稿文本 → classic 与 prototype 两种 UI 的页面里 `raw <script>alert` 与 `raw img onerror` 计数均 0（p10-xss.ts），prototype 全 `textContent`、classic `esc()` 到 `&lt;`。此条仅记录「无 CSP + 内联脚本」的纵深防御缺失。

### 11. [低] `GET /api/download-manuscript` 的 fmt 参数未校验 → 任意字符串落入 md/txt 缺省分支（无害）；`GET /api/download` 用 `Object.hasOwn(allow, name)` 挡原型链（OK）
- 文件:行：src/viewer/server.ts:1142-1147（`Object.hasOwn(allow, name) ? allow[name] : undefined`）——已修好，`constructor` 之类不会命中；`/api/download-manuscript` 的 `fmt` 到 1122 的兜底分支（md/txt）——无安全后果。
- 证据：代码直读。

### 12. [低] `review.json` 是主判据但 `readJson`/`JSON.parse` 抛异常时只在 `loadInto` 崩整个 server 启动（无 try）→ CLI `serve` 会打堆栈（非“无报错”口径风险）；端口占用 EADDRINUSE 会原样抛给 CLI（无友好提示，`--debug` 才堆栈）
- 文件:行：src/viewer/server.ts:212-214（`readFileSync`/`readJson` 无 try，坏 review.json → 起服务抛 SyntaxError）+ 1203-1206（`server.once('error', reject)` → EADDRINUSE 直抛）；src/cli.ts:270-280 未包 try。
- 证据（/tmp/rev-viewer/p12-misc.ts）：第二次绑同一端口 → `EADDRINUSE listen EADDRINUSE: address already in use 127.0.0.1:49585` 原样抛出，未转成 BrError；`main()` 的 catch 会打 `error[UNEXPECTED]` + 堆栈（cli.ts:903）。

## 通过/已验证的项（不应再怀疑）
- **路径穿越**：上传文件名 `basename` + `..`/`.`/`/`/`\` 拒绝（p13：`../../evil.txt`→`evil.txt` 落盘在 uploads/ 内）。`/api/download` 白名单 `Object.hasOwn` 且文件名取自 allow 键（非用户输入拼路径）。`/api/open|resume` bookId 用 `basename()`。静态文件路径不存在（全内存渲染）。
- **XSS**：两种 UI 都对 `<img onerror>`/`<script>` 文本转义（p10）——classic 走 `esc()`、prototype 全 `textContent`/createElement；`cua-data` JSON 做了 `<>&` → `\u003c\u003e\u0026` 转义（render.ts:543）。`/api/workbench`、`/api/state` 是 `application/json`。
- **唯一写入口**：`/api/action`、`/api/edit`、`/api/batch_adopt`、`/api/undo`、`/api/seen`、`/api/override_severity`、`/api/mark_needs_fix` 全部落到 `appendAction(actions.jsonl)`；`/api/action` 对 `action:'edit'` 走 `editInputFrom` 同一套校验（绕过被堵）；`/api/action` 泛化端点也被 `replay` 的 BATCH_FORBIDDEN/SEEN_INVALID/OVERRIDE_FORBIDDEN 挡住（p05/p15）。**没有**第二个 actions 写路径（`/api/format/decision` 写 format decisions，不是 actions）。
- **并发写**：同一 tick 两个 POST /api/action → seq 1/2 顺序落盘、actionId 不同、无坏行（p08/p09，重启后 replay 一致）。
- **review.json 只读**：正常路径下 sha 不变（tests + p11）；坏 actions 行可 lenient 恢复并留备份（p14），但见缺陷 6。
- **`tests/viewer*.test.ts` 110/110 pass；tsc 0 错**。
- 其余路由校验：override_severity 越两级 → 400；hint 行 SEEN_INVALID；batch_adopt 含 B 类 → BATCH_FORBIDDEN；`/api/workflow` format-before-fix → FORMAT_BEFORE_FIX；recheck 缺 reason → 400；端口占用 → EADDRINUSE（p12）。

## 复现脚本（都在 /tmp/rev-viewer/，只读仓库）
- p01-csrf.ts（缺陷 1）、p02c.ts（缺陷 2，key 外发）、p04-big.ts（缺陷 3）、p07-listen.ts（缺陷 4）、p03-workflow.ts（缺陷 5）、p14-trunc.ts（缺陷 6）、p10-xss.ts（XSS 反证）、p13-shrink.ts（路径穿越反证）、p08-race.ts / p09.ts（并发）、p11-errmsg.ts、p12-misc.ts。
