/**
 * TripReport：数字一律经 slotFrom + runPublishGate（铁律 4）。
 * LeadTracker：分级排序与产品分析事件消费（P0-07 后分析事件不含原文）。
 */

import { describe, expect, it } from 'vitest';
import {
  MemoryStore,
  observeFresh,
  runPublishGate,
  type ObserverId,
  type StampedAnalyticsEvent,
} from '@xcrossify/core';

import { LeadTracker, TripReport, leadStrength, type Trip } from '../src/index.js';

const OBSERVER = 'obs-escort-01' as ObserverId;

async function seedPrice(store: MemoryStore, amount = 8500) {
  const subject = await store.ensureSubject({
    kind: 'PRICE_ITEM',
    canonical: 'price:sesame.black:yangon.bayinnaung:default',
    attrs: { kind: 'PRICE_ITEM', category: 'sesame.black', market: 'yangon.bayinnaung' },
  });
  const card = await store.putCard({
    subjectId: subject.id,
    payload: {
      type: 'PRICE',
      data: { amount, currency: 'MMK', perAmount: 1, perUnit: 'viss', tradeLevel: 'WHOLESALE' },
    },
    provenance: observeFresh(),
    observedAt: new Date(2026, 7, 8, 10),
    observerId: OBSERVER,
    evidence: [{ kind: 'PHOTO', snapshotId: '0'.repeat(64) as never }],
  });
  return { subject, card };
}

describe('TripReport —— 数字过闸门（铁律 4）', () => {
  it('组装的报告通过 runPublishGate，正文数字全部有槽位溯源', async () => {
    const store = new MemoryStore();
    const { subject, card } = await seedPrice(store);
    const report = new TripReport(store);

    const trip: Trip = {
      id: 't-report',
      date: new Date(2026, 7, 9),
      stops: [{ subjectId: subject.id, location: '勃生堂市场', purpose: '问价' }],
    };
    const result = await report.build(trip, 'WEB', new Date(2026, 7, 9, 12));
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // 正文含价格数字，且该数字登记在槽位中、指向采集卡
    expect(result.draft.body).toContain('8500');
    expect(result.draft.slots[0]?.rendered).toBe('8500');
    expect(result.draft.slots[0]?.cardId).toBe(card.id);
    expect(result.draft.citedCards).toContain(card.id);
    // 独立再过一次闸门：结果必须可复现
    expect(runPublishGate(result.draft).ok).toBe(true);
  });

  it('无卡片的停点在报告中如实写「无记录」，不进槽位（铁律 8）', async () => {
    const store = new MemoryStore();
    const { subject } = await seedPrice(store);
    const empty = await store.ensureSubject({
      kind: 'PRICE_ITEM',
      canonical: 'price:rice:pakokku:default',
      attrs: { kind: 'PRICE_ITEM', category: 'rice', market: 'pakokku' },
    });
    const report = new TripReport(store);

    const trip: Trip = {
      id: 't-report-gap',
      date: new Date(2026, 7, 9),
      stops: [
        { subjectId: subject.id, location: '仰光', purpose: '问价' },
        { subjectId: empty.id, location: '勃固', purpose: '问米价' },
      ],
    };
    const result = await report.build(trip, 'WEB', new Date(2026, 7, 9, 12));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.draft.body).toContain('无记录');
    expect(result.noData).toHaveLength(1);
    expect(result.noData[0]?.subjectId).toBe(String(empty.id));
  });

  it('过期卡不得作为当前值进报告（铁律 3，判定在查询层）', async () => {
    const store = new MemoryStore();
    const subject = await store.ensureSubject({
      kind: 'PRICE_ITEM',
      canonical: 'price:sesame.black:yangon.bayinnaung:default',
      attrs: { kind: 'PRICE_ITEM', category: 'sesame.black', market: 'yangon.bayinnaung' },
    });
    // PRICE 新鲜期 30 天：2026-06-01 的卡到 2026-08-09 已超期
    await store.putCard({
      subjectId: subject.id,
      payload: {
        type: 'PRICE',
        data: { amount: 8500, currency: 'MMK', perAmount: 1, perUnit: 'viss', tradeLevel: 'WHOLESALE' },
      },
      provenance: observeFresh(),
      observedAt: new Date(2026, 5, 1, 10),
      observerId: OBSERVER,
      evidence: [{ kind: 'PHOTO', snapshotId: '0'.repeat(64) as never }],
    });
    const report = new TripReport(store);
    const trip: Trip = {
      id: 't-stale',
      date: new Date(2026, 7, 9),
      stops: [{ subjectId: subject.id, location: '仰光', purpose: '问价' }],
    };
    const result = await report.build(trip, 'WEB', new Date(2026, 7, 9, 12));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // 超期 → ALL_STALE → 报告写「无记录」而非引用过期数字
    expect(result.draft.body).not.toContain('8500');
    expect(result.draft.body).toContain('无记录');
    expect(result.noData[0]?.reason).toBe('ALL_STALE');
  });
});

