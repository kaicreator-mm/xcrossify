/**
 * P1-05 证据要求与新鲜度 — 从「缺失 / 陈旧 / 时间不明 / 类型不符」开始测，再测满足路径。
 */

import { describe, expect, it } from 'vitest';

import {
  assessEvidenceFreshness,
  checkEvidenceRequirements,
  EVIDENCE_REQUIREMENT_SCHEMA,
  evidenceIssueReason,
  isEvidenceUsableAsCurrent,
  summarizeEvidenceFreshness,
  worstFreshness,
  type EvidenceRef,
  type EvidenceRequirement,
} from '../src/index.js';

const NOW = new Date('2026-09-12T00:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

function at(daysFromNow: number): Date {
  return new Date(NOW.getTime() + daysFromNow * DAY_MS);
}

function evidence(overrides: Partial<EvidenceRef> = {}): EvidenceRef {
  return {
    evidenceId: 'ev-1',
    kind: 'RATE',
    sourceRef: 'https://rate.example.com/mmk',
    observedAt: at(0),
    expiresAt: null,
    ...overrides,
  };
}

function requirement(overrides: Partial<EvidenceRequirement> = {}): EvidenceRequirement {
  return {
    id: 'rate-current',
    kind: 'RATE',
    required: true,
    maxAgeDays: 2,
    description: '汇率必须是 2 天内观测的',
    ...overrides,
  };
}

describe('P1-05 单条证据新鲜度', () => {
  it('min(观测龄, maxAgeDays) 判定 FRESH / STALE', () => {
    const fresh = assessEvidenceFreshness(evidence({ observedAt: at(-2) }), NOW, 2);
    expect(fresh).toEqual({ evidenceId: 'ev-1', status: 'FRESH', ageDays: 2 });

    const stale = assessEvidenceFreshness(evidence({ observedAt: at(-3) }), NOW, 2);
    expect(stale.status).toBe('STALE');
    expect(stale.ageDays).toBe(3);
  });

  it('未声明观测时刻 → UNKNOWN；未声明过期与龄期 → EVERGREEN', () => {
    expect(assessEvidenceFreshness(evidence({ observedAt: null }), NOW, 2).status).toBe('UNKNOWN');
    expect(assessEvidenceFreshness(evidence({ observedAt: at(-400) }), NOW, null).status).toBe('EVERGREEN');
  });

  it('未来观测时刻不得判 FRESH（时钟漂移/时区混淆 fail-closed）', () => {
    const future = assessEvidenceFreshness(evidence({ observedAt: at(1) }), NOW, 30);
    expect(future.status).toBe('STALE');
    expect(future.ageDays).toBeLessThan(0);
  });

  it('显式过期时刻优先拦下', () => {
    expect(assessEvidenceFreshness(evidence({ observedAt: at(-1), expiresAt: at(-1) }), NOW, null).status).toBe(
      'STALE',
    );
    expect(assessEvidenceFreshness(evidence({ observedAt: at(-1), expiresAt: at(10) }), NOW, null).status).toBe(
      'FRESH',
    );
  });

  it('isEvidenceUsableAsCurrent 只放行 FRESH / EVERGREEN', () => {
    expect(isEvidenceUsableAsCurrent(assessEvidenceFreshness(evidence(), NOW, 2))).toBe(true);
    expect(isEvidenceUsableAsCurrent(assessEvidenceFreshness(evidence({ observedAt: at(-99) }), NOW, 2))).toBe(false);
    expect(isEvidenceUsableAsCurrent(assessEvidenceFreshness(evidence({ observedAt: null }), NOW, 2))).toBe(false);
  });
});

describe('P1-05 新鲜度组合', () => {
  it('worstFreshness 与顺序无关（严格全序）', () => {
    expect(worstFreshness(['FRESH', 'EVERGREEN'])).toBe('EVERGREEN');
    expect(worstFreshness(['EVERGREEN', 'FRESH'])).toBe('EVERGREEN');
    expect(worstFreshness(['FRESH', 'UNKNOWN'])).toBe('UNKNOWN');
    expect(worstFreshness(['UNKNOWN', 'STALE'])).toBe('STALE');
    expect(worstFreshness(['FRESH', 'EVERGREEN', 'UNKNOWN', 'STALE'])).toBe('STALE');
    expect(worstFreshness([])).toBe('UNKNOWN');
  });

  it('summarizeEvidenceFreshness 汇总最差状态与证据 ID 列表', () => {
    const summary = summarizeEvidenceFreshness(
      [
        evidence({ evidenceId: 'a', observedAt: at(-1), expiresAt: at(3) }),
        evidence({ evidenceId: 'b', observedAt: at(-1), expiresAt: at(-3) }),
        evidence({ evidenceId: 'c', observedAt: null }),
      ],
      NOW,
    );
    expect(summary.status).toBe('STALE');
    expect(summary.staleEvidenceIds).toEqual(['b']);
    expect(summary.unknownEvidenceIds).toEqual(['c']);
    expect(summary.asOf).toEqual(NOW);
    expect(summary.items).toHaveLength(3);

    expect(summarizeEvidenceFreshness([], NOW).status).toBe('UNKNOWN');
  });
});

describe('P1-05 证据要求判定', () => {
  it('必需证据缺失 → ok=false 且列入 blocking', () => {
    const report = checkEvidenceRequirements([requirement()], [], NOW);
    expect(report.ok).toBe(false);
    expect(report.blockingRequirementIds).toEqual(['rate-current']);
    expect(report.items[0]?.code).toBe('MISSING');
    expect(report.items[0]?.evidenceId).toBeNull();
  });

  it('可选证据缺失不阻断，但显式标出未满足', () => {
    const report = checkEvidenceRequirements([requirement({ required: false })], [], NOW);
    expect(report.ok).toBe(true);
    expect(report.blockingRequirementIds).toEqual([]);
    expect(report.unsatisfiedRequirementIds).toEqual(['rate-current']);
  });

  it('陈旧证据判 STALE 而不是 MISSING，且不能当当前值', () => {
    const report = checkEvidenceRequirements([requirement()], [evidence({ observedAt: at(-30) })], NOW);
    expect(report.ok).toBe(false);
    expect(report.items[0]?.code).toBe('STALE');
    expect(report.items[0]?.status).toBe('STALE');
    expect(report.items[0]?.evidenceId).toBe('ev-1');
  });

  it('观测时刻不明判 UNKNOWN_FRESHNESS', () => {
    const report = checkEvidenceRequirements([requirement()], [evidence({ observedAt: null })], NOW);
    expect(report.items[0]?.code).toBe('UNKNOWN_FRESHNESS');
  });

  it('类型不符的证据不算满足（不能拿别的证据顶替）', () => {
    const report = checkEvidenceRequirements(
      [requirement()],
      [evidence({ evidenceId: 'loc', kind: 'LOCATION', observedAt: at(0) })],
      NOW,
    );
    expect(report.items[0]?.code).toBe('MISSING');
  });

  it('同类多条证据时挑出可用的一条', () => {
    const report = checkEvidenceRequirements(
      [requirement()],
      [
        evidence({ evidenceId: 'stale', observedAt: at(-30) }),
        evidence({ evidenceId: 'fresh', observedAt: at(-1) }),
      ],
      NOW,
    );
    expect(report.ok).toBe(true);
    expect(report.items[0]?.code).toBe('SATISFIED');
    expect(report.items[0]?.evidenceId).toBe('fresh');
  });

  it('无要求时视为满足', () => {
    const report = checkEvidenceRequirements([], [evidence()], NOW);
    expect(report.ok).toBe(true);
    expect(report.items).toEqual([]);
  });

  it('判定理由由代码生成且稳定（含要求 ID）', () => {
    const missing = checkEvidenceRequirements([requirement()], [], NOW);
    const stale = checkEvidenceRequirements([requirement()], [evidence({ observedAt: at(-30) })], NOW);
    expect(missing.items[0] && evidenceIssueReason(missing.items[0])).toContain('rate-current');
    expect(stale.items[0] && evidenceIssueReason(stale.items[0])).toContain('超期');
  });
});

describe('P1-05 证据要求 schema', () => {
  it('合法要求通过，非法要求逐项拒绝', () => {
    expect(EVIDENCE_REQUIREMENT_SCHEMA.parse(requirement()).ok).toBe(true);
    for (const bad of [
      { ...requirement(), kind: 'WEATHER' },
      { ...requirement(), maxAgeDays: -1 },
      { ...requirement(), required: 'yes' },
      { ...requirement(), description: '' },
      { ...requirement(), id: '' },
      {},
    ]) {
      expect(EVIDENCE_REQUIREMENT_SCHEMA.parse(bad).ok, JSON.stringify(bad)).toBe(false);
    }
    expect(EVIDENCE_REQUIREMENT_SCHEMA.parse({ ...requirement(), maxAgeDays: null }).ok).toBe(true);
  });
});
