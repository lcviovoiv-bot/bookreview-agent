#!/usr/bin/env node
/**
 * tools/make-fixtures.ts —— B0-04 合成样书夹具生成器（零第三方依赖：只用 node:* 内置模块 + src/util/zip.ts）。
 *
 * 产物（全部写到 bookreview/fixtures/，内容确定性：同一份代码重复执行逐字节相同；不用随机数、不用 Date.now）：
 *   - sample-book.md              12 章合成样书（≥2 万汉字；H1/H2、1 个表格、1 个引用块、1 段围栏代码、6 条脚注、6 条参考文献）
 *   - sample-book.txt             同一内容的纯文本（`第X章` 分章）
 *   - sample-book.docx            同一内容的最小可用 OOXML（Heading1/Heading2、正文、表格、6 个真实脚注）
 *   - sample-planted.md           含 24 处植入编校错误的短文稿（供 B2 确定性层冒烟）
 *   - sample-planted.txt          sample-planted.md 的纯文本
 *   - sample-planted.expected.json  24 项期望：{ group:'proofreading', ruleId, quote, wrong, right, match, hitOlds? }
 *     （`quote` / `wrong` 是**区间标记**，不是单个 hit.old —— 比对口径见下方「expected.json 比对口径」一段及 fixtures/README.md）
 *
 * expected.json 比对口径（v1.7 B0-04 / rev-b0-04 D2）：
 *   - 定位：`quote` 在 sample-planted.md 中唯一出现，`wrong` 是 `quote` 里的一段；错误区间 = quote 内 wrong 的 [start, end)。
 *   - 比对：用 ruleId 对应规则（src/mechanical/rules）扫描，取与错误区间**重叠**的 hit；把这些 hit 的 newText
 *     按位置依序替换回区间，结果应 === `right`。**不能只用 `hit.old === wrong` 判定**（那样只匹配 18/24）。
 *   - `match: 'exact'`（18 项）：区间内恰 1 个 hit，hit.old === wrong。
 *   - `match: 'span'`（6 项）：区间为多 hit 复合 —— `"知识组织"` / `"文献数字化"`（一对直引号 → 2 个 hit）、
 *     `(见图1)` / `(共12章)`（一对英文括号 → 2 个 hit）、`文献   数字化` / `整理   工作`（3 连续空格 → 1 个 hit.old='   '）；
 *     此时 hit.old !== wrong，`hitOlds` 按位置序列出各 hit.old。
 *
 * docx 说明：本机 python3 不保证装 python-docx，所以提交版 .docx 由 zipWrite 直接拼装（[Content_Types].xml、
 * _rels/.rels、docProps/core.xml、word/document.xml、word/_rels/document.xml.rels、word/styles.xml、
 * word/footnotes.xml）。tools/gen_docx.py 是等价的 python-docx 可选路径 / 校验工具，不是提交版 docx 的来源。
 *
 * 运行：node tools/make-fixtures.ts
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { zipWrite } from '../src/util/zip.ts'

// ------------------------------------------------------------------ 常量

export const BOOK_TITLE = '地方文献的数字化整理与知识组织'
export const FIXTURE_FILE_NAMES = [
  'sample-book.md',
  'sample-book.txt',
  'sample-book.docx',
  'sample-planted.md',
  'sample-planted.txt',
  'sample-planted.expected.json',
] as const

/** 每个正文段落追加的模板句数量（决定样书篇幅：当前约 2.4 万汉字）。 */
const SENTENCES_PER_PARA = 9

const ROOT_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
export const FIXTURES_DIR = join(ROOT_DIR, 'fixtures')

function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

// ------------------------------------------------------------------ 块模型

type Block =
  | { kind: 'h1'; text: string }
  | { kind: 'h2'; text: string }
  | { kind: 'p'; text: string } // 可含 {{fn:N}} 脚注标记
  | { kind: 'caption'; text: string }
  | { kind: 'table'; header: string[]; rows: string[][] }
  | { kind: 'quote'; lines: string[] }
  | { kind: 'code'; lang: string; lines: string[] }
  | { kind: 'ref'; index: number; text: string }
  | { kind: 'fn'; id: number; text: string }

interface ChapterSpec {
  no: number
  numeral: string
  title: string
  /** 本章术语（模板句的 {A}/{B}/{C} 从这里取） */
  terms: string[]
  /** 每段的首句（手写，6 条以内够用） */
  leads: string[]
  /** 正文段落数（3–6；含脚注定义也在 6 以内） */
  paragraphs: number
  subheads: { text: string; before: number }[]
  footnote?: { before: number; text: string }
  extras?: { before: number; blocks: Block[] }[]
}

// ------------------------------------------------------------------ 12 章内容蓝图

