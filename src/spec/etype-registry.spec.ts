/**
 * src/spec/etype-registry.spec.ts —— v2.0 §3.6「Spec-as-Code」注册表之三：13 项 `etype` 映射 + 每项必中样本。
 *
 * 权威来源：docs/plan/bookreview建设方案_大模型替代版_v1.7.md §4 行 181 / 183–201（方正 etype 设置面板 13 项）；
 * 交叉校验对象：`src/mechanical/etype-map.ts`（`ETYPE_MAP` / `coverage()` / `checkEtypeCoverage()`）。
 *
 * ## 为什么要有「必中样本」
 * 首版曾出现「罗马数字漏写仍自称 11/13」——对照表里写 `covered: true`，实现里却没有对应检查，
 * 覆盖率数字是假的。本注册表把每一项的 `covered` 声明绑定到**可执行样本**：
 *   - `covered: true` 的项必须有一条样本，真实调用实现（规则 / 机械检查器 / K 包字面检查器）并断言命中；
 *   - `covered: false` 的项（方案如实披露的 2 项 gap）必须有一条**反证样本**：断言确定性层对该文本 0 命中，
 *     防止有人为了凑 13/13 悄悄把 gap 标成 covered 而实现并不存在。
 * `runEtypeSamples()` 在 ci-assert（`etype-samples`）与 tests/spec-contracts.test.ts 中真实执行，
 * 任何一项样本不中 → 门禁失败。**样本不中时覆盖率数字自动失效**，从机制上杜绝假覆盖。
 *
 * 约束：零外部依赖；只用可擦除 TS 语法；样本全部确定性（不调模型、不依赖时间/网络）。
 */
import type { BookBlock, BookMap } from '../contracts.ts'
import type { LoadedPack, PackEntry, PackId } from '../pack/types.ts'
import { RULES, getRule } from '../mechanical/rules/index.ts'
import { checkDuplicate } from '../mechanical/checkers/duplicate.ts'
import { checkCrossChapter } from '../mechanical/checkers/crosschapter.ts'
import { checkKb } from '../mechanical/kb/index.ts'
import { ETYPE_MAP, checkEtypeCoverage, coverage } from '../mechanical/etype-map.ts'
import type { LedgerStore } from '../structure/ledger.ts'

/** 样本类型：命中类（covered 项）/ 反证类（gap 项）。 */
export type EtypeSample =
  /** 文本规则必中：规则扫描后至少 `minHits` 条，且存在 `old → newText` 命中 */
  | { readonly kind: 'rule'; readonly id: string; readonly ruleId: string; readonly text: string; readonly expectOld: string; readonly expectNewText?: string; readonly minHits?: number }
  /** 文本规则必不中（幂等 / 不误报断言） */
  | { readonly kind: 'rule-clean'; readonly id: string; readonly ruleId: string; readonly text: string }
  /** 机械检查器必中：duplicate（语义重复） */
  | { readonly kind: 'duplicate'; readonly id: string; readonly text: string; readonly expectRuleId: string; readonly expectTriage: string }
  /** 机械检查器必中：crosschapter（一致性）——两章同名条目取值不同 */
  | {
    readonly kind: 'crosschapter'
    readonly id: string
    readonly term: string
    readonly textA: string
    readonly textB: string
    readonly valueA: string
    readonly valueB: string
    readonly expectRuleId: string
  }
  /** K 包字面必中：checkKb 产出 rule_k 候选（pending / suspected / ≤MAJOR） */
  | {
    readonly kind: 'kb'
    readonly id: string
    readonly packId: PackId
    readonly entries: readonly PackEntry[]
    readonly text: string
    readonly expectRuleId: string
    readonly expectOrigin: 'rule_k' | 'rule'
    readonly expectTriage: string
  }
  /** gap 反证：确定性层（全部 R-* 规则）对该文本 0 命中 */
  | { readonly kind: 'no-deterministic-hit'; readonly id: string; readonly text: string }

/** 注册表单项：与 `ETYPE_MAP` 一一对应（13 项），外加可执行样本。 */
export interface EtypeRegistryEntry {
  readonly no: number
  readonly name: string
  readonly covered: boolean
  /** 实现说明（必须与 etype-map.ts 一致） */
  readonly implementation: string
  readonly location: string
  /** 该项的可执行样本（covered 项至少 1 条命中样本；gap 项恰为反证样本） */
  readonly samples: readonly EtypeSample[]
}

