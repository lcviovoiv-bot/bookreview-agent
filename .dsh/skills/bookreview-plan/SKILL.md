---
name: bookreview-plan
description: bookreview v1.7 建设方案的阅读地图与硬约束速查。切到"按方案做 bookreview / 查某条验收口径 / 找某节在方案第几行"时加载。
---
# bookreview 方案速查

唯一权威方案：`docs/plan/bookreview建设方案_大模型替代版_v1.7.md`（988 行，正文行号见 AGENTS.md §2 阅读地图）。
基线契约：`docs/plan/bookreview智能体_整合方案_v1.0.md` §4.1（批注对象）、§4.2（裁决矩阵）；v1.7 §7 是它的叠加修订，冲突以 v1.7 为准。
团队契约与冻结接口：`docs/CONTRACTS.md`、`src/contracts.ts`（不得改字段，只可加可选字段）。

加载后用 `grep -n '^#' docs/plan/<file>` 定位标题，再 `read` 指定 offset/limit，不要整本读。

硬约束（违反即验收失败，摘自 v1.7 §2/§7/§8/§8C）：
- 确定性终判只归程序；LLM 只出候选。
- 涉政/讲话/法规/辞书：无 K 包逐字命中不下结论，只进待核（risk）。
- `rule_k` 与全部 `actionPolicy=confirm`：未确认前 suspected、最高 MAJOR，不进结论、不被 fix 执行。
- fix 只执行 A 类 + 已确认 B 类；手改走人工手改通道且不改 confirmState。
- format 默认关闭、只动字符级体例、规则同源复用 mechanical/rules、必须在 fix 之后。
- review.json 只读快照；review.effective.json 是唯一裁决输入；不覆盖原稿；零外联。
