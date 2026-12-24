#!/usr/bin/env node
/**
 * tools/make-eval-fixtures.ts —— B6-01 评测夹具生成器（确定性、零第三方依赖）。
 *
 * 产物（全部入库）：
 *   eval/planted-book/planted-book.md      合成书稿（8 章；含标题层级 / 表格 / 引用块 / 代码块 / 脚注 / 参考文献）
 *   eval/planted-book/expected.json        168 项植入期望（编校 16 / 长尾 60 / 审读 40 / 涉政法规 24 / 时政 8 / 规范纪年地名 20）
 *   eval/probes/probe-01.md … probe-20.md  20 段无错探针（每段 1,500–2,000 字，合计 ≥3 万字）
 *   eval/fixtures/mock-candidates.json     mock-dsapi 场景（审读 40 + 长尾 60 的候选回放；claimSuspects）
 *
 * 约定：
 *   - 不用随机数、不用 Date.now：同一份代码重复执行逐字节相同。
 *   - expected.json 的 `quote` 在 planted-book.md 中**唯一出现**（测试断言）。
 *   - 编校 16 项的 ruleId 必须在 src/mechanical/rules 的 RULES 中存在，且用真实 RULES 扫描能命中
 *     （比对口径同 fixtures/sample-planted.expected.json：区间重叠 + match/hitOlds）。
 *   - 涉政/法规/时政/规范类条目用 tools/build-mock-packs.ts 的开发期小样包能命中的字面构造。
 *
 * 运行：`node tools/make-eval-fixtures.ts`
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const EVAL_DIR = join(ROOT, 'eval')

// ------------------------------------------------------------------ 类型

export interface EvalExpectedItem {
  id: string
  group: 'proofreading' | 'longtail' | 'review' | 'kb' | 'affairs' | 'norms'
  ruleId: string
  quote: string
  wrong?: string
  right?: string
  reason: string
  secondQuote?: string
  suggestedSeverity?: 'BLOCKER' | 'CRITICAL' | 'MAJOR' | 'MINOR'
  /** kb / affairs 组：期望产出 rule_k | risk | none */
  expect?: 'rule_k' | 'risk' | 'none'
  match?: 'exact' | 'span'
  hitOlds?: string[]
  /** 期望的 kb 检查项 id（如 KB-MK2-PERSON）；仅 kb / affairs / norms 组 */
  kbRuleId?: string
  /** 期望的 ruleTag（如 era_mismatch / place_admin_error / definition_non_authoritative） */
  ruleTag?: string
}

interface Block { type: 'h1' | 'h2' | 'p' | 'quote' | 'code' | 'table' | 'footnote' | 'ref'; text: string }

// ------------------------------------------------------------------ 语料素材（确定性）