const CHAPTERS: ChapterSpec[] = [
  {
    no: 1,
    numeral: '一',
    title: '绪论：地方文献整理的时代命题',
    terms: ['地方文献', '数字化整理', '知识组织', '古籍保护', '公共文化服务', '资源建设', '文献价值', '信息组织', '文化传承', '学术研究'],
    leads: [
      '地方文献是一个地区历史记忆与社会变迁的真实记录，也是中华优秀传统文化的重要载体。',
      '随着数字技术的快速发展，地方文献的整理方式正在由传统的纸本编目转向数字化与知识化。',
      '然而，各地在数字化整理中普遍存在标准不一、著录不细、数据难以互通等问题。',
      '如何在统一规范的前提下充分揭示地方文献的知识内容，已成为图书情报界关注的课题。',
      '本书以地方文献的数字化整理与知识组织为主线，试图对上述问题作出系统回应。',
    ],
    paragraphs: 5,
    subheads: [
      { text: '一、研究背景与意义', before: 0 },
      { text: '二、研究内容与全书结构', before: 3 },
    ],
    footnote: { before: 2, text: '本书所称地方文献，采用广义口径，涵盖地方志、家谱、碑刻、地方报刊等类型。' },
  },
  {
    no: 2,
    numeral: '二',
    title: '地方文献的范围、类型与价值',
    terms: ['地方志', '地方年鉴', '家谱族谱', '碑刻拓片', '地方报刊', '口头文献', '乡邦文献', '史料价值', '版本类型', '文献载体'],
    leads: [
      '地方文献的界定历来有广义与狭义之分。',
      '从内容看，地方志、地方年鉴、家谱族谱、碑刻拓片和地方报刊构成了地方文献的主体。',
      '这些文献在载体形态、编纂体例和流传方式上差异明显，整理时需区别对待。',
      '地方文献的价值，既体现在史料保存方面，也体现在服务地方文化建设的现实作用上。',
      '只有准确把握不同类型文献的特点，才能为后续的数字化整理奠定基础。',
      '本章在梳理已有界定的基础上，对地方文献的类型体系作简要归纳。',
    ],
    paragraphs: 6,
    subheads: [
      { text: '一、地方文献的界定', before: 0 },
      { text: '二、主要类型与史料价值', before: 3 },
    ],
  },
  {
    no: 3,
    numeral: '三',
    title: '数字化整理的理论基础与规范依据',
    terms: ['文献学理论', '信息组织理论', '知识管理', '本体理论', '分类理论', '规范控制', '标准化建设', '生命周期管理', '数字人文', '开放科学'],
    leads: [
      '地方文献的数字化整理不是单纯的技术工序，它需要文献学、信息组织与知识管理理论的共同支撑。',
      '文献学理论为版本鉴定、校勘与著录提供了基本方法。',
      '信息组织理论关注分类、标引与规范控制，是元数据设计的直接依据。',
      '知识管理理论则把文献看作可被重组与增值的知识资源。',
    ],
    paragraphs: 4,
    subheads: [
      { text: '一、理论来源', before: 0 },
      { text: '二、规范依据', before: 2 },
    ],
    footnote: { before: 3, text: '相关国家标准可参见全国信息与文献标准化技术委员会发布的标准文本。' },
    extras: [
      {
        before: 2,
        blocks: [
          {
            kind: 'quote',
            lines: [
              '地方文献是一个地区自然与社会状况的真实记录，也是了解该地区历史的重要依据。',
              '——引自某地方志序跋',
            ],
          },
        ],
      },
    ],
  },
  {
    no: 4,
    numeral: '四',
    title: '文献普查与著录规范',
    terms: ['文献普查', '著录规则', '著录项目', '分类标引', '主题标引', '名称规范', '版本鉴定', '普查目录', '著录格式', '数据核查'],
    leads: [
      '文献普查是数字化整理的起点，其结果是后续各项工作的基本依据。',
      '普查工作需要明确范围、统一口径，并建立可核查的登记制度。',
      '著录规范直接决定数据的质量，应当根据文献类型设置相应的著录项目。',
      '在分类标引与主题标引中，既要遵循通用规则，也要照顾地方文献的特殊性。',
    ],
    paragraphs: 4,
    subheads: [
      { text: '一、普查的组织与实施', before: 0 },
      { text: '二、著录规范的设计', before: 3 },
    ],
    extras: [
      {
        before: 2,
        blocks: [
          { kind: 'caption', text: '表 4-1 全省地方文献类型与数量统计表' },
          {
            kind: 'table',
            header: ['文献类型', '数量（种）', '占比'],
            rows: [
              ['地方志', '1,280', '32.0%'],
              ['地方年鉴', '860', '21.5%'],
              ['家谱族谱', '1,540', '38.5%'],
              ['碑刻拓片', '210', '5.2%'],
              ['地方报刊', '112', '2.8%'],
              ['合计', '4,002', '100.0%'],
            ],
          },
        ],
      },
    ],
  },
  {
    no: 5,
    numeral: '五',
    title: '文献扫描与图像处理',
    terms: ['扫描分辨率', '图像采集', '色彩管理', '图像增强', '去污处理', '页面校正', '文件格式', '存储格式', '图像质量', '设备选型'],
    leads: [
      '文献扫描是数字化整理中技术性最强的环节之一。',
      '扫描分辨率的选择需要兼顾文献原貌与存储成本。',
      '图像采集过程中的色彩管理与光照控制，直接影响影像质量。',
      '对于年代久远的文献，还需进行去污、页面校正等图像增强处理。',
      '文件格式与存储格式的选择，关系到影像的长期可读性。',
    ],
    paragraphs: 5,
    subheads: [
      { text: '一、扫描设备与参数', before: 0 },
      { text: '二、图像处理与质量控制', before: 3 },
    ],
    footnote: { before: 4, text: '对于纸张脆弱、装订特殊的文献，可适当降低扫描速度并采用冷光源照明。' },
  },
  {
    no: 6,
    numeral: '六',
    title: '文本识别与质量校验',
    terms: ['光学字符识别', '版面分析', '文字识别', '人工校对', '错误率控制', '繁简转换', '异体字处理', '识别引擎', '质量抽检', '校勘工作'],
    leads: [
      '光学字符识别技术为文献全文的获取提供了便利，但其结果并非可以直接使用。',
      '版面分析是识别工作的前提，决定了文本的阅读顺序与区域划分。',
      '古籍与地方文献中大量存在的异体字和繁简差异，给文字识别带来了挑战。',
      '人工校对与质量抽检是控制识别错误率的必要手段。',
      '在质量校验中，应当建立可追溯的错误记录与反馈机制。',
      '本章围绕识别的各个环节，讨论提高文本质量的具体措施。',
    ],
    paragraphs: 6,
    subheads: [
      { text: '一、识别流程与版面分析', before: 0 },
      { text: '二、校对机制与质量抽检', before: 3 },
    ],
  },
  {
    no: 7,
    numeral: '七',
    title: '元数据体系与分类组织',
    terms: ['元数据方案', '核心元素集', '分类体系', '主题词表', '本体模型', '标识符', '著录级别', '关联数据', '数据模型', '互操作'],
    leads: [
      '元数据是连接文献实体与信息服务的重要桥梁。',
      '一个完整的元数据方案应当包括核心元素集、著录级别与标识符规则。',
      '分类体系与主题词表是知识组织的基础工具。',
      '本体模型则使深入的语义表达成为可能。',
      '不同系统之间的互操作，要求元数据具有较好的规范性与开放性。',
    ],
    paragraphs: 5,
    subheads: [
      { text: '一、元数据方案的设计', before: 0 },
      { text: '二、分类主题与互操作', before: 3 },
    ],
    footnote: { before: 2, text: '元数据元素的中文名称以现行国家标准为准，并可结合本地实践扩展。' },
  },
  {
    no: 8,
    numeral: '八',
    title: '知识抽取与实体识别',
    terms: ['实体识别', '命名实体', '关系抽取', '知识抽取', '术语抽取', '属性抽取', '文本分类', '模型评估', '标注规范', '语料库建设'],
    leads: [
      '知识抽取是从文本中获取结构化信息的关键步骤。',
      '命名实体识别关注人名、地名、机构名与时间等实体。',
      '关系抽取则进一步揭示实体之间的联系，为知识图谱提供三元组。',
      '术语抽取与属性抽取，有助于形成完整的知识描述。',
    ],
    paragraphs: 4,
    subheads: [
      { text: '一、知识抽取的任务与方法', before: 0 },
      { text: '二、标注规范与模型评估', before: 2 },
    ],
    extras: [
      {
        before: 2,
        blocks: [
          {
            kind: 'code',
            lang: 'json',
            lines: [
              '{',
              '  "bookId": "sample-book",',
              '  "title": "地方文献的数字化整理与知识组织",',
              '  "chapters": 12,',
              '  "entityTypes": ["人物", "地点", "机构", "事件"]',
              '}',
            ],
          },
        ],
      },
    ],
  },
  {
    no: 9,
    numeral: '九',
    title: '知识图谱构建与关联数据',
    terms: ['知识图谱', '实体链接', '关系图谱', '本体映射', '图数据库', '三元组', '知识融合', '图查询', '开放关联', '数据发布'],
    leads: [
      '知识图谱能够以图的形式表达实体及其关系，为知识组织提供新的技术路径。',
      '实体链接与知识融合，是构建知识图谱过程中不可缺少的步骤。',
      '本体映射可以在不同数据模型之间建立对应关系。',
      '图数据库为三元组的存储与查询提供了有力支撑。',
      '关联数据的发布，使地方文献的资源能够更好地融入开放知识网络。',
    ],
    paragraphs: 5,
    subheads: [
      { text: '一、知识图谱的构建流程', before: 0 },
      { text: '二、关联数据的发布策略', before: 3 },
    ],
    footnote: { before: 4, text: '关联数据的发布应遵循开放许可协议，并注明数据来源与更新日期。' },
  },
  {
    no: 10,
    numeral: '十',
    title: '检索系统与知识服务设计',
    terms: ['检索系统', '全文检索', '语义检索', '分面导航', '知识服务', '用户需求', '界面设计', '可用性评价', '推荐服务', '参考咨询'],
    leads: [
      '检索系统的设计，应当以用户的信息需求为出发点。',
      '全文检索是基础功能，语义检索则能显著提升查准率与查全率。',
      '分面导航有助于用户在多维条件下缩小检索范围。',
      '界面设计与可用性评价，直接影响系统的实际使用效果。',
      '从知识服务角度看，推荐服务与参考咨询可以延伸系统的价值。',
      '本章围绕系统功能与服务模式，提出检索系统的设计思路。',
    ],
    paragraphs: 6,
    subheads: [
      { text: '一、检索功能与界面设计', before: 0 },
      { text: '二、知识服务与应用评价', before: 3 },
    ],
  },
  {
    no: 11,
    numeral: '十一',
    title: '数据安全与长期保存',
    terms: ['数据安全', '备份策略', '异地容灾', '长期保存', '格式迁移', '访问控制', '隐私保护', '版权管理', '风险评估', '容灾演练'],
    leads: [
      '数字化成果的长期可用，离不开完善的数据安全与保存策略。',
      '备份策略与异地容灾，是防范数据丢失的基本措施。',
      '长期保存还要求关注格式迁移与存储介质的更新。',
      '访问控制与隐私保护，是数据安全管理的重要内容。',
      '版权管理与风险评估，则从制度层面保障数字化成果的合规利用。',
    ],
    paragraphs: 5,
    subheads: [
      { text: '一、备份策略与容灾机制', before: 0 },
      { text: '二、长期保存与制度保障', before: 3 },
    ],
    footnote: { before: 4, text: '备份介质应定期检查，异地容灾演练每年至少开展一次。' },
  },
  {
    no: 12,
    numeral: '十二',
    title: '结语与参考文献',
    terms: ['知识服务', '协同共建', '标准体系', '人才培养', '持续运营', '开放共享', '区域协作', '未来展望', '研究局限', '实践启示'],
    leads: [
      '地方文献的数字化整理与知识组织，是一项长期而系统的工程。',
      '本书从理论、规范、技术与服务等多个维度展开了讨论。',
      '研究仍存在不足之处，有待在今后的实践中继续深化。',
      '展望未来，协同共建、标准体系与人才培养将成为推动工作的关键。',
    ],
    paragraphs: 4,
    subheads: [{ text: '一、结语', before: 0 }],
    extras: [
      {
        before: 4,
        blocks: [
          { kind: 'h2', text: '参考文献' },
          { kind: 'ref', index: 1, text: '陈思远. 地方文献资源建设研究[M]. 北京: 国家图书馆出版社, 2021.' },
          { kind: 'ref', index: 2, text: '林若谷. 地方文献的类型体系与史料价值[J]. 图书情报工作, 2022, 66(3): 45-53.' },
          { kind: 'ref', index: 3, text: '周明德, 何晓岚. 地方文献数字化著录规范初探[J]. 图书馆杂志, 2023, 42(2): 18-25.' },
          { kind: 'ref', index: 4, text: '苏文清. 知识组织视角下的地方文献元数据研究[M]. 上海: 上海科学技术文献出版社, 2020.' },
          { kind: 'ref', index: 5, text: '赵一鸣. 地方文献知识图谱构建方法研究[D]. 武汉: 武汉大学, 2024.' },
          { kind: 'ref', index: 6, text: '国家图书馆. 地方文献著录规则: 试行稿[S]. 北京: 国家图书馆, 2019.' },
        ],
      },
    ],
  },
]

