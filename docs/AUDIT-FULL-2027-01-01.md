# bookreview 全仓审查报告（2027-01-01）

> **处置状态（2027-01-02）**：本报告全部缺陷已由 **D-117** 修复（三轮：修复→独立复审→修复→复审→终审修复），流水账见 [`docs/AUDIT-FIX-ROUNDS.md`](AUDIT-FIX-ROUNDS.md)，终审子报告归档于 `docs/audit-fix-2027-01-02/`。终态门禁：typecheck 0 错、单测 1350/1350、ci-assert 21/21、`gate.ts` 10 步 + `--exhaustive` 11 步全 PASS、`gate.ts --prod --packs packs-prod` PASS（M-K3 凭 W-005 豁免披露）。

> 审查基线：`6a534ee`（main，工作树干净）· 范围：整个 bookreview 仓库（`src/` 166 个 TS 文件 / 4.4 万行、`tests/` 80 个测试文件、`eval/`、`tools/`、`lexicon/`、`fixtures/`、`docs/`，以及本机 `packs-prod/` 安装态）
> 方法：8 路只读独立审查（fuse / run-review / mechanical / doc / edit / report / viewer / llm）+ lead 亲自跑全部门禁与关键复核
> 结果：**FAIL** —— 默认门禁 10 步全绿、`--exhaustive` 11 步全绿；但**存在 2 个 BLOCKER 级仲裁缺陷、1 个 CRITICAL 级 ReDoS、1 个 MAJOR 级门禁/数据回归（`--prod` 门禁 FAIL）**，以及多组 MAJOR/MINOR 级缺陷（详见 §3）。

---

## 1. 审查范围与方法

| 线 | 审查对象 | 报告 |
| --- | --- | --- |
| lead | 门禁 / 评测 / 答案对照 / 迁移后安装态 / 横向一致性 | 本文件 §2、§3 |
| rev-fuse | `src/fuse/*.ts`（arbitrate 2086 行等） | 完整 |
| rev-runreview | `src/agents/*`（run-review 2017 行、exhaustive、probe、通道、窗口、预算） | 部分（上游 503 中断；实验脚本 `/tmp/rr-exp` 由 lead 复核） |
| rev-mechanical | `src/mechanical/**` + `lexicon/*.tsv` | 完整 |
| rev-doc | `src/doc/*.ts` + `src/structure/*.ts` | 部分（中断；实验 `/tmp/revdoc` 由 lead 复核） |
| rev-edit | `src/edit/*.ts` + `src/store/*.ts` | 部分（中断；实验 `/tmp/revedit` 由 lead 复核） |
| rev-report | `src/report/*.ts` + `src/compliance/*.ts` | 部分（中断；实验 `/tmp/rev-report` 由 lead 复核） |
| rev-viewer | `src/viewer/*.ts` + `cli serve` | 完整 |
| rev-llm | `src/llm/*`、`src/pack/*`、`src/config/*`、`src/util/*`、`src/spec/*` | 完整 |

说明：审查期间上游模型服务大量 503，run-review / doc / edit / report 四路在收尾阶段中断。已完成的完整报告在 `/tmp/review-rev-{fuse,mechanical,viewer,llm}.md`；四路中断线留存的实验脚本由 lead 亲自重跑复核，结论一并计入本报告（标注「lead 复核」）。

---

## 2. 门禁与评测实测（lead 亲测，2027-01-01）

### 2.1 门禁

| 步骤 | 结果 |
| --- | --- |
| `node tools/typecheck.ts` | PASS（0 错） |
| `node --test tests/*.test.ts` | PASS **1332/1332**，0 fail |
| `node eval/ci-assert.ts` | PASS（21/21） |
| `node eval/gate.ts`（默认 10 步） | **全 PASS**：typecheck / unit-tests / ci-assert / fixtures / e2e-smoke / eval / offline-no-external / adversarial（0.148 条/万字）/ latechapter（16/16）/ perf（压降 93.5%） |
| `node eval/gate.ts --exhaustive` | **11 步全 PASS**（+ exhaustive-e2e：hardCap=null hitCap=false rounds=2 perRound=2 probes=24 confirmed=24 unknown=0） |
| `node eval/gate.ts --prod --packs packs-prod --skip-e2e --skip-eval --skip-phase1` | **FAIL（exit 1）**：prod-profile 步骤阻断 —— 见 F-01 |

