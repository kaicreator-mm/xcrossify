/**
 * T-108 Subject 代表坐标。
 * 铁律 1：几何用确定性算法；LLM 只输出假设 + 证据引用，绝不输出坐标。
 * 铁律 8：歧义时不建议坐标变更，不猜。
 */

import { describe, expect, it, vi } from 'vitest';
import {
  actionForHypothesis,
  analyzeDivergence,
  clusterCoords,
  computeRepresentativeCoord,
  haversineMeters,
  proposeDivergenceResolution,
  validateHypothesis,
  type CoordPoint,
  type DivergenceAnalyzer,
  type RepresentativeCoord,
} from '../src/index.js';

const point = (cardId: string, lat: number, lng: number, day: number): CoordPoint => ({
  cardId,
  coord: { lat, lng },
  observedAt: new Date(`2026-07-${String(day).padStart(2, '0')}T00:00:00Z`),
});

describe('T-108 几何 — haversineMeters', () => {
  it('已知两点距离误差 < 1%（赤道经度 1 度 ≈ 111.19 km）', () => {
    const d = haversineMeters({ lat: 0, lng: 0 }, { lat: 0, lng: 1 });
    const expected = 111_194.93; // R=6371km × 1 弧度
    expect(Math.abs(d - expected) / expected).toBeLessThan(0.01);
  });

  it('同一点距离为 0', () => {
    expect(haversineMeters({ lat: 16.8, lng: 96.15 }, { lat: 16.8, lng: 96.15 })).toBe(0);
  });
});

describe('T-108 聚类 — clusterCoords', () => {
  it('eps 参数可配置且生效：30m 与 50m 产生不同分簇（两点相距约 44m）', () => {
    const pts = [point('c1', 16.8, 96.15, 1), point('c2', 16.8004, 96.15, 2)];
    expect(clusterCoords(pts, { epsMeters: 50, minPoints: 1 })).toHaveLength(1);
    expect(clusterCoords(pts, { epsMeters: 30, minPoints: 1 })).toHaveLength(2);
  });

  it('每个输入点恰好出现在一个簇中（派生态不丢卡片）', () => {
    const pts = [
      point('a1', 16.8, 96.15, 1),
      point('a2', 16.8001, 96.15, 2),
      point('b1', 16.81, 96.15, 3), // 远离 a 簇
    ];
    const clusters = clusterCoords(pts, { epsMeters: 50, minPoints: 2 });
    const ids = clusters.flatMap((c) => c.cardIds).sort();
    expect(ids).toEqual(['a1', 'a2', 'b1']);
    // minPoints=2 时孤立点 b1 兜底为单点簇而非被丢弃
    expect(clusters.some((c) => c.cardIds.length === 1 && c.cardIds[0] === 'b1')).toBe(true);
  });

  it('空输入返回空簇列表', () => {
    expect(clusterCoords([])).toEqual([]);
  });

  it('簇质心为成员均值，半径覆盖最远成员', () => {
    const pts = [point('c1', 16.8, 96.15, 1), point('c2', 16.8002, 96.15, 2)];
    const [cluster] = clusterCoords(pts);
    expect(cluster!.centroid.lat).toBeCloseTo(16.8001, 6);
    expect(cluster!.radiusMeters).toBeGreaterThan(0);
    expect(cluster!.earliestObservedAt.getTime()).toBe(pts[0]!.observedAt.getTime());
    expect(cluster!.latestObservedAt.getTime()).toBe(pts[1]!.observedAt.getTime());
  });
});

