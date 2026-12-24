# bookreview · 验收对照表（v1.7 §9.3 四列口径）

> 生成时间：2026-12-18。所有数字来自本机实跑（`node eval/gate.ts` / `node eval/eval.ts --mock --as-of 2026-01-20`），
> **在 mock 端点 + 合成 168 项植入书稿 + 20 段无错探针上测得**；真实 dsapi 与真书稿属于 §11 的「需要用户提供」项，未验证。

## 0. 一键门禁

```
export PATH="$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin:$PATH"
node eval/gate.ts
```

实测输出（`ok: true`，6 步全 PASS）：

| 步骤 | 结果 | 证据 |
| --- | --- | --- |
| typecheck | PASS | `tsc -p tsconfig.json --noEmit` 0 错 |
| unit-tests | PASS | `tests 829 / pass 829 / fail 0 / skipped 0`（32 个测试文件；依赖 mock packs 的用例在临时目录自建，干净树上也全跑） |
| ci-assert | PASS | 10 项静态断言全 ok（无截断 / 无成本上限 / format 同源 / 无外域 URL / 禁语 / 无网络库 / 规则覆盖 / 契约冻结 / replay-check 独立 / 组件层 0 硬编码色） |
| fixtures | PASS | `fixtures/sample-book.*` + `packs/*.bpkg`（gitignored）重建一致 |
| e2e-smoke | PASS | `doctor → review → audit-review → replay-check → export×4 → learn` 全 exit 0 |
| eval | PASS | 13 项阈值全 PASS（见 §2） |

`eval/gate.ts` 的 eval 步骤带 `--as-of 2026-01-20`：mock 知识包 `builtAt = 2026-01-15`，按 today 跑会按 §5.2 设计降为 risk（**正确行为**），K 组召回就不可测。此口径记入 D-027。

## 1. 编校层（确定性，0 次模型调用）

| 指标 | 目标 | 实测 |
| --- | --- | --- |
| 编校 16 项召回 | 16/16 = 100%（≥95%，固定 16 项允许漏 0） | **16/16 = 100%** |
| 编校误报 | ≤5 条/万字（分母 = 探针字数） | **0.00 条/万字**（0 条 / 33,221 字 / 20 段） |
| 机械层覆盖 | 100% 块扫描 | **235/235 块** |
| 探针 | ≥3 万字，RULES 0 命中 | **20 段 33,221 字，0 命中**（含 hint 在内 0） |

## 2. 评测阈值（`node eval/eval.ts --mock --as-of 2026-01-20`，13/13 PASS）

| # | 阈值 | 目标 | 实测 |
| --- | --- | --- | --- |
| 1 | proofreading-recall | 16/16 = 100% | 16/16 = 100.0% |
| 2 | mechanical-coverage | 100% 块扫描 | 235/235 |
| 3 | proofreading-false-positive | ≤5 条/万字 | 0.00 条/万字 |
| 4 | kb-political-recall | ≥95%（24 项允许漏 1） | 24/24 = 100.0% |
| 5 | kb-affairs-recall | 8/8（仅冒烟） | 8/8 = 100.0% |
| 6 | kb-norms-recall | ≥85%（20 项允许漏 1） | 20/20 = 100.0% |
| 7 | longtail-a-plus-gain | A+ 相对 A ≥10pt 且 McNemar 精确 p<0.05（双侧） | A 6/60 → A+ 60/60，+90pt；b=54 c=0，p<0.0001 |
| 8 | review-all-recall | ≥70% | 40/40 = 100.0%（Wilson 95% CI [91.2%, 100.0%]） |
| 9 | review-blocker-critical-recall | 点估计 ≥85% 且 Wilson 下限 ≥70% | 40/40 = 100.0%，CI [91.2%, 100.0%]（n=40） |
| 10 | anchor-pass-rate | 进报告条目锚点 100% | 203/203 = 100% |
| 11 | report-alignment | auditReview ok | 21/21 checks |
| 12 | coverage-coveredBy | coveredBy ≥4 的比例 ≥99% | 100.0%（233/233） |
| 13 | offline-no-external | 0 外联 | no-external-url:ok / no-network-in-runtime:ok |

**168 项植入六组**：编校 16 · 长尾 60 · 审读 40 · 涉政/讲话/法规 24 · 时政 8 · 规范/纪年/地名 20（`eval/planted-book/expected.json`，8 章 235 块）。
审读 40 项的 `suggestedSeverity` 全部为 BLOCKER/CRITICAL（8 BLOCKER + 32 CRITICAL），对应 §9.3「审读层 BLOCKER+CRITICAL 召回（植入 40 项，n=40 时 ≥34/40 才过）」。

## 3. 三臂口径（§9.3，候选层计数）

