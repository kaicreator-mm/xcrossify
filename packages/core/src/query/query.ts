/**
 * 查询层 — 铁律 3 与铁律 8 的唯一执行点。
 *
 * 铁律 3  超新鲜期的卡片不得用于「当前值」
 * 铁律 8  查不到就返回 NO_RECORD，禁止任何形式的推断填充
 *
 * 上层（发布、助手、翻译、网站）一律只能经由此层取数，
 * 不得自行比较日期，不得自行决定「差不多可以用」。
 */

import {
  assessFreshness,
  isUsableAsCurrent,
  needsReviewBadge,
  DEFAULT_FRESHNESS,
  type Freshness,
  type FreshnessConfig,
} from '../freshness/policy.js';
import { ageLabelOf } from '../freshness/label.js';
import type { SubjectId } from '../types/branded.js';
import type { FactCard } from '../types/fact-card.js';
import type { Subject } from '../types/subject.js';
import { MemoryObserverRegistry, type ObserverRegistry, type ObserverRole } from '../types/observer.js';
import type { Store } from '../store/store.js';
import type { DerivedKind, DerivedState, DerivedStore } from '../derived/state.js';
import { NullProductAnalytics, type ProductAnalytics } from '../telemetry/analytics.js';

// ---------------------------------------------------------------------------
// 结果类型 —— 「无记录」是一等公民，不是空数组
// ---------------------------------------------------------------------------

export interface CurrentValueHit {
  readonly kind: 'HIT';
  readonly card: FactCard;
  readonly subject: Subject;
  readonly freshness: Freshness;
  /** 展示层必须据此加「待复核」标记。 */
  readonly needsReviewBadge: boolean;
  /** = card.observedAt 的语义化别名：对外主张「最后核实时间」（T-103）。 */
  readonly verifiedAt: Date;
  /** 采集者角色。未注册的 observerId 为 UNKNOWN。 */
  readonly verifiedByRole: ObserverRole;
  /** 诚实的模糊文案（如「本月核实」）。NoRecord 不产生该字段（铁律 8）。 */
  readonly ageLabel: string;
}

export interface NoRecord {
  readonly kind: 'NO_RECORD';
  readonly reason: 'NO_SUBJECT' | 'NO_CARDS' | 'ALL_STALE';
  readonly subjectId: SubjectId | null;
  /** 最近一条（即便已超期），仅供「上次采集于 X」提示，不得当作当前值。 */
  readonly lastKnownObservedAt: Date | null;
}

export type CurrentValueResult = CurrentValueHit | NoRecord;

export interface SeriesPoint {
  readonly card: FactCard;
  readonly freshness: Freshness;
}

export interface SeriesResult {
  readonly subject: Subject;
  readonly points: readonly SeriesPoint[];
  readonly gapDays: number | null; // 最大缺口，用于监控连续性
}

// ---------------------------------------------------------------------------
// QueryLayer
// ---------------------------------------------------------------------------

export interface QueryOptions {
  readonly now?: Date;
  readonly config?: FreshnessConfig;
}

export class QueryLayer {
  constructor(
    private readonly store: Store,
    private readonly defaultConfig: FreshnessConfig = DEFAULT_FRESHNESS,
    private readonly analytics: ProductAnalytics = new NullProductAnalytics(),
    /** T-103：observer 角色注册表。缺省为空注册表 —— 全部角色为 UNKNOWN，不抛错。 */
    private readonly observers: ObserverRegistry = new MemoryObserverRegistry(),
    /** T-100：派生态读取入口。未配置时 derived() 一律返回 NO_RECORD（铁律 8）。 */
    private readonly derivedStore: DerivedStore | null = null,
  ) {}

  /** 无记录事件上报：各渠道的「查不到」是最有价值的需求信号，不补记就没了。 */
  private recordNoRecord(subjectId: SubjectId, reason: NoRecord['reason']): void {
    // P0-07：分析通道只记编码化 reason —— 用户原文不进产品分析。
    this.analytics.record({
      kind: 'NO_RECORD',
      subjectId,
      reason,
      followUp: null,
    });
  }

  /**
   * 当前值。这是唯一允许对外呈现为「现在是多少」的入口。
   * 没有数据、或所有候选卡均不可用作当前值时，返回 NO_RECORD。
   *
   * newest 不可用时按 observedAt 倒序回退扫描：最新卡被取代或恰好
   * 落在未来时间（时钟漂移）不应遮蔽更早但仍然可用的卡。
   */
  async current(subjectId: SubjectId, opts: QueryOptions = {}): Promise<CurrentValueResult> {
    const now = opts.now ?? new Date();
    const config = opts.config ?? this.defaultConfig;

    const subject = await this.store.getSubject(subjectId);
    if (!subject) {
      this.recordNoRecord(subjectId, 'NO_SUBJECT');
      return { kind: 'NO_RECORD', reason: 'NO_SUBJECT', subjectId, lastKnownObservedAt: null };
    }

    const newest = await this.store.newest(subjectId);
    if (!newest) {
      this.recordNoRecord(subjectId, 'NO_CARDS');
      return { kind: 'NO_RECORD', reason: 'NO_CARDS', subjectId, lastKnownObservedAt: null };
    }

    const candidates = (await this.store.series({ subjectId }))
      .slice()
      .sort((a, b) => b.observedAt.getTime() - a.observedAt.getTime());
    const usable = candidates.find((c) => isUsableAsCurrent(c, now, subject, config));

    if (!usable) {
      this.recordNoRecord(subjectId, 'ALL_STALE');
      return {
        kind: 'NO_RECORD',
        reason: 'ALL_STALE',
        subjectId,
        lastKnownObservedAt: newest.observedAt,
      };
    }

    return {
      kind: 'HIT',
      card: usable,
      subject,
      freshness: assessFreshness(usable, now, subject, config),
      needsReviewBadge: needsReviewBadge(usable, now, subject, config),
      verifiedAt: usable.observedAt,
      verifiedByRole: await this.observers.roleOf(usable.observerId),
      ageLabel: ageLabelOf(usable.observedAt, now),
    };
  }