describe('T-108 主计算 — computeRepresentativeCoord', () => {
  it('单簇时 divergence 为 null，derived 即质心', () => {
    const pts = [point('c1', 16.8, 96.15, 1), point('c2', 16.8001, 96.15, 2)];
    const r = computeRepresentativeCoord({ points: pts, confirmed: null });
    expect(r.clusters).toHaveLength(1);
    expect(r.divergence).toBeNull();
    expect(r.derived).not.toBeNull();
    expect(r.effective).toEqual(r.derived);
  });

  it('多簇时产出分歧报告骨架（hypothesis 为 null，等待 LLM）', () => {
    const pts = [
      point('a1', 16.8, 96.15, 1),
      point('a2', 16.8001, 96.15, 2),
      point('b1', 16.81, 96.15, 3),
    ];
    const r = computeRepresentativeCoord({ points: pts, confirmed: null });
    expect(r.clusters.length).toBeGreaterThan(1);
    expect(r.divergence).not.toBeNull();
    expect(r.divergence!.hypothesis).toBeNull();
    expect(r.divergence!.clusterCount).toBe(r.clusters.length);
    expect(r.divergence!.maxInterClusterMeters).toBeGreaterThan(0);
  });

  it('confirmed 存在时永远覆盖 derived 作为 effective', () => {
    const confirmed = { lat: 16.9, lng: 96.2 };
    const r = computeRepresentativeCoord({
      points: [point('c1', 16.8, 96.15, 1)],
      confirmed,
    });
    expect(r.effective).toEqual(confirmed);
  });

  it('confirmed 存在时，新增远点不改变 effective，但 divergence 仍被计算并保留', () => {
    const confirmed = { lat: 16.80005, lng: 96.15 };
    const before = computeRepresentativeCoord({
      points: [point('c1', 16.8, 96.15, 1), point('c2', 16.8001, 96.15, 2)],
      confirmed,
    });
    const after = computeRepresentativeCoord({
      points: [
        point('c1', 16.8, 96.15, 1),
        point('c2', 16.8001, 96.15, 2),
        point('c3', 16.82, 96.15, 20), // 远处新卡 → 两簇
      ],
      confirmed,
    });
    expect(after.effective).toEqual(before.effective); // effective 不变
    expect(before.divergence).toBeNull();
    expect(after.divergence).not.toBeNull(); // divergence 仍被计算
  });
});

describe('T-108 LLM 编排 — analyzeDivergence（铁律 1）', () => {
  const multiCluster: RepresentativeCoord = computeRepresentativeCoord({
    points: [
      point('a1', 16.8, 96.15, 1),
      point('a2', 16.8001, 96.15, 2),
      point('b1', 16.81, 96.15, 20),
    ],
    confirmed: null,
  });

  it('单簇输入绝不产生 LLM 调用（spy 断言 analyze 未被调用）', async () => {
    const single = computeRepresentativeCoord({
      points: [point('c1', 16.8, 96.15, 1), point('c2', 16.8001, 96.15, 2)],
      confirmed: null,
    });
    const analyze = vi.fn().mockResolvedValue({ hypothesis: 'INSUFFICIENT', evidence: [] });
    const analyzer: DivergenceAnalyzer = { analyze };
    const out = await analyzeDivergence({ computed: single, analyzer });
    expect(analyze).not.toHaveBeenCalled();
    expect(out).toBe(single);
  });

  it('多簇时调用 analyze，合法结果被采纳', async () => {
    const analyzer: DivergenceAnalyzer = {
      analyze: vi.fn().mockResolvedValue({
        hypothesis: 'RELOCATED',
        evidence: [{ cardIds: ['b1'], observation: '7 月 20 日后坐标整体北移' }],
      }),
    };
    const out = await analyzeDivergence({ computed: multiCluster, analyzer });
    expect(analyzer.analyze).toHaveBeenCalledTimes(1);
    expect(out.divergence!.hypothesis).toBe('RELOCATED');
    expect(out.divergence!.evidence).toHaveLength(1);
  });

  it('evidence 引用不存在的 cardId 时整条结果被拒绝（hypothesis 保持 null）', async () => {
    const analyzer: DivergenceAnalyzer = {
      analyze: vi.fn().mockResolvedValue({
        hypothesis: 'RELOCATED',
        evidence: [{ cardIds: ['ghost-card'], observation: '编造的卡' }],
      }),
    };
    const out = await analyzeDivergence({ computed: multiCluster, analyzer });
    expect(out.divergence!.hypothesis).toBeNull();
    expect(out.divergence!.evidence).toEqual([]);
  });

  it('validateHypothesis 逐个列出非法 cardId', () => {
    const check = validateHypothesis(
      {
        hypothesis: 'COLLECTION_ERROR',
        evidence: [
          { cardIds: ['a1', 'nope1'], observation: 'x' },
          { cardIds: ['nope2'], observation: 'y' },
        ],
      },
      ['a1', 'a2', 'b1'],
    );
    expect(check.ok).toBe(false);
    expect(check.offending).toEqual(['nope1', 'nope2']);
  });
});

