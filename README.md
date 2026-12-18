# bookreview

面向出版社编辑、**本地离线部署**（仅对接本地 dsapi 的 OpenAI 兼容端点）的图书审读智能体。
= DeepReview 审读层（4 路独立审读 + 辩论 + 完备性 + 9 条全书通道）× 确定性编校层（规则 / 机械核验 / K 包字面检查 / 引文审计）× 融合裁决 × 报告 × 双栏编辑工作台 × 改稿引擎 × 可选的 `format` 格式调整支线。

唯一权威方案：[`docs/plan/bookreview建设方案_大模型替代版_v1.7.md`](docs/plan/bookreview建设方案_大模型替代版_v1.7.md)。
验收对照表：[`docs/ACCEPTANCE.md`](docs/ACCEPTANCE.md)。决策记录：[`docs/DECISIONS.md`](docs/DECISIONS.md)。任务分解：[`docs/WBS.md`](docs/WBS.md)。

---

## 1. 环境与安装

| 项 | 要求 |
| --- | --- |
| 运行时 | **Node ≥ 24**（原生 TypeScript 类型擦除，**仅可擦除语法**：`import type`、无 `enum`/`namespace`/参数属性；相对导入带 `.ts` 后缀） |
| 运行时依赖 | **零**（只用 `node:*` 内置模块） |
| 开发依赖 | `typescript` + `@types/node`（仅 `tsc --noEmit` 类型检查；缺失时 `tools/typecheck.ts` 回退为逐文件语法检查） |
| 网络 | 运行期**零外联**：`LlmClient` 只允许配置的 `baseUrl` 主机（拒绝重定向、拒绝换端口/换主机） |
| 模型端点 | 本地 dsapi（OpenAI 兼容 `POST {baseUrl}/chat/completions`、`GET {baseUrl}/models`）；开发期用 `tools/mock-dsapi.ts` |

```bash
# 本机（DSH 自带工具链）示例
export PATH="$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin:$PATH"

# 开发依赖（可选，仅类型检查）
node "$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/pnpm/bin/pnpm.mjs" install

# 冒烟：起假端点 + 评审合成样书
node tools/mock-dsapi.ts --port 8791 --quiet &        # stdout 第一行打印 baseUrl
node src/cli.ts doctor  --base-url http://127.0.0.1:8791/v1 --model mock --out out/smoke
node src/cli.ts review fixtures/sample-book.md --base-url http://127.0.0.1:8791/v1 --model mock --out out/smoke
node src/cli.ts audit-review --out out/smoke
```

## 2. 命令行

```
node src/cli.ts <command> [options]
```

| 命令 | 作用 |
| --- | --- |
| `doctor` | 探测端点能力（contextWindow / maxOutputTokens / jsonMode / reasoningEffort / 吞吐）→ `runtime.json`；永不抛错，失败项进 `warnings` |
| `review <doc>` | 全流程 S0–S7：解析 → 质检 → BookMap → 机械层 → K 包 → 卡片/台账 → 窗口审读（4+1+1+PROOF）→ 9 通道 → 融合裁决 → 报告 + 终检 |
| `serve` | 本地双栏编辑工作台（127.0.0.1；唯一写入口 `actions.jsonl`） |
| `fix` | 改稿导出：确认通道（A 类 + 已确认 B 类）＋可选人工手改通道 |
| `replace` | 仅系统替换通道 → `修订_<ts>.docx`（`w:ins`/`w:del` 修订痕迹） |
| `export-edits` | 仅人工手改通道（不改 `confirmState`） |
| `export` | `--format review_letter\|author_list\|author_report\|errata` |
| `learn` | S8 反馈闭环：白名单 / 词库 / 规则候选（`learn-candidates.jsonl`） |
| `pack verify\|install\|list` | 知识包 ed25519 验签 / 防回滚安装 / 列表 |
| `fixture` | 重建合成样书夹具（确定性、逐字节可复现） |
| `eval` | 评测（植入书 + 无错探针 + 三臂 + Wilson CI / McNemar） |
| `format` | 格式调整支线（**默认关闭**；`list-rules\|plan\|apply\|rollback\|draft`） |
| `audit-review` / `audit-fix` | 评审后 / 改稿后终检（v1.7 §9.3 口径） |