| 臂 | 含义 | 长尾组命中 | 调用数（样书 N=12,W=12） |
| --- | --- | --- | --- |
| A | 只 L1 确定性层 + K 包 | 6/60（10.0%） | 0 |
| A+ | A + PROOF_BOOK | 60/60（100.0%） | W = 12 |
| B | 全量 | —（评测用 B 跑审读组 40 项） | 3N + 7W + 12 = **132** |

- McNemar 精确检验：b=54、c=0 → p(单侧)<0.0001、p(双侧)<0.0001（门槛用双侧）。
- 调用账：`(2N+1) + 7W + N + 11 = 3N + 7W + 12`；`CALL_BUDGET.hardCap = 492`（1.5×）。
- **S5 章级归并已实现**（`src/agents/merge.ts`，D-040）：每章 1 次 MERGE。样书 12 章 12 窗 = 132；**方案基准 12 章 40 窗 = 25 + 280 + 12 + 11 = 328，与 §3 完全一致**。
- 触顶（cap）：按批次粒度停止（一个窗口的 7 次调用为一个原子批），`baseCalls` 可略超 `hardCap`；`hitCap=true`，`audit.json` 的 `unfinishedChannels` / `unfinishedWindows` 与报告 §12.3 逐项披露（D-026，实测 cap=30 → baseCalls=32，reviewedWindows 1/12，9 通道全列为未完成）。

## 4. 确定性 / 可重放 / 只读约束

| 项 | 证据 |
| --- | --- |
| 两次独立 review 逐字节相同 | review.json / review.effective.json / disagreement.json / report.md sha256 相同（rev-b3 实测） |
| 有效视图 ≡ 快照（无动作时） | `eval/replay-check.ts` ok，effectiveSha256 一致 |
| `review.json` 只读 | 全仓仅 `run-review.ts` 写；viewer / format 前后 sha256 校验，被改则报错 |
| `actions.jsonl` 唯一用户写入口 | viewer `/api/action` 干跑 → appendAction → 全量重放 → 复核 sha256（D-024） |
| 未确认 B 类不进 changes | `fix` 输出 skipped.jsonl + unconfirmed-list.md；`requireAllConfirmed` 先判后写 |
| 未确认 `rule_k` 0 条被系统替换 | `fix` 只执行 A 类（`actionPolicy=auto`）+ 已确认 B 类 |
| 格式支线默认关闭 | 无 `--request` → `FORMAT_DEFAULT_OFF` 退出 1，不写任何文件 |
| format 幂等 | 以第一次输出为输入重跑同 request → applied 0、changes 不新增 |
| format 回滚 | 只作废输出 + changes 标 `revertedAt`；链式只允许逆序（`FORMAT_ROLLBACK_ORDER`） |
| 审计 | `audit-review` 21/21；`audit-fix` 11/11 |

## 5. 端到端冒烟（lead 实测，mock 端点）

| 场景 | 结果 |
| --- | --- |
| `cli doctor` | ok，runtime.json 生成 |
| `cli review fixtures/sample-book.md` arm B | exit 0，120 次调用，35 条批注，audit ok |
| `cli review fixtures/sample-planted.md` arm A | exit 0，26 条批注 |
| `cli audit-review` | 21/21 checks ok |
| `cli fix --mode errata`（sample-planted） | applied 21 / skipped 3（未确认），勘误表 xlsx 生成，audit-fix 11/11 |
| `cli format plan/apply/rollback/draft` | plan 16 项（含 dedup 4）；apply 3 条 → 勘误表 xlsx（非 docx 输入自动降级，见 D-030）；rollback → reverted 1 + `.reverted`；list-rules 13 条 |
| `cli serve` + HTTP | `GET /` 200（7 处 `<mark>`）；`GET /api/state` actions 0；`POST /api/action {seen}` → seq 1 写入 actions.jsonl |
| `cli export` × 4 | review_letter / author_list / author_report / errata 全 ok |
| `cli learn` | ok（无 llm 降级） |
| `cli pack verify/install/list` | ok |
| `eval/replay-check.ts` | ok |

## 6. 未验证 / 已知局限（如实披露）

