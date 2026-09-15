/**
 * 随行现场支持 —— 四类能力：术语 / 历史 / 待问清单 / 升级通道。
 *
 * 硬约束：不允许生成任何未经卡片支撑的数字或承诺。
 *   - 术语查询走 Subject 别名精确匹配（铁律 7），查不到返回 NoRecord（铁律 8）；
 *   - 历史查询走 QueryLayer.series，新鲜度判定全在查询层，此处不比较日期；
 *   - 每个答案携带来源卡片 ID 引用 —— 现场口头引用也必须能回溯到卡。
 */

import {
  QueryLayer,
  isNoRecord,
  type CardId,
  type NoRecord,
  type SeriesPoint,
  type Subject,
  type SubjectId,
  type Store,
  type SubjectKind,
  type ProductAnalytics,
  NullProductAnalytics,
} from '@xcrossify/core';

import { ChecklistTemplate } from './checklist.js';
import type { Trip, TripStop } from './trip-planner.js';

// ---------------------------------------------------------------------------
// 答案类型 —— 每个答案必须能回答「依据哪张卡」
// ---------------------------------------------------------------------------

export interface TermAnswer {
  readonly query: string;
  readonly subject: Subject;
  /** 支撑答案的卡片。术语命中不一定有卡（Subject 已归并但尚无采集）。 */
  readonly cards: readonly { readonly id: CardId }[];
}

export interface HistoryAnswer {
  readonly subject: Subject;
  readonly points: readonly SeriesPoint[];
  readonly cardIds: readonly CardId[];
  readonly gapDays: number | null;
}

export type Answer<T> = { readonly kind: 'OK'; readonly value: T } | NoRecord;

/** 待问清单项：到现场必须问清的事。 */
export interface PendingQuestion {
  readonly stopIndex: number;
  readonly location: string;
  readonly question: string;
  /** 该问题对应的 Subject（有锚定时便于回来补卡）。 */
  readonly subjectId: SubjectId | null;
  /** true = 该 Subject 系统内无任何卡片，属「从零采集」优先级最高。 */
  readonly noData: boolean;
}

/** 升级通道返回的人工联系方式占位。真实号码由运营配置注入。 */
export interface EscalationChannel {
  readonly reason: string;
  readonly contactLabel: string;
  readonly contactValue: string;
  readonly note: string;
}

// ---------------------------------------------------------------------------
// EscortAssistant
// ---------------------------------------------------------------------------

export class EscortAssistant {
  private readonly queryLayer: QueryLayer;

  constructor(
    private readonly store: Store,
    private readonly checklists: ChecklistTemplate = new ChecklistTemplate(),
    private readonly analytics: ProductAnalytics = new NullProductAnalytics(),
  ) {
    // 查询层自带无记录埋点；本类只补记命中/未命中的查询事件。
    this.queryLayer = new QueryLayer(store, undefined, analytics);
  }

  /**
   * 术语查询：按 canonical 与别名精确匹配（铁律 7，禁向量检索）。
   * 命中返回 Subject 及其最新卡引用；查不到返回 NoRecord 并埋点（铁律 8）。
   */
  async answerTerm(query: string): Promise<Answer<TermAnswer>> {
    const trimmed = query.trim();
    const subject = await this.findByName(trimmed);

    // P0-07：原文不进分析事件 —— 只记命中/未命中与内容维度。
    this.analytics.record({
      kind: 'QUERY',
      subjectId: subject?.id ?? null,
      hit: subject !== null,
      channel: 'SERVICE',
      strongIntent: subject?.kind === 'BUS_ROUTE' ? 'BUS' : null,
    });

    if (!subject) {
      return {
        kind: 'NO_RECORD',
        reason: 'NO_SUBJECT',
        subjectId: null,
        lastKnownObservedAt: null,
      };
    }
    const newest = await this.store.newest(subject.id);
    return {
      kind: 'OK',
      value: {
        query: trimmed,
        subject,
        cards: newest ? [{ id: newest.id }] : [],
      },
    };
  }

  /**
   * 历史查询：走 QueryLayer.series —— 历史永远完整，新鲜度由查询层判定。
   * 返回的每个 point 都带卡片；cardIds 汇总供回答时引用。
   */
  async answerHistory(
    subjectId: SubjectId,
    range: { from?: Date; to?: Date } = {},
  ): Promise<Answer<HistoryAnswer>> {
    const result = await this.queryLayer.series(subjectId, range);

    const subject = await this.store.getSubject(subjectId);
    this.analytics.record({
      kind: 'QUERY',
      subjectId,
      hit: !isNoRecord(result),
      channel: 'SERVICE',
      strongIntent: subject?.kind === 'BUS_ROUTE' ? 'BUS' : null,
    });

    if (isNoRecord(result)) return result;
    return {
      kind: 'OK',
      value: {
        subject: result.subject,
        points: result.points,
        cardIds: result.points.map((p) => p.card.id),
        gapDays: result.gapDays,
      },
    };
  }

