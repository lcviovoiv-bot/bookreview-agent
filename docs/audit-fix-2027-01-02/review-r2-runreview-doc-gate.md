FAIL

复审范围：`02dbb27`（D-117）对 穷尽审读流水线（降路）/ 文档解析 / 门禁与知识包 的修复。只读审查，未改仓库。核心修复（新产生的 partial 不落检查点、进 unfinishedWindows/unknowns、--resume 重跑、blocksWithPass4 排除降路、docx AlternateContent、PDF Info-only、surrogate 边界、gate index 当前版本、W-005 豁免）方向正确、主路径实测有效；但存在下述可复现缺陷（2 项中等、5 项低），故判 FAIL。

## 缺陷清单（严重度 / 文件:行 / 描述 / 证据）

1. **【中】`src/agents/run-review.ts:1800,1951,1986`（配合 `src/report/render-md.ts:872`）— exhaustive 下 `reviewedWindows` 出现负数/错数**
   `reviewedWindows = windows.length - unfinishedWindows.length`，但 exhaustive 的 `unfinishedWindows` 是**按轮次**的条目（`wid:r1`、`wid:r2`，最多 2×W 条），而 `windows.length` 是按窗口数。D-117 把 partial 窗口送入 `unfinishedWindows` 后即触发：W=2 的两轮全降路运行得到 `unfinishedWindows` 4 条 → `reviewedWindows = 2 - 4 = -2`，`audit.json.reviewedWindows = -2`，报告 §12.3 显示 `已评审窗口 / 切片窗口 | -2 / 2`。仅一轮全降路则显示 0/2（实际另一轮全部窗口已评审）。修法：exhaustive 按轮归一（如 `windows.length - 本轮未完成窗数`）或对 unfinishedWindows 去重后按窗口计。
   证据：`node /tmp/r2-ex-run1.ts` 输出：`W=2 unfinishedWindows=["ch01-w01:r1","ch02-w01:r1","ch01-w01:r2","ch02-w01:r2"] reviewedWindows=-2 windows=2`；`audit.reviewedWindows=-2`；`report table row: 已评审窗口 / 切片窗口 | -2 / 2 |`。

2. **【中】`src/agents/run-review.ts:878-896` — 旧版遗留的 partial 检查点在 `--resume` 时被当作命中，永不重跑，coverage 永久失败**
   新代码只保证“新产生的 partial 不 `cp.save`”；但 `resume` 时 `cp.load(key)` 若命中一个 `partial:true` 的旧检查点（02dbb27 之前的实现会无条件保存 partial），仍返回 `{kind:'reviewHit'}`：进入 `degradedWindowKeys`、不进 `windowKeysReviewed`，却**不重跑、也不重写/删除该检查点**。升级后对已有 outDir 执行 `--resume`：S4 窗口 0 调用，`roundsDone=[]`、`coverage-audit.ok=false`、`unfinishedWindows` 恒有值，之后每次 resume 都重复同态，无法自愈。这恰好命中 D-117 要修的场景（旧实现已写下 partial 检查点的运行）。修法：exhaustive 下把 `hit.hit && hit.value.partial === true` 视为 miss（重跑并覆盖）。
   证据：`node /tmp/r2-stale-cp.ts`（先完整跑一轮，再用 `CheckpointStore.save` 按旧格式把 4 个 `S4/window/*/r*` 置 `partial:true`）：`resume#1 calls=0 unfinished=[4条] reviewedWindows=-2 roundsDone=[] coverageAuditOk=false`；`resume#2` 完全相同；`partial=true 检查点仍有 4 个`。

3. **【低】`src/agents/run-review.ts:1244`、`src/agents/exhaustive-probe.ts:63`、`src/report/render-md.ts:895-899`（另见 `run-review.ts:916-925`）— 降路窗口被写成“触顶/未评审”，与其候选仍进 review.json 自相矛盾**
   降路窗口的候选仍 `push` 进 `candidates` 并进入最终 `review.json`/批注（本次实测 `kept=4`、`review.json` comments=1）；但 warning 写 `未完成窗口（触顶，未评审）: 4 / 2`（未触顶），`unknowns.jsonl` 写 `窗口 ch01-w01:r1 未完成（该轮未评审）`，报告 §12.3 写 `**调用账触顶或通道失败**：上表「未完成」项**未纳入本次评审**`——而该窗实际跑了 3/4 路且产出的候选已保留。**保留候选本身可接受**（保守、避免丢有效发现；且 audit 的两项覆盖检查会 FAIL，不会宣称 4 路完成），但“触顶/未评审/未纳入本次评审”的原因与状态措辞应改为“降路（partial，覆盖不足）”。
   证据：`/tmp/r2-ex-run1.ts` 输出：`stats.candidate={"total":6,"kept":4,...}`、`review.json comments=1`、`unknowns ... "窗口 ch01-w01:r1 未完成（该轮未评审）"`、warnings `未完成窗口（触顶，未评审）: 4 / 2`、report §12.3 `调用账触顶或通道失败`。

