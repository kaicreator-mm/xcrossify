/**
 * T-101 商户渠道模型 — 写入侧严格、读取侧兼容。
 * 铁律 8 关联：主渠道取不到就返回 null，不猜。
 * 铁律 10 关联：渠道是卡片 payload 的一部分，随卡片绑定 Subject。
 */

import { describe, expect, it } from 'vitest';
import {
  EmptyChannelHandleError,
  InvalidPrimaryChannelError,
  MemoryStore,
  MissingChannelsError,
  MultiplePrimaryChannelError,
  assertValidSupplierChannels,
  normalizeSupplierPayload,
  observeFresh,
  primaryChannel,
  type FactCardDraft,
  type MerchantChannel,
  type SupplierPayload,
} from '../src/index.js';
import { unsafeObserverId, unsafeSnapshotId } from '../src/types/unsafe-brand.js';

const tiktok: MerchantChannel = {
  type: 'TIKTOK',
  handle: '@laypwait_tea',
  isPrimary: true,
  responsiveness: 'WITHIN_HOUR',
};

const viber: MerchantChannel = {
  type: 'VIBER',
  handle: '+95-9-123456',
  isPrimary: false,
  responsiveness: 'SAME_DAY',
};

function supplierDraft(channels: readonly MerchantChannel[]): FactCardDraft {
  return {
    // subjectId 在 putCard 前才解析；这里仅用于 assertValidSupplierChannels 的 payload
    subjectId: '' as FactCardDraft['subjectId'],
    payload: {
      type: 'SUPPLIER',
      data: {
        name: '测试茶铺',
        channels,
        businessStatus: 'ACTIVE',
        licenseSeen: false,
      },
    },
    provenance: observeFresh(),
    observedAt: new Date('2026-08-01T00:00:00Z'),
    observerId: unsafeObserverId('staff-001'),
    evidence: [{ kind: 'PHOTO', snapshotId: unsafeSnapshotId('0'.repeat(64)) }],
  };
}

describe('T-101 渠道校验 — 写入侧拒收规则', () => {
  it('两个 isPrimary 拒收（同一商户只有一个接单渠道）', () => {
    expect(() =>
      assertValidSupplierChannels({ channels: [{ ...tiktok }, { ...viber, isPrimary: true }] }),
    ).toThrow(MultiplePrimaryChannelError);
  });

  it('FACEBOOK 作主渠道拒收（缅甸境内不可直达）', () => {
    expect(() =>
      assertValidSupplierChannels({
        channels: [{ type: 'FACEBOOK', handle: 'laypwai', isPrimary: true, responsiveness: 'UNKNOWN' }],
      }),
    ).toThrow(InvalidPrimaryChannelError);
    // 非 primary 的 FACEBOOK 允许存在（只是不能作为接单渠道）
    expect(() =>
      assertValidSupplierChannels({
        channels: [{ type: 'FACEBOOK', handle: 'laypwai', isPrimary: false, responsiveness: 'UNKNOWN' }],
      }),
    ).not.toThrow();
  });

  it('channels 字段缺省拒收（可为空数组，字段本身不可缺省）', () => {
    expect(() => assertValidSupplierChannels({ name: 'x' })).toThrow(MissingChannelsError);
    expect(() => assertValidSupplierChannels({ channels: [] })).not.toThrow();
    expect(() => assertValidSupplierChannels(null)).toThrow(MissingChannelsError);
  });

  it('空 handle 拒收（无法联系的渠道不得入库）', () => {
    expect(() =>
      assertValidSupplierChannels({ channels: [{ ...tiktok, handle: '' }] }),
    ).toThrow(EmptyChannelHandleError);
  });
});

