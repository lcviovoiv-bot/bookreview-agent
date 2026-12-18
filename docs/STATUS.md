# bookreview · 进度看板（lead 维护）

> 状态：`TODO` → `DOING`（已派单）→ `REVIEW`（工程师完成，审查员在验）→ `DONE`（审查员 PASS）→ `FIX`（FAIL 退回修）
> 唯一任务状态源是共享 Team 任务板；本表是人读快照。

## 批次进度

| 批次 | 状态 | 备注 |
| --- | --- | --- |
| 配置：DSH bundle `@local/dsh-bookreview-team`（3 预设 + teams 默认开 + 并发 12） | DONE | 已安装到 desktop profile；Config schema 可见三个新预设 |
| 契约：AGENTS.md / CONTRACTS.md / WBS.md / contracts.ts / util/* | DONE | lead |
| B0 底座 | REVIEW | 5 个任务全部交付，5 个审查员在验 |
| B1 账本与存储 | DOING | B1-01 在写；B1-02 交付待验 |
| B2 确定性层 + packs | DOING | B2-01 在写；B2-03 交付待验；B2-02/B2-04 待派 |
| B3 LLM 层 | TODO | |
| B4 裁决 + 报告 + 终检 | TODO | |
| B5 改稿 + 工作台 | TODO | |
| B5F format | TODO | |
| B6 评测 + 门禁 + 交付 | TODO | |

## 任务明细

| 编号 | 任务板 id | 工程师 | 审查员 | 状态 | 证据 |
| --- | --- | --- | --- | --- | --- |
| B0-01 | task-1 → review task-14 | eng-b0-01 | rev-b0-01 | REVIEW | tests/llm.test.ts 37/37；tsc 0；commit aa6ecb8 |
| B0-02 | task-2 → review task-15 | eng-b0-02 | rev-b0-02 | REVIEW | tests/doc.test.ts 25/25；commit 098119b |
| B0-03 | task-3 → review task-13 | eng-b0-03 | rev-b0-03 | REVIEW | tests/mock-dsapi.test.ts 22/22；commit ed7d8ec |
| B0-04 | task-4 | eng-b0-04 | (待派) | REVIEW | tests/fixtures.test.ts 18/18；commit 0ac0341 |
| B0-05 | task-5 → review task-11 | eng-b0-05 | rev-b0-05 | DONE (PASS) | 22/22；发现 D-1..D-5；lead 已修 d415699（D-013） |
| B1-01 | task-6 | eng-b1-01 | | DOING | |
| B1-02 | task-7 → review task-12 | eng-b1-02 | rev-b1-02 | REVIEW | tests/ledger.test.ts 20/20；commit 6605ac2 |
| B2-01 | task-8 | eng-b2-01 | | DOING | |
| B2-02 | task-9 | (待派) | | TODO | 依赖 task-8 types |
| B2-03 | task-10 → review task-16 | eng-b2-03 | rev-b2-03 | REVIEW | tests/pack.test.ts 28/28；mock packs 5 个已生成；commit 0bcf2c7 |
| B2-04 | (待建) | | | TODO | 依赖 task-9/10 |