通用选项：`--out <dir>` `--book-id <id>` `--base-url <url>` `--model <name>` `--api-key <key>`
`--as-of <YYYY-MM-DD>` `--arm A|A+|B` `--precision accurate|recall` `--resume` `--debug` `--scan-only` `--packs <dir>`。

## 3. 架构分层

```
                    ┌──────────────────────────────────────────────┐
  书稿 docx/epub/   │ L0 解析与结构                                 │
  pdf/md/txt  ────► │  doc/*  → BookMap(章/块/偏移)  quality.json   │
                    │  structure/anchors  NFKC 回定位               │
                    └───────────────┬──────────────────────────────┘
                                    ▼
        ┌───────────────────────────────────────────────────────────┐
        │ L1 确定性层（0 次模型调用）                                  │
        │  mechanical/rules   16 条 R-* 文本规则 + lexicon/*.tsv      │
        │  mechanical/checkers 编号/算式/查重/题录引文/跨章            │
        │  mechanical/kb       K 包字面检查（M-K1/M-K2/M-K2N/M-K3）    │
        └───────────────┬───────────────────────────────────────────┘
                        ▼                                   ▲
        ┌───────────────────────────────────┐   ┌───────────────┴──────────────┐
        │ L2 审读层（LLM）                   │   │ 知识包 packs/*.bpkg           │
        │  agents/cards      S2 章卡/书卡/台账│   │  ed25519 签名 · 防回滚        │
        │  agents/verifier   4 VERIFIER      │   │  M-K2N 未审签 → 只读不裁决     │
        │     + DEBATE + COMPLETENESS        │   └──────────────────────────────┘
        │  agents/proof      PROOF_BOOK      │
        │  agents/channels   C1–C9（正逆双序）│
        └───────────────┬───────────────────┘
                        ▼
        ┌───────────────────────────────────────────────────────────┐
        │ L3 融合裁决  fuse/*                                         │
        │  聚类 → G0–G4 → triage/severity 矩阵 → actionPolicy 四值    │
        │  rule_k 两段式 · PROOF_BOOK 长尾 B 类 · disagreement        │
        └───────────────┬───────────────────────────────────────────┘
                        ▼
        ┌───────────────────────────────────────────────────────────┐
        │ L4 报告与终检  report/*                                     │
        │  §0 Verdict + §1–§12（§7A 加挂）+ 编辑语映射 + 路线图        │
        │  auditReview / auditFix · eval/replay-check（独立第二实现） │
        └───────────────┬───────────────────────────────────────────┘
                        ▼
        ┌───────────────────────────────┐   ┌──────────────────────────┐
        │ L5 改稿与工作台                │   │ L6 format 支线（默认关闭） │
        │  store/effective  actions 重放 │   │  13 条 F-* 同源复用 R-*   │
        │  edit/*  双通道导出 · 修订痕迹  │   │  需求驱动 · 只动字符级体例 │
        │  viewer/* 双栏面板（HTTP API） │   │  必须在 fix 之后 · 逆序回滚│
        └───────────────────────────────┘   └──────────────────────────┘
```

### 两层文件与唯一写入口

| 文件 | 谁写 | 说明 |
| --- | --- | --- |
| `review.json` | `review` | **只读快照**（S7 裁决结果） |
| `actions.jsonl` | 面板 / CLI | **append-only，唯一用户写入口** |
| `review.effective.json` | 重放 | 快照 + actions 重放 = 唯一裁决输入（`store/effective.ts` 纯函数；`eval/replay-check.ts` 独立第二实现复核） |
| `changes.jsonl` / `skipped.jsonl` | `fix` | 系统替换 / 人工手改双通道；未确认 B 类进 `skipped.jsonl` + `unconfirmed-list.md`，**不进 changes** |
| `format/*` | `format` | 独立支线；**不写 actions.jsonl、不改 review.json / effective** |

## 4. 产物目录 `out/<bookId>/`