/** 必中样本用的 K 包条目（确定性、不读 packs/ 产物）。 */
const K2_PERSON: PackEntry = {
  entryId: 'mk2:person:00001', packId: 'M-K2', kind: 'person', text: '张建国',
  meta: { effectiveFrom: '2024-01-01' },
}
const K2_SENSITIVE_PERSON: PackEntry = {
  entryId: 'mk2:person:00002', packId: 'M-K2', kind: 'person', text: '李某甲',
  meta: { effectiveFrom: '2024-01-01' },
}

/** 查重样本文本（≥50 字完全相同才触发 13 字 shingle + 50 字阈值）。 */
const DUP_TEXT = '这是一段用于查重的重复文本内容，需要足够长才能触发十三字指纹与五十字的完全相同阈值要求，因此这里再补充若干文字使其超过五十个汉字的长度。'

/**
 * 13 项 etype 注册表（顺序、名称、covered 与 `src/mechanical/etype-map.ts` 完全一致）。
 * 每项样本都真实执行实现——罗马数字项（第 3 项）绑定 `R-SEQ-STYLE` 的真实正则检查，
 * 漏写实现即样本不中、门禁失败。
 */
export const ETYPE_REGISTRY: readonly EtypeRegistryEntry[] = Object.freeze([
  {
    no: 1, name: '的地得检查', covered: true,
    implementation: '混淆对表「的地得」子表 + PROOF_BOOK（type: collocation）复核',
    location: 'L1 词表 + L2.5',
    samples: [
      { kind: 'rule', id: 'de-de', ruleId: 'R-TYPO-PAIR', text: '显著地成果', expectOld: '显著地成果', expectNewText: '显著的成果' },
      { kind: 'rule-clean', id: 'de-de-clean', ruleId: 'R-TYPO-PAIR', text: '显著的成果' },
    ],
  },
  {
    no: 2, name: '做-作混淆', covered: true,
    implementation: '混淆对表',
    location: 'L1 词表',
    samples: [
      { kind: 'rule', id: 'zuo-zuo', ruleId: 'R-TYPO-PAIR', text: '做为', expectOld: '做为', expectNewText: '作为' },
    ],
  },
  {
    no: 3, name: '罗马数字规范性', covered: true,
    implementation: 'R-SEQ-STYLE 罗马数字序列正则 + 层级一致检查',
    location: 'L1 规则（style.ts）',
    samples: [
      // 必中：非规范写法 IIII → IV（同一块内 ≥2 个同大小写罗马序号才认定为序列）
      { kind: 'rule', id: 'roman-hit', ruleId: 'R-SEQ-STYLE', text: 'IIII. 第一节\nV. 第二节', expectOld: 'IIII', expectNewText: 'IV', minHits: 1 },
      // 不误报：规范序列与英文首字母 / 第I章 不报
      { kind: 'rule-clean', id: 'roman-clean', ruleId: 'R-SEQ-STYLE', text: 'I. 第一章\nII. 第二章\nIII. 第三章\nIV. 第四章' },
    ],
  },
  {
    no: 4, name: '易混淆词', covered: true,
    implementation: '混淆对表 + 社内词库',
    location: 'L1 词表',
    samples: [
      { kind: 'rule', id: 'confusion', ruleId: 'R-TYPO-PAIR', text: '布署', expectOld: '布署', expectNewText: '部署' },
    ],
  },
  {
    no: 5, name: '标点使用不当', covered: true,
    implementation: '标点规则集（GB/T 15834）',
    location: 'L1 规则',
    samples: [
      { kind: 'rule', id: 'punct-width', ruleId: 'R-PUNCT-WIDTH', text: '你好,世界', expectOld: ',', expectNewText: '，' },
      { kind: 'rule', id: 'quote-curly', ruleId: 'R-QUOTE-CURLY', text: '他说"你好"了', expectOld: '"', expectNewText: '“', minHits: 2 },
      { kind: 'rule-clean', id: 'punct-clean', ruleId: 'R-PUNCT-WIDTH', text: '你好，世界' },
    ],
  },
  {
    no: 6, name: '译文检查', covered: false,
    implementation: '译文整句润色 / 译名一致属语义项，首版仅 advice（C 类）',
    location: 'L2（C 类）',
    samples: [
      // 反证：确定性层对「译文不通顺」0 命中——若有人把它标成 covered 而无实现，样本即失败
      { kind: 'no-deterministic-hit', id: 'translation-gap', text: '他翻译的这句话读起来很别扭。' },
    ],
  },
  {
    no: 7, name: '非推荐词', covered: true,
    implementation: 'M-K1 通用规范汉字表 / 第一批异形词表 + 禁用慎用词',
    location: 'K 字面 + L1',
    samples: [
      { kind: 'rule', id: 'heteronym', ruleId: 'R-TYPO-PAIR', text: '成份', expectOld: '成份', expectNewText: '成分' },
      { kind: 'rule', id: 'banned', ruleId: 'R-LEXICON-BANNED', text: '这是众所周之的事实', expectOld: '众所周之' },
    ],
  },
  {
    no: 8, name: '不规范名词', covered: false,
    implementation: 'M-K1 国标术语表（首版仅常用学科，覆盖率随包增长）',
    location: 'K 字面',
    samples: [
      { kind: 'no-deterministic-hit', id: 'term-gap', text: '本书讨论计算机科学的若干问题。' },
    ],
  },
  {
    no: 9, name: '提及政要', covered: true,
    implementation: 'M-K2 领导人名录制 → rule_k / pending',
    location: 'K 字面',
    samples: [
      { kind: 'kb', id: 'mk2-person', packId: 'M-K2', entries: [K2_PERSON], text: '张建国到某研究院调研', expectRuleId: 'KB-MK2-PERSON', expectOrigin: 'rule_k', expectTriage: 'suspected' },
    ],
  },
  {
    no: 10, name: '敏感人物', covered: true,
    implementation: 'M-K2 敏感人物名录 → rule_k / pending',
    location: 'K 字面',
    samples: [
      // 与第 9 项同落 KB-MK2-PERSON（M-K2 人名录不区分「政要 / 敏感人物」，两者都是 person 逐字命中）
      { kind: 'kb', id: 'mk2-sensitive', packId: 'M-K2', entries: [K2_SENSITIVE_PERSON], text: '李某甲一案已经审结', expectRuleId: 'KB-MK2-PERSON', expectOrigin: 'rule_k', expectTriage: 'suspected' },
    ],
  },
  {
    no: 11, name: '语义重复', covered: true,
    implementation: '13 字 shingle 重复指纹（机械）+ C 类语义重复',
    location: 'L1 机械 + L2',
    samples: [
      { kind: 'duplicate', id: 'dup-exact', text: DUP_TEXT, expectRuleId: 'C-DUPLICATE', expectTriage: 'suspected' },
    ],
  },
  {
    no: 12, name: '一致性检查', covered: true,
    implementation: '跨章台账（术语 / 数字 / 人名 / 日期机械比对）',
    location: 'L1 跨章 + S6',
    samples: [
      {
        kind: 'crosschapter', id: 'cc-person', term: '张三',
        textA: '张三是某大学校长', textB: '张三是某研究院院长',
        valueA: '某大学校长', valueB: '某研究院院长',
        expectRuleId: 'C-CROSSCHAPTER',
      },
    ],
  },
  {
    no: 13, name: '多余空格', covered: true,
    implementation: '空格规则（全半角 / 冗余空白）',
    location: 'L1 规则',
    samples: [
      { kind: 'rule', id: 'space-redundant', ruleId: 'R-SPACE-REDUNDANT', text: '第一行\n  第二行', expectOld: '  ', expectNewText: '' },
    ],
  },
] as const satisfies readonly EtypeRegistryEntry[])

