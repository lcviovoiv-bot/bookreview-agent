PASS

结论口径：验收对象 = HEAD `64305fd` + 审查时当前工作树（审查期间工作树被并发修改，未提交：`src/viewer/server.ts`、`src/util/url.ts`，mtime 11:03–11:09；本审查只读仓库，仅写 /tmp）。当前工作树：指定单测 189/189、全量单测 1347/1347、`ci-assert` 21/21、`gate.ts --prod --packs packs-prod --skip-e2e --skip-eval --skip-phase1` **退出 0 / 5 步全 PASS**。第二轮复审的 2 项中等缺陷（`reviewedWindows` 负数、旧 partial 检查点 `--resume` 不自愈）均已实测修复；无阻断级残留；下列 4 项为提交前必办/低severity/观察项。

## 缺陷与观察清单（严重度 / 文件:行 / 描述 / 证据）

1. **【提交前必办｜门禁】纯提交 `64305fd` 状态下 `node eval/ci-assert.ts` 退出 1、prod 门禁退出 1** — `src/viewer/server.ts:988`（`64305fd` 新增）写成 ``new URL(`http://${String(req.headers.host ?? '')}`)``，`eval/ci-assert.ts:161-166` 的 `no-external-url` 白名单只放行 `http://${host}` / `http://${hostPart}`，于是报「硬编码外域 URL：http://${String(req.headers.host」；`eval/gate.ts:115-118` 的 ci-assert 步失败 → 整门禁 exit 1（prod-profile 步本身 PASS）。审查期间他处于 11:03:48/11:09:08 并发把该行改为 `'http://' + String(...)`（工作树未提交），之后 `ci-assert` 21/21 退出 0、门禁 5 步全 PASS。**必须把当前未提交的 `src/viewer/server.ts`（以及并发的 `src/util/url.ts`）纳入提交；否则只交付 `64305fd` 时门禁 FAIL。**
   证据：`/tmp/r3-ci.log` → `{"ok":false,… "id":"no-external-url","ok":false,"hits":["src/viewer/server.ts: 硬编码外域 URL：http://${String(req.headers.host"]}`（21 项中仅此 1 项失败）；`/tmp/r3-gate.log` → `FAIL ci-assert … GATE_EXIT=1`；工作树修复后 `/tmp/r3-ci3.log` → `checks 21 failed []`；`/tmp/r3-gate3.log` → `GATE3_EXIT=0`，`PASS typecheck / PASS unit-tests 1347/1347 / PASS ci-assert all checks ok / PASS fixtures / PASS prod-profile`。

2. **【低】`src/pack/load.ts:158-161` — installPack 升级清理只删除 `index.json` 当前记录指向的那一个旧文件，同 packId 的其它历史残留（孤儿旧版本）不会被清理** — 正常升级（v1→v2）实测干净；`basename(existing.file) === existing.file` 约束实测生效（index 被改成 `../victim.bpkg` 时 dir 外文件不被删，但此时旧包文件也保留，安全）。若目录在升级前已存在「index 指向 1.1.0 + 孤儿 1.0.0」，升级到 1.2.0 后 `M-K1-1.0.0.bpkg` 仍残留（index 本身只指向 1.2.0；`eval/gate.ts --prod` 只按 index 取包，故不影响门禁，属清理不彻底的残留面）。建议遍历删除同 packId 的其它 `${packId}-*.bpkg`（保留 basename 校验、跳过 dest），或至少文档化该边界。
   证据：`node /tmp/r3-pack-probe.ts`：A `1.0.0->1.1.0: files=["M-K1-1.1.0.bpkg","index.json"] index.M-K1.file=M-K1-1.1.0.bpkg`；B `victimExists=true`；C `before: files=["M-K1-1.0.0.bpkg","M-K1-1.1.0.bpkg","index.json"]` → `after upgrade to 1.2.0: files=["M-K1-1.0.0.bpkg","M-K1-1.2.0.bpkg","index.json"] index.M-K1.file=M-K1-1.2.0.bpkg version=1.2.0`。

3. **【低 / 观察】`docs/STATUS.md`（446 行）未更新 D-117 / 第二轮复审 / W-005** — 文末仍停在「2027-01-01：全仓独立审查」；`grep -n 'D-117\|W-005\|64305fd' docs/STATUS.md` 无命中（仅历史 `W-004` 段）。按 lead 指示记为观察项；建议收口时补 D-117 两轮修复、W-005 登记、最新门禁证据（1347/1347、ci-assert 21/21、gate prod PASS）。