  /**
   * 时间序列。历史永远完整，不做新鲜度过滤。
   * 这是数据资产化的核心读取路径。
   */
  async series(
    subjectId: SubjectId,
    range: { from?: Date; to?: Date } = {},
    opts: QueryOptions = {},
  ): Promise<SeriesResult | NoRecord> {
    const now = opts.now ?? new Date();
    const config = opts.config ?? this.defaultConfig;

    const subject = await this.store.getSubject(subjectId);
    if (!subject) {
      this.recordNoRecord(subjectId, 'NO_SUBJECT');
      return { kind: 'NO_RECORD', reason: 'NO_SUBJECT', subjectId, lastKnownObservedAt: null };
    }

    const cards = await this.store.series({ subjectId, ...range });
    if (cards.length === 0) {
      this.recordNoRecord(subjectId, 'NO_CARDS');
      return { kind: 'NO_RECORD', reason: 'NO_CARDS', subjectId, lastKnownObservedAt: null };
    }

    const points = cards.map((card) => ({
      card,
      freshness: assessFreshness(card, now, subject, config),
    }));

    return { subject, points, gapDays: maxGapDays(cards) };
  }

  /**
   * 双时态回溯：在 asOf 那一刻，系统当时知道什么。
   * 用于「你们当时说是这个价」这类追溯场景。
   *
   * P0-04：Store 返回的是**当时已知的投影**（晚于 asOf 记录的取代事件已被隐藏）。
   * 这里再按「当时有效」筛一遍 —— 在 asOf 时点已经被取代的卡不能作为该时点的
   * 结论，最新值必须在「当时尚未被取代」的卡里取。
   */
  async asOf(
    subjectId: SubjectId,
    at: Date,
  ): Promise<{ subject: Subject; card: FactCard } | NoRecord> {
    const subject = await this.store.getSubject(subjectId);
    if (!subject) {
      this.recordNoRecord(subjectId, 'NO_SUBJECT');
      return { kind: 'NO_RECORD', reason: 'NO_SUBJECT', subjectId, lastKnownObservedAt: null };
    }
    const known = await this.store.asOf({ subjectId, asOf: at });
    const latest = [...known]
      .filter((c) => c.supersededBy === null)
      .sort(
        (a, b) =>
          b.observedAt.getTime() - a.observedAt.getTime() ||
          b.recordedAt.getTime() - a.recordedAt.getTime(),
      )[0];
    if (!latest) {
      this.recordNoRecord(subjectId, 'NO_CARDS');
      return { kind: 'NO_RECORD', reason: 'NO_CARDS', subjectId, lastKnownObservedAt: null };
    }
    return { subject, card: latest };
  }

  /**
   * 派生态读取入口（T-100 / T-201 / T-108）。
   *
   * 展示约束：返回值强制携带 `derived: true` 标记 ——
   * 前台不得把派生态（渠道健康、代表坐标等）与实测数据同等呈现。
   * 该标记是类型层常量，调用方无法在不撒谎的情况下抹掉。
   *
   * 未配置 DerivedStore 或查无结果时返回 NO_RECORD（铁律 8），不得回退到其他来源。
   */
  async derived<K extends DerivedKind, V>(
    kind: K,
    subjectId: SubjectId,
  ): Promise<DerivedResult<K, V> | NoRecord> {
    if (!this.derivedStore) {
      this.recordNoRecord(subjectId, 'NO_CARDS');
      return { kind: 'NO_RECORD', reason: 'NO_CARDS', subjectId, lastKnownObservedAt: null };
    }
    const state = await this.derivedStore.get<K, V>(kind, subjectId);
    if (!state) {
      this.recordNoRecord(subjectId, 'NO_CARDS');
      return { kind: 'NO_RECORD', reason: 'NO_CARDS', subjectId, lastKnownObservedAt: null };
    }
    return { derived: true, state };
  }
}

/** 派生态查询结果。derived: true 是展示约束的类型层落点（T-100）。 */
export interface DerivedResult<K extends DerivedKind, V> {
  readonly derived: true;
  readonly state: DerivedState<K, V>;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** 序列中最大的采集缺口（天）。用于监控「连续无缺口 N 天」这类判据。 */
export function maxGapDays(cards: readonly FactCard[]): number | null {
  if (cards.length < 2) return null;
  const sorted = [...cards].sort((a, b) => a.observedAt.getTime() - b.observedAt.getTime());
  let max = 0;
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    if (!prev || !cur) continue;
    const gap = (cur.observedAt.getTime() - prev.observedAt.getTime()) / DAY_MS;
    if (gap > max) max = gap;
  }
  return max;
}

export function isNoRecord(r: unknown): r is NoRecord {
  return typeof r === 'object' && r !== null && (r as NoRecord).kind === 'NO_RECORD';
}
