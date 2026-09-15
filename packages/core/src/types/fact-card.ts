/**
 * FactCard — 系统的原子事实单位。
 *
 * 铁律 2  provenance 不可提升
 * 铁律 3  超出新鲜期不得用于「当前值」
 * 铁律 10 必须绑定 Subject
 * 铁律 11 原始输入永久保留（source / evidence 引用不可为空时不得删除）
 *
 * 卡片不可变。修正 = 新卡 + 回填 supersededBy。
 */

import type {
  CardId,
  ObserverId,
  Provenance,
  SnapshotId,
  SubjectId,
  TrustedProvenance,
} from './branded.js';

export const CARD_TYPE = [
  'PRICE',
  'RATE',
  'SUPPLIER',
  'REGULATION',
  'RISK',
  'LOGISTICS',
  'TRANSPORT',
] as const;

export type CardType = (typeof CARD_TYPE)[number];

// ---------------------------------------------------------------------------
// 量纲 —— 单位换算是代码计算，绝不经过翻译或模型
// ---------------------------------------------------------------------------

export const MASS_UNIT = ['g', 'kg', 'ton', 'viss', 'tical'] as const;
export type MassUnit = (typeof MASS_UNIT)[number];

/** 1 viss = 1.63293 kg（缅甸传统衡制，固定常量，任何环节不得改写）。 */
export const VISS_IN_KG = 1.63293;
/** 1 tical (kyat-thar) = 16.3293 g。 */
export const TICAL_IN_G = 16.3293;

const MASS_TO_KG: Record<MassUnit, number> = {
  g: 0.001,
  kg: 1,
  ton: 1000,
  viss: VISS_IN_KG,
  tical: TICAL_IN_G / 1000,
};

export function toKg(amount: number, unit: MassUnit): number {
  return amount * MASS_TO_KG[unit];
}

export function convertMass(amount: number, from: MassUnit, to: MassUnit): number {
  return toKg(amount, from) / MASS_TO_KG[to];
}

// ---------------------------------------------------------------------------
// 各类型 payload
// ---------------------------------------------------------------------------

export interface PricePayload {
  readonly amount: number;
  readonly currency: 'MMK' | 'CNY' | 'USD' | 'THB';
  readonly perAmount: number;
  readonly perUnit: MassUnit | 'piece' | 'bag' | 'box' | 'basket';
  readonly tradeLevel: 'WHOLESALE' | 'RETAIL' | 'FARMGATE';
  readonly note?: string;
}

export interface RatePayload {
  readonly rate: number;
  readonly channel: 'OFFICIAL' | 'MARKET';
  readonly note?: string;
}

// ---------------------------------------------------------------------------
// 商户渠道（T-101）
// ---------------------------------------------------------------------------

export const CHANNEL_TYPE = [
  'TIKTOK',
  'TELEGRAM',
  'VIBER',
  'PHONE',
  'MESSENGER',
  'FACEBOOK',
  'WECHAT',
  'EMAIL',
] as const;

export type ChannelType = (typeof CHANNEL_TYPE)[number];

export type Responsiveness = 'WITHIN_HOUR' | 'SAME_DAY' | 'SLOW' | 'UNKNOWN';

/**
 * 商家联络渠道。缅甸商业实际发生在 TikTok / Telegram / Viber 的私信里，
 * 电话往往不是商家真正接单的渠道 —— 「这家在 Telegram 上通常一小时内回」
 * 比地址更决定是否联系。
 *
 * 注意：本结构 **不含健康状态** —— 健康是派生态（见 desk-monitor/channel-health
 * 与 core/derived），卡片只记录采集当时观察到的事实。
 */
export interface MerchantChannel {
  readonly type: ChannelType;
  readonly handle: string;
  /** 商家实际接单的那个。同一商户至多一个 true。 */
  readonly isPrimary: boolean;
  readonly responsiveness: Responsiveness;
}

