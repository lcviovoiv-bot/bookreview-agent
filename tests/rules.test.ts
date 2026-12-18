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
  const { hits, after } = assertConverges('R-SPACE-CJK-LATIN', '中文English混排123数字')
  assert.ok(hits.length >= 2)
  assert.equal(after, '中文 English 混排 123 数字')
  // 已加空格的 0 命中
  assert.deepEqual(scan('R-SPACE-CJK-LATIN', '中文 English 混排 123 数字'), [])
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

test('R-TYPO-PAIR 正例：做为→作为、既使→即使、帐号→账号（来自 lexicon TSV）', () => {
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
  assert.equal(a.hits[0]!.triage, 'error')
})

test('R-TYPO-PAIR 反例：正确写法、URL、代码内不报', () => {
  assert.deepEqual(scan('R-TYPO-PAIR', '他作为代表发言，已然如此'), [])
  assert.deepEqual(scan('R-TYPO-PAIR', '访问 http://a.b/做为 不报'), [])
  assert.deepEqual(scan('R-TYPO-PAIR', '代码 `做为` 内不报'), [])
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
    rmSync(dir, { recursive: true, force: true })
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
    rmSync(dir, { recursive: true, force: true })
  }
})