1. **真实 dsapi 未接入**：全部在 `tools/mock-dsapi.ts`；`--base-url` / `--model` / `--api-key` 需用户提供。`finish_reason==='length'` 续写、json 模式 400 回退等真实端点分支未在生产环境触发。
2. **30 万字规模未实测**：窗口/覆盖/预算是 2.5 万字样书 + 168 项植入书稿（约 2 万字）；40k 单章 / 20k 单块 / 8000 窗的切分与裁剪用合成大输入测过，但未跑真书。
3. **S5 章级归并未实现**（见 §3）。
4. **知识包是开发期小样**：`tools/build-mock-packs.ts` 生成 5 个 `.bpkg`（M-K1 30 条 / M-K2 15 条 / M-K2N 2 事件 / M-K3 2 部法 / M-K4 4 条），`packs/` gitignored；M-K2 五类名录 3,150 条、M-K3 法规全量属数据工程（B2D），未纳入本仓。
5. **M-K2N / 知识包日期**：builtAt = 2026-01-15；按 today（2026-12-18）评审时已 `stale` → 涉政结论降 risk（设计行为）。故 eval 用 `--as-of 2026-01-20`。
6. **`format` 的 `edition` 参数仅记录**（R-REF-GBT7714 未消费）。
7. **评测为 mock 回放**：长尾/审读组的 100 个候选来自 `eval/fixtures/mock-candidates.json`（确定性回放），故召回 100% 是「管线连通性 + 阈值口径」验证，不代表真实模型能力；真实召回需真 dsapi + 真书稿（§11）。
8. **`n<30` 组只作冒烟**：时政组 8 项、规范组 20 项、试读 BC 子集（现 n=40）——按 §9.3 口径标注。
9. 生成器 `tools/make-eval-fixtures.ts` 由 lead 编写（原 B6-01 工程师任务因网关 429 中断）；`tools/make-fixtures.ts` 保持原样（原 6 个 fixtures 字节不变）。

## 7. 借鉴 MIT 仓库 `lcviovoiv-bot/deepreview` 的落地项（2026-12-18）

来源：本地 `gh` 克隆 `lcviovoiv-bot/deepreview`（MIT；内容为对 Google `research.google/deepreview` 的四层黑盒解剖
+ 一个中文产品层）。**只借逻辑与视觉语言，不搬品牌资产、不引第三方依赖、不碰联网**（该仓 LICENSE 明确排除
Google 的产品文案 / UI 串 / JS 产物）。逐项决策见 `docs/DECISIONS.md` D-033 / D-034 / D-035。

| # | 借鉴内容 | 本仓落地 | 验证 |
| --- | --- | --- | --- |
| 1 | `LOCAL-ESTIMATE-DESIGN` §1.5 的 token 系数（CJK 1.0 / Latin 3.0，均为上界）+「单一系数对中文低估 1.6 倍」的缺陷分析 | `src/config/tokens.ts`；`runReview` 落 `runtime.json.tokenEstimate`，单窗预算超 `contextWindow` 时告警（**只披露不阻断**） | `tests/tokens.test.ts`（6 例）；实测 contextWindow=8192 → 告警、32768 → 不告警 |
| 2 | `boundingBoxesOf` 教训：真实数据里键会缺，直接解构打崩整页 | `viewer/state.workLoc` 返回 `null` 不抛错；未定位条目不标黄但卡片仍在、顶部披露条数 | `tests/viewer-render.test.ts`（7 种畸形 location 变体全部不崩页） |
| 3 | `UI-GOOGLE-STYLE-DESIGN` §3–§6 的 Material 3 token + WCAG 对比度复核表；`severity.css` 的形状 | `src/report/tokens.ts` 为唯一来源，report HTML 与 viewer 共用；严重度**三重编码**（色 + 形状 + 标签） | `tests/report-tokens.test.ts`（9 例）；`ci-assert` 新增 `no-hardcoded-colors`（组件层 0 处，负例已验证会 FAIL） |
| 4 | `coverageStatement` 的措辞铁律：「未产生批注」≠「未审阅」≠「无问题」 | `insufficientSegmentsOf` 连续「覆盖不充分」区段 + 报告 §12.1 明写「覆盖次数不足，不等于未审阅、也不等于无问题」 | `tests/coverage-segments.test.ts`（4 例，含反向断言） |
| 5 | `AUTH_HOLD`：上游凭证失效时 LRO 仍在跑，判失败会让用户白丢一次长审阅 | `LlmClient` 401/403 → `LLM_AUTH`（不重试、粘性短路）；`run-review` 立刻停止新增调用并披露未完成窗口 / 通道，可 `--resume` 续跑 | `tests/auth-abort.test.ts`（5 例）；实测注入「第 4 次起 401」→ baseCalls 4（全量 120）、12 窗 + 9 通道全记未完成 |
| 6 | `CitationReport.fieldComparisons`（`{fieldKey, match, detail}[]` 逐字段比对） | `src/agents/ref-compare.ts`：同一题录的**程序解析 vs PARSE_REF 模型抽取**逐字段比对；只补空不覆盖、冲突不改写；`ref_llm` → B 类 confirm | `tests/ref-compare.test.ts`（7 例）；实测 2 条题录（1 脏 1 净）→ parseRefCalls 1、baseCalls 仍 = 2N+7W+12 |

