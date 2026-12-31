/**
 * tests/rules.test.ts —— B2-01 文本规则引擎验收测试（node:test + node:assert）。
 *
 * 覆盖：RULES 覆盖 CONTRACTS §3 冻结的 16 条 R-*；每条规则正例 + 反例；
 *       RuleHit 不变量（charStart/charEnd 为块内 UTF-16 偏移、old === text.slice(start, end)、newText !== old）；
 *       误伤红线：小数点 3.14 / 网址 http://a.b / 英文缩写 e.g. / 年份 2026 / 电话 13800138000；
 *       幂等（扫描 → 应用 → 再扫描 = 0 命中，R-LEXICON-BANNED 只提示不替换除外）；
 *       FORMAT_RULE_MAP 13 条 F-* → R-*、lexicon 加载与统计、applyExcludes。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  RULES,
  getRule,
  FORMAT_RULE_MAP,
  RULE_DEFAULTS,
  listRuleIds,
  missingOrExtraRuleIds,
  REVIEW_TO_FORMAT,
} from '../src/mechanical/rules/index.ts'
import type { RuleHit, RuleParams, TextRule, MechFinding } from '../src/mechanical/types.ts'
import { FORMAT_RULE_IDS, REVIEW_RULE_IDS } from '../src/mechanical/types.ts'
import { applyRuleHits, finalizeHits } from '../src/mechanical/rules/shared.ts'
import {
  loadLexicon,
  clearLexiconCache,
  findTypoHits,
  findBannedHits,
  lookupUnit,
  lookupUnitByName,
  lexiconStats,
  typoEntryKey,
  parseTsv,
} from '../src/mechanical/lexicon.ts'

// ------------------------------------------------------------ helpers

function scan(ruleId: string, text: string, params?: RuleParams): RuleHit[] {
  const rule = getRule(ruleId)
  assert.ok(rule, `rule ${ruleId} must exist`)
  return rule.scan(text, params)
}

/** 断言 RuleHit 不变量：偏移合法、old === slice、newText !== old（除非只提示）、升序不重叠。 */
function assertHitInvariants(text: string, hits: RuleHit[], ruleId: string): void {
  let lastEnd = -1
  for (const h of hits) {
    assert.equal(h.ruleId, ruleId)
    assert.ok(Number.isInteger(h.charStart) && Number.isInteger(h.charEnd), 'offsets must be integers')
    assert.ok(h.charStart >= 0 && h.charEnd <= text.length, `out of range [${h.charStart},${h.charEnd}) for len ${text.length}`)
    assert.ok(h.charEnd > h.charStart, 'non-empty range')
    assert.equal(h.old, text.slice(h.charStart, h.charEnd), `old must equal slice for ${JSON.stringify(h.old)}`)
    assert.ok(h.charStart >= lastEnd, 'hits must be ascending & non-overlapping')
    lastEnd = h.charEnd
    assert.equal(typeof h.message, 'string')
    assert.ok(h.message.length > 0)
    assert.equal(h.category, getRule(ruleId)!.category)
    assert.equal(typeof h.newText, 'string')
    if (ruleId !== 'R-LEXICON-BANNED') assert.notEqual(h.newText, h.old, 'newText 必须与 old 不同（有实际替换）')
  }
}

/** 扫描 → 断言不变量 → 应用 → 再扫必须 0 命中（幂等）。 */
function assertConverges(ruleId: string, text: string, params?: RuleParams): { hits: RuleHit[]; after: string } {
  const hits = scan(ruleId, text, params)
  assertHitInvariants(text, hits, ruleId)
  const after = applyRuleHits(text, hits)
  const second = scan(ruleId, after, params)
  assert.equal(second.length, 0, `${ruleId} 不幂等：${JSON.stringify(after)} → ${JSON.stringify(second.map((h) => h.old))}`)
  return { hits, after }
}

function olds(hits: RuleHit[]): string[] {
  return hits.map((h) => h.old)
}

function news(hits: RuleHit[]): string[] {
  return hits.map((h) => h.newText)
}

// ------------------------------------------------------------ RULES 表

test('RULES 覆盖 CONTRACTS §3 冻结的 16 条 R-*（无缺无多）', () => {
  assert.equal(RULES.length, 16)
  assert.deepEqual(missingOrExtraRuleIds(), { missing: [], extra: [] })
  assert.deepEqual(listRuleIds().slice().sort(), REVIEW_RULE_IDS.slice().sort())
  // 每条必须带 ruleId 属性、nameZh、category、scan、describe
  for (const r of RULES) {
    assert.equal(typeof r.ruleId, 'string')
    assert.ok(REVIEW_RULE_IDS.includes(r.ruleId as (typeof REVIEW_RULE_IDS)[number]), r.ruleId)
    assert.equal(typeof r.nameZh, 'string')
    assert.ok(r.nameZh.length > 0)
    assert.equal(typeof r.category, 'string')
    assert.equal(typeof r.scan, 'function')
    const d = r.describe()
    assert.ok(Array.isArray(d.params) && Array.isArray(d.defaultExclude))
    assert.ok(d.defaultExclude.length > 0, `${r.ruleId} 应声明 defaultExclude`)
  }
  // ruleId 唯一
  assert.equal(new Set(RULES.map((r) => r.ruleId)).size, RULES.length)
  // 每条都有默认裁决提示
  for (const r of RULES) assert.ok(RULE_DEFAULTS[r.ruleId], `RULE_DEFAULTS 缺 ${r.ruleId}`)
})

test('getRule：R-* 直查；F-* 别名按 FORMAT_RULE_MAP 解析；未知返回 undefined', () => {
  assert.equal(getRule('R-QUOTE-CURLY')?.ruleId, 'R-QUOTE-CURLY')
  assert.equal(getRule('F-QUOTE-CURLY')?.ruleId, 'R-QUOTE-CURLY')
  assert.equal(getRule('F-LITERAL-PAIR')?.ruleId, 'R-LITERAL-PAIR')
  assert.equal(getRule('R-DOES-NOT-EXIST'), undefined)
})

test('FORMAT_RULE_MAP：13 条 F-* → R-* 全覆盖且指到真实实现', () => {
  const keys = Object.keys(FORMAT_RULE_MAP).sort()
  assert.deepEqual(keys, FORMAT_RULE_IDS.slice().sort())
  assert.equal(keys.length, 13)
  for (const f of FORMAT_RULE_IDS) {
    const r = FORMAT_RULE_MAP[f]
    assert.ok(REVIEW_RULE_IDS.includes(r), `${f} → ${r} 不是 R-*`)
    assert.equal(getRule(r)?.ruleId, r)
    assert.equal(REVIEW_TO_FORMAT[r], f)
  }
})

test('RuleHit.category 与 CONTRACTS §3 表一致', () => {
  const expected: Record<string, string> = {
    'R-QUOTE-CURLY': 'punctuation',
    'R-BRACKET-HALF2FULL': 'punctuation',
    'R-ELLIPSIS': 'punctuation',
    'R-DASH': 'punctuation',
    'R-PUNCT-WIDTH': 'punctuation',
    'R-SPACE-CJK-LATIN': 'style',
    'R-SPACE-REDUNDANT': 'style',
    'R-NUM-THOUSAND': 'style',
    'R-UNIT-SPACE': 'unit',
    'R-SEQ-STYLE': 'numbering',
    'R-DATE-FORMAT': 'style',
    'R-REF-GBT7714': 'citation',
    'R-LITERAL-PAIR': 'typo',
    'R-TYPO-PAIR': 'typo',
    'R-LEXICON-BANNED': 'compliance',
    'R-HALF-FULL-ALNUM': 'punctuation',
  }
  for (const r of RULES) assert.equal(r.category, expected[r.ruleId], r.ruleId)
})

test('scan 是纯函数：空串 / 纯空白 / 纯中文不出错；两次调用结果深相等', () => {
  for (const r of RULES) {
    assert.deepEqual(r.scan(''), [])
    assert.deepEqual(r.scan('   '), [])
    assert.deepEqual(r.scan('这是一段完全正常的中文句子。'), [])
    const a = r.scan('中文English，3.14 与 1000000 元，"引号" 还有...')
    const b = r.scan('中文English，3.14 与 1000000 元，"引号" 还有...')
    assert.deepEqual(a, b, `${r.ruleId} 两次结果应一致`)
  }
})

// ------------------------------------------------------------ R-QUOTE-CURLY

test('R-QUOTE-CURLY 正例：中文语境直双引号配对 → “ ”；直单引号 → ‘ ’', () => {
  const t = '他说"你好"然后走了'
  const { hits, after } = assertConverges('R-QUOTE-CURLY', t)
  assert.deepEqual(olds(hits), ['"', '"'])
  assert.deepEqual(news(hits), ['“', '”'])
  assert.equal(after, '他说“你好”然后走了')
  assert.equal(hits[0]!.charStart, 2)

  const t2 = "她说'好'字"
  const r2 = assertConverges('R-QUOTE-CURLY', t2)
  assert.equal(r2.after, '她说‘好’字')
})

test('R-QUOTE-CURLY 反例：配不上不报；英文引文 / 撇号 / 英寸 / 网址 不报', () => {
  assert.deepEqual(scan('R-QUOTE-CURLY', '只有一个"引号没有配对'), [])
  assert.deepEqual(scan('R-QUOTE-CURLY', 'He said "hello" to me.'), [])
  assert.deepEqual(scan('R-QUOTE-CURLY', "It's a student's book"), [])
  assert.deepEqual(scan('R-QUOTE-CURLY', '5" 与 10\''), [])
  assert.deepEqual(scan('R-QUOTE-CURLY', '访问 http://a.b/"q" 看看'), [])
  assert.deepEqual(scan('R-QUOTE-CURLY', '已弯引号“文本”不动'), [])
})

// ------------------------------------------------------------ R-BRACKET-HALF2FULL

test('R-BRACKET-HALF2FULL 正例：中文语境 () → （）', () => {
  const { hits, after } = assertConverges('R-BRACKET-HALF2FULL', '本书(第二版)出版')
  assert.deepEqual(olds(hits), ['(', ')'])
  assert.deepEqual(news(hits), ['（', '）'])
  assert.equal(after, '本书（第二版）出版')
})

