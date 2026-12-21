# task-59 `.tex` 夹具说明

- `sample-stem.tex`：含 `\chapter` / `\section` / `\subsection`、`equation` / `align` / `\[...\]` / `$...$` 数学环境、`tabular` 表格、`\cite` / `\ref` 引用与 `%` 注释的理工专著夹具。
- 由 `tests/doc-tex.test.ts` 与 `src/doc/tex.ts` 使用。其它任务写的 `.docx` 夹具互不冲突。

## lead 集成提示（不在 task-59 写范围内）

`src/contracts.ts` 的 `BookMap['source']` 与 `ParsedDoc['source']` 联合类型冻结为
`'docx' | 'epub' | 'pdf' | 'md' | 'txt'`，且 `src/cli.ts` 由 lead 独占。
本任务提供 `detectFormatTex` / `parseDocumentTex` 独立入口，需由 lead 在 `cli.ts`
接格式时调用；若要把 `source` 扩为 `'tex'`，请 lead 统一修改 `contracts.ts` 并同步全仓。
