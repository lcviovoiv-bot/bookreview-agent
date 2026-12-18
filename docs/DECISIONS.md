# bookreview · 决策记录（lead 维护）

格式：`D-xxx | 日期 | 决定 | 理由 | 影响文件`

- **D-001** | 2026-12-18 | 运行基线改为 **Node 24（原生 TS 类型擦除）+ 零第三方运行时依赖**，不 fork/不安装 Bun 版 open-deepreview；只吸收其结构思想（4+1+1、9 通道、台账、覆盖账本、单源拼装）。 | 本机 PATH 无 bun/node，唯一可用运行时是 DSH 自带 Node v24.22.3（可直接执行可擦除 TS）；方案 §9.1 的模块划分与全部验收口径不变。 | 全仓、package.json、tsconfig.json
- **D-002** | 2026-12-18 | 共享契约冻结在 `src/contracts.ts` + `docs/CONTRACTS.md`，各模块按签名并行开发；只可加可选字段。 | 让 5+ 个子代理并行开工而不互相等待实现。 | src/contracts.ts、docs/CONTRACTS.md
- **D-003** | 2026-12-18 | LLM 输出协议：每条提示词首行固定 `TASK: <NAME>`，mock-dsapi 按它分派场景；所有提示词要求输出 JSON。 | mock 端点需要可预测地回放候选，同时不改变真实端点的协议。 | src/agents/prompts/*、tools/mock-dsapi.ts
- **D-004** | 2026-12-18 | 测试与门禁用 `node:test`，命令：`node --test tests/`；typecheck 尽力而为（`tools/typecheck.ts`：有 typescript 则 tsc --noEmit，否则逐文件 `node --check` 式导入冒烟）。 | 零依赖约束；不引入构建步骤。 | package.json、tools/typecheck.ts、eval/gate.ts
- **D-005** | 2026-12-18 | `out/`、`packs/`、`state/` 不入库；`fixtures/` 与 `eval/planted-book/`、`eval/probes/` 入库。 | 方案 §9.1 注明 out/packs/state 不入库；评测夹具必须可复现。 | .gitignore
- **D-006** | 2026-12-18 | 开发期 devDependencies 安装 `typescript@5.9.3` + `@types/node@24`（仅类型检查，运行时仍零依赖）；门禁 typecheck = `./node_modules/.bin/tsc -p tsconfig.json --noEmit`，用自带 Node 运行 `./node_modules/.bin/tsc`。 | 让「无报错」包含静态类型零错误；不影响产品运行态零依赖。 | package.json、pnpm-lock.yaml、tools/typecheck.ts
- **D-007** | 2026-12-18 | BookMap 的 bookStart/bookEnd = 全部块 text 按扁平顺序直接拼接（块间无分隔符）的 UTF-16 累积偏移；章标题为空时单章用「正文」、多章用「第N章」。 | 块级定位一律用 blockId + 块内偏移，全书偏移只用于排序/统计；最小可行且确定。 | src/structure/bookmap.ts
- **D-008** | 2026-12-18 | 台账写盘目录语义：`saveLedger(dir, ledger)` 在 `<dir>` 末段非 `ledger` 时写 `<dir>/ledger/{terms,claims,crossRefs}.json`；`appendEntries(ledger, stage, {terms?, claims?, crossRefs?})` 返回新增数；`crossChapterMismatches` 每章取首个锚点为章代表（同章内不一致归 C2 语义通道）。 | 适配 out/<bookId>/ledger 布局，避免同章误报。 | src/structure/ledger.ts
- **D-009** | 2026-12-18 | mock TASK 名称与回答形状以 `tools/mock-scenario.ts` 的 `MOCK_TASK_SHAPES` 为准（VERIFIER/COMPLETENESS/CHANNEL → `{candidates}`；PROOF → `{candidates, claim_suspect}`；MERGE → `{candidates, chapterComment, rejected}`；DEBATE → `{verdicts:[{index,quote,verdict,reason}]}`；CHAPTER_CARD/BOOK_CARD/LEDGER/PARSE_REF/LEARN/FORMAT_SPEC 各默认真实结构）。B3 提示词首行写 `TASK: <NAME>` 对齐这张表。测试命令改为 `node --test tests/*.test.ts`（Node 24 不接受目录参数）。 | 假端点与提示词必须同协议；避免把测试失败误判为产品缺陷。 | src/agents/prompts/*、tools/mock-dsapi.ts、package.json
- **D-010** | 2026-12-18 | LLM 统计口径：`stats.calls` = 每次真实 HTTP 请求（含 json 降级、HTTP 重试、续写）；`stats.retries` = HTTP 级重试 + json 模式 400 降级那一次；`stats.reruns` = chatJson 解析失败的逻辑重跑。`detectSource`：环回主机（127.0.0.1/localhost/::1）→ 'mock'，其它 → 'live'。`readRuntime` 缺文件返回 null。RuntimeInfo 追加可选 `precision`、`warnings`。 | 调用账要能对上 §3 基准 328 / 重试 ≤164 / 硬上限 492 的记账口径。 | src/llm/*、src/config/runtime.ts
- **D-011** | 2026-12-18 | quality.garbledRate = 含 U+FFFD/控制字符的**块字数**/总字数（整块计入，按契约字面）；ParsedDoc 追加可选 `scanned?`、`diagnostics?`；docxParagraph = document.xml 全部 w:p 的深度优先文档序（表/脚注/批注/页眉页脚块 = -1）。 | 保持与 CONTRACTS §1 必填形状一致，只增可选字段。 | src/doc/*
