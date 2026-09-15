/**
 * T-100 派生状态层。
 * 派生态 = 卡片的纯函数：可重算、覆盖写、永不作为事实来源。
 */

import { describe, expect, it } from 'vitest';
import {
  MemoryDerivedStore,
  MemoryStore,
  fingerprintOf,
  observeFresh,
  type DerivedState,
} from '../src/index.js';
import { unsafeObserverId, unsafeSnapshotId, unsafeSubjectId } from '../src/types/unsafe-brand.js';

describe('T-100 DerivedStore — 无历史语义', () => {
  it('接口不含任何历史查询方法（与 Store 的本质区别）', () => {
    const store = new MemoryDerivedStore();
    const anyStore = store as unknown as Record<string, unknown>;
    expect(anyStore['series']).toBeUndefined();
    expect(anyStore['asOf']).toBeUndefined();
    expect(anyStore['newest']).toBeUndefined();
  });

  it('put 为覆盖写：同一 (kind, subjectId) 永远只有一条记录', async () => {
    const store = new MemoryDerivedStore();
    const sid = unsafeSubjectId('m-1');
    const mk = (v: number): DerivedState<'CHANNEL_HEALTH', number> => ({
      kind: 'CHANNEL_HEALTH',
      subjectId: sid,
      value: v,
      inputFingerprint: fingerprintOf(['c1']),
      computedAt: new Date('2026-08-01T00:00:00Z'),
      computerVersion: 1,
    });
    await store.put(mk(1));
    await store.put(mk(2));
    expect(await store.listByKind('CHANNEL_HEALTH')).toHaveLength(1);
    expect((await store.get('CHANNEL_HEALTH', sid))?.value).toBe(2);
  });

  it('invalidate 后 get 返回 null，触发重算', async () => {
    const store = new MemoryDerivedStore();
    const sid = unsafeSubjectId('m-1');
    await store.put({
      kind: 'ANCHOR_QUALITY',
      subjectId: sid,
      value: { score: 3 },
      inputFingerprint: fingerprintOf(['c1']),
      computedAt: new Date('2026-08-01T00:00:00Z'),
      computerVersion: 1,
    });
    await store.invalidate('ANCHOR_QUALITY', 2); // 版本 1 < 2，清空
    expect(await store.get('ANCHOR_QUALITY', sid)).toBeNull();
    // 其他 kind 不受影响
    await store.put({
      kind: 'COMPLETENESS',
      subjectId: sid,
      value: 'FULL',
      inputFingerprint: fingerprintOf([]),
      computedAt: new Date('2026-08-01T00:00:00Z'),
      computerVersion: 1,
    });
    await store.invalidate('ANCHOR_QUALITY', 2);
    expect(await store.get('COMPLETENESS', sid)).not.toBeNull();
  });
});

describe('T-100 fingerprintOf — 输入指纹', () => {
  it('相同卡片集合产生相同指纹（顺序无关）', () => {
    expect(fingerprintOf(['c1', 'c2', 'c3'])).toBe(fingerprintOf(['c3', 'c1', 'c2']));
  });

  it('集合含重复 ID 与去重后等价（指纹针对集合而非序列）', () => {
    expect(fingerprintOf(['c1', 'c1', 'c2'])).toBe(fingerprintOf(['c2', 'c1']));
  });

  it('不同集合指纹不同', () => {
    expect(fingerprintOf(['c1'])).not.toBe(fingerprintOf(['c2']));
  });
});

describe('T-100 重建不变量 — 派生态是卡片的纯函数', () => {
  // 演示「清空全部派生态后，可由卡片完整重建，且结果一致」：
  // 用一个确定性的派生计算（各卡 amount 之和）跑 缓存命中 -> 清空 -> 重算 全流程。
  async function computeSum(store: MemoryStore, derived: MemoryDerivedStore, subjectId: ReturnType<typeof unsafeSubjectId>) {
    const cards = await store.series({ subjectId });
    const fp = fingerprintOf(cards.map((c) => c.id));
    const cached = await derived.get('COMPLETENESS', subjectId);
    if (cached && cached.inputFingerprint === fp) return cached.value;
    const sum = cards.reduce(
      (acc, c) => acc + (c.payload.type === 'PRICE' ? c.payload.data.amount : 0),
      0,
    );
    const state: DerivedState<'COMPLETENESS', number> = {
      kind: 'COMPLETENESS',
      subjectId,
      value: sum,
      inputFingerprint: fp,
      computedAt: new Date(),
      computerVersion: 1,
    };
    await derived.put(state);
    return sum;
  }

  it('清空派生态后重建结果与清空前一致', async () => {
    const store = new MemoryStore();
    const derived = new MemoryDerivedStore();
    const subject = await store.ensureSubject({
      kind: 'PRICE_ITEM',
      canonical: 'price:rice:yangon:A',
      attrs: { kind: 'PRICE_ITEM', category: 'rice', market: 'yangon', grade: 'A' },
    });
    const OBSERVER = unsafeObserverId('staff-001');
    for (const amount of [100, 200, 300]) {
      await store.putCard({
        subjectId: subject.id,
        payload: {
          type: 'PRICE',
          data: { amount, currency: 'MMK', perAmount: 1, perUnit: 'viss', tradeLevel: 'WHOLESALE' },
        },
        provenance: observeFresh(),
        observedAt: new Date(`2026-08-0${amount / 100}T00:00:00Z`),
        observerId: OBSERVER,
        evidence: [{ kind: 'PHOTO', snapshotId: unsafeSnapshotId(String(amount).repeat(64).slice(0, 64)) }],
      });
    }

    const before = await computeSum(store, derived, subject.id);
    expect(before).toBe(600);
    expect(await derived.listByKind('COMPLETENESS')).toHaveLength(1);

    derived.clear(); // 删掉全部派生态
    expect(await derived.listByKind('COMPLETENESS')).toHaveLength(0);

    const after = await computeSum(store, derived, subject.id);
    expect(after).toBe(before); // 从卡片重建，结果一致
  });
});
