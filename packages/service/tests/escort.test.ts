/**
 * EscortAssistant：四类现场支持的硬约束验证。
 * 硬约束 —— 不允许生成任何未经卡片支撑的数字或承诺。
 */

import { describe, expect, it } from 'vitest';
import {
  MemoryProductAnalytics,
  MemoryStore,
  isNoRecord,
  observeFresh,
  type ObserverId,
  type Subject,
} from '@xcrossify/core';

import {
  ChecklistTemplate,
  EscortAssistant,
  GENERIC_CHECKLIST,
  type Trip,
} from '../src/index.js';

const OBSERVER = 'obs-escort-01' as ObserverId;

async function seedPriceSubject(store: MemoryStore): Promise<Subject> {
  const subject = await store.ensureSubject({
    kind: 'PRICE_ITEM',
    canonical: 'price:sesame.black:yangon.bayinnaung:default',
    attrs: { kind: 'PRICE_ITEM', category: 'sesame.black', market: 'yangon.bayinnaung' },
  });
  await store.putCard({
    subjectId: subject.id,
    payload: {
      type: 'PRICE',
      data: { amount: 8500, currency: 'MMK', perAmount: 1, perUnit: 'viss', tradeLevel: 'WHOLESALE' },
    },
    provenance: observeFresh(),
    observedAt: new Date(2026, 7, 1, 10),
    observerId: OBSERVER,
    evidence: [{ kind: 'PHOTO', snapshotId: '0'.repeat(64) as never, caption: '价签' }],
  });
  await store.putCard({
    subjectId: subject.id,
    payload: {
      type: 'PRICE',
      data: { amount: 8700, currency: 'MMK', perAmount: 1, perUnit: 'viss', tradeLevel: 'WHOLESALE' },
    },
    provenance: observeFresh(),
    observedAt: new Date(2026, 7, 8, 10),
    observerId: OBSERVER,
    evidence: [{ kind: 'PHOTO', snapshotId: '1'.repeat(64) as never, caption: '价签' }],
  });
  return subject;
}

describe('answerTerm —— 精确匹配（铁律 7）+ 查不到即无记录（铁律 8）', () => {
  it('canonical 精确命中 → 返回 Subject 与卡片引用', async () => {
    const store = new MemoryStore();
    const subject = await seedPriceSubject(store);
    const assistant = new EscortAssistant(store);

    const ans = await assistant.answerTerm('price:sesame.black:yangon.bayinnaung:default');
    expect(ans.kind).toBe('OK');
    if (ans.kind !== 'OK') return;
    expect(ans.value.subject.id).toBe(subject.id);
    expect(ans.value.cards.length).toBeGreaterThan(0);
  });

  it('模糊/部分输入不命中 —— 宁缺毋滥', async () => {
    const store = new MemoryStore();
    await seedPriceSubject(store);
    const assistant = new EscortAssistant(store);

    const ans = await assistant.answerTerm('sesame.black');
    expect(isNoRecord(ans)).toBe(true);
  });

  it('查不到 → NO_RECORD + 埋 QUERY(hit=false)', async () => {
    const store = new MemoryStore();
    const analytics = new MemoryProductAnalytics();
    const assistant = new EscortAssistant(store, new ChecklistTemplate(), analytics);

    const ans = await assistant.answerTerm('不存在的术语xyz');
    expect(isNoRecord(ans)).toBe(true);

    const queries = analytics.byKind('QUERY');
    expect(queries).toHaveLength(1);
    expect(queries[0]?.hit).toBe(false);
    // P0-07 去标识：术语查询原文不进分析事件（原文只在 checklists/答复里）。
    expect(queries[0]).not.toHaveProperty('rawText');
  });

  it('巴士线路 Subject 查询标记 strongIntent=BUS（线索信号最强）', async () => {
    const store = new MemoryStore();
    const analytics = new MemoryProductAnalytics();
    await store.ensureSubject({
      kind: 'BUS_ROUTE',
      canonical: 'bus:yangon:mandalay:any',
      attrs: { kind: 'BUS_ROUTE', origin: 'yangon', destination: 'mandalay' },
    });
    const assistant = new EscortAssistant(store, new ChecklistTemplate(), analytics);

    const ans = await assistant.answerTerm('bus:yangon:mandalay:any');
    expect(ans.kind).toBe('OK');
    const queries = analytics.byKind('QUERY');
    expect(queries[0]?.strongIntent).toBe('BUS');
  });
});

