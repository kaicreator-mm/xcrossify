/**
 * T-103 新鲜度前台化 —— 文案分档 + observer 角色 + 查询层接入。
 * 诚实的模糊优于虚假的精确。
 * 铁律 8：NoRecord 不产生 ageLabel；未注册 observer 返回 UNKNOWN 不抛错。
 */

import { describe, expect, it } from 'vitest';
import {
  MemoryDerivedStore,
  MemoryObserverRegistry,
  MemoryStore,
  QueryLayer,
  ageLabelOf,
  isNoRecord,
  observeFresh,
} from '../src/index.js';
import { unsafeObserverId, unsafeSnapshotId } from '../src/types/unsafe-brand.js';

const NOW = new Date('2026-08-15T00:00:00Z');
const daysAgo = (n: number): Date => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000);

describe('T-103 ageLabelOf — 分档边界', () => {
  it('≤30 天 →「本月核实」（含 0 天与第 30 天）', () => {
    expect(ageLabelOf(NOW, NOW)).toBe('本月核实');
    expect(ageLabelOf(daysAgo(1), NOW)).toBe('本月核实');
    expect(ageLabelOf(daysAgo(30), NOW)).toBe('本月核实');
  });

  it('31 天 →「1 个月前核实」（30/31 边界）', () => {
    expect(ageLabelOf(daysAgo(31), NOW)).toBe('1 个月前核实');
  });

  it('31–90 天 →「N 个月前核实」，N = floor(days/30)', () => {
    expect(ageLabelOf(daysAgo(59), NOW)).toBe('1 个月前核实');
    expect(ageLabelOf(daysAgo(60), NOW)).toBe('2 个月前核实');
    expect(ageLabelOf(daysAgo(90), NOW)).toBe('3 个月前核实');
  });

  it('91 天 →「超过 3 个月未核实」（90/91 边界）', () => {
    expect(ageLabelOf(daysAgo(91), NOW)).toBe('超过 3 个月未核实');
    expect(ageLabelOf(daysAgo(180), NOW)).toBe('超过 3 个月未核实');
  });

  it('181 天 →「超过半年未核实，建议致电确认」（180/181 边界）', () => {
    expect(ageLabelOf(daysAgo(181), NOW)).toBe('超过半年未核实，建议致电确认');
    expect(ageLabelOf(daysAgo(400), NOW)).toBe('超过半年未核实，建议致电确认');
  });
});

describe('T-103 ObserverRegistry — 角色数据来源', () => {
  it('未注册的 observerId 返回 UNKNOWN 而非抛错', async () => {
    const registry = new MemoryObserverRegistry();
    await expect(registry.roleOf(unsafeObserverId('ghost'))).resolves.toBe('UNKNOWN');
    expect(await registry.get(unsafeObserverId('ghost'))).toBeNull();
  });

  it('注册后 roleOf 返回登记角色', async () => {
    const registry = new MemoryObserverRegistry();
    const id = unsafeObserverId('staff-001');
    registry.register({ id, role: 'STAFF', displayName: '仰光采集员', active: true });
    expect(await registry.roleOf(id)).toBe('STAFF');
    expect((await registry.get(id))?.displayName).toBe('仰光采集员');
  });
});