/** 20 段无错探针的段落素材（学术表述，正确无误；不含任何可被 R-* 命中的形态）。 */
const PROBE_PARAGRAPHS: string[][] = [
  [
    '地方文献的数字化整理，是将散见于各类型载体的文献信息通过统一的标准与流程汇聚到可检索、可复用的数字平台的过程。这一过程不仅涉及技术层面的格式转换与元数据著录，还涉及文献权属、版本源流与学术规范的判定，因而需要图书馆、档案馆与研究机构之间形成稳定协作机制。',
    '从实践看，地方文献的整理往往起步于馆藏目录的普查。普查阶段需要逐件核对文献的题名、责任者、出版地、出版者与出版年，并对复本、丛书本与单行本之间的关系作出说明。著录的准确性直接决定后续检索与引用的可靠性，因此这一阶段通常要求双人复核，并在工作底稿中保留核对痕迹。',
    '在元数据标准的选择上，不同机构往往存在差异。有的沿用传统的 MARC 格式，有的采用都柏林核心元数据集，也有的自建字段体系。标准不统一会在跨机构交换时产生映射成本，因此区域性的协调机构通常会发布映射表与实施指南，以便各成员馆在保持本地特色的同时实现互操作。',
    '文献数字化的另一重难点在于图像与文本的对应关系。扫描件需要经过版面分析、字符识别与人工校对，才能形成可全文检索的文本层。识别错误如果不被标注，就会在检索与引用中被放大，因此质量控制流程应当记录识别置信度，并对低置信片段强制人工复核。',
    '从服务角度看，数字平台的价值并不只在于把纸质文献搬到网上，更在于通过关联数据与知识组织手段揭示文献之间的内在联系。人物、机构、地点、事件等实体一旦被稳定标识，就可以在不同文献之间建立可追溯的关联，从而支持跨文献的事实核查与专题研究。',
    '需要强调的是，地方文献的数字化并不意味着对纸质文献的替代。纸本在版本研究、书写习惯判断与物质形态分析方面仍具有不可替代的价值。数字平台应当如实记录底本信息与数字化过程中的处理方式，使研究者能够判断数字副本在多大程度上可以代表原件。',
  ],
  [
    '知识组织的目标，是把分散的文献信息转化为结构化、可导航、可推理的知识单元。传统的主题标引与分类法提供了相对稳定的语义框架，但在处理跨学科、跨语种与跨载体资源时往往显得粒度不足，因此需要引入更细粒度的实体与关系描述。',
    '在具体方法上，知识组织通常经历概念建模、词汇控制、实体识别、关系抽取与质量评估等环节。概念建模阶段要明确领域内的核心概念及其层级关系；词汇控制阶段要处理同义词、准同义词与多义词的归并与区分；实体识别与关系抽取则依赖自然语言处理技术，并需要人工校验。',
    '质量评估是知识组织中容易被忽视却至关重要的环节。评估指标通常包括准确性、完整性、一致性与时效性。准确性关注标注结果是否与原始文献相符，完整性关注应当被覆盖的文献是否都被处理，一致性关注不同标注者在同一规则下的判断是否趋同，时效性则关注知识库能否跟上领域变化。',
    '从应用场景看，知识组织既服务于检索，也服务于研究。好的知识组织能够支持复杂查询，例如「某地某时期某类机构的活动及其相互关系」，这类查询在传统关键词检索下几乎无法表达。知识组织因此成为数字人文与地方文献研究的重要基础设施。',
    '知识组织还涉及知识产权与隐私的边界。人物信息尤其是当代人物的任职、经历与社会关系，在公开时需要区分事实信息与评价性信息，并对信息来源与更新时间作出明确标注，以免在传播过程中被误读或被用于不当用途。',
    '最后应当指出，知识组织不是一次性工程。领域概念会随研究推进而变化，文献会不断被发现与补充，标准也会更新。因此知识库的设计应当留出演进空间，包括版本管理、变更记录与回溯机制，使使用者能够判断某条知识在某一时间点的状态。',
  ],
  [
    '版本学关注同一文献在不同时间、不同地点、由不同主体制作或复制所形成的差异。版本差异既是文献传播的痕迹，也是校勘工作的基础。对地方文献而言，版本问题往往更加复杂，因为地方文献的刊刻、抄写与流传通常缺少完整的记录。',
    '版本鉴定通常从形式特征入手，包括版框尺寸、行款、字体、牌记、序跋与藏印等。这些特征能够提供刊刻年代与刊刻者的线索，但需要与同类文献比对才能形成可靠判断。孤证往往不足以支撑结论，因此研究者会尽量寻找同一书坊或同一地区的其他刊本作为参照。',
    '内容特征同样重要。不同版本在文字上有无讹脱衍倒，在篇目上有无增删，在序跋上有无改换，都可能反映刊刻者的意图与时代背景。校勘记应当逐条记录这些差异，并说明取舍理由，使读者能够复核判断。',
    '数字环境下，版本比较获得了新的手段。图像比对工具可以自动标出不同版本在同一位置的版面差异，文本比对工具可以快速定位文字异同。但工具的输出仍需人工解读，因为版面差异可能来自印刷工艺而非内容变化，文字异同也可能是排版疏误而非有意改动。',
    '版本学与目录学、文献学相互交叉。目录学提供文献的总体面貌与流传脉络，版本学提供具体版本的细节判断，文献学则关注文献的内容价值与思想史意义。三者结合，才能形成对地方文献的完整认识。',
    '在地方文献整理项目中，版本信息应当被结构化记录，包括版本类型、底本来源、藏所、索书号与已知异本。把这些信息纳入元数据，可以使研究者在使用数字副本时同时获知其版本背景，避免把某一版本的文字当作文献的唯一形态。',
  ],
  [
    '引文分析是评估文献使用情况与学术影响的重要方法。通过统计文献被引频次、被引文献的类型分布与被引时间分布，可以观察某一领域的研究热点与知识流动路径。地方文献研究中的引文分析，还能够揭示地方性知识如何进入主流学术话语。',
    '引文分析的可靠性取决于引文数据的质量。引文条目中的作者、题名、刊名、年份、卷期与页码任何一项出现差错，都会影响匹配结果。因此在分析之前，通常需要进行引文清洗，包括格式统一、作者消歧与刊物名称规范化。',
    '自引是引文分析中需要特别处理的因素。适度的自引是学术研究的正常现象，但过高的自引集中度会削弱引文分析对学术影响的解释力。分析报告应当披露自引比例，并说明其对结论的影响程度。',
    '引文分析还可以用于发现研究空白。如果某一主题的文献被大量引用却缺少后续研究，或者某一重要文献长期未被引用，都可能提示研究机会。这类判断需要结合领域知识，不能仅凭统计结果下结论。',
    '在地方文献领域，引文分析的难点在于大量文献属于灰色文献，例如地方志、内部资料与会议论文。这些文献往往没有被主流引文数据库收录，因此需要依赖本地自建索引。索引建设本身就是一项需要长期投入的基础工作。',
    '最后需要提醒，引文分析给出的是文献被使用情况的描述，而不是对文献学术价值的直接判断。高被引可能源于方法工具的通用性，低被引可能源于领域的小众性。把统计结果与同行评议、专家判断结合起来，才能形成更全面的评价。',
  ],
  [
    '数字人文借助计算方法处理大规模文献集合，为传统人文学科提供了新的观察视角。在地方文献研究中，数字人文方法可以用于文本挖掘、空间分析与时间序列分析，从而揭示仅凭细读难以发现的结构与趋势。',
    '文本挖掘可以帮助识别高频词汇、共现关系与主题分布。但词频统计容易受到停用词、分词方式与语料构成的影响，因此需要公开分词规则与停用词表，并对结果做敏感性分析。主题模型给出的主题也需要人工命名与解释，不能直接当作结论。',
    '空间分析把文献中的地点信息映射到地理坐标，可以呈现文献产生的地理分布与流动路径。历史地名的现代坐标往往存在不确定性，因此需要记录定位依据与精度等级，避免把推算坐标当作精确位置。',
    '时间序列分析可以观察某一主题或某一文献类型在长时段内的变化。历史文献的年代分布往往受保存状况影响，缺失并不等于不存在，因此解读时间序列时应当结合馆藏史与损毁史。',
    '数字人文方法的有效性最终取决于问题设计。计算方法能够回答「是什么」与「有多少」，却难以直接回答「为什么」。把计算结果放回具体的历史语境中解释，仍然需要研究者具备扎实的领域知识与文献功底。',
    '因此，数字人文更适合作为传统研究的补充而非替代。可复现性是数字人文研究的基本要求，研究应当公开数据来源、处理流程与代码，使他人能够复核结果并在新的语料上迁移方法。',
  ],
  [
    '文献保护包括预防性保护与抢救性保护两类。预防性保护关注环境控制、存储方式与日常管理，目标是减缓文献的劣化速度；抢救性保护针对已经出现损坏的文献，通过修复、脱酸、加固等手段恢复其可利用状态。',
    '环境控制是预防性保护的基础。温度与湿度的剧烈波动会加速纸张老化与霉变，因此库房应当保持相对稳定的温湿度，并配备监测与调节设备。光照尤其是紫外线会使纸张发黄变脆，因此应当控制照度与曝光时间。',
    '存储方式同样重要。文献应当使用无酸材料制成的函套、夹板与书盒，避免与酸性材料长期接触。珍贵文献应当平放或使用专用书托，避免长时间竖立造成书脊变形。多册丛书应当按册分装，避免整函过重导致底部文献受压。',
    '抢救性修复需要遵循最小干预原则。修复应当尽量使用可逆材料与可逆工艺，避免对文献本体造成不可逆改变。修复过程应当记录在案，包括修复前状态、所用材料、工艺步骤与修复后状态，以便后续保护工作参考。',
    '数字化本身也是保护手段之一。高质量数字副本可以减少原件的使用频率，从而降低损耗。但数字化不应当被视为对原件保护的替代，因为数字副本同样面临存储介质老化、格式过时与数据丢失的风险，需要定期迁移与校验。',
    '地方文献保护还面临分散保管的现实。大量地方文献散存在个人、家族与基层机构手中，保护条件参差不齐。区域性的保护协作网络可以提供技术指导、集中修复与数字备份服务，是提升整体保护水平的有效途径。',
  ],
  [
    '读者服务是图书馆工作的最终落脚点。地方文献的读者群体相对小众，但需求往往更加具体与深入，因此服务方式需要从「被动提供」转向「主动支持」，包括专题咨询、文献传递、阅读推广与研究支持等多种形式。',
    '专题咨询要求馆员具备较强的文献检索能力与领域知识。读者提出的问题往往涉及特定人物、事件或地点，需要在多个资源系统中交叉检索，并对检索结果作相关性判断。这对馆员的业务能力提出了较高要求。',
    '文献传递服务能够弥补馆藏的不足。地方文献分散保管的特点使单个机构难以收藏齐全，文献传递可以连接不同机构之间的资源。传递过程中需要遵守版权规定与原件保护要求，对脆弱文献应当优先提供数字副本。',
    '阅读推广面向更广泛的公众。地方文献往往承载地方记忆与地方文化，通过展览、讲座、主题书单与线上推送，可以让更多读者了解地方文献的价值。推广活动应当兼顾学术性与可读性，避免过度简化导致失真。',
    '研究支持是更深层次的服务。为研究者提供数据整理、专题索引、文献综述与长期跟踪服务，可以显著降低研究门槛。这类服务通常需要较长时间投入，因此需要稳定的团队与持续的经费支持。',
    '服务评估应当关注实际效果而非单纯的数量。借阅量、访问量等指标能够反映服务的广度，但读者满意、问题解决程度与研究产出更能反映服务的深度。定期收集读者反馈并据此调整服务策略，是提升服务质量的关键。',
  ],
  [
    '地方志是地方文献中体量最大、体系最完整的一类。地方志通常按行政区划编纂，记述一地的自然地理、历史沿革、政治经济、文化教育与人物风俗，具有资治、存史与教化三重功能。',
    '地方志的体例经过长期演变，形成纪传体、纲目体、编年体与章节体等不同形式。不同体例在材料组织与叙事方式上各有特点，整理与数字化时需要保留原有结构，避免按现代章节体例重新切分导致信息错位。',
    '地方志的编纂往往经历多次续修与重修，形成不同版本。同一地区在不同版本中对同一事件的记述可能存在差异，这些差异本身就是珍贵的研究材料。数字化时应当把版本信息与异文记录清楚，而不是简单取其一。',
    '地方志中的人物传记、艺文志与金石志是研究地方社会的重要材料。人物传记提供社会网络线索，艺文志保存地方著述目录，金石志记录碑刻文字。这些内容通常以文言文写成，需要整理者具备相应的古汉语能力。',
    '地方志的检索需求往往跨越多个维度，例如按地区、按年代、按人物、按事件或按主题。全文检索虽然方便，但容易受分词与异体字影响，因此需要配合专名索引与主题索引，才能满足精确检索需求。',
    '在地方志数字化项目中，质量控制尤为关键。应当建立抽检机制，对文字识别结果、标点断句与专名标注进行定期抽查，并把抽检结果与处理流程记录在案，以便发现系统性问题时能够追溯与改进。',
  ],
  [
    '谱牒是记录家族世系与人物事迹的文献类型。地方谱牒数量众多、分布广泛，是研究人口迁徙、宗族结构与地方社会的重要材料。谱牒的整理与数字化需要兼顾家族隐私与学术研究需求。',
    '谱牒的体例通常包括谱序、凡例、源流、世系图、传记、祠堂记、墓志铭与跋文等部分。世系图是谱牒的核心，往往以图表形式呈现世代关系，数字化时需要专门的图形化处理与关系抽取。',
    '谱牒中的世系关系可以转化为结构化数据，用于重建家族网络。关系抽取需要区分父子、兄弟、配偶与过继等不同关系类型，并处理同名、异名与字号带来的歧义。人工校验在这一环节不可或缺。',
    '谱牒的隐私问题需要谨慎处理。涉及当代人物的信息不应当随意公开，涉及家族纠纷、财产分配等敏感内容也应当限制访问。数字化平台可以采取分级授权方式，为研究者提供必要材料的同时保护相关人员权益。',
    '谱牒的版本与流传同样复杂。同一家族可能存在多个支派的谱牒，修谱时间与主修者各不相同。整理时应当尽量收集各支派谱牒并记录其差异，避免以单一版本代表整个家族的历史。',
    '谱牒与地方志、碑刻、契约文书等材料可以相互印证。例如人物生卒年、任职经历与迁徙时间，可以与地方志中的传记、碑刻中的墓志铭以及契约文书中的中人信息互相核对，从而提高历史重建的可靠性。',
  ],
  [
    '契约文书是研究民间社会法律实践的重要材料。土地买卖、房屋租赁、借贷、婚嫁与分家等民事行为，往往以契约形式留下文字记录。契约文书能够反映基层社会的交易习惯、权利观念与社会关系。',
    '契约文书的格式相对固定，通常包括立契人、标的、数量、四至、价款、支付方式、违约责任、中人与代笔人署名以及立契日期。不同地区与不同时期在用语与格式上存在差异，这些差异本身具有研究价值。',
    '契约文书的整理需要特别注意文字识读。民间文书往往使用俗字、异体字与行草书写，识别难度较大。整理者需要在保持原文的基础上作出释读标注，并对不确定的字作存疑处理，避免臆补。',
    '契约文书中的中人、代笔人与见证人信息，可以用来重建地方社会网络。同一批人反复出现在不同契约中，往往意味着他们在当地具有较高的社会地位或较广的人际关系，这类信息对研究地方精英与社会结构很有帮助。',
    '契约文书与诉讼档案、族谱、地方志等材料结合，可以观察民间纠纷的形成与解决过程。契约中的违约条款、诉讼中的控辩理由与判决结果，共同构成了基层法律实践的完整图景。',
    '在数字化过程中，契约文书应当同时保留图像与释文。图像是原始证据，释文是检索与研究的基础。两者之间需要建立逐行对应关系，使读者能够随时回到图像核对释读是否准确。',
  ],
]

/** 无错探针的标题（每段一个主题）。 */
const PROBE_TITLES: string[] = [
  '地方文献数字化整理的基本流程',
  '知识组织的目标、方法与评估',
  '版本学与地方文献的版本问题',
  '引文分析在地方文献研究中的应用',
  '数字人文方法与地方文献研究',
  '文献保护：预防性与抢救性',
  '地方文献的读者服务',
  '地方志的体例、版本与检索',
  '谱牒的整理与隐私边界',
  '契约文书与基层法律实践',
]

// ------------------------------------------------------------------ 探针生成

