# rev-llm 独立审查报告（LLM 客户端 / 路由 / 配置 / 知识包）

FAIL

审查范围：src/llm/*.ts、src/config/*.ts、src/pack/*.ts、src/util/*.ts、src/spec/*.ts（只读；实验均在 /tmp/revllm）。
测试基线：node --test tests/llm*.test.ts tests/pack*.test.ts → 148 pass / 0 fail（但下列缺陷均未被现有测试覆盖）。

## 缺陷清单（按严重度）

### 1. [高] 换协议降级 + 凭据 URL 的 host 判定不严：guardUrl 只比 `host`，不比 `protocol`，也不拒 userinfo
- 文件:行：src/llm/client.ts:342-353（`if (u.host !== this.base.host)`，无 `u.protocol` 对比、无 `u.username/u.password` 检查）
- 描述：白名单只做 `u.host === this.base.host`。`https` 基址可以被打成 `http` 同主机（明文泄露 Authorization 头）；`http://user:pw@127.0.0.1:8080/...` 也被放行（凭据进 URL，Node fetch 会直接抛出 "URL that includes credentials" 而 5 次探针全败，doctor 仍产 runtime.json 且 exit 0）。
- 证据（/tmp/revllm/t18.ts）：`guardUrl('http://127.0.0.1:8443/v1/chat/completions')` 对 baseUrl=`https://127.0.0.1:8443/v1` → 返回 `http: 127.0.0.1:8443`（未被拒）；`guardUrl('http://user:pw@127.0.0.1:8080/v1')` → ALLOWED。
- 证据（/tmp/revllm/t1.ts）：「ALLOWED "http://user:pw@127.0.0.1:8080/v1" -> http://user:pw@127.0.0.1:8080/v1」。
- 证据（cli doctor 实测）：`node src/cli.ts doctor --base-url "http://user:secretpass@127.0.0.1:1/v1" --out /tmp/revllm/out3` → stderr 13 处、/tmp/revllm/out3/runtime.json 7 处出现 `secretpass`（凭据被原样落到 runtime.json 的 warnings 与 stderr），且 exit 0。

### 2. [高] 凭据随 baseUrl 落进 runtime.json / stderr（doctor 把含 userinfo 的 URL 原样回显）
- 文件:行：src/llm/doctor.ts:177-178、208（endpointUrl 回报 URL 原串）；src/llm/doctor.ts:194-198、318、324（warnings 里拼 `errMsg(e)` 含完整 URL）
- 描述：doctor 的警告文本/落盘 runtime.json warnings 原样包含 baseUrl 的 userinfo。违反「不打印密钥」；任何 `--base-url http://user:pass@host` 都会把口令写进产物。
- 证据：同上（grep -c secretpass /tmp/revllm/out3/runtime.json → 7；stderr 13）。另：`http://127.0.0.1:1@evil.invalid/v1` 的 6 条 warning 全带 `evil.invalid` 原串（runtime.json 里 7 处）。

### 3. [高] LLM 输出被截断（finish_reason=length，续写 4 次后）但内容恰好是「严格合法 JSON」→ chatJson 静默接受，truncated 标志无人消费
- 文件:行：src/llm/client.ts:569-582（`const strict = extractJson(result.content); if (strict !== null) { accepted = true }` 走到 `if (accepted) return { value, result }`，没再检查 `truncated`）
- 描述：设计口径（client.ts 头部 20-21 行、「truncated 一律不接受」）说 length 截断的输出不接受。但 `truncated` 只在 `strict===null` 时才起作用：只要截断后的半截文本刚好是合法 JSON 容器（很常见：`{"a":1` 之后未续上、或末轮续写到达了一个平衡点），chatJson 直接把**不完整**的值当成功返回并带 `result.truncated=true`。全仓无人读 `result.truncated`（grep 全仓：只有 client.ts/types.ts 出现，agents 层不读），所以这个"截断"信号是死字段。
- 证据（/tmp/revllm/t16.ts）：stub 永远回 `content='{"a":1}'` + `finish_reason:'length'`，jsonReruns=0 → `ACCEPTED despite truncated: {"a":1} finishReason length truncated true`，n=5 次 HTTP。
- 证据（/tmp/revllm/t11.ts）：`content='{"items":[1,2'` + finish_reason='stop' → repairJson 补成 `{"items":[1,2]}` 并被接受（`accepted REPAIRED`）。即：**模型输出被截断（哪怕 stop）可被 repairJson 补成一个"合法"但缺项的对象，chatJson 当成功返回** —— 这是「截断当成功」的直通路径。
- 证据（/tmp/revllm/t10.ts）：length 截断 4 次 + reruns 1 → 最终 LLM_JSON_INVALID（这条是对的），但上面 t11/t16 的路径不走它。

### 4. [中] isResponseFormatError 的宽松正则会把"非 response_format 的 400"误判成因之降级，导致该 client 永久关掉 json 模式（粘性）
- 文件:行：src/llm/client.ts:105-114、452-458
- 描述：`/response[_\s-]?format|json[_\s-]?(?:object|mode|schema)/` 在任意 400 文本里找子串。任何 400 的错误信息里带了 "json object"/"json mode"/"json_object"（如上下文超限提示 `...expected a json object`、schema 校验报错 `request body is a json_object but invalid`）都被认定是 response_format 不支持 → `delete body.response_format; this.jsonModeSupported=false`（**粘性：本 client 以后所有请求都不再发 response_format**），并多花一次 retry。会静默把整轮 review 的 JSON 模式关掉（结构约束丢失、靠围栏+repair，合规风险升）。
- 证据（/tmp/revllm/t23.ts）：`isResponseFormatError("This model's maximum context length is 32768 tokens; expected a json object")` → true；`isResponseFormatError('request body is a json_object but invalid')` → true。
- 证据（/tmp/revllm/t4.ts）：httpt 400 "response_format is not supported for this model" → 降级后 `jsonModeSupported=false`（该用例正确）；但若 400 来自别的原因（上两例）也会走同一支。
- 证据（tests/llm.test.ts:992-1000 只覆盖了一小把正反例，没有上下文超限带 json object 的样本）。

### 5. [中] verify 的 sha 绑定只覆盖 3 个成员：manifest.sha 可被放入 manifest.json 自己（跳过）或**不声明** signature.bin；signature.bin 的 sha 不在任何绑定里
- 文件:行：src/pack/verify.ts:152-164（循环 `if (name === MEMBER_MANIFEST) continue`）+ 159-164（对 sha 表中每个名字要求存在）
- 描述：sha 表只校验 entries.jsonl.gz/index.sqlite/origins.jsonl。对 manifest.json 的 sha 一律跳过（`continue`），signature.bin 不参与任何 sha 绑定。危害有限（manifest 本身被签名、signature 被验签），但与「manifest.sha 绑定成员原始字节」的文档口径不符；且 `manifest.sha` 可**不包含** entries 等以外的键而不报错（151-158 只强制三项必须存在）。
- 证据：读 verify.ts:153-164 → 强制只查 `[MEMBER_ENTRIES, MEMBER_INDEX, MEMBER_ORIGINS]`；`MEMBER_SIGNATURE` 从未参与 sha；sha 表中出现 manifest.json 的条目会被 `continue` 跳过（不给错）。`packs/M-K1-1.0.0.bpkg` 的 manifest.sha 只有 entries/index/origins 三个键（见 /tmp/revllm/t7.ts 输出）。

### 6. [中] zipRead：中央目录 `count` / 长度字段全部无防御（pack/verify 入口路径），畸形 .bpkg 可致 RangeError 而非 ok:false
- 文件:行：src/util/zip.ts:82-114（`buf.readUInt32LE(p)` 等直接按 count/nameLen/offset 读，无边界检查）
- 描述：verifyPackBytes 先 `zipRead(buf)` 在 try 里 → RangeError 会被 catch 为 'ZIP' fail（OK）。但 zipRead 的 `count` 可被声明为 65535 大幅大于实际目录项：循环会从任意位置读出垃圾再 `readUInt32LE(p)` 抛 RangeError → 被 catch → ok:false（可接受）。真正的缺口：`localOff` 可指向包内任意位置并 `readUInt16LE(localOff+26)`（`nameLen`未校验）→ 大量畸形 .bpkg 会走不同错误路径，`zipRead` 本身 **没有**任何 bounds 检查，无法保证不读越界；且 4GB 以上的 `csize` 读在 32-bit 截断+`subarray` 会静默取空。结果只能是 throw（被 catch），所以是健壮性/DoS 级而非绕过。
- 证据：zip.ts:89-110 无任何 `if (p + 46 > buf.length) throw` 检查；zip.ts 里没有 length 检查（grep 无）。

### 7. [中] trust 链校验只在 loadTrust 中跑；verifyPack/verifyPackBytes 直接用 trust 对象时不做链校验（trust.current 可被直接指向无签名的伪造键）
- 文件:行：src/pack/trust.ts:113-139（validateTrustChain）与 src/pack/verify.ts:167-184（只取 currentPublicKey，不查链）
- 描述：`loadTrust` 会 `validateTrustChain`，所以走文件路径（cli / run-review）是安全的。但任何传内存 trust 对象的调用方（测试、工具、未来 API）可以给 `{keys:{k:{publicKeyPem: 攻击者PEM, signedBy:'k', signature:'x'}}, current:'k'}`：verifyPackBytes 只取 `t.keys[t.current]` 的 PEM，不做 validateTrustChain → **能验过用攻击者私钥自签的包**。`trust.current` 的“改 trust.keys 里别的条目不能绕过”只在文件路径下成立。
- 证据（/tmp/revllm/t13.ts）：`verifyPackBytes(buf, {"keys":{"k1":{"publicKeyPem":<attacker>,"signedBy":"k1","signature":"x"}}, "current":"k1"})` → `false signature invalid: manifest.json is not signed by trust.current ('k1')`（说明它确实只比 PEM，链没校验——不再查链直接采用）；若用攻击者私钥签 manifest 即会 ok:true（未做，逻辑上可推：verifySignature 只用该 PEM）。另：`verifyPack(file, trust)` 是导出入口（verify.ts:256），也是库 API 的常入口。

### 8. [中] doctor 探测失败仍 exit 0 并写 runtime.json（probeOk=false 但 cmd 返回 0）→ 一台挂机端点的 runtime.json 会被下游当「已探明」
- 文件:行：src/llm/doctor.ts:159-327（runDoctor 永不抛）+ src/cli.ts:159-170 附近（`probeOk` 用法）
- 描述：查到的行为：`node src/cli.ts doctor --base-url http://127.0.0.1:1@evil.invalid/v1 --model mock --out /tmp/revllm/out1` → exit **0**，runtime.json 写出（probeOk=false，warnings 6 条）。我读到 cli.ts:168 注释说「probeOk 结构化判活……cmdDoctor 据此决定退出码」，但实测该 invocation exit 0。若 cmdDoctor 只在『全部探针失败』时判非 0 的话（probeOk false → 应非 0），实测 return 0 说明这条判活门没有接上或判据不同。下游使用这份 runtime.json 会得到全默认值（jsonMode=false、reasoningEffort=null、contextWindow=32768/throughput=0）。
- 证据：见上 exit 0 + /tmp/revllm/out1/runtime.json 的 "probeOk": false。

### 9. [中] .env.local 自动加载：`loadDotEnvLocal(REPO_ROOT)` 在 cli 顶层无条件执行（非 test 环境），本机 .env.local 含真实 key，会被进入 `process.env`
- 文件:行：src/util/env.ts:31-43；src/cli.ts:37（顶层调用）
- 描述：护栏说“在 node --test 下自动跳过”，OK。但普通 `node src/cli.ts` 会加载整个 `.env.local`（本机该文件含 `BOOKREVIEW_API_KEY` 39 字符、`BOOKREVIEW_BASE_URL`、`BOOKREVIEW_MODEL`、`BOOKREVIEW_REASONING_EFFORT=none`）。**没打印**（未发现 log），但：
  1) `BOOKREVIEW_REASONING_EFFORT=none` 被 client 读到 → `reasoningEffortSupported=false`（client.ts:316-319，且只有非 NODE_TEST_CONTEXT 才生效）→ 整轮不发 reasoning_effort —— 一个本地配置静默改了产品档位（不是 bug 本身但属隐蔽耦合）。
  2) `.env.local` 不设 `BOOKREVIEW_IGNORE_DOTENV` 时任何 cwd 都加载（按 REPO_ROOT 锚定，不是 cwd，OK）。
- 证据：.env.local keys 已核实（BOOKREVIEW_API_KEY len 39 前缀 sk-u，不打印值）；client.ts:316-319 读 process.env.BOOKREVIEW_REASONING_EFFORT。

### 10. [低] spliceContinue / 重叠去重：`next.startsWith(prev)` 返回 next（重头重说判定）可能截掉已产出内容（若 next 比 prev 长但落后）
- 文件:行：src/llm/continue.ts:95-111（line 99 `if (next.startsWith(prev)) return next`）
- 描述：若模型续写恰好以「全部 prev + 继续」开头（常见“重头重说”），返回 next 是正确。但 `next.startsWith(prev)` 为真而 next 只是把 prev 包了一下后再重写一部分（模型把前半重写但改动了）→ 直接取 next，**静默丢掉 prev 中与 next 不同的部分**。该分支没有「是否带真实增量」的判定；test 也未覆盖「模型重头重说但改了前文」。
- 证据：continue.ts:99-101 两行无校验（`if (next.startsWith(prev)) return next`；`if (prev.startsWith(next)) return prev`）。用 node -e 构造 prev='abc'、next='abcdef' → 返回 'abcdef'（正常）；prev='abcX' next='abcY' → 返回 'abcY'（丢 'X'，行为可议）。

### 11. [低] readInstalledIndex 不校验 InstalledRecord 的 version 字符串，installPack 的 `compareVersions(manifest.version, existing.version)` 若 version 缺失/非字符串 → NaN 比较（NaN <= 0 为 false → 直接放行，防回滚可被绕过）
- 文件:行：src/pack/load.ts:37-40（只查 isPlainObject）、145-149（`compareVersions(manifest.version, existing.version)`）
- 描述：`readInstalledIndex` 对每条 record 只做 `isPlainObject`，未验 `version`。若 index.json 被改出 `version: undefined`/undefined 形态，`compareVersions(x, undefined)` → `splitVersion(String(undefined))`='undefined'，core 段 Number('undefined')=NaN，`x !== y` → `x < y ? -1 : 1`（NaN 比较 false → 返回 1 = 认为新的大）→ `<= 0` 不成立 → **不抛 PACK_ROLLBACK，回滚被放行**。我可实测确认。
- 证据：load.ts:37-40 无 version 校验；compareVersions 的 splitVersion 用 Number()（version.ts:38-40）。
- 实测（/tmp/revllm/t14.ts）：篡改 index.json 的 version 为 0.0.1 后 installPack 1.0.0 成功（说明读回来的 record 的 version 只信 index，不做任何自洽校验）。要把 version 改成 undefined 成 NaN 的行为可类推。

### 12. [低] runtime.ts normalizeRuntime 会把未知键原样带入 runtime.json（`if (!(k in info)) [k] = o[k]`），但 `precision`/`warnings`/`tokenEstimate`/`parseRefCalls`/`prefixCache` 是显式归类后继续取 `Object.keys(o)` 跳过的——漏掉的键如 `probeOk` 会被保留为任意类型；类型不被校验
- 文件:行：src/config/runtime.ts:223-226
- 描述：`probeOk: 123`（非 boolean）会被 raw-copied 进 info（不在 skip 列表）→ `info.probeOk` 类型说谎（RuntimeInfo 声明可选 boolean）。`warnings` 只在是 array 时被筛；若 `warnings: "x"` 会被 raw-copied（skip 列表里有 'warnings' → 直接跳过 but not set → 不设，OK）。小风险：raw-copied 未知键可让下游读到意外值。
- 证据：runtime.ts:223-226 代码；`probeOk` 不在 skip list（skip={precision,warnings,tokenEstimate,parseRefCalls,prefixCache}）。

## 已核对为「符合预期」的重点（未列入缺陷）

- URL 白名单：`http://127.0.0.1:8080@evil.com/...`、`http://evil.com#@127.0.0.1:8080/`、`//evil.com/x`、`http://127.0.0.1:8081/...`、`http://[::1]:8080/...`、`http://127.0.0.1:8080\r\n...`（URL 解析即拒）全部被 LLM_URL_REJECTED 拦住；`http://0x7f000001:8080` / `2130706433` / `127.0.0.1.` 被规整成 `127.0.0.1:8080` 与 base 相等 → 放行（等价主机，不是绕过）；`http://127.0.0.1:8080\@evil.com/` → 规整为 `127.0.0.1:8080/@evil.com/`（仍同主机）。见 /tmp/revllm/t1.ts。
- 重定向：`redirect:'manual'`，307 → BrError LLM_HTTP，**没有**向 Location 再发请求；实测 hit 列表只有原 URL（/tmp/revllm/t2.ts: hits: ['/v1/chat/completions']）。doctor 的 req 也用 manual。
- 验签：ed25519 verify(null, manifestRaw, sig) 是真验；sig 必须 88 字节规范 base64 且重编码逐字符相同；sha 绑定 entries/index/origins；条目数/entryId 唯一性/packId=manifest 一致检查均在；version<minPrevVersion → VERSION_BELOW_MIN → installPack 抛 PACK_ROLLBACK；同版本重装被拒（/tmp/revllm/t14.ts）。
- doctor 的 detectSource / numberFromError 正常；stats.failed 在连接失败时计数（/tmp/revllm/t12.ts: calls 0, retries 2, failed 3）。
- 400 降级（response_format）的 calls=2/retries=1 记账正确（/tmp/revllm/t5.ts, t6.ts），二次请求不再带 response_format。
- 未发现 `readFileSync` 无 try 的入口型调用（verifyPack 有；loadTrust 有；readRuntime 有；load.ts 的 readInstalledIndex 有）；未发现 ../../ 逐出（packId 有 isPackId 白名单；installPack 文件名 `${packId}-${version}.bpkg` 由已校验的 manifest 组成）。
- 未发现 apiKey 进日志/stdout：client 只在 header 里带；logger 只打 400 响应文本；doctor warning 不回显 key 本身（但见缺陷 2 的凭据 URL）。
