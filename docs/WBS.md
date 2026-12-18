# bookreview · WBS（总控派单清单）

> 依据：`docs/plan/bookreview建设方案_大模型替代版_v1.7.md` §4 / §9.1 / §9.2。接口见 `docs/CONTRACTS.md`。
> 状态看板：`docs/STATUS.md`（唯一进度事实源）。任务编号 `Bx-NN` 与共享任务板 `team_task_create` 的 subject 前缀一致。
> 运行基线：Node 24 + 可擦除 TS，零第三方依赖（见 DECISIONS D-001）。

## 批次与依赖

```
B0 底座   ──► B1 结构/存储 ──► B2 确定性层+packs ──► B3 LLM 层 ──► B4 裁决+报告+终检 ──► B5 改稿+工作台 ──► B5F format ──► B6 评测+门禁
    │              │                  │                   │                │
    └── 全部可与同批并行；跨批只依赖 CONTRACTS.md 的签名（不依赖实现细节）
```

## B0 底座冻结（并行 5 人）

| 编号 | 任务 | write_scopes | 验收 |
| --- | --- | --- | --- |
| B0-01 | LLM 层：`llm/client.ts`（OpenAI 兼容 chat、json 模式 400 降级、围栏抽取重试、续写拼接、调用/重试计数、只允许配置的 baseUrl 主机）、`llm/json-repair.ts`、`llm/continue.ts`、`llm/doctor.ts`（探测 contextWindow / maxOutputTokens / jsonMode / reasoningEffort / 吞吐 → RuntimeInfo）、`config/runtime.ts` | `src/llm/`, `src/config/runtime.ts`, `tests/llm.test.ts` | 用本地 `node:http` 桩测：正常、400 去 json 重试、围栏 JSON 修复、length 续写拼接、超时重试；`node --test tests/llm.test.ts` 0 失败 |
| B0-02 | 文档解析：`doc/docx.ts`（XML+段落+run 级偏移、标题样式、表格、脚注、批注、页眉页脚、w:ins/w:del、域代码、文本框）、`doc/md.ts`、`doc/txt.ts`、`doc/epub.ts`、`doc/pdf.ts`（仅文本层，读不出标 scanned）、`doc/quality.ts`、`doc/index.ts`（`parseDocument`） | `src/doc/`, `tests/doc.test.ts` | 用 `util/zip.ts` 现场造 docx（含标题/表格/脚注/修订）解析出正确 blocks + docxParagraph；md/txt 分章；`parseDocument` 对 .md/.txt/.docx 均可用；测试 0 失败 |
| B0-03 | Mock dsapi：`tools/mock-dsapi.ts`（`startMockDsapi(opts): Promise<{baseUrl, calls, close}>` + CLI；`GET /v1/models`、`POST /v1/chat/completions`；按提示词首行 `TASK: <NAME>` 分派；从 scenario json（默认 `eval/fixtures/mock-candidates.json`，缺失时用内置空表）挑选 quote 出现在 prompt 里的候选返回；支持 `failFirstN`、`truncateOnce`、`noJsonMode` 故障注入；记录请求日志）；`tools/mock-scenario.ts`（场景类型 + 样例生成器） | `tools/mock-dsapi.ts`, `tools/mock-scenario.ts`, `tests/mock-dsapi.test.ts` | 起服务→fetch 成功→calls 递增；故障注入生效；测试 0 失败 |
| B0-04 | 合成样书夹具：`tools/make-fixtures.ts`（+ 需要时 `tools/gen_docx.py` 用 python-docx）生成 `fixtures/sample-book.md`、`fixtures/sample-book.txt`、`fixtures/sample-book.docx`（≥12 章、≥2 万字、有引用块/脚注/表格/参考文献/标题层级）；`fixtures/sample-planted.md`（含一批明确植入的编校类错误，数量少而精，供 B2 冒烟） | `tools/make-fixtures.ts`, `tools/gen_docx.py`, `fixtures/`, `tests/fixtures.test.ts` | 生成命令可重复执行（幂等）；docx 可被 `src/doc` 解析（若 B0-02 已合入）或可被 python-docx 打开；fixtures 提交入库 |
| B0-05 | 结构层：`structure/bookmap.ts`（`buildBookmap`, `bookIdFromPath`）、`structure/anchors.ts`（`resolveQuote`/NFKC 回定位、`makeBookLocation`、`verifyLocation`、`blockById`、`chapterOfBlock`） | `src/structure/bookmap.ts`, `src/structure/anchors.ts`, `tests/structure.test.ts` | 章/块 id 规则、全书偏移、锚点 raw 命中/NFKC 命中/失配 null、verifyLocation；测试 0 失败 |