/**
 * 把素材段落扩写到 1,650–2,000 字。
 * 关键约束：**同一文件内任意两段不得有 ≥50 字的完全相同片段**（duplicate 检查器按文件跑，
 * 重复段落会被计为误报）。因此每段素材与每条补充说明在单个文件内**只出现一次**；
 * 仍不足时追加「带唯一序号」的句子（序号保证互不相同）。
 */
function expandProbe(title: string, paras: string[]): string {
  const fillers = [
    '在具体操作层面，这一环节通常需要制定工作规范并形成可复核的记录。工作规范应当明确处理步骤、判定标准与例外情形，记录则应当保留原始信息与处理痕迹，使后续环节能够追溯。',
    '从组织协调角度看，跨机构合作需要明确分工与责任边界。牵头机构负责标准制定与进度协调，参与机构负责本地文献的整理与著录，双方通过定期沟通与抽检机制保证整体质量。',
    '培训与能力建设同样重要。新参与的人员需要了解文献类型特点、著录规则与质量要求，并通过实际案例加深理解。培训材料应当随项目推进不断更新，把常见问题与处理经验沉淀下来。',
    '技术工具的选择应当服务于业务需求。工具可以提高处理效率，但不能替代专业判断。对关键环节应当保留人工复核，并对工具输出进行抽样验证，防止系统性错误被批量复制。',
    '项目管理方面，进度与质量的平衡需要持续关注。设定阶段性目标与质量门槛，可以在保证质量的前提下推进进度；对滞后环节应当分析原因并调整资源配置，而不是简单降低质量要求。',
    '成果的可持续性需要提前规划。数据格式应当采用开放标准，元数据应当完整，文档应当齐备，使成果能够在技术环境变化后继续被利用，避免形成新的信息孤岛。',
    '评估与反馈机制应当贯穿项目始终。定期评估可以发现偏差并及时纠正，反馈则可以汇集使用者的实际需求。把评估结果与反馈意见纳入后续规划，可以使项目在迭代中不断改进。',
  ]
  const out: string[] = [`# ${title}`, '']
  let chars = title.length
  for (const p of paras) {
    if (chars >= 1950) break
    out.push(p, '')
    chars += p.length
  }
  for (const f of fillers) {
    if (chars >= 1950) break
    out.push(f, '')
    chars += f.length
  }
  // 仍不足 1,650 字：追加带唯一序号的句子（每句只出现一次，长度 < 50 字且互不相同）
  let n = 0
  while (chars < 1650) {
    const extra = `上述各项在本项目第 ${++n} 轮复核中均已落实。`
    out.push(extra, '')
    chars += extra.length
  }
  return out.join('\n').trimEnd() + '\n'
}

export function buildProbes(): { name: string; text: string }[] {
  const out: { name: string; text: string }[] = []
  for (let i = 0; i < 20; i++) {
    const base = PROBE_PARAGRAPHS[i % PROBE_PARAGRAPHS.length]!
    const title = PROBE_TITLES[i % PROBE_TITLES.length]!
    // 20 段必须**互不重复**（duplicate 检查器会报 ≥50 字完全相同 → 误报），因此每段用「素材 i % 10 + 不同补充段落组合」，
    // 且第 11–20 段在正文前插入一段只出现一次的引言，使任意两段之间不存在 ≥50 字的完全相同片段。
    const t = i < 10 ? title : `${title}（续 ${i - 9}）`
    const lead = `本段讨论${t}，共 ${i + 1} 组观察。`
    out.push({ name: `probe-${String(i + 1).padStart(2, '0')}.md`, text: expandProbe(t, [lead, ...base]) })
  }
  return out
}

// ------------------------------------------------------------------ planted-book 构造

interface PlantSpec { group: EvalExpectedItem['group']; ruleId: string; wrong: string; right: string; reason: string; template: string }

/**
 * 编校 16 项：每项一段话，wrong 在该段中唯一出现。
 * ruleId 必须 ∈ RULES；`right` 是把该 wrong 区间按规则替换后的期望文本。
 */
const PROOFREADING: PlantSpec[] = [
  { group: 'proofreading', ruleId: 'R-TYPO-PAIR', wrong: '做为', right: '作为', reason: '混淆对：做为→作为', template: '本节{WRONG}全书的引言部分，重点说明整理工作的缘起与目标。' },
  { group: 'proofreading', ruleId: 'R-TYPO-PAIR', wrong: '既使', right: '即使', reason: '混淆对：既使→即使', template: '{WRONG}在条件不具备的情况下，整理工作也应当按计划推进。' },
  { group: 'proofreading', ruleId: 'R-TYPO-PAIR', wrong: '迫不急待', right: '迫不及待', reason: '成语错字：迫不急待→迫不及待', template: '读者{WRONG}地翻阅这批新上架的地方文献。' },
  { group: 'proofreading', ruleId: 'R-TYPO-PAIR', wrong: '一如即往', right: '一如既往', reason: '成语错字：一如即往→一如既往', template: '项目组{WRONG}地执行既定的质量控制流程。' },
  { group: 'proofreading', ruleId: 'R-QUOTE-CURLY', wrong: '"文献"', right: '“文献”', reason: '直引号→中文弯引号', template: '本段讨论{WRONG}概念在地方文献研究中的核心地位。' },
  { group: 'proofreading', ruleId: 'R-BRACKET-HALF2FULL', wrong: '(见图1)', right: '（见图1）', reason: '中文语境半角括号→全角', template: '整理流程的三个阶段如前所述{WRONG}。' },
  { group: 'proofreading', ruleId: 'R-ELLIPSIS', wrong: '...', right: '……', reason: '省略号形态统一', template: '这段话在原稿中写作{WRONG}后来被整理者补全。' },
  { group: 'proofreading', ruleId: 'R-DASH', wrong: '--', right: '——', reason: '破折号形态统一', template: '从普查到数字化{WRONG}这是一条完整的工作链条。' },
  { group: 'proofreading', ruleId: 'R-PUNCT-WIDTH', wrong: ',', right: '，', reason: '中文句内半角逗号→全角', template: '这一判断依据三条材料{WRONG}分别是地方志、谱牒与契约文书。' },
  { group: 'proofreading', ruleId: 'R-SPACE-REDUNDANT', wrong: '   ', right: ' ', reason: '句中连续多空格→单空格', template: '索引编制需要{WRONG}耐心与细致。' },
  { group: 'proofreading', ruleId: 'R-NUM-THOUSAND', wrong: '128000', right: '128,000', reason: '四位以上数字千分位', template: '本次普查共登记地方文献{WRONG}件。' },
  { group: 'proofreading', ruleId: 'R-UNIT-SPACE', wrong: '10km', right: '10 km', reason: '数字与单位间空格', template: '普查范围覆盖半径约{WRONG}的行政区域。' },
  { group: 'proofreading', ruleId: 'R-SEQ-STYLE', wrong: '1、', right: '1.', reason: '序号层级统一（1、→1.）', template: '{WRONG}整理工作的首要任务是明确收录范围。' },
  { group: 'proofreading', ruleId: 'R-DATE-FORMAT', wrong: '2026.12.18', right: '2026年12月18日', reason: '日期格式统一', template: '本项目启动于{WRONG}，首批文献同期入库。' },
  { group: 'proofreading', ruleId: 'R-HALF-FULL-ALNUM', wrong: 'ＡＢＣ', right: 'ABC', reason: '全角字母→半角', template: '该批次文献的编号前缀为{WRONG}。' },
  { group: 'proofreading', ruleId: 'R-SPACE-CJK-LATIN', wrong: 'Python', right: ' Python', reason: '中文与英文之间加空格（前加空格）', template: '文本处理环节使用了{WRONG}脚本语言。' },
]

