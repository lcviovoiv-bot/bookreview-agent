FAIL

结论：D-117 第二轮修复的验收清单项**全部实测通过**（见「已核对项」）；但残留 **3 处可复现缺陷**——其中 2 处仍属「凭据明文落进 runtime.json / stdout」的同类问题（F-07 残余路径），1 处是通配绑定下 `openUrl` 的健壮性/一致性问题。建议补齐后再终验。

## 缺陷清单（3 条）

### 1. [中 / MAJOR] viewer 的 `/api/spec` 与 `/api/user-prompt` 把带 userinfo 的原始 `llmBaseUrl` 写进 `.workspace/runtime.json`（凭据落盘，F-07 残余路径）
- 位置：`src/viewer/server.ts:732`（`/api/spec` 手写回退对象 `baseUrl: llmBaseUrl`）→ `:749` `writeJson(rtFile, nextRt)`；`src/viewer/server.ts:768`（`/api/user-prompt` 手写回退对象 `baseUrl: llmBaseUrl`）→ `:785` `writeRuntime(file, next)`。
- 描述：`defaultRuntime` 已用 `stripUrlCredentials` 脱敏，但 viewer 这两处在工作区没有既有 `runtime.json` 时**手写 RuntimeInfo 回退对象**，绕过 `defaultRuntime`，直接写入原始 `llmBaseUrl`。只要 `serve --base-url 'http://user:secretpass@host/v1'`（或 `BOOKREVIEW_BASE_URL` 带凭据），首次「格式规范上传」或「额外修改建议」即把明文口令持久化到 `<outDir>/.workspace/runtime.json`，且 `/api/spec` 与 `/api/user-prompt` 各自独立可触发。commit 标题「凭据全路径脱敏」/ 任务项 2 的「runtime.json 不含密码」只覆盖了 review/doctor 路径，viewer 路径漏了。
- 证据（均实测）：
  - 仅 `POST /api/spec`（全新目录，`createViewerServer({baseUrl:'http://user:secretpass@127.0.0.1:1/v1'})`）→ 200，`.workspace/runtime.json` 的 `baseUrl` = `http://user:secretpass@127.0.0.1:1/v1`，文件含 `secretpass` = **true**。
  - 仅 `POST /api/user-prompt`（全新目录）→ 200，同样 `baseUrl` 带 `user:secretpass@`，`secretpass` = **true**。
  - 真实 CLI：`node src/cli.ts serve --out <tmp> --port 0 --base-url 'http://user:secretpass@127.0.0.1:1/v1'` → `POST /api/user-prompt` → 200，`<tmp>/.workspace/runtime.json` 含 `secretpass` = **true**。
  - 实验脚本：`/tmp/r3-viewer-cred.mjs`、`/tmp/r3-viewer-cred2.mjs`（日志见本轮输出）。
- 修复方向：两处回退对象改为 `baseUrl: stripUrlCredentials(llmBaseUrl)`，或直接 `defaultRuntime(llmBaseUrl, llmModel)` 后再展开；`:846` 的 `runRecheck` 入参经 `runReview → defaultRuntime` 已脱敏（本轮未发现该路径落盘凭据）。

### 2. [低 / MINOR，凭据脱敏边界] 非法 URL 的文本回退正则对密码含 `?`、`#`、空白、`/`（以及非法 URL 且密码含 `@`）仍会泄漏凭据
- 位置：`src/util/url.ts:18-21`（`new URL` 抛错时回退 `redactUrlCredentialsInText`）、`src/util/url.ts:31`（`([^/\s:@?#]+)(?::[^/\s@?#]*)?@`）。
- 描述：合法 URL 走 `new URL` 路径均正确（含密码里 `%40`、`@` 等）；但 URL 非法时回退到文本正则：userinfo 字符类排除了 `? #` 与空白/`/`，且只匹配到第一个 `@`。于是 `http://user:pa?ss@127.0.0.1:99999/v1` 完全不匹配、原样返回；`http://user:p@ss@127.0.0.1:99999/v1` 只剥掉 `user:p@`、残留 `http://ss@127.0.0.1:99999/v1`。而 doctor 对非法 baseUrl 仍会把 `baseUrl` 与 warnings 落盘/回显，导致 stdout、runtime.json、stderr 都带密码。
- 证据（均实测）：
  - 单元：`stripUrlCredentials('http://user:pa?ss@127.0.0.1:99999/v1')` → 原样（含 `pa?ss@`）；`'http://user:p@ss@127.0.0.1:99999/v1'` → `http://ss@127.0.0.1:99999/v1`；`#`、空格、`/` 在密码中同样原样返回。
  - 真实 CLI：`node src/cli.ts doctor --base-url 'http://user:pa?ss@127.0.0.1:99999/v1' --model mock --out /tmp/r3-doctor-adv` → stdout 2/22-25 行、runtime.json 的 `baseUrl`+`warnings`、stderr 6 处均出现 `user:pa?ss@`。
  - **任务指定用例已通过**：`http://user:pass@127.0.0.1:99999/v1` → `http://127.0.0.1:99999/v1`，stdout/runtime.json/stderr 无 `user:pass`/`pass@`。
