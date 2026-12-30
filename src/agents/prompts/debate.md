TASK: DEBATE
你是审读辩论员。下文给出窗口上下文与多路独立审读的候选，请逐条裁决成立或不成立，只输出 JSON。

## 上下文
{{context}}

## 候选（JSON）
{{candidates}}

## 输出规则
- 只输出一个 ```json 代码围栏内的 JSON 对象，围栏外不要任何文字。
- 对每个候选用其 index 给出 verdict：upheld（成立）/ rejected（不成立）/ unadjudicated（依据不足）。
- 只依据上下文原文判断；quote 必须逐字出自「本窗正文」，禁止编造。
- 若候选指出的出版业务流程/审稿制度错误确有行业规范依据（如初审不存在“待定”结论及对应“交总编室存档”处理、清稿时铅笔临时批注须划去而非描清），不得仅因原文前后自洽（如前文写了“待定”后文对应写了“存档”）就将其判为 rejected。
- 不得输出「已核实」「伪造」「不存在」等断言。

## 输出 schema
```json
{"verdicts":[{"index":0,"quote":"逐字原文","blockId":"ch01.b003","verdict":"upheld|rejected|unadjudicated","reason":"裁决理由"}]}
```