4. **【低】`src/doc/pdf.ts:787` — `/Title` 字面量正则不配对嵌套括号，带嵌套括号且其后仍有文字的标题被截断**
   `TITLE_VAL_RE` 的 `\((?:\\.|[^\\)])*\)` 在第一个未转义 `)` 处停止。`/Title (Report (Draft) Final)` 被解析为 `"Report (Draft)"`（丢 `" Final"`）；`/Title (Annual Report (Draft))` 因内层 `)` 被截进来而碰巧正确。此为旧实现同款正则的遗留问题（非 D-117 新引入），不影响不含嵌套括号的常规标题；转义括号 `\( \)` 正常。
   证据：`node /tmp/r2-pdf-paren2.ts`：`nested with trailing text => "Report (Draft)"`；`/tmp/r2-pdf-paren.ts` 转义括号输出 `"Annual Report (Draft)"`。

5. **【低】`src/pack/load.ts:158-160` — installPack 清理旧版本路径未约束在 dir 内**
   新逻辑 `const oldPath = join(dir, existing.file)` 后 `unlinkSync(oldPath)`，而 `existing.file` 来自 `dir/index.json`（`readInstalledIndex` 只检查对象形状，不校验 `file` 字段）。若 index.json 损坏/被篡改（如 `file: "../x"` 或 `../../…`），`unlinkSync` 可删除 `dir` 之外的文件——这是 D-117 新增的删除面（正常安装写入的 `<packId>-<version>.bpkg` 安全）。建议 `basename(existing.file) === existing.file` 或 resolve 后校验仍在 `dir` 前缀内。
   证据：代码审读（`src/pack/load.ts:37-50` 未校验 `file`；`load.ts:158-160` 直接 join + unlink）；`resolve(oldPath) !== resolve(dest)` 仅防误删新包，不防越界。

6. **【低】`src/doc/docx.ts:416-421` — 块级 AlternateContent 的首分支若直接是 `w:txbxContent`，内容仍会丢**
   `walkContainer(first, …)` 只识别 `p/tbl/sdt/sdtContent/customXml/AlternateContent/ins|del|move*`，不识别块级 `txbxContent`。当 `mc:AlternateContent/mc:Choice` 的直接子节点是 `w:txbxContent`（未包 `w:p`）时返回空块。仅 Fallback、嵌套 AlternateContent、Choice 前有空白文本、位于 `w:sdt` 内、位于块级 `w:ins` 内均实测正常；此为例外边界（可能非 Word 标准块级结构），列作低severity 边界缺口。
   证据：`node /tmp/r2-docx-probe.ts`：前 5 例符合预期（`OnlyFallback`/`NestedChoice`/`WithWS`/`InSdtChoice`/`RevChoice`(revision)）；第 6 例 `block-level AC with txbxContent direct child in Choice => [] expected ["DirectTxbx"]`。

7. **【低】`spec/waivers.json:56-67`（W-005）与 `docs/DECISIONS.md` — 豁免引用 D-117，但决策台账无 D-117 条目**
   W-005 的 `decision` 为 `"D-117"`；`checkWaivers` 只校验 `/^D-\d{3}$/` 正则、不校验该决策在 `docs/DECISIONS.md` 是否存在；全 `docs/` grep `D-117` 无命中（决策台账最新到 D-116）。属可追溯性/流程缺口，不影响门禁结果（`waiver-not-expired` 实测通过）。建议在 `docs/DECISIONS.md` 补 D-117（含 W-005 登记理由）。另 `eval/gate.ts:20` 头注释仍写“W-004 = M-K2”，而 W-004 已移除，同属陈旧注释。
   证据：`grep -rn "D-117" docs` 无输出；`grep -n "D-117" docs/DECISIONS.md` 无输出；`node eval/ci-assert.ts` 退出 0（`waiver-not-expired: ok`）。

## 已核对项（无缺陷/符合预期）

