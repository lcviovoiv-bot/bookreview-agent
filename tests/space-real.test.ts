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