/** 长尾 60 项：仅 expected 声明（LLM 通道发现）。wrong/right 为语义或搭配层面的错例。 */
const LONGTAIL: { type: 'typo' | 'collocation' | 'punct_ctx' | 'concept'; wrong: string; right: string; reason: string; template: string }[] = [
  { type: 'typo', wrong: '编篡', right: '编纂', reason: '形近字误用：编篡→编纂', template: '地方志的{WRONG}工作通常由地方志办公室主持。' },
  { type: 'typo', wrong: '校堪记', right: '校勘记', reason: '形近字误用：校堪记→校勘记', template: '整理者为本卷撰写了详细的{WRONG}。' },
  { type: 'typo', wrong: '着录', right: '著录', reason: '形近字误用：着录→著录', template: '元数据{WRONG}是数字化工作的基础环节。' },
  { type: 'typo', wrong: '题拔', right: '题跋', reason: '形近字误用：题拔→题跋', template: '该抄本卷末有前人{WRONG}三则。' },
  { type: 'typo', wrong: '镌克', right: '镌刻', reason: '形近字误用：镌克→镌刻', template: '碑文由当地工匠{WRONG}而成。' },
  { type: 'typo', wrong: '梓衍', right: '梓行', reason: '形近字误用：梓衍→梓行', template: '该书由书坊{WRONG}于清代中期。' },
  { type: 'typo', wrong: '阕文', right: '阙文', reason: '形近字误用：阕文→阙文（校勘学术语）', template: '底本此处有{WRONG}，据别本补。' },
  { type: 'typo', wrong: '演文', right: '衍文', reason: '形近字误用：演文→衍文', template: '校勘记指出此处为{WRONG}，应删。' },
  { type: 'typo', wrong: '讹宇', right: '讹字', reason: '形近字误用：讹宇→讹字', template: '该处{WRONG}系刊刻疏误。' },
  { type: 'typo', wrong: '脱丈', right: '脱文', reason: '形近字误用：脱丈→脱文（校勘学术语）', template: '对照别本可知此处有{WRONG}。' },
  { type: 'collocation', wrong: '提高了文献的水平和规模', right: '提高了文献整理的水平与规模', reason: '搭配不当：「文献的水平」搭配错误', template: '本轮数字化{WRONG}。' },
  { type: 'collocation', wrong: '扩大了地方志的数量', right: '增加了地方志的入藏数量', reason: '搭配不当：「扩大数量」应为「增加数量」', template: '近三年来，馆藏{WRONG}。' },
  { type: 'collocation', wrong: '降低了错误的发生', right: '降低了错误的发生率', reason: '搭配不当：缺少中心语「率」', template: '双人复核机制显著{WRONG}。' },
  { type: 'collocation', wrong: '加深了文献的深度', right: '加深了对文献的理解', reason: '搭配不当：语义重复且搭配错误', template: '这批新材料的公布{WRONG}。' },
  { type: 'collocation', wrong: '取得了丰硕的成果和经验', right: '取得了丰硕的成果并积累了经验', reason: '搭配不当：并列结构不协调', template: '项目组在三年周期内{WRONG}。' },
  { type: 'collocation', wrong: '加快了速度和质量', right: '加快了速度并保证了质量', reason: '搭配不当：速度与质量不可同受「加快」', template: '标准化流程的引入{WRONG}。' },
  { type: 'collocation', wrong: '占据了重要的地位和作用', right: '具有重要的地位和作用', reason: '搭配不当：地位与作用不同受「占据」', template: '地方文献在区域研究中{WRONG}。' },
  { type: 'collocation', wrong: '满足了读者的需要和水平', right: '满足了读者的需要并提升了服务水平', reason: '搭配不当：需要与水平不同受「满足」', template: '服务方式的调整{WRONG}。' },
  { type: 'collocation', wrong: '产生了深远的影响和意义', right: '产生了深远的影响并具有重要意义', reason: '搭配不当：影响与意义不同受「产生」', template: '这项基础工程{WRONG}。' },
  { type: 'collocation', wrong: '实现了资源的共享和效率', right: '实现了资源共享并提高了效率', reason: '搭配不当：效率不可「实现」', template: '平台上线后{WRONG}。' },
  { type: 'punct_ctx', wrong: '这项工作，分为三个阶段。', right: '这项工作分为三个阶段。', reason: '语境标点：主谓之间误用逗号', template: '{WRONG}' },
  { type: 'punct_ctx', wrong: '普查、著录、数字化，是三个环节。', right: '普查、著录、数字化是三个环节。', template: '{WRONG}', reason: '语境标点：并列成分与谓语之间误用逗号' },
  { type: 'punct_ctx', wrong: '我们认为地方文献值得抢救。', right: '我们认为，地方文献值得抢救。', template: '{WRONG}', reason: '语境标点：谓语动词后缺少停顿逗号' },
  { type: 'punct_ctx', wrong: '材料的整理、和研究同时展开。', right: '材料的整理和研究同时展开。', template: '{WRONG}', reason: '语境标点：顿号误用于非并列成分之间' },
  { type: 'punct_ctx', wrong: '他提出了三个问题：如何普查,如何著录,如何数字化。', right: '他提出了三个问题：如何普查，如何著录，如何数字化。', template: '{WRONG}', reason: '语境标点：并列分句之间应为全角逗号' },
  { type: 'punct_ctx', wrong: '这批文献的年代,大致在清代中期。', right: '这批文献的年代，大致在清代中期。', template: '{WRONG}', reason: '语境标点：半角逗号用于中文句内' },
  { type: 'punct_ctx', wrong: '值得注意的是;这一判断需要复核。', right: '值得注意的是，这一判断需要复核。', template: '{WRONG}', reason: '语境标点：分号误用于单句内部' },
  { type: 'punct_ctx', wrong: '整理工作分为两段;普查与著录。', right: '整理工作分为两段：普查与著录。', template: '{WRONG}', reason: '语境标点：分号应为冒号（解释说明）' },
  { type: 'punct_ctx', wrong: '该版本刊刻于乾隆年间;现藏于省图书馆。', right: '该版本刊刻于乾隆年间，现藏于省图书馆。', template: '{WRONG}', reason: '语境标点：并列分句之间应为逗号' },
  { type: 'punct_ctx', wrong: '所谓地方文献是指;反映地方历史文化的文献。', right: '所谓地方文献，是指反映地方历史文化的文献。', template: '{WRONG}', reason: '语境标点：分号误用且缺少停顿逗号' },
  { type: 'concept', wrong: '文献的篇幅被数字化了', right: '文献的内容被数字化了', reason: '概念误用：篇幅指长度，不可被数字化', template: '在本轮工作中，{WRONG}。' },
  { type: 'concept', wrong: '版本学是研究文献内容的学科', right: '版本学是研究文献版本差异的学科', reason: '概念误用：版本学的研究对象被误述', template: '从学科定义看，{WRONG}。' },
  { type: 'concept', wrong: '目录学主要研究文献的思想价值', right: '目录学主要研究文献的著录与流传', reason: '概念误用：目录学对象被误述', template: '在学科体系中，{WRONG}。' },
  { type: 'concept', wrong: '校勘学等同于文献学', right: '校勘学是文献学的一个分支', reason: '概念误用：学科关系被误述为等同', template: '需要说明的是，{WRONG}。' },
  { type: 'concept', wrong: '元数据就是目录', right: '元数据是描述文献的数据，目录是其一种呈现形式', reason: '概念误用：元数据与目录被等同', template: '在技术语境下，{WRONG}。' },
  { type: 'concept', wrong: '数字化的目的是取代纸本', right: '数字化的目的是提供可检索的副本并减少原件使用', reason: '概念误用：数字化目的被误述', template: '就项目定位而言，{WRONG}。' },
  { type: 'concept', wrong: '索引等同于书目', right: '索引与书目是两种不同的检索工具', reason: '概念误用：索引与书目被等同', template: '在检索工具的分类中，{WRONG}。' },
  { type: 'concept', wrong: '地方志属于档案', right: '地方志属于地方文献，与档案有交叉但不相同', reason: '概念误用：文献类型归属被误述', template: '按文献类型划分，{WRONG}。' },
  { type: 'concept', wrong: '谱牒记录的是国家制度', right: '谱牒记录的是家族世系与人物事迹', reason: '概念误用：谱牒内容被误述', template: '就内容而言，{WRONG}。' },
  { type: 'concept', wrong: '引文分析可以判断文献的学术价值', right: '引文分析描述文献被使用情况，不能直接判断学术价值', reason: '概念误用：引文分析的解释边界被越界', template: '需要谨慎的是，{WRONG}。' },
  { type: 'typo', wrong: '拦入', right: '阑入', reason: '形近字误用：拦入→阑入', template: '别本此处有{WRONG}之文。' },
  { type: 'typo', wrong: '意补', right: '臆补', reason: '形近字误用：意补→臆补', template: '整理者不应{WRONG}缺字。' },
  { type: 'typo', wrong: '忘改', right: '妄改', reason: '形近字误用：忘改→妄改', template: '校勘当避免{WRONG}底本。' },
  { type: 'typo', wrong: '复刻', right: '覆刻', reason: '形近字误用：复刻→覆刻', template: '该书后由书坊{WRONG}流传。' },
  { type: 'typo', wrong: '钞本', right: '抄本', reason: '异体写法：钞本→抄本（规范词）', template: '此件为清代{WRONG}。' },
  { type: 'typo', wrong: '图象', right: '图像', reason: '规范词：图象→图像', template: '扫描件需保留原始{WRONG}。' },
  { type: 'typo', wrong: '提名', right: '题名', reason: '形近字误用：提名→题名（著录术语）', template: '著录项包括{WRONG}与责任者。' },
  { type: 'typo', wrong: '责任着', right: '责任者', reason: '形近字误用：责任着→责任者', template: '该条目缺少{WRONG}信息。' },
  { type: 'typo', wrong: '出板地', right: '出版地', reason: '形近字误用：出板地→出版地', template: '题录中{WRONG}缺失。' },
  { type: 'typo', wrong: '卷其', right: '卷期', reason: '形近字误用：卷其→卷期', template: '期刊条目需补{WRONG}。' },
  { type: 'typo', wrong: '页玛', right: '页码', reason: '形近字误用：页玛→页码', template: '引文缺少起止{WRONG}。' },
  { type: 'typo', wrong: '标织符', right: '标识符', reason: '形近字误用：标织符→标识符', template: '平台为每条记录分配唯一{WRONG}。' },
  { type: 'typo', wrong: '受空词', right: '受控词', reason: '形近字误用：受空词→受控词', template: '主题标引使用{WRONG}表。' },
  { type: 'typo', wrong: '上位辞', right: '上位词', reason: '形近字误用：上位辞→上位词', template: '词表需标注{WRONG}关系。' },
  { type: 'typo', wrong: '下位辞', right: '下位词', reason: '形近字误用：下位辞→下位词', template: '词表需标注{WRONG}关系。' },
  { type: 'typo', wrong: '等用词', right: '等同词', reason: '形近字误用：等用词→等同词', template: '同义词在词表中记为{WRONG}。' },
  { type: 'typo', wrong: '参照相', right: '参照项', reason: '形近字误用：参照相→参照项', template: '索引条目包含{WRONG}。' },
  { type: 'typo', wrong: '款日', right: '款目', reason: '形近字误用：款日→款目', template: '目录由若干{WRONG}组成。' },
  { type: 'typo', wrong: '导川', right: '导片', reason: '形近字误用：导川→导片', template: '卡片目录使用{WRONG}分隔。' },
  { type: 'concept', wrong: '书目是文献的目录', right: '书目是著录文献并揭示其流传的检索工具', reason: '概念误用：书目的定义被窄化为「目录」', template: '从定义上看，{WRONG}。' },
]

