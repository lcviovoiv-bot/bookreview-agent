# bookreview · Agent 工作手册

> 本文件由 DSH 的 `agent-instructions` 插件在每次会话开始时自动加载。
> 面向：总控（lead）、工程师（engineer）、审查员（reviewer）三类子代理。所有成员共享同一工作目录与文件系统。
>
> **项目根（2026-12-31 起）：`/Users/flunent/BookReview`**。项目已从默认工作区 `~/Documents/deepseek-harness/default-workspace/bookreview` 迁入此处；默认工作区不再有 bookreview 副本，不要在那里重建。迁移记录见 `docs/MIGRATION-2026-12-31.md`。本工作区另并存放一套 Python 脚手架（`src-python/`、`examples/`、`config/`、`.venv/`），已被 `.gitignore` 忽略，不属于 bookreview-agent 仓库。

## 1. 项目是什么

**bookreview**：面向出版社编辑、本地离线部署（仅对接本地 dsapi 的 OpenAI 兼容端点）的图书审读智能体。
= DeepReview 审读层（4 路独立审读 + 辩论 + 完备性 + 9 条全书通道）× 确定性编校层（规则 / 机械核验 / K 包字面检查 / 引文审计）× 裁决与报告 × 双栏编辑工作台 × 改稿引擎 × 可选的 `format` 格式调整支线。

**唯一权威方案**：`docs/plan/bookreview建设方案_大模型替代版_v1.7.md`（988 行）。其余审查报告是历史，已被 v1.7 吸收，不要按旧报告改方案。用户要求：**按方案把项目做出来，最终交付可正常运行、无报错、验收门禁全过的成果**。

**开发期默认闭门造车即可**（方案 §11「开工零外部输入」）：用 `tools/mock-dsapi.ts` 假端点 + 自造合成样书 + 默认「学术专著 + 国标体例」。不要等真实 dsapi / 真书稿 / 社内规范。

## 2. 方案阅读地图（只读你要用的节，别整本读）

| 你要做什么 | 读 v1.7 的哪一节 |
| --- | --- |
| 目录结构、里程碑 B0–B7、每个阶段的验收表 | §9.1（789–817 行）、§9.2（819–850 行） |
| 每一条验收指标的四列口径 | §9.3（852–884 行） |
| 架构分层 L0–L6、调用预算 328/492、单窗输入预算 | §3（80–157 行） |
| 四个工作包逐模块 + 关键文件 | §4（160–226 行） |
| 知识包 M-K1…M-K5、M-K2N 时政注入、签名/防回滚 | §5（230–291 行） |
| 流水线 S0–S9 每阶段做什么、谁干、产物、失败处理 | §6（295–312 行） |
| `review.json` 契约字段、两层文件（快照 vs 有效视图）、两段式确认、裁决矩阵、硬规则 | §7（316–401 行） |
| 改稿引擎 L6：A/B/C 类、两条导出通道、写回约束 | §8（405–431 行） |
| 双栏工作台 §8A、报告 12 节与 Verdict §8B、格式调整 §8C | 434–783 行（按需读） |
| 风险与对策（遇到设计取舍先看这里） | §10（888–916 行） |
| 输入分层、B6 前要用户给什么 | §11（920–953 行） |

历史文档：`docs/plan/bookreview智能体_整合方案_v1.0.md`（数据契约 §4.1、裁决矩阵 §4.2 的基线，v1.7 §7 是叠加修订）、`bookreview智能体_整合方案_v1.1.md`、`bookreview建设方案_v1.6_审查报告.md`（v1.7 的十二条补丁来源）。**基线 + 修订同时生效时以 v1.7 为准。**

`.dsh/skills/bookreview-plan/SKILL.md` 有一份可加载的同上索引；`grep -n '^#' docs/plan/<file>` 可快速定位标题行号。

## 3. 工具链事实（本机已核实，不要再探测一遍）