// ------------------------------------------------------------------ 句子模板（{A}/{B}/{C} → 本章术语）

const TEMPLATES: string[] = [
  '从实践的角度看，{A}的推进离不开{B}的支撑，二者相互依存、彼此促进。',
  '就目前的认识而言，{A}既是{B}的基础环节，也是衡量{C}水平的重要尺度。',
  '在具体工作中，{A}与{B}往往交织在一起，需要放到{C}的完整流程中加以把握。',
  '相关讨论表明，{A}的规范化程度直接影响{B}的效果，并进一步作用于{C}。',
  '需要强调的是，{A}并不是孤立的技术问题，它同时关涉{B}与{C}两个层面。',
  '本章围绕{A}展开讨论，重点分析它与{B}、{C}之间的联系与区别。',
  '从方法上看，{A}强调在统一规范的前提下，结合{B}的实际情况灵活处理。',
  '许多实践案例显示，{A}的改进常常带来{B}效率的提升，并推动{C}走向深入。',
  '如果说{A}解决的是“做什么”的问题，那么{B}回答的就是“怎样做”的问题。',
  '有研究者指出，{A}与{B}之间的张力，恰是{C}不断发展的内在动力。',
  '在{A}方面，既要重视{B}的积累，也要关注{C}的更新。',
  '进一步说，{A}所依托的{B}，决定了{C}能够在多大程度上落到实处。',
  '对于{A}而言，{B}提供了重要的参照，而{C}则给出了具体的实施路径。',
  '这并不意味着{A}可以脱离{B}而单独存在；相反，二者需要在{C}中统筹考虑。',
  '从历史脉络看，{A}的演变始终与{B}的变迁相伴而行，并深刻影响了{C}。',
  '实践部门普遍感到，{A}的难点不在概念本身，而在于{B}与{C}的衔接。',
  '为了说明这一点，可以回到{A}的具体情境中，观察{B}如何作用于{C}。',
  '只有在{A}、{B}和{C}之间建立起稳定的联系，相关工作才能持续推进。',
  '换言之，{A}的价值并不止于{B}，它还为{C}打开了新的空间。',
  '无论是{A}还是{B}，都应当放在{C}的整体框架中加以审视。',
  '由此看来，{A}所面临的问题，往往也是{B}需要共同面对的课题。',
  '在长期实践中，{A}逐步形成了较为成熟的做法，并在{B}方面积累了经验。',
  '另一方面，{A}对{B}提出了新的要求，促使{C}不断调整和完善。',
  '把{A}与{B}放在一起考察，有助于更清楚地认识{C}的现实意义。',
  '总而言之，{A}和{B}的共同作用，构成了{C}得以实现的基本条件。',
  '值得注意的是，{A}的影响并不局限于{B}，它同样改变了{C}的工作方式。',
]

