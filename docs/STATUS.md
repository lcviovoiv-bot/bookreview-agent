# bookreview · 进度看板（lead 维护）

> 状态：`TODO` → `DOING`（已派单）→ `REVIEW`（工程师完成，审查员在验）→ `DONE`（审查员 PASS）→ `FIX`（FAIL 退回修）
> 唯一任务状态源是共享 Team 任务板；本表是人读快照。门禁：`node eval/gate.ts`。

## 批次进度

| 批次 | 状态 | 备注 |
| --- | --- | --- |
| DSH 配置 bundle `@local/dsh-bookreview-team` | DONE | 3 预设 + teams 默认开 + 并发 12；已装入 desktop profile |
| 契约 / 手册 / WBS / contracts.ts / util | DONE | AGENTS.md、CONTRACTS.md、WBS.md、DECISIONS D-001…D-025 |
| B0 底座（LLM / doc / mock-dsapi / 夹具 / 结构） | DONE | 全部经审查员多轮对抗验收（llm 4 轮、doc 3 轮、structure 2 轮） |
| B1 账本与存储 | DONE | store 2 轮、ledger/claims 4 轮验收 |
| B2 确定性层 + packs | DONE | rules 6 轮、checkers 2 轮、kb 2 轮、pack 2 轮验收 |
| B3 LLM 层 | DONE | prompts/windows/context/cards（B3-01）+ verifier/proof/channels/run-review（B3-02） |
| B4 裁决 + 报告 + 终检 | DONE | fuse（B4-01）+ report（B4-02）+ audit/replay-check（B4-03） |
| B5 改稿 + 工作台 | DONE | docx-track/errata/fidelity/export-from-actions/feedback/learn/diff-mine + viewer render/server/offsets |
| B5F format | DOING | rules/scan/plan 完成；apply/rollback/draft 测试收尾中 |
| B6 评测 + 门禁 + 交付 | DOING | ci-assert、gate.ts 完成；168 项夹具与 eval.ts/README/ACCEPTANCE 在写 |
| CLI 集成（lead） | DONE | src/cli.ts 全部子命令接线；review 端到端冒烟通过（arm B 120 次调用，audit ok） |

## 门禁现状（lead 实测）

| 门禁 | 结果 |
| --- | --- |
| `node --test tests/*.test.ts` | 690 pass / 0 fail（format-b 收尾后更高） |
| `./node_modules/.bin/tsc -p tsconfig.json --noEmit` | 0 错 |
| `node eval/ci-assert.ts` | ok（8 项静态断言全过） |
| `node src/cli.ts doctor`（mock 端点） | ok，runtime.json 生成 |
| `node src/cli.ts review fixtures/sample-book.md`（mock） | exit 0，35 条批注，audit ok |
| `node src/cli.ts audit-review` | 21/21 checks ok |
| `node eval/replay-check.ts <out>` | ok（独立第二实现重放一致） |

## 已知缺口（如实记录）

1. **S5 章级归并 0 次 LLM 调用**（方案 §3 的 12 次未实现；同锚点合并由 fuse 程序完成）。调用账公式 `2N + 7W + 12`（12 章 12 窗 = 120）已写入 run-review.ts 文件头。
2. **30 万字规模未实测**；窗口/覆盖在 2.5 万字样书上验证。
3. **M-K2N mock 包已过期**（dataAsOf 2026-01-15）→ 涉政结论按设计降为 risk 待核（正确行为，非缺陷）。
4. format 支线的 `edition` 参数仅记录，R-REF-GBT7714 未消费。
5. eval 的 168 项植入与三臂 McNemar 依赖 B6-01/B6-02 落盘。