- 系统 PATH 里**没有** `node` / `npm` / `bun` / `pnpm` / `tsc`。自带工具链在：
  - Node **v24.22.3**：`$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin/node`（可原生直接运行 `.ts` 文件，**仅限可擦除语法**：`import type`、不用 `enum`/`namespace`/参数属性；相对导入写全 `.ts` 扩展名）。
  - pnpm：`$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/pnpm/bin/pnpm.mjs`（用上面的 node 跑）。
  - python3 带 `python-docx` / `lxml` / `openpyxl` / `pandas` / `pypdf`，可用来**生成测试用 .docx 样书/夹具**（产品运行时代码仍用 TypeScript）。
  - `HOME` 在 bash 工具里可展开；每次调用是全新 shell，命令开头写 `export PATH="$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin:$PATH"`，或直接用绝对路径。
  - 本机是 macOS arm64；外网 npm registry 可达，但**产品运行时零第三方依赖**（只用 Node 内置模块），测试只用 `node:test` + `node:assert`。开发期最多把 `typescript` 装成 devDependency 供 `tsc --noEmit`（若装不上，用 `node --check`/实跑代替，并在 STATUS 记下）。
- Git 可用（`/usr/bin/git`）。仓库已 `git init`，远端无。
- **运行基线定为 Node 24 + TypeScript（可擦除语法）+ 零依赖**，不 fork Bun 版 open-deepreview 的代码，只借鉴其结构；原因见 `docs/DECISIONS.md` D-001。

## 4. 团队成员与分工

| 角色 | 预设 | 能做什么 | 不该做什么 |
| --- | --- | --- | --- |
| 总控 lead | `bookreview-lead` | 建任务、派单、读一切、跑验证、提交、更新状态、最终交付 | 不把整块编码留给自己做（小修小补可以） |
| 工程师 engineer | `bookreview-engineer` | 读写文件、跑命令；**只在任务的 `write_scopes` 内写** | 不改范围外文件（先发消息给 lead）、不问用户 |
| 审查员 reviewer | `bookreview-reviewer` | 只读仓库 + 跑一切验证命令 + 在系统临时目录实验 | **不改仓库源码**；结论必须先 PASS 或 FAIL |

- 派单工具：`subagent`（`name` 规则：小写字母数字连字符，≤32 字符；`agent_preset` 只能取 `bookreview-engineer` / `bookreview-reviewer`）。
- 协作工具：`team_task_create / team_task_list / team_task_get / team_task_update`（共享任务板，唯一任务状态源）、`send_message`、`list_agents`、`wait_agent`、`interrupt_agent`。
- 并行上限 12 个子代理，递归深度 1（子代理不能再派子代理）。**一次消息里并行发多个 `subagent` 调用**；子代理完成会自动通知 lead。
- **共享文件系统，没有锁**：并行任务必须写不相交的目录。`write_scopes` 只是提示，靠人在派单时保证不重叠；同一文件同一时间只能有一个 owner。

## 5. 工作流（每个任务都一样）

1. lead 从 `docs/WBS.md` 取任务 → `team_task_create`（subject 以 `[Bx-NN]` 开头；description 写：目标、必读文件与行号、交付物、验收命令、边界；`write_scopes` 列目录/文件前缀；有前置就 `blocked_by`）。
2. lead 派 engineer：`subagent({name:"eng-b0-01", agent_preset:"bookreview-engineer", description:"...", prompt:"任务 id=task-N；…"})`。同一批可并行派多个。
3. engineer：`team_task_get` → `team_task_update claim` → 实现 → 自测 → `team_task_update complete` → `send_message` 给 lead（改了什么 / 怎么验证 / 遗留风险）。
4. lead 拿到完成通知：看证据（自己跑一遍关键命令、`git diff --stat`），再派 reviewer 子代理（新任务或直接派单，写明验收标准）做**对抗性验收**。
5. reviewer 第一行写 `PASS` 或 `FAIL` + 缺陷清单。FAIL → lead 把缺陷清单 `send_message` 给原工程师（或新派单）修，再复验。**没 PASS 不得标 completed。**
6. lead 每批收口：跑全仓门禁（见 §6）→ `git add -A && git commit` → 更新 `docs/STATUS.md`（状态 / 负责人 / 任务 id / 证据）。