/**
 * 结构化地址（T-105 地址卡的数据基础）。
 * 四个分段均为可空 —— 采集时拿到几段存几段；
 * 地址卡生成时缺 street 或 township 直接返回「无记录」（铁律 8），禁止推断补全。
 */
export interface MerchantAddress {
  readonly buildingNo: string | null;
  readonly street: string | null;
  readonly ward: string | null;
  readonly township: string | null;
}

export class MissingChannelsError extends Error {
  constructor() {
    super(
      'SUPPLIER 卡片缺少 channels 字段。' +
        '写入侧 channels 必填（可为空数组，字段本身不可缺省）；' +
        '仅读取侧对历史数据兼容为 []（见 normalizeSupplierPayload）。',
    );
    this.name = 'MissingChannelsError';
  }
}

export class MultiplePrimaryChannelError extends Error {
  constructor(readonly count: number) {
    super(`同一商户至多一个主渠道，实际有 ${count} 个 isPrimary=true。`);
    this.name = 'MultiplePrimaryChannelError';
  }
}

export class InvalidPrimaryChannelError extends Error {
  constructor(readonly type: ChannelType) {
    super(
      `${type} 不得设为主渠道：缅甸境内不可直达，` +
        '把它标为接单渠道会让用户联系不上商家并归咎于产品。',
    );
    this.name = 'InvalidPrimaryChannelError';
  }
}

export class EmptyChannelHandleError extends Error {
  constructor(readonly type: ChannelType) {
    super(`渠道 ${type} 的 handle 为空串 —— 无法联系的渠道不得入库。`);
    this.name = 'EmptyChannelHandleError';
  }
}

export class InvalidChannelTypeError extends Error {
  constructor(readonly type: string) {
    super(`未知渠道类型：${type}。合法类型为 ${CHANNEL_TYPE.join(' / ')}。`);
    this.name = 'InvalidChannelTypeError';
  }
}

/**
 * 写入侧渠道校验 —— 在 putCard 与 evidence 校验同处调用。
 * 规则（T-101）：
 *   - channels 必填，可为空数组，但字段本身不可缺省；
 *   - isPrimary=true 至多一条；
 *   - FACEBOOK 不得为 primary；
 *   - handle 不得为空串。
 */
export function assertValidSupplierChannels(data: unknown): void {
  const channels = (data as { channels?: unknown } | null)?.channels;
  if (channels === undefined || !Array.isArray(channels)) {
    throw new MissingChannelsError();
  }
  let primaryCount = 0;
  for (const c of channels as Partial<MerchantChannel>[]) {
    const type = c?.type;
    if (typeof type !== 'string' || !CHANNEL_TYPE.includes(type as ChannelType)) {
      throw new InvalidChannelTypeError(typeof type === 'string' ? type : String(type));
    }
    const channelType = type as ChannelType;
    if (typeof c?.handle !== 'string' || c.handle === '') {
      throw new EmptyChannelHandleError(channelType);
    }
    if (c.isPrimary === true) {
      primaryCount += 1;
      if (channelType === 'FACEBOOK') throw new InvalidPrimaryChannelError(channelType);
    }
  }
  if (primaryCount > 1) throw new MultiplePrimaryChannelError(primaryCount);
}

/** 取商家实际接单的主渠道；未标注则返回 null（不猜，铁律 8）。 */
export function primaryChannel(p: SupplierPayload): MerchantChannel | null {
  return p.channels.find((c) => c.isPrimary) ?? null;
}

/**
 * 读取侧兼容（T-101）：历史数据无 channels 字段时视为 []，不报错。
 * 与写入规则是两条独立规则，不要混淆：
 *   写入 —— channels 必填，缺字段拒收（assertValidSupplierChannels）；
 *   读取 —— 缺字段回退 []，让旧卡可继续消费。
 * 旧 schema 已要求的字段（name / businessStatus / licenseSeen）缺失属数据损坏，直接抛错。
 */