/** 方案 §4 冻结的 13 项与 2 项 gap（注册表自校验用）。 */
export const ETYPE_TOTAL = 13
export const ETYPE_MIN_COVERED = 11
export const ETYPE_EXPECTED_GAPS: readonly string[] = ['译文检查', '不规范名词']

// ---------------------------------------------------------------- 样本执行器

function mkBlock(id: string, text: string, chapterId = 'ch01'): BookBlock {
  return { blockId: id, chapterId, type: 'paragraph', text, bookStart: 0, bookEnd: text.length }
}

function mkBm(blocks: readonly BookBlock[]): BookMap {
  const chapters = [...new Set(blocks.map((b) => b.chapterId))].map((chapterId) => ({
    chapterId,
    title: chapterId,
    blockIds: blocks.filter((b) => b.chapterId === chapterId).map((b) => b.blockId),
    charCount: blocks.filter((b) => b.chapterId === chapterId).reduce((s, b) => s + b.text.length, 0),
  }))
  return {
    schemaVersion: 'bookreview/1.7',
    source: 'md',
    sourcePath: 'spec-sample.md',
    sourceSha256: '0'.repeat(64),
    bookId: 'spec-etype',
    title: 'etype 必中样本',
    chapters,
    blocks: blocks.slice(),
    notes: [],
  }
}