describe('T-108 假设 → 动作（确定性映射 + 人工确认）', () => {
  it('映射表：INSUFFICIENT / ANCHOR_CONFLICT / 未分析均为 NONE', () => {
    expect(actionForHypothesis('RELOCATED')).toBe('ADOPT_LATEST_CLUSTER');
    expect(actionForHypothesis('COLLECTION_ERROR')).toBe('RECOMPUTE_WITHOUT_OUTLIERS');
    expect(actionForHypothesis('MULTI_BRANCH')).toBe('MARK_MULTI_BRANCH');
    expect(actionForHypothesis('INSUFFICIENT')).toBe('NONE');
    expect(actionForHypothesis('ANCHOR_CONFLICT')).toBe('NONE');
    expect(actionForHypothesis(null)).toBe('NONE');
  });

  it('INSUFFICIENT 假设不触发任何坐标变更', () => {
    const pts = [point('a1', 16.8, 96.15, 1), point('b1', 16.81, 96.15, 20)];
    const computed: RepresentativeCoord = {
      ...computeRepresentativeCoord({ points: pts, confirmed: null }),
      divergence: {
        clusterCount: 2,
        maxInterClusterMeters: 1000,
        hypothesis: 'INSUFFICIENT',
        evidence: [],
        resolvedBy: null,
      },
    };
    const r = proposeDivergenceResolution({ points: pts, computed });
    expect(r.action).toBe('NONE');
    expect(r.proposedEffective).toBeNull();
  });

  it('RELOCATED → 建议取最新簇质心', () => {
    const pts = [
      point('a1', 16.8, 96.15, 1),
      point('a2', 16.8001, 96.15, 2),
      point('b1', 16.81, 96.15, 20),
    ];
    const base = computeRepresentativeCoord({ points: pts, confirmed: null });
    const computed: RepresentativeCoord = {
      ...base,
      divergence: { ...base.divergence!, hypothesis: 'RELOCATED' },
    };
    const r = proposeDivergenceResolution({ points: pts, computed });
    expect(r.action).toBe('ADOPT_LATEST_CLUSTER');
    expect(r.proposedEffective).not.toBeNull();
    // 最新簇只有 b1 → 建议坐标就是 b1 的坐标
    expect(r.proposedEffective!.lat).toBeCloseTo(16.81, 6);
  });

  it('COLLECTION_ERROR → 剔除最小簇后重算；最小簇不唯一时不建议（铁律 8 不猜）', () => {
    const pts = [
      point('a1', 16.8, 96.15, 1),
      point('a2', 16.8001, 96.15, 2),
      point('b1', 16.81, 96.15, 20), // 单张离群
    ];
    const base = computeRepresentativeCoord({ points: pts, confirmed: null });
    const computed: RepresentativeCoord = {
      ...base,
      divergence: { ...base.divergence!, hypothesis: 'COLLECTION_ERROR' },
    };
    const r = proposeDivergenceResolution({ points: pts, computed });
    expect(r.action).toBe('RECOMPUTE_WITHOUT_OUTLIERS');
    expect(r.proposedEffective).not.toBeNull();
    expect(r.proposedEffective!.lat).toBeCloseTo(16.80005, 5); // 离群点已被剔除

    // 两个等大簇：离群不唯一 → 不建议
    const tied = [point('a1', 16.8, 96.15, 1), point('b1', 16.81, 96.15, 20)];
    const baseTied = computeRepresentativeCoord({ points: tied, confirmed: null });
    const computedTied: RepresentativeCoord = {
      ...baseTied,
      divergence: { ...baseTied.divergence!, hypothesis: 'COLLECTION_ERROR' },
    };
    const r2 = proposeDivergenceResolution({ points: tied, computed: computedTied });
    expect(r2.proposedEffective).toBeNull();
  });

  it('MULTI_BRANCH → 本期仅标记，不建议坐标', () => {
    const pts = [point('a1', 16.8, 96.15, 1), point('b1', 16.81, 96.15, 20)];
    const base = computeRepresentativeCoord({ points: pts, confirmed: null });
    const computed: RepresentativeCoord = {
      ...base,
      divergence: { ...base.divergence!, hypothesis: 'MULTI_BRANCH' },
    };
    const r = proposeDivergenceResolution({ points: pts, computed });
    expect(r.action).toBe('MARK_MULTI_BRANCH');
    expect(r.proposedEffective).toBeNull();
  });
});
