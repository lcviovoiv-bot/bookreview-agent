# demo —— 一次真实审阅的产物样例

本目录是 `fixtures/sample-book.docx`（2.5 万字合成样书，12 章 / 12 窗）跑 **arm B 全量**的产物，
由浏览器「新建审阅」链路生成（上传 → 审阅 → 工作台），后经**脱敏**：本机绝对路径统一替换为
`<WORKSPACE>/uploads/...`，不含任何端点凭证。

| 文件 | 说明 |
| --- | --- |
| `report.html` | 12 节报告（严重度三重编码徽标 103 处、深色模式、0 外链、0 禁语） |
| `report.md` | 同上，Markdown 版 |
| `review.json` | 评审快照（37 条批注：`confirm` 23 / `advice` 9 / `auto` 2 / `risk` 3；verdict「可进入编校」） |
| `audit.json` | 调用账：`baseCalls 132 = 3N+7W+12`（N=12、W=12），`mergeCalls 12`，`parseRefCalls 0` |
| `bookmap.json` | 结构层产物（117 块） |
| `coverage.json` | 覆盖账本（`coveredRatio 1`） |
| `citation-audit.json` | 题录审计 |
| `mechanical-findings.json` | 机械层命中 |

复现：

```bash
export PATH="$HOME/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node/bin:$PATH"
node tools/mock-dsapi.ts --port 8790 --quiet &
node src/cli.ts serve --out /tmp/demo --new --base-url http://127.0.0.1:8790/v1 --model mock
# 浏览器打开 http://127.0.0.1:5173/ → 「新建审阅」页签 → 上传 fixtures/sample-book.docx → arm B → 开始
```

> 样书是**合成的**（`tools/make-fixtures.ts` 生成），不是真实书稿；端点是 `tools/mock-dsapi.ts` 假端点，
> 候选为合成数据。真实 dsapi 与 30 万字规模未实测（见根 `README.md` §8）。
