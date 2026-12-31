# bookreview 迁移记录：默认工作区 → `/Users/flunent/BookReview`

> 日期：2026-12-31 12:13–12:40（Asia/Shanghai）
> 执行：本会话 lead；目标：把默认工作区里分散的 bookreview 相关内容合并到本工作区，今后只在本工作区开展任务。

## 1. 迁移前的两份内容

| 位置 | 内容 |
| --- | --- |
| `~/Documents/deepseek-harness/default-workspace/bookreview` | 主要项目：bookreview-agent（TypeScript，Node ≥24，零运行时依赖）——v2.2 穷尽审读 + D-111 语义探针的在建状态 |
| `~/BookReview` | 早期 Python 脚手架（Gemini 4 多模型分层编排：`config/models.yaml`、`src/bookreview_agent/{config,orchestrator}.py`、`examples/demo_pipeline.py`、`.venv/`、`uv.lock`、`pyproject.toml`）|

## 2. 迁移做什么

1. **整体移动**（`mv`，保留 `.git` / `node_modules` / `packs*` / `out` / `data-cache` / `.env.local` 等全部隐藏与忽略文件）：
   `default-workspace/bookreview/*` → `~/BookReview/`
2. **解决 3 个同名冲突**（Python 脚手架让位，不改名 JS 仓库）：
   - `README.md` → `README.python-scaffold.md`
   - `src/` → `src-python/`（Python 包 `bookreview_agent` 原样在此）
   - `.env.example` → `.env.example.python-scaffold`
3. **修复移动后失效的引用**：
   - `.venv/lib/python3.13/site-packages/_editable_impl_bookreview_agent.pth` → `/Users/flunent/BookReview/src-python`
   - `docs/plan/bookreview_穷尽审读升级方案_v2.1.md` / `v2.2.md` 的「适用仓库」→ `/Users/flunent/BookReview`
4. **.gitignore**：追加忽略并存的 Python 脚手架（`.venv/`、`src-python/`、`pyproject.toml`、`uv.lock`、`examples/`、`config/`、`README.python-scaffold.md`、`.env.example.python-scaffold`），使 git 工作树干净。
5. **同步另一活跃会话的最终提交**：该会话在本会话移动仓库后把 `~/BookReview` 用 `cp -a` 复制回 `default-workspace/bookreview` 并继续工作，最终提交 `f98a757`（EX-06 语义探针 + 真实 API 实证，D-111）并推送到 `origin/main`。本会话将其 `fetch` + `--ff-only` 合入 `~/BookReview`，并把该会话的 `out/` 评测产物（含 `out/eval-late-fullread` 等，214 文件）`rsync` 到 `~/BookReview/out/`。
6. **清除副本**：`rm -rf ~/Documents/deepseek-harness/default-workspace/bookreview`（已完成任务的会话副本），并改写 `default-workspace/AGENTS.md` 门牌指向 `/Users/flunent/BookReview`，避免新会话再被引回旧路径 / 重建副本。

## 3. 当前状态（迁移后验证）

- 仓库：`/Users/flunent/BookReview`，`git log` HEAD = `fb64a8b`，工作树干净（`git status --short` 0 行）。
- 提交线：`7db4fb7` → `f98a757`（D-111，来自另一会话） → `283a63d`（迁移路径修正） → `fb64a8b`（.gitignore 忽略 Python 脚手架）。
- 门禁（本会话实测，迁移完成后在 `~/BookReview` 跑）：
  - `node tools/typecheck.ts` → exit 0
  - `node --test tests/*.test.ts` → **1308/1308 pass**，0 fail
  - `node eval/ci-assert.ts` → ok（21/21）
  - `node eval/gate.ts` → 10 步全 PASS；`node eval/gate.ts --exhaustive` → 11 步全 PASS
  - `.venv/bin/python examples/demo_pipeline.py --dry-run` → 正常输出（Python 脚手架可用）
- DSH 工作区注册表（`~/.dsh/storages/workspace.json`）已登记 `BookReview` 工作区 → `/Users/flunent/BookReview`。
- 默认工作区剩余：`AGENTS.md`（已改为指向本工作区）、`SciWorkbench-审查与建设规划.md`、`art-nude-gallery/`、`deepreview/`、`dsh-bookreview-team/`（DSH profile 链接的插件包源码）、`dsh-rea-mcp/`、`src/`（空）。
  - 未移动 `dsh-bookreview-team` / `dsh-rea-mcp`：它们是 DSH 桌面 profile 的 `link:` 依赖（`~/.dsh/profiles/desktop/package.json`），不属于 bookreview 项目内容，移走会破坏插件加载。

## 4. 今后约定

- **bookreview 的一切任务在 `/Users/flunent/BookReview` 开展**（`workdir: "/Users/flunent/BookReview"`）。
- 不要往 `default-workspace` 重建 `bookreview/`；其 `AGENTS.md` 已注明迁移。
- Python 脚手架（`src-python/`、`examples/`、`config/`、`pyproject.toml`、`.venv/`）与 TS 仓库并存于同一工作区，被 `.gitignore` 忽略，不参与 bookreview-agent 提交。