export function normalizeSupplierPayload(raw: unknown): SupplierPayload {
  if (raw === null || typeof raw !== 'object') {
    throw new TypeError('SupplierPayload 必须是对象');
  }
  const r = raw as Record<string, unknown>;
  if (typeof r['name'] !== 'string') throw new TypeError('SupplierPayload.name 缺失或非法');
  if (
    r['businessStatus'] !== 'ACTIVE' &&
    r['businessStatus'] !== 'SUSPENDED' &&
    r['businessStatus'] !== 'CLOSED' &&
    r['businessStatus'] !== 'UNKNOWN'
  ) {
    throw new TypeError('SupplierPayload.businessStatus 缺失或非法');
  }
  if (typeof r['licenseSeen'] !== 'boolean') {
    throw new TypeError('SupplierPayload.licenseSeen 缺失或非法');
  }
  const channels = Array.isArray(r['channels'])
    ? (r['channels'] as readonly MerchantChannel[])
    : []; // 历史数据兼容：无 channels 字段视为空数组
  return {
    name: r['name'],
    ...(typeof r['contactPerson'] === 'string' ? { contactPerson: r['contactPerson'] } : {}),
    ...(typeof r['phone'] === 'string' ? { phone: r['phone'] } : {}),
    ...(typeof r['address'] === 'string' ? { address: r['address'] } : {}),
    channels,
    businessStatus: r['businessStatus'],
    licenseSeen: r['licenseSeen'],
    ...(typeof r['note'] === 'string' ? { note: r['note'] } : {}),
    ...(r['structuredAddress'] != null && typeof r['structuredAddress'] === 'object'
      ? { structuredAddress: r['structuredAddress'] as MerchantAddress }
      : {}),
    ...(typeof r['openingHours'] === 'string' ? { openingHours: r['openingHours'] } : {}),
    ...(typeof r['priceRange'] === 'string' ? { priceRange: r['priceRange'] } : {}),
  };
}

export interface SupplierPayload {
  readonly name: string;
  readonly contactPerson?: string;
  /** @deprecated 用 channels 中 type='PHONE' 的条目替代。迁移期后删除。 */
  readonly phone?: string;
  readonly address?: string;
  readonly channels: readonly MerchantChannel[];
  readonly businessStatus: 'ACTIVE' | 'SUSPENDED' | 'CLOSED' | 'UNKNOWN';
  readonly licenseSeen: boolean;
  readonly note?: string;
  /**
   * 结构化地址（T-105 地址卡数据源）。可选：采集时未拆分地址的旧卡仍合法；
   * 地址卡在缺 street/township 时返回 null（铁律 8），不做解析猜测。
   */
  readonly structuredAddress?: MerchantAddress | null;
  /** 营业时间（T-202 完整度判据的字段之一）。自由文本，采集时原样记录。 */
  readonly openingHours?: string;
  /** 主营价格区间（T-202 完整度判据的字段之一）。自由文本，如「8000-9500 缅币/viss」。 */
  readonly priceRange?: string;
}

export interface RegulationPayload {
  readonly title: string;
  readonly summaryZh: string;
  readonly issuedAt: string | null; // 原文明确标注的日期；无则 null，禁止推断
  readonly effectiveAt: string | null;
  readonly figures: readonly RegulationFigure[];
  readonly supersedesDocId?: string;
}

/** 法规中的数字必须逐个绑定原文片段（铁律 4）。 */
export interface RegulationFigure {
  readonly label: string;
  readonly value: string;
  readonly sourceExcerpt: string;
}

export interface RiskPayload {
  readonly headline: string;
  readonly summaryZh: string;
  readonly officialSource: string; // 仅转述官方来源，不做自主判断
  readonly issuedAt: string | null;
}

export interface LogisticsPayload {
  readonly gateStatus: 'OPEN' | 'CONGESTED' | 'CLOSED' | 'UNKNOWN';
  readonly summaryZh: string;
  readonly waitHours?: number;
}

export interface TransportPayload {
  readonly operator: string;
  readonly departures: readonly string[]; // 'HH:mm'
  readonly fareAmount?: number;
  readonly fareCurrency?: 'MMK';
  readonly durationHours?: number;
  readonly terminalName?: string;
  readonly chineseSpoken?: boolean; // 员工实地记录：能否用中文沟通
  readonly note?: string;
}

