/**
 * 派生态存储的内存实现（T-100）— 供测试与本地开发使用。
 * 生产实现落地时必须通过同一语义：覆盖写、无历史、可按版本失效。
 */

import type { SubjectId } from '../types/branded.js';
import type { DerivedKind, DerivedState, DerivedStore } from './state.js';

export class MemoryDerivedStore implements DerivedStore {
  private readonly byKey = new Map<string, DerivedState<DerivedKind, unknown>>();

  private key(kind: DerivedKind, subjectId: SubjectId): string {
    return `${kind}|${subjectId}`;
  }

  async get<K extends DerivedKind, V>(
    kind: K,
    subjectId: SubjectId,
  ): Promise<DerivedState<K, V> | null> {
    const state = this.byKey.get(this.key(kind, subjectId));
    return (state as DerivedState<K, V> | undefined) ?? null;
  }

  async put<K extends DerivedKind, V>(state: DerivedState<K, V>): Promise<void> {
    // 覆盖写：同一 (kind, subjectId) 永远只有一条记录 —— 派生态无历史。
    this.byKey.set(this.key(state.kind, state.subjectId), state as DerivedState<DerivedKind, unknown>);
  }

  async listByKind<K extends DerivedKind, V>(
    kind: K,
  ): Promise<readonly DerivedState<K, V>[]> {
    const out: DerivedState<K, V>[] = [];
    for (const [key, state] of this.byKey) {
      if (key.startsWith(`${kind}|`)) out.push(state as DerivedState<K, V>);
    }
    return out;
  }

  async invalidate(kind: DerivedKind, belowVersion: number): Promise<void> {
    for (const [key, state] of this.byKey) {
      if (state.kind === kind && state.computerVersion < belowVersion) {
        this.byKey.delete(key);
      }
    }
  }

  /** 清空全部派生态。重建测试用：清空后必须能从卡片完整重算出一致结果。 */
  clear(): void {
    this.byKey.clear();
  }
}