**未采纳**（并记录理由）：支付 / 配额 / 定价 / 同意书（与本项目无关）；`CitationReport` 的联网核查 `groundingUrls` /
`searchVerdict`（本项目离线）；NestJS + React + PostgreSQL 技术栈（本项目零运行时依赖）；Google 品牌资产
（`Google Sans` / 商标 / 页脚署名）；**语言指令设计**（`review-prompt.ts` 的 `LANGUAGE_INSTRUCTION` +
`USER_PROMPT_SEPARATOR` 与 REPORT-LANGUAGE-DESIGN §5.3 的 E-1/E-2/E-3）——本仓 13 个模板的「quote 必须**逐字**来自正文」
比「不翻译」更强，且 `run-review` 不向模型传任何用户自定义指令（无被带偏的入口），见 D-036。

### 7.1 deepreview 借鉴 6 项的独立验收（rev-dr FAIL → 修复 → rev-dr2 PASS）

首轮独立验收判定 **FAIL**（1 条阻断 + 9 条非阻断），已在 `92867bf` 全部修复并补回归测试，决策见 D-037：

| 编号 | 严重度 | 缺陷 | 修复 |
| --- | --- | --- | --- |
| D-1 | **阻断** | S4 窗口**中途**凭证失效 → 该窗口被落检查点、`--resume` 永不再跑、报告声称已评审 12/12 | `verifier`/`proof`/`channels`/`cards` 对 `isAuthError` 原样上抛；S4/S6 捕获 auth 后**不落检查点、不写 `window-results`**；未完成窗口按「本次真正评审完成」统计；§12.3 写明「凭证失效中止」+ `--resume`。实测：第 40 次起 401 → 7 窗完成 / 5 窗未完成 / 无 partial 残留 / 账实相符 41=41；续跑后 12/12 |
| D-2 | 中 | 调用账把「未发出」的请求也计入（真实 40 次 HTTP，账上 46+7） | 改按 `llm.stats.calls` 增量（真实 HTTP）计；`parseRefCalls` 同理，auth 短路后停止逐条循环 |
| D-3 | 中 | `review` 覆盖 `runtime.json` 顶层 `contextWindow`，同 outDir 第二次运行丢失 token 告警 | 顶层写回本次实际用于预检的值。实测两次运行均 `topCW=8192 / fits=false / warn=1` |
| D-4 | 中 | 防御式取值只覆盖纯函数，服务路径仍崩（`createViewerServer` 起不来 / 正常编辑被坏条目连累） | `store/effective.ts` 新增 `pickWorkLoc`（空占位）+ `applyOffsets` 不写非法偏移；`viewer/server.ts` 的 `workLocOf` 返回 `null` 且坏条目不参与 `offsetsAfter` 重算。实测 7 种畸形：全部 200、坏条目写空占位 |
| D-5 | 中 | `no-hardcoded-colors` 漏现代色彩函数与具名色 | 扩到 `oklch`/`oklab`/`lab`/`lch`/`hwb`/`color-mix`/`color` + CSS 属性位置的具名色（`transparent`/`currentcolor` 关键字豁免）。5 种形态逐一负例验证全部拦下；回归测试非空转已验证（破坏守卫 → 测试失败） |
| D-6 | 中 | 路线图表「级别 / 判定」列（32 行）没有三重编码 | 表头匹配改为 `/级别/`，只给「级别」那一半套徽标。实测真实报告该列 10 个徽标、「判定」文本保留 |
| D-7 | 中 | 区段注脚对「未覆盖」块说「已纳入切片」（自相矛盾） | 按 `uncovered` 拆分措辞：含未覆盖块时明写「N 块从未进入任何审读窗口」。实测 50 块未覆盖 → 注脚写 50 |
| D-8 | 中 | `raw` 被空白归一化的题录：模型字段进了数据却没有确认卡 | 锚点改为「原区间归一化后等于 `raw`」或块内 `indexOf(raw)`；`old` 用块原文 |
| D-9 | 轻 | `compareRefFields` 对非字符串 llm 值当空 | 数字按字符串比对（与 `parse-ref.ts` 的 `s()` 同口径） |
| D-10 | 轻 | `tokens.ts` 头注释说「供 doctor 预检与报告披露」但实际未接 | 注释改为如实列出实际消费点 |

**rev-dr2 复验：PASS**（10 条核心均成立）。复验另留 4 条残留，已在 `6415150` 全部修复（D-039）：

| 编号 | 严重度 | 残留 | 修复 |
| --- | --- | --- | --- |
| R-1 | 中 | 同 outDir **不带 `--resume`** 重跑并中途失效 → 未完成统计被上次遗留的 `window-results/` 骗过（报「已评审 12/12」而本次只跑 2 窗） | 未完成窗口**只按 `windowKeysReviewed`（本次真正评审完成）**判定，删掉目录兜底。实测第二次 `reviewed=2 / unfinishedW=10` |
| R-2 | 中 | S2 中止时 `spendReal(0)` 把 S3 的 PARSE_REF HTTP 也算进 `baseCalls`（违反「PARSE_REF 另计」） | 改用 **S2 起点快照**作基准。实测 `realHttp=5 / parseRefCalls=3 / baseCalls=2` |
| R-3 | 轻 | 正常路径的 client 透明重试在账上不可见（注入 2 次 503 → 真实 122 / 账上 120） | `audit.json` 另记 `realHttpCalls` / `realHttpRetries`；`baseCalls` 保持 `2N+7W+12` 口径，两者并存 |
| R-4 | 轻 | 区段全部为未覆盖块时仍写「其余为覆盖次数不足」（其余为 0） | 加「全部从未进入任何审读窗口」分支 |