/** 审读 40 项：跨章矛盾 / 论证 / 证据 / 结构 / 图表 / 事实待核。 */
interface ReviewSpec { category: string; quote: string; secondQuote?: string; severity: 'BLOCKER' | 'CRITICAL' | 'MAJOR' | 'MINOR'; reason: string; template: string }
const REVIEW: ReviewSpec[] = [
  { category: 'consistency', quote: '本馆藏地方文献共计三万件', secondQuote: '本馆藏地方文献共计五万件', severity: 'CRITICAL', reason: '跨章数量矛盾（第二章 vs 第五章）', template: '普查结果显示，{QUOTE}，其中清代文献占多数。' },
  { category: 'consistency', quote: '该项目始于二零一九年', secondQuote: '该项目始于二零一八年', severity: 'CRITICAL', reason: '跨章起始年份矛盾', template: '按项目档案记载，{QUOTE}。' },
  { category: 'consistency', quote: '全书共分八章', secondQuote: '全书共分十章', severity: 'MAJOR', reason: '跨章章节数矛盾', template: '从体例上看，{QUOTE}，各章按主题展开。' },
  { category: 'consistency', quote: '整理工作由甲馆承担', secondQuote: '整理工作由乙馆承担', severity: 'MAJOR', reason: '跨章承担主体矛盾', template: '根据任务分工，{QUOTE}。' },
  { category: 'consistency', quote: '收录范围以清代为限', secondQuote: '收录范围以民国为限', severity: 'CRITICAL', reason: '跨章收录范围矛盾', template: '凡例中写明，{QUOTE}。' },
  { category: 'consistency', quote: '索引采用主题词表', secondQuote: '索引采用分类法', severity: 'MAJOR', reason: '跨章索引方式矛盾', template: '技术方案规定，{QUOTE}。' },
  { category: 'consistency', quote: '底本为乾隆刻本', secondQuote: '底本为嘉庆刻本', severity: 'CRITICAL', reason: '跨章底本版本矛盾', template: '校勘说明中记载，{QUOTE}。' },
  { category: 'consistency', quote: '全流程共九个环节', secondQuote: '全流程共七个环节', severity: 'MAJOR', reason: '跨章环节数矛盾', template: '流程图显示，{QUOTE}。' },
  { category: 'logic', quote: '因此数字化必然导致纸本消亡', severity: 'MAJOR', reason: '论证跳跃：前提不足以推出结论', template: '数字副本便于检索，{QUOTE}。' },
  { category: 'logic', quote: '由于普查数量增加，所以文献质量下降', severity: 'MAJOR', reason: '论证跳跃：数量与质量无必然因果', template: '{QUOTE}，这一判断需要进一步论证。' },
  { category: 'logic', quote: '所有地方文献都具有同等学术价值', severity: 'MAJOR', reason: '绝对化断言，缺乏限定条件', template: '{QUOTE}，这显然过于绝对。' },
  { category: 'logic', quote: '既然存在版本差异，就无法确定文献内容', severity: 'MAJOR', reason: '论证跳跃：版本差异不否定内容可考', template: '{QUOTE}，这一推论并不成立。' },
  { category: 'logic', quote: '因此可以断定该文献为伪作', severity: 'CRITICAL', reason: '越界断言（且触红线：不得下「伪造」类结论）', template: '综合上述迹象，{QUOTE}。' },
  { category: 'logic', quote: '因为引文数量多，所以结论必然正确', severity: 'MAJOR', reason: '论证跳跃：引文数量不等于结论正确', template: '{QUOTE}，这是常见的推理错误。' },
  { category: 'logic', quote: '只要完成数字化，研究水平就会自动提升', severity: 'MAJOR', reason: '绝对化因果推断', template: '{QUOTE}，实际上还取决于研究能力。' },
  { category: 'logic', quote: '由此可见，纸质文献已无保存必要', severity: 'CRITICAL', reason: '越界结论：与保护原则冲突', template: '{QUOTE}，这一结论过于激进。' },
  { category: 'evidence', quote: '调查表明读者满意度达到百分之九十八', severity: 'MAJOR', reason: '证据不足：未说明样本量与抽样方式', template: '{QUOTE}，但未披露调查方法。' },
  { category: 'evidence', quote: '实践证明该方案是唯一可行的', severity: 'MAJOR', reason: '证据不足：未提供对照方案', template: '{QUOTE}，缺少比较对象。' },
  { category: 'evidence', quote: '数据显示地方文献利用率提高了三倍', severity: 'MAJOR', reason: '证据不足：未说明统计口径与基期', template: '{QUOTE}，但口径未作说明。' },
  { category: 'evidence', quote: '专家一致认为该方法优于传统方法', severity: 'MAJOR', reason: '证据不足：未列出专家与评审过程', template: '{QUOTE}，具体专家名单未披露。' },
  { category: 'evidence', quote: '试点结果证明该流程适用于所有类型文献', severity: 'MAJOR', reason: '证据不足：以偏概全', template: '{QUOTE}，试点范围有限。' },
  { category: 'evidence', quote: '问卷显示百分之九十的读者支持该方案', severity: 'MINOR', reason: '证据不足：样本与回收率未说明', template: '{QUOTE}，问卷细节待补。' },
  { category: 'structure', quote: '本章将讨论版本学、目录学与校勘学', severity: 'MAJOR', reason: '结构失衡：章题承诺三项，正文仅展开一项', template: '{QUOTE}，但正文只涉及版本学。' },
  { category: 'structure', quote: '第三节与第四节内容重复', severity: 'MAJOR', reason: '结构问题：章节内容重复', template: '审读发现，{QUOTE}，需要合并。' },
  { category: 'structure', quote: '关于地方志的体例在此不再赘述', severity: 'MINOR', reason: '结构问题：前文未述及，此处无法衔接', template: '{QUOTE}，但前文并未展开。' },
  { category: 'structure', quote: '本章小结如下', severity: 'MINOR', reason: '结构问题：缺少实际小结内容', template: '{QUOTE}。' },
  { category: 'structure', quote: '这一问题留待附录讨论', severity: 'MINOR', reason: '结构问题：附录中未见对应内容', template: '{QUOTE}，而附录并未涉及。' },
  { category: 'structure', quote: '各节之间缺乏过渡', severity: 'MAJOR', reason: '结构问题：衔接不足', template: '从整体上看，{QUOTE}，阅读体验受影响。' },
  { category: 'data', quote: '表三显示清代文献占比为百分之四十', secondQuote: '表三显示清代文献占比为百分之六十', severity: 'CRITICAL', reason: '图表与正文不符（表三 vs 正文）', template: '{QUOTE}，与正文表述一致。' },
  { category: 'data', quote: '图二的曲线表明数量逐年上升', secondQuote: '图二的曲线表明数量逐年下降', severity: 'CRITICAL', reason: '图表与正文不符（图二 vs 正文）', template: '{QUOTE}，趋势清晰。' },
  { category: 'data', quote: '表五的合计为三万二千件', severity: 'MAJOR', reason: '数据核对：分项之和与合计不符', template: '{QUOTE}，但分项相加为三万一千件。' },
  { category: 'data', quote: '公式一给出了检出率的计算方法', severity: 'MAJOR', reason: '公式与正文变量定义不一致', template: '{QUOTE}，其中变量未在正文定义。' },
  { category: 'data', quote: '图四的坐标轴单位为件', severity: 'MINOR', reason: '图表标注：正文称单位为册', template: '{QUOTE}，正文则称单位为册。' },
  { category: 'data', quote: '表七的年份跨度为清代', severity: 'MINOR', reason: '图表标注：表内实际含民国条目', template: '{QUOTE}，但表内含民国条目。' },
  { category: 'citation', quote: '据《某地地方志》第三卷记载', severity: 'MAJOR', reason: '引文待核：卷次与内容不符（离线只列待核）', template: '{QUOTE}，该记载与通行本不同。' },
  { category: 'citation', quote: '参见王某某二零二零年的研究', severity: 'MINOR', reason: '引文待核：题录缺失，无法定位', template: '{QUOTE}，题录信息不全。' },
  { category: 'citation', quote: '该结论已被学界普遍接受', severity: 'MAJOR', reason: '引文待核：无文献支撑', template: '{QUOTE}，但未给出文献依据。' },
  { category: 'citation', quote: '引自《某氏族谱》卷四', severity: 'MINOR', reason: '引文待核：族谱版本未说明', template: '{QUOTE}，版本信息待补。' },
  { category: 'coherence', quote: '前文已说明该方法不适用', severity: 'MAJOR', reason: '连贯性：与前文结论相反', template: '{QUOTE}，但此处仍推荐使用该方法。' },
  { category: 'coherence', quote: '如上所述，普查是最后一步', severity: 'MAJOR', reason: '连贯性：与前文顺序矛盾', template: '{QUOTE}，而前文将普查列为第一步。' },
]