## B1 账本与存储（B0 后）

| 编号 | 任务 | write_scopes | 验收 |
| --- | --- | --- | --- |
| B1-01 | 存储与有效视图：`store/run-dir.ts`（out 目录布局、初始化、sha256 记录）、`store/effective.ts`（纯函数 `replay(snapshot, actions): EffectiveDocument`：adopt/dismiss/edit/batch_adopt/undo/override_severity/seen/mark_needs_fix 全部语义；seq 连续校验；增量=全量一致；幂等）、`store/actions.ts`（append/validate/nextSeq）、`store/checkpoint.ts`（--resume 检查点） | `src/store/`, `tests/store.test.ts` | 每个动作的语义单测 + 重放两次 sha256 相同 + 损坏 actions 行恢复告警；测试 0 失败 |
| B1-02 | 台账与职务声明：`structure/ledger.ts`（terms/claims/crossRefs，增量追加去重，claimId/kind 分列）、`structure/claims.ts`（规则抽「人名+职务」→ claims.json） | `src/structure/ledger.ts`, `src/structure/claims.ts`, `tests/ledger.test.ts` | 字段齐备率 100%；增量去重；测试 0 失败 |

## B2 确定性层 + packs（与 B1 可并行）

| 编号 | 任务 | write_scopes | 验收 |
| --- | --- | --- | --- |
| B2-01 | 文本规则 `mechanical/rules/*.ts`（CONTRACTS §3 表中全部 `R-*`，每条 `scan/describe` 纯函数）、`mechanical/rules/index.ts`（`RULES`, `getRule`）、`mechanical/lexicon.ts`、`lexicon/*.tsv`（混淆对表/异形词/规范词/单位表）+`state/lexicon/社内词库.example.tsv` | `src/mechanical/rules/`, `src/mechanical/lexicon.ts`, `src/mechanical/types.ts`, `lexicon/`, `tests/rules.test.ts` | 每条规则正/反例测试；不得误伤小数/网址/英文缩写；`R-*` 与 `F-*` 映射表在 `rules/index.ts` 导出 `FORMAT_RULE_MAP`；测试 0 失败 |
| B2-02 | 检查器 `mechanical/checkers/*`（numbering、arithmetic、duplicate、refs、crosschapter、coverage-mech）+ `mechanical/index.ts`（`runMechanical(bm, opts): MechFinding[]` 汇总，单检查器异常记 errors 不中断） | `src/mechanical/checkers/`, `src/mechanical/coverage-mech.ts`, `src/mechanical/index.ts`, `tests/checkers.test.ts` | 16 项编校机制在样书上可命中；编号落空/算术/配对/查重/自引≥40% 各有用例；测试 0 失败 |
| B2-03 | 知识包层：`pack/types.ts`、`pack/trust.ts`（ed25519 密钥对生成、trust.json、签名/验签）、`pack/verify.ts`、`pack/load.ts`、`src/tools/build-pack.ts`（目录 → `.bpkg`）、`tools/build-news-pack.ts`（M-K2N：appointments/formulations 校验、前任必填、position 非空、日期合法、审签人已签、≤40 条/日；缺则拒打包）、`tools/build-mock-packs.ts`（生成开发期 M-K1/M-K2/M-K2N/M-K3/M-K4 小样包 + trust.json → `packs/`） | `src/pack/`, `src/tools/`, `tools/build-news-pack.ts`, `tools/build-mock-packs.ts`, `tests/pack.test.ts` | build→verify→load 往返；篡改/回滚包被拒；未审签标 signedOff:false；测试 0 失败 |
| B2-04 | K 字面检查器 `mechanical/kb/*.ts`（political/law/norms/era/affairs/definition）+ `kb/index.ts`：读 LoadedPack → KbFinding（`origin: rule_k`、`confirmState: pending`、`triage: suspected`、最高 MAJOR、`basis.pack` 必带；P1 任职链可算才判、不可算计入 `chainGaps`；P2 旧提法+引述过滤；未审签包不裁决只进 risk；辞书 definition → suspected/MINOR 标 non_authoritative） | `src/mechanical/kb/`, `tests/kb.test.ts` | 每条谓词正/反例（含引述过滤、任职链缺口、未审签、supersedes）；测试 0 失败 |

## B3 LLM 层（B0/B2 后）