4. **【低 / 观察】`docs/DECISIONS.md:153`（D-117 条目）证据数字与实际漂移** — 条目写「全量 **1345/1345 PASS**；… ci-assert 21/21；… `gate.ts --prod --packs packs-prod` **PASS**」；实际当前为 **1347/1347**（`gate` 的 unit-tests 步），且 `64305fd` 纯提交时 `ci-assert` 实为 **20/21（no-external-url 失败）**、prod 门禁 exit 1（直到上述未提交 `server.ts` 修复）。D-117 的内容/追溯本身正确（W-005 的 `decision: "D-117"` 与 `docs/DECISIONS.md:153` 对得上，条目也明确记载 W-005），仅建议把证据数字同步为 1347 并注明 r3 的 `ci-assert` 修复。

## 已核对项（无缺陷 / 符合预期）

- **指定单测**：`node --test tests/exhaustive*.test.ts tests/agents-run.test.ts tests/doc*.test.ts tests/pdf-annotate.test.ts tests/prod-profile-waiver.test.ts tests/d117-fixes.test.ts` → **189 tests / 189 pass / 0 fail**（`/tmp/r3-tests.log`）；`gate` 全量 unit-tests **1347/1347**。
- **exhaustive 降路（全降路两轮，`/tmp/r2-ex-run1.ts`）**：`unfinishedWindows=["ch01-w01:r1","ch02-w01:r1","ch01-w01:r2","ch02-w01:r2"]`、`reviewedWindows=0`（不再 -2）、`windows=2`、`audit.json.reviewedWindows=0 / totalWindows=2`、报告 `已评审窗口 / 切片窗口 | 0 / 2`；`roundsDone=[]`、`coverage-audit.ok=false`、`perRound` 两轮均 `blocksWithCoverage=6/6、blocksWithPass4=0/6、windowsFinished=0/2`；`audit-review` 退出 7，失败项恰为 `exhaustive-coverage` + `exhaustive-all-windows-finished`，`exhaustive-unknowns-disclosed` 通过；候选仍保留（`kept=4`、`review.json comments=1`）。措辞已更新为「未完成窗口（降路 / 触顶 / 中止，未计为 4 路覆盖完成）」「窗口 … 降路（partial）→ 本次不计为 4 路覆盖完成，--resume 可重跑」「未完成（降路或未评审，未达 4 路覆盖）」，报告 §12.3 已改为「调用账触顶 / 降路或通道失败：…未计为本次评审完成（降路窗口已产出的候选仍保留；未完成 ≠ 无问题）」。
- **降路→持续失败→修复→`--resume` 自愈（`/tmp/r2-ex-degraded.ts`）**：RUN1 降路两轮 → `reviewedWindows=0`、`coverage-audit.ok=false`、`audit-review exit 7`；RUN2 仍失败时 resume 重跑两轮全部窗口（S4 调用 32 = 28 次正常 + 4 次失败重试；`kept=4` 与 RUN1 一致、无重复候选）；RUN3 修复后 resume：S4 调用 28、`unfinishedWindows=[]`、`reviewedWindows=2`、`roundsDone=[1,2]`、`coverage-audit.ok=true`、两轮 `blocksWithPass4=6/6、windowsFinished=2/2`、`audit.reviewedWindows=2`、**`audit-review exit 0`**、`unknowns=0`；RUN4 再 resume `calls=0`。
- **旧 partial 检查点 `--resume` 视为 miss（`/tmp/r2-stale-cp.ts`）**：旧格式把 4 个 `S4/window/*/r*` 置 `partial:true` 后，resume#1 重跑 4 窗（`calls=28`）、自愈：`unfinished=[]、reviewedWindows=2、roundsDone=[1,2]、coverageAuditOk=true、perRound r1/r2 winFin=2 pass4=4`；resume#2 `calls=0`；残留 `partial=true` 检查点 **0** 个。
- **非 exhaustive 旧口径（自写 `/tmp/r3-nonex.ts`）**：降路窗口仍落 `S4/window/<wid>` 检查点（`partial-saved=["S4/window/ch01-w01","S4/window/ch02-w01"]`）、仍计已评审（`reviewedWindows=2、unfinished=[]`）、resume 命中检查点（S4 调用 **0**）、无回归；`roundList` 非 exhaustive 为 `[1]`、key 无 `/r` 后缀，与旧 resume 兼容。
- **audit 与逐轮 coverage 一致性**：`exhaustive-coverage` / `exhaustive-all-windows-finished` / `exhaustive-all-channels-finished` 读取逐轮 `windowsFinished/blocksWithPass4/channelsFinished` 与顶层 `unfinishedWindows/roundsDone`；降路时全部如实 FAIL（exit 7），修复后全部 PASS（exit 0）；`blocksWithPass4` 按本轮非降路窗口判定，降路轮为 0、正常轮为满；已核对 `windowsFinished === windows - 本轮未完成窗数`、`roundsDone` 只含整轮完成者。
- **PDF `/Title`（`/tmp/r2-pdf-paren.ts`、`/tmp/r2-pdf-paren2.ts`、`/tmp/r2-pdf-probe.ts`）**：嵌套括号带尾文 `(Report (Draft) Final)` → `"Report (Draft) Final"`（旧实现截断为 `"Report (Draft)"`）；`(Annual Report (Draft))`、转义括号 → `"Annual Report (Draft)"`；十六进制/UTF-16BE `<FEFF00480069>` → `"Hi"`；`/Title` 含 `>>` → `"A >> B"`；Info 引用/内联 Info/换行空格/正文流噪声 `/Info` 仍取真 Info；无 `/Info` 的 XMP `/Title` → `undefined`；fixture 自身无 `/Title` → `undefined`（预期回退）。
- **docx 块级 `txbxContent` / `AlternateContent`（`/tmp/r2-docx-probe.ts`）**：6/6 通过——`OnlyFallback→["OnlyFallback"]`、`NestedChoice→["NestedChoice"]`、`WithWS→["WithWS"]`、`InSdtChoice→["InSdtChoice"]`、`RevChoice→["RevChoice","revision"]`、**`DirectTxbx→["DirectTxbx","textbox"]`**（r2 缺陷 6 已修）；`tests/doc*.test.ts` 正常 docx 解析回归全过。
- **installPack**：正常升级旧文件被删、index 仅指向新版本（见缺陷 2 证据 A）；basename 约束阻断 `../` 越界删除（证据 B）。
- **prod-profile 门禁（当前工作树，均实跑 `eval/gate.ts --prod … --skip-e2e --skip-eval --skip-phase1`）**：
  - `--packs packs-prod`：**PASS 退出 0**（`/tmp/r3-gate2.log`、`/tmp/r3-gate3.log`），`prod-profile` 详情：`packs-prod：4 个已装包 prod-profile 通过（3 个达首版底线）｜带豁免放过：M-K3 凭 W-005（D-117，expiresAt B6-prod）豁免放过：M-K3: manifest.profile=dev-mock…；M-K3/law(status-现行有效): 17294 < 28387`。
  - 默认 `packs`（index 指向 5 个 dev-mock 包）：**FAIL 退出 1**，`M-K1/M-K2/M-K2N/M-K3/M-K4` 全部 `manifest.profile=dev-mock` 阻断（`/tmp/r3-gate-default.log`）→ dev-mock 仍被挡。
  - 临时 `/tmp/r3-mixed/packs-prod`：复制 `packs-prod` 的 index，把 M-K1 指向 dev-mock 包并额外放孤儿 dev-mock `M-K2N-1.0.0.bpkg`（不在 index）→ **FAIL 退出 1**，仅 `M-K1: manifest.profile=dev-mock` 阻断、M-K3 仍按 W-005 豁免（`/tmp/r3-gate-mixed.log`）→ 按 index 当前记录取包、孤儿旧包不误伤、index 指向 dev-mock 必拦。
  - 临时 `/tmp/r3-noindex/packs`：仅 5 个 dev-mock `.bpkg`、**无 index.json** → **FAIL 退出 1**，5 包全部 dev-mock 阻断（`/tmp/r3-gate-noindex.log`）→ 回退 readdir 生效且仍挡 dev-mock。
