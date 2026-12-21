/**
 * src/mechanical/etype-map.ts —— 方正 `etype` 设置面板 13 项 ↔ bookreview 检查器对照表工件。
 *
 * 来源：docs/plan/bookreview建设方案_大模型替代版_v1.7.md §4 行 181 / 183–201（取自 Notion 09 取证）。
 * 首版覆盖率 11/13（84.6%），2 项待补：译文检查、不规范名词（报告 §9.2 与 §12 披露）。
 *
 * 本模块是 coverage 数字的**单一来源**：report 层（ctx.etype）与 eval/ci-assert 静态断言都从 `coverage()` 计算，
 * 不再由 render-md 硬编码 `{covered:11,total:13,gaps:[...]}`。罗马数字规范性（表第 3 项）由
 * `R-SEQ-STYLE` 的罗马数字序列检查真实覆盖（不新增冻结 R-* id）。
 *
 * 契约：export const ETYPE_MAP（13 项）/ coverage() / checkEtypeCoverage() / ETYPE_GAP_NAMES。
 * checkEtypeCoverage() 供 lead 在 eval/ci-assert.ts 里接入静态门禁（本任务不改 ci-assert.ts）。
 * 运行时：Node 24 原生 TS（仅可擦除语法），零外部依赖。
 */

/** 对照表单项：序号 / 方正检查项 / bookreview 实现说明 / 是否覆盖 / 落点。 */
export interface EtypeEntry {
  no: number
  name: string
  implementation: string
  covered: boolean
  location: string
}

/**
 * 13 项对照表（顺序与方案 §4 行 185–197 逐项一致）。
 * 「罗马数字规范性」→ R-SEQ-STYLE（本任务 m-3 补齐真实罗马数字正则检查，覆盖项保持 covered）。
 * 「译文检查」「不规范名词」两项如实标 gap（语义项仅 advice / K 包覆盖率随包增长）。
 */
export const ETYPE_MAP: readonly EtypeEntry[] = [
  { no: 1, name: '的地得检查', implementation: '混淆对表「的地得」子表 + PROOF_BOOK（type: collocation）复核', covered: true, location: 'L1 词表 + L2.5' },
  { no: 2, name: '做-作混淆', implementation: '混淆对表', covered: true, location: 'L1 词表' },
  { no: 3, name: '罗马数字规范性', implementation: 'R-SEQ-STYLE 罗马数字序列正则 + 层级一致检查', covered: true, location: 'L1 规则（style.ts）' },
  { no: 4, name: '易混淆词', implementation: '混淆对表 + 社内词库', covered: true, location: 'L1 词表' },
  { no: 5, name: '标点使用不当', implementation: '标点规则集（GB/T 15834）', covered: true, location: 'L1 规则' },
  { no: 6, name: '译文检查', implementation: '译文整句润色 / 译名一致属语义项，首版仅 advice（C 类）', covered: false, location: 'L2（C 类）' },
  { no: 7, name: '非推荐词', implementation: 'M-K1 通用规范汉字表 / 第一批异形词表 + 禁用慎用词', covered: true, location: 'K 字面 + L1' },
  { no: 8, name: '不规范名词', implementation: 'M-K1 国标术语表（首版仅常用学科，覆盖率随包增长）', covered: false, location: 'K 字面' },
  { no: 9, name: '提及政要', implementation: 'M-K2 领导人名录制 → rule_k / pending', covered: true, location: 'K 字面' },
  { no: 10, name: '敏感人物', implementation: 'M-K2 敏感人物名录 → rule_k / pending', covered: true, location: 'K 字面' },
  { no: 11, name: '语义重复', implementation: '13 字 shingle 重复指纹（机械）+ C 类语义重复', covered: true, location: 'L1 机械 + L2' },
  { no: 12, name: '一致性检查', implementation: '跨章台账（术语 / 数字 / 人名 / 日期机械比对）', covered: true, location: 'L1 跨章 + S6' },
  { no: 13, name: '多余空格', implementation: '空格规则（全半角 / 冗余空白）', covered: true, location: 'L1 规则' },
]

/** 报告披露用的 2 项待补名称（从表计算，不作为硬编码真相）。 */
export const ETYPE_GAP_NAMES: readonly string[] = ETYPE_MAP.filter(e => !e.covered).map(e => e.name)

export interface EtypeCoverage {
  covered: number
  total: number
  gaps: string[]
  /** 小数覆盖率（covered/total） */
  ratio: number
}

/** 从 ETYPE_MAP 计算覆盖数字（报告 ctx.etype 与门禁共用；无硬编码数字）。 */
export function coverage(): EtypeCoverage {
  const total = ETYPE_MAP.length
  const covered = ETYPE_MAP.filter(e => e.covered).length
  return { covered, total, gaps: ETYPE_MAP.filter(e => !e.covered).map(e => e.name), ratio: total === 0 ? 0 : covered / total }
}

/**
 * eval/ci-assert.ts 可复用的静态门禁检查函数（lead 接入）。
 * 判据：表存在（total===13）、序号 1..13 连续且唯一、覆盖率 ≥11/13、gap 恰为方案两项。
 * 返回 `{ ok: true }` 或 `{ ok: false, reasons: [...] }`，不抛、不依赖 fs/网络。
 */
export function checkEtypeCoverage(map: readonly EtypeEntry[] = ETYPE_MAP): { ok: boolean; reasons: string[] } {
  const reasons: string[] = []
  if (map.length !== 13) reasons.push(`etype 对照表应为 13 项，实测 ${map.length}`)
  const nos = map.map(e => e.no).sort((a, b) => a - b)
  for (let i = 0; i < 13; i++) if (nos[i] !== i + 1) { reasons.push(`序号应为 1..13 连续唯一，实测 ${nos.join(',')}`); break }
  const covered = map.filter(e => e.covered).length
  if (covered < 11) reasons.push(`覆盖率应 ≥11/13，实测 ${covered}/${map.length}`)
  const gaps = map.filter(e => !e.covered).map(e => e.name)
  const expectedGaps = ['译文检查', '不规范名词']
  if (JSON.stringify(gaps) !== JSON.stringify(expectedGaps)) reasons.push(`待补项应为 ${expectedGaps.join('、')}，实测 ${gaps.join('、') || '无'}`)
  return { ok: reasons.length === 0, reasons }
}