```
out/<bookId>/
  quality.json  bookmap.json  claims.json
  mechanical-findings.json  mechanical-errors.json  citation-audit.json  coverage-mechanical.json
  kb-findings.json  cards/  ledger/{terms,claims,crossRefs}.json
  windows.json  coverage.json  window-results/  global/  checkpoint/
  review.json  review.effective.json  actions.jsonl
  report.md  report.html  disagreement.json  unanchored.json  audit.json  runtime.json
  changes.jsonl  skipped.jsonl  unconfirmed-list.md  修订_<ts>.docx / 勘误表_<ts>.xlsx
  format/（按需）request.json rules.json overrides.json plan.json coverage.json conflicts.json
                   needs-review.json decisions.jsonl changes.jsonl run.json
```

## 5. 三臂与调用账

| 臂 | 做什么 | LLM 调用数 |
| --- | --- | --- |
| `A` | 只 L1 确定性层 + K 包 | **0** |
| `A+` | A + PROOF_BOOK | `W`（每窗 1 次） |
| `B`（默认） | 全量 | `(2N+1) + 7W + N + 11 = 3N + 7W + 12` |

- `N` = 章数，`W` = 窗口数；S2 = N 章卡 + 1 书卡 + N 台账；S4 = 每窗 4 VERIFIER + 1 DEBATE + 1 COMPLETENESS + 1 PROOF；
  **S5 = 每章 1 次 MERGE**（章级归并：去重 / 统一严重度 / 章评 / 回写章卡 / 台账 `stage:'S5'` 增量）；S6 = C1–C9（C1、C2 正逆双序各 2 次）= 11。
- 样书（12 章 / 12 窗）：`25 + 84 + 12 + 11 = 132`（实测与 mock 请求数一致）。
- **12 章 / 40 窗（方案 §3 的基准规模）：`25 + 280 + 12 + 11 = 328`** —— 与方案基准完全一致。
- 硬上限 `CALL_BUDGET.hardCap = 492`（1.5×）；触顶停止新增调用、`hitCap=true`、在 `audit.json`/warnings 披露未完成阶段。
- `formatCalls` 单独记账（每需求单 ≤10 次），**不计入** 328 / 492。
- `parseRefCalls`（脏题录 → PARSE_REF 模型抽取）也**单独记账**（每本 ≤10 条），**不计入** 328 / 492；
  只在 arm B 且存在脏题录（程序解析缺 title / authors / year）时才发调用，arm A 仍为 0 次。

## 6. 红线（任何阶段不得违反）

1. 确定性终判（逐字比对、编号、格式、配对、算式）**只由程序做**；LLM 只出候选。
2. 涉政 / 重要讲话 / 法规 / 辞书：**没有 K 包逐字命中就不下结论**，只进待核清单（`triage: risk`）。
3. `rule_k` 与全部 `actionPolicy=confirm` 条目：未确认前 `triage: suspected`、**最高 MAJOR**、不进结论、不被 `fix` 执行。
4. `fix` 只执行 A 类 + 已确认 B 类；编辑手改（`edit`）走人工手改通道，**不改 `confirmState`**、不计规则采纳、不进白名单。
5. `format`：默认关闭、需求驱动、只动字符级体例（`styles.xml` / `sectPr` / `pPr` 字节不变）、规则同源复用 `mechanical/rules`、**必须在 `fix` 之后**、回滚只允许逆序。
6. 账本 / `audit.json` / 裁决矩阵只由程序生成；词库与知识包只由人审入库（`.bpkg` ed25519 签名 + 防回滚 + M-K2N A/B 角双签）。
7. 不覆盖原稿；零外联、零遥测；报告不出现「已核实 / 伪造 / 不存在」类断言；`review.json` 只读。

## 7. 开发与门禁

```bash
node --test tests/*.test.ts            # 全量单元测试（不依赖 gitignored 的 packs/：相关用例在临时目录自建 mock 包）
./node_modules/.bin/tsc -p tsconfig.json --noEmit   # 类型检查（或 node tools/typecheck.ts）
node eval/ci-assert.ts                 # 静态断言（10 项）：无截断 / 无成本上限 / format 同源 / 无外域 URL / 禁语 / 无网络库 / 规则覆盖 / 契约冻结 / replay-check 独立 / 组件层 0 硬编码色
node eval/replay-check.ts out/<bookId> # 有效视图独立第二实现重放复核
node eval/gate.ts                      # 一键全门禁（typecheck + tests + ci-assert + fixtures + e2e 冒烟 + eval）
node eval/eval.ts --mock --as-of 2026-01-20   # 评测指标（as-of 取 mock 知识包的数据日期，否则 K 组按设计降为 risk）
```