const CLOSERS: string[] = [
  '上述讨论为本章后续的分析奠定了基础。',
  '这些认识在后面的章节中还会进一步展开。',
  '这一判断既来自实践总结，也得到已有研究的支持。',
  '由此可见，相关问题仍有进一步讨论的必要。',
  '这为地方文献工作的深入开展提供了有益参考。',
  '上述内容构成了理解本章主题的基本线索。',
  '其中的经验与教训，值得实践部门认真吸取。',
  '这一点在下一节的讨论中还将有所涉及。',
  '总之，这一环节在整个工作流程中具有不可替代的地位。',
  '由此可以看出，理论与实践之间始终保持着密切的互动。',
  '这对提高地方文献整理的整体水平具有积极意义。',
  '以上只是初步的归纳，尚需更多案例加以检验。',
]

function pickDistinct(terms: string[], seed: number, count: number): string[] {
  const out: string[] = []
  const n = terms.length
  let k = ((seed % n) + n) % n
  let guard = 0
  while (out.length < count && guard < n * 4) {
    const t = terms[k]!
    if (!out.includes(t)) out.push(t)
    k = (k + 3) % n
    guard++
  }
  return out
}

function fillTemplate(tpl: string, names: string[]): string {
  return tpl.replace(/\{([ABC])\}/g, (_m: string, key: string): string => {
    const idx = key === 'A' ? 0 : key === 'B' ? 1 : 2
    return names[idx] ?? ''
  })
}

/** 第 ch 章第 i 段：手写首句 + SENTENCES_PER_PARA 条模板句 + 一句收束。 */
function buildParagraph(ch: ChapterSpec, i: number): string {
  const parts: string[] = [ch.leads[i % ch.leads.length]!]
  for (let j = 0; j < SENTENCES_PER_PARA; j++) {
    const tpl = TEMPLATES[(ch.no * 5 + i * 7 + j * 3) % TEMPLATES.length]!
    const names = pickDistinct(ch.terms, ch.no * 13 + i * 17 + j * 5, 3)
    parts.push(fillTemplate(tpl, names))
  }
  parts.push(CLOSERS[(ch.no * 3 + i * 5) % CLOSERS.length]!)
  return parts.join('')
}

