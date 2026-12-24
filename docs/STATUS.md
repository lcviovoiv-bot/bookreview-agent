# bookreview · 进度看板（lead 维护）

> 状态：`TODO` → `DOING`（已派单）→ `REVIEW`（工程师完成，审查员在验）→ `DONE`（审查员 PASS）→ `FIX`（FAIL 退回修）
> 唯一任务状态源是共享 Team 任务板；本表是人读快照。门禁：`node eval/gate.ts`。

## 结论（2026-12-21 收尾）

**v1.7 偏离修复全部 DONE**：`docs/AUDIT-SPEC-v1.7.md` 17 项偏离（1 BLOCKER + 8 MAJOR + 6 MINOR + 2 INFO，D-055）全部修复并经独立复核（16 ✅ + M-2 复核后接通 reportCtx）；决策见 D-054（知识包底线优先于包体）/ D-055（全量修复）。

**门禁证据（2026-12-21）**：`tsc --noEmit` 0 错；`node --test tests/*.test.ts` **881/881 pass / 0 fail**；`node eval/ci-assert.ts` ok=true **12 项全绿**（新增 artifact-no-orphan，累计 etype-coverage）；`node eval/gate.ts` **exit 0，6 步全 PASS**；`node eval/eval.ts --mock --as-of 2026-01-20` ok=true，14 阈值项全 PASS。