### 7.2 S5 章级归并的独立验收（rev-s5b，PASS）

首轮 rev-s5 因 429 中断无结论；rev-s5b 重派后 **PASS**（无阻断级缺陷），留 2 条 MAJOR + 7 条 MINOR，
已在 `docs/DECISIONS.md` D-043 全部处理（2 条 MAJOR 修复 + 回归测试，7 条 MINOR 修 1 条、其余记为已知边界）：

| 编号 | 严重度 | 缺陷 | 处理 |
| --- | --- | --- | --- |
| R-1 | MAJOR | `--resume` 时**命中检查点**的章被误报为「未完成章级归并」（`loadChapter` 命中未从 `s5Pending` 删除） | 修复 + 回归测试。实测续跑后 `unfinishedMerge=[]`、§12.3 显示「无」 |
| R-2 | MAJOR | S5 凭证失效路径调用账**重复计**（`spendReal` 与段末 `spend` 各记一次，`baseCalls=117` vs `realHttp=113`） | 修复（`s5Accounted` 标记）+ 回归测试。实测 `113 === 113`、续跑 `9 === 9` |
| R-3 | MINOR | `merge.ts` 头注释仍是 D-042 之前的口径（与 D-042 矛盾） | 已改写 |
| R-4 | MINOR | S5 台账增量的 `kind` 恒为 `mechanical`，方案 §6 S5 要求的 `mechanical / interpretive 分列` 在 S5 路径上没有 interpretive | 记为已知偏差（归并产物不带 kind 标注，强造会污染跨章比对分列语义） |
| R-5 | MINOR | 方案 §6 S5 写了「回写章卡」，实现未碰 `cards/` | 记为已知省略（章卡由 S2 产出、S5 只读不改；改章卡会牵动 S4/S6 上下文与检查点失效） |
| R-6 | MINOR | D-042 只覆盖路数：merge 的 `evidence` 仍参与 `clusterHasReproducibleEvidence`、其 `suggestedSeverity` 仍参与 `strongestClaim` | 记为已知边界（merge 的 evidence 是对 S4 已有证据的引用，回定位闸门保证 quote 逐字来自原文） |
| R-7 | 观察 | S5 可产出 S4 没有的新候选（merge-only 簇 `passes:0 / advice`） | 记为已知语义偏差（不违红线 1，`suggestedEdit` 已剥） |
| R-8 | MINOR | 「本章无窗口 → 不发 S5」判据用**计划窗口**而非**已评审窗口** | 记为已知边界（当前 S4 只整体 break，不会误发；若将来支持单窗跳过需改传 `windowKeysReviewed`） |
| R-9 | 轻微 | 无窗口的章仍落 `chapter-review/<id>.json`（`calls:0 / windows:[]`）；arm A 留空目录 | 记为观察项（§12.3 有披露） |

**rev-s5b 独立复现的关键结论**：D-042 门槛**没有被放宽**（3 路真独立 S4 仍 `error / multi_pass / passes:3`；merge-only 簇 `passes:0`；2 路 S4 + 2 路 merge 仍 `passes:2`）；
S5 无红线级越界（不会把没跑 S5 的章报成已完成——401 / 触顶 / 本章无窗口三种情况都进 `unfinishedMergeChapters` 并在 §12.3 披露；
不会绕过 B 类确认闸门——注入的替换文本在全部 5 个产物里 0 次出现、`actionPolicy=advice`）。
### 7.3 B0-01 LLM 层的补充验收（rev-b0-01c，PASS）

Team 任务板 task-14（`[REVIEW B0-01]`）此前一直 pending，本轮派 rev-b0-01c 验收 → **PASS**（69 + 15 项断言全过）。
B0-01 早在 `aa6ecb8` 实现并经三轮验收，但此后 `src/llm/client.ts` 被 **D-034** 改过（401/403 → `LLM_AUTH` 不重试 + 粘性 + 鸭子类型），
而 `tests/llm.test.ts` 的 74 个用例里**零个 auth 相关**——llm 层门禁单独跑时看不到 auth 覆盖。

