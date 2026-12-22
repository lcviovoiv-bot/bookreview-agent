/**
 * src/pack/types.ts —— 知识包（.bpkg）冻结类型（B2-03）。
 *
 * `.bpkg` = zip，成员固定五个（v1.7 §5）：
 *   manifest.json       —— JSON（签名对象：ed25519 对**原始字节**签名，字节必须原样）
 *   entries.jsonl.gz    —— gzip 后的 JSONL，每行一个 PackEntry
 *   index.sqlite        —— FTS5 + 拼音/笔画/别名索引（node:sqlite 确定性构建）
 *   origins.jsonl       —— JSONL，每行一个来源 / 录入 / 复核记录（PackOrigin）
 *   signature.bin       —— ed25519 原始签名字节（对 manifest.json 原始字节）
 *
 * 口径（docs/CONTRACTS.md §4、v1.7 §5 / §5.2）：
 *  - manifest.sha 绑定成员文件：`{ 'entries.jsonl.gz': hex, 'index.sqlite': hex, 'origins.jsonl': hex }`（sha256 of raw bytes）。
 *  - manifest.entries = 条目数（= entries.jsonl 的解压后行数），verify 时与 entries 实际条数比对。
 *  - 版本：manifest.version 必须严格大于已装版本且满足 minPrevVersion（installPack 防回滚）。
 *  - 审签（仅 M-K2N 强制）：manifest.signedOffBy（A 角审签人）+ manifest.countersignedBy（B 角复核人，
 *    必须与 A 角不同，A/B 角双签）+ signedOffAt（ISO 时间）+ signedOffSha256 === 内容 sha256
 *    （内容 sha256 = packContentSha256(解压后的 entries.jsonl 文本, origins.jsonl 文本)，见 verify.ts）。
 *    任一项缺失 / 不符 → loadPack 标 signedOff:false（不抛错），裁决层只读不裁决。
 *    非 M-K2N 包没有审签字段要求：验签通过即 signedOff:true。
 */

/** 知识包编号（冻结）。 */
export const PACK_IDS = ['M-K1', 'M-K2', 'M-K2N', 'M-K3', 'M-K4', 'M-K5'] as const
export type PackId = (typeof PACK_IDS)[number]

export function isPackId(v: unknown): v is PackId {
  return typeof v === 'string' && (PACK_IDS as readonly string[]).includes(v)
}

/** 知识包 manifest（manifest.json 的 JSON 形态；字段只增不改）。 */
export interface PackManifest {
  packId: PackId
  /** 本包版本（点分数字串，如 '1.0.0'） */
  version: string
  /** 本包允许安装的最低已装版本（防回滚下限） */
  minPrevVersion: string
  /** 构建时间（ISO 8601） */
  builtAt: string
  /** 条目数（= entries.jsonl 解压后非空行数） */
  entries: number
  /** 成员文件 sha256 绑定：成员名 → hex */
  sha: Record<string, string>
  /** 可选：包形态标记（如 'mock' / 'affairs'） */
  kind?: string
  /**
   * 可选：包数据档位（v2.0 §3.6 pack-baselines 注册表）。
   *   - 'dev-mock'（缺省）：开发期程序化合成数据，非权威，未达首版底线也不阻断打包；
   *     运行期检出时报告首页红框警示，`eval/gate.ts --prod` 硬阻断。
   *   - 'prod-baseline'：生产基线包，必须达 `src/spec/pack-baselines.spec.ts` 的首版底线，否则拒打包。
   * 只增不改：缺省 'dev-mock'（安全默认，老包与 mock 包都不冒充生产基线）。
   */
  profile?: 'dev-mock' | 'prod-baseline'
  /** 可选：签名密钥 id（trust.keys 的 key，仅供审计；验签只用 trust.current） */
  keyId?: string
  /** 审签人（A 角）——M-K2N 必填，缺则视为未审签包 */
  signedOffBy?: string
  /** 复核人（B 角）——与 signedOffBy 不同；A/B 角双签才有效 */
  countersignedBy?: string
  /** 审签时间（ISO 8601） */
  signedOffAt?: string
  /** 审签时的内容 sha256（见 packContentSha256） */
  signedOffSha256?: string
}

/** 知识包条目（entries.jsonl 的一行）。 */
export interface PackEntry {
  entryId: string
  packId: string
  /** 条目类别：M-K1 typo_pair/norm_word/era/place/definition；M-K2 person/position/org/speech；
   *  M-K2N affairs；M-K3 law；M-K4 standard … */
  kind: string
  /** 正文字面（如错词 / 姓名 / 讲话片段 / 辞书词条） */
  text?: string
  /** 对照字面（如规范写法 / 释义 / 文号 / 标准名） */
  pattern?: string
  meta: Record<string, unknown>
}

/** origins.jsonl 的一行：来源 / 录入 / 复核记录。 */
export interface PackOrigin {
  entryId?: string
  packId?: string
  sourceUrl?: string
  enteredBy?: string
  reviewedBy?: string
  reviewedAt?: string
  license?: string
  note?: string
}

import type { DatabaseSync } from 'node:sqlite'
/** loadPack 的返回。 */
export interface LoadedPack {
  file: string
  manifest: PackManifest
  entries: PackEntry[]
  origins: PackOrigin[]
  /** 只读索引句柄：验签通过后由 index.sqlite 字节打开，运行期检索不再暴力遍历 entries。 */
  index?: DatabaseSync
  /** 是否已审签：M-K2N 需 signedOffBy + countersignedBy（不同人）+ signedOffAt + signedOffSha256 全部有效；非 M-K2N 验签通过即 true */
  signedOff: boolean
  packId: PackId
  version: string
}

/** trust.json 中单个公钥的可审计记录（D-054 / M-4）。 */
export interface TrustKeyRecord {
  /** SPKI 公钥 PEM */
  publicKeyPem: string
  /** 谁签发了这条公钥记录：创世钥自签（signedBy 等于自身 keyId）或旧 keyId */
  signedBy: string
  /** 签发签名：对规范化消息 `bookreview.trust-key/1\n<keyId>\n<signedBy>\n<publicKeyPem>` 的 ed25519 base64 */
  signature: string
  /** 签署时间（ISO 8601）；创世钥可省略 */
  rotatedAt?: string
  /** 创世钥 / bootstrap 标记（自签或人工导入） */
  bootstrap?: boolean
}

/** packs/trust.json：公钥表 + 当前验签公钥 id。 */
export interface TrustFile {
  /** keyId → 公钥记录（兼容旧格式：PEM 字符串；loadTrust 会保留原样） */
  keys: Record<string, string | TrustKeyRecord>
  /** 当前验签公钥 id（必须在 keys 中） */
  current: string
  /** 可选：最近轮换时间（记录用） */
  rotatedAt?: string
}

/** packs/installed/index.json 的单条已装记录。 */
export interface InstalledRecord {
  packId: PackId
  version: string
  minPrevVersion: string
  builtAt: string
  signedOff: boolean
  /** .bpkg 文件 sha256 */
  sha256: string
  /** 相对 installed 目录的文件名 */
  file: string
  installedAt: string
}

/** packs/installed/index.json */
export interface InstalledIndex {
  schema: 'bookreview/packs-index/1'
  installed: Record<string, InstalledRecord>
}
