/**
 * TripPlanner 校验：时间冲突、noData 标注。
 * 违反不变量的用例优先于 happy path（CLAUDE.md §5）。
 */

import { describe, expect, it } from 'vitest';
import {
  MemoryProductAnalytics,
  MemoryStore,
  observeFresh,
  type ObserverId,
} from '@xcrossify/core';

import { TripPlanner, windowsOverlap, type Trip } from '../src/index.js';

const OBSERVER = 'obs-escort-01' as ObserverId;

function at(day: number, hh: number, mm = 0): Date {
  return new Date(2026, 7, day, hh, mm);
}

function stop(
  location: string,
  earliestAt?: Date,
  latestAt?: Date,
): { location: string; purpose: string; earliestAt?: Date; latestAt?: Date } {
  return {
    location,
    purpose: `走访${location}`,
    ...(earliestAt ? { earliestAt } : {}),
    ...(latestAt ? { latestAt } : {}),
  };
}

describe('时间窗冲突检测', () => {
  it('两停点时间窗重叠 → conflict', () => {
    // 10:00-12:00 与 11:00-13:00 重叠
    expect(
      windowsOverlap(stop('A市场', at(10, 10), at(10, 12)), stop('B仓库', at(10, 11), at(10, 13))),
    ).toBe(true);
  });

  it('相接不相交（12:00 边界）不算冲突', () => {
    expect(
      windowsOverlap(stop('A市场', at(10, 10), at(10, 12)), stop('B仓库', at(10, 12), at(10, 14))),
    ).toBe(false);
  });

  it('单边时间窗可与全天窗冲突', () => {
    // 「10 点之后」与「12 点之前」在 10-12 之间重叠
    expect(windowsOverlap(stop('A', at(10, 10)), stop('B', undefined, at(10, 12)))).toBe(true);
  });

  it('check() 汇总冲突与停点级 issue', async () => {
    const store = new MemoryStore();
    const planner = new TripPlanner(store);
    const trip: Trip = {
      id: 't-conflict',
      date: at(10, 0),
      stops: [
        stop('A市场', at(10, 10), at(10, 12)),
        stop('B仓库', at(10, 11), at(10, 13)),
        // 时间窗倒置
        stop('C口岸', at(10, 18), at(10, 15)),
      ],
    };
    const result = await planner.check(trip);
    expect(result.ok).toBe(false);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0]).toContain('A市场');
    expect(result.conflicts[0]).toContain('B仓库');
    expect(result.stops[2]?.issues[0]).toContain('时间窗倒置');
  });
});

describe('无卡片 subject 标注 noData（铁律 8）', () => {
  it('绑定 Subject 但无卡片 → noData=true，且埋 NO_RECORD 事件', async () => {
    const store = new MemoryStore();
    const analytics = new MemoryProductAnalytics();
    const planner = new TripPlanner(store, analytics);

    const subject = await store.ensureSubject({
      kind: 'PRICE_ITEM',
      canonical: 'price:sesame.black:yangon.bayinnaung:default',
      attrs: { kind: 'PRICE_ITEM', category: 'sesame.black', market: 'yangon.bayinnaung' },
    });

    const trip: Trip = {
      id: 't-nodata',
      date: at(10, 0),
      stops: [{ ...stop('勃生码头'), subjectId: subject.id }],
    };
    const result = await planner.check(trip);
    expect(result.stops[0]?.noData).toBe(true);

    const noRecordEvents = analytics.byKind('NO_RECORD');
    expect(noRecordEvents).toHaveLength(1);
    expect(noRecordEvents[0]?.subjectId).toBe(subject.id);
  });

  it('有卡片（哪怕只是刚采集一张）→ noData=false', async () => {
    const store = new MemoryStore();
    const planner = new TripPlanner(store);

    const subject = await store.ensureSubject({
      kind: 'PRICE_ITEM',
      canonical: 'price:sesame.black:yangon.bayinnaung:default',
      attrs: { kind: 'PRICE_ITEM', category: 'sesame.black', market: 'yangon.bayinnaung' },
    });
    await store.putCard({
      subjectId: subject.id,
      payload: {
        type: 'PRICE',
        data: {
          amount: 8500,
          currency: 'MMK',
          perAmount: 1,
          perUnit: 'viss',
          tradeLevel: 'WHOLESALE',
        },
      },
      provenance: observeFresh(),
      observedAt: at(9, 10),
      observerId: OBSERVER,
      evidence: [{ kind: 'PHOTO', snapshotId: 'snap-1' as never }],
    });

    const trip: Trip = {
      id: 't-hasdata',
      date: at(10, 0),
      stops: [{ ...stop('勃生堂市场'), subjectId: subject.id }],
    };
    const result = await planner.check(trip);
    expect(result.stops[0]?.noData).toBe(false);
  });
});