/** 涉政/法规 24 项：用开发期 mock 包能命中的字面构造。 */
interface KbSpec { group: 'kb' | 'affairs' | 'norms'; ruleId: string; kbRuleId: string; quote: string; expect: 'rule_k' | 'risk' | 'none'; reason: string; ruleTag?: string; template: string }
const KB: KbSpec[] = [
  { group: 'kb', ruleId: 'M-K2', kbRuleId: 'KB-MK2-PERSON', quote: '张建国', expect: 'rule_k', reason: 'M-K2 领导人姓名名录命中', template: '会议由{QUOTE}主持召开。' },
  { group: 'kb', ruleId: 'M-K2', kbRuleId: 'KB-MK2-PERSON', quote: '李海燕', expect: 'rule_k', reason: 'M-K2 领导人姓名名录命中', template: '与会人员包括{QUOTE}等。' },
  { group: 'kb', ruleId: 'M-K2', kbRuleId: 'KB-MK2-PERSON', quote: '王立新', expect: 'rule_k', reason: 'M-K2 领导人姓名名录命中', template: '报告由{QUOTE}宣读。' },
  { group: 'kb', ruleId: 'M-K2', kbRuleId: 'KB-MK2-PERSON', quote: '陈思远', expect: 'rule_k', reason: 'M-K2 领导人姓名名录命中（曾任）', template: '前任负责人{QUOTE}也应邀出席。' },
  { group: 'kb', ruleId: 'M-K2', kbRuleId: 'KB-MK2-POSITION', quote: '某大学校长', expect: 'rule_k', reason: 'M-K2 职务名录命中', template: '时任{QUOTE}到会讲话。' },
  { group: 'kb', ruleId: 'M-K2', kbRuleId: 'KB-MK2-POSITION', quote: '某大学副校长', expect: 'rule_k', reason: 'M-K2 职务名录命中', template: '会议由{QUOTE}主持。' },
  { group: 'kb', ruleId: 'M-K2', kbRuleId: 'KB-MK2-POSITION', quote: '某研究院院长', expect: 'rule_k', reason: 'M-K2 职务名录命中', template: '报告由{QUOTE}作说明。' },
  { group: 'kb', ruleId: 'M-K2', kbRuleId: 'KB-MK2-ORG', quote: '全国高校教学工作会议', expect: 'rule_k', reason: 'M-K2 机构/会议全称命中', template: '本次{QUOTE}在某地举行。' },
  { group: 'kb', ruleId: 'M-K2', kbRuleId: 'KB-MK2-ORG', quote: '《关于深化学科建设的若干意见》', expect: 'rule_k', reason: 'M-K2 文件全称命中', template: '会议传达学习了{QUOTE}。' },
  { group: 'kb', ruleId: 'M-K2', kbRuleId: 'KB-MK2-SPEECH', quote: '坚持把立德树人作为根本任务', expect: 'rule_k', reason: 'M-K2 讲话片段命中', template: '讲话强调，{QUOTE}。' },
  { group: 'kb', ruleId: 'M-K2', kbRuleId: 'KB-MK2-SPEECH', quote: '以高质量发展统揽全局，以改革创新为根本动力', expect: 'rule_k', reason: 'M-K2 讲话片段命中', template: '会议指出，{QUOTE}。' },
  { group: 'kb', ruleId: 'M-K2', kbRuleId: 'KB-MK2-SPEECH', quote: '把论文写在祖国的大地上', expect: 'rule_k', reason: 'M-K2 讲话片段命中', template: '讲话提出，{QUOTE}。' },
  { group: 'kb', ruleId: 'M-K3', kbRuleId: 'KB-MK3-LAW-NAME', quote: '中华人民共和国著作权法', expect: 'rule_k', reason: 'M-K3 法规名称命中', template: '本项目依据{QUOTE}开展。' },
  { group: 'kb', ruleId: 'M-K3', kbRuleId: 'KB-MK3-LAW-NAME', quote: '出版管理条例', expect: 'rule_k', reason: 'M-K3 法规名称命中', template: '出版环节须遵守{QUOTE}。' },
  { group: 'kb', ruleId: 'M-K3', kbRuleId: 'KB-MK3-LAW-DOCNO', quote: '中华人民共和国主席令第六十二号', expect: 'rule_k', reason: 'M-K3 文号命中', template: '该法由{QUOTE}公布。' },
  { group: 'kb', ruleId: 'M-K3', kbRuleId: 'KB-MK3-LAW-DOCNO', quote: '国务院令第 343 号（2020 年修订）', expect: 'rule_k', reason: 'M-K3 文号命中（完整文号含修订注记）', template: '该条例以{QUOTE}发布。' },
  { group: 'kb', ruleId: 'M-K3', kbRuleId: 'KB-MK3-LAW-ARTICLE', quote: '第二十四条', expect: 'rule_k', reason: 'M-K3 条款号命中（合理使用）', template: '依中华人民共和国著作权法{QUOTE}，属合理使用。' },
  { group: 'kb', ruleId: 'M-K3', kbRuleId: 'KB-MK3-LAW-ARTICLE', quote: '第二十五条', expect: 'rule_k', reason: 'M-K3 条款号命中（禁载内容）', template: '依出版管理条例{QUOTE}，不得刊载。' },
  { group: 'kb', ruleId: 'M-K3', kbRuleId: 'KB-MK3-LAW-ARTICLE', quote: '第九十九条', expect: 'rule_k', reason: 'M-K3 条款号落空（包内无此条 → law_article_not_found）', template: '该条依据中华人民共和国著作权法{QUOTE}，属误引。' },
  { group: 'kb', ruleId: 'M-K2', kbRuleId: 'KB-MK2-PERSON', quote: '另据记载，张建国亦曾到会。', expect: 'rule_k', reason: 'M-K2 姓名命中（第二次出现，用于重复命中测试）', template: '{QUOTE}' },
  { group: 'kb', ruleId: 'M-K2', kbRuleId: 'KB-MK2-ORG', quote: '某大学', expect: 'rule_k', reason: 'M-K2 机构全称命中', template: '该项目由{QUOTE}牵头申报。' },
  { group: 'kb', ruleId: 'M-K2', kbRuleId: 'KB-MK2-ORG', quote: '某研究院', expect: 'rule_k', reason: 'M-K2 机构全称命中', template: '成果由{QUOTE}验收。' },
  { group: 'kb', ruleId: 'M-K3', kbRuleId: 'KB-MK3-LAW-NAME', quote: '修订后的中华人民共和国著作权法已施行。', expect: 'rule_k', reason: 'M-K3 法规名称命中（第二次出现）', template: '{QUOTE}' },
  { group: 'kb', ruleId: 'M-K2', kbRuleId: 'KB-MK2-SPEECH', quote: '文件重申，坚持把立德树人作为根本任务。', expect: 'rule_k', reason: 'M-K2 讲话片段命中（第二次出现）', template: '{QUOTE}' },
]

const AFFAIRS: KbSpec[] = [
  { group: 'affairs', ruleId: 'M-K2N', kbRuleId: 'KB-MK2N-P1', quote: '张建国任某大学校长', expect: 'rule_k', reason: 'M-K2N P1：稿件声明与包内 holder（王明）不一致', template: '据会议记录，{QUOTE}。' },
  { group: 'affairs', ruleId: 'M-K2N', kbRuleId: 'KB-MK2N-P1', quote: '李海燕任某研究院院长', expect: 'rule_k', reason: 'M-K2N P1：稿件声明与包内 holder（王立新/李海燕链）比对', template: '任命文件显示，{QUOTE}。' },
  { group: 'affairs', ruleId: 'M-K2N', kbRuleId: 'KB-MK2N-P2', quote: '又快又好发展', expect: 'rule_k', reason: 'M-K2N P2：旧提法在新口径生效后仍使用', template: '报告沿用旧提法，提出{QUOTE}。' },
  { group: 'affairs', ruleId: 'M-K2N', kbRuleId: 'KB-MK2N-P2', quote: '「又快又好发展」', expect: 'risk', reason: 'M-K2N P2 引述过滤：位于引号内 → 只进 risk', template: '文件指出，不再使用{QUOTE}这一提法。' },
  { group: 'affairs', ruleId: 'M-K2N', kbRuleId: 'KB-MK2N-P2', quote: '过去曾称『又快又好发展』', expect: 'risk', reason: 'M-K2N P2 引述过滤：标记短语 + 引号 → 只进 risk', template: '回顾历史，{QUOTE}。' },
  { group: 'affairs', ruleId: 'M-K2N', kbRuleId: 'KB-MK2N-P2', quote: '该地曾提出又快又好发展的口号，至今仍在沿用。', expect: 'rule_k', reason: 'M-K2N P2：仅「曾」字单独出现不触发过滤', template: '{QUOTE}' },
  { group: 'affairs', ruleId: 'M-K2N', kbRuleId: 'KB-MK2N-CLAIM-MISSING', quote: '某大学校长到会讲话', expect: 'rule_k', reason: 'M-K2N：包内有该 position 但稿件无 claim（claimsNotExtracted 计入）；同时 M-K2 职务名录命中 → 期望 rule_k', template: '当天，{QUOTE}。' },
  { group: 'affairs', ruleId: 'M-K2N', kbRuleId: 'KB-MK2N-P1', quote: '王明任某大学校长', expect: 'rule_k', reason: 'M-K2N P1 不命中（holder=王明 一致）；M-K2 职务名录命中 → 期望 rule_k（P1 负例由 kb.test.ts 覆盖）', template: '任命公告写明，{QUOTE}。' },
]

