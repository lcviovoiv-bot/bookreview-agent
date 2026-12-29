/**
 * tests/academic.test.ts —— D-078 学术/理工科高价值缺口检查器回归测试。
 *
 * 覆盖：
 *  - 参考文献语义级缺陷（作者乱码/占位符/页码 0- / 挤压数字 / 期刊缺卷期页）；
 *  - 统计方法声明缺口（章级统计结论无方法）与负值 R²；
 *  - 正文与表/图题数值方向矛盾、图题单位冲突、公式变量释义缺失；
 *  - PDF 字体嵌入损坏「■」与内部修订备注；
 *  - 重复定式空格密度聚合提示；
 *  - 误报护栏：普通叙述「显著降低门槛」不报、统计方法齐全不报、正常中英文不报；
 *  - 所有 finding 的 anchor 不变量（old === block.text.slice(charStart, charEnd)）与确定性。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { BookBlock, BookMap } from '../src/contracts.ts'
import { SCHEMA_VERSION } from '../src/contracts.ts'
import { runRefsAudit } from '../src/mechanical/checkers/refs.ts'
import {
  checkAcademicIntegrity,
  checkStatisticalReporting,
  checkTableTextContradiction,
  checkFigureFormulaIntegrity,
  checkPdfProductionSignals,
  checkFormulaicDensity,
} from '../src/mechanical/checkers/academic.ts'
import {
  checkAcademicManuscript,
  checkNamedMetricConflicts,
  checkStudyScaleConflict,
  checkEffectiveSampleUnit,
  checkMarkupResiduals,
  checkMcNemarPowerClaim,
  mcnemarRequiredPairs,
} from '../src/mechanical/checkers/academic-manuscript.ts'
import { runMechanical } from '../src/mechanical/index.ts'
import type { MechFinding } from '../src/mechanical/types.ts'

function bmOf(texts: string[], type: BookBlock['type'] = 'paragraph'): BookMap {
  const blocks: BookBlock[] = texts.map((text, i) => ({
    blockId: `ch01.b${String(i + 1).padStart(3, '0')}`,
    chapterId: 'ch01',
    type,
    text,
    bookStart: 0,
    bookEnd: text.length,
  }))
  return {
    schemaVersion: SCHEMA_VERSION,
    source: 'md',
    sourcePath: '/synthetic/academic.md',
    sourceSha256: '0'.repeat(64),
    bookId: 'academic-test',
    title: '学术测试',
    chapters: [{ chapterId: 'ch01', title: '第1章', blockIds: blocks.map((b) => b.blockId), charCount: blocks.reduce((n, b) => n + b.text.length, 0) }],
    blocks,
    notes: [],
  }
}

function assertAnchors(bm: BookMap, findings: MechFinding[]): void {
  const byId = new Map(bm.blocks.map((b) => [b.blockId, b.text]))
  for (const f of findings) {
    const text = byId.get(f.blockId)
    assert.ok(text !== undefined, `blockId ${f.blockId} 存在`)
    assert.ok(f.charStart >= 0 && f.charEnd <= text.length && f.charEnd > f.charStart, `${f.ruleId} 区间合法`)
    assert.equal(f.old, text.slice(f.charStart, f.charEnd), `${f.ruleId} old === slice`)
  }
}

// ---------------------------------------------------------------- 题录语义级

test('D-078 题录语义缺陷：占位符 / 作者乱码 / 页码 0- / 挤压数字 / 期刊缺卷期页', () => {
  const bm = bmOf([
    '[1] (none), (Complete). 某研究[J]. 森林生态, 2020, 12(3): 40-48.',
    '[2] A H a L V G, B C D E F. Soil carbon dynamics[J]. Forest Ecology, 2019, 20: 0-153.',
    '[3] Andrews S S, Karlen D L, Mitchell J P. Crop residue[J]. Soil Science, 1994, 156: 000094-99.',
    '[4] Some Author. A paper[J]. Journal of Ecology, 2021.',
  ], 'reference')
  const { findings } = runRefsAudit(bm)
  assertAnchors(bm, findings)
  const byOld = (s: string) => findings.find((f) => f.old.includes(s) && f.ruleId === 'C-REF-FORMAT')
  assert.match(byOld('(none)')?.message ?? '', /占位文本/)
  assert.match(byOld('A H a L V G')?.message ?? '', /页码起始为 0/)
  assert.match(byOld('000094-99')?.message ?? '', /挤压数字/)
  assert.match(byOld('Journal of Ecology')?.message ?? '', /缺卷、期、页码/)
  assert.ok(findings.filter((f) => f.ruleId === 'C-REF-FORMAT').every((f) => f.triage === 'suspected' || f.triage === 'hint'))
  assert.ok(findings.filter((f) => f.ruleId === 'C-REF-FORMAT').every((f) => f.severity !== 'BLOCKER' && f.severity !== 'CRITICAL'))
})

test('D-078 题录正常条目不误报', () => {
  const bm = bmOf([
    '[1] Andrews S S, Karlen D L, Mitchell J P. Crop residue management[J]. Soil Science, 1994, 156(2): 94-99.',
  ], 'reference')
  const { findings } = runRefsAudit(bm)
  assert.equal(findings.filter((f) => f.ruleId === 'C-REF-FORMAT').length, 0)
})

test('D-078 止页待补「82-」与期刊缺页码明确提示', () => {
  const bm = bmOf([
    '[1] 刘广东, 杨石华. 从区域传播效率到全球知识共享[J]. 出版发行研究, 2025, 4: 82-.',
    '[2] 刘广东. 平台化出版[J]. 现代出版, 2025, 3.',
  ], 'reference')
  const { findings } = runRefsAudit(bm)
  const fmt = findings.filter((f) => f.ruleId === 'C-REF-FORMAT')
  assertAnchors(bm, fmt)
  assert.equal(fmt.length, 2)
  assert.match(fmt[0]?.message ?? '', /止页待补/)
  assert.match(fmt[1]?.message ?? '', /缺页码/)
})

// ---------------------------------------------------------------- 统计与一致性

test('D-078 统计方法声明缺口：章内有统计结论但无方法/样本量 → suspected', () => {
  const bm = bmOf([
    '不同林龄处理间差异显著（p < 0.05），初始养分含量随分解年限变化。',
    '本研究采用空间代替时间法开展野外调查。',
  ])
  const fs = checkStatisticalReporting(bm)
  assertAnchors(bm, fs)
  assert.equal(fs.length, 1)
  assert.equal(fs[0]?.ruleId, 'C-ACAD-STAT')
  assert.equal(fs[0]?.triage, 'suspected')
})

test('D-078 统计方法齐全不误报；普通「显著降低」不误报', () => {
  const bm = bmOf([
    '采用单因素方差分析（One-way ANOVA，n=33，α=0.05）检验不同林龄差异；结果差异显著（p < 0.05）。',
    '数据整理与长期跟踪服务可以显著降低研究门槛。',
  ])
  assert.equal(checkStatisticalReporting(bm).length, 0)
})

test('D-078 负值 R² 直接标可疑', () => {
  const bm = bmOf(['Olson 零截距指数分解模型的拟合优度 R² = -3.793，需核对模型设定。'])
  const fs = checkStatisticalReporting(bm)
  assertAnchors(bm, fs)
  assert.ok(fs.some((f) => f.severity === 'MAJOR' && /负值/.test(f.message)))
})

test('D-078 正文与图表方向矛盾：同指标下表格上升、正文下降 → suspected', () => {
  const bm = bmOf([
    '表 3.2 不同土层有机碳含量随林龄变化呈上升趋势',
    '正文叙述：各土层有机碳含量随分解时间呈下降趋势。',
  ])
  const fs = checkTableTextContradiction(bm)
  assertAnchors(bm, fs)
  assert.equal(fs.length, 1)
  assert.equal(fs[0]?.ruleId, 'C-ACAD-TABLE')
  assert.equal(fs[0]?.severity, 'MAJOR')
})

test('D-078 双向自然表述不误报', () => {
  const bm = bmOf([
    '表 3.1 有机碳含量先上升后下降',
    '正文：有机碳含量随分解时间先上升后下降。',
  ])
  assert.equal(checkTableTextContradiction(bm).length, 0)
})

// ---------------------------------------------------------------- 图表/公式/PDF/降噪

test('D-078 图表公式完整性：图题单位冲突、公式变量释义缺失', () => {
  const bm = bmOf([
    '图 3.13 土壤有机碳含量（0.0-0.6 %）随分解时间变化',
    '公式（2.4）未给出式中变量说明：S、x、x0、b 的含义、取值与量纲均未交代。',
  ])
  const fs = checkFigureFormulaIntegrity(bm)
  assertAnchors(bm, fs)
  assert.ok(fs.some((f) => /坐标轴刻度/.test(f.message)))
  assert.ok(fs.some((f) => /公式（2.4）/.test(f.message)))
})

test('D-078 PDF 生产线索：连续缺字方框与内部修订备注', () => {
  const bm = bmOf([
    '分解过程中■■■养分释放规律见图 3.26。',
    '（内部修订备注 2021-04：此处待改，删除此段）',
  ])
  const fs = checkPdfProductionSignals(bm)
  assertAnchors(bm, fs)
  assert.ok(fs.some((f) => /字体嵌入/.test(f.message)))
  assert.ok(fs.some((f) => /内部修订/.test(f.message)))
})

test('D-078 重复定式条目密度聚合：同章 ≥20 处只出 1 条 hint', () => {
  const texts = Array.from({ length: 22 }, () => '中文与英文/数字之间应加一个空格。')
  const bm = bmOf(texts)
  const fs = checkFormulaicDensity(bm)
  assertAnchors(bm, fs)
  assert.equal(fs.length, 1)
  assert.equal(fs[0]?.triage, 'hint')
  assert.match(fs[0]?.message ?? '', /≥22 处/)
})

test('D-078 runMechanical 集成：academic 检查器注册、确定性、anchor 不变量', () => {
  const bm = bmOf([
    '[1] (none), (Complete). 某研究[J]. 森林生态, 2020: 0-153.',
    '不同林龄处理间差异显著（p < 0.05），但文中未交代统计方法。',
    '图 3.26 土壤养分含量（0.0-0.6 %）',
  ])
  const a = runMechanical(bm)
  const b = runMechanical(bm)
  assert.deepEqual(a, b)
  assert.equal(a.errors.length, 0)
  assert.ok(a.findings.some((f) => f.checkerId === 'academic'))
  assert.ok(a.findings.some((f) => f.ruleId === 'C-REF-FORMAT' && /占位文本/.test(f.message)))
  assertAnchors(bm, a.findings)
  assert.equal(checkAcademicIntegrity(bm).length > 0, true)
})

// ---------------------------------------------------------------- D-079 学术稿跨段数值/排版残留/统计口径

test('D-079 同指标跨段数值矛盾：对照臂 0.708 vs 0.625 被定位', () => {
  const bm = bmOf([
    '4.4 的证据型提问使两臂署名率同时抬升（对照臂 0.708、专业臂 0.167），对应意图效应。',
    '4.4 的证据型提问使两臂署名率同时抬升（对照臂 0.625、专业臂 0.167），对应意图效应。',
    '证据型 0.625（30/48）、定义型 0.438（21/48）。',
  ])
  const fs = checkNamedMetricConflicts(bm)
  assertAnchors(bm, fs)
  assert.equal(fs.length, 1)
  assert.equal(fs[0]?.ruleId, 'C-ACAD-NUM')
  assert.match(fs[0]?.message ?? '', /0\.708.*0\.625/)
})

test('D-079 研究设计规模前后不一致：四个引擎 vs 引擎覆盖三个', () => {
  const bm = bmOf([
    '在四个引擎（DeepSeek、通义千问、智谱 GLM、Kimi K3）采集 384 条答案。',
    '局限须与结论同读：引擎覆盖三个而内容平台入口（豆包）因配额中断仅完成 78%。',
  ])
  const fs = checkStudyScaleConflict(bm)
  assertAnchors(bm, fs)
  assert.equal(fs.length, 1)
  assert.match(fs[0]?.message ?? '', /引擎数前后不一致/)
})

test('D-079 有效样本与所需配对数单位混用', () => {
  const bm = bmOf(['ICC(1,1) 为 0.706，设计效应 3.12，有效样本约 123，仍高于所需配对数。'])
  const fs = checkEffectiveSampleUnit(bm)
  assertAnchors(bm, fs)
  assert.equal(fs.length, 1)
  assert.match(fs[0]?.message ?? '', /个体观测量纲/)
})

test('D-079 排版/源码残留：LaTeX 源码、Markdown 行内代码（负指数归 D-082 C-FORMAT-SCI）', () => {
  const bm = bmOf([
    '$\\text{Presence}_i=\\frac{1}{K}\\sum_{k}\\mathbf{1}[c_{ik}\\ge 1]$',
    '`` 用户提问 →〔发现：答案层完成〕→〔归属：是否署名〕 ``',
  ])
  const fs = checkMarkupResiduals(bm)
  assertAnchors(bm, fs)
  assert.ok(fs.some((f) => /LaTeX/.test(f.message)))
  assert.ok(fs.some((f) => /Markdown/.test(f.message)))
  assert.equal(checkMarkupResiduals(bmOf(['p=7.36×10⁻¹4；p=1.1×10⁻5'])).length, 0, 'D-082：负指数破损不重复报 suspected')
})

test('D-079 McNemar 样本量复算：ψ=1.6、π_D=0.35 约需 419 对，不是 107 对', () => {
  assert.ok(mcnemarRequiredPairs(1.6, 0.35) >= 415 && mcnemarRequiredPairs(1.6, 0.35) <= 425)
  const bm = bmOf(['以 McNemar 框架估算，双侧 α=0.05、功效 0.80、预期不一致对比例 0.35、不一致比 1.6 时，所需配对约 107 对。'])
  const fs = checkMcNemarPowerClaim(bm)
  assertAnchors(bm, fs)
  assert.equal(fs.length, 1)
  assert.equal(fs[0]?.ruleId, 'C-ACAD-POWER')
  assert.match(fs[0]?.message ?? '', /约需 419 对/)
})

test('D-079 误报护栏：同指标同值、正常指数、正确 McNemar 样本量不报', () => {
  const bm = bmOf([
    '证据型 0.625（30/48）、定义型 0.438（21/48）。',
    'p=7.36×10⁻¹⁴；p=1.1×10⁻⁵',
    '以 McNemar 框架估算，不一致比 1.6、不一致对比例 0.35，所需配对约 419 对。',
    '在四个引擎（DeepSeek、通义千问、智谱 GLM、Kimi K3）采集 384 条答案。',
  ])
  assert.equal(checkNamedMetricConflicts(bm).length, 0)
  assert.equal(checkStudyScaleConflict(bm).length, 0)
  assert.equal(checkMarkupResiduals(bm).length, 0)
  assert.equal(checkMcNemarPowerClaim(bm).length, 0)
})

test('D-079 runMechanical 集成：全部 6 类问题一次命中且确定性', () => {
  const bm = bmOf([
    '在四个引擎（DeepSeek、通义千问、智谱 GLM、Kimi K3）采集 384 条答案。',
    '局限：引擎覆盖三个而内容平台入口（豆包）因配额中断仅完成 78%。',
    'ICC(1,1) 为 0.706，设计效应 3.12，有效样本约 123，仍高于所需配对数。',
    '4.4 的证据型提问使两臂署名率同时抬升（对照臂 0.708、专业臂 0.167）。',
    '4.4 的证据型提问使两臂署名率同时抬升（对照臂 0.625、专业臂 0.167）。',
    '$\\text{Presence}_i$',
    '`` 用户提问 →〔发现〕→〔归属〕 ``',
    '以 McNemar 框架估算，预期不一致对比例 0.35、不一致比 1.6 时，所需配对约 107 对。',
  ])
  const a = runMechanical(bm)
  assert.deepEqual(a, runMechanical(bm))
  assert.equal(a.errors.length, 0)
  assertAnchors(bm, a.findings)
  const rules = new Set(a.findings.map((f) => f.ruleId))
  for (const r of ['C-ACAD-NUM', 'C-ACAD-MARKUP', 'C-ACAD-POWER']) assert.ok(rules.has(r), r)
  assert.equal(checkAcademicManuscript(bm).length >= 6, true)
})
