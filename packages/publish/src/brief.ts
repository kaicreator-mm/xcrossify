/**
 * DailyBriefComposer — 从 QueryLayer 取当前值，组装日更简报。
 *
 * 铁律 3  固定字段只取 QueryLayer.current 的命中结果，过期卡不进正文
 * 铁律 4  正文所有数字经 slotFrom 进槽位，组装完成后必须过 runPublishGate；
 *         ok=false 时返回失败明细，而不是带着未溯源数字发出去
 */

import {
  isNoRecord,
  runPublishGate,
  slotFrom,
  type CardId,
  type FactCard,
  type GateFailure,
  type NumericSlot,
  type PublishDraft,
  type QueryLayer,
} from '@xcrossify/core';
import { BRIEF_TEMPLATES, renderAmount, renderPriceLine, renderRateLine, renderTemplate } from './brief-template.js';
import type { BriefPlan } from './degrade.js';

/** 价格段输入：Subject 展示名 + 该 Subject 的候选卡。 */
export interface PriceSectionInput {
  readonly label: string;
  readonly cards: readonly FactCard[];
}

export interface ComposeInput {
  readonly channel: PublishDraft['channel'];
  readonly date: Date;
  /** 法规/风险动态标题（按可用性过滤后由调用方提供，最多进前三条）。 */
  readonly highlights: readonly string[];
  readonly prices: readonly PriceSectionInput[];
}

export type ComposeResult =
  | { readonly ok: true; readonly draft: PublishDraft }
  | { readonly ok: false; readonly failures: readonly GateFailure[]; readonly draft: PublishDraft };

export class DailyBriefComposer {
  constructor(private readonly query: QueryLayer) {}

  private async firstUsable(cards: readonly FactCard[], now: Date): Promise<FactCard | null> {
    for (const card of cards) {
      const r = await this.query.current(card.subjectId, { now });
      if (!isNoRecord(r) && r.card.id === card.id) return r.card;
    }
    return null;
  }

  /**
   * 组装并过闸。plan 必须来自 DegradeStrategy（已完成铁律 3 过滤）；
   * SKIP 由调用方在组装前拦截，这里不会再收到 tier === 'SKIP'。
   */
  async compose(plan: BriefPlan, input: ComposeInput): Promise<ComposeResult> {
    const now = input.date;
    const slots: NumericSlot[] = [];
    const cited: CardId[] = [];
    const lines: string[] = [];

    const cite = (card: FactCard): void => {
      if (!cited.includes(card.id)) cited.push(card.id);
    };

    // -- 固定字段：汇率 / 油价 / 金价 -------------------------------------
    if (plan.rate && plan.rate.payload.type === 'RATE') {
      const slot = slotFrom(
        plan.rate,
        'rate',
        'payload.data.rate',
        renderAmount(plan.rate.payload.data.rate),
      );
      slots.push(slot);
      cite(plan.rate);
      const channel = plan.rate.payload.data.channel === 'OFFICIAL' ? '官方' : '市场';
      // 渠道词是纯文案，不占槽位、不含数字。
      lines.push(renderRateLine(slot, channel));
    }
    if (plan.fuel && plan.fuel.payload.type === 'PRICE') {
      const slot = slotFrom(
        plan.fuel,
        'fuel',
        'payload.data.amount',
        renderAmount(plan.fuel.payload.data.amount),
      );
      slots.push(slot);
      cite(plan.fuel);
      lines.push(renderTemplate(BRIEF_TEMPLATES.fuelLine, [slot]).body);
    }
    if (plan.bullion && plan.bullion.payload.type === 'PRICE') {
      const slot = slotFrom(
        plan.bullion,
        'bullion',
        'payload.data.amount',
        renderAmount(plan.bullion.payload.data.amount),
      );
      slots.push(slot);
      cite(plan.bullion);
      lines.push(renderTemplate(BRIEF_TEMPLATES.bullionLine, [slot]).body);
    }

    // -- 价格段 -----------------------------------------------------------
    for (let i = 0; i < input.prices.length; i += 1) {
      const section = input.prices[i];
      if (!section) continue;
      const card = await this.firstUsable(section.cards, now);
      if (!card || card.payload.type !== 'PRICE') continue;
      const slot = slotFrom(
        card,
        `price_${i}`,
        'payload.data.amount',
        renderAmount(card.payload.data.amount),
      );
      slots.push(slot);
      cite(card);
      // label 是调用方给的纯文本展示名（不含数字），在槽位渲染后拼接。
      lines.push(renderPriceLine(section.label, slot));
    }

    // -- 动态 / 降级说明 ---------------------------------------------------
    const highlights = input.highlights.slice(0, 3);
    if (highlights.length > 0) {
      lines.push(...highlights);
    } else if (plan.tier === 'MINIMAL') {
      lines.push(BRIEF_TEMPLATES.calmNotice);
    }

    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    const draft: PublishDraft = {
      channel: input.channel,
      title: `缅甸行情日报 ${y}-${m}-${d}`,
      body: lines.join('\n'),
      slots,
      citedCards: cited,
    };

    const gate = runPublishGate(draft);
    if (!gate.ok) return { ok: false, failures: gate.failures, draft };
    return { ok: true, draft };
  }
}