`eval/gate.ts` 的 e2e 冒烟会起 `tools/mock-dsapi.ts`，依次跑 `doctor → review fixtures/sample-book.md → audit-review → replay-check → export×4 → learn`，任一步非 0 退出即失败。

## 8. 已知限制（如实记录）

1. **S5 章级归并已实现**（`src/agents/merge.ts`）：每章 1 次 MERGE，产出 `chapter-review/<chapterId>.json`（章评 + rejected）、`chapter-review/rejected.json`、台账 `stage:'S5'` 增量。归并候选**不带 `suggestedEdit`**（S5 不新造替换文本，红线 1）。
2. **30 万字规模未实测**：窗口/覆盖/性能在 2.5 万字合成样书上验证；`duplicate` 检查器已改 shingle 倒排索引（30 万字级 < 2s 的设计目标，未在真书压测）。
3. **知识包为开发期小样**（`tools/build-mock-packs.ts` 生成 5 个 `.bpkg`，`packs/` 不入库）；M-K2 五类名录、M-K3 法规全量、M-K1 辞书基线属数据工程（方案 B2D），未纳入本仓。
4. **M-K2N mock 包 builtAt = 2026-01-15**，按 §5.2 口径在评审日已 `stale` → 涉政结论强制降为 risk 待核（正确行为，非缺陷）。
5. `format` 的 `edition` 参数仅记录（`R-REF-GBT7714` 未消费）。
6. 评测的 168 项植入 / 三臂 McNemar / Wilson CI 见 `eval/eval.ts` 与 `docs/ACCEPTANCE.md`（含「未验证」标注）。
7. **PARSE_REF 只做字段补空**：模型抽取的题录字段不覆盖程序已解析的非空字段，冲突只记入 `fieldComparisons` 供编辑核对；
   含模型字段的题录一律 `ref_llm` → B 类 confirm / pending / suspected / MAJOR（不得自动改）。
8. **视觉 token 借鉴自 MIT 仓库 `lcviovoiv-bot/deepreview`**（Material 3 系统色 + 严重度形状）：只复刻视觉语言，
   不搬品牌资产（不用 Google Sans、无商标、无署名），见 `docs/DECISIONS.md` D-033。
9. **S5 归并候选是「再陈述」，不参与判级**（D-042 / D-047）：`passes` / `agreed` / 「≥3 路」升级判定、
   `clusterHasReproducibleEvidence`、`strongestClaim` 全部只取**独立审读路**；`pathsYes` 与 `evidence` 展示仍保留
   `merge` 留痕（报告 §12.6 有口径说明，D-045）。
10. **B1-02 职务声明的人名边界**（D-048）：`陈出`/`王兼`/`赵现` 这类「姓 + 动词首字」仍会被当人名——与 D-016
    明确要保留的真名（`李现`+`任`）结构完全相同，不引入人名用字词典无法区分；`周受聘`/`吴获`/`郑被` 等
    **可证明是动词片段**的已作废。1 字真名（`王任…`）、`现为`/`当选` 等谓词漏抽（不产生假数据）。
11. 无真实 dsapi 与真实书稿：全部验收在 `tools/mock-dsapi.ts` + 合成样书上完成（方案 §11「开工零外部输入」）。
12. **浏览器全链条**（D-049，方案 §8A 未定义的新增功能）：`bookreview serve --new --out <空目录>` 起服务后，
    浏览器里「新建审阅」页签可上传书稿 → 选 arm / 精度 / 评审日 / 端点 → 发起审阅（异步 + 进度条）→ 完成后自动进工作台。
    API Key 只读服务端环境变量 `BOOKREVIEW_API_KEY`，**不在浏览器输入**。