**v2.0 已启动（Phase 0 DONE，2026-12-21）**：方案「全面升级版 v2.0」已落盘 `docs/plan/bookreview建设方案_全面升级版_v2.0.md`（GitHub 官方版，含模块六出版国标合规 + 模块七理工科扩展 + 四阶段路线图 Phase 0–3；Notion 页面 43dbfeee 为同步来源）。8 大源码炸弹诊断（/tmp/bomb-status.json）：7 颗完整存活 + 1 颗部分（otherChapterHits）。Phase 0 已完成：
- 炸弹#8：清洗 25 条 wrong===right 毒样本 + Tier-0 门禁（findPoisonSamples 源侧硬拒），eval 仍 14 项全 PASS（task-50）；
- 炸弹#1：otherChapterHits 接线 + affairsTopK 量纲修复（AFFAIRS_TOP_ENTRIES=8 条目/字符预算解耦），0 LLM（task-51）；
- 炸弹#7 Phase0 部分：OMML 公式整段隔离 + fldChar 嵌套栈保护，杜绝 `<m:r>...</w:r>` 畸形（task-52）；
- Spec-as-Code 起步：`src/spec/out-layout.spec.ts` 产物契约 + ci `artifact-no-orphan` 断言、`src/spec/disclosures.spec.ts` 强必填 RequiredDisclosures + `tests/spec-contracts.test.ts`。
**Phase 1（v2.0-alpha）DONE（2026-12-21）**：五角色 ModelRouter + Prefix-First + 四路正交透镜 + 有界并发/空辩论短路；封堵 REPRODUCIBLE_RE 正则后门（只认程序证据）；index.sqlite 运行期激活 + 20,992 字 CJK 表 + Myers Diff；S6 去 60,000 硬截断（微摘要+四本台账+FTS）+ ±600 光环；程序证据闭环（D-056）。门禁：tsc 0、ci 12 项、907 测试全绿、eval ok（review-blocker-critical 40/40）。
**Phase 2/3 六大模块 DONE（2026-12-21，D-057）**：出版国标合规（CY/T 266 差错率 + 重大选题/审图号 + GB/T 12450/12451 + userPrompt）；多部件 DocxLocator（正文+表格单元格+脚注尾注+页眉页脚）+ 原生 word/comments.xml 多 w:author 批注；.tex 解析 + .patch 导出（数学只读保护）；PDF 坐标高亮 sidecar + 原版校样视图（R2-03）；STEM（OMML→LaTeX + 符号台账 + OCR 侧车）；news-studio 半自动采编 + 60 秒 A/B 双签。lead 集成：compliance 接入 run-review/audit、.tex 正式接入 source 联合类型、PDF bbox 落盘、OutLayout 加 pdfBbox/workflowState。门禁：tsc 0、994 测试全绿、ci 13 项、eval ok。
**权威方案已更新**：`docs/plan/bookreview_v2_upgrade_plan.md`（2026-12-21 版，§3.5 明确单编辑两栏工作台、不做多角色三审审批流）。
**工作台 UI 重设计 + 手机版 + 修改即同步 + Windows 兼容（2026-12-24，D-061）**：用 ui-ux-pro-max 设计系统（Swiss Modernism 2.0 / App Shell）重做工作台视觉并去 AI 味；手机版（≤640px）审校页**上半原稿、下半结果**、滚动逐条同步高亮，`serve --host 0.0.0.0` 打印内网地址（手机同 Wi-Fi 可开）；`revisedView` 让**点击「修改」后左栏原稿立即变成改后文字**并重算锚点；Windows 兼容修复（`isMainModule` 盘符大小写、`cmpStr` 替 localeCompare、`REPO_ROOT` 锚点、rmSync 重试、`.gitattributes` 强制 LF）。
**Phase 1 验收①达标（2026-12-22，D-060）**：`eval/latechapter.ts` 默认模式（32k 微摘要）**16/16 = 100%**（门槛 ≥85%）——`chapterMicroSummary` 改跳过 heading 取章内正文块（此前取到的是标题块本身 → 0/16）。
**v2.0 审查清零 DONE（2026-12-22，D-058 / D-059）**：`docs/AUDIT-SPEC-v2.0.md` 全部 13 项 BLOCKER 与 15 项 MAJOR 已闭环修复，随后经 4 路并行穿透审查（Gemini Carbon High + Helium Medium × 3）再清零 16 项深层 P0/P1 运行时 Bug 与方案偏差（D-059）；门禁 `tools/typecheck.ts` **0 错**、`eval/ci-assert.ts` **15/15 OK**、核心回归测试全绿。
**真库灌库 + DeepSeek API 接入 + 原型工作台直连后端 DONE（2026-12-22）**：
- **合规真库灌库（`tools/kb-ingest/` → `packs-prod/`，零合成条目）**：`M-K1` **76,604 条**（`place 44,722` + `definition 30,895` + 混淆对/异形词/历史年号 → `prod-baseline` ✅）、`M-K3` **45,170 部**（含 `flk.npc.gov.cn` 全集 + `gov.cn` 12,841 件部委规章，现行有效 **30,572 ≥ 28,387**、已废止 3,385 → `prod-baseline` ✅）、`M-K4` **20 项出版国标/行标**（`prod-baseline` ✅）、`M-K2` **153 条法定机构全称**（待 `news-studio.ts` 人工 A/B 双签补齐领导人与讲话）；修复 `ftsMatch` 含 `/` 标准号语法错与 `law.ts` 未提及法规刷屏告警。
- **真实 DeepSeek API 实测**：`https://api.deepseek.com/v1`（`deepseek-chat`）探活通过（`jsonMode: true`，64.8 tok/s），真库 + 真实 API 端到端审校 `retryCalls: 0`、`audit-review` **21/21 PASS**。
- **原型工作台直连后端（`src/viewer/prototype-render.ts`）**：完整落地三页签（`① 首页 · 上传书稿` / `② 审校结果（两栏）` / `③ 导出与返稿`）、拖拽上传、格式修改规范上传栏（含 `公式解析/OCR` 与 `版权页/ISBN/地图审图号`）、`对文稿的额外修改建议`、固定最高强度审查（`arm: 'B'` + `precision: 'recall'`）、双向水平对齐与 `actions.jsonl` 实时审计流；零外链 CDN、零硬编码色、零 `innerHTML`；`typecheck` 0 错、`ci-assert` 15/15 OK。

---

## 结论（2026-12-18 收尾）

**全部批次 DONE；`node eval/gate.ts` → exit 0，`ok: true`，6 步全 PASS。**
验收对照与未验证项见 [`docs/ACCEPTANCE.md`](ACCEPTANCE.md)；使用与架构见根 `README.md`。

## 批次进度

