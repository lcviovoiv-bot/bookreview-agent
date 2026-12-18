# fixtures/ —— B0-04 合成样书夹具

> 除本 `README.md`（静态说明）外，6 个数据文件全部由 `node tools/make-fixtures.ts` 生成（确定性：同输入重复执行逐字节相同）。
> **不要手改**数据文件——改 `tools/make-fixtures.ts` 里的内容蓝图后重跑生成；`tests/fixtures.test.ts` 会校验磁盘文件与现场重建逐字节一致。

| 文件 | 内容 |
| --- | --- |
| `sample-book.md` | 12 章合成样书（约 2.2 万汉字）：12 个 `#` 一级标题、24 个 `##` 二级标题、每章 4–6 段中文正文、1 个 Markdown 表格（表 4-1）、1 个 `>` 引用块、1 段 ```json 围栏代码、6 条脚注（`[^1]`…`[^6]`）、「参考文献」小节下 6 条 GB/T 7714 题录 |
| `sample-book.txt` | 同内容纯文本：`第X章` 分章，去 Markdown 标记，脚注写为 `〔注N〕` |
| `sample-book.docx` | 同内容的最小可用 OOXML（zipWrite 直出，7 个部件）：Heading 1/2 样式、正文段落、1 张表、6 个**真实脚注**（`word/footnotes.xml` + `w:footnoteReference`） |
| `sample-planted.md` | 含 **24 处**明确植入编校错误的短文稿（供 B2 确定性层冒烟），11 种 ruleId |
| `sample-planted.txt` | `sample-planted.md` 的纯文本（仅去 `#` 标题标记） |
| `sample-planted.expected.json` | 24 项期望，每项 `{ group, ruleId, quote, wrong, right, match, hitOlds? }` |

## sample-planted.expected.json 的比对口径（重要）

**`quote` / `wrong` 是「区间标记」，不是单个 `hit.old`。**

- `quote`：在 `sample-planted.md` 中**唯一出现**的上下文片段（定位用，带上下文）。
- `wrong`：`quote` 内的一段，标出期望被规则覆盖的**错误区间** `[start, end)`（`start = indexOf(quote) + indexOf(wrong in quote)`）。
- `right`：把错误区间内**所有与区间重叠的 hit** 按位置依序用 `hit.newText` 替换后的整段结果。

比对步骤（不要用 `hit.old === wrong` 一条断言打天下，那样只能匹配 18/24）：

1. 用 `ruleId` 对应的规则（`src/mechanical/rules` 的 `RULES`）扫描整篇 `sample-planted.md`；
2. 取 `charStart < end && charEnd > start` 的 hit（与错误区间有重叠）；
3. 按 `charStart` 排序，把 `hit.newText` 依序拼回错误区间，结果应 `=== right`；
4. 各 hit 的 `hit.old` 序列应 `=== hitOlds`（仅 `match: 'span'` 时给出）。

`match` 字段：

| match | 条数 | 含义 |
| --- | --- | --- |
| `'exact'` | 18 | 错误区间内恰好 1 个 hit，且 `hit.old === wrong`、`hit.newText === right` |
| `'span'` | 6 | 错误区间是**多 hit 复合**，或 `hit.old` 只是 `wrong` 的真子串；`hitOlds` 按位置列出各 `hit.old` |

`match: 'span'` 的 6 条：

| wrong | right | hitOlds | 说明 |
| --- | --- | --- | --- |
| `"知识组织"` | `“知识组织”` | `["\"", "\""]` | R-QUOTE-CURLY：一对直引号，2 个 hit（左 → `“`，右 → `”`） |
| `"文献数字化"` | `“文献数字化”` | `["\"", "\""]` | 同上 |
| `(见图1)` | `（见图1）` | `["(", ")"]` | R-BRACKET-HALF2FULL：一对英文括号，2 个 hit |
| `(共12章)` | `（共12章）` | `["(", ")"]` | 同上 |
| `文献   数字化` | `文献 数字化` | `["   "]` | R-SPACE-REDUNDANT：3 个连续空格，1 个 hit，`hit.old === '   '`（`wrong` 的子串） |
| `整理   工作` | `整理 工作` | `["   "]` | 同上 |

> 新增字段是**可选**的（`match?` / `hitOlds?`），`group / ruleId / quote / wrong / right` 五个字段的含义与之前完全一致。

## sample-book.docx 的来源（rev-b0-04 D1）

- **提交版 `sample-book.docx` 只由 `node tools/make-fixtures.ts` 生成**（`zipWrite` 直拼，零依赖，确定性；sha256 内嵌在测试里逐字节比对）。
- `tools/gen_docx.py` 是等价的 python-docx **可选路径 / 校验工具**：默认输出到系统临时目录（`<tmp>/sample-book.pydocx.docx`），**不会碰本目录**；`--check` 只读校验并打印当前 sha256；要覆盖仓库里的 docx 必须显式 `--out fixtures/sample-book.docx --force`，且写前会校验目标当前 sha256 === 当前确定性产物，否则拒绝。
- python-docx 写出的 zip 带当前时间戳，**不具逐字节确定性**——所以它永远不是提交版来源。