function mkLoadedPack(packId: PackId, entries: readonly PackEntry[]): LoadedPack {
  return {
    file: `${packId}-spec.bpkg`,
    packId,
    version: '1.0.0',
    signedOff: true,
    manifest: {
      packId,
      version: '1.0.0',
      minPrevVersion: '0.0.0',
      builtAt: '2026-01-15T00:00:00.000Z',
      entries: entries.length,
      sha: {},
    },
    entries: entries.map((e) => ({ ...e, meta: { ...e.meta } })),
    origins: [],
  } as unknown as LoadedPack
}

/** 单条样本的执行结果。 */
export interface SampleResult {
  /** 注册表项序号 */
  no: number
  /** 注册表项名称 */
  name: string
  /** 样本 id */
  sampleId: string
  ok: boolean
  /** 失败原因（ok 时为空串） */
  detail: string
}

function runSample(entry: EtypeRegistryEntry, s: EtypeSample): SampleResult {
  const base = { no: entry.no, name: entry.name, sampleId: s.id }
  try {
    switch (s.kind) {
      case 'rule': {
        const rule = getRule(s.ruleId)
        if (!rule) return { ...base, ok: false, detail: `规则 ${s.ruleId} 不存在（实现漏写）` }
        const hits = rule.scan(s.text)
        if (hits.length < (s.minHits ?? 1)) {
          return { ...base, ok: false, detail: `${s.ruleId} 对 ${JSON.stringify(s.text)} 应至少 ${s.minHits ?? 1} 条命中，实测 ${hits.length}` }
        }
        const hit = hits.find((h) => h.old === s.expectOld && (s.expectNewText === undefined || h.newText === s.expectNewText))
        if (!hit) {
          const got = hits.map((h) => `${h.old}→${h.newText}`).join(' / ') || '无'
          return { ...base, ok: false, detail: `${s.ruleId} 未产出期望命中 ${s.expectOld}→${s.expectNewText ?? '(任意)'}，实测：${got}` }
        }
        return { ...base, ok: true, detail: '' }
      }
      case 'rule-clean': {
        const rule = getRule(s.ruleId)
        if (!rule) return { ...base, ok: false, detail: `规则 ${s.ruleId} 不存在（实现漏写）` }
        const hits = rule.scan(s.text)
        if (hits.length !== 0) {
          return { ...base, ok: false, detail: `${s.ruleId} 对 ${JSON.stringify(s.text)} 不应命中，实测 ${hits.length} 条：${hits.map((h) => h.old).join('/')}` }
        }
        return { ...base, ok: true, detail: '' }
      }
      case 'duplicate': {
        const findings = checkDuplicate(mkBm([mkBlock('b1', s.text), mkBlock('b2', s.text)]))
        const f = findings.find((x) => x.ruleId === s.expectRuleId && x.triage === s.expectTriage)
        if (!f) {
          return { ...base, ok: false, detail: `duplicate 检查器应产出 ${s.expectRuleId}/${s.expectTriage}，实测 ${findings.map((x) => `${x.ruleId}/${x.triage}`).join('、') || '无'}` }
        }
        return { ...base, ok: true, detail: '' }
      }
      case 'crosschapter': {
        const ledger = {
          terms: [],
          crossRefs: [],
          claims: [
            { claimId: 'spec-a', kind: 'person', stage: 'S2', text: s.term, normalized: s.term, value: s.valueA, blockId: 'b1', charStart: 0, charEnd: s.term.length, chapterId: 'ch01' },
            { claimId: 'spec-b', kind: 'person', stage: 'S2', text: s.term, normalized: s.term, value: s.valueB, blockId: 'b2', charStart: 0, charEnd: s.term.length, chapterId: 'ch02' },
          ],
        } as unknown as LedgerStore
        const findings = checkCrossChapter(
          mkBm([mkBlock('b1', s.textA, 'ch01'), mkBlock('b2', s.textB, 'ch02')]),
          ledger,
        )
        if (!findings.some((x) => x.ruleId === s.expectRuleId)) {
          return { ...base, ok: false, detail: `crosschapter 检查器应产出 ${s.expectRuleId}，实测 ${findings.map((x) => x.ruleId).join('、') || '无'}` }
        }
        return { ...base, ok: true, detail: '' }
      }
      case 'kb': {
        const r = checkKb(mkBm([mkBlock('b1', s.text)]), [mkLoadedPack(s.packId, s.entries)], {
          asOf: '2026-01-20',
          effectiveNow: '2026-01-20',
          claims: [],
        })
        const f = r.findings.find((x) => x.ruleId === s.expectRuleId && x.origin === s.expectOrigin && x.triage === s.expectTriage)
        if (!f) {
          return { ...base, ok: false, detail: `checkKb 应产出 ${s.expectRuleId}/${s.expectOrigin}/${s.expectTriage}，实测 ${r.findings.map((x) => `${x.ruleId}/${x.origin}/${x.triage}`).join('、') || '无'}` }
        }
        // 红线：rule_k 候选 pending 期间不得高于 MAJOR、必须 pending
        if (f.origin === 'rule_k') {
          if (f.severity === 'BLOCKER' || f.severity === 'CRITICAL') {
            return { ...base, ok: false, detail: `rule_k 候选 pending 上限不得高于 MAJOR，实测 ${f.severity}` }
          }
          if (f.confirmState !== 'pending') {
            return { ...base, ok: false, detail: `rule_k 候选 confirmState 应为 pending，实测 ${String(f.confirmState)}` }
          }
        }
        return { ...base, ok: true, detail: '' }
      }
      case 'no-deterministic-hit': {
        const hits = RULES.flatMap((r) => r.scan(s.text).map((h) => `${r.ruleId}:${h.old}`))
        if (hits.length !== 0) {
          return { ...base, ok: false, detail: `gap 项声明「确定性层不覆盖」，但样本被命中：${hits.join('、')}` }
        }
        return { ...base, ok: true, detail: '' }
      }
    }
  } catch (e) {
    return { ...base, ok: false, detail: `样本执行抛错：${e instanceof Error ? e.message : String(e)}` }
  }
}

