/**
 * 派生态（T-100）— 从卡片计算得出、会随新卡片变化的数据。
 *
 * 代表坐标、渠道健康、锚点质量、完整度评分都属于这一类：
 * 它们不是事实观察 —— 没有 observedAt、没有 observer、provenance 无法归类，
 * 所以不能进 FactCard；它们也不是查询结果 —— 计算昂贵且需要缓存。
 *
 * 与 FactCard 的边界必须清晰：
 *   卡片是输入，派生态是输出；
 *   删掉全部派生态后能从卡片完整重建，反之不可。
 *
 * 因此 DerivedStore 刻意 **不提供** series / asOf ——
 * 派生态无历史，覆盖写；这是它与 Store 的本质区别。
 *
 * 展示约束：QueryLayer 返回派生态时必须标注 derived: true，
 * 前台不得与实测数据同等呈现。
 */

import { createHash } from 'node:crypto';
import type { SubjectId } from '../types/branded.js';

export const DERIVED_KIND = [
  'REPRESENTATIVE_COORD',
  'CHANNEL_HEALTH',
  'ANCHOR_QUALITY',
  'COMPLETENESS',
] as const;

export type DerivedKind = (typeof DERIVED_KIND)[number];

export interface DerivedState<K extends DerivedKind, V> {
  readonly kind: K;
  readonly subjectId: SubjectId;
  readonly value: V;
  /** 参与本次计算的卡片 ID 集合的哈希。输入未变则跳过重算。 */
  readonly inputFingerprint: string;
  readonly computedAt: Date;
  /** 计算器版本。算法变更时递增，触发全量重算。 */
  readonly computerVersion: number;
}

/** 派生态存储：覆盖写，无历史。 */
export interface DerivedStore {
  get<K extends DerivedKind, V>(
    kind: K,
    subjectId: SubjectId,
  ): Promise<DerivedState<K, V> | null>;

  put<K extends DerivedKind, V>(state: DerivedState<K, V>): Promise<void>;

  /** 按 kind 批量读取，用于跨 Subject 的分析（如锚点冲突检测）。 */
  listByKind<K extends DerivedKind, V>(
    kind: K,
  ): Promise<readonly DerivedState<K, V>[]>;

  /** 算法升级时清空该 kind 中版本低于 belowVersion 的缓存。 */
  invalidate(kind: DerivedKind, belowVersion: number): Promise<void>;
}

/**
 * 输入指纹：卡片 ID 去重、排序后哈希。
 * 同一组卡片（无论传入顺序）必然产生同一指纹 —— 这是「输入未变则跳过重算」的依据。
 */
export function fingerprintOf(cardIds: readonly string[]): string {
  const canonical = [...new Set(cardIds)].sort().join('\n');
  return createHash('sha256').update(canonical).digest('hex');
}