### 2.2 标准答案对照（`eval/answer-key.ts`，对桌面 `原稿汇编` 下现有审校结果逐篇重跑）

| 篇 | 命中/总数 | near | miss | 未命中项 |
| --- | --- | --- | --- | --- |
| 01 | 18/19 | 0 | 1 | A09「审理组合编构而成」 |
| 02 | 15/16 | 0 | 1 | B16「第五段和第六段调换位置」 |
| 03 | 11/12 | 0 | 1 | C11「都是伯裘书院学生的作品」 |
| 04 | 13/13 | 0 | 0 | — |
| 05 | 17/17 | 0 | 0 | — |
| 06 | 15/15 | 0 | 0 | — |
| 07 | 5/5 | 0 | 0 | — |
| 08 | 5/7 | 2 | 0 | C1、C3 为 near |

与 `docs/STATUS.md` 记录的数字一致（18/19·15/16·11/12·13/13·17/17·15/15·5/5·5/7）；未命中项已在 STATUS 如实披露，非新缺陷。

---

## 3. 缺陷清单（按严重度）

### 3.1 BLOCKER（2 条，均在 `src/fuse/arbitrate.ts`，D-116 P0-1 投票改动引入/遗留）

#### F-01 [BLOCKER] 多数投票把「宽句替换词」塞进「窄词锚点」→ 确认后写坏正文

- 位置：`src/fuse/arbitrate.ts:1236-1307`（D-116 P0-1 投票块；1253 去掉了 `s.quote === exactText` 硬等，1288-1304 只挑 note，1306 写 `base.suggestedEdit = { text: bestText, note }`，`base.anchor` 仍是 `ownAnchor`）
- 问题：投票只要求候选区间与 `ownAnchor` **有重叠**即计票，最终把得票最高的 `bestText` 直接写进 `suggestedEdit.text`，而 `suggestedEdit.text` 是针对另一个更宽区间写的。`note` 只作展示，不决定 span。违反「`suggestedEdit.text` 必须能替换锚点 span」不变量。
- 复现（`/tmp/fuse-probe/p_vote_span.ts`，lead 已复跑）：候选 A `第 9 节`(15–20)→`第 10 节`；候选 B/C（verifier#1 + debate）`参见第 9 节`(11–20)→`参见第 11 节`（2 票胜过 1 票）。输出：`span=[15,20]`、`spanText='第 9 节'`、`suggestedEdit.text='参见第 11 节'` → 确认后正文变成 `……参见参见第 11 节。`
- 回归证据：D-116 之前（`b4cd5cc^`）同输入得 `text:'第 10 节'`（与 span 一致）；D-116 同输入得 `参见第 11 节`。**是 D-116 为「传女不传男」得票删掉硬等后引入的真实回归。**
- 修复方向：投票只允许「text 对应的被替换原文（note/候选区间）与 `ownAnchor` 切片逐字相等」的候选计票；或得票文本确定后把锚点收窄到该 text 所指的 note 区间（校验 `slice.indexOf(note)` 唯一）。

#### F-02 [BLOCKER] note 收窄了 `ownAnchor`，却没把 `suggestedEdit.text` 同步收窄

- 位置：`src/fuse/arbitrate.ts:1201-1212`（`if (note 非空 && note !== slice) { idx = slice.indexOf(note); ownAnchor = … }`）
- 问题：长尾候选 quote 为宽句、note 为其内唯一子串时，锚点被收窄到 note 子串，但 `suggestedEdit.text` 仍是针对宽句写的整句改写 → 确认后把整句文本贴进窄锚点。
- 复现（`/tmp/fuse-probe/probe2.ts`、`p_narrow2.ts`）：块 `本文的绪论部分叙述了这一背景，绪论部分有误。`，候选 quote=`绪论部分`(3–7) text=`本文的引言部分` → 确认后 `本文的本文的引言部分叙述了这一背景…`；更极端：quote 16 字、note=`绪论部分` → span 收窄为 4 字，text 却是 14 字整句。
- 修复方向：收窄锚点时同步把 text 裁到 note 对应的替换片段，或直接 `suggestedEdit = null` 走 advice。