test('R-BRACKET-HALF2FULL 反例：英文语境 / 函数调用 / 已有全角 不报', () => {
  assert.deepEqual(scan('R-BRACKET-HALF2FULL', 'See Table 1 (p. 23) for details.'), [])
  assert.deepEqual(scan('R-BRACKET-HALF2FULL', 'The result (see above) is clear.'), [])
  assert.deepEqual(scan('R-BRACKET-HALF2FULL', '函数 f(x) 的取值'), [])
  assert.deepEqual(scan('R-BRACKET-HALF2FULL', '已全角（注释）不动'), [])
  assert.deepEqual(scan('R-BRACKET-HALF2FULL', '单独一个 ( 没有闭合'), [])
})

// ------------------------------------------------------------ R-ELLIPSIS

test('R-ELLIPSIS 正例：... / 单个 … → ……；已配对 …… 不报', () => {
  const a = assertConverges('R-ELLIPSIS', '等等...然后没有了')
  assert.deepEqual(olds(a.hits), ['...'])
  assert.equal(a.after, '等等……然后没有了')

  const b = assertConverges('R-ELLIPSIS', '等等…然后没有了')
  assert.deepEqual(olds(b.hits), ['…'])
  assert.equal(b.after, '等等……然后没有了')

  assert.deepEqual(scan('R-ELLIPSIS', '等等..两个点不报（三点起才报）'), [])
  assert.deepEqual(scan('R-ELLIPSIS', '正确写法……结束'), [])
})

test('R-ELLIPSIS 反例：网址 / 代码 内不报；单句点不报', () => {
  assert.deepEqual(scan('R-ELLIPSIS', '访问 http://a.b... 看看'), [])
  assert.deepEqual(scan('R-ELLIPSIS', '代码 `a...b` 不报'), [])
  assert.deepEqual(scan('R-ELLIPSIS', '一句正常的话。下一句。'), [])
})

// ------------------------------------------------------------ R-DASH

test('R-DASH 正例：-- / 单个 — → ——；已配对 —— 不报', () => {
  const a = assertConverges('R-DASH', '他说--这是错的')
  assert.deepEqual(olds(a.hits), ['--'])
  assert.equal(a.after, '他说——这是错的')

  const b = assertConverges('R-DASH', '他说—这是对的')
  assert.equal(b.after, '他说——这是对的')

  assert.deepEqual(scan('R-DASH', '正确的破折号——就这样'), [])
  assert.deepEqual(scan('R-DASH', '范围 3-5 与 A-B 不报'), [])
  assert.deepEqual(scan('R-DASH', '----\n分隔线'), [])
})

// ------------------------------------------------------------ R-PUNCT-WIDTH

test('R-PUNCT-WIDTH 正例：中文句内 , . ; : ! ? → 全角', () => {
  const { hits, after } = assertConverges('R-PUNCT-WIDTH', '中文,句内.符号;测试:完毕!好吗?')
  assert.deepEqual(news(hits), ['，', '。', '；', '：', '！', '？'])
  assert.equal(after, '中文，句内。符号；测试：完毕！好吗？')
})

test('R-PUNCT-WIDTH 反例：小数点 3.14 / 千分位 1,000 / 时间 12:30 / 缩写 e.g. / 网址 不报', () => {
  assert.deepEqual(scan('R-PUNCT-WIDTH', '圆周率 3.14 是近似值'), [])
  assert.deepEqual(scan('R-PUNCT-WIDTH', '共 1,000,000 条记录'), [])
  assert.deepEqual(scan('R-PUNCT-WIDTH', '会议在 12:30 开始'), [])
  assert.deepEqual(scan('R-PUNCT-WIDTH', '英文 e.g. 和 i.e. 都要保留'), [])
  assert.deepEqual(scan('R-PUNCT-WIDTH', '访问 http://a.b/c:d 网址'), [])
  assert.deepEqual(scan('R-PUNCT-WIDTH', 'The value, is 3.14. Done.'), [])
  assert.deepEqual(scan('R-PUNCT-WIDTH', '省略号...交给 R-ELLIPSIS'), [])
})

// ------------------------------------------------------------ R-SPACE-CJK-LATIN

test('R-SPACE-CJK-LATIN 正例（默认 on）：中文与英文/数字之间加空格', () => {
  const { hits, after } = assertConverges('R-SPACE-CJK-LATIN', '中文English混排12数字')
  assert.ok(hits.length >= 2)
  assert.equal(after, '中文 English 混排 12 数字')
  // 已加空格的 0 命中
  assert.deepEqual(scan('R-SPACE-CJK-LATIN', '中文 English 混排 12 数字'), [])
  assert.deepEqual(scan('R-SPACE-CJK-LATIN', '这是中文'), [])
  assert.deepEqual(scan('R-SPACE-CJK-LATIN', '访问 http://a.b 不报'), [])
  // 编号 / 日期习惯写法不拆空格
  assert.deepEqual(scan('R-SPACE-CJK-LATIN', '第3章第2节与图1-1'), [])
  assert.deepEqual(scan('R-SPACE-CJK-LATIN', '2026年12月18日'), [])
})

test('R-SPACE-CJK-LATIN mode=off：删除中文与英文/数字间空格', () => {
  const { hits, after } = assertConverges('R-SPACE-CJK-LATIN', '中文 English 混排 123 数字', { mode: 'off' })
  assert.equal(after, '中文English混排123数字')
  assert.ok(hits.every((h) => h.newText === ''))
})

// ------------------------------------------------------------ R-SPACE-REDUNDANT

test('R-SPACE-REDUNDANT 正例：句内多空格、行尾空白、非段首行行首空白', () => {
  const a = assertConverges('R-SPACE-REDUNDANT', '句中  多空格。')
  assert.deepEqual(olds(a.hits), ['  '])
  assert.equal(a.after, '句中 多空格。')

  const b = assertConverges('R-SPACE-REDUNDANT', '行尾有空白   ')
  assert.equal(b.after, '行尾有空白')

  const c = assertConverges('R-SPACE-REDUNDANT', '第一行正文\n  第二行有缩进')
  assert.equal(c.after, '第一行正文\n第二行有缩进')
})

test('R-SPACE-REDUNDANT 反例：段首缩进（含全角）不报；正常单空格不报', () => {
  assert.deepEqual(scan('R-SPACE-REDUNDANT', '　　这是段首缩进的中文段落。'), [])
  assert.deepEqual(scan('R-SPACE-REDUNDANT', '  ASCII 缩进两格也不报'), [])
  assert.deepEqual(scan('R-SPACE-REDUNDANT', '这是 一句 正常 的话'), [])
})

// ------------------------------------------------------------ R-NUM-THOUSAND

test('R-NUM-THOUSAND 正例：1000000 → 1,000,000；12345 → 12,345', () => {
  const a = assertConverges('R-NUM-THOUSAND', '共 1000000 元')
  assert.deepEqual(olds(a.hits), ['1000000'])
  assert.equal(a.after, '共 1,000,000 元')

  const b = assertConverges('R-NUM-THOUSAND', '样本 12345 份')
  assert.equal(b.after, '样本 12,345 份')

  // 去掉千分位（mode=off）
  const c = assertConverges('R-NUM-THOUSAND', '共 1,000,000 元', { mode: 'off' })
  assert.equal(c.after, '共 1000000 元')
})

test('R-NUM-THOUSAND 反例：年份 2026 / 电话 13800138000 / 页码 / 编号 / 文号 / 小数 / 已有千分位 不报', () => {
  assert.deepEqual(scan('R-NUM-THOUSAND', '2026 年 12 月'), [])
  assert.deepEqual(scan('R-NUM-THOUSAND', '1999 年与 2100 年'), [])
  assert.deepEqual(scan('R-NUM-THOUSAND', '电话 13800138000'), [])
  assert.deepEqual(scan('R-NUM-THOUSAND', '第 2024 页'), [])
  assert.deepEqual(scan('R-NUM-THOUSAND', '编号 20240001 的文档'), [])
  assert.deepEqual(scan('R-NUM-THOUSAND', '文号 国发〔2024〕12号'), [])
  assert.deepEqual(scan('R-NUM-THOUSAND', '圆周率 3.14159'), [])
  assert.deepEqual(scan('R-NUM-THOUSAND', '已是 1,000,000 元'), [])
  assert.deepEqual(scan('R-NUM-THOUSAND', '图 1-2 与表 2-3'), [])
  assert.deepEqual(scan('R-NUM-THOUSAND', 'ISBN 978-7-301-12345-6'), [])
})

// ------------------------------------------------------------ R-UNIT-SPACE

test('R-UNIT-SPACE 正例：10km → 10 km；20 ℃ → 20℃；50 % → 50%', () => {
  const lex = loadLexicon()
  const a = assertConverges('R-UNIT-SPACE', '距离 10km', { lexicon: lex })
  assert.equal(a.after, '距离 10 km')

  const b = assertConverges('R-UNIT-SPACE', '温度 20 ℃', { lexicon: lex })
  assert.equal(b.after, '温度 20℃')

  const c = assertConverges('R-UNIT-SPACE', '占比 50 %', { lexicon: lex })
  assert.equal(c.after, '占比 50%')

  assert.deepEqual(scan('R-UNIT-SPACE', '距离 10 km，温度 20℃，占比 50%', { lexicon: lex }), [])
  assert.deepEqual(scan('R-UNIT-SPACE', '角度 30° 与 30 °', { lexicon: lex }).length, 1)
})

test('R-UNIT-SPACE 反例：词语里的字母（如 10kg 之外的 100m2?）不误伤；无单位的数字不报', () => {
  const lex = loadLexicon()
  assert.deepEqual(scan('R-UNIT-SPACE', '共有 100 个样本', { lexicon: lex }), [])
  assert.deepEqual(scan('R-UNIT-SPACE', '第 10 章 与 第 20 节', { lexicon: lex }), [])
  // 后面紧跟字母的（如 10meter / 3max）不当单位
  assert.deepEqual(scan('R-UNIT-SPACE', '变量 x10m 与 3max', { lexicon: lex }), [])
  assert.deepEqual(scan('R-UNIT-SPACE', '第 10 页 与 共 20 条', { lexicon: lex }), [])
})

// ------------------------------------------------------------ R-SEQ-STYLE

