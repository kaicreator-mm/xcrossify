/**
 * T-202 采集完整度判据 —— 激励从数量导向改为完整度导向。
 *
 * 验收清单：
 *   缺任一 REQUIRED_FOR_FULL 字段则不得判为 FULL；
 *   missing 列出的字段名与实际缺失一致。
 * 触及铁律：铁律 1（确定性判定）、铁律 8（不做推断填充）。
 */

import { describe, expect, it } from 'vitest';
import {
  MemoryStore,
  observeFresh,
  type FactCard,
  type FactCardDraft,
  type SupplierPayload,
} from '@xcrossify/core';
import {
  REQUIRED_FOR_FULL,
  scoreCompleteness,
  observerIdOf,
  type CompletenessTier,
} from '../src/index.js';

const OBSERVER = observerIdOf('staff-001');

async function makeMerchant() {
  const store = new MemoryStore();
  const subject = await store.ensureSubject({
    kind: 'MERCHANT',
    canonical: 'merchant:completeness-01',
    attrs: { kind: 'MERCHANT', township: 'kyauktada', categories: ['tea'] },
  });
  return { store, subject };
}

function fullSupplierData(): SupplierPayload {
  return {
    name: '瑞光茶铺',
    channels: [
      { type: 'VIBER', handle: '09-777-1234', isPrimary: true, responsiveness: 'UNKNOWN' },
    ],
    businessStatus: 'ACTIVE',
    licenseSeen: false,
    structuredAddress: {
      buildingNo: '12',
      street: 'Bo Gyoke Street',
      ward: 'Ward 1',
      township: 'Kyauktada',
    },
    openingHours: '06:00-18:00',
    priceRange: '1500-3000 MMK',
  };
}

function supplierDraft(data: SupplierPayload): FactCardDraft {
  return {
    subjectId: 'placeholder' as never,
    payload: { type: 'SUPPLIER', data },
    provenance: observeFresh(),
    observedAt: new Date('2026-08-01T06:00:00Z'),
    observerId: OBSERVER,
    evidence: [{ kind: 'PHOTO', snapshotId: 'ab'.repeat(32) as never }],
  };
}

async function putSupplier(data: SupplierPayload): Promise<{ card: FactCard }> {
  const { store, subject } = await makeMerchant();
  const card = await store.putCard({ ...supplierDraft(data), subjectId: subject.id });
  return { card };
}

/** 按 REQUIRED_FOR_FULL 中的字段名构造缺该字段的 payload。 */
function omitField(field: string): SupplierPayload {
  const d = { ...fullSupplierData(), structuredAddress: { ...fullSupplierData().structuredAddress! } };
  switch (field) {
    case 'name':
      return { ...d, name: '' };
    case 'address.street':
      return { ...d, structuredAddress: { ...d.structuredAddress!, street: null } };
    case 'address.ward':
      return { ...d, structuredAddress: { ...d.structuredAddress!, ward: null } };
    case 'address.township':
      return { ...d, structuredAddress: { ...d.structuredAddress!, township: null } };
    case 'channels':
      return { ...d, channels: [] };
    case 'openingHours':
      return { ...d, openingHours: undefined as unknown as string };
    case 'priceRange':
      return { ...d, priceRange: undefined as unknown as string };
    default:
      return d;
  }
}

describe('T-202 scoreCompleteness — FULL 档', () => {
  it('全字段齐备判为 FULL：missing 为空，ratio=1', async () => {
    const { store, subject } = await makeMerchant();
    const card = await store.putCard({ ...supplierDraft(fullSupplierData()), subjectId: subject.id });
    const s = scoreCompleteness(card, subject);
    expect(s.tier).toBe('FULL');
    expect(s.missing).toEqual([]);
    expect(s.filledFields).toBe(REQUIRED_FOR_FULL.length);
    expect(s.totalFields).toBe(REQUIRED_FOR_FULL.length);
    expect(s.ratio).toBe(1);
    expect(s.subjectId).toBe(subject.id);
  });

  it('buildingNo 缺失不影响 FULL（缅甸大量地址无门牌号，强求会诱导编造）', async () => {
    const data = {
      ...fullSupplierData(),
      structuredAddress: { ...fullSupplierData().structuredAddress!, buildingNo: null },
    };
    const { card } = await putSupplier(data);
    const { subject } = await makeMerchant();
    expect(scoreCompleteness(card, subject).tier).toBe('FULL');
  });
});