- 修复方向：`stripUrlCredentials` 的 catch 分支不要依赖该 query-safe 正则；对「作为 baseUrl 整串输入」的非法 URL 可按 authority 段（首个 `/ ? #` 之前或 scheme 之后到首个 `/ ? #`）尝试找最后一个 `@` 再剥离，或解析失败时用更宽的策略并单独保证 `?email=` 场景（该场景是合法 URL，不会走 catch 分支）。

### 3. [低 / MINOR，健壮性/一致性] `--host 0.0.0.0` / `::` 通配绑定时 `openUrl` 仍是 `http://0.0.0.0:port/?token=…` / `http://[::]:port/?token=…`，不是回环地址；`loopbackUrl` 成死代码
- 位置：`src/viewer/server.ts:1300`（`loopbackUrl` 计算）、`:1307`（`openUrl: lanMode ? tokenUrl : loopbackUrl`）；`src/cli.ts:281` 打印 `srv.openUrl ?? srv.url`。
- 描述：`:1286-1288` 注释明确「0.0.0.0 / :: 浏览器不能直接访问 `http://0.0.0.0:port`（部分系统会拒），统一给出回环地址」；`url` 确实归一为 `http://127.0.0.1:port/`，但 LAN 模式下 `openUrl` 取的是 `tokenUrl`（其 host 仍是 `0.0.0.0` / `[::]`），`loopbackUrl` 仅在 `!lanMode` 分支被用到（此时与 `tokenUrl` 恒等，实际是死计算）。与注释意图和「可打开地址」契约不完全一致：本机 macOS `curl` 实测 200 可用，但其他系统/浏览器可能拒绝；且 `serve:` 打印的主地址就是 `0.0.0.0` / `[::]`。
- 证据（CLI 实测，见 `/tmp/r3-serve-*.log`）：
  - `--host 0.0.0.0` → `serve: http://0.0.0.0:55513/?token=8f55…`（`srv.url` 实为 `http://127.0.0.1:55513/`）；`curl` 该打印地址 → 200，去 token 基址 → 401。
  - `--host ::` → `serve: http://[::]:55516/?token=915a…`（`srv.url` 实为 `http://127.0.0.1:55516/`）；`curl` → 200，基址 → 401；`lanUrls` 为 `http://172.16.32.108:55516/?token=…` 等正常。
  - 修复方向：`openUrl: isAny ? loopbackUrl : (lanMode ? tokenUrl : loopbackUrl)`（或直接 `lanMode ? loopbackUrl : loopbackUrl` 化简为 `loopbackUrl`）；`lanUrls` 保持实际内网 IP 不变。顺手补 `serve --host 0.0.0.0/::` 打印断言。

## 已核对项（全部通过）

**测试（实验 1）**
- `node --test tests/llm*.test.ts tests/pack*.test.ts tests/viewer*.test.ts tests/audit.test.ts tests/report*.test.ts tests/d117-fixes.test.ts` → **tests 341 / pass 341 / fail 0**（43.1s，退出码 0；日志 `/tmp/r3-testrun.log`）。含 `viewer.test.ts`、`viewer-upload.test.ts`、`viewer-audit-b.test.ts`、`viewer-workbench.test.ts`、`viewer-pdf.test.ts`、`viewer-render.test.ts`、`viewer-mobile-sync.test.ts`、`d117-fixes.test.ts` 等。