- 等待子代理时：继续做集成、写下一个任务卡、更新状态；**只剩等结果时就结束本轮**（不要 sleep/轮询）。完成通知会以新的一轮唤醒你。
- 子代理失败 / 卡住：`send_message` 问、`interrupt_agent` 停，或重新派单；不要干等。
- 一个任务一个 commit 或一批一个 commit，信息格式 `feat(<模块>): [Bx-NN] 摘要`。

## 6. 门禁命令（lead 每批必跑；项目成型后 `package.json` 提供同名 scripts）

```
export PATH="$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin:$PATH"
node --test tests/*.test.ts             # 全量单元测试，0 失败（Node 24 不接受目录参数）
node src/cli.ts doctor --base-url http://127.0.0.1:PORT/v1 --model mock   # 或 npm script
node src/cli.ts review <样书> --out out/smoke                            # 端到端冒烟，退出码 0、无堆栈
./node_modules/.bin/tsc -p tsconfig.json --noEmit                         # 类型检查 0 错误（或 node tools/typecheck.ts）
node eval/ci-assert.ts                                                   # 静态断言（截断/成本上限/规则同源等）
node eval/replay-check.ts                                                # 有效视图独立重放一致
```

「无报错」的硬定义：以上命令退出码 0；stderr 无 `Error` / `Unhandled` / 堆栈；产物文件全部生成且通过 `audit-review` / `audit-fix` 自检。门禁脚本可随阶段补全，但**只能加严不能放宽**，且写进 STATUS 的「证据」列。

## 7. 红线（方案 §2 / §7 / §8，任何阶段不得违反）

1. 确定性终判（逐字比对、编号、格式、配对）只由程序做；LLM 只出候选。
2. 涉政 / 重要讲话 / 法规 / 辞书类**没有 K 包逐字命中就不下结论**，只进待核清单（`triage: risk`）。
3. `rule_k` 与全部 `actionPolicy=confirm` 条目：未确认前 `triage: suspected`、最高 MAJOR，不得进结论、不得被 `fix` 系统替换。
4. `fix` 只执行 A 类 + 已确认 B 类；编辑手改（`edit`）走人工手改通道，不改 `confirmState`。
5. `format` 支线：默认关闭、只动字符级体例、规则同源复用、必须在 `fix` 之后。
6. 账本 / `audit.json` / 裁决矩阵只由程序生成；词库与知识包只由人审入库。
7. 不覆盖原稿；不联网；报告里不出现「已核实 / 伪造 / 不存在」类断言；`review.json` 只读快照，有效裁决只认 `review.effective.json`。

## 8. 写入范围（ownership map，避免冲突）

| 目录 | 谁拥有 | 说明 |
| --- | --- | --- |
| `src/config/ src/llm/ src/pack/ src/doc/ src/structure/ src/store/` | B0/B1 及后续相应 owner | 底座、模型、解析、锚点、账本、运行目录 |
| `src/mechanical/ lexicon/` | B2 owner | 规则、检查器、K 字面、题录；`format` 复用这里 |
| `src/agents/ src/fuse/ src/report/` | B3/B4 owner | 提示词、通道、裁决、报告 |
| `src/edit/ src/viewer/ src/format/` | B5/B5F owner | 改稿、工作台、格式支线 |
| `tools/ eval/ tests/ fixtures/` | 各阶段 owner 各自新增文件 | 测试夹具按阶段分文件，不要改别人的 |
| `src/cli.ts` | **只有 lead 或指定集成 owner** | 所有子命令在这里会合，串行修改 |
| `docs/STATUS.md docs/DECISIONS.md` | **只有 lead** | 子代理不改，靠消息汇报 |
| `docs/WBS.md` | lead | 派单前可细化，不改编号 |

## 9. 遇到方案没写到的细节

自行按 v1.7 的意图做**最小可行决定**，记一行到 `docs/DECISIONS.md`（编号 `D-0xx`：决定 / 理由 / 影响文件）。禁止因为「不确定用户想要什么」停下来问人（本会话审批与提问都已关闭）。方案写明的口径不得打折。
