/**
 * 新鲜期策略 — 铁律 3。
 *
 * 数据资产化之后，「过期」不再意味着删除或不可查。
 * 历史查询永远返回全部数据；新鲜期只决定一张卡能否用于「当前值」。
 *
 * 策略是数据不是代码：可按类型配置，可按 Subject 覆盖，改动无需发版。
 */

import type { CardType } from '../types/fact-card.js';
import type { Subject } from '../types/subject.js';
import type { FactCard } from '../types/fact-card.js';

export type StaleBehaviour =
  /** 超期后不得出现在「当前值」结果中。 */
  | 'EXCLUDE_FROM_CURRENT'
  /** 超期后仍返回，但必须携带「待复核」标记。 */
  | 'ANNOTATE_ONLY';

export interface FreshnessRule {
  readonly freshDays: number | null; // null = 长期有效，由修订链取代
  readonly onStale: StaleBehaviour;
}

export type FreshnessConfig = Readonly<Record<CardType, FreshnessRule>>;

/**
 * 默认配置。
 * PRICE = 30 天（已确认）。其余为初始值，上线后按实际波动频率校准。
 */
export const DEFAULT_FRESHNESS: FreshnessConfig = {
  PRICE: { freshDays: 30, onStale: 'EXCLUDE_FROM_CURRENT' },
  RATE: { freshDays: 2, onStale: 'EXCLUDE_FROM_CURRENT' },
  LOGISTICS: { freshDays: 7, onStale: 'EXCLUDE_FROM_CURRENT' },
  RISK: { freshDays: 30, onStale: 'EXCLUDE_FROM_CURRENT' },
  TRANSPORT: { freshDays: 60, onStale: 'ANNOTATE_ONLY' },
  SUPPLIER: { freshDays: 180, onStale: 'ANNOTATE_ONLY' },
  REGULATION: { freshDays: null, onStale: 'ANNOTATE_ONLY' },
};

export type Freshness = 'FRESH' | 'STALE' | 'EVERGREEN';

const DAY_MS = 24 * 60 * 60 * 1000;

/** 解析生效规则：Subject 覆盖优先于类型默认。 */
export function resolveRule(
  cardType: CardType,
  subject: Subject | null,
  config: FreshnessConfig = DEFAULT_FRESHNESS,
): FreshnessRule {
  const base = config[cardType];
  const override = subject?.freshnessOverrideDays;
  if (override === undefined || override === null) return base;
  return { freshDays: override, onStale: base.onStale };
}

export function assessFreshness(
  card: FactCard,
  now: Date,
  subject: Subject | null = null,
  config: FreshnessConfig = DEFAULT_FRESHNESS,
): Freshness {
  const rule = resolveRule(card.payload.type, subject, config);
  if (rule.freshDays === null) return 'EVERGREEN';
  const ageDays = (now.getTime() - card.observedAt.getTime()) / DAY_MS;
  // 未来时间（时钟漂移、时区混淆、录入错误）不得判 FRESH ——
  // 否则「尚未发生」的观察会被当作当前值对外发布（铁律 3）。
  if (ageDays < 0) return 'STALE';
  return ageDays <= rule.freshDays ? 'FRESH' : 'STALE';
}

/**
 * 该卡能否出现在「当前值」结果中。
 * 铁律 3 的唯一判定入口 —— 业务代码不得自行比较日期。
 */
export function isUsableAsCurrent(
  card: FactCard,
  now: Date,
  subject: Subject | null = null,
  config: FreshnessConfig = DEFAULT_FRESHNESS,
): boolean {
  if (card.supersededBy !== null) return false;
  const freshness = assessFreshness(card, now, subject, config);
  if (freshness === 'FRESH' || freshness === 'EVERGREEN') return true;
  const rule = resolveRule(card.payload.type, subject, config);
  return rule.onStale === 'ANNOTATE_ONLY';
}

/** 展示层必须据此加「待复核」标记。 */
export function needsReviewBadge(
  card: FactCard,
  now: Date,
  subject: Subject | null = null,
  config: FreshnessConfig = DEFAULT_FRESHNESS,
): boolean {
  return assessFreshness(card, now, subject, config) === 'STALE';
}