export type CardPayload =
  | { readonly type: 'PRICE'; readonly data: PricePayload }
  | { readonly type: 'RATE'; readonly data: RatePayload }
  | { readonly type: 'SUPPLIER'; readonly data: SupplierPayload }
  | { readonly type: 'REGULATION'; readonly data: RegulationPayload }
  | { readonly type: 'RISK'; readonly data: RiskPayload }
  | { readonly type: 'LOGISTICS'; readonly data: LogisticsPayload }
  | { readonly type: 'TRANSPORT'; readonly data: TransportPayload };

// ---------------------------------------------------------------------------
// 证据
// ---------------------------------------------------------------------------

export interface Evidence {
  readonly kind: 'PHOTO' | 'AUDIO' | 'DOCUMENT';
  readonly snapshotId: SnapshotId;
  readonly caption?: string;
}

export interface CardLocation {
  readonly township?: string;
  readonly market?: string;
  readonly gps?: { readonly lat: number; readonly lng: number };
}

// ---------------------------------------------------------------------------
// FactCard
// ---------------------------------------------------------------------------

export interface FactCard {
  readonly id: CardId;
  readonly subjectId: SubjectId;
  readonly payload: CardPayload;
  readonly provenance: Provenance;
  /** 事实发生 / 被观察的时间。 */
  readonly observedAt: Date;
  /** 进入系统的时间。asOf 查询按此过滤。 */
  readonly recordedAt: Date;
  readonly observerId: ObserverId;
  readonly location: CardLocation | null;
  readonly evidence: readonly Evidence[];
  /** 桌面监测类必填，指向 RawSnapshot。 */
  readonly sourceRef: SnapshotId | null;
  /**
   * 取代它的新卡（当前状态指针）。历史投影（asOf）里，晚于该时点才记录的
   * 取代事件不会出现 —— 那时它是 null。
   */
  readonly supersededBy: CardId | null;
  /**
   * 取代事件的记录时间（P0-04 双时态），与 recordedAt 同一时间轴：
   * 取值 = 后继卡的 recordedAt（取代与写入后继卡在同一事务内完成）。
   * 未被取代、或取代事件时间未知（加性迁移前的旧行）为 null。
   * 历史投影里，晚于查询时点的取代事件不会出现 —— 那时它连同 supersededBy
   * 一起为 null，绝不泄漏「这张卡后来被取代了」这一未来信息。
   */
  readonly supersededAt: Date | null;
}

export interface FactCardDraft {
  readonly subjectId: SubjectId;
  readonly payload: CardPayload;
  /**
   * 只接受 TrustedProvenance —— 由 deriveProvenance / weakestProvenance /
   * observeFresh 产生的品牌值。裸字符串字面量在类型层就进不了写入路径，
   * 这是铁律 2 的实际强制点（而非仅有 deriveProvenance 函数存在）。
   */
  readonly provenance: TrustedProvenance;
  readonly observedAt: Date;
  readonly observerId: ObserverId;
  readonly location?: CardLocation | null;
  readonly evidence?: readonly Evidence[];
  readonly sourceRef?: SnapshotId | null;
}

export function cardTypeOf(card: FactCard): CardType {
  return card.payload.type;
}

// ---------------------------------------------------------------------------
// 结构性要求：哪些类型必须有证据 / 来源
// ---------------------------------------------------------------------------

const REQUIRES_EVIDENCE: ReadonlySet<CardType> = new Set<CardType>(['PRICE', 'SUPPLIER']);
const REQUIRES_SOURCE: ReadonlySet<CardType> = new Set<CardType>([
  'REGULATION',
  'RISK',
  'LOGISTICS',
]);

export function requiresEvidence(t: CardType): boolean {
  return REQUIRES_EVIDENCE.has(t);
}

export function requiresSource(t: CardType): boolean {
  return REQUIRES_SOURCE.has(t);
}