/** 把 12 章蓝图展开成扁平块序（顺序即 md / txt / docx 的顺序）。 */
export function buildBookBlocks(): Block[] {
  const blocks: Block[] = []
  // 先按章序给脚注编号（1 起）
  let nextFn = 0
  for (const ch of CHAPTERS) {
    blocks.push({ kind: 'h1', text: `第${ch.numeral}章 ${ch.title}` })
    const fnId = ch.footnote ? ++nextFn : 0
    for (let i = 0; i < ch.paragraphs; i++) {
      for (const sh of ch.subheads) if (sh.before === i) blocks.push({ kind: 'h2', text: sh.text })
      for (const ex of ch.extras ?? []) if (ex.before === i) for (const b of ex.blocks) blocks.push(b)
      let text = buildParagraph(ch, i)
      if (ch.footnote && ch.footnote.before === i) text += `{{fn:${fnId}}}`
      blocks.push({ kind: 'p', text })
    }
    for (const sh of ch.subheads) if (sh.before === ch.paragraphs) blocks.push({ kind: 'h2', text: sh.text })
    for (const ex of ch.extras ?? []) if (ex.before === ch.paragraphs) for (const b of ex.blocks) blocks.push(b)
    if (ch.footnote) blocks.push({ kind: 'fn', id: fnId, text: ch.footnote.text })
  }
  return blocks
}

// ------------------------------------------------------------------ md / txt 渲染

function fnMarkerToMd(text: string): string {
  return text.replace(/\{\{fn:(\d+)\}\}/g, (_m: string, id: string): string => `[^${id}]`)
}

function fnMarkerToTxt(text: string): string {
  return text.replace(/\{\{fn:(\d+)\}\}/g, (_m: string, id: string): string => `〔注${id}〕`)
}

export function renderBookMd(blocks: Block[]): string {
  const out: string[] = []
  for (const b of blocks) {
    switch (b.kind) {
      case 'h1': out.push(`# ${b.text}`); break
      case 'h2': out.push(`## ${b.text}`); break
      case 'p': out.push(fnMarkerToMd(b.text)); break
      case 'caption': out.push(b.text); break
      case 'quote': out.push(b.lines.map((l) => `> ${l}`).join('\n')); break
      case 'code': out.push('```' + b.lang + '\n' + b.lines.join('\n') + '\n```'); break
      case 'ref': out.push(`[${b.index}] ${b.text}`); break
      case 'fn': out.push(`[^${b.id}]: ${b.text}`); break
      case 'table': {
        const lines = [`| ${b.header.join(' | ')} |`, `| ${b.header.map(() => '---').join(' | ')} |`]
        for (const r of b.rows) lines.push(`| ${r.join(' | ')} |`)
        out.push(lines.join('\n'))
        break
      }
    }
  }
  return out.join('\n\n') + '\n'
}

export function renderBookTxt(blocks: Block[]): string {
  const out: string[] = []
  for (const b of blocks) {
    switch (b.kind) {
      case 'h1': out.push(b.text); break
      case 'h2': out.push(b.text); break
      case 'p': out.push(fnMarkerToTxt(b.text)); break
      case 'caption': out.push(b.text); break
      case 'quote': out.push(b.lines.join('\n')); break
      case 'code': out.push(b.lines.join('\n')); break
      case 'ref': out.push(`[${b.index}] ${b.text}`); break
      case 'fn': out.push(`〔注${b.id}〕 ${b.text}`); break
      case 'table': {
        out.push([b.header.join('\t'), ...b.rows.map((r) => r.join('\t'))].join('\n'))
        break
      }
    }
  }
  return out.join('\n\n') + '\n'
}