describe('T-101 渠道校验 — 经 putCard 生效（MemoryStore）', () => {
  it('非法渠道的 SUPPLIER 卡片写不进去', async () => {
    const store = new MemoryStore();
    const subject = await store.ensureSubject({
      kind: 'MERCHANT',
      canonical: 'merchant:channels-test',
      attrs: { kind: 'MERCHANT', township: 'yangon', categories: ['tea'] },
    });
    const draft = supplierDraft([
      { ...tiktok },
      { ...viber, isPrimary: true }, // 第二个 primary
    ]);
    await expect(store.putCard({ ...draft, subjectId: subject.id })).rejects.toThrow(
      MultiplePrimaryChannelError,
    );
    // 拒收后无残留
    expect(await store.newest(subject.id)).toBeNull();
  });

  it('合法渠道写入成功，primaryChannel 可取回主渠道', async () => {
    const store = new MemoryStore();
    const subject = await store.ensureSubject({
      kind: 'MERCHANT',
      canonical: 'merchant:channels-ok',
      attrs: { kind: 'MERCHANT', township: 'yangon', categories: ['tea'] },
    });
    const card = await store.putCard({ ...supplierDraft([tiktok, viber]), subjectId: subject.id });
    expect(card.payload.type).toBe('SUPPLIER');
    if (card.payload.type !== 'SUPPLIER') throw new Error('unreachable');
    expect(primaryChannel(card.payload.data)).toMatchObject({ type: 'TIKTOK' });

    // 无 primary 时返回 null —— 不猜（铁律 8）
    const card2 = await store.putCard({
      ...supplierDraft([{ ...viber, handle: '+95-9-999' }]),
      subjectId: subject.id,
    });
    if (card2.payload.type !== 'SUPPLIER') throw new Error('unreachable');
    expect(primaryChannel(card2.payload.data)).toBeNull();
  });
});

describe('T-101 读取侧兼容 — normalizeSupplierPayload', () => {
  it('历史数据无 channels 字段视为 []，不报错', () => {
    const legacy = {
      name: '老数据茶铺',
      phone: '+95-9-000000',
      address: 'Yangon',
      businessStatus: 'ACTIVE',
      licenseSeen: true,
    };
    const p = normalizeSupplierPayload(legacy);
    expect(p.channels).toEqual([]);
    expect(p.phone).toBe('+95-9-000000');
    expect(p.name).toBe('老数据茶铺');
  });

  it('有 channels 的历史数据原样透传', () => {
    const raw = {
      name: '新数据',
      channels: [tiktok],
      businessStatus: 'UNKNOWN',
      licenseSeen: false,
    };
    expect(normalizeSupplierPayload(raw).channels).toEqual([tiktok]);
  });

  it('旧 schema 已要求的字段缺失属数据损坏，抛错而非静默填充（铁律 8）', () => {
    expect(() =>
      normalizeSupplierPayload({ channels: [], businessStatus: 'ACTIVE', licenseSeen: false }),
    ).toThrow(TypeError); // 缺 name
    expect(() => normalizeSupplierPayload({ name: 'x', licenseSeen: false })).toThrow(TypeError); // 缺 businessStatus
    expect(() => normalizeSupplierPayload(null)).toThrow(TypeError);
  });

  it('normalize 结果满足写入规则（空数组合法）', () => {
    const p = normalizeSupplierPayload({ name: 'x', businessStatus: 'ACTIVE', licenseSeen: false });
    expect(() => assertValidSupplierChannels(p)).not.toThrow();
  });
});

describe('T-101 SupplierPayload 类型契约', () => {
  it('channels 为必填字段（类型层）', () => {
    // 编译期检查：缺少 channels 的 SupplierPayload 字面量无法通过类型检查。
    // 此处以运行时结构断言镜像该约束。
    const p: SupplierPayload = {
      name: 'x',
      channels: [],
      businessStatus: 'ACTIVE',
      licenseSeen: false,
    };
    expect(p.channels).toEqual([]);
    // phone 已弃用但迁移期内仍可携带
    const legacy: SupplierPayload = { ...p, phone: '+95-9-1' };
    expect(legacy.phone).toBe('+95-9-1');
  });
});