- **测试与静态门禁**：`node --test tests/exhaustive*.test.ts tests/agents-run.test.ts tests/doc*.test.ts tests/pdf-annotate.test.ts tests/prod-profile-waiver.test.ts tests/structure.test.ts tests/d117-fixes.test.ts` → **209 tests / 209 pass / 0 fail**；`node eval/ci-assert.ts` → 退出 0、`all checks ok`（含 `waiver-not-expired`）；`eval/gate.ts --prod --packs packs-prod` 内置 `unit-tests` 全量 **1345 pass / 0 fail**。
- **非 exhaustive 旧口径（1a）**：`run-review.ts:916-925` 对非 exhaustive 的 partial 仍 `windowKeysReviewed.add`，`degradedWindowKeys` 仅令 `:1120` 分支多跑一遍循环，`unfinishedWindows` 仍为空；全量 1345 项单测（含 agents-run / auth-abort）通过，无回归。
- **blocksWithPass4 filter（1e）**：`CoverageBlock.windows` 实为 `string[]`（`src/agents/windows.ts:98`、`buildCoverage` 中 `w.windowId` 入列），`typeof w === 'string'` 分支即实际路径；降路 key 与 `S4/window/<wid>/r<r>` 一致。实测全降路时两轮 `blocksWithPass4=0`、`blocksWithCoverage=6`；修复重跑后两轮 `blocksWithPass4=6`。`some()` 语义：块跨窗时任一完整窗口即计 pass4，但 `windowsFinished<windows` 仍令 `coverage-audit.ok=false`，不会假称完成。
- **一致性（1c）**：降路 run 中 `windowsFinished=0/2`、`roundsDone=[]`、`coverage-audit.ok=false`、`blocksWithPass4=0` 与 audit 吻合；`node src/cli.ts audit-review` 退出 7，失败项恰为 `exhaustive-coverage` 与 `exhaustive-all-windows-finished`，`exhaustive-unknowns-disclosed` 通过（unknowns 如实列出未完成窗口）。修复后重跑：`roundsDone=[1,2]`、`coverage-audit.ok=true`、audit-review 退出 0。
- **resume 新路径（1d）**：新产生的 partial 不落 `S4/window/*` 检查点（实测 `checkpoint S4/window keys: []`）；修复后 resume 仅补跑缺失窗口并落检查点；持续失败时重复 resume 不重复候选（`kept=4` 在 RUN1/RUN2/RUN3 均为 4）；全部完成后再次 resume 0 调用。无自动无限循环；唯一不可自愈路径见缺陷 2。
- **PDF title（3）**：`fixtures/pdf-bbox.sample.pdf` 本身无 `/Title`（`strings` 仅见 `trailer`），`parsePdf` 返回 `title=undefined` 属预期，doc 层会回退章节标题/文件名；Info 引用对象、十六进制、UTF-16BE、内联 Info、`/Title` 含 `>>` 字面量、正文流 `/XTitle /Title (Stray)` 不误报、正文流含 `/Info 9 0 R` 噪声时仍取真 Info 对象，均实测正确；仅嵌套括号截断见缺陷 4。
- **resolveQuote surrogate（3）**：`abc😀def` 的整 emoji、跨 emoji、emoji 前/后子串、双 emoji 首个、NFKC+emoji 邻接、孤立高代理后普通子串均正常返回；半个 emoji（孤立低代理/高代理）返回 null；正常 quote 无误杀。`makeBookLocation` 仍会拒绝切半区间 `[0,4)`（实测 `ANCHOR_RANGE_INVALID`，符合设计）。
- **docx AlternateContent（2）**：仅 Fallback、嵌套 AlternateContent、Choice 前有空白文本、`w:sdt` 内、块级 `w:ins` 内均正确取首分支且不重复、不丢内容；例外边界见缺陷 6。
- **prod-profile 门禁（4）**（均实跑 `node eval/gate.ts --prod … --skip-e2e --skip-eval --skip-phase1`）：
  - `--packs packs-prod`：**PASS 退出 0**，`packs-prod：4 个已装包 prod-profile 通过（3 个达首版底线）｜带豁免放过：M-K3 凭 W-005（D-117，expiresAt B6-prod）豁免放过：M-K3: manifest.profile=dev-mock；M-K3/law(status-现行有效): 17294 < 28387`。
  - 默认 `packs`（全 dev-mock，index 指向 dev-mock）：**FAIL 退出 1**，5 个包均报 `manifest.profile=dev-mock` → 仍能挡住 dev-mock。
  - 临时 `packs-prod` 目录：index 把 M-K1 指向 dev-mock 包、其余为 prod 包：**FAIL 退出 1**，阻断仅 `M-K1: manifest.profile=dev-mock`（M-K3 仍按 W-005 豁免）→ index 指向 dev-mock 时 FAIL。
  - 临时 `packs` 目录仅含 dev-mock `.bpkg`、**无 index.json**：**FAIL 退出 1**（退回 readdir 仍挡住 dev-mock）。
  - 临时 `packs-prod` 目录：有效 index 指向 4 个 prod 包 + 额外孤儿旧 dev-mock `M-K2N-1.0.0.bpkg`（不在 index）：**PASS 退出 0** → F-08 生效，孤儿旧包不再误伤。
  - (c) 缺/损坏/空 index 仍退回 `readdir` 枚举全部 `.bpkg`（`eval/gate.ts:220-221`）：会带上目录内历史多版本；但该路径只会更严（旧 dev-mock 会导致 FAIL，不会放过 dev-mock），属文档化保守回退，非绕过。
- **W-005 豁免合法性（4b）**：`checkWaivers` 通过（ci-assert `waiver-not-expired` ok）；账本 `currentMilestone=v2.0-GA`，`expiresAt=B6-prod` 序在其后故未到期；`packsDir=packs-prod` 仅在 `basename(pk.dir)===packs-prod` 生效；`requiredProdPacks` 去掉 M-K2N 后为 M-K1/M-K2/M-K3/M-K4，与 D-098“packs-prod 以 M-K2 五类名录替代 M-K2N”一致（packs-prod 现装 4 包：M-K1/M-K2/M-K3/M-K4），未发现其它门禁仍要求 M-K2N。
- **未触及面**：本次仅核对 `02dbb27` 涉及的 agents / doc / structure / pack / gate / waivers 及其测试；其它模块（viewer/llm/fuse/mechanical）由其它审查线覆盖。