/** sample-planted.md → sample-planted.txt：去掉 ATX 标题标记，其余原样保留（空行分段）。 */
export function stripMdToTxt(md: string): string {
  return (
    md
      .split('\n')
      .map((line) => line.replace(/^#{1,6}\s+/, ''))
      .join('\n')
      .trimEnd() + '\n'
  )
}

// ------------------------------------------------------------------ sample-planted.md（24 处植入）

export interface ExpectedItem {
  group: 'proofreading'
  ruleId: string
  /** 区间标记：在 sample-planted.md 中唯一出现（定位上下文）。 */
  quote: string
  /** 区间标记：quote 内的一段，标记期望被规则覆盖的「错误区间」（不保证 === 单个 hit.old，见 match）。 */
  wrong: string
  /** 期望的替换后文本：错误区间内所有重叠 hit 的 newText 依序拼回后的整段。 */
  right: string
  /** 比对口径：'exact' = 区间内单个 hit 且 hit.old === wrong；'span' = 区间内多 hit 复合 / hit.old 是 wrong 的子串。 */
  match?: 'exact' | 'span'
  /** match === 'span' 时：区间内应命中的各 hit.old（按位置序）。 */
  hitOlds?: string[]
}

/** 含 24 处明确植入的编校错误（每处 wrong 在全文只出现 1 次，quote 也只出现 1 次）。 */
export const PLANTED_MD: string = [
  '# 地方文献数字化整理的实践与思考',
  '',
  '近年来，地方文献的数字化整理工作在我省稳步推进。我们按照“统一规划;分级实施”的思路，把地方文献的整理做为一项长期任务来抓，既使条件有限，也努力保证著录质量。截至 2026.12.18，全省共整理地方文献 128000 册（件），数字化影像 35600 幅，建成专题资源库 12 个，取得了显著地成果。',
  '',
  '## 一、主要做法',
  '',
  '一是坚持"知识组织"与"文献数字化"并重，在统一著录规范的基础上开展分类标引。二是以认真得态度对待每一道工序，从文献普查、扫描到元数据著录均有专人负责。三是加强技术培训，许多读者迫不急待地想要查阅新上线的资源，我们据此优化了检索界面(见图1)。',
  '',
  '在文献类型上，我省的地方文献包括方志、年鉴、家谱...等类型，既包括刻本、抄本…也包括碑刻拓片。我们按照《地方文献著录规则》(共12章)的要求，对每种文献逐项著录，并建立了规范的元数据文档。其中，ＰＤＦ 格式的影像文件要统一命名，ＤＯＩ 标识符要逐条核对，确保长期可用。',
  '',
  '## 二、存在的主要问题',
  '',
  '第一,部分单位对著录规范的理解还不一致。有的把“文献数字化”简单地理解为扫描加存储，忽视了元数据著录的要求。第二，数字化成果的标注格式不统一，版本日期既有 2026/12/18 这样的写法，也有“二〇二六年十二月十八日”这样的写法。',
  '',
  '1、基础著录存在漏项。',
  '',
  '2、元数据审核不够严格。',
  '',
  '此外，工作中还存在 文献   数字化 与 整理   工作 环节衔接不畅的问题，研究--实践的转化也还不够充分。',
  '',
  '下一阶段，我们将继续做好以下几方面工作：一是完善著录规范，二是加强人员培训，三是推进知识组织与数字人文的深度融合，逐步实现地方文献从“藏”到“用”的转变。',
  '',
].join('\n')

export const PLANTED_EXPECTED: ExpectedItem[] = [
  { group: 'proofreading', ruleId: 'R-TYPO-PAIR', quote: '把地方文献的整理做为一项长期任务来抓', wrong: '做为', right: '作为', match: 'exact' },
  { group: 'proofreading', ruleId: 'R-TYPO-PAIR', quote: '既使条件有限，也努力保证著录质量', wrong: '既使', right: '即使', match: 'exact' },
  { group: 'proofreading', ruleId: 'R-DATE-FORMAT', quote: '截至 2026.12.18，全省共整理地方文献', wrong: '2026.12.18', right: '2026年12月18日', match: 'exact' },
  { group: 'proofreading', ruleId: 'R-NUM-THOUSAND', quote: '全省共整理地方文献 128000 册', wrong: '128000', right: '128,000', match: 'exact' },
  { group: 'proofreading', ruleId: 'R-NUM-THOUSAND', quote: '数字化影像 35600 幅', wrong: '35600', right: '35,600', match: 'exact' },
  { group: 'proofreading', ruleId: 'R-TYPO-PAIR', quote: '取得了显著地成果', wrong: '显著地成果', right: '显著的成果', match: 'exact' },
  { group: 'proofreading', ruleId: 'R-QUOTE-CURLY', quote: '坚持"知识组织"与', wrong: '"知识组织"', right: '“知识组织”', match: 'span', hitOlds: ['"', '"'] },
  { group: 'proofreading', ruleId: 'R-QUOTE-CURLY', quote: '与"文献数字化"并重', wrong: '"文献数字化"', right: '“文献数字化”', match: 'span', hitOlds: ['"', '"'] },
  { group: 'proofreading', ruleId: 'R-TYPO-PAIR', quote: '以认真得态度对待每一道工序', wrong: '认真得态度', right: '认真的态度', match: 'exact' },
  { group: 'proofreading', ruleId: 'R-TYPO-PAIR', quote: '许多读者迫不急待地想要查阅', wrong: '迫不急待', right: '迫不及待', match: 'exact' },
  { group: 'proofreading', ruleId: 'R-BRACKET-HALF2FULL', quote: '优化了检索界面(见图1)', wrong: '(见图1)', right: '（见图1）', match: 'span', hitOlds: ['(', ')'] },
  { group: 'proofreading', ruleId: 'R-ELLIPSIS', quote: '年鉴、家谱...等类型', wrong: '...', right: '……', match: 'exact' },
  { group: 'proofreading', ruleId: 'R-ELLIPSIS', quote: '既包括刻本、抄本…也包括碑刻拓片', wrong: '…', right: '……', match: 'exact' },
  { group: 'proofreading', ruleId: 'R-BRACKET-HALF2FULL', quote: '《地方文献著录规则》(共12章)的要求', wrong: '(共12章)', right: '（共12章）', match: 'span', hitOlds: ['(', ')'] },
  { group: 'proofreading', ruleId: 'R-HALF-FULL-ALNUM', quote: 'ＰＤＦ 格式的影像文件要统一命名', wrong: 'ＰＤＦ', right: 'PDF', match: 'exact' },
  { group: 'proofreading', ruleId: 'R-HALF-FULL-ALNUM', quote: 'ＤＯＩ 标识符要逐条核对', wrong: 'ＤＯＩ', right: 'DOI', match: 'exact' },
  { group: 'proofreading', ruleId: 'R-PUNCT-WIDTH', quote: '第一,部分单位对著录规范的理解还不一致', wrong: ',', right: '，', match: 'exact' },
  { group: 'proofreading', ruleId: 'R-PUNCT-WIDTH', quote: '“统一规划;分级实施”', wrong: ';', right: '；', match: 'exact' },
  { group: 'proofreading', ruleId: 'R-DATE-FORMAT', quote: '版本日期既有 2026/12/18 这样的写法', wrong: '2026/12/18', right: '2026年12月18日', match: 'exact' },
  { group: 'proofreading', ruleId: 'R-SEQ-STYLE', quote: '1、基础著录存在漏项', wrong: '1、', right: '1.', match: 'exact' },
  { group: 'proofreading', ruleId: 'R-SEQ-STYLE', quote: '2、元数据审核不够严格', wrong: '2、', right: '2.', match: 'exact' },
  { group: 'proofreading', ruleId: 'R-SPACE-REDUNDANT', quote: '还存在 文献   数字化 与', wrong: '文献   数字化', right: '文献 数字化', match: 'span', hitOlds: ['   '] },
  { group: 'proofreading', ruleId: 'R-SPACE-REDUNDANT', quote: '与 整理   工作 环节衔接不畅', wrong: '整理   工作', right: '整理 工作', match: 'span', hitOlds: ['   '] },
  { group: 'proofreading', ruleId: 'R-DASH', quote: '研究--实践的转化也还不够充分', wrong: '--', right: '——', match: 'exact' },
]

export function renderPlantedExpectedJson(): string {
  return JSON.stringify(PLANTED_EXPECTED, null, 2) + '\n'
}

// ------------------------------------------------------------------ sample-book.docx（zipWrite 直出最小 OOXML）

function xmlEsc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 段落里的 run 序列：普通文字 → w:r/w:t；{{fn:N}} → w:r/w:footnoteReference。 */
function paraRunsXml(text: string): string {
  const pieces = text.split(/\{\{fn:(\d+)\}\}/g)
  let out = ''
  for (let i = 0; i < pieces.length; i++) {
    if (i % 2 === 0) {
      const t = pieces[i]!
      if (t) out += `<w:r><w:t xml:space="preserve">${xmlEsc(t)}</w:t></w:r>`
    } else {
      out += `<w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteReference w:id="${pieces[i]!}"/></w:r>`
    }
  }
  return out
}

function paraXml(text: string, style?: string): string {
  const pPr = style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''
  return `<w:p>${pPr}${paraRunsXml(text)}</w:p>`
}

function tableXml(header: string[], rows: string[][]): string {
  const colW = 2400
  const grid = header.map(() => `<w:gridCol w:w="${colW}"/>`).join('')
  const cellXml = (t: string, head: boolean): string =>
    `<w:tc><w:tcPr><w:tcW w:w="${colW}" w:type="dxa"/>` +
    (head ? '<w:shd w:val="clear" w:color="auto" w:fill="D9E2F3"/>' : '') +
    `</w:tcPr><w:p>${paraRunsXml(t)}</w:p></w:tc>`
  const rowXml = (cells: string[], head: boolean): string =>
    `<w:tr>${head ? '<w:trPr><w:tblHeader/></w:trPr>' : ''}${cells.map((c) => cellXml(c, head)).join('')}</w:tr>`
  return (
    `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="${colW * header.length}" w:type="dxa"/>` +
    `<w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="1" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr>` +
    `<w:tblGrid>${grid}</w:tblGrid>${rowXml(header, true)}${rows.map((r) => rowXml(r, false)).join('')}</w:tbl>`
  )
}

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

function buildDocumentXml(blocks: Block[], footnoteIds: number[]): string {
  const body: string[] = []
  for (const b of blocks) {
    switch (b.kind) {
      case 'h1': body.push(paraXml(b.text, 'Heading1')); break
      case 'h2': body.push(paraXml(b.text, 'Heading2')); break
      case 'p': body.push(paraXml(b.text)); break
      case 'caption': body.push(paraXml(b.text)); break
      case 'quote':
        for (const ln of b.lines) body.push(paraXml(ln, 'Quote'))
        break
      case 'code':
        for (const ln of b.lines) body.push(paraXml(ln, 'CodeBlock'))
        break
      case 'ref': body.push(paraXml(`[${b.index}] ${b.text}`)); break
      case 'table': body.push(tableXml(b.header, b.rows)); break
      case 'fn': break // 脚注正文进 word/footnotes.xml，不进正文
    }
  }
  void footnoteIds
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    `<w:document xmlns:w="${W_NS}" xmlns:r="${R_NS}"><w:body>` +
    body.join('') +
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
    '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="851" w:footer="992" w:gutter="0"/>' +
    '</w:sectPr></w:body></w:document>'
  )
}

function buildFootnotesXml(footnotes: { id: number; text: string }[]): string {
  const head =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    `<w:footnotes xmlns:w="${W_NS}" xmlns:r="${R_NS}">` +
    '<w:footnote w:type="separator" w:id="-1"><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:r><w:separator/></w:r></w:p></w:footnote>' +
    '<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>'
  const items = footnotes
    .slice()
    .sort((a, b) => a.id - b.id)
    .map(
      (f) =>
        `<w:footnote w:id="${f.id}"><w:p><w:pPr><w:pStyle w:val="FootnoteText"/></w:pPr>` +
        '<w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteRef/></w:r>' +
        `<w:r><w:t xml:space="preserve"> ${xmlEsc(f.text)}</w:t></w:r></w:p></w:footnote>`,
    )
    .join('')
  return head + items + '</w:footnotes>'
}

const CONTENT_TYPES_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
  '<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>' +
  '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
  '</Types>'

const ROOT_RELS_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
  '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
  '</Relationships>'

const DOCUMENT_RELS_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
  '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>' +
  '</Relationships>'

const CORE_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
  '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
  'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ' +
  'xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
  `<dc:title>${xmlEsc(BOOK_TITLE)}</dc:title>` +
  '<dc:creator>bookreview fixtures</dc:creator>' +
  '<cp:lastModifiedBy>bookreview fixtures</cp:lastModifiedBy>' +
  '<dcterms:created xsi:type="dcterms:W3CDTF">2026-12-18T00:00:00Z</dcterms:created>' +
  '<dcterms:modified xsi:type="dcterms:W3CDTF">2026-12-18T00:00:00Z</dcterms:modified>' +
  '</cp:coreProperties>'

const STYLES_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
  `<w:styles xmlns:w="${W_NS}">` +
  '<w:docDefaults><w:rPrDefault><w:rPr>' +
  '<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="宋体" w:cs="Times New Roman"/>' +
  '<w:sz w:val="24"/><w:szCs w:val="24"/><w:lang w:val="en-US" w:eastAsia="zh-CN" w:bidi="ar-SA"/>' +
  '</w:rPr></w:rPrDefault>' +
  '<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="360" w:lineRule="auto"/></w:pPr></w:pPrDefault>' +
  '</w:docDefaults>' +
  '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>' +
  '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/>' +
  '<w:next w:val="Normal"/><w:qFormat/>' +
  '<w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="240" w:after="240"/><w:outlineLvl w:val="0"/></w:pPr>' +
  '<w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:eastAsia="黑体"/><w:b/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr>' +
  '</w:style>' +
  '<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/>' +
  '<w:next w:val="Normal"/><w:qFormat/>' +
  '<w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="200" w:after="120"/><w:outlineLvl w:val="1"/></w:pPr>' +
  '<w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:eastAsia="黑体"/><w:b/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr>' +
  '</w:style>' +
  '<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:qFormat/>' +
  '<w:pPr><w:ind w:left="480" w:right="480"/></w:pPr><w:rPr><w:i/><w:color w:val="404040"/></w:rPr></w:style>' +
  '<w:style w:type="paragraph" w:styleId="CodeBlock"><w:name w:val="Code Block"/><w:basedOn w:val="Normal"/>' +
  '<w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/><w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/></w:pPr>' +
  '<w:rPr><w:rFonts w:ascii="Courier New" w:hAnsi="Courier New" w:eastAsia="宋体"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr></w:style>' +
  '<w:style w:type="paragraph" w:styleId="FootnoteText"><w:name w:val="footnote text"/><w:basedOn w:val="Normal"/>' +
  '<w:pPr><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:rPr><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:style>' +
  '<w:style w:type="character" w:styleId="FootnoteReference"><w:name w:val="footnote reference"/>' +
  '<w:rPr><w:vertAlign w:val="superscript"/></w:rPr></w:style>' +
  '<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:tblPr><w:tblBorders>' +
  '<w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/>' +
  '<w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/>' +
  '<w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/>' +
  '<w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/>' +
  '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="auto"/>' +
  '<w:insideV w:val="single" w:sz="4" w:space="0" w:color="auto"/>' +
  '</w:tblBorders></w:tblPr></w:style>' +
  '</w:styles>'

/** 从块序直接拼出最小可用 .docx（确定性 zip：zipWrite 的固定时间戳 + deflate）。 */
export function buildSampleBookDocx(blocks: Block[]): Buffer {
  const footnotes = blocks.filter((b): b is Extract<Block, { kind: 'fn' }> => b.kind === 'fn')
  const documentXml = buildDocumentXml(blocks, footnotes.map((f) => f.id))
  const footnotesXml = buildFootnotesXml(footnotes)
  const encoder = new TextEncoder()
  const entries = [
    { name: '[Content_Types].xml', data: Buffer.from(encoder.encode(CONTENT_TYPES_XML)), method: 'deflate' as const },
    { name: '_rels/.rels', data: Buffer.from(encoder.encode(ROOT_RELS_XML)), method: 'deflate' as const },
    { name: 'docProps/core.xml', data: Buffer.from(encoder.encode(CORE_XML)), method: 'deflate' as const },
    { name: 'word/document.xml', data: Buffer.from(encoder.encode(documentXml)), method: 'deflate' as const },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(encoder.encode(DOCUMENT_RELS_XML)), method: 'deflate' as const },
    { name: 'word/styles.xml', data: Buffer.from(encoder.encode(STYLES_XML)), method: 'deflate' as const },
    { name: 'word/footnotes.xml', data: Buffer.from(encoder.encode(footnotesXml)), method: 'deflate' as const },
  ]
  return zipWrite(entries)
}