**独立复现的关键结论**：401/403 → `LLM_AUTH`、`hits=1 / calls=1 / retries=0`（maxRetries=2 也不重试）；粘性后 `hits=0`；
400/404 → `LLM_HTTP` 且 `authFailed=false`、500 → 照常重试 2 次；`isAuthError` 鸭子类型（纯对象 / null 原型对象认）；
503 → 401 序列只发 2 次；并发 3 请求（1 个 401、2 个 200）已发出的不被误杀；`chatJson` 不重跑（reruns=0）；
B0-01 原契约（URL 白名单 0 请求、400 降级粘性、JSON 修复、length 续写去重、3xx 不跟随、重试、stats 并发、doctor 不抛）全部逐条通过。

处理（D-044）：

| 编号 | 严重度 | 缺陷 | 处理 |
| --- | --- | --- | --- |
| 1 | 低 | `stats.calls++` 在 `fetchImpl` **之前**递增 → 连接被拒 / DNS 失败（根本没发出 HTTP）也记 1 次，`audit.json.realHttpCalls` 虚高 | 修三态记账：拿到 Response → `calls++`；超时 → `calls++`（已发出）；网络错误 → 不计 calls 记 `failed++`。`LlmStats` 加 `failed`、`audit.json` 加 `realHttpFailed`；2 个既有测试按新语义更新 |
| 2 | 低 | `guardUrl` 只比 host 不比协议（`http://h.test` 时 `https://h.test/...` 放行） | 记为已知边界（契约原文只要求「http(s) 且主机一致」，不算违约；同主机协议升降级不构成外联风险） |
| 3 | 观察 | `authFailed` 无复位 API（注入 `o.llm` 复用同一实例时一次 403 让整轮永久失效） | 记为已知边界（D-034 设计取舍；`cli.ts` / `run-review` 每轮 `new LlmClient`，`--resume` 不受影响） |

**补的测试**：`tests/llm-auth.test.ts`（8 例，把 auth 覆盖补到 llm 层）：401/403 不重试 + 粘性、400/404/500/429 不误判、
鸭子类型、503→401 序列、并发不误杀、`chatJson` 不重跑、D-044 记账口径、3xx 不跟随。

### 7.4 D-042 / D-032 改动的独立验收（rev-b4-recheck3，PASS）

rev-b4-recheck / rev-b4-recheck2 分别因 429 / 401 中断无结论；rev-b4-recheck3 重派后 **PASS**（无阻断级缺陷），
提出 2 条中等 + 3 条低缺陷，已在 `eaeee3e` 全部修复并补回归测试（D-047）：

| 编号 | 严重度 | 缺陷 | 修复 |
| --- | --- | --- | --- |
| 1 | 中 | 再陈述（merge）候选仍参与 `clusterHasReproducibleEvidence` 与 `strongestClaim`——merge 的 `evidence` 是模型自由文本，`REPRODUCIBLE_RE` 会把「原文」「见第 N 章」判为可复现证据，回定位闸门只校验 `quote` | `arbitrate` 新增 `independentModels` / `judged`；`reproducible` / `claimedSevere` / `sorted` / `primary` / `strongestClaim` 全改取 `judged`；`pathsYes` 与 `evidence` 展示仍保留 merge。实测 5 组：3 独立无证据 + 带证据 merge → `suspected/MAJOR/single_pass`；merge 自由文本含「原文」→ 不触发兜底正则；3 独立 MAJOR + merge CRITICAL → `error/MAJOR`；3 独立 CRITICAL → 仍 `error/CRITICAL/multi_pass`（**门槛没被放宽**） |
| 2 | 中 | **文本框内层段落**（`w:txbxContent` 里的 `w:p`）未受保护——有自己的 `w:t`，D-046 的「宿主段文本为空」判据挡不住；实测 `applied=1`、成稿 `txbxContent` 内出现 `<w:ins`；viewer 对 `excluded:'textbox'` 块同样 `contenteditable`、export-from-actions 不过滤 excluded，链路可达 | `Para` 加 `inTextbox`（`hasAncestorLocal(els, i, -1, ['txbxContent'])`）；段落定位后 `inTextbox` → `unprocessed`（reason「文本框（w:txbxContent 内层段落）」） |
| 3 | 低 | `w:del`（标准构造内含 `w:delText`）进 `problems`（`ok:false`）而非 `unprocessed`——`delText` 不进段落文本，落在被删区间上的改动 `old` 永远匹配不上，会让含他人删除修订的原稿整批导出失败 | `Para` 加 `hasDeletion`（段内扫 `delText` / `del`）；`old` 不匹配且该段 `hasDeletion` → 归 `unprocessed` |
| 4 | 低 | 客户端自带 `offsetsAfter` 被直接采信（可把无关条目置 `null` → 被标 stale，或写任意偏移落盘） | `/api/edit` **始终服务端重算**、忽略客户端值（UI 一直传该字段，原「补算」分支在正常路径下本就是死代码） |
| 5 | 低 | `after` 偏移未与插入位置绑定——`after.text` 在改后块里可能出现在别处（重复文本），只校验 slice 会放行把锚点记到未改动文本 | 加判据 `after.charStart === before.charStart && after.charEnd === before.charStart + after.text.length`，否则 `EDIT_MISMATCH`。实测：恶意 `offsetsAfter` 被覆盖（无关条目保持 `open`、被改条目 work 落回落点）；after 偏移 0..2 → `400 EDIT_MISMATCH`、0 行落盘 |

