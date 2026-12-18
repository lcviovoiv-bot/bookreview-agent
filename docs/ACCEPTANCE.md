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
| unit-tests | PASS | `tests 730 / pass 730 / fail 0 / skipped 0`（24 个测试文件；依赖 mock packs 的用例在临时目录自建，干净树上也全跑） |
| ci-assert | PASS | 8 项静态断言全 ok（无截断 / 无成本上限 / format 同源 / 无外域 URL / 禁语 / 无网络库 / 规则覆盖 / 契约冻结） |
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
| B | 全量 | —（评测用 B 跑审读组 40 项） | 2N + 7W + 12 = **120** |

- McNemar 精确检验：b=54、c=0 → p(单侧)<0.0001、p(双侧)<0.0001（门槛用双侧）。
- 调用账：`(2N+1) + 7W + 11 = 2N + 7W + 12`；`CALL_BUDGET.hardCap = 492`（1.5×）。
- **已知偏差**：S5 章级归并未实现（方案 §3 的 12 次调用），同锚点合并由 fuse 程序完成 → 实际 120 而非 328（12 章样书）；见 README §5、D-020。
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