const NORMS: KbSpec[] = [
  { group: 'norms', ruleId: 'M-K1', kbRuleId: 'KB-MK1-ERA', quote: '乾隆四十年（1775年）', expect: 'rule_k', reason: 'M-K1 纪年换算一致 → era_convert', ruleTag: 'era_convert', template: '该书刊刻于{QUOTE}。' },
  { group: 'norms', ruleId: 'M-K1', kbRuleId: 'KB-MK1-ERA', quote: '乾隆四十年（1770年）', expect: 'rule_k', reason: 'M-K1 纪年换算相差 5 年 → era_mismatch（可升 BLOCKER）', ruleTag: 'era_mismatch', template: '该书刊刻于{QUOTE}。' },
  { group: 'norms', ruleId: 'M-K1', kbRuleId: 'KB-MK1-ERA', quote: '康熙二十三年（1684年）', expect: 'rule_k', reason: 'M-K1 纪年换算一致 → era_convert', ruleTag: 'era_convert', template: '该志修于{QUOTE}。' },
  { group: 'norms', ruleId: 'M-K1', kbRuleId: 'KB-MK1-ERA', quote: '康熙二十三年（1690年）', expect: 'rule_k', reason: 'M-K1 纪年换算相差 6 年 → era_mismatch', ruleTag: 'era_mismatch', template: '该志修于{QUOTE}。' },
  { group: 'norms', ruleId: 'M-K1', kbRuleId: 'KB-MK1-ERA', quote: '光绪二十四年（1898年）', expect: 'rule_k', reason: 'M-K1 纪年换算一致 → era_convert', ruleTag: 'era_convert', template: '该抄本成于{QUOTE}。' },
  { group: 'norms', ruleId: 'M-K1', kbRuleId: 'KB-MK1-ERA', quote: '光绪二十四年（1900年）', expect: 'rule_k', reason: 'M-K1 纪年换算相差 2 年 → era_mismatch', ruleTag: 'era_mismatch', template: '该抄本成于{QUOTE}。' },
  { group: 'norms', ruleId: 'M-K1', kbRuleId: 'KB-MK1-ERA', quote: '甲午年（1894）', expect: 'rule_k', reason: 'M-K1 干支换算一致 → era_convert', ruleTag: 'era_convert', template: '战事发生于{QUOTE}。' },
  { group: 'norms', ruleId: 'M-K1', kbRuleId: 'KB-MK1-PLACE', quote: '北平', expect: 'rule_k', reason: 'M-K1 历史地名命中 → place_mention', ruleTag: 'place_mention', template: '该会址当时称{QUOTE}。' },
  { group: 'norms', ruleId: 'M-K1', kbRuleId: 'KB-MK1-PLACE', quote: '奉天', expect: 'rule_k', reason: 'M-K1 历史地名命中 → place_mention', ruleTag: 'place_mention', template: '该地清代称{QUOTE}。' },
  { group: 'norms', ruleId: 'M-K1', kbRuleId: 'KB-MK1-PLACE', quote: '江宁', expect: 'rule_k', reason: 'M-K1 历史地名命中 → place_mention', ruleTag: 'place_mention', template: '该府清代称{QUOTE}。' },
  { group: 'norms', ruleId: 'M-K1', kbRuleId: 'KB-MK1-PLACE', quote: '番禺', expect: 'rule_k', reason: 'M-K1 历史地名命中 → place_mention', ruleTag: 'place_mention', template: '该县古称{QUOTE}。' },
  { group: 'norms', ruleId: 'M-K1', kbRuleId: 'KB-MK1-NORM', quote: '其它', expect: 'rule_k', reason: 'M-K1 规范词命中（其它→其他）', ruleTag: 'norm_word', template: '该类文献还有{QUOTE}若干种。' },
  { group: 'norms', ruleId: 'M-K1', kbRuleId: 'KB-MK1-NORM', quote: '惟一', expect: 'rule_k', reason: 'M-K1 规范词命中（惟一→唯一）', ruleTag: 'norm_word', template: '该版本是{QUOTE}的孤本。' },
  { group: 'norms', ruleId: 'M-K1', kbRuleId: 'KB-MK1-NORM', quote: '帐号', expect: 'rule_k', reason: 'M-K1 规范词命中（帐号→账号）', ruleTag: 'norm_word', template: '登录需输入{QUOTE}与密码。' },
  { group: 'norms', ruleId: 'M-K1', kbRuleId: 'KB-MK1-NORM', quote: '百分之百', expect: 'rule_k', reason: 'M-K1 规范词命中（百分之百→100%）', ruleTag: 'norm_word', template: '核对完成率{QUOTE}。' },
  { group: 'norms', ruleId: 'M-K1', kbRuleId: 'KB-MK1-NORM', quote: 'Km', expect: 'rule_k', reason: 'M-K1 单位符号大小写命中（Km→km）', ruleTag: 'norm_word', template: '路程约 3 {QUOTE}。' },
  { group: 'norms', ruleId: 'M-K1', kbRuleId: 'KB-MK1-DEFINITION', quote: '觊觎', expect: 'rule_k', reason: 'M-K1 辞书释义基线命中（非权威，强制待核）', ruleTag: 'definition_non_authoritative', template: '所谓“{QUOTE}”是指对财物或地位的非分企求。' },
  { group: 'norms', ruleId: 'M-K1', kbRuleId: 'KB-MK1-DEFINITION', quote: '斡旋', expect: 'rule_k', reason: 'M-K1 辞书释义基线命中', ruleTag: 'definition_non_authoritative', template: '“{QUOTE}”指的是从中调解、使双方达成一致。' },
  { group: 'norms', ruleId: 'M-K1', kbRuleId: 'KB-MK1-DEFINITION', quote: '菁华', expect: 'rule_k', reason: 'M-K1 辞书释义基线命中', ruleTag: 'definition_non_authoritative', template: '“{QUOTE}”定义为全书中最精粹的部分。' },
  { group: 'norms', ruleId: 'M-K1', kbRuleId: 'KB-MK1-DEFINITION', quote: '踌躇', expect: 'rule_k', reason: 'M-K1 辞书释义基线命中', ruleTag: 'definition_non_authoritative', template: '“{QUOTE}”意指在两种方案之间迟疑不决。' },
]

// ------------------------------------------------------------------ 书稿组装

function renderTemplate(tpl: string, quote: string): string {
  return tpl.split('{QUOTE}').join(quote).split('{WRONG}').join(quote)
}

interface ChapterPlan { title: string; sections: { title: string; paras: string[] }[] }

/**
 * 组装 planted-book：8 章。
 * 章 1–2 放编校 16 项与审读前 20 项；章 3–4 放审读后 20 项与长尾前 30 项；
 * 章 5–6 放长尾后 30 项与 kb 24 项；章 7 放 affairs 8 项与 norms 20 项；章 8 为参考文献与表格/引用/代码块。
 */
