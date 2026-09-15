/**
 * 线索归集 —— 各服务转出口的线索统一进这里。
 *
 * 意图信号分级见 leadStrength：长途巴士查询 / 翻译超纲 / 助手无记录
 * 为 STRONG，汇率历史 / 行情查询为 MEDIUM。
 *
 * 线索同时来自两个入口：
 *   1. 显式 record()（服务侧人工或前端按钮触发）—— 手里有原文，rawText 填实；
 *   2. ingestTelemetry() 消费产品分析事件 —— NO_RECORD 与 QUERY 事件
 *      按规则转成线索（strongIntent='BUS' 的查询直接进 STRONG）。
 * 埋点不补记就没了（CLAUDE.md §7），线索是埋点最直接的变现通道。
 *
 * P0-07 分流后本类只消费去标识产品分析通道（ProductAnalytics）：
 * 该通道结构上不含用户原文与稳定客户端身份，因此 ingestTelemetry 产出的
 * 线索 rawText 恒为 null —— 原文只在 MissLog（日粒度、无身份）与受限审计
 * 通道里，绝不从分析事件里回捞。
 */

import type { StampedAnalyticsEvent, SubjectId } from '@xcrossify/core';

// LeadSource 与 leadStrength 在 index.ts 定义（模块既有 API），此处复用。
import { leadStrength, type LeadSource } from './lead.js';

export type LeadStrength = 'STRONG' | 'MEDIUM' | 'WEAK';

export interface Lead {
  readonly source: LeadSource;
  readonly subjectId: SubjectId | null;
  /**
   * 用户原始输入 —— 未命中查询的原文是最有价值的需求信号。
   * null = 该线索来自去标识分析通道，原文不在该通道内（不是「原文为空」）。
   */
  readonly rawText: string | null;
  readonly at: Date;
  readonly strength: LeadStrength;
}

const STRENGTH_ORDER: Record<LeadStrength, number> = { STRONG: 0, MEDIUM: 1, WEAK: 2 };

export class LeadTracker {
  private readonly leads: Lead[] = [];

  /** 显式记录一条线索。 */
  record(input: {
    source: LeadSource;
    subjectId?: SubjectId | null;
    rawText: string | null;
    at?: Date;
  }): Lead {
    const lead: Lead = {
      source: input.source,
      subjectId: input.subjectId ?? null,
      rawText: input.rawText,
      at: input.at ?? new Date(),
      strength: leadStrength(input.source),
    };
    this.leads.push(lead);
    return lead;
  }

  /**
   * 消费产品分析事件生成线索：
   *   - QUERY 且 strongIntent='BUS' → BUS_QUERY（STRONG，长途巴士意图最强）；
   *   - QUERY 未命中且非巴士 → PRICE_QUERY（MEDIUM）；
   *   - NO_RECORD → ASSISTANT_NO_RECORD（STRONG）。
   * 命中的普通查询与翻译/浏览事件不产生线索 —— 没有意图信号就不打扰。
   *
   * rawText 一律 null：分析事件里没有原文的位置（P0-07），
   * 需要原文的场景走 MissLog / 受限审计通道，不从本方法取。
   */
  ingestTelemetry(events: readonly StampedAnalyticsEvent[]): readonly Lead[] {
    const created: Lead[] = [];
    for (const e of events) {
      if (e.kind === 'QUERY') {
        if (e.strongIntent === 'BUS') {
          created.push(
            this.record({
              source: 'BUS_QUERY',
              subjectId: (e.subjectId as SubjectId | null) ?? null,
              rawText: null,
              at: e.at,
            }),
          );
        } else if (!e.hit) {
          created.push(
            this.record({
              source: 'PRICE_QUERY',
              subjectId: (e.subjectId as SubjectId | null) ?? null,
              rawText: null,
              at: e.at,
            }),
          );
        }
      } else if (e.kind === 'NO_RECORD') {
        created.push(
          this.record({
            source: 'ASSISTANT_NO_RECORD',
            subjectId: (e.subjectId as SubjectId | null) ?? null,
            rawText: null,
            at: e.at,
          }),
        );
      }
    }
    return created;
  }

  /** 全部线索。 */
  all(): readonly Lead[] {
    return this.leads;
  }

  /**
   * 待跟进清单：STRONG > MEDIUM > WEAK，同级按时间倒序（新的优先）。
   */
  followUpList(): readonly Lead[] {
    return [...this.leads].sort(
      (a, b) => STRENGTH_ORDER[a.strength] - STRENGTH_ORDER[b.strength] || b.at.getTime() - a.at.getTime(),
    );
  }
}