| 编号 | 任务 | write_scopes | 验收 |
| --- | --- | --- | --- |
| B3-01 | 提示词与上下文：`agents/prompts/*.md`（verifier/debate/completeness/proof/parse-ref/learn/format-spec/chapter-card/book-card/ledger/merge/c1..c9），全部输出 JSON 且**首行含 `TASK: <NAME>`**；`agents/prompts.ts`（renderer）；`agents/windows.ts`（`sliceWindows` + coveredBy 账本）；`agents/context.ts`（19,600 预算 + 固定裁剪顺序 + contextBudget 记录）；`agents/cards.ts`（S2 章卡/书卡/台账调用） | `src/agents/prompts/`, `src/agents/prompts.ts`, `src/agents/windows.ts`, `src/agents/context.ts`, `src/agents/cards.ts`, `tests/agents-context.test.ts` | 窗口 6000–8000 且孤块并入；coveredBy=4；预算裁剪顺序可测；测试 0 失败 |
| B3-02 | 审读调用：`agents/verifier.ts`（4 路独立 + debate + completeness，`runWindowReview`；失败重试 1 次 + 降路补跑队列，记账）、`agents/proof.ts`（PROOF_BOOK：candidates→回定位，失败丢；`claim_suspect`）、`agents/parse-ref.ts`、`agents/channels/*.ts`（C1–C9，C1/C2 正逆双序）、`agents/run-review.ts`（S2→S7 阶段编排，检查点续跑，调用账 baseCalls/retryCalls/rerunCalls，`--arm` A/A+/B，`--precision`） | `src/agents/verifier.ts`, `src/agents/proof.ts`, `src/agents/parse-ref.ts`, `src/agents/channels/`, `src/agents/run-review.ts`, `tests/agents-run.test.ts` | 用 mock-dsapi 跑完 S2/S4/S6 调用账与公式一致（30 万字账本模拟 328）；arm 开关有效；测试 0 失败 |

## B4 裁决 + 报告 + 终检（B2/B3 后）

| 编号 | 任务 | write_scopes | 验收 |
| --- | --- | --- | --- |
| B4-01 | 融合裁决：`fuse/matrix.ts`（常量矩阵）、`fuse/cluster.ts`（同锚点聚类）、`fuse/arbitrate.ts`（G0–G4、≥3 路阈值 + disagreement、rule_k 两段式、长尾候选 B 类、actionPolicy 四值完备）、`fuse/triage.ts`、`fuse/verdict.ts`（`computeVerdict`, `defaultConfirmSeverity`, `canOverrideSeverity`）、`fuse/index.ts`（`arbitrate` 输出 ReviewDocument + disagreement.json 记录） | `src/fuse/`, `tests/fuse.test.ts` | 矩阵每行用例；未确认 B 类恒 suspected；长尾候选禁 BLOCKER/CRITICAL；Verdict 四档边界；测试 0 失败 |
| B4-02 | 报告：`report/labels.ts`（单一映射表+英文枚举检测）、`report/verdict.ts`、`report/roadmap.ts`、`report/render-md.ts`（§0 + §1–§12 + §7A 子节 + §12 附录披露项）、`report/render-html.ts`、`report/export.ts`（review_letter/author_list/author_report/errata）、`report/author-note.ts` | `src/report/`, `tests/report.test.ts` | 12 节齐全；报告/作者版 0 内部枚举（附录内部区除外）；作者问题 ≤15；路线图 BLOCKER+CRITICAL 100%；authorNote 非空 100% 且无内部术语；测试 0 失败 |
| B4-03 | 终检与重放：`report/audit.ts`（`auditReview`, `auditFix`，检查项见 §9.3）、`eval/replay-check.ts`（**第二实现**独立重放比对 effective + 重建 sha256） | `src/report/audit.ts`, `eval/replay-check.ts`, `tests/audit.test.ts` | 对构造产物 PASS；破坏一项后 FAIL 并列出；测试 0 失败 |

## B5 改稿 + 工作台 + 反馈

| 编号 | 任务 | write_scopes | 验收 |
| --- | --- | --- | --- |
| B5-01 | 改稿引擎：`edit/docx-track.ts`（w:ins/w:del，保留 w:rPr，跨 run 切分）、`edit/replace.ts`、`edit/errata.ts`（xlsx）、`edit/fidelity.ts`、`edit/export-from-actions.ts`（确认通道/人工手改通道、skipped.jsonl、unconfirmed-list.md、changes.jsonl 字段齐全）、`store/feedback.ts`（S8）、`agents/learn.ts`（LEARN 读 actions.jsonl+changes.jsonl）、`tools/diff-mine.ts` | `src/edit/`, `src/store/feedback.ts`, `src/agents/learn.ts`, `src/tools/diff-mine.ts`, `tests/edit.test.ts` | 样例 docx 写 tracked 后 python-docx 可打开且含 w:ins/w:del；未确认逐条跳过；--require-all-confirmed 整体拒绝；误改 0；测试 0 失败 |
| B5-02 | 双栏工作台：`viewer/app.ts` + `viewer/render.ts` + `viewer/state.ts` + `viewer/index.html` + `viewer/server.ts`（`serve`：本地 127.0.0.1 HTTP API 读写 actions.jsonl；单文件零外链；左原稿标黄/块内直接改/右侧问题卡三按钮/批量修改仅 A 类/seen/undo/offsetsAfter 重算/stale 置灰；格式调整页签默认空态）；`store/offsets.ts`（quoteSelector 重算） | `src/viewer/`, `src/store/offsets.ts`, `tests/viewer.test.ts` | 用 node:http 起 serve 做 API 级 e2e（不加/改 HTML DOM 验证除外）；动作落盘、重放一致、批量冲突跳过；测试 0 失败 |

