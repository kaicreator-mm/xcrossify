/**
 * T-202 采集完整度判据 —— 把激励从数量导向改为完整度导向。
 *
 * 原判据「4 周 ≥ 150 张卡片」会诱导采集端刷量；
 * 40 家全字段的价值远超 150 家半字段 —— 后者用户用一次就知道不如现有来源。
 *
 * 判定是确定性代码（铁律 1）：只看卡片槽位是否存在，不做任何推断填充（铁律 8）。
 */

import type { FactCard, Subject, SubjectId } from '@xcrossify/core';

export type CompletenessTier = 'FULL' | 'PARTIAL' | 'STUB';

export interface CompletenessScore {
  readonly subjectId: SubjectId;
  readonly filledFields: number;
  readonly totalFields: number;
  readonly ratio: number;
  /** 缺失字段名列表，与 REQUIRED_FOR_FULL 中的名称一致，可直接用于采集端提示。 */
  readonly missing: readonly string[];
  readonly tier: CompletenessTier;
}

/**
 * FULL 要求：名称 + 地址（street / ward / township）+ 至少一个 channel
 * + 营业时间 + 价格区间 + 核实时间。
 *
 * buildingNo 刻意不在列 —— 缅甸大量地址没有门牌号（见 T-105：
 * buildingNo 允许为 null），强求会诱导编造。
 */
export const REQUIRED_FOR_FULL: readonly string[] = [
  'name',
  'address.street',
  'address.ward',
  'address.township',
  'channels',
  'openingHours',
  'priceRange',
  'verifiedAt',
];

function isNonEmpty(v: string | null | undefined): boolean {
  return typeof v === 'string' && v.trim().length > 0;
}

/**
 * 给一张卡片打完整度分。
 *
 * 仅 SUPPLIER 卡参与逐字段评分；其他类型卡片无对应字段结构，
 * 一律优雅降级为 STUB（不抛错、不误判为 FULL）。
 *
 * tier 判据：
 *   FULL    —— missing 为空；
 *   STUB    —— ratio < 0.5（缺过半字段，对用户无直接使用价值）；
 *   PARTIAL —— 其余。
 */
export function scoreCompleteness(card: FactCard, subject: Subject): CompletenessScore {
  const present = new Map<string, boolean>();

  if (card.payload.type === 'SUPPLIER') {
    const data = card.payload.data;
    present.set('name', isNonEmpty(data.name));
    present.set('address.street', isNonEmpty(data.structuredAddress?.street));
    present.set('address.ward', isNonEmpty(data.structuredAddress?.ward));
    present.set('address.township', isNonEmpty(data.structuredAddress?.township));
    present.set('channels', data.channels.length > 0);
    present.set('openingHours', isNonEmpty(data.openingHours));
    present.set('priceRange', isNonEmpty(data.priceRange));
    // verifiedAt = card.observedAt：FactCard 类型层必填，结构上恒满足；
    // 保留在判据里是为了与运营判据文字对齐，并防止未来有人把它改成可选。
    present.set('verifiedAt', card.observedAt instanceof Date);
  } else {
    for (const field of REQUIRED_FOR_FULL) present.set(field, false);
  }

  const missing = REQUIRED_FOR_FULL.filter((field) => present.get(field) !== true);
  const totalFields = REQUIRED_FOR_FULL.length;
  const filledFields = totalFields - missing.length;
  const ratio = filledFields / totalFields;
  const tier: CompletenessTier =
    missing.length === 0 ? 'FULL' : ratio < 0.5 ? 'STUB' : 'PARTIAL';

  return { subjectId: subject.id, filledFields, totalFields, ratio, missing, tier };
}
