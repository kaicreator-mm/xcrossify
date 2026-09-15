/**
 * DegradeStrategy — 日更降级：连续性优先于完整性。
 *
 * 铁律 3 的聚合侧：判断「有没有汇率/油价/金价」必须先经
 * QueryLayer.current 过滤，过期卡不得计入固定字段计数。
 * 决定「发什么」是确定性规则（decideBriefTier），不经过任何模型。
 *
 * 日更降级策略：
 *   完整版：有 3 条以上法规/风险卡  -> 正常推送
 *   简版：  只有汇率/油价/金价固定字段 -> 仍推送，标注「今日无重大动态」
 *   绝不为凑内容而生成分析。
 */

import { isNoRecord, type FactCard, type QueryLayer } from '@xcrossify/core';

export type BriefTier = 'FULL' | 'MINIMAL' | 'SKIP';

export interface BriefInputs {
  readonly regulationCards: number;
  readonly riskCards: number;
  readonly hasRate: boolean;
  readonly hasFuel: boolean;
  readonly hasBullion: boolean;
}

/** 决定今天发什么。SKIP 只在连固定字段都缺时出现，应触发告警。 */
export function decideBriefTier(i: BriefInputs): BriefTier {
  const fixed = [i.hasRate, i.hasFuel, i.hasBullion].filter(Boolean).length;
  if (i.regulationCards + i.riskCards >= 3 && fixed >= 1) return 'FULL';
  if (fixed >= 1) return 'MINIMAL';
  return 'SKIP';
}

/** 日更简报的取材清单：固定字段 + 统计口径。 */
export interface BriefSources {
  /** 固定字段：汇率（RATE）、油价（FUEL）、金价（BULLION）。 */
  readonly rate: readonly FactCard[];
  readonly fuel: readonly FactCard[];
  readonly bullion: readonly FactCard[];
  /** 参与「条数 ≥ 3 发完整版」统计的法规/风险卡（Subject 已在 core 去重锚定）。 */
  readonly regulation: readonly FactCard[];
  readonly risk: readonly FactCard[];
}

export interface BriefPlan {
  readonly tier: BriefTier;
  /** 经当前值过滤后的固定字段命中结果。 */
  readonly rate: FactCard | null;
  readonly fuel: FactCard | null;
  readonly bullion: FactCard | null;
  /** 可用的法规/风险卡数量（已按新鲜期过滤）。 */
  readonly regulationCards: number;
  readonly riskCards: number;
}

export class DegradeStrategy {
  constructor(private readonly query: QueryLayer) {}

  /**
   * 每张候选卡先过 QueryLayer.current：
   *   - 过期 / 被取代 / 无卡 → NO_RECORD，不计入（铁律 3）
   *   - 命中且 current 选中的就是这张卡本身 → 计入
   *   - 命中但 current 选中了同 Subject 上更新的可用卡 → 说明本卡已被
   *     取代或过期，同样不计入（等价比较，双保险）
   */
  private async usableCurrent(card: FactCard, now: Date): Promise<FactCard | null> {
    const r = await this.query.current(card.subjectId, { now });
    if (isNoRecord(r)) return null;
    return r.card.id === card.id ? r.card : null;
  }

  private async firstUsable(cards: readonly FactCard[], now: Date): Promise<FactCard | null> {
    for (const card of cards) {
      const hit = await this.usableCurrent(card, now);
      if (hit) return hit;
    }
    return null;
  }

  private async countUsable(cards: readonly FactCard[], now: Date): Promise<number> {
    let n = 0;
    for (const card of cards) {
      if (await this.usableCurrent(card, now)) n += 1;
    }
    return n;
  }

  /** 组装当日发布计划。SKIP 只在连固定字段都缺时出现，调用方应触发告警。 */
  async plan(sources: BriefSources, now: Date = new Date()): Promise<BriefPlan> {
    const [rate, fuel, bullion, regulationCards, riskCards] = await Promise.all([
      this.firstUsable(sources.rate, now),
      this.firstUsable(sources.fuel, now),
      this.firstUsable(sources.bullion, now),
      this.countUsable(sources.regulation, now),
      this.countUsable(sources.risk, now),
    ]);

    const tier = decideBriefTier({
      regulationCards,
      riskCards,
      hasRate: rate !== null,
      hasFuel: fuel !== null,
      hasBullion: bullion !== null,
    });

    return { tier, rate, fuel, bullion, regulationCards, riskCards };
  }
}