## B5F format 支线（B2/B5 后）

| 编号 | 任务 | write_scopes | 验收 |
| --- | --- | --- | --- |
| B5F-01 | `format/rules.ts`（13 条 F-* 目录 + 参数校验 + 默认排除项；**只调用 `getRule(R-*).scan` 参数化，0 正则字面量/独立判定**）、`format/compile.ts`（request 校验 + overrides.json）、`format/scan.ts`（全书块扫描、引文/古籍/代码默认排除→unprocessed）、`format/plan.ts`、`format/apply.ts`（输入输出链 run.json、conflicts.json 全 editorState 冲突、needsReview、dedupOf、forcedOverDismissed）、`format/rollback.ts`（逆序约束）、`format/draft.ts`（FORMAT_SPEC ≤10 次/需求单） | `src/format/`, `tests/format.test.ts` | 默认关闭 0 改动；dry-run 0 文件改动；apply 后幂等 0 命中；版式 diff=0；冲突跳过；回滚逆序；测试 0 失败 |

## B6 评测 + 门禁 + 交付

| 编号 | 任务 | write_scopes | 验收 |
| --- | --- | --- | --- |
| B6-01 | 评测夹具：`tools/make-fixtures.ts` 扩展生成 `eval/planted-book/`（168 项植入：16 编校 + 60 长尾 + 40 审读 + 24 涉政/法规 + 8 时政 + 20 规范/纪年/地名；`expected.json` 按组标记）+ `eval/probes/`（20 段无错 ≥3 万字）+ `eval/fixtures/mock-candidates.json`（mock 场景） | `tools/make-fixtures.ts`, `eval/planted-book/`, `eval/probes/`, `eval/fixtures/`, `tools/run-eval.ts` | `node tools/make-fixtures.ts` 可重建；expected 计数 168； |
| B6-02 | 评测与门禁：`eval/eval.ts`（按 §9.3 计算召回/误报/Wilson CI/McNemar/三臂）、`eval/ci-assert.ts`（无截断常量、无成本上限、format 同源、无硬编码外域 URL、报告无「已核实/伪造/不存在」）、`eval/gate.ts`（一键全门禁：typecheck? + 单测 + mock 全链 e2e + eval + ci-assert + replay-check）、`README.md`（安装、用法、架构、验收对照表）、`docs/ACCEPTANCE.md` | `eval/eval.ts`, `eval/ci-assert.ts`, `eval/gate.ts`, `README.md`, `docs/ACCEPTANCE.md` | `node eval/gate.ts` 退出 0；`node eval/eval.ts --mock` 输出指标表 |

## 运行时集成（lead 亲自）

- `src/cli.ts` 全部子命令接线、`tools/typecheck.ts`、`docs/STATUS.md`、`docs/DECISIONS.md`、每批门禁 + git commit、最终冒烟与交付。

## 收尾备注（2026-12-18，lead）

- B6-01 的评测夹具生成器最终落在 **`tools/make-eval-fixtures.ts`**（不是 `tools/make-fixtures.ts`）：`tools/make-fixtures.ts` 保持原样（原 6 个 fixtures 逐字节不变），168 项植入 / 20 段探针 / mock 场景由新生成器产出，`tests/eval-fixtures.test.ts` 校验（9 个用例）。
- B6-02 的 `eval/eval.ts` + `tests/eval.test.ts` 由 eng-b6-02 交付；`eval/gate.ts` 的 eval 步加 `--as-of 2026-01-20`（见 D-027）。
- `README.md`、`docs/ACCEPTANCE.md`、`docs/STATUS.md`、`docs/DECISIONS.md` 由 lead 写。
- 全部批次状态见 `docs/STATUS.md`；验收证据见 `docs/ACCEPTANCE.md`。