**观察项（未修，记为已知边界）**：merge-only 簇 `passes:0` 仍产出 `suspected/MAJOR/single_pass`；锁定内容控件 `w:sdt`（`w:lock sdtContentLocked`）、
`mc:AlternateContent`、`w:hyperlink`、`w:smartTag` 内文本照常写入（方案 §8 未列这些容器）。

### 7.5 B1-02 台账抽取的第四轮复验（rev-b1-02f，PASS）

Team 任务板 task-30（`[RE-REVIEW#4 B1-02]`）此前 `in_progress` 且 owner 已 inactive、无结论；
rev-b1-02e 因 429 中断后，rev-b1-02f 重派 → **PASS**（40 用例 + 门禁全绿），提出 2 条 Major，已在 D-048 处理：

| 编号 | 严重度 | 缺陷 | 处理 |
| --- | --- | --- | --- |
| 2 | Major | MODIFIER 剥不动时「修饰词+非机构词」被当 org（单字后缀过宽 + `ORG_SRC` `{1,16}` 放宽；`该` 开头作废检查在剥离之后才执行）——`著名全部` / `知名局部` / `著名外部` / `著名本系` / `知名该社` / `著名总部` / `著名支部` | 新增 `CONNECTOR_PREFIX_RE`（TIME + MODIFIER 连接词）：剥离后仍以连接词开头 → org 作废、退回纯职称。实测 7 个假阳性全部作废，5 个反例仍正确剥离 |
| 1 | Major（部分修） | 2 字名遇多字动词造出假人名——正则把动词**拆开**匹配（`陈出`+`任` / `赵现担`+`任` / `周受聘`+`担任`），`rawVerb.length` 判据不成立 | 按「可证明是动词片段」收敛：① person 尾部本身是完整任职动词（`受聘`）→ 作废；② 2 字名末字 + verb 拼出**多字**动词（`受聘为`/`获聘为`/`被聘为`）→ 作废。实测 `周受聘担任…`/`周受聘为…`/`吴获聘为…`/`郑被聘为…` 全部不抽 |
| 1 | **已知边界（未修）** | `陈出` / `王兼` / `赵现` 仍会被当人名 | `李现`+`任`（拼成 `现任`，**D-016 明确要求保留的真名**）与 `陈出`+`任`（拼成 `出任`，假人名）结构完全相同，不引入人名用字词典无法区分；误杀已确认真名与造假人名代价相当 → 保留 D-016 口径。回归测试同时断言「真名不被误杀」与「假人名仍会抽出」（不假装已修） |
| — | Minor（未修） | 1 字真名（`王任复旦大学校长`）、`现为`/`当选` 等谓词不在模式动词集 → 漏抽 | 记录（漏抽不产生假数据） |

**rev-b1-02f 独立复现的关键结论**：R1 动词回拨（3 字回拨 / 2 字不回拨）、R2 MODIFIER 剥离、R3 分桶与 `noCrossChapter` 持久化（`saveLedger`→`loadLedger` 往返后 `noCrossChapter: true` 原样保留、跨章不一致数不变）全部符合 D-016。


---

## 8. v2.0 验收（2026-12-24，D-058~D-068）

> 权威方案：`docs/plan/bookreview_v2_upgrade_plan.md`（2026-12-21 版）。全部 13 BLOCKER + 15 MAJOR（AUDIT-SPEC-v2.0）+ 16 P0/P1 深层 Bug（D-059）已清零；
> 本节点记录 **Phase 1 四条验收线 + Phase 2 生产门禁 + 工作台/UI 与 Windows 兼容** 的实测。

### 8.1 一键门禁（`node eval/gate.ts` → exit 0，全部 10 步 PASS）

| 步骤 | 实测 |
| --- | --- |
| typecheck | 0 错 |
| unit-tests | **1157 pass / 0 fail** |
| ci-assert | 15 项全 ok（no-truncation / no-cost-cap / format-same-source / no-external-url / no-forbidden-in-report / no-network-in-runtime / rules-have-tests / contracts-frozen / no-hardcoded-colors / replay-check-independent / artifact-no-orphan / etype-coverage / spec-registry-consistency / etype-samples / waiver-not-expired） |
| fixtures | fixtures + mock packs 幂等重建 |
| e2e-smoke | doctor + review + audit-review + replay-check + export×4 + learn 全通过 |
| eval | 14 项阈值全 PASS（`eval/eval.ts --mock --as-of 2026-01-20` → `EVAL ok=true`） |
| adversarial | **0 条误报 / 67,501 字 = 0.000 条/万字**（门槛 ≤0.8） |
| latechapter | **16/16 = 100.0%**（门槛 ≥85%）；直读诊断 100.0% |
| perf | **6 轮 / 92 次 → 压降 93.5%**（门槛 ≥75%）｜KV-Cache **84.1%**（门槛 ≥80%） |
| offline-no-external | no-external-url:ok no-network-in-runtime:ok |

