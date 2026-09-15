/**
 * 埋点分层（T-107）— 无标识聚合层。
 *
 * 两种「历史化」必须分开：
 *   世界的真相（价格、法规、班次）→ 全量历史，永不覆盖 —— 这是资产；
 *   用户的行为（查了什么、点了什么）→ 仅无标识聚合计数，无个体轨迹。
 * 混在一起，资产就变成负债。
 *
 * 本文件是行为侧的落地形态：只有计数，没有主体。
 * 类型层保证：
 *   - increment 签名中无 userId / sessionId / IP；
 *   - MissLog 的时间粒度为「日」字符串（'YYYY-MM-DD'），不是 Date ——
 *     精确时间戳会允许还原行为序列，类型层直接杜绝。
 *
 * 命名说明：事件型埋点（telemetry.ts 的 Telemetry）仍承担 CLAUDE.md §7 的
 * 业务日志职责；本层的聚合接口命名为 AggregateTelemetry 以避免同名冲突，
 * 两者是「分层」而非替代关系。
 *
 * 依赖约束：本目录禁止引入任何身份相关类型（branded / ObserverId 等），
 * 由 depcruise 规则 no-identity-in-telemetry 强制 —— 所以这里
 * 一律使用裸 string，不导入 SubjectId 品牌。
 */

// ---------------------------------------------------------------------------
// 聚合计数
// ---------------------------------------------------------------------------

/** 只有计数，没有主体。任何字段都不得可关联到个人。 */
export interface AggregateCounter {
  /** 日桶，'YYYY-MM-DD'。 */
  readonly bucket: string;
  /** 如 'query.miss' | 'address_card.render' | 'bus_query.hit'。 */
  readonly metric: string;
  /** subjectId 或 category 等内容维度，不含用户维度。 */
  readonly dimension: string;
  readonly count: number;
}

export interface AggregateTelemetry {
  /** 签名中无 userId / sessionId / IP —— 类型层杜绝。 */
  increment(metric: string, dimension: string, at?: Date): Promise<void>;

  query(range: {
    from: Date;
    to: Date;
    metric?: string;
  }): Promise<readonly AggregateCounter[]>;
}

/** 内存实现：测试与本地开发用。生产落库由组合根注入。 */
export class MemoryAggregateTelemetry implements AggregateTelemetry {
  private readonly counters = new Map<string, number>();

  async increment(metric: string, dimension: string, at?: Date): Promise<void> {
    const bucket = dayBucketOf(at ?? new Date());
    const key = `${bucket}|${metric}|${dimension}`;
    this.counters.set(key, (this.counters.get(key) ?? 0) + 1);
  }

  async query(range: {
    from: Date;
    to: Date;
    metric?: string;
  }): Promise<readonly AggregateCounter[]> {
    const fromBucket = dayBucketOf(range.from);
    const toBucket = dayBucketOf(range.to);
    const out: AggregateCounter[] = [];
    for (const [key, count] of this.counters) {
      const [bucket, metric, dimension] = key.split('|');
      if (!bucket || !metric) continue;
      if (bucket < fromBucket || bucket > toBucket) continue;
      if (range.metric !== undefined && metric !== range.metric) continue;
      out.push({ bucket, metric, dimension: dimension ?? '', count });
    }
    return out.sort(
      (a, b) =>
        a.bucket.localeCompare(b.bucket) ||
        a.metric.localeCompare(b.metric) ||
        a.dimension.localeCompare(b.dimension),
    );
  }
}

// ---------------------------------------------------------------------------
// 未命中原文
// ---------------------------------------------------------------------------

/**
 * 未命中原文单独存储：时间粒度降至日，不得还原为序列。
 * day 形如 'YYYY-MM-DD' —— 用字符串而非 Date，类型层杜绝精确时间戳。
 */
export interface MissLog {
  record(rawQuery: string, day: string): Promise<void>;

  topMisses(
    day: string,
    limit?: number,
  ): Promise<readonly { text: string; count: number }[]>;
}

/** 内存实现。键为「日 | 原文」，只保留日粒度计数。 */
export class MemoryMissLog implements MissLog {
  private readonly counts = new Map<string, number>();

  async record(rawQuery: string, day: string): Promise<void> {
    const key = `${day}|${rawQuery}`;
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
  }

  async topMisses(
    day: string,
    limit?: number,
  ): Promise<readonly { text: string; count: number }[]> {
    const out: { text: string; count: number }[] = [];
    for (const [key, count] of this.counts) {
      const sep = key.indexOf('|');
      if (key.slice(0, sep) !== day) continue;
      out.push({ text: key.slice(sep + 1), count });
    }
    out.sort((a, b) => b.count - a.count || a.text.localeCompare(b.text));
    return limit !== undefined ? out.slice(0, limit) : out;
  }
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

/** 'YYYY-MM-DD'（UTC）。仅用于桶键，不承载任何身份信息。 */
export function dayBucketOf(date: Date): string {
  return date.toISOString().slice(0, 10);
}