### 3.2 CRITICAL / 高（ReDoS、viewer 安全、LLM 截断）

#### F-03 [CRITICAL] 邮箱受保护区正则 O(n²) 回溯（ReDoS，lead 复测确认）

- 位置：`src/mechanical/rules/shared.ts:20` 与 `src/mechanical/lexicon.ts:223`：`/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g`
- 根因：起始字符类含 `.`（无 `@` 时每个起始位置都整段重试）+ 末尾嵌套量词；16 条 R-* 每条 `scan()` 都先跑一次 `protectedSpans`，重复同一二次开销。
- 证据（lead 复测）：`'a.'.repeat(20000)+'@'`（40001 字符）→ `protectedSpans` **989 ms**；每条约 990 ms；`'http://'+'a'.repeat(50000)` → `protectedSpans` **1548 ms**；`'a'.repeat(50000)` → 1544 ms（二次增长：5000→65.6 ms / 10000→247.9 ms / 20000→988.7 ms，4×/4×）。中断线 reviewer 测到 200k 字符的长 URL/长串各 24–30 s（16 条规则合计）。
- 影响面：所有 `scan()` 入口（审校 RULES、format、kb）；输入来自书稿（OCR 参考文献表长串、目录点线、长 URL、无空格 ASCII 串）。软 DoS。

#### F-04 [高] `/api/review` 的 `baseUrl` 只校验 host 是回环、不校验端口 → `BOOKREVIEW_API_KEY` 可被发到任意本机端口

- 位置：`src/viewer/server.ts:465-475`（回环正则只比 host）
- 证据（`/tmp/rev-viewer/p02c.ts`）：`baseUrl: "http://localhost:<任意端口>/…"` 被接受，server 带 `Authorization: Bearer sk-TEST-SECRET-123` 向该端口 POST（本地随机端口服务收到完整 key 与请求体）。`user@host` 变体因 Node fetch 拒绝带 credentials 的 URL 不可用，改端口那条实际可用。
- 修复方向：浏览器覆盖 baseUrl 时只允许配置的端口（或维护白名单），或要求 host+port 与起服务时的 `--base-url` 一致。

#### F-05 [高] 无 `Origin` 头的 POST 可被任意网页跨站触发（CSRF 防护可绕过）

- 位置：`src/viewer/server.ts:1170-1183`（校验只在 `typeof origin === 'string' && origin.length > 0` 时做；`parseBody` 不检查 content-type）
- 证据（`/tmp/rev-viewer/p01-csrf.ts`）：`POST /api/action`，仅 `content-type: text/plain`、无 Origin → `200 {"ok":true,...}`，`actions.jsonl` 追加成功；`POST /api/upload` → `200`（`evil.txt` 写入）；带 `origin: http://evil.example` 才 403。
- 影响：`<form enctype=text/plain>` / `fetch(mode:'no-cors')` 可静默改状态（配合 F-04 还可外发密钥；配合 F-12 可污染词表）。

#### F-06 [高] LLM 输出被截断但恰好是合法 JSON → `chatJson` 静默接受；`truncated` 是死字段

- 位置：`src/llm/client.ts:569-582`（`const strict = extractJson(result.content); if (strict !== null) accepted = true` → 直接 return，未查 `truncated`）；全仓无人读 `result.truncated`
- 证据（`/tmp/revllm/t16.ts`）：stub 回 `{"a":1}` + `finish_reason:'length'` → `ACCEPTED despite truncated`；`t11.ts`：`{"items":[1,2` + `stop` → `repairJson` 补成 `{"items":[1,2]}` 被接受（模型输出被截断/不完整可被补成「合法」但缺项的对象当成功）。
- 影响：审读结果可能漏项/缺字段而不被披露。

#### F-07 [高] 凭据随 `baseUrl` 的 userinfo 落进 `runtime.json` / stderr