test('R-SEQ-STYLE 正例：默认把 1、→1.；（一）层级对齐 pattern', () => {
  const a = assertConverges('R-SEQ-STYLE', '1、第一项\n2、第二项')
  assert.deepEqual(olds(a.hits), ['1、', '2、'])
  assert.equal(a.after, '1.第一项\n2.第二项')

  assert.deepEqual(scan('R-SEQ-STYLE', '1. 已规范\n（一）二级\n一、一级'), [])

  const b = assertConverges('R-SEQ-STYLE', '（一）第一层\n（二）第二层', { pattern: ['（一）', '1.', '（1）', '①'] })
  assert.equal(b.hits.length, 0)

  const c = assertConverges('R-SEQ-STYLE', '一、甲\n二、乙\n1、丙', { pattern: ['一、', '（一）', '1.', '（1）'] })
  assert.deepEqual(olds(c.hits), ['1、'])
  assert.equal(c.after, '一、甲\n二、乙\n1.丙')
})

test('R-SEQ-STYLE 反例：正文里的年份 / 小数 / 编号不报', () => {
  assert.deepEqual(scan('R-SEQ-STYLE', '2026.12.18 是一个日期'), [])
  assert.deepEqual(scan('R-SEQ-STYLE', '3.14 不是序号'), [])
  assert.deepEqual(scan('R-SEQ-STYLE', '第 1 章 不是序号'), [])
})

// ------------------------------------------------------------ R-DATE-FORMAT

test('R-DATE-FORMAT 正例：2026.12.18 / 2026/12/18 → 2026年12月18日', () => {
  const a = assertConverges('R-DATE-FORMAT', '会议于 2026.12.18 召开')
  assert.deepEqual(olds(a.hits), ['2026.12.18'])
  assert.equal(a.after, '会议于 2026年12月18日 召开')

  const b = assertConverges('R-DATE-FORMAT', '截止 2026/12/18 为止')
  assert.equal(b.after, '截止 2026年12月18日 为止')

  assert.deepEqual(scan('R-DATE-FORMAT', '已于 2026年12月18日 发布'), [])
})

test('R-DATE-FORMAT 反例：版本号 / 编号 / 文号 / 页码 / 非法月日 不报', () => {
  assert.deepEqual(scan('R-DATE-FORMAT', '版本 v2026.12.18.1 发布'), [])
  assert.deepEqual(scan('R-DATE-FORMAT', '版本号 1.2.3 与 2026.13.40'), [])
  assert.deepEqual(scan('R-DATE-FORMAT', '编号 2026.12.18 已归档（编号前缀）'), [])
  assert.deepEqual(scan('R-DATE-FORMAT', '文号 2026/12/18 号'), [])
  assert.deepEqual(scan('R-DATE-FORMAT', '第 2026.12.18 页'), [])
})

// ------------------------------------------------------------ R-REF-GBT7714

test('R-REF-GBT7714 正例：题录内全角标点 → 半角；[M] 后缺 ". "；出版年缺逗号', () => {
  const a = assertConverges('R-REF-GBT7714', '[1] 张三. 题名[M]. 北京：出版社，2020.')
  assert.ok(a.hits.length >= 2)
  assert.ok(a.after.includes(': ') || a.after.includes(': '), '冒号应半角')
  assert.ok(!a.after.includes('：'), '不得留全角冒号')
  assert.ok(a.after.includes('出版社, 2020'), '逗号应半角')

  const b = assertConverges('R-REF-GBT7714', '[2] 李四. 题名[M]北京: 出版社, 2020.')
  assert.ok(b.hits.length >= 1)
  assert.ok(b.after.includes('[M]. '), `应在 [M] 后补 ". "，实际：${b.after}`)

  const c = assertConverges('R-REF-GBT7714', '[1] 张三. 题名[M]. 北京: 出版社 2020.')
  assert.ok(c.hits.length >= 1)
  assert.ok(c.after.includes('出版社, 2020'), `应在出版年前补逗号，实际：${c.after}`)
})

test('R-REF-GBT7714 反例：规范题录 / 普通正文（无 [M] 类标识）不报', () => {
  assert.deepEqual(scan('R-REF-GBT7714', '[1] 张三. 题名[M]. 北京: 出版社, 2020.'), [])
  assert.deepEqual(scan('R-REF-GBT7714', '[1] 张三, 李四. 题名[J]. 期刊名, 2020, 13(2): 45-50.'), [])
  assert.deepEqual(scan('R-REF-GBT7714', '这是一段普通正文，没有任何文献类型标识，共 100 字。'), [])
})

// ------------------------------------------------------------ R-LITERAL-PAIR

test('R-LITERAL-PAIR 正例：params.pairs 块内字面替换；不传 pairs 不报', () => {
  const params = { pairs: [{ from: '旧词', to: '新词' }] }
  const a = assertConverges('R-LITERAL-PAIR', '这里有一个旧词需要改', params)
  assert.deepEqual(olds(a.hits), ['旧词'])
  assert.equal(a.after, '这里有一个新词需要改')
  assert.deepEqual(scan('R-LITERAL-PAIR', '这里有一个旧词需要改'), [])
  assert.deepEqual(scan('R-LITERAL-PAIR', '这里有一个旧词需要改', { pairs: [] }), [])
  // 多个 pair
  const b = scan('R-LITERAL-PAIR', '甲与乙都要改', { pairs: [{ from: '甲', to: 'A' }, { from: '乙', to: 'B' }] })
  assert.deepEqual(olds(b), ['甲', '乙'])
  assert.deepEqual(news(b), ['A', 'B'])
})

// ------------------------------------------------------------ R-TYPO-PAIR

test('R-TYPO-PAIR 正例：做为→作为、既使→即使、帐号→账号（来自 lexicon TSV）；2 字词条降为 hint 不自动改', () => {
  const a = assertConverges('R-TYPO-PAIR', '他做为代表发言')
  assert.deepEqual(olds(a.hits), ['做为'])
  assert.deepEqual(news(a.hits), ['作为'])
  assert.equal(a.after, '他作为代表发言')

  const b = scan('R-TYPO-PAIR', '既使如此也要坚持')
  assert.equal(b[0]!.newText, '即使')
  const c = scan('R-TYPO-PAIR', '请登录你的帐号')
  assert.equal(c[0]!.newText, '账号')
  // detail 带 lexiconEntry（白名单键用）
  assert.equal(a.hits[0]!.detail?.lexiconEntry, '做为→作为')
  // D3：高置信 2 字白名单（做为/既使/帐号…）仍为 error；不在白名单的 2 字词条降为 hint
  assert.equal(a.hits[0]!.triage, 'error')
  assert.equal(a.hits[0]!.detail?.short, false)
  assert.equal(c[0]!.triage, 'error')
  // 3 字及以上词条仍是 error（高置信）
  const d = scan('R-TYPO-PAIR', '许多读者迫不急待地想要查阅')
  assert.equal(d[0]!.old, '迫不急待')
  assert.equal(d[0]!.newText, '迫不及待')
  assert.equal(d[0]!.triage, 'error')
  assert.equal(d[0]!.detail?.short, false)
  // 非白名单 2 字词条：hint（如 异形词 笔划/成份/简炼…）
  const e = scan('R-TYPO-PAIR', '文章笔划清楚，成份复杂')
  assert.deepEqual(olds(e), ['笔划', '成份'])
  for (const h of e) {
    assert.equal(h.triage, 'hint')
    assert.equal(h.detail?.short, true)
  }
})

test('R-TYPO-PAIR 反例：正确写法、URL、代码内不报；D3 的 2 字词条不再撞正常词', () => {
  assert.deepEqual(scan('R-TYPO-PAIR', '他作为代表发言，已然如此'), [])
  assert.deepEqual(scan('R-TYPO-PAIR', '访问 http://a.b/做为 不报'), [])
  assert.deepEqual(scan('R-TYPO-PAIR', '代码 `做为` 内不报'), [])
  // D3 复现的全部负例（2 字词条已从词库移除）
  for (const t of [
    '现在坐落于', '时刻划分', '统计画面', '设计画面', '天赋于他', '处分付款',
    '烟火伴随', '忘记念叨', '究竟争取', '感冒然后', '原故事情节', '这末日',
    '那末来', '设想像现在',
  ]) {
    assert.deepEqual(scan('R-TYPO-PAIR', t), [], `2 字词条不应撞正常词：${t}`)
  }
})

// ------------------------------------------------------------ R-LEXICON-BANNED

test('R-LEXICON-BANNED：命中只提示（triage hint / ruleTag banned_word_legit_quote / newText===old）', () => {
  const hits = scan('R-LEXICON-BANNED', '我们进行讨论，非常明显')
  assert.ok(hits.length >= 2)
  for (const h of hits) {
    assert.equal(h.triage, 'hint')
    assert.equal(h.ruleTag, 'banned_word_legit_quote')
    assert.equal(h.severity, 'MINOR')
    assert.equal(h.newText, h.old, '规范词只提示，不给替换文本')
    assert.equal(h.category, 'compliance')
  }
  // 无命中
  assert.deepEqual(scan('R-LEXICON-BANNED', '这是一句干净的话。'), [])
})

// ------------------------------------------------------------ R-HALF-FULL-ALNUM

test('R-HALF-FULL-ALNUM 正例：全角字母数字 → 半角（连续段合并为一个 hit）', () => {
  const { hits, after } = assertConverges('R-HALF-FULL-ALNUM', '全角ＡＢＣ１２３混排')
  assert.deepEqual(olds(hits), ['ＡＢＣ１２３'])
  assert.equal(after, '全角ABC123混排')
  assert.equal(scan('R-HALF-FULL-ALNUM', '已是半角 ABC123').length, 0)
})

test('R-HALF-FULL-ALNUM 反例：全角标点、汉字 不报', () => {
  assert.deepEqual(scan('R-HALF-FULL-ALNUM', '中文，全角标点；也不报！'), [])
})

// ------------------------------------------------------------ 幂等 / 边界（跨规则）

