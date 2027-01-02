FAIL

第二轮复审（只读）：viewer/server、LLM 客户端、知识包、审计。D-117 的大部分核心修复成立（回归测试与真实产物均已核对，见文末「已核对通过」），但仍有 2 条 MAJOR、2 条 MEDIUM、6 条 LOW 可复现缺陷，其中 LAN 令牌可被 `--host <本机 LAN IP>` 整体绕过、主 `review` 路径仍把 baseUrl 凭据写进 runtime.json。

> 审查基线与并发改动说明：本报告针对提交 `02dbb27` 审查。审查期间（10:52–10:54）其他成员在工作树并发写入了未提交改动（`git status` 显示 9 个文件：`src/viewer/server.ts` 在 `send()` 加安全响应头、`src/pack/load.ts` 加 `basename(existing.file)` 校验、`src/agents/run-review.ts` 修 F-14 覆盖计数，及 docx/pdf/render-md/gate/DECISIONS 等）。并发改动未触及下述 1–10 的缺陷逻辑，但行号有偏移：**`src/viewer/server.ts` 在 `02dbb27` 的行号 +9 即当前工作树行号**（如 962→971、973→982、1268→1277）；`src/agents/run-review.ts` 1844/1877 → 当前 1851/1884；`src/pack/load.ts:158` 不变。缺陷 10 之后的「次要观察」中 `existing.file` 路径穿越已在并发改动里用 `basename` 修掉；旧版本残留未清仍存在。其余被审文件（llm/pack verify/version/util/report audit）工作树与 `02dbb27` 一致。

## 缺陷清单（按严重度，最多 10 条）

### 1. [MAJOR] LAN 令牌在 `--host <本机 LAN IP>` 时完全不启用