- 位置：`src/llm/doctor.ts:177-178,208`（endpointUrl 原串回报）、`194-198,318,324`（warnings 拼 `errMsg(e)` 含完整 URL）
- 证据（lead 复测）：`node src/cli.ts doctor --base-url "http://user:secretpass@127.0.0.1:1/v1" --model mock --out /tmp/…` → stderr 6 处、`runtime.json` 7 处出现 `secretpass`（且 exit 1）。另 Node fetch 会拒绝带 credentials 的 URL（`Request cannot be constructed from a URL that includes credentials`）→ 带 userinfo 的 baseUrl 所有探针必然失败。
- 修复方向：URL 规范化时剥掉 userinfo（或单独字段），warnings 只回显 host:port。

### 3.3 MAJOR（仲裁口径 / 聚类 / 确定性层 / 门禁数据 / viewer / 解析）

#### F-08 [MAJOR，lead 复核] `--prod --packs packs-prod` 门禁 FAIL：安装态与门禁读取口径双重问题

- 现状（`packs-prod/installed/`）：同时存在 `M-K2-1.0.0.bpkg`（dev-mock、153 条）与 `M-K2-1.0.1.bpkg`（prod-baseline、7,277 条）；`M-K3-1.0.0.bpkg` 是 **dev-mock**（45,133 条，现行有效 17,294 < 28,387）；缺 `M-K2N`。
- 门禁行为（`eval/gate.ts:208`）：`readdirSync(installed).filter(f => f.endsWith('.bpkg'))` **把目录内所有 .bpkg 当候选**，而非按 `installed/index.json` 的 `installed` 记录取每个 packId 的当前版本 → 同 packId 两个版本（旧 `M-K2-1.0.0` + 新 `M-K2-1.0.1`）被一起送 `checkProdProfileWithWaivers` → 旧 dev-mock 包把整个判 FAIL（报 M-K2 profile=dev-mock、五类计数 0/0/0/153/0）。
- 根因二：`src/pack/load.ts:156-166` `installPack` 复制新版本文件**不删除旧版 `.bpkg`**，升级一次目录就留双版本。
- 根因三（数据）：`packs-prod/M-K3-1.0.0.bpkg` 的 manifest `profile=dev-mock`、45,133 条、现行有效 17,294；与 `docs/STATUS.md` D-109（「M-K3 现行有效 30,572 ≥ 28,387」「prod 门禁 PASS」）不一致 —— 该包是 12-22 旧的 dev-mock 构建（builtAt 2026-12-22），D-109 记录的 prod-baseline M-K3 不在当前安装态。`packs-prod/` 是 gitignored 本地产物，git 无历史可回溯。
- 影响：`node eval/gate.ts --prod --packs packs-prod` 当前 **exit 1**；生产门禁不可用，且默认 10 步门禁不覆盖它，容易被忽略。
- 修复方向：① `installPack` 升级后清理同 packId 旧文件（或门禁按 index.json 只取当前版本）；② 重建 M-K3 prod-baseline（`tools/kb-ingest/build-k3.ts`，data-cache/k3 有 31,892 行清单可离线重建，但现行有效数需 ≥28,387 —— 当前数据源只到 17,294，需扩数据源或核对口径）；③ 补装 M-K2N 或明确其不属 prod；④ 更新 STATUS/D-109。

#### F-09 [MAJOR] `clusterByAnchor` 贪心单遍聚类对区间重叠不具传递闭包 → 候选数组顺序决定裁决结果

- 位置：`src/fuse/cluster.ts:60-86`（只在已建簇中找「与某个成员重叠」便并入，无 union-find，不按 (start,end) 排序）；调用点 `arbitrate.ts:1720/1803/971/991`
- 证据（lead 复跑 `/tmp/fuse-probe/p_cluster_order.ts`）：同块 3 个区间 D[1,5) V[7,9) W[4,10)：序 `D,V,W` → 簇 `D+W | V`；序 `W,V,D` → `W+V+D`；序 `V,D,W` → `V+W | D`。端到端（`p_order_min4.ts`）：同候选集仅换序 → 不同替换词（`新3` vs `新4`）、不同锚点区段。fuzz 800 组中 31 组 reverse 后结果不同。
- 影响：破坏「同输入 ⇒ 同输出」的确定性原则（同一内容不同排列 ⇒ 不同裁决）；现有 canonical-sha256 断言（同数组两次调用）抓不到。