describe('answerHistory —— 走 QueryLayer.series，数字必带 cardId', () => {
  it('返回全部历史点，每个点带卡片，cardIds 汇总可回溯', async () => {
    const store = new MemoryStore();
    const subject = await seedPriceSubject(store);
    const assistant = new EscortAssistant(store);

    const ans = await assistant.answerHistory(subject.id);
    expect(ans.kind).toBe('OK');
    if (ans.kind !== 'OK') return;
    expect(ans.value.points).toHaveLength(2);
    expect(ans.value.cardIds).toHaveLength(2);
    for (const p of ans.value.points) {
      expect(ans.value.cardIds).toContain(p.card.id);
      // 数字只在卡片里 —— 答案结构不含裸数字字段，引用必须经 card.id
      expect(p.card.payload.type).toBe('PRICE');
    }
  });

  it('无卡片 Subject → NO_RECORD（禁止推断填充）', async () => {
    const store = new MemoryStore();
    const subject = await store.ensureSubject({
      kind: 'PRICE_ITEM',
      canonical: 'price:rice:pakokku:default',
      attrs: { kind: 'PRICE_ITEM', category: 'rice', market: 'pakokku' },
    });
    const assistant = new EscortAssistant(store);

    const ans = await assistant.answerHistory(subject.id);
    expect(isNoRecord(ans)).toBe(true);
    if (isNoRecord(ans)) expect(ans.reason).toBe('NO_CARDS');
  });
});

describe('pendingQuestions —— 待问清单', () => {
  it('PRICE_ITEM 停点用品类模板，noData 停点问题前置', async () => {
    const store = new MemoryStore();
    const checklists = new ChecklistTemplate({
      'sesame.black': ['确认含油量等级', '询价 3 家以上'],
    });
    const withData = await seedPriceSubject(store);
    const noDataSubject = await store.ensureSubject({
      kind: 'PRICE_ITEM',
      canonical: 'price:sesame.white:mandalay:default',
      attrs: { kind: 'PRICE_ITEM', category: 'sesame.white', market: 'mandalay' },
    });

    const assistant = new EscortAssistant(store, checklists);
    const trip: Trip = {
      id: 't-pending',
      date: new Date(2026, 7, 10),
      stops: [
        { subjectId: withData.id, location: '仰光', purpose: '问价' },
        { subjectId: noDataSubject.id, location: '曼德勒', purpose: '问价' },
      ],
    };
    const questions = await assistant.pendingQuestions(trip);
    // noData（曼德勒，无卡片）排最前
    expect(questions[0]?.noData).toBe(true);
    expect(questions[0]?.location).toBe('曼德勒');
    // 有数据的停点用注册的品类模板
    const yangon = questions.filter((q) => q.location === '仰光');
    expect(yangon.some((q) => q.question.includes('确认含油量等级'))).toBe(true);
  });
});

describe('escalate —— 升级通道', () => {
  it('返回人工联系方式占位，不含任何系统生成的承诺', async () => {
    const store = new MemoryStore();
    const assistant = new EscortAssistant(store);
    const channel = assistant.escalate('t-1', '供应商临时改价需要谈判');
    expect(channel.reason).toContain('谈判');
    expect(channel.contactValue).toContain('TODO(decide)');
    expect(channel.note).toContain('人工');
  });
});

describe('ChecklistTemplate —— 品类模板', () => {
  it('未注册品类走通用模板并标注 isGeneric', () => {
    const t = new ChecklistTemplate({ 'sesame.black': ['确认含油量等级'] });
    const generic = t.getTemplate('teak.unknown');
    expect(generic.isGeneric).toBe(true);
    expect(generic.items).toEqual(GENERIC_CHECKLIST);

    const registered = t.getTemplate('sesame.black');
    expect(registered.isGeneric).toBe(false);
    expect(registered.items).toEqual(['确认含油量等级']);
  });
});