describe('LeadTracker —— 分级与排序', () => {
  it('leadStrength 分级符合转出口表', () => {
    expect(leadStrength('BUS_QUERY')).toBe('STRONG');
    expect(leadStrength('TRANSLATION_OVERFLOW')).toBe('STRONG');
    expect(leadStrength('ASSISTANT_NO_RECORD')).toBe('STRONG');
    expect(leadStrength('RATE_HISTORY')).toBe('MEDIUM');
    expect(leadStrength('PRICE_QUERY')).toBe('MEDIUM');
  });

  it('待跟进清单按 STRONG > MEDIUM 排序，同级新的在前', () => {
    const tracker = new LeadTracker();
    tracker.record({ source: 'PRICE_QUERY', rawText: '米价多少', at: new Date(2026, 7, 9, 9) });
    tracker.record({ source: 'BUS_QUERY', rawText: '仰光到曼德勒大巴', at: new Date(2026, 7, 9, 8) });
    tracker.record({ source: 'RATE_HISTORY', rawText: '美元汇率历史', at: new Date(2026, 7, 9, 10) });

    const list = tracker.followUpList();
    expect(list.map((l) => l.strength)).toEqual(['STRONG', 'MEDIUM', 'MEDIUM']);
    // 同级 MEDIUM 中新的（10 点汇率）排在旧的（9 点米价）前
    expect(list[1]?.rawText).toBe('美元汇率历史');
    expect(list[2]?.rawText).toBe('米价多少');
  });

  it('消费产品分析事件：BUS 查询直接进 STRONG，NO_RECORD 进 STRONG，命中查询不产生线索', () => {
    const tracker = new LeadTracker();
    // P0-07 后分析事件结构上没有原文/身份位；线索只带内容维度与时间。
    const events: StampedAnalyticsEvent[] = [
      {
        kind: 'QUERY',
        subjectId: null,
        hit: false,
        channel: 'WEB',
        strongIntent: 'BUS',
        at: new Date(2026, 7, 9, 8),
      },
      {
        kind: 'QUERY',
        subjectId: null,
        hit: true,
        channel: 'WEB',
        strongIntent: null,
        at: new Date(2026, 7, 9, 9),
      },
      {
        kind: 'NO_RECORD',
        subjectId: null,
        reason: 'NO_SUBJECT',
        followUp: null,
        at: new Date(2026, 7, 9, 10),
      },
    ];
    const created = tracker.ingestTelemetry(events);
    expect(created).toHaveLength(2);
    expect(created[0]?.source).toBe('BUS_QUERY');
    expect(created[0]?.strength).toBe('STRONG');
    expect(created[1]?.source).toBe('ASSISTANT_NO_RECORD');
    expect(created[1]?.strength).toBe('STRONG');
    // 原文不在分析通道：telemetry 派生的线索 rawText 一律为 null（不回捞、不编造）。
    expect(created.every((l) => l.rawText === null)).toBe(true);
  });
});