#### F-10 [MAJOR] `source.passes` 与 `agreed` 恒等、且被降级条目仍报 3 路

- 位置：`src/fuse/arbitrate.ts:1381-1386`（`passes: independent.length, agreed: independent.length`）+ 1430-1437
- 证据（`/tmp/fuse-probe/p_gate.ts`）：3 路无任何可复现证据 → `triage:'suspected', severity:'MAJOR', passes:3, agreed:3, confidence:'single_pass'`；`3diff-with-repro` → `error/BLOCKER/passes 3/multi_pass`。`passes` 与 `agreed` 无法区分「几路独立」与「几路同意」；降级条目仍显示 3 路，易误读为已达门槛。

#### F-11 [MAJOR] `channel:` 候选（C3/C8…）计入「独立路数」的 3 路门槛

- 位置：`src/fuse/arbitrate.ts:1328-1346`（`pathLabel('channel:C3')→'C3'`，`independent` 只排 `merge`）
- 证据（`/tmp/fuse-probe/p_channel.ts`）：1 路 verifier（带 `basis.ruleId`）+ `channel:C3` + `channel:C8` → `error/BLOCKER/passes 3/multi_pass`。即 1 条带 ruleId 的候选 + 2 条通道候选即可过「≥3 路 + ≥1 路可复现证据」门槛。
- 需 lead 确认是否算「路」；若算，则 BLOCKER 护栏被放松。

#### F-12 [MAJOR] 确定性层规则误报/非幂等（rev-mechanical 完整报告 8 条，摘要）

1. [CRITICAL] ReDoS 见 F-03。
2. [MAJOR] `R-SPACE-REDUNDANT` 非幂等：`style.ts:259-267`（多空格合并为 1 个）与 `style.ts:273-287`（D-100 删全角标点后单个空格）互相打架：`"，  中文"` 第 1 轮 → `"， 中文"`，第 2 轮又报 `[" "→""]`；2 万条 fuzz 唯一非幂等规则；破坏「扫描→应用→再扫=0 命中」契约，format 只扫一遍会留残留。
3. [MAJOR] `R-DATE-FORMAT`（`style.ts:740`）只查 1..12/1..31：`2000.02.30 → 2000年2月30日`、`2026.04.31 → 2026年4月31日` 当确定错误（应沉默或 suspected）。
4. [MAJOR] `R-PUNCT-WIDTH`（`punctuation.ts:530/532`）误改中英双语写法：`中文:English 混排 → 中文：English`；`, English`、`! English`、`他说:english word` 同；`中文. English` 反而 ∅。
5. [MAJOR] `R-NUM-THOUSAND`（`style.ts:328-329/364-388`）误改概数：`共 1500 多人 → 1,500 多人` error；「2500 余人」同类。
6. [MAJOR] `C-NUMBERING`（`numbering.ts:105` `[章回卷篇部]`）把「卷/部/篇」当「章」串号：书稿含 第一卷/第一章/第二卷/第二章/第三篇 → 2 条 MAJOR「章编号不连续：与上一章编号重复」。
7. [MINOR] `R-QUOTE-CURLY`（`punctuation.ts:53-59`）把中文句里的英文原句引语 `他说 "hello" 这个词` 改成 `“hello”`。
8. [MINOR] `lexicon.ts:45-57` TSV 解析未剥 BOM：`\uFEFF做為` 首列含 U+FEFF → 词条永不命中且 warnings 为空。

#### F-13 [MAJOR，rev-doc 中断线 · lead 复核] `.docx` 块级 `mc:AlternateContent` 内容被丢弃

- 位置：`src/doc/docx.ts` 的 body 遍历（`walkContainer` 未处理 `mc:AlternateContent`；`/tmp/revdoc/t58.ts` 实测）
- 证据（lead 复跑）：含 `<mc:AlternateContent><mc:Choice>…tbl…</mc:Choice><mc:Fallback>…p…</mc:Fallback></mc:AlternateContent>` 的 docx → `parseDocx(...).blocks` 只有 `A`、`B` 两段，Choice 与 Fallback 的内容全部丢失（「不丢字」红线风险；Word 文本框/图形等常走 AlternateContent）。
- 另（同级，MINOR）：`/Title` 元数据提取会命中 trailer 里 `/XTitle /Title (...)` 的误报；`resolveQuote` 接受半个代理对（`'😀'.slice(0,1)` → `{start:3,end:4}`，切半 emoji）；NFKC 匹配（`ﬁ`→`fine`）返回 hit 但 `slice`=`ﬁne` ≠ exact。