### 8.2 Phase 1 四条验收线（§3.9）

| 验收线 | 门槛 | 实测 | 状态 |
| --- | --- | --- | --- |
| 30 万字耗时压降 | ≥75% | **93.5%**（planted-book 92 calls → 6 rounds）／ 30 万字 **98.2%**（`eval/scale.ts`：309,544 字 / 12 章 / 40 窗 / 328 calls / 6 rounds） | ✅ |
| KV-Cache 命中 | ≥80% | **84.1%**（`LlmClient.prefixCache.reuseRatio`，planted-book arm B 92 次；改前 69.3% → static-first prompt split） | ✅ |
| S6 后半段跨章矛盾检出 | ≥85% | **16/16 = 100%**（`eval/latechapter.ts` 默认 32k 微摘要模式；Wilson 95% CI [80.6%,100%]） | ✅ |
| Tier-1 对抗误报 | ≤0.8 条/万字 | **0.000**（67,501 字 / 12 类）｜Tier-2 真模型：已用 DeepSeek `deepseek-chat` 实测（`retryCalls:0`、audit-review 21/21 PASS） | ✅/部分 |

### 8.3 Phase 2 生产门禁（`node eval/gate.ts --prod --packs packs-prod`）

- `prod-profile` **PASS**：4 个已装包（`packs-prod/`，`tools/kb-ingest/` 真实灌库，零合成条目）—— M-K1 76,604 条 / M-K3 45,170 部 / M-K4 20 项 均达首版底线；**M-K2 153 条 < 3,150 底线 → 凭 W-004 豁免放过并如实披露**（待 `tools/news-studio.ts` A/B 双签补齐）。
- 不带 `--packs` 的 `--prod` 仍 **FAIL**（`packs/` 默认是 dev-mock；按设计不放宽），并给可操作提示。
- `assertProdProfile` / `checkPackBaselines` 底线守卫**一字未改**。

### 8.4 单编辑两栏工作台 + UI 重设计 + Windows 兼容（D-061）

- 设计系统：ui-ux-pro-max skill（MIT，本地 BM25）→ Swiss Modernism 2.0 / App Shell；`WORKBENCH_TOKENS_CSS`（`--wb-*`，浅/深双套）。
- 手机版 ≤640px：审校页**上半原稿、下半结果**（`#leftManuscriptPane{order:1}` / `#rightCardsPane{order:2}`）+ `scrollIntoViewMobile` 逐条对齐 + `syncActiveOnScroll` 滚动同步；`serve --host 0.0.0.0` 打印内网地址（`lanUrls`）。
- 「点击修改 → 书稿同步」：`revisedView(state)` → `{text, anchors}`；实测 adopt 后 `revisedView.text['ch01.b002']` 立即变为改后文字、anchor `{blockId,start:11,end:18}`。
- Windows：`isMainModule`（pathToFileURL+realpath 归一化，修盘符大小写致脚本静默不执行）；`cmpStr` 替 22 处 `localeCompare`；`REPO_ROOT` 锚点；`rmSync` 重试；`.gitattributes` 强制 LF；`tests/viewer-mobile-sync.test.ts` 10 条。

### 8.5 性能（D-062 / D-064 / D-066）

| 项 | 改前 | 改后 |
| --- | --- | --- |
| 调用轮数（planted-book） | 68 轮 / 26.1% | **6 轮 / 93.5%**（DAG 并发 S2/S4/S5/S6，并发度 6，maxInflight 24） |
| 30 万字带 K 包 `buildChapterAffairs` | 340 s | **2.01 s**（倒排索引，169×；JSON 逐字节不变） |
| 30 万字带包整本 arm B | 386 s（6.4 分钟） | ~17.4 s（`eval/scale.ts --packs`） |
| planted-book `buildChapterAffairs` | 15.6 s | **1.5 s** |
| `/usr/bin/time` gate 全流程 | ~10 分钟 | ~90 秒（unit 39 s / latechapter 16 s / perf 4 s） |

### 8.6 仍存在的已知缺口（如实）

见 `docs/STATUS.md`「已知缺口」：知识包 M-K2 五类名录待双签补齐（W-004）、M-K2N mock 包 builtAt 陈旧、
评测以 mock 回放为主（真模型已冒烟但未做全量黄金集）、真实 dsapi 需用户提供端点、PARSE_REF 只补空、视觉 token 借鉴 MIT 仓库（未搬品牌资产）。
