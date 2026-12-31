/**
 * tests/space-real.test.ts —— D-088 真实书稿数字串空格误报护栏。
 *
 * R-SPACE-CJK-LATIN 原实现对连续多位数逐位切「汉字↔数字」边界
 * （「至20世纪20时代」→「至 2 0 世 纪 2 0 时 代」），真实 111 页 .doc 493 条 /
 * 170 页方正 PDF 525 条几乎全为该类碎片误报。D-088：在**不改单数字/独立数字串口径**
 * 的前提下，对「多位数紧邻量词/编号外端」的碎片边界豁免。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scanWith } from '../src/mechanical/rules/index.ts'

const scan = (t: string): string[] => scanWith('R-SPACE-CJK-LATIN', t).map(h => h.old)

test('D-088 多位数与量词/编号紧邻的碎片边界不报', () => {
  for (const t of [
    '电讯稿写作日趋成熟，至20世纪20时代，消息已成为大众传媒',
    '在事件发生不到10分钟，国内新闻网站便出现',
    '全军启动826门军事职业教育重点课程建设',
    '评论3种体裁，研究常见选题',
    '海军大连舰艇学院2014级新学员',
    '无人机运用工程系1名教员和6名学员组成的代表队',
  ]) {
    assert.deepEqual(scan(t), [], t)
  }
})

test('D-088 单数字/中文英文混排仍按原口径加空格（不放宽）', () => {
  assert.ok(scan('中文English混排12数字').includes('排1'))
  assert.ok(scan('中文ABC混排').includes('文A'))
  assert.deepEqual(scan('2026年10月'), [])
  assert.deepEqual(scan('共12章'), [])
})

test('D-091 数量短语的数字串不切碎片空格（年龄/课程/多年/百分比/的字结构）', () => {
  for (const t of [
    '某大学27岁博士生汤俊获国际大奖',
    '建成69门智慧教学课程',
    '55岁的卡拉斯当时正驾车',
    '此后10多年间，刘忠率领团队',
    '这是该奖项设立30多年来',
    '论文比例较上一年下降50%',
    '短短5句话、178个字',
  ]) {
    assert.deepEqual(scan(t), [], t)
  }
})

test('D-091 单数字/独立数字串与中英混排仍按原口径加空格', () => {
  assert.ok(scan('中文English混排123数字').includes('排1'))
  assert.ok(scan('中文ABC混排').includes('文A'))
  assert.deepEqual(scan('2026年10月'), [])
  assert.deepEqual(scan('共12章'), [])
})

test('D-100 R-SPACE-CJK-LATIN：代际/装帧/折扣/时段后缀豁免，独立中英数字仍报', () => {
  for (const t of ['“80后”的儿子', '90后', '00后', '16开', '8折', '7成', '2020年初', '19世纪末', '360度']) {
    assert.deepEqual(scan(t), [], t)
  }
  assert.ok(scan('混排123数字').includes('排1'))
  assert.ok(scan('中文A英文').some(h => h.includes('A')))
})

test('D-102 R-SPACE-CJK-LATIN：汉字数词位（十百千万亿）与概数前缀不拆「近 3 十」', () => {
  for (const t of ['近3十年来，我们经历了一场创新革命', '约5万人', '产值超3亿元', '达2千万元']) {
    assert.deepEqual(scan(t), [], t)
  }
  assert.ok(scan('中文English混排12数字').includes('排1'))
  assert.ok(scan('混排123数字').includes('排1'))
  assert.ok(scan('避免CE那样').some(h => h.includes('免C')))
})

test('D-106 R-SPACE-CJK-LATIN：量词/编号/xx 占位符/数值引导词+单位全豁免', () => {
  for (const t of [
    '中国民众伤亡3120人',
    '【例1】与【原始稿2】（8段）',
    'xx市xx县从x月x日开始',
    '盛会32场、晚8点、2例',
    '在1994—2007年产量达3 300MW，大于4 kW',
    '约为15%',
  ]) {
    assert.deepEqual(scan(t), [], t)
  }
  assert.ok(scan('混排123数字').includes('排1'))
})
