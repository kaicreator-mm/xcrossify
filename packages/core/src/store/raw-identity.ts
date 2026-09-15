/**
 * 原始存档的身份与投影 —— 供 MemoryArchive / PrismaArchive 共享（P0-02）。
 *
 * CLAUDE.md 警告：同一条不变量不得在多处各自实现。
 * 「什么算同一份内容」「兼容视图怎么投影」「旧 raw_snapshots 怎么映射」
 * 一旦在两个实现里各写一份，任何一处漂移都会让内存实现与生产实现对
 * 同一份字节给出不同的身份 —— 所以这里统一，store 实现只调用。
 *
 * 身份规则：
 *   RawBlob.hash  = SHA-256(bytes)          —— 内容身份（何时/谁采集无关）
 *   RawCapture.id = UUID（或迁移指定的 id）  —— 观测身份（每次采集一个新 id）
 */

import { randomUUID } from 'node:crypto';
import type { CaptureId, SnapshotId } from '../types/branded.js';
import { unsafeCaptureId, unsafeSnapshotId } from '../types/unsafe-brand.js';
import { sha256 } from './card-hash.js';
import {
  BlobCollisionError,
  BlobContentTypeConflictError,
  MalformedArchiveRowError,
  OrphanBlobError,
  type BlobInput,
  type RawBlob,
  type RawCapture,
  type RawSnapshot,
} from './store.js';

/** 内容身份：SHA-256(bytes)。哈希实现复用 card-hash，避免两处哈希漂移。 */
export function blobHashOf(bytes: Uint8Array): SnapshotId {
  return unsafeSnapshotId(sha256(bytes));
}

/** 观测身份：新采集 id。由 core 生成（不依赖数据库默认值），两个实现行为一致。 */
export function newCaptureId(): CaptureId {
  return unsafeCaptureId(randomUUID());
}

/** 字节相等 —— 碰撞防御的判定依据。 */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * 命中既有内容时校验「同 hash 是否真的同一份内容」。
 * 碰撞（不同字节）与双解读（同字节不同 contentType）都必须显式失败，
 * 不允许合并后静默保留先到者。
 */
export function assertSameBlobContent(
  existing: { readonly contentType: string; readonly bytes: Uint8Array },
  incoming: BlobInput,
): void {
  const hash = blobHashOf(existing.bytes);
  if (!sameBytes(existing.bytes, incoming.bytes)) throw new BlobCollisionError(hash);
  if (existing.contentType !== incoming.contentType) {
    throw new BlobContentTypeConflictError(hash, existing.contentType, incoming.contentType);
  }
}

/** 观测排序：capturedAt 升序，同刻按 id —— 保证 capturesOf 结果确定。 */
export function compareCapturesAsc(a: RawCapture, b: RawCapture): number {
  const dt = a.capturedAt.getTime() - b.capturedAt.getTime();
  return dt !== 0 ? dt : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * 最早的一次采集 —— 兼容投影用（拆分前 raw_snapshots 只保存第一次采集的
 * capturedAt/origin/meta，保持这个取值才能与旧数据一致）。
 */
export function earliestCapture(
  hash: SnapshotId,
  captures: readonly RawCapture[],
): RawCapture {
  let best: RawCapture | null = null;
  for (const c of captures) if (!best || compareCapturesAsc(c, best) < 0) best = c;
  if (!best) throw new OrphanBlobError(hash);
  return best;
}

/** RawBlob + 一条 RawCapture → 兼容视图（拆分前 put/get 的返回形状）。 */
export function toLegacySnapshot(blob: RawBlob, capture: RawCapture): RawSnapshot {
  return {
    id: blob.hash,
    contentType: blob.contentType,
    bytes: blob.bytes,
    capturedAt: capture.capturedAt,
    origin: capture.origin,
    meta: capture.metadata,
  };
}

/** 行内 metadata JSON → 字符串映射：逐值运行时收窄，不用 cast 当校验。 */
export function toMetadata(raw: unknown): Readonly<Record<string, string>> {
  if (raw === null || raw === undefined) return Object.freeze({});
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MalformedArchiveRowError(
      `metadata 期望对象，实际 ${Array.isArray(raw) ? 'array' : typeof raw}`,
    );
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'string') {
      throw new MalformedArchiveRowError(`metadata.${key} 不是字符串（${typeof value}）`);
    }
    out[key] = value;
  }
  return Object.freeze(out);
}

/** 行内 id → 品牌 id：空值直接报错，不用空串冒充身份。 */
function requireId(raw: string, column: string): string {
  if (raw.length === 0) throw new MalformedArchiveRowError(`${column} 为空`);
  return raw;
}

export function captureIdFromRow(raw: string, column: string): CaptureId {
  return unsafeCaptureId(requireId(raw, column));
}

export function snapshotIdFromRow(raw: string, column: string): SnapshotId {
  return unsafeSnapshotId(requireId(raw, column));
}

// ---------------------------------------------------------------------------
// 旧 raw_snapshots → 新模型（additive migration 的映射）
//
// 迁移只做加法：raw_snapshots 表原样保留、既有行原样不删，
// 读路径可把旧行当作「blob + 一条 capture」看待，因此旧 id 在拆分后依然可解析。
// 旧行的 id 既是内容哈希，也是当时唯一的存档引用 —— 所以它的捕获 id 就取该 id
// （capture id 与 blob hash 相等不影响解析：两者投影的是同一条观测）。
// ---------------------------------------------------------------------------

/** raw_snapshots 行（P0-02 前的存档表，迁移后只读）。 */
export interface LegacySnapshotRow {
  readonly id: string;
  readonly contentType: string;
  readonly bytes: Uint8Array;
  readonly capturedAt: Date;
  readonly origin: string;
  readonly meta: unknown;
}

/** 旧行 → 内容身份（字节与类型原样保留）。 */
export function legacyBlobOf(row: LegacySnapshotRow): RawBlob {
  return {
    hash: unsafeSnapshotId(row.id),
    contentType: row.contentType,
    bytes: row.bytes,
  };
}

/** 旧行 → 观测身份（capturedAt/origin/meta 原样保留，无信息损失）。 */
export function legacyCaptureOf(row: LegacySnapshotRow): RawCapture {
  return {
    id: captureIdFromRow(row.id, 'raw_snapshots.id'),
    blobHash: unsafeSnapshotId(row.id),
    origin: row.origin,
    capturedAt: row.capturedAt,
    metadata: toMetadata(row.meta),
  };
}