| 批次 | 状态 | 备注 |
| --- | --- | --- |
| DSH 配置 bundle `@local/dsh-bookreview-team` | DONE | 3 预设（总控/工程师/审查员）+ teams 默认开 + 并发 12；已装入 desktop profile |
| 契约 / 手册 / WBS / contracts.ts / util | DONE | AGENTS.md、CONTRACTS.md、WBS.md、DECISIONS D-001…D-027 |
| B0 底座（LLM / doc / mock-dsapi / 夹具 / 结构） | DONE | 审查员多轮对抗验收（llm 5 轮、doc 3 轮、structure 2 轮）；rev-b0-01c **PASS**（D-044：realHttp 记账修正 + llm 层 auth 覆盖） |
| B1 账本与存储 | DONE | store 2 轮、ledger/claims 4 轮验收 |
| B2 确定性层 + packs | DONE | rules 6 轮、checkers 2 轮、kb 2 轮、pack 2 轮验收 |
| B3 LLM 层 | DONE | prompts/windows/context/cards + verifier/proof/channels/run-review + **S5 章级归并（D-040）**；rev-b3 PASS（D-026）；rev-s5b **PASS**（2 MAJOR 已修，D-043） |
| B4 裁决 + 报告 + 终检 | DONE | fuse（B4-01）+ report（B4-02）+ audit/replay-check（B4-03）；rev-b4c **PASS**（2 条次要已修，D-028） |
| B5 改稿 + 工作台 | DONE | docx-track（多趟切分）/errata/fidelity/export-from-actions（账本 == 成稿）/feedback/learn/diff-mine + viewer render/server/offsets；rev-b5c FAIL 的 D1–D6 全修（D-029）+ D-030；rev-b5d **PASS**（3 条次要已修，D-032） |
| B5F format | DONE | rules/scan/plan（15/15）+ apply/rollback/draft（13/13）；rev-b5fc FAIL 的 D1–D6 全修（D-029）+ 实际模式降级（D-030）；rev-b5fd **PASS**（4 条非阻断已修，D-031） |
| B6 评测 + 门禁 + 交付 | DONE | ci-assert、gate、eval.ts（13/13 阈值）、168 项夹具、20 段探针、README、ACCEPTANCE |
| CLI 集成（lead） | DONE | src/cli.ts 全部子命令接线并实测（见下） |

## 门禁现状（lead 实测，`node eval/gate.ts`）

| 步骤 | 结果 |
| --- | --- |
| typecheck | PASS（`tsc -p tsconfig.json --noEmit` 0 错） |
| unit-tests | PASS（`tests 829 / pass 829 / fail 0 / skipped 0`，32 个测试文件） |
| ci-assert | PASS（10 项静态断言全 ok） |
| fixtures | PASS（fixtures + mock packs 重建一致） |
| e2e-smoke | PASS（doctor → review → audit-review → replay-check → export×4 → learn） |
| eval | PASS（13 项阈值全 PASS；`--mock --as-of 2026-01-20`） |

## 已实测的 CLI 端到端（mock 端点）

| 命令 | 结果 |
| --- | --- |
| `doctor` | ok，runtime.json 生成 |
| `review fixtures/sample-book.md`（arm B） | exit 0，**132 次调用**（3N+7W+12，含 S5 章级归并 12 次），audit ok |
| `review fixtures/sample-planted.md`（arm A / arm B） | exit 0，26 条 / 全量 |
| `audit-review` | 21/21 checks ok |
| `fix --mode errata`（sample-planted） | applied 21 / skipped 3（未确认），勘误表 xlsx，audit-fix 11/11 |
| `format plan / apply / rollback / list-rules` | plan 16 项（4 dedup），apply 1 → xlsx，rollback reverted 1，list-rules 13 条 |
| `serve` + HTTP | `GET /` 200（7 处 `<mark>`）；`GET /api/state`；`POST /api/action {seen}` → actions.jsonl seq 1 |
| `export` × 4 | ok |
| `learn`、`pack verify/install/list`、`replay-check` | ok |