test('全部规则：扫描→应用→再扫 = 0 命中（R-LEXICON-BANNED 只提示不替换，除外）', () => {
  const samples: Record<string, string[]> = {
    'R-QUOTE-CURLY': ['他说"你好"然后走了', "她说'好'字"],
    'R-BRACKET-HALF2FULL': ['本书(第二版)出版'],
    'R-ELLIPSIS': ['等等...然后…结束'],
    'R-DASH': ['他说--这是错的——对的—嗯'],
    'R-PUNCT-WIDTH': ['中文,句内.符号;测试:完毕!好吗?'],
    'R-SPACE-CJK-LATIN': ['中文English混排123数字', '中文 English 混排 123 数字'],
    'R-SPACE-REDUNDANT': ['句中  多空格   ', '第一行\n  第二行'],
    'R-NUM-THOUSAND': ['共 1000000 元与 12345 份'],
    'R-UNIT-SPACE': ['距离10km,温度20 ℃,占比50 %'],
    'R-SEQ-STYLE': ['1、第一项\n2、第二项\n（一）子项'],
    'R-DATE-FORMAT': ['2026.12.18 与 2026/12/18'],
    'R-REF-GBT7714': ['[1] 张三. 题名[M]. 北京：出版社，2020.'],
    'R-LITERAL-PAIR': ['这里有一个旧词'],
    'R-TYPO-PAIR': ['他做为代表既使如此'],
    'R-HALF-FULL-ALNUM': ['全角ＡＢＣ１２３混排'],
  }
  for (const [id, texts] of Object.entries(samples)) {
    for (const t of texts) {
      const params = id === 'R-LITERAL-PAIR' ? { pairs: [{ from: '旧词', to: '新词' }] } : undefined
      assertConverges(id, t, params)
    }
  }
})

test('finalizeHits：重叠命中只留先出现者；old 与 slice 不一致的被丢弃', () => {
  const text = 'abcde'
  const bad: RuleHit = { ruleId: 'X', charStart: 2, charEnd: 4, old: 'zz', newText: 'q', message: 'm', category: 'c' }
  const ok: RuleHit = { ruleId: 'X', charStart: 0, charEnd: 2, old: 'ab', newText: 'q', message: 'm', category: 'c' }
  const overlap: RuleHit = { ruleId: 'X', charStart: 1, charEnd: 3, old: 'bc', newText: 'q', message: 'm', category: 'c' }
  const out = finalizeHits(text, [bad, overlap, ok])
  assert.equal(out.length, 1)
  assert.equal(out[0]!.old, 'ab')
})

test('params.exclude：与 exclude 字面相交的命中被丢弃', () => {
  const hits = scan('R-TYPO-PAIR', '做为开头，然后是做为结尾', { exclude: ['然后是做为'] })
  assert.equal(hits.length, 1)
  assert.equal(hits[0]!.charStart, 0)
})

test('MechFinding 类型形状：可由 RuleHit + 默认裁决提示转换（B2-02 消费者的契约）', () => {
  const hit = scan('R-TYPO-PAIR', '他做为代表')[0]!
  const d = RULE_DEFAULTS[hit.ruleId]!
  const finding: MechFinding = {
    checkerId: 'rules',
    ruleId: hit.ruleId,
    blockId: 'ch01.b001',
    charStart: hit.charStart,
    charEnd: hit.charEnd,
    old: hit.old,
    newText: hit.newText,
    message: hit.message,
    category: hit.category,
    severity: d.severity,
    triage: d.triage,
    confidence: hit.confidence ?? 'certain',
  }
  assert.equal(finding.old, '做为')
  assert.equal(finding.triage, 'error')
  assert.equal(finding.severity, 'MINOR')
  assert.equal(finding.confidence, 'certain')
})

// ------------------------------------------------------------ rev-b2-01 回归用例（D1–D20）

test('D1 R-QUOTE-CURLY：数字内容引号配对不丢（"3.14" / "5.20"）', () => {
  const a = assertConverges('R-QUOTE-CURLY', '他写了"3.14"和"5.20"两个数')
  assert.equal(a.after, '他写了“3.14”和“5.20”两个数')
  const b = assertConverges('R-QUOTE-CURLY', '文中"3.14"这个数很重要')
  assert.equal(b.after, '文中“3.14”这个数很重要')
  const c = assertConverges('R-QUOTE-CURLY', '区间"1.41"到"2.71"之间')
  assert.equal(c.after, '区间“1.41”到“2.71”之间')
  // 英寸仍不报：无开启引号 + 前为数字 + 右邻空白/标点
  assert.deepEqual(scan('R-QUOTE-CURLY', '屏幕 5" 与 7" 两种'), [])
})

test('D2 词库 lint：混淆对/异形词里 reason 的「成语作「X」」必须 === right；wrong !== right', () => {
  const lex = loadLexicon()
  for (const p of lex.typoPairs) {
    assert.notEqual(p.wrong, p.right)
    const mm = /成语作「(.+?)」/.exec(p.reason)
    if (mm) assert.equal(mm[1], p.right, `reason 指向错：${p.wrong} -> ${p.right} | ${p.reason}`)
  }
  const pingxin = lex.typoPairs.find((p) => p.wrong === '凭心而论')
  assert.ok(pingxin, '应有 凭心而论→平心而论')
  assert.equal(pingxin!.right, '平心而论')
  assert.equal(lex.typoPairs.some((p) => p.wrong === '平心而论'), false, '不能反过来把 平心而论 改掉')
})

test('D3/口径 R-TYPO-PAIR：「的地得」子表（定语+de+名词）命中 error/MINOR', () => {
  const a = assertConverges('R-TYPO-PAIR', '取得了显著地成果')
  assert.equal(a.after, '取得了显著的成果')
  assert.equal(a.hits[0]!.triage, 'error')
  const b = assertConverges('R-TYPO-PAIR', '以认真得态度对待每一道工序')
  assert.equal(b.after, '以认真的态度对待每一道工序')
})

test('D4 R-PUNCT-WIDTH 不在题录行上动手（规范题录 0 命中；与 R-REF-GBT7714 不打架）', () => {
  const refs = [
    '[1] 陈思远. 地方文献资源建设研究[M]. 北京: 国家图书馆出版社, 2021.',
    '[2] 林若谷. 地方文献的类型体系与史料价值[J]. 图书情报工作, 2022, 66(3): 45-53.',
    '[3] 周明德, 何晓岚. 地方文献数字化著录规范初探[J]. 图书馆杂志, 2023, 42(2): 18-25.',
    '[4] 苏文清. 知识组织视角下的地方文献元数据研究[M]. 上海: 上海科学技术文献出版社, 2020.',
    '[5] 赵一鸣. 地方文献知识图谱构建方法研究[D]. 武汉: 武汉大学, 2024.',
    '[6] 国家图书馆. 地方文献著录规则: 试行稿[S]. 北京: 国家图书馆, 2019.',
  ]
  for (const line of refs) {
    assert.deepEqual(scan('R-PUNCT-WIDTH', line), [], `题录行不应被 R-PUNCT-WIDTH 改：${line}`)
    assert.deepEqual(scan('R-REF-GBT7714', line), [], `规范题录 R-REF-GBT7714 应 0 命中：${line}`)
  }
  // 题录块按 blockType=reference 整块跳过
  assert.deepEqual(scan('R-PUNCT-WIDTH', '第一,部分题录不规范。', { blockType: 'reference' }), [])
  // 混合文本：题录行跳过，散文行照报
  const mixed = '这是散文,要改。\n[1] 陈思远. 地方文献资源建设研究[M]. 北京: 国家图书馆出版社, 2021.'
  const hits = scan('R-PUNCT-WIDTH', mixed)
  assert.equal(hits.length, 1)
  assert.equal(hits[0]!.old, ',')
  // markdown 脚注标签 [^1]: 的冒号不动
  assert.deepEqual(scan('R-PUNCT-WIDTH', '[^1]: 这是一条脚注。'), [])
})

test('D5 R-PUNCT-WIDTH 相邻半角标点幂等（中文!; / 中文.; / 那么,: / 是的不?: / 他问:为什么?!）', () => {
  for (const t of ['中文!;', '中文.;', '那么,:', '是的不?:', '他问:为什么?!']) {
    const { hits, after } = assertConverges('R-PUNCT-WIDTH', t)
    assert.ok(hits.length >= 2, `${t} 应一次改多枚相邻标点`)
    assert.ok(!/[,.!?;:]/.test(after), `改后不应残留半角标点：${after}`)
  }
})

test('D6 R-NUM-THOUSAND：册/项/名/条 是量词不豁免（128000 册 / 1000000 名读者 / 128000 条）', () => {
  for (const [t, want] of [
    ['全省共整理地方文献 128000 册（件）', '128,000'],
    ['共 128000 册', '128,000'],
    ['共 1000000 名读者', '1,000,000'],
    ['共 128000 条记录', '128,000'],
    ['共 128000 项', '128,000'],
    ['分享给 1922 位读者', '1,922'],
  ] as const) {
    const { hits, after } = assertConverges('R-NUM-THOUSAND', t)
    assert.equal(hits[0]!.newText, want, t)
    assert.ok(after.includes(want))
  }
  // 仍豁免的硬信号
  assert.deepEqual(scan('R-NUM-THOUSAND', '2026 年'), [])
  assert.deepEqual(scan('R-NUM-THOUSAND', '第 1234 号'), [])
  assert.deepEqual(scan('R-NUM-THOUSAND', '第 12 页'), [])
  // 「共 1922 个」是普通数量 → 应报（年份豁免只在后接「年」时）
  assert.equal(scan('R-NUM-THOUSAND', '共 1922 个')[0]?.newText, '1,922')
})

test('D7 R-NUM-THOUSAND：标准号（RFC 7231 / ISO 9001 / GB/T 7714 / GB 3100）不报', () => {
  for (const t of [
    'RFC 7231 是 HTTP 规范',
    'ISO 9001 质量管理体系',
    'GB/T 7714 是参考文献著录规则',
    'GB 3100 量和单位',
    'IEC 60068 环境试验',
    'IEEE 802.11 无线局域网',
  ]) {
    assert.deepEqual(scan('R-NUM-THOUSAND', t), [], t)
  }
  // 标准号后面跟普通数量时仍要报（不连累）
  assert.equal(scan('R-NUM-THOUSAND', 'RFC 7231 规定了 128000 字节')[0]?.newText, '128,000')
  // 「共 1922 个」要报（年份豁免只在后接「年」时）
  const h = scan('R-NUM-THOUSAND', '共享 1922 辆')
  assert.equal(h[0]?.newText, '1,922')
})