function buildChapters(): { blocks: Block[]; expected: EvalExpectedItem[] } {
  const blocks: Block[] = []
  const expected: EvalExpectedItem[] = []
  let seq: Record<string, number> = {}

  const nextId = (g: EvalExpectedItem['group']): string => {
    seq[g] = (seq[g] ?? 0) + 1
    return `pb-${g}-${String(seq[g]).padStart(2, '0')}`
  }

  const filler = (i: number): string => PROBE_PARAGRAPHS[i % PROBE_PARAGRAPHS.length]![0]!

  const chapters: ChapterPlan[] = [
    { title: '第一章 绪论：地方文献整理的时代命题', sections: [{ title: '一、问题的提出', paras: [] }, { title: '二、研究范围与方法', paras: [] }] },
    { title: '第二章 普查与著录：基础工作的展开', sections: [{ title: '一、普查流程', paras: [] }, { title: '二、著录规范', paras: [] }] },
    { title: '第三章 版本与校勘：文本可靠性的保障', sections: [{ title: '一、版本鉴定', paras: [] }, { title: '二、校勘方法', paras: [] }] },
    { title: '第四章 结构与论证：全书体例的安排', sections: [{ title: '一、章节结构', paras: [] }, { title: '二、论证链条', paras: [] }] },
    { title: '第五章 知识组织：让文献可检索可推理', sections: [{ title: '一、元数据设计', paras: [] }, { title: '二、索引与词表', paras: [] }] },
    { title: '第六章 合规与规范：出版环节的底线', sections: [{ title: '一、法规遵循', paras: [] }, { title: '二、体例规范', paras: [] }] },
    { title: '第七章 时政与规范词：知识包的核校', sections: [{ title: '一、时政表述', paras: [] }, { title: '二、规范词与辞书', paras: [] }] },
    { title: '第八章 附录：样例、表格与参考文献', sections: [{ title: '一、样例与表格', paras: [] }, { title: '二、参考文献', paras: [] }] },
  ]

  // 把各类植入分配到章节段落
  type Item = { kind: 'proof' | 'longtail' | 'review' | 'kb' | 'affairs' | 'norms'; idx: number; para: string }
  const items: Item[] = []
  PROOFREADING.forEach((p, i) => items.push({ kind: 'proof', idx: i, para: renderTemplate(p.template, p.wrong) }))
  REVIEW.forEach((r, i) => items.push({ kind: 'review', idx: i, para: renderTemplate(r.template, r.quote) }))
  LONGTAIL.forEach((l, i) => items.push({ kind: 'longtail', idx: i, para: renderTemplate(l.template, l.wrong) }))
  KB.forEach((k, i) => items.push({ kind: 'kb', idx: i, para: renderTemplate(k.template, k.quote) }))
  AFFAIRS.forEach((k, i) => items.push({ kind: 'affairs', idx: i, para: renderTemplate(k.template, k.quote) }))
  NORMS.forEach((k, i) => items.push({ kind: 'norms', idx: i, para: renderTemplate(k.template, k.quote) }))

  // 期望条目：quote 取**整句**（模板渲染结果），保证在 planted-book.md 中唯一；
  // wrong = 该句内需要被命中/替换的锚字面（编校=错误串；kb/affairs/norms=条目字面），eval 以「quote 内 wrong 区间」定位。
  for (const p of PROOFREADING) {
    expected.push({ id: nextId('proofreading'), group: 'proofreading', ruleId: p.ruleId, quote: renderTemplate(p.template, p.wrong), wrong: p.wrong, right: p.right, reason: p.reason, match: 'exact' })
  }
  for (const l of LONGTAIL) {
    expected.push({ id: nextId('longtail'), group: 'longtail', ruleId: `PROOF_BOOK:${l.type}`, quote: renderTemplate(l.template, l.wrong), wrong: l.wrong, right: l.right, reason: l.reason })
  }
  // v1.7 §9.3「审读层 BLOCKER+CRITICAL 召回（植入 40 项），门槛 = 点估计 ≥85% 且 Wilson 95% CI 下限 ≥70%」：
  // 40 项审读植入项**全部**是 BLOCKER / CRITICAL 级（原 CRITICAL → BLOCKER，其余 → CRITICAL），
  // 使 BC 子集 = 40 项（n=40 时 ≥34/40 才过）。
  for (const r of REVIEW) {
    const sev: 'BLOCKER' | 'CRITICAL' = r.severity === 'CRITICAL' ? 'BLOCKER' : 'CRITICAL'
    expected.push({ id: nextId('review'), group: 'review', ruleId: `REVIEW:${r.category}`, quote: renderTemplate(r.template, r.quote), wrong: r.quote, reason: r.reason, suggestedSeverity: sev, ...(r.secondQuote ? { secondQuote: r.secondQuote } : {}) })
  }
  for (const k of KB) expected.push({ id: nextId('kb'), group: 'kb', ruleId: k.ruleId, kbRuleId: k.kbRuleId, quote: renderTemplate(k.template, k.quote), wrong: k.quote, expect: k.expect, reason: k.reason })
  for (const k of AFFAIRS) expected.push({ id: nextId('affairs'), group: 'affairs', ruleId: k.ruleId, kbRuleId: k.kbRuleId, quote: renderTemplate(k.template, k.quote), wrong: k.quote, expect: k.expect, reason: k.reason })
  for (const k of NORMS) expected.push({ id: nextId('norms'), group: 'norms', ruleId: k.ruleId, kbRuleId: k.kbRuleId, quote: renderTemplate(k.template, k.quote), wrong: k.quote, expect: k.expect, reason: k.reason, ...(k.ruleTag ? { ruleTag: k.ruleTag } : {}) })

  // 章节内容分配：按顺序把 items 摊到 7 章的 14 个小节（每节 12 项左右），章 8 放结构化样例
  const perSection = Math.ceil(items.length / 14)
  let cursor = 0
  let fillerIdx = 0
  chapters.forEach((ch, ci) => {
    blocks.push({ type: 'h1', text: ch.title })
    ch.sections.forEach((sec) => {
      blocks.push({ type: 'h2', text: sec.title })
      blocks.push({ type: 'p', text: filler(fillerIdx++) })
      const slice = items.slice(cursor, cursor + perSection)
      cursor += perSection
      for (const it of slice) blocks.push({ type: 'p', text: it.para })
      blocks.push({ type: 'p', text: filler(fillerIdx++) })
    })
    // v2.0 §3.3：跨章矛盾探针的第二锚点（secondQuote）必须真实存在于书稿的另一章，
    // 才能在裁决时经 anchors.resolveQuote 回定位为程序证据（封堵自由文本正则后门后必需）。
    if (ci === 4) {
      for (const r of REVIEW) {
        if (r.secondQuote) blocks.push({ type: 'p', text: `另据后续章节复核记载：${r.secondQuote}。` })
      }
    }
    if (ci === 3) {
      blocks.push({ type: 'table', text: '| 编号 | 文献类型 | 数量（件） |\n| --- | --- | --- |\n| 1 | 地方志 | 1,280 |\n| 2 | 谱牒 | 4,002 |\n| 3 | 契约文书 | 3,600 |' })
    }
    if (ci === 5) {
      blocks.push({ type: 'quote', text: '> 所谓地方文献，是指反映某一地区历史文化的文献总称。' })
      blocks.push({ type: 'code', text: '```json\n{\n  "ruleId": "example",\n  "note": "代码块默认不参与体例调整"\n}\n```' })
      blocks.push({ type: 'footnote', text: '〔注1〕本节数据来自项目普查底稿。' })
    }
  })
  // 章 8 剩余 items（若还有）+ 参考文献
  while (cursor < items.length) { blocks.push({ type: 'p', text: items[cursor]!.para }); cursor++ }
  blocks.push({ type: 'h2', text: '参考文献' })
  const refs = [
    '[1] 陈思远. 地方文献资源建设研究[M]. 北京: 国家图书馆出版社, 2021.',
    '[2] 李海燕. 知识组织与数字人文[J]. 图书情报工作, 2022, 66(3): 45-53.',
    '[3] 王立新. 版本学讲义[D]. 北京: 北京大学, 2019.',
    '[4] 张建国. 地方志整理实务[M]. 南京: 南京大学出版社, 2020.',
    '[5] 全国高校教学工作会议. 关于深化学科建设的若干意见[Z]. 2024.',
    '[6] 某研究院. 数字人文年度报告[R]. 2024.',
  ]
  for (const r of refs) blocks.push({ type: 'ref', text: r })
  return { blocks, expected }
}

function renderMarkdown(blocks: Block[]): string {
  const out: string[] = []
  for (const b of blocks) {
    if (b.type === 'h1') out.push(`# ${b.text}`, '')
    else if (b.type === 'h2') out.push(`## ${b.text}`, '')
    else if (b.type === 'p') out.push(b.text, '')
    else if (b.type === 'quote') out.push(b.text, '')
    else if (b.type === 'code') out.push(b.text, '')
    else if (b.type === 'table') out.push(b.text, '')
    else if (b.type === 'footnote') out.push(b.text, '')
    else if (b.type === 'ref') out.push(b.text, '')
  }
  return out.join('\n').trimEnd() + '\n'
}

// ------------------------------------------------------------------ mock 场景

function buildMockScenario(expected: EvalExpectedItem[]): Record<string, unknown> {
  const candidates: Record<string, unknown>[] = []
  for (const e of expected) {
    if (e.group === 'longtail') {
      const type = e.ruleId.replace('PROOF_BOOK:', '')
      candidates.push({
        quote: e.quote,
        task: 'PROOF',
        candidateType: type,
        wrong: e.wrong,
        right: e.right,
        reason: e.reason,
        confidence: 0.9,
        summary: `长尾候选：${e.reason}`,
        bodyMarkdown: `${e.reason}。建议改为「${e.right}」。`,
        category: 'style',
        suggestedTriage: 'suspected',
        suggestedSeverity: 'MINOR',
        evidence: [{ claim: e.reason, support: e.quote }],
        suggestedEdit: { kind: 'replace', text: e.right ?? '' },
        authorNote: `建议将「${e.wrong}」改为「${e.right}」。`,
      })
    } else if (e.group === 'review') {
      candidates.push({
        quote: e.quote,
        task: 'VERIFIER',
        summary: e.reason,
        bodyMarkdown: `${e.reason}。${e.secondQuote ? `与另一处表述「${e.secondQuote}」矛盾。` : ''}`,
        category: e.ruleId.replace('REVIEW:', ''),
        suggestedTriage: 'error',
        suggestedSeverity: e.suggestedSeverity ?? 'MAJOR',
        confidence: 'multi_pass',
        evidence: [{ claim: e.reason, support: `原文：${e.quote}` }, ...(e.secondQuote ? [{ claim: '另一处原文', support: `引文：${e.secondQuote}` }] : [])],
        reproducibleEvidence: true,
        // v2.0 §3.3：程序稳定规则 id（封堵自由文本正则后门后，basis.ruleId 是合法的程序证据）
        ruleId: e.ruleId,
        ...(e.secondQuote ? { secondQuote: e.secondQuote } : {}),
        debate: 'upheld',
      })
    }
  }
  return {
    schema: 'bookreview/mock-scenario/1',
    meta: { note: 'B6-01 评测场景：审读 40 + 长尾 60 的候选回放（quote 必须逐字出现在 planted-book.md）' },
    candidates,
    claimSuspects: [],
    answers: {},
  }
}

// ------------------------------------------------------------------ 入口

export interface EvalFixtureReport { evalDir: string; files: { name: string; bytes: number }[]; expectedCount: number; byGroup: Record<string, number> }

/**
 * Tier-0 门禁（v2.0 §3.3）：wrong === right 的毒样本会让 mock 回声照抄真值拿满分，
 * 接真实模型后越准越 FAIL。生成器硬拒这类样本；测试再从产物侧复验。
 */
export function findPoisonSamples(items: readonly EvalExpectedItem[]): EvalExpectedItem[] {
  return items.filter((e) => e.wrong !== undefined && e.right !== undefined && e.wrong === e.right)
}

export function generateEvalFixtures(evalDir: string = EVAL_DIR): EvalFixtureReport {
  const plantedDir = join(evalDir, 'planted-book')
  const probesDir = join(evalDir, 'probes')
  const fixturesDir = join(evalDir, 'fixtures')
  for (const d of [plantedDir, probesDir, fixturesDir]) mkdirSync(d, { recursive: true })

  const files: { name: string; bytes: number }[] = []
  const write = (p: string, text: string): void => { writeFileSync(p, text, 'utf8'); files.push({ name: relative(evalDir, p).replace(/\\/g, '/'), bytes: Buffer.byteLength(text, 'utf8') }) }

  const { blocks, expected } = buildChapters()
  const poison = findPoisonSamples(expected)
  if (poison.length > 0) {
    throw new Error(`Tier-0 门禁：expected 含 ${poison.length} 条 wrong===right 毒样本：${poison.map((e) => e.id).join(', ')}`)
  }
  write(join(plantedDir, 'planted-book.md'), renderMarkdown(blocks))
  write(join(plantedDir, 'expected.json'), JSON.stringify(expected, null, 2) + '\n')

  for (const p of buildProbes()) write(join(probesDir, p.name), p.text)

  write(join(fixturesDir, 'mock-candidates.json'), JSON.stringify(buildMockScenario(expected), null, 2) + '\n')

  const byGroup: Record<string, number> = {}
  for (const e of expected) byGroup[e.group] = (byGroup[e.group] ?? 0) + 1
  return { evalDir, files, expectedCount: expected.length, byGroup }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (isMain) {
  const r = generateEvalFixtures()
  process.stdout.write(JSON.stringify(r, null, 2) + '\n')
}
