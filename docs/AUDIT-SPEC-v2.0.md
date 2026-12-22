# BookReview v2.0 全仓代码对照审查报告（`AUDIT-SPEC-v2.0`）

> **审查时间**：2026-12-21 20:35  
> **对照基准**：`docs/plan/bookreview建设方案_全面升级版_v2.0.md`（commit `f2e11d4`，单编辑两栏工作台定稿版）  
> **基线体检**：`tsc --noEmit` 0 错、`node eval/ci-assert.ts` 15/15 OK、11 个新增测试文件 161/161 PASS。

## 一、BLOCKER（13 项，必须优先清零）

1. **B-1（移除三审残留）**：`src/compliance/{types,checks,index,prompt,render}.ts`、`src/report/audit.ts:417`、`src/edit/docx-track.ts:410` 仍残留已被 `f2e11d4` 移除的 `checkTripleReview` / `review_1..3` / `三审兼任`，须彻底清除。
2. **B-2（`runCompliance` 空转接线）**：`src/agents/run-review.ts:1124-1125` 仅传 `{ comments, totalChars }`，漏传 `manuscriptTexts`、`reportText`、`frontMatter`、`coreBlockIds`、`editorFocus`，导致重大选题/地图审图号 0 生效且因 `frontMatter` 缺失每本书恒判「不合格」。
3. **B-3（`CY/T 266` 双算 Bug + 内容/编校未分立）**：`src/compliance/rules.ts:18,82-102` 中 `unit` 重复计 0.5+0.5=1.0、`isMixedScript` 叠加 1+0.5=1.5，且 `computeErrorRate` 把内容红线（涉政/逻辑/BLOCKER）混入编校差错率，须严格分立。
4. **B-4（旧 3 处前端 Bug 未修）**：① `src/viewer/app.ts:328-334` `ne = n.length - s - p` 应为 `n.length - s`，`after.charEnd` 错传 `ee`；② `app.ts:120,216,222` `DATA.lastActionId` 不跳过 `undo` 致连续撤销失效；③ `render.ts:229-236` + `app.ts:336-337` `format` 组勾选只传 `g.ids[0]`。
5. **B-5（`contenteditable` 敲字即清空）**：`src/viewer/render.ts:79-88` 块内含 `<div class="para">`，`src/viewer/app.ts:323-324` `input` 查 `querySelector('div,...')` 恒为真导致每次输入直接回滚。
6. **B-6（全页 `location.reload()`）**：`src/viewer/app.ts:121,312` 每次点击均全页重载，须改为基于最新 `effective` JSON 局部增量更新。
7. **B-7（`userPrompt` 假接线）**：`src/viewer/server.ts:398-405,540-566` 写入 `runtime.json` 后 `src/agents/` 0 读取，`upload.ts:175` `userPromptSection()` 0 调用方。
8. **B-8（`/api/spec` 读 `.docx` 乱码）**：`src/viewer/server.ts:518-519` 直接 `readFileSync(path, 'utf8')` 读 `.docx` 二进制 ZIP，须走 `parseDocument()`。
9. **B-9（`myers-diff.ts` 0 业务调用）**：`src/mechanical/myers-diff.ts` 未接入 `src/fuse/arbitrate.ts` / `run-review.ts`，`cite_suspect` 未做 K 包近邻逐字比对。
10. **B-10（`src/stem/*` 100% 孤立未接线）**：`omml-to-latex.ts` / `ocr-sidecar.ts` / `symbol-ledger.ts` 在主链 0 引用，未接入 `docx.ts` / `bookmap.ts` / `run-review.ts`。
11. **B-11（原生 `word/comments.xml` 未接入导出）**：`src/edit/docx-track.ts:415` `reviewCommentsToDocxComments()` 0 调用，`src/edit/export-from-actions.ts:341-358` 未传 `comments`。
12. **B-12（多 `w:author` 硬编码）**：`src/edit/docx-track.ts:98,370,382` 硬编码 `'bookreview'`，须按来源区分 4 类 `w:author`。
13. **B-13（`recheck` 断链与虚假计数）**：`src/cli.ts` 缺 `recheck` 子命令；`src/agents/run-review.ts` 不收 `chapterIds` 导致 `recheck.ts:255-268` 重审全书却虚报局部章数；`server.ts:590-606` 只出计划不执行。

## 二、MAJOR（15 项）

- **M-1**：`render.ts:138` / `app.ts:172-177`「全文修改 (N处)」字面写死 `N处` 且只改当前 1 条；`canBatch` 未显式排除版权页/核心部位。
- **M-2**：`app.ts:159-164` `ensureCardMounted` 在左栏 `<mark>` 调 `.closest('.cardchunk')` 恒为 `null`。
- **M-3**：`render.ts:137` 缺两层正交状态（`判定 × 处置`）与 `confirmState` 渲染。
- **M-4**：`render.ts:66,117-141` 缺左栏依据标准标签、右栏 Myers 红绿逐字 Diff，按钮仍写「不修改」而非「跳过」。
- **M-5**：`render.ts:362-366,406-418` 未收口为纯两栏 + 左栏按章虚拟滚动；`app.ts:141-150` `alignPanes` 重滚被点击侧造成视觉抖动。
- **M-6**：`src/compliance/checks.ts:157-206` 缺页眉书名/作者一致性校验与《通用规范汉字表》三级字表降噪。
- **M-7**：`src/compliance/rules.ts:144,147` `FILING_NUMBER_RE` 过宽误压预警；`MAP_APPROVAL_RE` 漏 `GS（202X）XXXX号` 新式审图号。
- **M-8**：`src/doc/docx.ts:58-61` / `export-from-actions.ts:101` 多表格 `cellRef` 无 `tblIndex`，跨表覆盖写错单元格。
- **M-9**：`src/edit/docx-track.ts:738-747,864-898` 原生批注未按已插入修订平移偏移，表格块未映射单元格。
- **M-10**：`src/edit/docx-track.ts:541-542` OMML 整段跳过导致含公式段内普通错字无法写回。
- **M-11**：`src/doc/tex.ts:511-517` 缺 `\input/\include` 与 `.zip` 支持，`.patch` 写字符偏移而非行号，`src/doc/index.ts:168-172` 丢弃 `.tex` 元数据。
- **M-12**：`src/stem/ocr-sidecar.ts` 缺回环 HTTP 侧车协议（`FORMULA_OCR_URL=http://127.0.0.1:xxxx`）。
- **M-13**：`tools/news-studio.ts:360-364,437-470,528-533` 缺回定位硬丢弃、私钥双签与多签核人保留。
- **M-14**：Prefix-First 消息拆分尚未在 S4 全链路接线（见 `eval/perf.ts:23-24,204-208`）。
- **M-15**：未提交工作区需在修复后统一更新 `docs/STATUS.md`、`docs/DECISIONS.md` 并通过 `node eval/gate.ts`。