#### F-14 [MAJOR，rev-runreview 中断线 · lead 复核] exhaustive 模式下「降路」不进入 unfinished/unknown，`--resume` 不补跑，覆盖率仍声称 100%

- 位置：`/tmp/rr-exp/e1_partial_ckpt.ts`（lead 复跑）；相关 `src/agents/run-review.ts` 覆盖统计 1250-1251 与 audit 判据
- 证据：让 VERIFIER#1 永远 500（其他正常）→ warnings「ch01-w01: 降路 1/4 路（coverage 不足，进补跑队列）」；但 `unfinishedWindows=[]`、`roundsDone=[1,2]`、`coverage-audit.ok=true`、`unknowns=0`、`blocksWithPass4=blocks`，`--resume` 重跑 **0 次**（`baseCalls 0`）。即「每块 4 路覆盖 100%」实际每窗只跑了 3 路。
- 另（lead 复核，命名/口径）：`run-review.ts:1250-1251` 的 `blocksWithPass4` 与 `blocksWithCoverage` 是**同一个表达式**（都是 `b.windows.length >= 1`），`blocksWithPass4===blocks` 只是重复检查覆盖；§13 文案「每轮全部块均被覆盖，全部窗口与 9 条全书通道跑完（无漏）」不会反映降路。

#### F-15 [MAJOR，rev-viewer 完整报告摘要] 本地工作台/服务端其它问题

