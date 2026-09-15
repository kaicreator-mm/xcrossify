/**
 * 卡片内容哈希与附件比对 —— 供 Store 实现共享。
 *
 * CLAUDE.md 警告：同一条不变量不得在多处各自实现。
 * stableStringify / canonicalCardHash / attachmentsMatch 原分别存在于
 * memory-store.ts 与 prisma-store.ts，任何一处的悄悄差异都会让两个实现
 * 对「同一内容」产生不同哈希，破坏幂等性与冲突检测。这里统一。
 */

import { createHash } from 'node:crypto';
import type { FactCard, FactCardDraft } from '../types/fact-card.js';

const sha256 = (input: string | Uint8Array): string =>
  createHash('sha256').update(input).digest('hex');

/**
 * 确定性 JSON 序列化：对象键按字典序排序后序列化。
 * 裸 JSON.stringify 依赖调用方的键序，同一逻辑内容可能产生不同哈希，
 * 幂等性因此不稳 —— 这里固定键序消除这个变量。
 */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`).join(',')}}`;
}

/** 卡片 ID = SHA-256(canonical payload)。 */
export function canonicalCardHash(draft: FactCardDraft): string {
  const stable = stableStringify({
    s: draft.subjectId,
    p: draft.payload,
    pr: draft.provenance,
    o: draft.observedAt.toISOString(),
    ob: draft.observerId,
  });
  return sha256(stable);
}

/**
 * 幂等命中时比对附件信息：内容相同但 evidence / location / sourceRef 不同
 * 属冲突，不得静默丢弃（铁律 11 的支撑结构）。
 */
export function attachmentsMatch(existing: FactCard, draft: FactCardDraft): boolean {
  const sameLocation = stableStringify(existing.location) === stableStringify(draft.location ?? null);
  const sameEvidence = stableStringify(existing.evidence) === stableStringify(draft.evidence ?? []);
  const sameSource = (existing.sourceRef ?? null) === (draft.sourceRef ?? null);
  return sameLocation && sameEvidence && sameSource;
}

/** 暴露 sha256 供 Store 实现复用，避免再各写一份。 */
export { sha256 };