describe('T-202 scoreCompleteness — 缺任一必选字段不得 FULL', () => {
  const omittable = REQUIRED_FOR_FULL.filter((f) => f !== 'verifiedAt');

  for (const field of omittable) {
    it(`缺 ${field} → 非 FULL，且 missing 精确列出该字段`, async () => {
      const { card } = await putSupplier(omitField(field));
      const { subject } = await makeMerchant();
      const s = scoreCompleteness(card, subject);
      expect(s.tier).not.toBe('FULL');
      expect(s.missing).toContain(field);
    });
  }

  it('verifiedAt 由 FactCard.observedAt 类型层保证，恒已填充', async () => {
    const { card } = await putSupplier(fullSupplierData());
    const { subject } = await makeMerchant();
    expect(scoreCompleteness(card, subject).missing).not.toContain('verifiedAt');
  });

  it('空白字符串视同缺失（禁止推断填充，铁律 8）', async () => {
    const { card } = await putSupplier({ ...fullSupplierData(), name: '   ' });
    const { subject } = await makeMerchant();
    const s = scoreCompleteness(card, subject);
    expect(s.missing).toContain('name');
    expect(s.tier).not.toBe('FULL');
  });
});

describe('T-202 scoreCompleteness — 分档边界', () => {
  it('缺 4/8（ratio=0.5）→ PARTIAL', async () => {
    // 缺失：address.street / address.ward / openingHours / priceRange
    const data: SupplierPayload = {
      name: '瑞光茶铺',
      channels: [
        { type: 'VIBER', handle: '09-777-1234', isPrimary: true, responsiveness: 'UNKNOWN' },
      ],
      businessStatus: 'ACTIVE',
      licenseSeen: false,
      structuredAddress: { buildingNo: null, street: null, ward: null, township: 'Kyauktada' },
    };
    const { card } = await putSupplier(data);
    const { subject } = await makeMerchant();
    const s = scoreCompleteness(card, subject);
    expect(s.missing).toEqual(['address.street', 'address.ward', 'openingHours', 'priceRange']);
    expect(s.filledFields).toBe(4);
    expect(s.ratio).toBe(0.5);
    expect(s.tier).toBe('PARTIAL');
  });

  it('缺 5/8（ratio<0.5）→ STUB', async () => {
    const data: SupplierPayload = {
      name: '只有名字的铺子',
      channels: [],
      businessStatus: 'UNKNOWN',
      licenseSeen: false,
    };
    const { card } = await putSupplier(data);
    const { subject } = await makeMerchant();
    const s = scoreCompleteness(card, subject);
    expect(s.filledFields).toBe(2); // name + verifiedAt
    expect(s.ratio).toBeLessThan(0.5);
    expect(s.tier).toBe('STUB');
  });

  it('非 SUPPLIER 卡片优雅降级为 STUB（不误判、不抛错）', async () => {
    const store = new MemoryStore();
    const subject = await store.ensureSubject({
      kind: 'PRICE_ITEM',
      canonical: 'price:tea.green:yangon.bayinnaung:A',
      attrs: {
        kind: 'PRICE_ITEM',
        category: 'tea.green',
        market: 'yangon.bayinnaung',
        grade: 'A',
      },
    });
    const card = await store.putCard({
      subjectId: subject.id,
      payload: {
        type: 'PRICE',
        data: {
          amount: 3000,
          currency: 'MMK',
          perAmount: 1,
          perUnit: 'viss',
          tradeLevel: 'WHOLESALE',
        },
      },
      provenance: observeFresh(),
      observedAt: new Date('2026-08-01T06:00:00Z'),
      observerId: OBSERVER,
      evidence: [{ kind: 'PHOTO', snapshotId: 'ab'.repeat(32) as never }],
    });
    const s = scoreCompleteness(card, subject);
    expect(s.tier).toBe('STUB');
    expect(s.filledFields).toBe(0);
    expect([...s.missing].sort()).toEqual([...REQUIRED_FOR_FULL].sort());
  });

  it('确定性：同一卡片连续打分结果一致', async () => {
    const { card } = await putSupplier(omitField('channels'));
    const { subject } = await makeMerchant();
    const first = JSON.stringify(scoreCompleteness(card, subject));
    for (let i = 0; i < 20; i += 1) {
      expect(JSON.stringify(scoreCompleteness(card, subject))).toBe(first);
    }
  });
});

// 类型层确认：tier 值域受控
const _tierCheck: readonly CompletenessTier[] = ['FULL', 'PARTIAL', 'STUB'];
void _tierCheck;