  /**
   * 待问清单：由停点的品类模板 + 数据缺口组装。
   * 无卡片的停点（noData）问题排在最前 —— 从零采集优先级最高。
   */
  async pendingQuestions(trip: Trip): Promise<readonly PendingQuestion[]> {
    await this.resolveCategories(trip);
    const out: PendingQuestion[] = [];
    for (let i = 0; i < trip.stops.length; i += 1) {
      const stop = trip.stops[i];
      if (!stop) continue;
      const noData = stop.subjectId ? (await this.store.newest(stop.subjectId)) === null : false;
      for (const question of this.templateItems(stop)) {
        out.push({
          stopIndex: i,
          location: stop.location,
          question: `${stop.purpose}：${question}`,
          subjectId: stop.subjectId ?? null,
          noData,
        });
      }
    }
    // noData 停点的问题前置，其余保持行程顺序。
    return out.sort((a, b) => Number(b.noData) - Number(a.noData) || a.stopIndex - b.stopIndex);
  }

  /**
   * 升级通道：现场处理不了就升级给人。
   * 联系方式是运营配置占位 —— 本系统不持有真实号码的权威来源。
   */
  escalate(tripId: string, reason: string): EscalationChannel {
    this.analytics.record({
      kind: 'QUERY',
      subjectId: null,
      hit: true,
      channel: 'SERVICE',
      strongIntent: null,
    });
    return {
      reason,
      contactLabel: '履约协调人（占位）',
      contactValue: 'TODO(decide): 由运营配置注入真实联系方式',
      note: '随行助手只提供卡片支撑的事实；谈判、承诺、变更一律走人工升级。',
    };
  }

  // -- 内部 -----------------------------------------------------------------

  /** 精确匹配：canonical 全等（铁律 7，禁模糊/向量）。 */
  private async findByName(name: string): Promise<Subject | null> {
    // Store 只提供 kind+canonical 精确查找，逐 kind 探测均为全等比较。
    for (const kind of SUBJECT_KINDS) {
      const hit = await this.store.findSubject({ kind, canonical: name });
      if (hit) return hit;
    }
    // TODO(decide): 别名精确查询需要 Store 增加 listSubjects 或别名索引；
    // 在此之前别名命中走不到，宁缺毋滥，不引入模糊匹配。
    return null;
  }

  /** 停点对应的必问模板：PRICE_ITEM 停点按品类键取，其余按 purpose 键取。 */
  private templateItems(stop: TripStop): readonly string[] {
    return this.checklists.getTemplate(this.categoryKeyOf(stop)).items;
  }

  /**
   * 品类键：绑定 PRICE_ITEM Subject 的停点用其 category（如 'sesame.black'），
   * 其余停点用 purpose 作为模板键 —— 查不到自然落通用模板，无需特判。
   */
  private categoryKeyOf(stop: TripStop): string {
    return this.stopCategories.get(this.stopKey(stop)) ?? stop.purpose;
  }

  private readonly stopCategories = new Map<string, string>();

  private stopKey(stop: TripStop): string {
    return `${stop.subjectId ?? ''}|${stop.location}|${stop.purpose}`;
  }

  /**
   * 在 pendingQuestions 组装前解析各停点的品类键 —— category 存在
   * Subject.attrs 上，需要一次异步查询，缓存后供模板查找复用。
   */
  private async resolveCategories(trip: Trip): Promise<void> {
    for (const stop of trip.stops) {
      if (!stop?.subjectId) continue;
      const subject = await this.store.getSubject(stop.subjectId);
      if (subject?.attrs.kind === 'PRICE_ITEM') {
        this.stopCategories.set(this.stopKey(stop), subject.attrs.category);
      }
    }
  }
}

/** SubjectKind 全量列表的本地副本 —— 避免依赖 core 的内部常量形态变化。 */
const SUBJECT_KINDS: readonly SubjectKind[] = [
  'PRICE_ITEM',
  'RATE_PAIR',
  'FUEL_ITEM',
  'BULLION_ITEM',
  'BUS_ROUTE',
  'REGULATION_DOC',
  'MERCHANT',
  'EXCHANGE_POINT',
  'BORDER_GATE',
  'WEB_SOURCE',
];