test('D8 R-UNIT-SPACE：4K / 5A / 1990s / 100m2 不误伤；hit 区间含完整数字', () => {
  const lex = loadLexicon()
  for (const t of ['4K 视频', '5A 级景区', 'the 1990s', '1990s 年代', '100m2 的样本', 'x10m 变量']) {
    assert.deepEqual(scan('R-UNIT-SPACE', t, { lexicon: lex }), [], t)
  }
  const { hits } = assertConverges('R-UNIT-SPACE', '距离10km', { lexicon: lex })
  assert.equal(hits[0]!.old, '10km') // 完整数字串，不是 '0km'
  assert.equal(hits[0]!.newText, '10 km')
  const b = assertConverges('R-UNIT-SPACE', '占比50 %，温度20 ℃', { lexicon: lex })
  assert.equal(b.hits[0]!.old, '50 %')
  assert.equal(b.hits[0]!.newText, '50%')
  assert.equal(b.hits[1]!.old, '20 ℃')
  assert.equal(b.hits[1]!.newText, '20℃')
})

test('D9 R-DASH：数字区间（2020—2026 / 20—30% / 第 3—5 章 / 3—5 个）不改成 ——', () => {
  for (const t of ['2020—2026 年', '20—30%', '第 3—5 章', '3—5 个', '2020--2026']) {
    const hits = scan('R-DASH', t)
    assert.equal(hits.some((h) => h.newText.includes('——')), false, t)
  }
  // 真破折号仍报
  const ok = scan('R-DASH', '研究--实践')
  assert.equal(ok[0]?.newText, '——')
})

test('D10 R-DATE-FORMAT：已带 年/月/日 后缀不重复补（2026.12.18日 → 不报）', () => {
  for (const t of ['2026.12.18日', '2026.12.18 日', '2026/12/18日', '2026.12.18年']) {
    assert.deepEqual(scan('R-DATE-FORMAT', t), [], t)
  }
  assert.equal(scan('R-DATE-FORMAT', '2026.12.18 发布')[0]?.newText, '2026年12月18日')
})

test('D11 R-REF-GBT7714：全角逗号后不双补空格；题名内全角 ： ， 不改；无空格缺逗号也报；全角 ． 转半角', () => {
  // ① 全角逗号后已有空格 → 只换字符不补空格（不能 , ,）
  const a = scan('R-REF-GBT7714', '[1] 张三. 题名[M]. 北京：出版社， 2020.')
  assert.equal(a.some((h) => h.newText === ', ' && h.old === '，'), false)
  assert.equal(a.find((h) => h.old === '，')?.newText, ',')
  // ② 题名区（[X] 前）的全角 ：， 是题名原貌，不动
  assert.deepEqual(scan('R-REF-GBT7714', '[1] 张三. 文化：传承与创新[M]. 北京: 出版社, 2020.'), [])
  assert.deepEqual(scan('R-REF-GBT7714', '[2] 张三. 多元，共治[M]. 北京: 出版社, 2020.'), [])
  // ③ 出版社2020. 无空格也报
  const c = assertConverges('R-REF-GBT7714', '[1] 张三. 题名[M]. 北京: 出版社2020.')
  assert.ok(c.after.includes('出版社, 2020'), c.after)
  // ④ 全角句点 ．
  const d = assertConverges('R-REF-GBT7714', '[1] 张三．题名[M]．北京: 出版社, 2020.')
  assert.ok(d.after.includes('张三. 题名[M]. 北京'), d.after)
})

test('D12 R-BRACKET-HALF2FULL：嵌套一次收敛；英文作者-年份夹注 (2020) 豁免', () => {
  const a = assertConverges('R-BRACKET-HALF2FULL', '嵌套((a))括号')
  assert.equal(a.after, '嵌套（（a））括号')
  const b = assertConverges('R-BRACKET-HALF2FULL', '中文(外(内))文')
  assert.equal(b.after, '中文（外（内））文')
  assert.deepEqual(scan('R-BRACKET-HALF2FULL', '见 Smith and Jones (2020) 的论文'), [])
  assert.deepEqual(scan('R-BRACKET-HALF2FULL', '如 Miller (1999, 2004) 所述'), [])
})

test('D13 R-SPACE-REDUNDANT：含 \\t 的表格行跳过；blockType=table 跳过', () => {
  const tbl = '文献类型\t数量（种）\t占比\n地方志\t1,280\t32.0%'
  assert.deepEqual(scan('R-SPACE-REDUNDANT', tbl), [])
  assert.deepEqual(scan('R-SPACE-REDUNDANT', '句中  多空格', { blockType: 'table' }), [])
  assert.equal(scan('R-SPACE-REDUNDANT', '句中  多空格')[0]?.newText, ' ')
})

test('D14 R-DASH：markdown 表格分隔行 | --- | --- | 不动', () => {
  for (const t of ['| --- | --- | --- |', '|:---|---:|---|', '---', '| ---- |']) {
    assert.deepEqual(scan('R-DASH', t), [], t)
  }
  const md = '| 文献类型 | 数量 |\n| --- | --- |\n| 地方志 | 1,280 |'
  assert.deepEqual(scan('R-DASH', md), [])
  assert.equal(scan('R-DASH', '研究--实践')[0]?.newText, '——')
})

test('D15 R-SPACE-CJK-LATIN：〔注1〕不拆；第3章ABC 数字后接英文要点空格', () => {
  assert.deepEqual(scan('R-SPACE-CJK-LATIN', '〔注1〕与〔注2〕'), [])
  const h = scan('R-SPACE-CJK-LATIN', '第3章ABC')
  assert.ok(h.length >= 1)
  assert.ok(h.some((x) => x.old.includes('章A') || x.newText.includes('章 A')), JSON.stringify(h.map((x) => [x.old, x.newText])))
})

test('D16 R-LITERAL-PAIR：a→aa 幂等（不把 aa 改成 aaa）', () => {
  const params = { pairs: [{ from: 'a', to: 'aa' }] }
  const hits = scan('R-LITERAL-PAIR', 'aa', params)
  assert.deepEqual(hits, [])
  const hits2 = scan('R-LITERAL-PAIR', 'ab a', params)
  assert.deepEqual(olds(hits2), ['a', 'a'])
  const after = applyRuleHits('ab a', hits2)
  assert.equal(scan('R-LITERAL-PAIR', after, params).length, 0)
})

test('D17 R-LEXICON-BANNED 尊重 params.exclude；describe().params 含 exclude', () => {
  assert.equal(scan('R-LEXICON-BANNED', '我们进行讨论', { exclude: ['进行'] }).length, 0)
  assert.ok(scan('R-LEXICON-BANNED', '我们进行讨论', { exclude: ['进行'] }).length === 0)
  assert.ok(getRule('R-LEXICON-BANNED')!.describe().params.includes('exclude'))
})

