/**
 * T-105 地址卡 —— 把手机递给出租车司机的卡片。
 * 铁律 8：缺 street/township 返回 null，宁可无卡不给错卡。
 * 离线保证：buildAddressCard 为同步函数（编译期保证无网络依赖）。
 */

import { describe, expect, it } from 'vitest';
import {
  ASSIST_PHRASE_MY,
  MemoryStore,
  buildAddressCard,
  observeFresh,
  type FactCard,
  type MerchantAddress,
} from '../src/index.js';
import { unsafeObserverId, unsafeSnapshotId } from '../src/types/unsafe-brand.js';

const NOW = new Date('2026-08-15T00:00:00Z');

async function setupSupplierCard(structuredAddress: MerchantAddress | null): Promise<{
  card: FactCard;
  subject: NonNullable<Awaited<ReturnType<MemoryStore['getSubject']>>>;
}> {
  const store = new MemoryStore();
  const subject = await store.ensureSubject({
    kind: 'MERCHANT',
    canonical: '茶铺老板',
    attrs: { kind: 'MERCHANT', township: 'yangon', categories: ['tea'] },
  });
  const card = await store.putCard({
    subjectId: subject.id,
    payload: {
      type: 'SUPPLIER',
      data: {
        name: 'လက်ဖက်ရည်ဆိုင်',
        channels: [{ type: 'VIBER', handle: '+95-9-1', isPrimary: true, responsiveness: 'SAME_DAY' }],
        businessStatus: 'ACTIVE',
        licenseSeen: false,
        ...(structuredAddress ? { structuredAddress } : {}),
      },
    },
    provenance: observeFresh(),
    observedAt: new Date('2026-08-05T00:00:00Z'), // NOW 前 10 天 → 本月核实
    observerId: unsafeObserverId('staff-001'),
    evidence: [{ kind: 'PHOTO', snapshotId: unsafeSnapshotId('0'.repeat(64)) }],
  });
  return { card, subject };
}

const FULL_ADDRESS: MerchantAddress = {
  buildingNo: '12',
  street: 'Bo Gyoke Aung San Road',
  ward: 'Ward 3',
  township: 'Kyauktada',
};

describe('T-105 buildAddressCard — 生成', () => {
  it('完整地址生成四段卡片，verifiedAtLabel 为「本月核实」', async () => {
    const { card, subject } = await setupSupplierCard(FULL_ADDRESS);
    const out = buildAddressCard({ card, subject, anchorLandmark: null, now: NOW });
    expect(out).not.toBeNull();
    expect(out).toMatchObject({
      buildingNo: '12',
      street: 'Bo Gyoke Aung San Road',
      ward: 'Ward 3',
      township: 'Kyauktada',
      landmarkMy: null,
      landmarkZh: null,
      nameZh: '茶铺老板',
      verifiedAtLabel: '本月核实',
    });
  });

  it('无锚点时 landmarkMy 为 null，卡片仍可生成', async () => {
    const { card, subject } = await setupSupplierCard(FULL_ADDRESS);
    const withoutAnchor = buildAddressCard({ card, subject, anchorLandmark: null, now: NOW });
    expect(withoutAnchor!.landmarkMy).toBeNull();
    expect(withoutAnchor!.street).toBe('Bo Gyoke Aung San Road');
  });

  it('有锚点地标时透传缅文/中文', async () => {
    const { card, subject } = await setupSupplierCard(FULL_ADDRESS);
    const out = buildAddressCard({
      card,
      subject,
      anchorLandmark: { my: 'ဘဏ်လေး', zh: '小额信贷点' },
      now: NOW,
    });
    expect(out!.landmarkMy).toBe('ဘဏ်လေး');
    expect(out!.landmarkZh).toBe('小额信贷点');
  });

  it('ward 缺失时为空串（非硬性门槛），buildingNo 缺失为 null', async () => {
    const { card, subject } = await setupSupplierCard({
      buildingNo: null,
      street: 'Anawrahta Road',
      ward: null,
      township: 'Kyauktada',
    });
    const out = buildAddressCard({ card, subject, anchorLandmark: null, now: NOW });
    expect(out!.ward).toBe('');
    expect(out!.buildingNo).toBeNull();
  });
});

describe('T-105 buildAddressCard — 铁律 8：不完整即无卡', () => {
  it('缺 street 返回 null', async () => {
    const { card, subject } = await setupSupplierCard({ ...FULL_ADDRESS, street: null });
    expect(buildAddressCard({ card, subject, anchorLandmark: null, now: NOW })).toBeNull();
  });

  it('缺 township 返回 null', async () => {
    const { card, subject } = await setupSupplierCard({ ...FULL_ADDRESS, township: null });
    expect(buildAddressCard({ card, subject, anchorLandmark: null, now: NOW })).toBeNull();
  });

  it('无结构化地址（历史卡片）返回 null，不做解析猜测', async () => {
    const { card, subject } = await setupSupplierCard(null);
    expect(buildAddressCard({ card, subject, anchorLandmark: null, now: NOW })).toBeNull();
  });

  it('非 SUPPLIER 卡片返回 null', async () => {
    const store = new MemoryStore();
    const subject = await store.ensureSubject({
      kind: 'PRICE_ITEM',
      canonical: 'price:rice:yangon:A',
      attrs: { kind: 'PRICE_ITEM', category: 'rice', market: 'yangon', grade: 'A' },
    });
    const card = await store.putCard({
      subjectId: subject.id,
      payload: {
        type: 'PRICE',
        data: { amount: 3200, currency: 'MMK', perAmount: 1, perUnit: 'viss', tradeLevel: 'RETAIL' },
      },
      provenance: observeFresh(),
      observedAt: NOW,
      observerId: unsafeObserverId('staff-001'),
      evidence: [{ kind: 'PHOTO', snapshotId: unsafeSnapshotId('1'.repeat(64)) }],
    });
    expect(buildAddressCard({ card, subject, anchorLandmark: null, now: NOW })).toBeNull();
  });
});

describe('T-105 约束 — 同步与 assistPhrase', () => {
  it('buildAddressCard 为同步函数（返回值不是 Promise）', async () => {
    const { card, subject } = await setupSupplierCard(FULL_ADDRESS);
    const out = buildAddressCard({ card, subject, anchorLandmark: null, now: NOW });
    expect(typeof buildAddressCard).toBe('function');
    expect(out).not.toBeInstanceOf(Promise);
  });

  it('ASSIST_PHRASE_MY 为 null 时输出不含 assistPhrase 字段', async () => {
    expect(ASSIST_PHRASE_MY).toBeNull(); // 母语者确认前保持 null（TODO(confirm-native)）
    const { card, subject } = await setupSupplierCard(FULL_ADDRESS);
    const out = buildAddressCard({ card, subject, anchorLandmark: null, now: NOW });
    expect(out).not.toBeNull();
    expect('assistPhrase' in out!).toBe(false);
  });
});