**1. LAN 鉴权 / openUrl / `?token=` 回退 / 安全头 / `url` 拼接（实验 2，`/tmp/r3-viewer-exp.mjs`，69 项断言 68 PASS，唯一 FAIL 是我脚本对 `::` 的 `url` 预期写错：按代码设计 `::` 的 `url` 归一为 `http://127.0.0.1:port/`，实际行为正确）**
- `--host 0.0.0.0`：`srv.url` = `http://127.0.0.1:port/`（纯基址）；`openUrl` 带 token；`lanUrls` 每条带 `?token=`，首条 `http://172.16.32.108:port/?token=…` 实测 200。
- `--host 172.16.32.108`（具体 LAN IP）：`srv.url` = `http://172.16.32.108:port/`；`openUrl` 带 token；`lanUrls=[]`。
- `--host ::`：`srv.url` = `http://127.0.0.1:port/`；`openUrl` = `http://[::]:port/?token=…`；`lanUrls` 为 `http://<LAN IP>:port/?token=…`（无 `http://:::port/` 畸形）。
- 三种绑定均：匿名 `GET /` 与 `GET /api/state` → **401 `AUTH_REQUIRED`**；带 `openUrl` token 的 `GET /` → **200** 且 `Set-Cookie: bttp=<token>; HttpOnly; SameSite=Strict; Path=/`；随后仅带 Cookie 访问 `/api/state` → 200；`x-bookreview-token` 头 → 200；`?token=` 空串 + 合法 header → 200（回退 header 生效）；`?token=` 空串且无 header/cookie → 401；错误 token → 401。
- `srv.url` 拼 `/api/state`（旧写法）：回环下无 token 直接 200、`url === openUrl`；LAN 下基址无 token，凭 Cookie / header 访问 200（`url` 未夹带 token，拼接不被破坏）。
- 安全响应头（200 与 401 均带）：`x-content-type-options: nosniff`、`x-frame-options: DENY`、`referrer-policy: no-referrer`、`content-security-policy: default-src 'self'; …; frame-ancestors 'none'; base-uri 'self'`。
- CLI `serve:` 打印：`--host 0.0.0.0` / `::` / `172.16.32.108` 均打印带 token 的 `openUrl`（`src/cli.ts:281` 生效）；`curl` 打印地址 200、去 token 基址 401。（通配绑定打印 0.0.0.0/[::] 见缺陷 3。）

**1b. 回环默认模式（实验 2 同脚本）**
- `srv.url === srv.openUrl === http://127.0.0.1:port/`（无 token）；普通 `GET /`、`GET /api/state` → 200。
- 测试 helper 同款「无 Origin + `content-type: application/json`」的 `POST /api/seen` → **200 `ok:true`**。
- 同源浏览器 `Origin: http://127.0.0.1:port` + `Host: 127.0.0.1:port` 的 `POST /api/undo` → **200 `ok:true`**。
- `Host: localhost:port` → 200；`Host: [::1]:port` → 200。
- 伪造 `Host: evil.example:port`：`GET /`、`GET /api/state` → **403 `HOST_NOT_ALLOWED`**（不泄露 `loaded`）；`Host: 127.0.0.1.evil.example:port` → 403；`Host: evil.example:port` + `Origin: http://evil.example:port` 的 POST → **403 `HOST_NOT_ALLOWED`**（写动作被挡）。
- 无 Origin + `text/plain` POST → 403 `CSRF_ORIGIN_MISSING`；无 Origin + 缺 content-type → 403。
- 跨源：Origin 端口不同 → 403 `CSRF_ORIGIN_REJECTED`；`Origin: http://localhost:port` vs `Host: 127.0.0.1:port` → 403；同源 Origin + `text/plain` → 过 CSRF（到 handler，返回 400 `UNDO_TARGET_MISSING`，非 403）。

**1c. `actionsWarning`（实验 2 同脚本）**
- 损坏 `actions.jsonl`（`not-json\\n`）载入：`/api/state` 的 `meta.actionsWarning` = `actions.jsonl: dropped 1 line(s) from line 1 (invalid JSON); backup → …`。
- `POST /api/seen`、`POST /api/undo` 及后续动作的 200 响应均带同串 `actionsWarning`（状态粘滞）；干净目录动作响应不含该键。
- 代码核对：7 个动作响应（`/api/action`、`/api/batch_adopt`、`/api/undo`、`/api/edit`、`/api/seen`、`/api/override_severity`、`/api/mark_needs_fix`，`server.ts:621/633/645/657/664/676/685`）均带 `...(state.warning ? { actionsWarning: state.warning } : {})`，无遗漏的动作端点。

**1d. `baseUrl` 覆盖 `sameHost` 校验 protocol（实验 2 同脚本）**
- 服务端配置 `https://127.0.0.1:9/v1` 时：浏览器覆盖 `http://127.0.0.1:9/v1`（同 host:port 降协议）→ **400 `BASE_URL_NOT_ALLOWED`**；`http://localhost:9/v1` → 400；`https://127.0.0.1:10/v1`（不同端口）→ 400；`https://192.168.1.5:9/v1`（非回环）→ 400。错误信息正确回显配置端点 `https://127.0.0.1:9`。
- 同协议回环别名（http 配置 + `http://localhost:9` / `http://[::1]:9`）由 `tests/viewer-upload.test.ts`（本轮 341 通过）覆盖，未过度拒绝。