- 位置：[src/viewer/server.ts:962](/Users/flunent/BookReview/src/viewer/server.ts#L962)、[973](/Users/flunent/BookReview/src/viewer/server.ts#L973)、[1265](/Users/flunent/BookReview/src/viewer/server.ts#L1265)
- 描述：`isAny` 只匹配通配监听地址 `0.0.0.0 / :: / 0:0:0:0:0:0:0:0`；`lanToken` 只在 `isAny` 时生成，鉴权分支为 `if (lanToken)`。当用户用 `--host 172.16.32.108`（或任一具体内网 IP）把工作台共享给手机时，服务确实监听在 LAN 地址上，但 `lanToken=''` → 全路由无鉴权（无 token、无 cookie、无 CSRF 以外的任何门槛）。仅 `--host 0.0.0.0` 的用法被覆盖，`--host` 帮助本身是通用 `<addr>`。
- 证据（`/tmp/r2-lanip-exp.ts`）：本机 LAN IP `172.16.32.108`，`createViewerServer({host:'172.16.32.108', allowEmpty:true})` → `srv.url='http://172.16.32.108:63822/'`（无 `?token=`）、`lanUrls=[]`；匿名 `GET http://172.16.32.108:63822/api/state` → **200**、匿名 `GET /` → **200**。同机 `--host 0.0.0.0` 时匿名 `/api/state` → 401、`/` → 401（`/tmp/r2-viewer-exp.ts` 的 A 段），对比说明是 `isAny` 判定漏掉了具体 LAN IP。影响：同网段任何人可读全量书稿并任意写（与 F-15 item 2 原始风险同）。
- 建议：LAN 模式按「host 不是回环」判定（`127.0.0.0/8`、`localhost`、`[::1]`、`::1` 之外一律生成 token），而不是只认通配地址。

### 2. [MAJOR] F-07 凭据脱敏不完整：主 `review` 路径仍把 userinfo 写进 runtime.json；doctor 对非法 URL 也保留

- 位置：[src/agents/run-review.ts:1844](/Users/flunent/BookReview/src/agents/run-review.ts#L1844)、[1877](/Users/flunent/BookReview/src/agents/run-review.ts#L1877)；[src/util/url.ts:19](/Users/flunent/BookReview/src/util/url.ts#L19)；[src/llm/doctor.ts:163](/Users/flunent/BookReview/src/llm/doctor.ts#L163)
- 描述：
  1. `runReview` 用未脱敏的 `o.baseUrl` 直接 `defaultRuntime(o.baseUrl, o.model)` 并 `writeRuntime`。LlmClient 虽然剥掉了 userinfo（请求能成功），但落盘的 `runtime.json.baseUrl` 仍含 `user:secretpass@`。F-07 只改了 doctor/client，没有覆盖 `review --base-url` 这条主路径。
  2. `stripUrlCredentials` 在 `new URL()` 抛错时 `catch { return raw }`；随后 `defaultRuntime(raw, model)` 把带凭据的原始串放进 `info.baseUrl`（warnings 虽经脱敏，但 `info` 的 `baseUrl` 字段没脱敏），`doctor` 的 stdout JSON 与 `--out` 写出的 runtime.json 都会带上密码。
- 证据：
  - `node src/cli.ts review fixtures/sample-book.docx --out /tmp/r2-cred-out --base-url "http://user:secretpass@127.0.0.1:1/v1" --model mock --arm A` → exit 0；`/tmp/r2-cred-out/runtime.json` 中 `"baseUrl": "http://user:secretpass@127.0.0.1:1/v1"`；`grep -c secretpass` stderr = 0；`grep -rl secretpass /tmp/r2-cred-out` 只命中 runtime.json。
  - `node src/cli.ts doctor --base-url "http://user:secretpass@127.0.0.1:99999/v1" --model mock --out /tmp/r2-doc-cred` → exit 1；stdout 与 `/tmp/r2-doc-cred/runtime.json` 的 `"baseUrl"` 均含 `user:secretpass@`，warnings 中不含（脱敏只作用于 warnings）。库级验证（`/tmp/r2-doctor-exp.ts`）：`http://user:secretpass@127.0.0.1:99999/v1`、`http://user:secretpass@` 均漏；合法 URL `http://user:secretpass@127.0.0.1:1/v1` 已正确剥净。
- 建议：`runReview` 写 runtime 前 `stripUrlCredentials(o.baseUrl)`（以及 recheck 等传递路径）；`stripUrlCredentials` 的 catch 分支至少按 `redactUrlCredentialsInText` 风格剥离 userinfo，或在 `defaultRuntime`/`writeRuntime` 统一脱敏。

### 3. [MEDIUM] `--host ::` 生成的 `srv.url` / `lanUrls` 是畸形 URL（`http://:::PORT/?token=…`）

- 位置：[src/viewer/server.ts:1268](/Users/flunent/BookReview/src/viewer/server.ts#L1268)、[1270](/Users/flunent/BookReview/src/viewer/server.ts#L1270)、[1273](/Users/flunent/BookReview/src/viewer/server.ts#L1273)
- 描述：`url = \`http://${host}:${port}/${tokenQuery}\`` 对 IPv6 host `::` 没有加方括号，得到 `http://:::62450/?token=<hex>`，`new URL()` 与 `fetch()` 都直接失败；`lanUrls` 用 `url.replace('0.0.0.0', ip)`，对 `::` 是 no-op，返回两条同样的畸形 URL。`isAny` 明确把 `::` 算作 LAN 模式并生成令牌，但该分支的 URL 不可用（模板是旧代码，D-117 在 `isAny`/令牌/LAN 提示上扩展了 `::` 却未修真 URL）。
- 证据（`/tmp/r2-viewer-exp.ts` E 段）：`createViewerServer({host:'::'})` → `url= http://:::62450/?token=cc7645…`；`new URL(srv.url)` 抛 `Invalid URL`；`fetch(srv.url)` → `Failed to parse URL from http://:::62450/?token=…`；`lanUrls` 为两条同串。`--host 0.0.0.0` 正常：`http://127.0.0.1:PORT/?token=…`，`lanUrls` 为 `http://172.16.32.108:PORT/?token=…` 等。
- 建议：`const hostPart = host.includes(':') && !host.startsWith('[') ? \`[${host}]\` : host` 再拼 URL；`lanUrls` 对 `::` 用固定回环/显式方括号替换。

### 4. [MEDIUM] 回环默认模式仍无 Host 校验：伪造 Host + 与之匹配的 Origin 通过 CSRF（DNS rebinding 残余）

- 位置：[src/viewer/server.ts:1212](/Users/flunent/BookReview/src/viewer/server.ts#L1212)–[1231](/Users/flunent/BookReview/src/viewer/server.ts#L1231)
- 描述：Origin 分支只做 `new URL(origin).host === req.headers.host`，从不校验 Host 本身是否回环/是否在白名单。默认 `127.0.0.1` 服务无令牌；攻击者页面可通过 DNS rebinding 让域名解析到 `127.0.0.1:port`，此时浏览器发出的 `Host: evil.example:port` 与 `Origin: http://evil.example:port` 相等 → 通过 CSRF，且 GET `/api/state` 本来就不校验 Host → 可读全量书稿并写动作。F-15 item 2 的「无 Host 校验」只在 `isAny` 模式用 token 补上，默认模式未修（属既有残余，D-117 的「CSRF 加强」未覆盖）。
- 证据（`/tmp/r2-exp2.ts` A 段，raw `node:http` 可控 Host）：回环服务上 `GET /api/state` 带 `Host: evil.example` → **200**；`POST /api/review/status` 带 `Host: evil.example:PORT` + `Origin: http://evil.example:PORT` + JSON → **200**（`POST` 带 `Host: evil.example` + `Origin: http://evil.example` 也 200）。对比：Origin `http://localhost:PORT` + Host `127.0.0.1:PORT` → 403，说明校验做的只是二者相等。
- 建议：非 LAN 模式要求 `Host` 的 hostname 属于 `localhost / 127.0.0.1 / [::1]`（LAN 模式要求属于本机 LAN 地址或回环），否则 403。

### 5. [LOW] baseUrl 覆盖的「同协议 + 同端口」约束被 `sameHost` 绕过

- 位置：[src/viewer/server.ts:485](/Users/flunent/BookReview/src/viewer/server.ts#L485)–[487](/Users/flunent/BookReview/src/viewer/server.ts#L487)
- 描述：`sameHost = wantU.host === cfg.host` 只比 host:port，不查协议；只有 `sameLoopbackPort` 查了 `wantU.protocol === cfg.protocol`。因此 `--base-url https://127.0.0.1:9/v1` 时浏览器可覆盖为 `http://127.0.0.1:9/v1` 被接受（https→http 降级，API key 走明文）；反向 http→https 也被接受。与注释「只允许覆盖为…同协议 + 同端口」不符。
- 证据（`/tmp/r2-viewer-exp.ts` C/D 段）：config `http://127.0.0.1:9/v1` 时 `https://127.0.0.1:9/v1` → **202** ok；config `https://127.0.0.1:9/v1` 时 `http://127.0.0.1:9/v1` → **202** ok（同端口降级）；`http://127.0.0.1:10/v1` 仍 400 `BASE_URL_NOT_ALLOWED`（端口校验本身有效）。`localhost`/`[::1]` 同端口别名正常 202。
- 建议：`sameHost` 同时要求 `wantU.protocol === cfg.protocol`。

### 6. [LOW] `isResponseFormatError` 收紧后漏掉常见否定措辞（旧实现命中、新实现不命中）

- 位置：[src/llm/client.ts:112](/Users/flunent/BookReview/src/llm/client.ts#L112)–[114](/Users/flunent/BookReview/src/llm/client.ts#L114)
- 描述：新规则要求 `json_object|json mode|json schema` 与固定否定词表同现；词表缺 `doesn't support / isn't supported / unavailable / not enabled / disabled`，且不认 `json output mode`。这些文本旧正则（裸 `json_object|json mode`）均命中，新实现返回 false → `requestChat`（[client.ts:465](/Users/flunent/BookReview/src/llm/client.ts#L465)）不会去掉 `response_format` 重试，直接抛 `LLM_HTTP`，后续窗口还会重复发 `response_format`（不是旧日的粘性降级，但会把可降级场景变成 400 失败）。
- 证据（`/tmp/r2-exp2.ts` D 段，node 直调）：
  - `"This model doesn't support JSON mode"` → false
  - `"JSON mode is not enabled for this model"` → false
  - `"json_object is unavailable for this model"` → false
  - `"The model does not support JSON output mode"` → false
  - 正例仍为 true：`response_format is not supported…`、`json_object is not supported`、`Unsupported json_schema type`、`response_format type is unavailable now`；负例 `maximum context length … expected a json object`、`request body is a json_object but invalid` 已不再误判。既有用例 `tests/llm.test.ts:992/1143` 全过。
- 建议：否定词表补 `doesn'?t\s+support|isn'?t\s+supported|unavailable|not\s+enabled|disabled`，并允许 `json\s+(?:output\s+)?mode`。

### 7. [LOW] `audit-review` 的 stats 枚举校验可被 `__proto__` 绕过（`in` + 原型链）

- 位置：[src/report/audit.ts:431](/Users/flunent/BookReview/src/report/audit.ts#L431)–[453](/Users/flunent/BookReview/src/report/audit.ts#L453)
- 描述：新增的枚举合法性检查用 `c.triage in triExp`、`c.severity in sevExp`、`c.actionPolicy in polExp`；`in` 会命中原型链上的 `__proto__`（以及 `constructor`/`toString` 等）。对 `__proto__`，`triExp[c.triage] += 1` 触发 `__proto__` setter（原始值被忽略）→ 不产生 own key、exp 键不变、不报错；`total` 仍等于 `comments.length`，byTriage 各类之和悄悄少 1，整份审计仍 `ok=true`。`constructor`/`toString` 因 `+=` 在 exp 上新建了同名字符串键，会被后续 `cmpMap` 以「应为数字（实际 undefined）」误打误撞拦下；`__proto__` 是真正漏网。
- 证据（`/tmp/r2-audit-exp2.ts`，基于真实 `out/eval-late` 复制后改 `comments[0]` 并同步减 `stats`）：`triage: '__proto__'` → `stats-consistent ok=true`，**`auditReview` overall ok=true**；`severity: '__proto__'` 同样 overall ok=true；`actionPolicy: '__proto__'` 被另一条 `action-policy-complete` 拦下（stats 检查本身仍通过）。对照 `triage: 'bogus'` → `stats-consistent ok=false, detail="条目 c-001-… triage 非法：bogus"`。
- 建议：计数与校验都改用 `Object.hasOwn(triExp, c.triage)`（或 `TRIAGES.includes`）。

### 8. [LOW] `redactUrlCredentialsInText` 误伤「无路径但 query 含 `@`」的正常 URL

- 位置：[src/util/url.ts:29](/Users/flunent/BookReview/src/util/url.ts#L29)
- 描述：正则 `([^/\s:@]+)(?::[^/\s@]*)?@` 里的 `[^/\s@]*` 允许跨过 `?`、`=`、`#`。当 URL 在 `@` 之前没有 `/`（即 host 后直接 `?query`）时，会把 `host?...,...@` 当成 userinfo 整段剥掉。带 `/v1` 等路径段的 URL 不受影响，因此只影响 warnings/报错文本这类自由文本（`redactUrlCredentialsInText` 目前只用于 doctor warnings）。
- 证据（node 直调，`/tmp/r2-exp2.ts` D 段 + 补充）：`redactUrlCredentialsInText('GET http://127.0.0.1:8000?email=editor@example.com failed')` → `'GET http://example.com failed'`；`'probe http://127.0.0.1:8000?x=a@b failed'` → `'probe http://b failed'`；`'http://host:9?token=abc@def'` → `'http://def'`。正常样例 `failed http://user:pw@host:1/v1/x` → `failed http://host:1/v1/x`、`https://example.com/path@tag` 不变、`http://host:8080/ok` 不变。
- 建议：userinfo 段字符类排除 `?`、`#`（如 `[^/\s:@?#]+` 与 `[^/\s@?#]*`），或先按空白切 token 再只对 token 的 authority 部分匹配。

### 9. [LOW] `state.warning` 仍未进入动作响应与前端（F-15 item 4 只修了一半）

- 位置：[src/viewer/server.ts:347](/Users/flunent/BookReview/src/viewer/server.ts#L347)、[309](/Users/flunent/BookReview/src/viewer/server.ts#L309)、[611](/Users/flunent/BookReview/src/viewer/server.ts#L611)/[623](/Users/flunent/BookReview/src/viewer/server.ts#L623)/[635](/Users/flunent/BookReview/src/viewer/server.ts#L635)/[647](/Users/flunent/BookReview/src/viewer/server.ts#L647)/[654](/Users/flunent/BookReview/src/viewer/server.ts#L654)/[666](/Users/flunent/BookReview/src/viewer/server.ts#L666)/[675](/Users/flunent/BookReview/src/viewer/server.ts#L675)；[src/viewer/app.ts](/Users/flunent/BookReview/src/viewer/app.ts)、[src/viewer/prototype-render.ts](/Users/flunent/BookReview/src/viewer/prototype-render.ts)
- 描述：`applyInput` 现在会把 `readActionsLenient` 的 warning 写入 `state.warning`（好），但 `meta()` 只在 `GET /api/state`（[1198](/Users/flunent/BookReview/src/viewer/server.ts#L1198)）返回；所有 `POST /api/action|batch_adopt|undo|edit|seen|override_severity|mark_needs_fix` 的响应仍无 `meta`/`actionsWarning`，且全仓 `actionsWarning` 只出现在 server.ts，前端 app.ts / prototype-render.ts 从不读取/展示。先损坏 actions.jsonl 再重启的场景下，用户只有翻 `/api/state` 原始 JSON 才能看到告警。
- 证据（`/tmp/r2-exp2.ts` B 段）：actions.jsonl 写入坏行后起服务 → `GET /api/state.meta.actionsWarning = "actions.jsonl: dropped 1 line(s) from line 1 (invalid JSON); backup → actions.corrupt-….jsonl"`；随后 `POST /api/action {action:'seen'}` → 200，响应键仅 `ok,actionId,seq,effective,ui,cards,blocks,revisedView`（`hasWarning=false`）；再 `GET /api/state` warning 仍在。`grep -rn "actionsWarning" src tests` 仅命中 server.ts。
- 建议：动作类响应统一附带 `meta: meta()`（或至少 `actionsWarning`），并在前端 notice 区展示一次。

### 10. [LOW] LAN 模式 `srv.url` 带 `?token=` 后不再是可拼接基址；空 `?token=` 会压掉合法 header

- 位置：[src/viewer/server.ts:974](/Users/flunent/BookReview/src/viewer/server.ts#L974)、[1266](/Users/flunent/BookReview/src/viewer/server.ts#L1266)–[1273](/Users/flunent/BookReview/src/viewer/server.ts#L1273)
- 描述：
  1. LAN 模式 `srv.url = http://127.0.0.1:PORT/?token=<hex>`；项目既有消费方式 `srv.url.replace(/\/$/, '') + '/api/state'`（`tests/viewer-upload.test.ts`、`viewer.test.ts`、`viewer-workbench.test.ts` 的 helper 写法）在 LAN 模式下会得到 `…/?token=<hex>/api/state` → token 不匹配 → 401。UI 自身用绝对路径 `fetch('/api/state')` + 首页 `set-cookie`，实测 cookie 流程正常（200），但按 `srv.url` 拼接的调用方/脚本会坏。
  2. `url.searchParams.get('token') ?? header`：查询串为 `?token=`（空串）时 `get` 返回 `''` 而非 `null`，`??` 不回退到 `x-bookreview-token`，带合法 header 也 401（有 cookie 时可救）。
- 证据（`/tmp/r2-viewer-exp.ts` A 段，`--host 0.0.0.0`）：匿名 `/api/state` 401；`?token=<hex>` 200 且 `set-cookie: bttp=<hex>; HttpOnly; SameSite=Strict; Path=/`；仅 header 200；仅 cookie 200；错误 query+合法 cookie 200；`srv.url.replace(/\/$/,'') + '/api/state'` → **401 AUTH_REQUIRED**；`?token=` + 合法 `x-bookreview-token` → **401**（对照 `?token=<hex>` 200）。
- 建议：`const q = url.searchParams.get('token'); const provided = q ? q : String(req.headers['x-bookreview-token'] ?? '')`；`srv.url` 与「带 token 的访问地址」分离（例如保留 `url` 为纯基址，另给 `tokenUrl`/`openUrl`），或在文档/测试 helper 中统一处理。

## 已核对通过（无缺陷）

- **测试**：指定范围 `tests/llm*.test.ts tests/pack*.test.ts tests/viewer*.test.ts tests/audit.test.ts tests/report*.test.ts tests/d117-fixes.test.ts` → **339 pass / 0 fail**（exit 0，34.5s）；另跑全量 `tests/*.test.ts` → **1345 pass / 0 fail**（exit 0，43.0s），无回归。日志 `/tmp/r2-tests.log`、`/tmp/r2-full-tests.log`。
- **知识包验签**：`packs-prod/installed/*.bpkg`（M-K1 1.0.0、M-K2 1.0.1、M-K3 1.0.0、M-K4 1.0.0）与 `packs/installed/*.bpkg`（M-K1、M-K2 1.0.0、M-K2N、M-K3、M-K4）共 9 个全部 `"ok": true`（CLI `pack verify --packs <dir>`）；两目录根下 `.bpkg` 也全部 ok。两份 `trust.json` 均为旧格式「PEM 字符串」trust；`verifyPackBytes` 对旧字符串 trust 通过；伪造未签名 key record（`signedBy: 'ghost'` 缺失）无论作为当前钥还是非当前钥均被拒（`ok:false, code:SIGNATURE, trust chain invalid…`）——`validateTrustChain` 接入生效，records 形式由 `pack-rotate.test.ts` 全过覆盖（旧钥签新钥、轮换后旧包/新包均验过、断链被拒）。`manifest.sha` 新规则未误伤任何现存包。
- **审计 stats**：真实产物 `out/eval-late`（759 条）、`out/eval-late-fullread`（759）、`out/eval-perf`（216）跑 `audit-review` 均 exit 0 / `ok=true`；stats 三类枚举键恒在且为数字（`byTriage` 4 键、`bySeverity` 5 键、`byPolicy` 4 键），未误伤合法产物。`tests/audit.test.ts`、`report*.test.ts` 全过。仅 `__proto__` 边界见缺陷 7。
- **chatJson 截断**：逻辑自洽——`chat()` 只有在「续写带来了新内容且本轮 stop」时才清 `truncated`；`chatJson` 在 `truncated`（length 或 `result.truncated`）时不再接受 strict/repair 结果 → 走重跑，耗尽抛 `LLM_JSON_INVALID`。`tests/llm.test.ts` 的 363（length 续写后可解析）、815（mock-dsapi truncateOnce 端到端）、929（重头重说）、956（4 次续写仍 length 不接受半截）、971（length 后重跑成功）全部通过，无冲突。
- **guardUrl / LlmClient**：`https` 基址拒绝 `http` 同主机、`http` 基址拒绝 `https`（d117 用例 + 实跑）；带 userinfo 的请求 URL 被拒；构造时 `config.baseUrl` / `this.base` 已剥 userinfo；`chatUrl` 用 `this.base.href` 构造，无残留凭据。合法 userinfo baseUrl 的 doctor 探测 `info.baseUrl`、warnings、runtime.json 均干净。
- **CSRF 矩阵（回环）**：无 Origin + `text/plain`（含 `; charset`）/`application/x-www-form-urlencoded`/`multipart/form-data`/缺 content-type → 403 `CSRF_ORIGIN_MISSING`；无 Origin + `application/json`、`Application/JSON; charset=UTF-8`、`application/octet-stream` → 通过；同源 Origin → 通过；异源 Origin / Origin `null` / `localhost:PORT` 对 `127.0.0.1:PORT` → 403 `CSRF_ORIGIN_REJECTED`；同源 Origin + text/plain 或空 content-type → 通过（Origin 分支只认同 Host，合理）。
- **LAN 令牌（`--host 0.0.0.0` 的 0.0.0.0 场景）**：匿名 GET `/`、`/api/state`、POST `/api/review/status` 全 401；`?token=`、`x-bookreview-token`、cookie（首页响应种下）均 200；cookie 属性 `HttpOnly; SameSite=Strict; Path=/`；鉴权先于 CSRF 与 body 读取；错误 query + 合法 cookie 200。UI 端 `fetch('/api/...')` 为绝对路径、首页带 token 的 GET 先种 cookie，实测 `/api/state`、POST 均 200（`/tmp/r2-viewer-exp.ts` A 段），未破坏 UI fetch。缺陷仅在 `--host <具体 LAN IP>` 与 `--host ::`（见 1、3）。
- **`/api/learned/*` requireLoaded**：空目录起服务时 `POST /api/learned/config|add|delete` 均 400 `NO_REVIEW`，且不创建 `.learned-test/`（无持久污染）；`GET /api/learned` 仍 200；加载书稿后的 learned 流程由 `viewer*.test.ts` 全过覆盖。
- **applyInput sha 复核顺序**：载入后篡改 review.json，再 `POST /api/action {action:'dismiss'}` → 500 `INTERNAL "review.json 只读快照在载入后被改动（拒绝写入有效视图）"`；`actions.jsonl` 字节不变、`review.effective.json` 字节不变、`state.actions` 仍为 1（`/tmp/r2-exp2.ts` B 段）。写盘前拒绝成立。
- **zip / compareVersions**：`zipRead` 截断输入抛 `zip: …`（d117 用例），正常 zip/docx（viewer 上传样例、全量测试）解析无回归；`compareVersions` 数值段、缺段、预发布（`-rc1 < release`、`-rc.2 < -rc.10`）、非数字段（`x` vs `1.0.0`、`1.0.x` vs `1.0.1`）均确定性且符合注释，无 NaN 误判。
- **次要观察（未单列为缺陷，影响很低）**：[src/pack/load.ts:158](/Users/flunent/BookReview/src/pack/load.ts#L158) 的旧版清理只 `unlink` `index.json` 中记录的那一个旧文件——若历史目录已囤积多版本（修复前遗留），装新版本后更早的残留仍在；因 `eval/gate.ts` 已改为按 `index.json` 取当前版本，门禁不再受残留影响，属清理不完全而非功能缺陷。另 `existing.file` 原先直接 `join(dir, existing.file)`，被篡改的 index 可让 unlink 指向目录外；当前工作树已加 `basename(existing.file) === existing.file` 校验（并发改动，未提交），该点已收口。

## 复现脚本与日志（均在 /tmp，只读仓库）

- `/tmp/r2-viewer-exp.ts`：LAN 令牌流转/CSRF 矩阵/baseUrl 覆盖/`--host ::`（A–E 段）
- `/tmp/r2-exp2.ts`：伪造 Host+Origin、warning/sha 顺序、pack trust 旧格式与伪造链、util/LLM/版本谓词
- `/tmp/r2-doctor-exp.ts`：doctor 凭据边界（合法/非法 URL）
- `/tmp/r2-lanip-exp.ts`：`--host <LAN IP>` 无令牌匿名访问
- `/tmp/r2-audit-exp.ts`、`/tmp/r2-audit-exp2.ts`：audit 枚举校验（`constructor`/`bogus`/`__proto__`）
- `/tmp/r2-cred-out/`、`/tmp/r2-doc-cred/`：`review`/`doctor` 凭据落盘产物
- `/tmp/r2-tests.log`（339 pass）、`/tmp/r2-full-tests.log`（1345 pass）