// ------------------------------------------------------------------ 汇总 / CLI

export interface FixtureFileInfo {
  name: string
  bytes: number
  sha256: string
}

export interface FixtureReport {
  outDir: string
  files: FixtureFileInfo[]
}

/** 内存里拼出 6 个 fixture 文件（测试可直接调用，不落盘）。 */
export function buildFixtureFiles(): { name: string; data: Buffer }[] {
  const blocks = buildBookBlocks()
  const bookMd = renderBookMd(blocks)
  const bookTxt = renderBookTxt(blocks)
  const docx = buildSampleBookDocx(blocks)
  const plantedTxt = stripMdToTxt(PLANTED_MD)
  return [
    { name: 'sample-book.md', data: Buffer.from(bookMd, 'utf8') },
    { name: 'sample-book.txt', data: Buffer.from(bookTxt, 'utf8') },
    { name: 'sample-book.docx', data: docx },
    { name: 'sample-planted.md', data: Buffer.from(PLANTED_MD, 'utf8') },
    { name: 'sample-planted.txt', data: Buffer.from(plantedTxt, 'utf8') },
    { name: 'sample-planted.expected.json', data: Buffer.from(renderPlantedExpectedJson(), 'utf8') },
  ]
}

/** 写盘并返回每个文件的字节数 / sha256（顺序固定 = FIXTURE_FILE_NAMES）。 */
export function generateFixtures(outDir: string = FIXTURES_DIR): FixtureReport {
  mkdirSync(outDir, { recursive: true })
  const files = buildFixtureFiles()
  const infos: FixtureFileInfo[] = []
  for (const f of files) {
    writeFileSync(join(outDir, f.name), f.data)
    infos.push({ name: f.name, bytes: f.data.length, sha256: sha256Hex(f.data) })
  }
  return { outDir, files: infos }
}

function isMain(): boolean {
  const argv1 = process.argv[1]
  if (!argv1) return false
  try {
    return import.meta.url === pathToFileURL(argv1).href
  } catch {
    return false
  }
}

if (isMain()) {
  const report = generateFixtures()
  for (const f of report.files) {
    process.stdout.write(`${f.name}\t${f.bytes}\t${f.sha256}\n`)
  }
  process.stdout.write(`fixtures -> ${report.outDir}\n`)
}