test('D19/D20 lexicon：stateFile:null 真正关闭社内词库；clearLexiconCache 清默认词库', () => {
  const dir = mkdtempSync(join(tmpdir(), 'br-lex3-'))
  try {
    writeFileSync(join(dir, '混淆对表.tsv'), '错字甲\t正字甲\t测试\n')
    writeFileSync(join(dir, '社内词库.tsv'), 'typo\t社内错\t社内对\t测试\n')
    clearLexiconCache()
    const withState = loadLexicon(dir)
    assert.ok(withState.typoPairs.some((p) => p.wrong === '社内错'))
    const noState = loadLexicon(dir, { stateFile: null })
    assert.equal(noState.typoPairs.some((p) => p.wrong === '社内错'), false, 'stateFile:null 应关闭社内词库')
  } finally {
    clearLexiconCache()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('补充：无序号题录行（含 [M] 且以年份结尾）不被 R-PUNCT-WIDTH / R-NUM-THOUSAND 改', () => {
  const line = '参考文献：张三. 地方文献研究[M]. 北京: 国家图书馆出版社, 2021.'
  assert.deepEqual(scan('R-PUNCT-WIDTH', line), [])
  assert.deepEqual(scan('R-NUM-THOUSAND', line), [])
  // 含 [M] 但非题录的普通句（年份不在行尾）仍照常处理
  assert.equal(scan('R-PUNCT-WIDTH', '该标[M]记在 2020 年使用,然后有逗号。')[0]?.old, ',')
})

test('补充：年份区间 2020—2026 年 不报千分位；纯文本 JSON 块整块受保护', () => {
  assert.deepEqual(scan('R-NUM-THOUSAND', '该区间为 2020—2026 年，占比 20—30%。'), [])
  const json = '{\n  "bookId": "sample-book",\n  "chapters": 12\n}'
  for (const r of RULES) assert.deepEqual(r.scan(json), [], `${r.ruleId} 不应改 JSON 块`)
})

test('补充：全角量词/编号写法不拆空格（共12章 / (共12章) / 第3章ABC 仅拆章A）', () => {
  assert.deepEqual(scan('R-SPACE-CJK-LATIN', '(共12章)'), [])
  assert.deepEqual(scan('R-SPACE-CJK-LATIN', '共12个样本'), [])
  assert.deepEqual(scan('R-SPACE-CJK-LATIN', '在2020年至2025年间'), [])
  const h = scan('R-SPACE-CJK-LATIN', '第3章ABC')
  assert.equal(h.length, 1)
  assert.equal(h[0]!.old, '章A')
})

// ------------------------------------------------------------ rev-b2-01b 回归（B1–B8）

test('B1 R-NUM-THOUSAND 年份语境：作者-年份夹注 / (2020) / 于自起届级 / 区间 不加千分位', () => {
  for (const t of [
    '已有研究（陈思远，2021）的梳理',
    'Smith (2020) 指出',
    '（张三，2020）',
    '该书出版于 2020。',
    '自 2019 起',
    '2020 届',
    '2020 级',
    '2020—2026 年',
    '2020—2026',
    '2020年—2026年',
    '（2020）：45',
    '（2020, p. 45）',
    '〈2020〉',
    '"2020"',
    '1999 至 2005 年的数据',
  ]) {
    assert.deepEqual(scan('R-NUM-THOUSAND', t), [], t)
  }
  // 量词 / 数量仍要报
  for (const [t, want] of [
    ['共 1922 个', '1,922'],
    ['共享 1922 辆', '1,922'],
    ['128000 册', '128,000'],
    ['1000000 名读者', '1,000,000'],
    ['在 1922 个样本中', '1,922'],
  ] as const) {
    assert.equal(scan('R-NUM-THOUSAND', t)[0]?.newText, want, t)
  }
  // 年份区间两遍幂等（上一轮会 2020—2026 → 2020—2,026 → 2,020—2,026）
  assertConverges('R-NUM-THOUSAND', '2020—2026')
  assertConverges('R-NUM-THOUSAND', '2020~2026 与 2020 至 2026')
})

test('B2 R-SPACE-CJK-LATIN 字母编号不拆：第A章 / 表A.1 / 图A-1 / 附录A / 式C / 注D / 卷E / 第X节', () => {
  for (const t of ['第A章', '表A.1', '图A-1', '表B', '图B', '式C', '注D', '卷E', '第X节', '附录A', '见附录B']) {
    assert.deepEqual(scan('R-SPACE-CJK-LATIN', t), [], t)
  }
  // 普通中文-英文混排仍报；第3章ABC 只拆 章A
  assert.equal(scan('R-SPACE-CJK-LATIN', '中文English混排')[0]?.old, '文E')
  const h = scan('R-SPACE-CJK-LATIN', '第3章ABC')
  assert.deepEqual(olds(h), ['章A'])
})

test('B3 R-TYPO-PAIR 2 字白名单的上下文边界：既使用 / 各自已 / 独自已 / 亲自已 / 各自有 不报', () => {
  for (const t of [
    '该方法既使用传统目录，又使用数字工具。',
    '各省份各自已完成',
    '他独自已承担',
    '研究者亲自已完成校对',
    '各自已有一套标准',
  ]) {
    assert.deepEqual(scan('R-TYPO-PAIR', t), [], t)
  }
  // 真错写仍报 error
  assert.equal(scan('R-TYPO-PAIR', '既使条件有限')[0]?.triage, 'error')
  assert.equal(scan('R-TYPO-PAIR', '布署工作')[0]?.triage, 'error')
  assert.equal(scan('R-TYPO-PAIR', '防碍交通')[0]?.triage, 'error')
})

test('B4/Q1 R-QUOTE-CURLY：真正空串 "" 不产出半对；按位配对（闭+开）保持正确且幂等', () => {
  // 真正相邻、中间无内容的 "" —— 两枚一起跳过，不产出半对
  for (const t of ['他说""你好""', '甲""乙""丙', '他说""""', '""']) {
    const hits = scan('R-QUOTE-CURLY', t)
    assert.deepEqual(hits, [], `空引号 "" 应跳过：${t}`)
  }
  // 正常的成对直引号仍改
  const ok = assertConverges('R-QUOTE-CURLY', '他说"你好"然后走了')
  assert.equal(ok.after, '他说“你好”然后走了')
  // 单引号连续串同样跳过、幂等
  assert.deepEqual(scan('R-QUOTE-CURLY', "他说''你好''"), [])
  assertConverges('R-QUOTE-CURLY', "他说'你好'然后走了")
})

test('Q1 R-QUOTE-CURLY：相邻引号（"A""B"）按位配对，不再错配后续引号', () => {
  const cases: Array<[string, string]> = [
    ['所谓"知识组织""文献数字化"两词，与"元数据"不是同一层次。', '所谓“知识组织”“文献数字化”两词，与“元数据”不是同一层次。'],
    ['把"甲""乙"两类分开，参见"丙"。', '把“甲”“乙”两类分开，参见“丙”。'],
    ['文中"甲""乙""丙"三个术语均有定义，"丁"没有。', '文中“甲”“乙”“丙”三个术语均有定义，“丁”没有。'],
    ['作者在"第一章""第二章"分别讨论了"元数据"与"本体"。', '作者在“第一章”“第二章”分别讨论了“元数据”与“本体”。'],
  ]
  for (const [t, want] of cases) {
    const { hits, after } = assertConverges('R-QUOTE-CURLY', t)
    assert.equal(after, want, t)
    assert.equal(hits.length % 2, 0, '引号命中应为偶数（成对）')
  }
})

test('Q1 学术语料 16 句：R-QUOTE-CURLY 全对且幂等', () => {
  const pairs: Array<[string, string]> = [
    ['所谓"知识组织""文献数字化"两词，与"元数据"不是同一层次。', '所谓“知识组织”“文献数字化”两词，与“元数据”不是同一层次。'],
    ['把"甲""乙"两类分开，参见"丙"。', '把“甲”“乙”两类分开，参见“丙”。'],
    ['文中"甲""乙""丙"三个术语均有定义，"丁"没有。', '文中“甲”“乙”“丙”三个术语均有定义，“丁”没有。'],
    ['作者在"第一章""第二章"分别讨论了"元数据"与"本体"。', '作者在“第一章”“第二章”分别讨论了“元数据”与“本体”。'],
    ['所谓"知识组织"，是指对文献进行"序化"的过程。', '所谓“知识组织”，是指对文献进行“序化”的过程。'],
    ['"数字人文"与"地方文献"的结合，尚处"起步阶段"。', '“数字人文”与“地方文献”的结合，尚处“起步阶段”。'],
    ['这些"著录规则"被称为"国家标准"，即"GB/T 7714"。', '这些“著录规则”被称为“国家标准”，即“GB/T 7714”。'],
    ['作者提出"三阶段"模型："普查"、"整理"、"利用"。', '作者提出“三阶段”模型：“普查”、“整理”、“利用”。'],
    ['这里"甲"是指"乙"，而"丙"是指"丁"。"戊"另当别论。', '这里“甲”是指“乙”，而“丙”是指“丁”。“戊”另当别论。'],
    ['文中称之为"图谱"的，其实是"知识图谱"的简称。', '文中称之为“图谱”的，其实是“知识图谱”的简称。'],
    ['"采集"与"加工"是"基础"，"服务"是"目的"。', '“采集”与“加工”是“基础”，“服务”是“目的”。'],
    ['该"平台"具备"检索"、"浏览"、"下载"三项功能。', '该“平台”具备“检索”、“浏览”、“下载”三项功能。'],
    ['所谓"规范"，既指"技术规范"，也指"管理规范"。', '所谓“规范”，既指“技术规范”，也指“管理规范”。'],
    ['"第一章"介绍"背景"，"第二章"讨论"方法"。', '“第一章”介绍“背景”，“第二章”讨论“方法”。'],
    ['书中的"图1"与"表1"分别对应"框架"与"数据"。', '书中的“图1”与“表1”分别对应“框架”与“数据”。'],
    ['他们把这些"成果"称为"公共产品"，而非"私人产品"。', '他们把这些“成果”称为“公共产品”，而非“私人产品”。'],
  ]
  for (const [t, want] of pairs) {
    const { after } = assertConverges('R-QUOTE-CURLY', t)
    assert.equal(after, want, t)
  }
})

test('B5/M3 数字后紧贴汉字的英寸：5"和7"的屏幕 / 5"×7" 不报', () => {
  assert.deepEqual(scan('R-QUOTE-CURLY', '5"和7"的屏幕'), [])
  assert.deepEqual(scan('R-QUOTE-CURLY', '屏幕 5" 与 7" 两种'), [])
  assert.deepEqual(scan('R-QUOTE-CURLY', '5"×7"的屏幕'), [])
})

test('B6 R-DASH 带日期单位的数字区间：2020年—2026年 不报', () => {
  for (const t of ['2020年—2026年', '2020 年 — 2026 年', '2020 年-2026 年', '20年—30年']) {
    assert.deepEqual(scan('R-DASH', t), [], t)
  }
})

test('B7 looseRefLineSpans 不过宽：散文含 [M] 与句读不整行跳过', () => {
  // 散文行：仍按散文改逗号（只报 1 个逗号）
  const hits = scan('R-PUNCT-WIDTH', '本节讨论模型 [M] 的适用性,相关研究始于 2020.')
  assert.equal(hits.length, 1)
  assert.equal(hits[0]!.old, ',')
  // 无序号题录行（[M]. 形态）仍跳过
  assert.deepEqual(scan('R-PUNCT-WIDTH', '参考文献：张三. 地方文献研究[M]. 北京: 国家图书馆出版社, 2021.'), [])
  // [n] 题录行仍跳过
  assert.deepEqual(scan('R-PUNCT-WIDTH', '[1] 张三. 题名[M]. 北京: 出版社, 2021.'), [])
})

test('B8 R-UNIT-SPACE 小数区间：3.14m 的 old 是 3.14m（不是 14m）', () => {
  const lex = loadLexicon()
  const { hits, after } = assertConverges('R-UNIT-SPACE', '3.14m 与 10km', { lexicon: lex })
  assert.deepEqual(olds(hits), ['3.14m', '10km'])
  assert.equal(after, '3.14 m 与 10 km')
  // 100m2 仍不报
  assert.deepEqual(scan('R-UNIT-SPACE', '100m2 的面积', { lexicon: lex }), [])
})

// ------------------------------------------------------------ rev-b2-01b round5（Q3/Q4：英寸 vs 开引号）

test('Q3 R-QUOTE-CURLY：年份/序号后紧跟的开引号不被当英寸（10 句），全对且幂等', () => {
  const cases: Array<[string, string]> = [
    ['2016"十三五"规划与2020"十四五"规划的衔接。', '2016“十三五”规划与2020“十四五”规划的衔接。'],
    ['2020"双一流"建设与"一流学科"建设同步推进。', '2020“双一流”建设与“一流学科”建设同步推进。'],
    ['2018"两会"期间提出，2021"两会"再次强调。', '2018“两会”期间提出，2021“两会”再次强调。'],
    ['2019"双一流"名单与2021"双一流"名单的对比。', '2019“双一流”名单与2021“双一流”名单的对比。'],
    ['步骤 1"甲"、2"乙"、3"丙"。', '步骤 1“甲”、2“乙”、3“丙”。'],
    ['2016"十三五"规划。', '2016“十三五”规划。'],
    ['2020"十四五"', '2020“十四五”'],
    ['2021"十四五"规划纲要提出"三新"要求。', '2021“十四五”规划纲要提出“三新”要求。'],
    ['1978"改革开放"以来，2012"新时代"开启。', '1978“改革开放”以来，2012“新时代”开启。'],
    ['第 5"条"与 6"款"的引用。', '第 5“条”与 6“款”的引用。'],
  ]
  for (const [t, want] of cases) {
    const { hits, after } = assertConverges('R-QUOTE-CURLY', t)
    assert.equal(after, want, t)
    assert.equal(hits.length % 2, 0, `引号命中应为偶数：${t}`)
  }
})

test('Q4 R-QUOTE-CURLY：英寸/开本 + 后文引号（28 句）：英寸不动、后文引号全对', () => {
  const cases: Array<[string, string]> = [
    ['屏幕 5" 的机型，宣传语是"轻薄如纸"。', '屏幕 5" 的机型，宣传语是“轻薄如纸”。'],
    ['5"和7"的屏幕，他说"你好"。', '5"和7"的屏幕，他说“你好”。'],
    ['5"×7"的照片，题为"冬日"。', '5"×7"的照片，题为“冬日”。'],
    ['本书开本 16"，书名题"地方文献研究"。', '本书开本 16"，书名题“地方文献研究”。'],
    ['12" 屏幕，号称"轻薄"。', '12" 屏幕，号称“轻薄”。'],
    ['尺寸 5" 与 7"，另有"10"寸型号。', '尺寸 5" 与 7"，另有“10”寸型号。'],
    ['直径 5" 的管，标注"合格"。', '直径 5" 的管，标注“合格”。'],
    ['机身 4" 屏幕，口号是"掌上办公"。', '机身 4" 屏幕，口号是“掌上办公”。'],
    ['磁盘 3.5"，称"软盘"。', '磁盘 3.5"，称“软盘”。'],
    ['开本 16" 的精装本，封面题"地方志"。', '开本 16" 的精装本，封面题“地方志”。'],
    ['7" 的屏幕，主打"便携"。', '7" 的屏幕，主打“便携”。'],
    ['10" 的平板，售价"一千元"。', '10" 的平板，售价“一千元”。'],
    ['15" 的显示器，号称"护眼"。', '15" 的显示器，号称“护眼”。'],
    ['5" 的照片，题为"春"。', '5" 的照片，题为“春”。'],
    ['5" 屏幕，主打"轻薄"，另有"高亮"版本。', '5" 屏幕，主打“轻薄”，另有“高亮”版本。'],
    ['屏幕 5" 的机型，宣传语是"轻薄如纸"，售价"千元"。', '屏幕 5" 的机型，宣传语是“轻薄如纸”，售价“千元”。'],
    ['5" 和 7" 的屏幕，分别称"小屏"与"大屏"。', '5" 和 7" 的屏幕，分别称“小屏”与“大屏”。'],
    ['开本 16"，印数"三千"。', '开本 16"，印数“三千”。'],
    ['直径 5" 的管，标注"合格"，另有"待检"。', '直径 5" 的管，标注“合格”，另有“待检”。'],
    ['5"×7" 的照片，题为"冬日"，作者"张三"。', '5"×7" 的照片，题为“冬日”，作者“张三”。'],
    ['机身 4" 屏幕，口号是"掌上办公"，卖点"长续航"。', '机身 4" 屏幕，口号是“掌上办公”，卖点“长续航”。'],
    ['磁盘 3.5"，称"软盘"，容量"1.44MB"。', '磁盘 3.5"，称“软盘”，容量“1.44MB”。'],
    ['屏幕 5" 的机型，宣传语是"轻薄如纸"——"值得拥有"。', '屏幕 5" 的机型，宣传语是“轻薄如纸”——“值得拥有”。'],
    ['5" 屏与 7" 屏，分别主打"小巧"和"大屏"。', '5" 屏与 7" 屏，分别主打“小巧”和“大屏”。'],
    ['屏幕5"的机型号称"高清"。', '屏幕5"的机型号称“高清”。'],
    ['3.5"的软盘称为"软盘"。', '3.5"的软盘称为“软盘”。'],
    ['5"的屏幕另称"小屏"。', '5"的屏幕另称“小屏”。'],
    ['孔径3"的孔记为"甲孔"。', '孔径3"的孔记为“甲孔”。'],
  ]
  for (const [t, want] of cases) {
    const { hits, after } = assertConverges('R-QUOTE-CURLY', t)
    assert.equal(after, want, t)
    assert.equal(hits.length % 2, 0, `引号命中应为偶数：${t}`)
  }
})

test('Q4b 无空格英寸 / 小数英寸：5"的屏幕另称"小屏"。 等（最终算法默认英寸分支）', () => {
  const cases: Array<[string, string]> = [
    ['屏幕5"的机型号称"高清"。', '屏幕5"的机型号称“高清”。'],
    ['3.5"的软盘称为"软盘"。', '3.5"的软盘称为“软盘”。'],
    ['5"的屏幕另称"小屏"。', '5"的屏幕另称“小屏”。'],
    ['孔径3"的孔记为"甲孔"。', '孔径3"的孔记为“甲孔”。'],
  ]
  for (const [t, want] of cases) {
    const { hits, after } = assertConverges('R-QUOTE-CURLY', t)
    assert.equal(after, want, t)
    assert.equal(hits.length % 2, 0, `引号命中应为偶数：${t}`)
  }
})

test('Q4c 3 位英寸（125" / 100" / 150"）不被当年份：英寸不动、后文引号全对', () => {
  const cases: Array<[string, string]> = [
    ['125" 屏幕的投影，宣传为"巨幕"。', '125" 屏幕的投影，宣传为“巨幕”。'],
    ['100" 电视的卖点是"大屏"。', '100" 电视的卖点是“大屏”。'],
    ['150" 的屏幕属于"巨幕"。', '150" 的屏幕属于“巨幕”。'],
  ]
  for (const [t, want] of cases) {
    const { hits, after } = assertConverges('R-QUOTE-CURLY', t)
    assert.equal(after, want, t)
    assert.equal(hits.length % 2, 0, `引号命中应为偶数：${t}`)
  }
})

test('Q3b 枚举形态：1"甲"和2"乙" / 1"甲"、2"乙"、3"丙" 都是开引号；非枚举的英寸不乱判', () => {
  const cases: Array<[string, string]> = [
    ['1"甲"和2"乙"', '1“甲”和2“乙”'],
    ['1"甲"、2"乙"、3"丙"', '1“甲”、2“乙”、3“丙”'],
    ['步骤 1"甲"、2"乙"、3"丙"。', '步骤 1“甲”、2“乙”、3“丙”。'],
  ]
  for (const [t, want] of cases) {
    const { hits, after } = assertConverges('R-QUOTE-CURLY', t)
    assert.equal(after, want, t)
    assert.equal(hits.length % 2, 0, `引号命中应为偶数：${t}`)
  }
})

test('Q3/B5/M3 英寸边界：无后文引号的英寸仍 0 命中', () => {
  for (const t of ['5"和7"的屏幕', '5"×7"的屏幕', '屏幕 5" 与 7" 两种', '12" 屏幕', '125" 屏幕', '5"×7"']) {
    assert.deepEqual(scan('R-QUOTE-CURLY', t), [], t)
  }
  assert.deepEqual(scan('R-QUOTE-CURLY', '他说""你好""'), [])
})

// ------------------------------------------------------------ rev-b2-01b round2（Q1/Q2/M1/M2/M3）

test('Q2 多作者无序号题录：R-PUNCT-WIDTH / R-NUM-THOUSAND 均 0 命中', () => {
  const refs = [
    '张三，李四. 地方文献研究[M]. 北京: 国家图书馆出版社, 2021.',
    '张三，李四. 题名[J]. 期刊, 2021, 66(3): 45-53.',
    '张三，李四，王五. 题名[M]. 北京: 出版社, 2020.',
    '张三，李四. 题名[M]. 北京：出版社，2021。',
    '张三，李四. 题名[M]. 北京: 出版社, 2021. 该书被广泛引用。',
  ]
  for (const line of refs) {
    assert.deepEqual(scan('R-PUNCT-WIDTH', line), [], line)
    assert.deepEqual(scan('R-NUM-THOUSAND', line), [], line)
  }
  // B7 原反例仍成立：散文行只报逗号
  const hits = scan('R-PUNCT-WIDTH', '本节讨论模型 [M] 的适用性,相关研究始于 2020.')
  assert.equal(hits.length, 1)
  assert.equal(hits[0]!.old, ',')
})

test('M1 自已 右 guard 已删：自已经常 / 自已有一辆车 → 仍 error；各自已/独自已/亲自已 跳过', () => {
  for (const t of ['他自已经常迟到。', '他自已有一辆车。', '这是自已经济的写照。']) {
    const hits = scan('R-TYPO-PAIR', t)
    assert.equal(hits.length, 1, t)
    assert.equal(hits[0]!.old, '自已')
    assert.equal(hits[0]!.newText, '自己')
    assert.equal(hits[0]!.triage, 'error')
  }
  for (const t of ['各省份各自已完成', '他独自已承担', '研究者亲自已完成校对', '各自已有一套标准']) {
    assert.deepEqual(scan('R-TYPO-PAIR', t), [], t)
  }
})

test('M2 R-SPACE-CJK-LATIN 标签字母对称：表A与表B 不改；第3章A → 第3章 A', () => {
  assert.deepEqual(scan('R-SPACE-CJK-LATIN', '表A与表B'), [])
  assert.deepEqual(scan('R-SPACE-CJK-LATIN', '表A.1 与表B.2'), [])
  const h = scan('R-SPACE-CJK-LATIN', '第3章A')
  assert.deepEqual(olds(h), ['章A'])
  assert.equal(applyRuleHits('第3章A', h), '第3章 A')
  const h2 = scan('R-SPACE-CJK-LATIN', '第3章ABC')
  assert.deepEqual(olds(h2), ['章A'])
  // 标签字母两侧对称豁免：表A反映了结果 也按标签处理（宁可不报）；普通中文-英文混排仍报
  assert.deepEqual(scan('R-SPACE-CJK-LATIN', '表A反映了结果'), [])
  assert.equal(scan('R-SPACE-CJK-LATIN', '采用了Python语言')[0]?.old, '了P')
})

// ------------------------------------------------------------ lexicon

test('lexicon：loadLexicon 默认读仓库 lexicon/ + state（存在才读），条数达标', () => {
  const lex = loadLexicon()
  const stats = lexiconStats(lex)
  assert.ok(stats.typoPairs >= 40, `混淆对/异形词应 ≥40，实际 ${stats.typoPairs}`)
  assert.ok(stats.bannedWords >= 10, `规范词应 ≥10，实际 ${stats.bannedWords}`)
  assert.ok(stats.units >= 20, `单位表应 ≥20，实际 ${stats.units}`)
  assert.ok(lex.sources.some((s) => s.includes('混淆对表.tsv')))
  assert.ok(lex.sources.some((s) => s.includes('异形词.tsv')))
  assert.ok(lex.sources.some((s) => s.includes('规范词.tsv')))
  assert.ok(lex.sources.some((s) => s.includes('单位表.tsv')))
  assert.deepEqual(lex.warnings, [])
  // 关键条目确实在
  assert.ok(lex.typoPairs.some((p) => p.wrong === '做为' && p.right === '作为'))
  assert.ok(lex.typoPairs.some((p) => p.wrong === '既使' && p.right === '即使'))
  assert.ok(lex.typoPairs.some((p) => p.wrong === '帐号' && p.right === '账号'))
  assert.ok(lex.bannedWords.some((b) => b.word === '进行' && b.kind === 'caution'))
  assert.equal(lookupUnit(lex, 'km')?.space, 'space')
  assert.equal(lookupUnit(lex, '℃')?.space, 'none')
  assert.equal(lookupUnit(lex, '%')?.space, 'none')
  assert.equal(lookupUnitByName(lex, '千米')?.symbol, 'km')
  assert.equal(lookupUnit(lex, '不存在单位'), undefined)
})

test('lexicon：findTypoHits 最长优先、不重叠；findBannedHits 只出词表词', () => {
  const lex = loadLexicon()
  const hits = findTypoHits('他做为代表发言', lex)
  assert.equal(hits.length, 1)
  assert.equal(typoEntryKey(hits[0]!.pair), '做为→作为')
  assert.equal(findTypoHits('访问 http://a.b/做为', lex).length, 0)
  assert.equal(findBannedHits('我们进行讨论', lex).length, 1)
  assert.equal(findBannedHits('干净的话', lex).length, 0)
})

test('lexicon：loadLexicon(dir) 读自定义目录；state 社内词库（kind typo|banned|caution）追加生效', () => {
  const dir = mkdtempSync(join(tmpdir(), 'br-lex-'))
  try {
    writeFileSync(join(dir, '混淆对表.tsv'), '# wrong\tright\treason\n龟甲\t龟甲\tok\n错字甲\t正字甲\t测试\n')
    writeFileSync(join(dir, '异形词.tsv'), '错字乙\t正字乙\t测试\n')
    writeFileSync(join(dir, '规范词.tsv'), '禁用词\tbanned\t测试\n慎用词\tcaution\t测试\n')
    writeFileSync(join(dir, '单位表.tsv'), 'kg\t千克\tspace\tkg\t\n℃\t摄氏度\tnone\t℃\t\n')
    writeFileSync(join(dir, '社内词库.tsv'), 'typo\t社内错\t社内对\t测试\nbanned\t社内禁\t\t测试\ncaution\t社内慎\t\t测试\n')
    clearLexiconCache()
    const lex = loadLexicon(dir)
    assert.ok(lex.typoPairs.some((p) => p.wrong === '错字甲' && p.right === '正字甲' && p.kind === 'confusion'))
    assert.ok(lex.typoPairs.some((p) => p.wrong === '错字乙' && p.kind === 'heteronym'))
    assert.ok(lex.typoPairs.some((p) => p.wrong === '社内错' && p.right === '社内对' && p.kind === 'custom'))
    assert.equal(lex.typoPairs.filter((p) => p.wrong === '龟甲').length, 0, 'wrong===right 的行丢弃')
    assert.ok(lex.bannedWords.some((b) => b.word === '社内禁' && b.kind === 'banned'))
    assert.ok(lex.bannedWords.some((b) => b.word === '社内慎' && b.kind === 'caution'))
    assert.equal(lex.units.length, 2)
    assert.deepEqual(lex.warnings, [])
    // 规则用自建词库扫描
    const hits = getRule('R-TYPO-PAIR')!.scan('这里有社内错', { lexicon: lex })
    assert.equal(hits[0]!.newText, '社内对')
  } finally {
    clearLexiconCache()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('lexicon：parseTsv 跳过 # 注释与空行；坏行记 warnings 不抛', () => {
  const rows = parseTsv('# 注释\n# 表头\n\n甲\t乙\t理由\n')
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0]!.cells, ['甲', '乙', '理由'])
  const dir = mkdtempSync(join(tmpdir(), 'br-lex2-'))
  try {
    writeFileSync(join(dir, '规范词.tsv'), '好好\tnot-a-kind\t理由\n缺列\n')
    clearLexiconCache()
    const lex = loadLexicon(dir, { stateFile: null })
    assert.equal(lex.bannedWords.length, 0)
    assert.ok(lex.warnings.length >= 1, '坏行应记 warnings')
  } finally {
    clearLexiconCache()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

// ------------------------------------------------------------ 锚点与替换安全回归（2026-12-25）

test('R-NUM-THOUSAND：1900 年前历史年份（夹注/区间/前导词）与国内行业标准号（CY/T、GF、JJF、DB11/T）不加千分位', () => {
  const safe = [
    '乾隆四十年（1775）刊行',
    '清代（1644—1911）财政制度',
    '鸦片战争至五四运动（1840—1919）',
    '引自（王先谦，1891）',
    '于 1898 颁布诏书',
    '依据 GF 1001—2001 执行',
    '依据 CY/T 1001—2020 规范',
    '参照 JJF 1059 评定不确定度',
    '地方标准 DB11/T 1234 规定',
  ]
  for (const t of safe) {
    assert.deepEqual(scan('R-NUM-THOUSAND', t), [], t)
  }
  // 非年份量值仍须报千分位
  assert.equal(scan('R-NUM-THOUSAND', '共收录 1775 册')[0]?.newText, '1,775')
  assert.equal(scan('R-NUM-THOUSAND', '样本 1644 个')[0]?.newText, '1,644')
})

test('R-ELLIPSIS / R-DASH：3 个及以上奇数连打归一为标准 2 个（…… / ——），不再越改越多', () => {
  const e3 = assertConverges('R-ELLIPSIS', '等等………结束')
  assert.equal(e3.hits.length, 1)
  assert.equal(e3.hits[0]!.old, '………')
  assert.equal(e3.hits[0]!.newText, '……')
  assert.equal(e3.after, '等等……结束')

  const e5 = assertConverges('R-ELLIPSIS', '等等……………结束')
  assert.equal(e5.after, '等等……结束')

  const d3 = assertConverges('R-DASH', '他说———这是错的')
  assert.equal(d3.hits.length, 1)
  assert.equal(d3.hits[0]!.old, '———')
  assert.equal(d3.hits[0]!.newText, '——')
  assert.equal(d3.after, '他说——这是错的')
})

test('D-090 R-DASH：名称/事名连接号（一字线）不报；真破折号 -- / 带空格 — / ——— 仍报', () => {
  for (const t of ['《“先锋—2011”联训演习引发工', '形成“情况预知—过程评价—效果反馈”的教学闭环', '2020—2026 年', '20—30%']) {
    assert.deepEqual(scan('R-DASH', t), [], t)
  }
  assert.equal(scan('R-DASH', '他说--这是错的')[0]?.newText, '——')
  assert.equal(scan('R-DASH', '他说—这是对的')[0]?.newText, '——')
  assert.equal(scan('R-DASH', '他说———这是错的')[0]?.newText, '——')
})

test('D-092 R-NUM-THOUSAND：题录年份（期号）与出版社出版年不加千分位', () => {
  assert.deepEqual(scan('R-NUM-THOUSAND', '新闻战线，1983（1）39'), [])
  assert.deepEqual(scan('R-NUM-THOUSAND', '新闻与传播研究，2000（4）42'), [])
  assert.deepEqual(scan('R-NUM-THOUSAND', '范荣康新闻评论学［北京：人民日报出版社，1988.'), [])
  // 正文数量仍报
  assert.equal(scan('R-NUM-THOUSAND', '共 1988 册')[0]?.newText, '1,988')
})

test('D-100 R-SPACE-REDUNDANT：中文全角标点后单个半角空格确定性清理', () => {
  const r = assertConverges('R-SPACE-REDUNDANT', '土瓜湾， 一条小街。 （本题22分）')
  assert.equal(r.hits.length, 2)
  assert.equal(r.after, '土瓜湾，一条小街。（本题22分）')
})

test('D-100 R-DASH：解释性单破折号检出，代号数字与对称名词链零误报', () => {
  const r = assertConverges('R-DASH', '极具现代气息—一支支三维打印机打印出来的笔杆')
  assert.equal(r.hits[0]?.old, '—')
  assert.equal(r.hits[0]?.newText, '——')
  assert.deepEqual(scan('R-DASH', '“先锋—2011”演习'), [])
  assert.deepEqual(scan('R-DASH', '情况预知—过程评价—效果反馈'), [])
})

test('D-104 R-TYPO-PAIR：沟画/藩离/返哺/二名多译四词全命中且为 error', () => {
  const text = '沟画清楚，打破部门藩离，实现数据返哺，避免二名多译'
  const hits = scan('R-TYPO-PAIR', text)
  assertHitInvariants(text, hits, 'R-TYPO-PAIR')
  assert.deepEqual(hits.map(h => [h.old, h.newText, h.triage]), [
    ['沟画', '勾画', 'error'],
    ['藩离', '藩篱', 'error'],
    ['返哺', '反哺', 'error'],
    ['二名多译', '一名多译', 'error'],
  ])
})

test('D-106 R-NUM-THOUSAND 英文日期年份与 R-DASH 西文标题破折号豁免', () => {
  assert.deepEqual(scan('R-NUM-THOUSAND', 'She gave a talk on June 15, 2020, in Seattle.'), [])
  assert.deepEqual(scan('R-DASH', 'Copyediting Quiz, Part 1 — 待编辑句子'), [])
  assert.equal(scan('R-DASH', '他说—这是对的')[0]?.newText, '——')
})