describe('T-103 QueryLayer — 新鲜度前台化', () => {
  async function setup(opts: { observedDaysAgo: number; registerObserver?: boolean }) {
    const store = new MemoryStore();
    const subject = await store.ensureSubject({
      kind: 'MERCHANT',
      canonical: 'merchant:fresh-front',
      attrs: { kind: 'MERCHANT', township: 'yangon', categories: ['tea'] },
    });
    const observerId = unsafeObserverId('staff-001');
    await store.putCard({
      subjectId: subject.id,
      payload: {
        type: 'SUPPLIER',
        data: { name: '茶铺', channels: [], businessStatus: 'ACTIVE', licenseSeen: false },
      },
      provenance: observeFresh(),
      observedAt: daysAgo(opts.observedDaysAgo),
      observerId,
      evidence: [{ kind: 'PHOTO', snapshotId: unsafeSnapshotId('0'.repeat(64)) }],
    });
    const observers = new MemoryObserverRegistry();
    if (opts.registerObserver) {
      observers.register({ id: observerId, role: 'STAFF', displayName: '仰光采集员', active: true });
    }
    const query = new QueryLayer(store, undefined, undefined, observers);
    return { query, subjectId: subject.id };
  }

  it('HIT 携带 verifiedAt / verifiedByRole / ageLabel', async () => {
    const { query, subjectId } = await setup({ observedDaysAgo: 10, registerObserver: true });
    const r = await query.current(subjectId, { now: NOW });
    if (r.kind !== 'HIT') throw new Error('expected HIT');
    expect(r.verifiedAt.getTime()).toBe(daysAgo(10).getTime());
    expect(r.verifiedByRole).toBe('STAFF');
    expect(r.ageLabel).toBe('本月核实');
  });

  it('未注册 observer 的 HIT 角色为 UNKNOWN，不抛错', async () => {
    const { query, subjectId } = await setup({ observedDaysAgo: 10, registerObserver: false });
    const r = await query.current(subjectId, { now: NOW });
    if (r.kind !== 'HIT') throw new Error('expected HIT');
    expect(r.verifiedByRole).toBe('UNKNOWN');
  });

  it('ageLabel 随核实时间分档', async () => {
    const { query, subjectId } = await setup({ observedDaysAgo: 45 });
    const r = await query.current(subjectId, { now: NOW });
    if (r.kind !== 'HIT') throw new Error('expected HIT');
    expect(r.ageLabel).toBe('1 个月前核实');
  });

  it('NoRecord 返回时不产生 ageLabel（无数据不得编造时间）', async () => {
    const store = new MemoryStore();
    const query = new QueryLayer(store);
    const r = await query.current(unsafeSubjectIdLike(store), { now: NOW });
    expect(isNoRecord(r)).toBe(true);
    expect('ageLabel' in r).toBe(false);
    expect('verifiedAt' in r).toBe(false);
  });

  // 用一个真实存在但无卡片的 Subject 触发 NO_CARDS
  async function unsafeSubjectIdLike(store: MemoryStore) {
    const s = await store.ensureSubject({
      kind: 'MERCHANT',
      canonical: 'merchant:no-cards',
      attrs: { kind: 'MERCHANT', township: 'yangon', categories: ['tea'] },
    });
    return s.id;
  }
});

describe('T-103 QueryLayer.derived — 派生态展示约束（T-100）', () => {
  it('返回值强制标注 derived: true', async () => {
    const store = new MemoryStore();
    const derived = new MemoryDerivedStore();
    const subject = await store.ensureSubject({
      kind: 'MERCHANT',
      canonical: 'merchant:derived-read',
      attrs: { kind: 'MERCHANT', township: 'yangon', categories: ['tea'] },
    });
    await derived.put({
      kind: 'CHANNEL_HEALTH',
      subjectId: subject.id,
      value: { byChannel: [] },
      inputFingerprint: 'fp',
      computedAt: NOW,
      computerVersion: 1,
    });
    const query = new QueryLayer(store, undefined, undefined, undefined, derived);
    const r = await query.derived('CHANNEL_HEALTH', subject.id);
    if (isNoRecord(r)) throw new Error('expected derived result');
    expect(r.derived).toBe(true);
    expect(r.state.kind).toBe('CHANNEL_HEALTH');
  });

  it('未配置 DerivedStore 或查无结果 → NO_RECORD（铁律 8）', async () => {
    const store = new MemoryStore();
    const subject = await store.ensureSubject({
      kind: 'MERCHANT',
      canonical: 'merchant:derived-miss',
      attrs: { kind: 'MERCHANT', township: 'yangon', categories: ['tea'] },
    });
    const withoutStore = new QueryLayer(store);
    expect(isNoRecord(await withoutStore.derived('CHANNEL_HEALTH', subject.id))).toBe(true);

    const withEmpty = new QueryLayer(store, undefined, undefined, undefined, new MemoryDerivedStore());
    expect(isNoRecord(await withEmpty.derived('CHANNEL_HEALTH', subject.id))).toBe(true);
  });
});
