import { describe, expect, it } from 'vitest';
import { runPublishGate, slotFrom, type NumericSlot } from '../src/index.js';
import { unsafeCardId } from '../src/types/unsafe-brand.js';

const C1 = unsafeCardId('c1');
const C2 = unsafeCardId('c2');

function slot(key: string, rendered: string, cardId = C1): NumericSlot {
  return { key, rendered, cardId, fieldPath: 'payload.data.amount' };
}

describe('发布闸门 — 槽位边界（铁律 4 防绕过）', () => {
  it('槽位是正文数字的真子串时不得判通过：卡 1000 正文写 10000', () => {
    const r = runPublishGate({
      channel: 'WEB',
      title: 't',
      body: '黑芝麻批发价 10000 缅币。',
      slots: [slot('p', '1000')],
      citedCards: [C1],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const codes = r.failures.map((f) => f.code);
      // 10000 未被精确命中 → 槽位缺失 + 残余数字未溯源，双拦截
      expect(codes).toContain('SLOT_NOT_IN_BODY');
      expect(codes).toContain('UNSOURCED_NUMBER');
    }
  });

  it('两个槽位互为子串时先挖长值：85 与 8500 各自精确命中', () => {
    const r = runPublishGate({
      channel: 'WEB',
      title: 't',
      body: '水分 85 克，价格 8500 缅币。',
      slots: [slot('moisture', '85', C2), slot('price', '8500')],
      citedCards: [C1, C2],
    });
    expect(r.ok).toBe(true);
  });

  it('千分位渲染值整体登记后不再被残余扫描误拦', () => {
    const r = runPublishGate({
      channel: 'WEB',
      title: 't',
      body: '黑芝麻价格 8,500 缅币。',
      slots: [slot('p', '8,500')],
      citedCards: [C1],
    });
    expect(r.ok).toBe(true);
  });

  it('千分位未登记数字仍被拦截', () => {
    const r = runPublishGate({
      channel: 'WEB',
      title: 't',
      body: '黑芝麻价格 8,500 缅币。',
      slots: [],
      citedCards: [],
    });
    expect(r.ok).toBe(false);
  });
});

describe('发布闸门 — 日期合法性（铁律 4 防绕过）', () => {
  it('非法 ISO 日期 2026-13-45 中的数字不得豁免溯源', () => {
    const r = runPublishGate({
      channel: 'WEB',
      title: 't',
      body: '合同签订于 2026-13-45 前后。',
      slots: [],
      citedCards: [],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const v = r.failures.find((f) => f.code === 'UNSOURCED_NUMBER');
      expect(v && 'value' in v ? v.value : '').toBe('2026');
    }
  });

  it('非法中文日期 2026年13月 不豁免', () => {
    const r = runPublishGate({
      channel: 'WEB',
      title: 't',
      body: '预计 2026年13月 调价。',
      slots: [],
      citedCards: [],
    });
    expect(r.ok).toBe(false);
  });

  it('合法日期仍正常豁免', () => {
    const r = runPublishGate({
      channel: 'WEB',
      title: 't',
      body: '2026-03-01 与 2026年3月1日 均为合法日期，价格 8500。',
      slots: [slot('p', '8500')],
      citedCards: [C1],
    });
    expect(r.ok).toBe(true);
  });
});

describe('发布闸门 — 数字 token 边界', () => {
  it('尾部标点不计入 token：8500. 与已登记槽位 8500 匹配', () => {
    const r = runPublishGate({
      channel: 'WEB',
      title: 't',
      body: '批发价 8500.',
      slots: [slot('p', '8500')],
      citedCards: [C1],
    });
    expect(r.ok).toBe(true);
  });

  it('百分比 12.5% 未登记时整体拦截', () => {
    const r = runPublishGate({
      channel: 'WEB',
      title: 't',
      body: '关税上调 12.5%。',
      slots: [],
      citedCards: [],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const v = r.failures.find((f) => f.code === 'UNSOURCED_NUMBER');
      expect(v && 'value' in v ? v.value : '').toBe('12.5%');
    }
  });

  it('slotFrom 产出的槽位可直接过闸', () => {
    const fakeCard = { id: C1 } as Parameters<typeof slotFrom>[0];
    const s = slotFrom(fakeCard, 'p', 'payload.data.amount', '8500');
    const r = runPublishGate({
      channel: 'WECHAT_MP',
      title: 't',
      body: '价格 8500 缅币。',
      slots: [s],
      citedCards: [s.cardId],
    });
    expect(r.ok).toBe(true);
  });
});
