/**
 * 行程编排 —— 模块 7 的行程数据结构与校验。
 *
 * 铁律 8：停点绑定的 Subject 查不到卡片时标 noData=true，由人工补采，
 * 绝不允许「根据经验」推断填值。
 * 铁律 9：查卡片只经 core 的 Store 接口。
 */

import { NullProductAnalytics, type ProductAnalytics, type Store, type SubjectId } from '@xcrossify/core';

/** 行程停点。subjectId 可空：纯行程节点（接机等）不锚定数据。 */
export interface TripStop {
  readonly subjectId?: SubjectId;
  readonly location: string;
  readonly purpose: string;
  /** 时间窗（均为本地时间）。省略表示无约束。 */
  readonly earliestAt?: Date;
  readonly latestAt?: Date;
}

export interface Trip {
  readonly id: string;
  readonly date: Date;
  readonly stops: readonly TripStop[];
}

/** 停点校验结果。noData 是标注不是错误 —— 没数据的停点照常去，回来补采。 */
export interface CheckedStop {
  readonly index: number;
  readonly stop: TripStop;
  readonly noData: boolean;
  readonly issues: readonly string[];
}

export interface TripCheckResult {
  readonly ok: boolean;
  readonly conflicts: readonly string[];
  readonly stops: readonly CheckedStop[];
}

/** 时间窗重叠判定。无窗停点（earliest/latest 均缺）不参与冲突检测。 */
export function windowsOverlap(a: TripStop, b: TripStop): boolean {
  const aStart = a.earliestAt?.getTime() ?? Number.NEGATIVE_INFINITY;
  const aEnd = a.latestAt?.getTime() ?? Number.POSITIVE_INFINITY;
  const bStart = b.earliestAt?.getTime() ?? Number.NEGATIVE_INFINITY;
  const bEnd = b.latestAt?.getTime() ?? Number.POSITIVE_INFINITY;
  return aStart < bEnd && bStart < aEnd;
}

export class TripPlanner {
  constructor(
    private readonly store: Store,
    private readonly analytics: ProductAnalytics = new NullProductAnalytics(),
  ) {}

  /**
   * 校验行程：
   *   1. 时间窗自身倒置 → 停点级 issue；
   *   2. 两停点时间窗重叠 → conflict；
   *   3. 绑定 Subject 但系统内一张卡片都没有 → noData=true（铁律 8：
   *      查不到就标「无记录」，不推断；同时埋点，这是最直接的补采需求信号）。
   */
  async check(trip: Trip): Promise<TripCheckResult> {
    const conflicts: string[] = [];
    const stopIssues: string[][] = trip.stops.map(() => []);

    for (let i = 0; i < trip.stops.length; i += 1) {
      const s = trip.stops[i];
      if (!s) continue;
      if (s.earliestAt && s.latestAt && s.earliestAt.getTime() > s.latestAt.getTime()) {
        stopIssues[i]?.push(`停点 ${i}（${s.location}）时间窗倒置：earliestAt 晚于 latestAt`);
      }
      for (let j = i + 1; j < trip.stops.length; j += 1) {
        const t = trip.stops[j];
        if (!t) continue;
        if (windowsOverlap(s, t)) {
          conflicts.push(`停点 ${i}（${s.location}）与停点 ${j}（${t.location}）时间窗重叠`);
        }
      }
    }

    const stops: CheckedStop[] = [];
    for (let i = 0; i < trip.stops.length; i += 1) {
      const s = trip.stops[i];
      if (!s) continue;
      let noData = false;
      if (s.subjectId) {
        // 这里只关心「有没有任何记录」，历史完整性比新鲜度更弱 ——
        // 哪怕只有过期卡也不算 noData（到了现场至少有上次数值可引用）。
        const newest = await this.store.newest(s.subjectId);
        if (!newest) {
          noData = true;
          // P0-07：行程/停点细节不进分析事件 —— 只记编码化信号。
          this.analytics.record({
            kind: 'NO_RECORD',
            subjectId: s.subjectId,
            reason: 'NO_CARDS',
            followUp: null,
          });
        }
      }
      stops.push({ index: i, stop: s, noData, issues: stopIssues[i] ?? [] });
    }

    const ok = conflicts.length === 0 && stops.every((s) => s.issues.length === 0);
    return { ok, conflicts, stops };
  }
}