1. [严重] 上传体无大小上限：`src/viewer/upload.ts:54`（`MAX_UPLOAD_BYTES=0`）+ `server.ts:99-101/129-145`（`Number.MAX_SAFE_INTEGER`，readBody 全量缓冲）→ 64 MiB base64 上传 RSS +472 MB，单请求可 OOM。
2. [中-高] `--host 0.0.0.0` 无鉴权、无 Host 校验：`server.ts:1202-1214` 打印内网地址；全路由无 token；伪造 `Host: attacker.example` 的 GET/POST 均 200（同网段可读全量+任意写）。
3. [中] `/api/workflow` 可非法回退/跳级：`server.ts:773-784` + `store/workflow.ts:96-130`（`review→fix→upload` 200；`export` 后回 `review` 200）。
4. [中] `readActionsLenient`（`store/actions.ts:253-290`）坏行时**原地重写** actions.jsonl，丢掉该行之后全部合法动作；`server.ts:215-226/339`；`POST /api/action` 响应无 warning。
5. [中] `review.json` sha256 复核在写盘之后才做（`server.ts:338-345`），只 throw 不回滚。
6. [中] `/api/learned/add|delete|config` 无门槛（`server.ts:849-885`）→ 持久污染后续所有书稿词表（叠加 F-05 可被外部网页静默入库）。
7. [低] `saveUpload` 的 `\` 处理 POSIX 不一致（`upload.ts:103-106`，穿越本身已挡）；无 CSP 头 + pdf 打印页内联脚本/onclick（`server.ts:1088-1093`）；`fmt` 参数未校验（无害）；坏 review.json / EADDRINUSE 直接抛未包装（`server.ts:212-214/1203-1206`）。
- 已核对通过：路径穿越挡住的；未发现可达 XSS；唯一写入口 `actions.jsonl` 守住；并发同 tick 两写 seq 正确；`override_severity` 越两级 400、format-before-fix 拒等。

#### F-16 [MAJOR，rev-llm 完整报告摘要] LLM 客户端 / 知识包其它问题

1. [高] `guardUrl` 只比 `u.host`、不比 protocol、不拒 userinfo（`src/llm/client.ts:342-353`）：`https` 基址可被降级打 `http` 同主机（Authorization 明文）；带 userinfo 的 URL 被 Node fetch 拒绝（请求全败，见 F-07）。
2. [中] `isResponseFormatError`（`client.ts:105-114`）宽松正则把任意 400 里的 "json object"/"json mode" 误判 → **粘性** `jsonModeSupported=false`，整轮 review 失去 JSON 模式。
3. [中] `verifyPack` 的 sha 绑定只覆盖 3 个成员（`src/pack/verify.ts:152-164`）：`manifest.json` 被跳过、`signature.bin` 不在任何 sha 绑定里；`manifest.sha` 可不含其它键而不报错（与「manifest.sha 绑定成员原始字节」口径不符）。
4. [中] `zipRead`（`src/util/zip.ts:82-114`）对 count/长度/偏移无边界检查（畸形 .bpkg 只能靠外层 catch → ok:false；无越界读保证）。
5. [中] `verifyPack/verifyPackBytes`（`src/pack/verify.ts:167-184`）传内存 trust 对象时不做 `validateTrustChain`（只有 `loadTrust` 做，`trust.ts:113-139`）→ 该入口可被自签伪造键绕过（文件路径安全）。
6. [低] `spliceContinue`（`continue.ts:95-111`）`next.startsWith(prev)` 返回 next 可能丢 prev 差异部分；`readInstalledIndex` 不校验 version 字符串 → NaN 比较可绕过防回滚（`pack/load.ts:37-40/145-149`）；`normalizeRuntime` 把未知键原样带入（`config/runtime.ts:223-226`）。
7. [中] `.env.local` 顶层无条件加载（`src/util/env.ts:31-43`，`cli.ts:37`）：本机 `.env.local` 的 `BOOKREVIEW_REASONING_EFFORT=none` 会静默让 client 不发 reasoning_effort（`client.ts:316-319`）；未打印密钥（已核对）。
- 更正：rev-llm 报告称「doctor 探测失败仍 exit 0」经 lead 复测不成立（`probeOk=false` 时 exit **1**，两组 URL 均如此）；保留的有效缺陷是 F-07 的凭据回显 + userinfo URL 无法请求。

#### F-17 [MAJOR，rev-report 中断线 · lead 复核] `audit-review` 的若干判据是弱/自证式的

- 证据（`/tmp/rev-report/{bypass,ex-bypass3,k4}.ts` 等，lead 复跑）：
  - `doc.stats.total` 为字符串（`String(n)`）时 `auditReview` 仍 `ok=true`（类型不做校验）；
  - 空 `comments` + 缺 `stats`/`verdict` 的 doc 只报 2 条失败；把 `stats.bySeverity={}` 清空不触发 stats 相关失败；
  - `exhaustive-*` 的 reportMd 相关检查对任意 `md='x'` 仍全绿（只查字段/数值形状，不核对报告正文是否存在对应披露）；
  - `rounds:'2'`（字符串）等类型畸形 → coverage 检查 false（有校验）；`blocksWithPass4` 口径见 F-14。
- 这些不构成红线绕过，但降低「审计能自证」的强度；建议为 stats/type 增加形状校验，并为 §13 增加正文披露一致性检查。

#### F-18 [MINOR/观察] 其它线索（中断线实验，lead 复核，未升格为缺陷）

- `exportFromActions` 的 `autoAdoptA` 会向 `outDir/actions.jsonl` 追加 `batch_adopt`（`src/edit/export-from-actions.ts:296-312`）；同一 `--out` 下重复导出会追加重复 `batch_adopt`（`/tmp/revedit/exp8.ts`：seq 2 与 3 同一 batchId）；若会话账本与 outDir 账本不是同一文件，重放 outDir 账本与 effector 不一致（exp4）。
- exhaustive 两轮中同 label 的「路」不计两次：`pathLabel` 取路径末段，`window:…:r1:verifier#1` 与 `window:…:r2:verifier#1` 都是 `verifier#1`（`/tmp/rr-exp/e8c.ts`、`e7_twins.ts`：8 条 raw 只计 passes=2）。是「路=4 verifier+debate+completeness+proof」的既定口径，但 exhaustive 下「两轮独立」不提升 passes，「≥3 路」门槛实际封顶 7。
- `resolveQuote` 对代理对中的半码元 exact 也能命中（`'😀'.slice(0,1)` → start 3,end 4）；NFKC 匹配返回 hit 但 slice ≠ exact（`ﬁ`→`fine`）；`/Title` 元数据误报（见 F-13 末段）。
- `sheet`/`format`/`stem` 未单列审查员；scope 内已有测试（format-a/b、stem、formula-e2e）全绿。

