/**
 * SeriesChart — 时间序列渲染。
 *
 * 数据来自 QueryLayer.series：历史永远完整，不做新鲜度过滤；
 * 但每个点都带 freshness 标注，前端据此区分陈旧点（铁律 3 的展示侧）。
 * 查不到数据时原样透传 NO_RECORD（铁律 8），不得画「空图假数据」。
 */

import {
  isNoRecord,
  type Freshness,
  type NoRecord,
  type QueryLayer,
  type SeriesResult,
  type SubjectId,
} from '@xcrossify/core';

export interface SeriesChartPoint {
  /** 观察日期，ISO 格式（YYYY-MM-DD）。 */
  readonly label: string;
  /** 数值（amount / rate 等，由调用方经 valueOf 指定取哪个字段）。 */
  readonly value: number;
  /** 该点的新鲜度，前端据此降饱和或加「陈旧」样式。 */
  readonly freshness: Freshness;
}

export interface SeriesChartData {
  readonly labels: readonly string[];
  readonly values: readonly number[];
  readonly points: readonly SeriesChartPoint[];
  /** 序列中最大的采集缺口（天），来自 QueryLayer，供连续性监控。 */
  readonly gapDays: number | null;
}

export class SeriesChart {
  constructor(private readonly query: QueryLayer) {}

  /**
   * 渲染某 Subject 的时间序列。
   *
   * @param valueOf 从卡片 payload 里取数值的确定性函数（如 PRICE 取
   *                payload.data.amount）。返回 null 的点被跳过 ——
   *                图表缺一个点可以接受，造一个点不可以。
   */
  async render(
    subjectId: SubjectId,
    valueOf: (r: SeriesResult['points'][number]) => number | null,
    range: { from?: Date; to?: Date } = {},
    now: Date = new Date(),
  ): Promise<SeriesChartData | NoRecord> {
    const result = await this.query.series(subjectId, range, { now });
    if (isNoRecord(result)) return result;

    const points: SeriesChartPoint[] = [];
    for (const p of result.points) {
      const value = valueOf(p);
      if (value === null) continue;
      points.push({
        label: p.card.observedAt.toISOString().slice(0, 10),
        value,
        freshness: p.freshness,
      });
    }

    return {
      labels: points.map((p) => p.label),
      values: points.map((p) => p.value),
      points,
      gapDays: result.gapDays,
    };
  }
}