**2. 凭据脱敏 / `isResponseFormatError`（实验 6–8，`/tmp/r3-llm-audit-exp.mjs`、CLI 实测）**
- `review fixtures/sample-book.txt --out /tmp/r3-review-creds --base-url 'http://user:secretpass@127.0.0.1:1/v1' --arm A`：exit 0；`runtime.json.baseUrl` = `http://127.0.0.1:1/v1`；runtime.json / stdout / stderr 均无 `secretpass`、`user:secret`。
- `doctor --base-url 'http://user:pass@127.0.0.1:99999/v1' --model mock --out /tmp/r3-doctor-creds`：exit 1（`probeOk=false`，符合判活）；stdout、runtime.json、stderr 均无 `user:pass`/`pass@`；`runtime.json.baseUrl` = `http://127.0.0.1:99999/v1`，warnings 中 URL 已脱敏。
- `redactUrlCredentialsInText('http://host:8000?email=editor@example.com')` → 原样；带路径 `…/v1?email=editor@example.com&x=1` → 原样；`http://user:pass@host:8000/v1?email=editor@example.com` → `http://host:8000/v1?email=editor@example.com`；`…/#frag@x` → 原样（不再误伤 query/fragment 中的 `@`）。
- `isResponseFormatError` 反例 14 条全部 `false`，含 `unsupported content format`、`maximum context length exceeded: context_length_exceeded`、`maximum context length is 4096 tokens, expected a json object`、`request body is a json_object but invalid`、`Invalid parameter: temperature…`、`Unrecognized request argument supplied: reasoning_effort`、`json parse error…`、`The model returned invalid JSON: expected a json object`、`content format unsupported…` 等。
- 正例 16 条全部 `true`，含 `response_format is not supported`、`Invalid parameter: response_format`、`json_object is not supported`、`json mode is unsupported by this model`、`doesn't support json mode`、`json mode is unavailable`、`json output mode is not enabled`、`json schema is disabled`、`no json mode available`、`without json mode`、`unsupported parameter: json_object` 等；否定词表补全有效、未引入反例误判。

**3. 审计（实验 4–5）**
- `/tmp/r2-audit-exp2.ts` 等价实验（`/tmp/r3-llm-audit-exp.mjs`）：把 `comments[0]` 的 `triage` / `severity` / `actionPolicy` 改为 `__proto__` 并相应扣减 `stats.by*` 后：`stats-consistent` 均 **ok=false** 且 detail 为「条目 … triage 非法：__proto__」/「severity 非法：__proto__」/「actionPolicy 非法：__proto__」，overall `ok=false`（actionPolicy 另触发 `action-policy-complete`）；不再漏检，也不再被 `in` 原型链误判为合法。
- 合法产物：`out/eval-late/review.effective.json` 直接 `auditReview` → `ok=true`、0 失败；CLI `node src/cli.ts audit-review --out out/eval-late` → **22/22 checks passed, failed 0, exit 0**；`out/eval-late-fullread`、`out/eval-perf` 同为 22/22、exit 0（warnings 1 为既有披露，不属失败）。

## 备注（不计缺陷）
- r2 新增的自动化回归仅覆盖 PROOF 局部改法与 agreed 去重（`tests/d117-fixes.test.ts` +2）；viewer/LLM 的 r2 修复没有对应单测，本轮由实测脚本覆盖；建议修复上述缺陷时补最小回归（LAN 三绑定 401/200、伪造 Host 403、`?token=` 回退、protocol 降级 400、actionsWarning、viewer 凭据落盘、非法 URL 脱敏、`__proto__`）。
- 工作区当前有一处**未提交改动**：`src/viewer/server.ts:988-989`（Host 解析从模板字符串改为 `'http://' + …` 字符串拼接，行为等价）；本轮所有实测均在该工作树状态下进行；`git status` 仅此一项 `M`。
- 实验脚本与日志：`/tmp/r3-viewer-exp.mjs`、`/tmp/r3-llm-audit-exp.mjs`、`/tmp/r3-viewer-cred.mjs`、`/tmp/r3-viewer-cred2.mjs`；`/tmp/r3-testrun.log`、`/tmp/r3-review-creds{.stdout,.stderr}`、`/tmp/r3-doctor-creds{.stdout,.stderr}`、`/tmp/r3-doctor-adv{.stdout,.stderr}`、`/tmp/r3-serve-*.log`。仓库内未改任何文件。
