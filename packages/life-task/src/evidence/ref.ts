/**
 * 证据引用（EvidenceRef）— 任务结论必须能指回证据（铁律 1/3 的下游形态）。
 *
 * 这里只存「指向证据的引用 + 观测时刻 + 过期时刻」，不复制证据内容：
 * 证据本体在 core 的存档 / 卡片里，翻译与地点权威在外部系统。
 * 任务卡与步骤据此判断「这条建议是不是还能当当前值用」。
 */

import {
  type Infer,
  sArray,
  sDateLike,
  sEnum,
  sNullable,
  sObject,
  sOptional,
  sString,
} from '../validators/schema.js';

/**
 * 证据类型 —— 这是「回答哪个任务问题」的轴，不是 core 的 CardType。
 * LOCATION   地点/地址是否存在且可用（城市位置平台）
 * PRICE      价格
 * RATE       汇率
 * REGULATION 法规/官方要求
 * CONNECTIVITY 网络/运营商可用性
 * PAYMENT    支付方式可用性（不是支付凭据）
 * SITUATION  当前状况（CrawlKit 证据）
 */
export const EVIDENCE_KINDS = [
  'LOCATION',
  'PRICE',
  'RATE',
  'REGULATION',
  'CONNECTIVITY',
  'PAYMENT',
  'SITUATION',
] as const;

export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

/** 具名 schema 常量：sObject 的类型参数约束会给出上下文类型，内联 sEnum(...)
 *  的字面量推断会被放宽成 string（apps/api/src/schemas.ts 同款处理）。 */
export const EVIDENCE_KIND_SCHEMA = sEnum(EVIDENCE_KINDS);

export const EVIDENCE_REF_SCHEMA = sObject({
  /** 证据 ID（core 卡片 ID / 存档 ID / 外部提供方证据 ID 的稳定字符串）。 */
  evidenceId: sString({ maxLength: 256 }),
  kind: EVIDENCE_KIND_SCHEMA,
  /** 证据出处（URL / 提供方引用），用于人工复核。 */
  sourceRef: sString({ maxLength: 1024 }),
  /**
   * 观测时刻。null = 未知（该证据不得被当作当前值：新鲜度判 UNKNOWN）。
   * 允许 null 是为了让「时间不明」显式表达，而不是伪造一个观测时间。
   */
  observedAt: sNullable(sDateLike()),
  /**
   * 过期时刻。null = 未声明过期时间（新鲜度按 EVERGREEN 处理）。
   * P3/P5 的具体任务在构造证据时必须为时敏数据显式声明。
   */
  expiresAt: sNullable(sDateLike()),
  /** 语言中性标签 key（如 'evidence.operator.coverage'），UI 词典负责翻译。 */
  labelKey: sOptional(sString({ maxLength: 128 })),
});

export type EvidenceRef = Infer<typeof EVIDENCE_REF_SCHEMA>;

export const EVIDENCE_REF_LIST_SCHEMA = sArray(EVIDENCE_REF_SCHEMA, { maxItems: 24 });
