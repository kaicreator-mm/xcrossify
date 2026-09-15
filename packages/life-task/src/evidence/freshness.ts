/**
 * 证据新鲜度 — 铁律 3 在任务侧的唯一判定入口（业务代码不得自行比较日期）。
 *
 * 与 core 的 freshness/policy.ts 同一词汇（FRESH / STALE / EVERGREEN），
 * 增加 UNKNOWN：观测时刻缺失时不得假装新鲜（fail-closed）。
 * 组合取最差：一张卡上只要有一条陈旧或时间不明的证据，整体就不能当「当前」用。
 *
 * 评估结果不落库 —— 新鲜度是 now 的函数，存下来的新鲜度必然会说谎，
 * 所以只在评估时刻计算。
 */

import type { Freshness } from '@xcrossify/core';
import type { EvidenceRef } from './ref.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** core 的 Freshness（FRESH/STALE/EVERGREEN）+ UNKNOWN。 */
export type FreshnessStatus = Freshness | 'UNKNOWN';

/** 严格全序（无并列）：组合结果与证据顺序无关，同一集合永远得到同一状态。
 *  FRESH / EVERGREEN 都能当当前值（见 isEvidenceUsableAsCurrent），但 EVERGREEN 更弱。 */
const FRESHNESS_SEVERITY: Record<FreshnessStatus, number> = {
  FRESH: 0,
  EVERGREEN: 1,
  UNKNOWN: 2,
  STALE: 3,
};

export interface EvidenceFreshness {
  readonly evidenceId: string;
  readonly status: FreshnessStatus;
  /** 观测至今的天数（向下取整）；观测时刻未知时为 null。 */
  readonly ageDays: number | null;
}

export interface FreshnessSummary {
  /** 全部证据里最差的状态；无证据时为 UNKNOWN。 */
  readonly status: FreshnessStatus;
  /** 评估时刻（不是证据观测时刻）。 */
  readonly asOf: Date;
  readonly items: readonly EvidenceFreshness[];
  readonly staleEvidenceIds: readonly string[];
  readonly unknownEvidenceIds: readonly string[];
}

/**
 * 单条证据的新鲜度。规则（确定性，全部 fail-closed）：
 *   - observedAt 缺失            → UNKNOWN
 *   - observedAt 晚于 now        → STALE（时钟漂移/时区混淆/录入错误不得判 FRESH，
 *                                   与 core assessFreshness 一致）
 *   - 声明 expiresAt 且已过       → STALE
 *   - maxAgeDays 与 expiresAt 均未声明 → EVERGREEN
 *   - 其余按 maxAgeDays 判定
 */
export function assessEvidenceFreshness(
  ref: EvidenceRef,
  now: Date,
  maxAgeDays: number | null = null,
): EvidenceFreshness {
  if (ref.observedAt === null) {
    return { evidenceId: ref.evidenceId, status: 'UNKNOWN', ageDays: null };
  }
  const ageMs = now.getTime() - ref.observedAt.getTime();
  const ageDays = Math.floor(ageMs / DAY_MS);
  if (ageMs < 0) {
    return { evidenceId: ref.evidenceId, status: 'STALE', ageDays };
  }
  if (ref.expiresAt !== null && now.getTime() > ref.expiresAt.getTime()) {
    return { evidenceId: ref.evidenceId, status: 'STALE', ageDays };
  }
  if (maxAgeDays === null) {
    return {
      evidenceId: ref.evidenceId,
      status: ref.expiresAt === null ? 'EVERGREEN' : 'FRESH',
      ageDays,
    };
  }
  return {
    evidenceId: ref.evidenceId,
    status: ageDays <= maxAgeDays ? 'FRESH' : 'STALE',
    ageDays,
  };
}

/** 组合：取最差状态（任一 STALE 即 STALE，任一 UNKNOWN 至少 UNKNOWN）。 */
export function worstFreshness(statuses: readonly FreshnessStatus[]): FreshnessStatus {
  let worst: FreshnessStatus = 'UNKNOWN';
  let worstSeverity = -1;
  for (const status of statuses) {
    const severity = FRESHNESS_SEVERITY[status];
    if (severity > worstSeverity) {
      worst = status;
      worstSeverity = severity;
    }
  }
  return worst;
}

/** 一组证据的整体新鲜度摘要（任务卡与步骤都用它，避免各处自行聚合）。 */
export function summarizeEvidenceFreshness(
  refs: readonly EvidenceRef[],
  now: Date,
  maxAgeDays: number | null = null,
): FreshnessSummary {
  const items = refs.map((ref) => assessEvidenceFreshness(ref, now, maxAgeDays));
  return {
    status: worstFreshness(items.map((item) => item.status)),
    asOf: now,
    items,
    staleEvidenceIds: items.filter((i) => i.status === 'STALE').map((i) => i.evidenceId),
    unknownEvidenceIds: items.filter((i) => i.status === 'UNKNOWN').map((i) => i.evidenceId),
  };
}

/** 该证据能否作为「当前值」呈现（STALE / UNKNOWN 一律不可）。 */
export function isEvidenceUsableAsCurrent(assessment: EvidenceFreshness): boolean {
  return assessment.status === 'FRESH' || assessment.status === 'EVERGREEN';
}
