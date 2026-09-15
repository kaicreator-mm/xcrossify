/**
 * Subject — 时间序列的锚点。
 *
 * 这是解决「命名漂移」的地方。竞品失败的结构性原因正在于此：
 * 同一对象每次命名不同，数据无法串成序列，发布三年得到的是三年散文。
 *
 * 铁律 10：所有卡片必须绑定 Subject，禁止游离数据。
 */

import type { SubjectId } from './branded.js';

export const SUBJECT_KIND = [
  'PRICE_ITEM', // 品类 × 市场 × 等级
  'RATE_PAIR', // 币种对（官方 / 市场）
  'FUEL_ITEM', // 油品
  'BULLION_ITEM', // 金价
  'BUS_ROUTE', // 长途巴士线路
  'REGULATION_DOC', // 法规文件（含修订链）
  'MERCHANT', // 商户 / 供应商
  'EXCHANGE_POINT', // 换汇点
  'BORDER_GATE', // 口岸
  'WEB_SOURCE', // 站点导航条目
] as const;

export type SubjectKind = (typeof SUBJECT_KIND)[number];

// ---------------------------------------------------------------------------
// 各 kind 的属性
// ---------------------------------------------------------------------------

export interface PriceItemAttrs {
  readonly category: string; // 规范品类键，如 'sesame.black'
  readonly market: string; // 规范市场键，如 'yangon.bayinnaung'
  readonly grade?: string; // 等级，如 'A'
}

export interface RatePairAttrs {
  readonly base: string; // 'USD'
  readonly quote: string; // 'MMK'
  readonly channel: 'OFFICIAL' | 'MARKET';
}

export interface FuelItemAttrs {
  readonly product: string; // '92RON' | 'DIESEL' | ...
  readonly region: string;
}

export interface BullionItemAttrs {
  readonly purity: string; // '24K'
  readonly unit: string; // 'kyat_tical'
}

export interface BusRouteAttrs {
  readonly origin: string; // 规范城市键
  readonly destination: string;
  readonly operator?: string;
}

export interface RegulationDocAttrs {
  readonly issuer: string; // 规范机构键
  readonly docNumber?: string;
  readonly topic: string;
}

export const ANCHOR_RELATION = [
  'NEXT_TO',
  'OPPOSITE',
  'SAME_BUILDING',
  'BEHIND',
  'CORNER_OF',
] as const;

export type AnchorRelation = (typeof ANCHOR_RELATION)[number];

/**
 * 锚点关系（T-102）—— 存成关系而非文本。
 *
 * 收益：被引用者搬走时引用方自动降权；A 称在 B 旁边但坐标差 400 米
 * 即暴露坐标错误（双向验证是夫妻店唯一负担得起的自动质检）；
 * 高质量锚点自然浮现，无需人工维护地标清单。
 *
 * **禁止的做法**：不要让用户自由输入锚点文本 —— 会得到「我家对面」
 * 「老张那里」这类无法解析的内容，且属于 UGC。
 * 正确形态是从系统列出的附近候选中点选（refSubjectId 只能指向已存在的 Subject）。
 */
export interface Anchor {
  /** 指向另一条 Subject，不是自由文本。 */
  readonly refSubjectId: SubjectId;
  readonly relation: AnchorRelation;
  readonly side?:
    | 'NORTH'
    | 'SOUTH'
    | 'EAST'
    | 'WEST'
    | 'LEFT_FROM_STREET'
    | 'RIGHT_FROM_STREET';
  readonly confidence: 'HIGH' | 'MEDIUM' | 'LOW';
}

export interface MerchantAttrs {
  readonly township: string;
  readonly categories: readonly string[];
  /**
   * 锚点关系（T-102）。可选仅为兼容历史 attrs —— 新采集的商户应逐步补齐。
   * 写入校验见 ensureSubject：refSubjectId 必须已存在，禁止自引用。
   */
  readonly anchors?: readonly Anchor[];
}

export interface ExchangePointAttrs {
  readonly township: string;
}

export interface BorderGateAttrs {
  readonly gateKey: string; // 'muse' | 'lweje' | ...
  readonly counterpart: string; // 'CN' | 'TH' | ...
}

export interface WebSourceAttrs {
  readonly domain: string;
  readonly lang: 'my' | 'en' | 'zh';
}

export type SubjectAttrs =
  | ({ kind: 'PRICE_ITEM' } & PriceItemAttrs)
  | ({ kind: 'RATE_PAIR' } & RatePairAttrs)
  | ({ kind: 'FUEL_ITEM' } & FuelItemAttrs)
  | ({ kind: 'BULLION_ITEM' } & BullionItemAttrs)
  | ({ kind: 'BUS_ROUTE' } & BusRouteAttrs)
  | ({ kind: 'REGULATION_DOC' } & RegulationDocAttrs)
  | ({ kind: 'MERCHANT' } & MerchantAttrs)
  | ({ kind: 'EXCHANGE_POINT' } & ExchangePointAttrs)
  | ({ kind: 'BORDER_GATE' } & BorderGateAttrs)
  | ({ kind: 'WEB_SOURCE' } & WebSourceAttrs);

// ---------------------------------------------------------------------------
// Subject
// ---------------------------------------------------------------------------

export interface Subject {
  readonly id: SubjectId;
  readonly kind: SubjectKind;
  /** 规范名。一经确定不再更改 —— 这是防漂移的核心。 */
  readonly canonical: string;
  /** 已知别名，用于归并。新别名可追加，不可删除。 */
  readonly aliases: readonly string[];
  readonly attrs: SubjectAttrs;
  /** 未经核验的 Subject 由自动流程创建，需人工确认后转正。 */
  readonly verified: boolean;
  /** 每个 Subject 可覆盖默认新鲜期（天）。null 表示用类型默认值。 */
  readonly freshnessOverrideDays: number | null;
  readonly createdAt: Date;
}

export interface SubjectDraft {
  readonly kind: SubjectKind;
  readonly canonical: string;
  readonly aliases?: readonly string[];
  readonly attrs: SubjectAttrs;
  readonly freshnessOverrideDays?: number | null;
}

/**
 * 由属性构造规范键。同一组属性必须永远产生同一个键 —— 这是幂等归并的基础。
 */
export function canonicalKeyOf(attrs: SubjectAttrs): string {
  switch (attrs.kind) {
    case 'PRICE_ITEM':
      return ['price', attrs.category, attrs.market, attrs.grade ?? 'default'].join(':');
    case 'RATE_PAIR':
      return ['rate', attrs.base, attrs.quote, attrs.channel].join(':');
    case 'FUEL_ITEM':
      return ['fuel', attrs.product, attrs.region].join(':');
    case 'BULLION_ITEM':
      return ['bullion', attrs.purity, attrs.unit].join(':');
    case 'BUS_ROUTE':
      return ['bus', attrs.origin, attrs.destination, attrs.operator ?? 'any'].join(':');
    case 'REGULATION_DOC':
      return ['reg', attrs.issuer, attrs.docNumber ?? attrs.topic].join(':');
    case 'MERCHANT':
      // categories 排序后拼接：数组顺序不影响归并结果。
      return ['merchant', attrs.township, [...attrs.categories].sort().join('+')].join(':');
    case 'EXCHANGE_POINT':
      return ['fx', attrs.township].join(':');
    case 'BORDER_GATE':
      return ['gate', attrs.gateKey, attrs.counterpart].join(':');
    case 'WEB_SOURCE':
      return ['web', attrs.domain, attrs.lang].join(':');
  }
}