/** 执行全部样本（确定性、无网络、无模型调用）。 */
export function runEtypeSamples(registry: readonly EtypeRegistryEntry[] = ETYPE_REGISTRY): SampleResult[] {
  const out: SampleResult[] = []
  for (const entry of registry) for (const s of entry.samples) out.push(runSample(entry, s))
  return out
}

export interface EtypeRegistryCheck {
  ok: boolean
  reasons: string[]
}

/**
 * 13 项对照表 + 必中样本 + 与 `src/mechanical/etype-map.ts` 交叉校验（ci-assert `etype-samples` 与
 * `spec-registry-consistency` 共用）。
 *
 * 判据：
 *  1. 注册表 13 项、序号 1..13 连续唯一；
 *  2. 与 `ETYPE_MAP` 逐项一致（name / covered / implementation / location）——注册表是唯一来源，
 *     etype-map.ts 若被改动导致不一致即失败；
 *  3. 覆盖率 ≥11/13，gap 恰为方案两项；
 *  4. `checkEtypeCoverage()`（etype-map.ts 自带门禁）ok；
 *  5. covered 项至少 1 条命中样本、gap 项只有反证样本；
 *  6. **全部样本必须命中 / 反证成立**（罗马数字漏写即在此失败）。
 */
export function checkEtypeRegistry(): EtypeRegistryCheck {
  const reasons: string[] = []

  if (ETYPE_REGISTRY.length !== ETYPE_TOTAL) reasons.push(`注册表应为 ${ETYPE_TOTAL} 项，实测 ${ETYPE_REGISTRY.length}`)
  const nos = ETYPE_REGISTRY.map((e) => e.no).sort((a, b) => a - b)
  for (let i = 0; i < ETYPE_TOTAL; i++) {
    if (nos[i] !== i + 1) { reasons.push(`序号应为 1..${ETYPE_TOTAL} 连续唯一，实测 ${nos.join(',')}`); break }
  }

  // 与实现侧对照表逐项比对
  if (ETYPE_MAP.length !== ETYPE_REGISTRY.length) {
    reasons.push(`etype-map.ts 为 ${ETYPE_MAP.length} 项，注册表 ${ETYPE_REGISTRY.length} 项，不一致`)
  } else {
    for (const reg of ETYPE_REGISTRY) {
      const impl = ETYPE_MAP.find((e) => e.no === reg.no)
      if (!impl) { reasons.push(`etype-map.ts 缺第 ${reg.no} 项`); continue }
      if (impl.name !== reg.name) reasons.push(`第 ${reg.no} 项名称不一致：注册表「${reg.name}」，实现「${impl.name}」`)
      if (impl.covered !== reg.covered) reasons.push(`第 ${reg.no} 项 covered 不一致：注册表 ${reg.covered}，实现 ${impl.covered}`)
      if (impl.implementation !== reg.implementation) reasons.push(`第 ${reg.no} 项 implementation 不一致：注册表「${reg.implementation}」，实现「${impl.implementation}」`)
      if (impl.location !== reg.location) reasons.push(`第 ${reg.no} 项 location 不一致：注册表「${reg.location}」，实现「${impl.location}」`)
    }
  }

  const covered = ETYPE_REGISTRY.filter((e) => e.covered).length
  if (covered < ETYPE_MIN_COVERED) reasons.push(`覆盖率应 ≥${ETYPE_MIN_COVERED}/${ETYPE_TOTAL}，实测 ${covered}/${ETYPE_REGISTRY.length}`)
  const gaps = ETYPE_REGISTRY.filter((e) => !e.covered).map((e) => e.name)
  if (JSON.stringify(gaps) !== JSON.stringify(ETYPE_EXPECTED_GAPS)) {
    reasons.push(`待补项应为 ${ETYPE_EXPECTED_GAPS.join('、')}，实测 ${gaps.join('、') || '无'}`)
  }

  const implCheck = checkEtypeCoverage()
  if (!implCheck.ok) reasons.push(...implCheck.reasons.map((r) => `etype-map.checkEtypeCoverage: ${r}`))

  for (const e of ETYPE_REGISTRY) {
    if (e.samples.length === 0) { reasons.push(`第 ${e.no} 项「${e.name}」缺必中样本`); continue }
    if (e.covered && !e.samples.some((s) => s.kind !== 'rule-clean' && s.kind !== 'no-deterministic-hit')) {
      reasons.push(`第 ${e.no} 项「${e.name}」声明 covered，但没有任何命中类样本（假覆盖）`)
    }
    if (!e.covered && !e.samples.every((s) => s.kind === 'no-deterministic-hit')) {
      reasons.push(`第 ${e.no} 项「${e.name}」声明为 gap，只允许反证样本`)
    }
  }

  for (const r of runEtypeSamples()) {
    if (!r.ok) reasons.push(`样本未中：第 ${r.no} 项「${r.name}」/${r.sampleId} —— ${r.detail}`)
  }

  return { ok: reasons.length === 0, reasons }
}

