# eval/answer-key —— 标准答案考点表（D-114 O3/O10）

每篇一个 `<NN>.json`，人工按「标准答案（改稿/答案图）」整理成可机判的考点：

```json
{
  "paper": "08",
  "title": "……",
  "source": "标准答案出处（文件路径）",
  "points": [
    { "id": "A1", "name": "考点名", "keywords": ["同义关键词…"], "needAll": ["必须全中"],
      "anchorBlock": "ch01.b003", "verdict": "hit|near|miss（人工复核，可空）", "note": "人工说明" }
  ]
}
```

判分（`node eval/answer-key.ts --out <审校结果目录> --key eval/answer-key/08.json [--write]`）：
`hit` = 某条 comment 的 text（summary/bodyMarkdown/advice/authorNote）含 `needAll` 全部词（且锚点同块或任一类词命中）；
`near` = 只在 summary 里部分命中；`miss` = 无命中。
`--write` 会在审校结果目录落 `复核_对照标准答案.md`（模板）。

台账：`eval/answer-key-ledger.json`（每篇一行 hit/near/miss/hitRate）。