---

## 4. 已核对通过 / 未发现问题的项

- **门禁默认 10 步 + exhaustive 11 步全 PASS**；单测 1332/1332 全绿；typecheck 0 错。
- `validSuggestedEdit` / `isPlaceholderEditText` 闭集（调换位置/互换位置/删除/…）行为正确；真实词不误命中。
- 锚点校验路径：G0/definition/rule_k/krisk 均有 `block.text.slice(...) === old`；模型候选走 `resolveCandidateAnchor` + `locateAnchor` 双检。
- `rule_k` 优先；`actionPolicy=advice` 不携带 `suggestedEdit`（语义 3 路 BLOCKER advice 的 suggestedEdit=null 已验证）；`unadjudicated → suspected/human` 等裁决矩阵行为符合。
- 机械层 16 条 R-* 在 64,000 次随机扫描中 anchor 不变量 0 违例、无重复 hit、无异常；`runMechanical` 同输入两次 JSON 逐字节相同。
- viewer：路径穿越挡住的；未发现可达 XSS；`actions.jsonl` 唯一写入口守住；并发 seq 正确。
- LLM：`LlmClient` 同 host 校验 + `redirect:'manual'`（不跟随 3xx）；`loadTrust` 链校验；文件路径下的包验签正常。
- 标准答案对照数字与文档一致（见 §2.2）。
- `docs/STATUS.md` 既有「已知缺口」如实记录项仍适用。

---

## 5. 建议修复顺序（供下一轮「全面升级优化」参考）

1. **P0（BLOCKER）** F-01、F-02：仲裁 `suggestedEdit` 与锚点同源不变量；补回归测试（宽句投票、note 收窄）。
2. **P0（门禁）** F-08：`installPack` 清理旧版 + gate 按 `index.json` 取当前版本；重建/核对 M-K3、M-K2N 安装态；把 `--prod` 纳入常规门禁或 CI。
3. **P1（安全/性能）** F-03 ReDoS（改邮箱正则为线性、去嵌套量词/`.` 起始）；F-04/F-05 viewer baseUrl 端口白名单 + Origin 必选 + 上传上限；F-07 凭据回显脱敏。
4. **P1（口径）** F-09 确定性聚类（union-find 或按区间排序）；F-10/F-11 passes/agreed 与 channel 路数口径；F-14 exhaustive 降路进 unknown/unfinished + 修 `blocksWithPass4`。
5. **P2（确定性层误报）** F-12 各条（D-116 后另一轮规则治理，同 D-090–D-106 的真题驱动方式，配误报回归测试）。
6. **P2（解析/客户端）** F-13 docx AlternateContent；F-06 截断信号接线；F-16 其余；F-17 audit 增强。

---

## 6. 附：审查过程与文件位置

- 审查基线 commit：`6a534ee`（2027-01-01 10:08 检出，工作树干净；本轮审查未改任何源码，只新增本报告）。
- 完整子报告（已随本报告存档于仓库）：`docs/audit-2027-01-01/review-rev-{fuse,mechanical,viewer,llm}.md`（原临时路径 `/tmp/review-rev-*.md`）。
- 实验脚本：`/tmp/fuse-probe/`、`/tmp/rev-viewer/`、`/tmp/revllm/`、`/private/tmp/redos*.mjs`、`/tmp/revdoc/`、`/tmp/revedit/`、`/tmp/rev-report/`、`/tmp/rr-exp/`。
- 门禁日志：lead 本轮全部实跑（typecheck、tests、ci-assert、gate、gate --exhaustive、gate --prod --packs packs-prod、answer-key 逐篇）。
- 子代理中断说明：审查期间上游模型服务多次 503，run-review / doc / edit / report 四路在收尾阶段失败；其上文标注「lead 复核」的条目均由 lead 重跑其留存脚本确认。