- **W-005 / D-117**：`spec/waivers.json:56-65` W-005：`decision: "D-117"`、`packId: "M-K3"`、`packsDir: "packs-prod"`、`expiresAt: "B6-prod"`；`docs/DECISIONS.md:153` 有 D-117 条目且明确记载 W-005（packId M-K3 / packs-prod / 豁免 dev-mock 与 28,387 底线）；`ci-assert` 的 `waiver-not-expired` 通过（21 项中仅 `no-external-url` 在 64305fd 失败，已由工作树修复）。
- **audit `Object.hasOwn`**：`src/report/audit.ts:431-437,451-454` 已用 `Object.hasOwn` 判 triage/severity/actionPolicy 枚举，`__proto__` 不再静默漏检；相关单测通过。

## 复现命令（供 lead 收口复核）

```
export PATH="$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin:$PATH"
cd /Users/flunent/BookReview
git status --short                      # 应把 M src/viewer/server.ts（及 src/util/url.ts）纳入提交
node --test tests/exhaustive*.test.ts tests/agents-run.test.ts tests/doc*.test.ts tests/pdf-annotate.test.ts tests/prod-profile-waiver.test.ts tests/d117-fixes.test.ts
node eval/ci-assert.ts
node eval/gate.ts --prod --packs packs-prod --skip-e2e --skip-eval --skip-phase1
```