/** 注册表自身算出的覆盖数字（与 `coverage()` 同口径，供报告 / 测试对照）。 */
export function registryCoverage(): { covered: number; total: number; gaps: string[]; ratio: number } {
  const total = ETYPE_REGISTRY.length
  const covered = ETYPE_REGISTRY.filter((e) => e.covered).length
  return {
    covered,
    total,
    gaps: ETYPE_REGISTRY.filter((e) => !e.covered).map((e) => e.name),
    ratio: total === 0 ? 0 : covered / total,
  }
}

/** 注册表覆盖数字必须与实现侧 `coverage()` 相同（否则报告披露的数字就是假的）。 */
export function checkCoverageParity(): EtypeRegistryCheck {
  const a = registryCoverage()
  const b = coverage()
  const reasons: string[] = []
  if (a.covered !== b.covered) reasons.push(`covered 不一致：注册表 ${a.covered}，etype-map ${b.covered}`)
  if (a.total !== b.total) reasons.push(`total 不一致：注册表 ${a.total}，etype-map ${b.total}`)
  if (JSON.stringify(a.gaps) !== JSON.stringify(b.gaps)) reasons.push(`gap 不一致：注册表 ${a.gaps.join('、')}，etype-map ${b.gaps.join('、')}`)
  return { ok: reasons.length === 0, reasons }
}
