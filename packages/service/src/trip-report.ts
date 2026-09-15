/**
 * 行程后报告 —— 从卡片自动组装。
 *
 * 铁律 4：报告中的数字一律经 slotFrom 建立槽位、runPublishGate 过闸门。
 * 组装器本身不产生任何数字文本；正文里的每个数字都必须能回溯到
 * 某张卡片的某个字段（fieldPath）。1-2 位序号类数字（停点计数）属
 * 闸门豁免区间，但不写在正文里 —— 结构比豁免更稳。
 * 铁律 3：取「当前值」只走 QueryLayer.current，过期卡由查询层排除，
 * 此处不做任何日期比较。
 */

import {
  QueryLayer,
  isNoRecord,
  runPublishGate,
  slotFrom,
  type CardId,
  type FactCard,
  type GateFailure,
  type NumericSlot,
  type PublishDraft,
  type Store,
  type Subject,
} from '@xcrossify/core';

import type { Trip } from './trip-planner.js';

// ---------------------------------------------------------------------------
// 槽位提取 —— 每种卡片类型到报告数字的白名单映射
// ---------------------------------------------------------------------------

interface ExtractedSlot {
  readonly key: string;
  readonly fieldPath: string;
  readonly rendered: string;
  /** 正文片段。槽位值前后的文字不得含未登记数字。 */
  readonly sentence: (rendered: string) => string;
  readonly card: FactCard;
  readonly subject: Subject;
}

/**
 * 从卡片提取报告槽位。只提取白名单字段 —— payload 里的其他数字
 * （如 note 里手写的内容）不进入报告，宁可少报也不报未经结构化的数。
 *
 * 返回空数组表示该卡没有可发布的数字字段。
 */
function extractSlots(card: FactCard, subject: Subject): readonly ExtractedSlot[] {
  const name = subject.canonical;
  switch (card.payload.type) {
    case 'PRICE': {
      const d = card.payload.data;
      const rendered = String(d.amount);
      return [
        {
          key: `price.${card.id}`,
          fieldPath: 'payload.data.amount',
          rendered,
          card,
          subject,
          sentence: (r) => `${name} 现场记录价为 ${r} ${d.currency}/${d.perUnit}`,
        },
      ];
    }
    case 'RATE': {
      const d = card.payload.data;
      const rendered = String(d.rate);
      return [
        {
          key: `rate.${card.id}`,
          fieldPath: 'payload.data.rate',
          rendered,
          card,
          subject,
          sentence: (r) =>
            `${name} 记录汇率为 ${r}（${d.channel === 'OFFICIAL' ? '官方' : '市场'}渠道）`,
        },
      ];
    }
    case 'TRANSPORT': {
      const d = card.payload.data;
      if (d.fareAmount === undefined) return [];
      const rendered = String(d.fareAmount);
      return [
        {
          key: `fare.${card.id}`,
          fieldPath: 'payload.data.fareAmount',
          rendered,
          card,
          subject,
          sentence: (r) => `${name}（${d.operator}）记录票价为 ${r} ${d.fareCurrency ?? 'MMK'}`,
        },
      ];
    }
    case 'LOGISTICS': {
      const d = card.payload.data;
      if (d.waitHours === undefined) return [];
      const rendered = String(d.waitHours);
      return [
        {
          key: `wait.${card.id}`,
          fieldPath: 'payload.data.waitHours',
          rendered,
          card,
          subject,
          sentence: (r) => `${name} 记录等待时长为 ${r} 小时`,
        },
      ];
    }
    default:
      // SUPPLIER / REGULATION / RISK：数字走各自的结构化路径，
      // 行程报告不提取，避免把法规条文里的数字错配到行情语境。
      return [];
  }
}

// ---------------------------------------------------------------------------
// 组装结果
// ---------------------------------------------------------------------------

export interface TripReportSuccess {
  readonly ok: true;
  readonly draft: PublishDraft;
  /** 行程涉及的 Subject 中查不到当前值的 —— 报告如实列出，不编数。 */
  readonly noData: readonly { readonly subjectId: string; readonly reason: string }[];
}

export interface TripReportRejected {
  readonly ok: false;
  readonly failures: readonly GateFailure[];
  readonly draft: PublishDraft;
}

export type TripReportResult = TripReportSuccess | TripReportRejected;

// ---------------------------------------------------------------------------
// TripReport
// ---------------------------------------------------------------------------

export class TripReport {
  private readonly queryLayer: QueryLayer;

  constructor(store: Store) {
    this.queryLayer = new QueryLayer(store);
  }

  /**
   * 组装行程报告草稿并过发布闸门。
   *
   * 流程：每个绑定 Subject 的停点 → QueryLayer.current 取当前值卡
   * → extractSlots 白名单提取数字 → slotFrom 登记槽位 → 拼装正文
   * → runPublishGate 全量扫描。闸门不过则原样返回失败明细，
   * 调用方不得绕过失败结果强行发布。
   */
  async build(
    trip: Trip,
    channel: PublishDraft['channel'],
    now: Date = new Date(),
  ): Promise<TripReportResult> {
    const slots: NumericSlot[] = [];
    const citedCards: CardId[] = [];
    const paragraphs: string[] = [];
    const noData: { subjectId: string; reason: string }[] = [];

    for (const stop of trip.stops) {
      if (!stop?.subjectId) continue;
      const current = await this.queryLayer.current(stop.subjectId, { now });
      if (isNoRecord(current)) {
        // 铁律 8：查不到就写「无记录」，报告里如实呈现数据缺口。
        noData.push({ subjectId: String(stop.subjectId), reason: current.reason });
        paragraphs.push(`${stop.purpose}（${stop.location}）：无记录。`);
        continue;
      }
      const extracted = extractSlots(current.card, current.subject);
      if (extracted.length === 0) {
        paragraphs.push(`${stop.purpose}（${current.subject.canonical}）：已采集，无数字槽位。`);
        citedCards.push(current.card.id);
        continue;
      }
      for (const slot of extracted) {
        slots.push(slotFrom(slot.card, slot.key, slot.fieldPath, slot.rendered));
        citedCards.push(slot.card.id);
        paragraphs.push(slot.sentence(slot.rendered));
      }
    }

    const dateText = trip.date.toISOString().slice(0, 10);
    const draft: PublishDraft = {
      channel,
      title: `行程报告 ${dateText}`,
      body: ['行程报告。', ...paragraphs, '以上数字均来自实地采集卡片，引用卡片见附注。'].join(
        '\n',
      ),
      slots,
      citedCards: [...new Set(citedCards)],
    };

    const gate = runPublishGate(draft);
    if (!gate.ok) return { ok: false, failures: gate.failures, draft };
    return { ok: true, draft, noData };
  }
}
