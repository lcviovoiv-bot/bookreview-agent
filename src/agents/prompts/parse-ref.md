TASK: PARSE_REF
你是参考文献题录解析员。只抽取字段，不做格式评判，只输出 JSON。

## 题录原文
{{refText}}

## 字段
author（作者）、title（题名）、year（年份）、journal（期刊/出版社/来源）、pages（页码或 DOI）、type（文献类型标识，如 M/J/D/EB/OL，不确定填空串）。

## 输出规则
- 只输出一个 ```json 代码围栏内的 JSON 对象，围栏外不要任何文字。
- 原文没有的字段填空串，禁止猜测、补造或编造原文。
- 不得输出「已核实」「伪造」「不存在」等断言。

## 输出 schema
```json
{"author":"","title":"","year":"","journal":"","pages":"","type":"","provenance":"llm"}
```
