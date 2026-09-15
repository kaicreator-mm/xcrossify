/**
 * T-201 渠道健康检查 —— 健康是派生态，不是事实观察。
 * 铁律 1：判定是确定性函数。
 * 结构约束：不产生任何 FactCard（计算器只持有 DerivedStore）。
 */

import { describe, expect, it } from 'vitest';
import { MemoryDerivedStore, MemoryStore } from '@xcrossify/core';
import {
  CHANNEL_HEALTH_COMPUTER_VERSION,
  ChannelHealthComputer,
  STALE_THRESHOLD_DAYS,
  judgeHealth,
} from '../src/index.js';

const NOW = new Date('2026-08-15T00:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (n: number): Date => new Date(NOW.getTime() - n * DAY_MS);

async function makeSubjectId() {
  const store = new MemoryStore();
  const subject = await store.ensureSubject({
    kind: 'MERCHANT',
    canonical: 'merchant:health-test',
    attrs: { kind: 'MERCHANT', township: 'yangon', categories: ['tea'] },
  });
  return { store, subjectId: subject.id };
}

describe('T-201 judgeHealth — 判定规则（顺序即优先级）', () => {
  it('89 天 → OK，91 天 → STALE（阈值 90 天）', () => {
    expect(judgeHealth({ httpStatus: 200, lastPostAt: daysAgo(89), now: NOW })).toBe('OK');
    expect(judgeHealth({ httpStatus: 200, lastPostAt: daysAgo(91), now: NOW })).toBe('STALE');
    expect(STALE_THRESHOLD_DAYS).toBe(90);
    // 恰好 90 天不算过期（> 90 才 STALE）
    expect(judgeHealth({ httpStatus: 200, lastPostAt: daysAgo(90), now: NOW })).toBe('OK');
  });

  it('httpStatus 404 → UNREACHABLE，即便 lastPostAt 是昨天', () => {
    expect(judgeHealth({ httpStatus: 404, lastPostAt: daysAgo(1), now: NOW })).toBe('UNREACHABLE');
    expect(judgeHealth({ httpStatus: 500, lastPostAt: daysAgo(1), now: NOW })).toBe('UNREACHABLE');
  });

  it('httpStatus 为 null（未抓到）→ UNREACHABLE', () => {
    expect(judgeHealth({ httpStatus: null, lastPostAt: daysAgo(1), now: NOW })).toBe('UNREACHABLE');
  });

  it('lastPostAt 为 null 且可达 → OK（电话类/无发帖概念的渠道）', () => {
    expect(judgeHealth({ httpStatus: 200, lastPostAt: null, now: NOW })).toBe('OK');
  });
});

describe('T-201 ChannelHealthComputer — 派生态写入', () => {
  it('PHONE 类型返回 UNCHECKED（季度人工抽样，不做自动检查）', async () => {
    const { subjectId } = await makeSubjectId();
    const derived = new MemoryDerivedStore();
    const computer = new ChannelHealthComputer(derived);
    const state = await computer.evaluate({
      subjectId,
      channels: [{ type: 'PHONE', handle: '+95-9-123' }],
      probes: [],
      now: NOW,
    });
    expect(state.value.byChannel[0]).toMatchObject({ type: 'PHONE', verdict: 'UNCHECKED' });
  });

  it('探测结果按渠道判定，无探测的非电话渠道记 UNCHECKED', async () => {
    const { subjectId } = await makeSubjectId();
    const derived = new MemoryDerivedStore();
    const computer = new ChannelHealthComputer(derived);
    const state = await computer.evaluate({
      subjectId,
      channels: [
        { type: 'TIKTOK', handle: '@shop' },
        { type: 'VIBER', handle: '+95-9-1' },
      ],
      probes: [
        { type: 'TIKTOK', handle: '@shop', httpStatus: 200, lastPostAt: daysAgo(2) },
        // VIBER 本轮无探测
      ],
      now: NOW,
    });
    const byKey = new Map(state.value.byChannel.map((e) => [e.type, e]));
    expect(byKey.get('TIKTOK')!.verdict).toBe('OK');
    expect(byKey.get('TIKTOK')!.lastActiveAt!.getTime()).toBe(daysAgo(2).getTime());
    expect(byKey.get('VIBER')!.verdict).toBe('UNCHECKED');
    expect(state.computerVersion).toBe(CHANNEL_HEALTH_COMPUTER_VERSION);
  });

  it('同一渠道重复检查为覆盖写，派生态中只有一条记录', async () => {
    const { subjectId } = await makeSubjectId();
    const derived = new MemoryDerivedStore();
    const computer = new ChannelHealthComputer(derived);
    await computer.evaluate({
      subjectId,
      channels: [{ type: 'TIKTOK', handle: '@shop' }],
      probes: [{ type: 'TIKTOK', handle: '@shop', httpStatus: 200, lastPostAt: daysAgo(2) }],
      now: NOW,
    });
    await computer.evaluate({
      subjectId,
      channels: [{ type: 'TIKTOK', handle: '@shop' }],
      probes: [{ type: 'TIKTOK', handle: '@shop', httpStatus: 404, lastPostAt: null }],
      now: new Date(NOW.getTime() + DAY_MS),
    });
    const all = await derived.listByKind('CHANNEL_HEALTH');
    expect(all).toHaveLength(1); // 覆盖写：无历史
    expect(all[0]!.value.byChannel).toHaveLength(1);
    expect(all[0]!.value.byChannel[0]!.verdict).toBe('UNREACHABLE');
  });

  it('本轮未探测的渠道沿用上一轮结论（降权不删除）', async () => {
    const { subjectId } = await makeSubjectId();
    const derived = new MemoryDerivedStore();
    const computer = new ChannelHealthComputer(derived);
    await computer.evaluate({
      subjectId,
      channels: [
        { type: 'TIKTOK', handle: '@shop' },
        { type: 'TELEGRAM', handle: '@shop_mm' },
      ],
      probes: [
        { type: 'TIKTOK', handle: '@shop', httpStatus: 200, lastPostAt: daysAgo(2) },
        { type: 'TELEGRAM', handle: '@shop_mm', httpStatus: 200, lastPostAt: daysAgo(3) },
      ],
      now: NOW,
    });
    const next = await computer.evaluate({
      subjectId,
      channels: [
        { type: 'TIKTOK', handle: '@shop' },
        { type: 'TELEGRAM', handle: '@shop_mm' },
      ],
      probes: [], // 本轮都没探测
      now: new Date(NOW.getTime() + DAY_MS),
    });
    const byKey = new Map(next.value.byChannel.map((e) => [e.type, e]));
    expect(byKey.get('TIKTOK')!.verdict).toBe('OK'); // 沿用上一轮
    expect(byKey.get('TELEGRAM')!.verdict).toBe('OK');
  });

  it('健康检查不产生任何 FactCard（结构上不持有 Store）', async () => {
    const { store, subjectId } = await makeSubjectId();
    const derived = new MemoryDerivedStore();
    const computer = new ChannelHealthComputer(derived);
    await computer.evaluate({
      subjectId,
      channels: [{ type: 'TIKTOK', handle: '@shop' }],
      probes: [{ type: 'TIKTOK', handle: '@shop', httpStatus: 200, lastPostAt: daysAgo(2) }],
      now: NOW,
    });
    // 实例只持有 derived —— 结构上不存在 Store 引用，无从写卡片
    expect(Object.keys(computer)).toEqual(['derived']);
    expect(await store.newest(subjectId)).toBeNull();
  });
});