## 借鉴 MIT 仓库 `lcviovoiv-bot/deepreview`（2026-12-18）

用本地 `gh` 克隆并通读后落地 6 项（只借逻辑与视觉语言，不搬品牌资产、不引第三方依赖、不碰联网）：
token 估算 + 单窗上下文预检、防御式 location 取值、Material 3 token + 严重度三重编码、
覆盖措辞纪律 + 连续区段、LLM 凭证失效快速中止、题录逐字段比对（并**首次把 PARSE_REF 接入流水线**）。
详见 `docs/ACCEPTANCE.md` §7 与 `docs/DECISIONS.md` D-033/D-034/D-035。

独立验收 rev-dr 首轮 **FAIL**（1 条阻断 + 9 条非阻断），已在 `92867bf` 全部修复并补回归测试（D-037）；
其中 D-1 是真阻断：**S4 窗口中途凭证失效时该窗口被落检查点、`--resume` 永不再跑、报告却声称已评审 12/12**。
修复后实测：第 40 次起 401 → 7 窗完成 / 5 窗未完成 / 无 partial 残留 / 账实相符 41=41；续跑后 12/12。
**rev-dr2 复验：PASS

### 后续独立验收（全部 PASS）

| 审查员 | 范围 | 结论 | 记录 |
| --- | --- | --- | --- |
| rev-dr | deepreview 借鉴 6 项 | FAIL（1 阻断 + 9 非阻断）→ 全修 D-037 | ACCEPTANCE §7.1 |
| rev-dr2 | 复验 D-1…D-10 | PASS（4 条残留已修 D-039） | ACCEPTANCE §7.1 |
| rev-s5b | S5 章级归并 | PASS（2 MAJOR 已修 D-043） | ACCEPTANCE §7.2 |
| rev-b0-01c | B0-01 LLM 层（含 D-034） | PASS（1 低已修 D-044） | ACCEPTANCE §7.3 |
| rev-b4-recheck3 | D-042 / D-032 改动 | PASS（2 中 + 3 低已修 D-047） | ACCEPTANCE §7.4 |
| rev-b1-02f | B1-02 台账抽取（四验） | PASS（1 Major 已修 + 1 Major 部分修并记边界，D-048） | ACCEPTANCE §7.5 |**（10 条核心均成立），另留 4 条残留已在 `6415150` 全部修复（D-039）：
未完成窗口只按本次统计（不再被上次遗留的结果文件骗过）、S2 中止时 PARSE_REF 不进 `baseCalls`、
`audit.json` 另记真实 HTTP 数、区段全未覆盖时的措辞。

## 已知缺口（如实记录）

1. ~~S5 章级归并 0 次调用~~ **已实现**（`src/agents/merge.ts`，2026-12-18）：每章 1 次 MERGE，调用账公式改为 `3N + 7W + 12`（样书 12 章 12 窗 = 132；方案基准 12 章 40 窗 = **328**，与 §3 一致）。
2. **30 万字规模未实测**；窗口/覆盖在 2.5 万字样书 + 2 万字植入书稿上验证。
3. **知识包为开发期小样**（5 个 mock `.bpkg`，`packs/` gitignored）；M-K2 五类名录 / M-K3 全量属数据工程，未纳入。
4. **M-K2N mock 包 builtAt 2026-01-15** → 按 today 评审时已 stale，涉政结论降 risk（设计行为）。eval 因此用 `--as-of 2026-01-20`。
5. `format` 的 `edition` 参数仅记录（R-REF-GBT7714 未消费）。
6. **评测是 mock 回放**：100 个候选来自 `eval/fixtures/mock-candidates.json`，100% 召回验证的是管线与口径，不代表真实模型能力。
7. 真实 dsapi 未接入（需用户提供 `--base-url` / `--model` / `--api-key`）。
8. **PARSE_REF 只补空**：模型抽取的题录字段不覆盖程序已解析的非空字段；含模型字段的题录一律 `ref_llm` → B 类 confirm。
9. 视觉 token 借鉴自 MIT 仓库（Material 3 系统色 + 严重度形状），未搬品牌资产。
