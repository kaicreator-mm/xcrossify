import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  BlobCollisionError,
  BlobContentTypeConflictError,
  MalformedArchiveRowError,
  MemoryArchive,
  OrphanBlobError,
  type RawCapture,
} from '../src/index.js';
import {
  assertSameBlobContent,
  blobHashOf,
  captureIdFromRow,
  compareCapturesAsc,
  earliestCapture,
  legacyBlobOf,
  legacyCaptureOf,
  newCaptureId,
  sameBytes,
  toLegacySnapshot,
  toMetadata,
  type LegacySnapshotRow,
} from '../src/store/raw-identity.js';
import { unsafeCaptureId, unsafeSnapshotId } from '../src/types/unsafe-brand.js';

const bytesOf = (s: string): Uint8Array => new TextEncoder().encode(s);

/**
 * P0-02 身份与迁移映射的纯函数测试。
 * 这些路径（哈希碰撞、旧行映射、metadata 收窄）在真实 SHA-256 数据上不可
 * 自然构造，但它们是「内容身份可信」的前提，所以直接测函数本身。
 */
describe('P0-02 原始存档身份', () => {
  describe('内容身份 — blobHashOf', () => {
    it('同字节同哈希，不同字节不同哈希', () => {
      expect(blobHashOf(bytesOf('abc'))).toBe(blobHashOf(bytesOf('abc')));
      expect(blobHashOf(bytesOf('abc'))).not.toBe(blobHashOf(bytesOf('abd')));
    });

    it('空字节集有稳定哈希（不因空内容崩掉）', () => {
      expect(blobHashOf(new Uint8Array())).toBe(blobHashOf(new Uint8Array()));
    });
  });

  describe('观测身份 — newCaptureId', () => {
    it('每次生成都不同', () => {
      expect(newCaptureId()).not.toBe(newCaptureId());
    });

    it('行内 id 为空直接报错，不用空串冒充身份', () => {
      expect(() => captureIdFromRow('', 'raw_captures.id')).toThrow(MalformedArchiveRowError);
    });
  });

  describe('碰撞防御 — assertSameBlobContent', () => {
    it('同字节同 contentType 通过', () => {
      expect(() =>
        assertSameBlobContent(
          { contentType: 'text/html', bytes: bytesOf('same') },
          { contentType: 'text/html', bytes: bytesOf('same') },
        ),
      ).not.toThrow();
    });

    it('同 hash 不同字节抛 BlobCollisionError', () => {
      expect(() =>
        assertSameBlobContent(
          { contentType: 'text/html', bytes: bytesOf('collide-me') },
          { contentType: 'text/html', bytes: bytesOf('collide-YOU') },
        ),
      ).toThrow(BlobCollisionError);
    });

    it('同字节不同 contentType 抛 BlobContentTypeConflictError', () => {
      expect(() =>
        assertSameBlobContent(
          { contentType: 'text/html', bytes: bytesOf('interpreted-twice') },
          { contentType: 'text/plain', bytes: bytesOf('interpreted-twice') },
        ),
      ).toThrow(BlobContentTypeConflictError);
    });
  });

  describe('sameBytes', () => {
    it('长度不同 / 内容不同均为 false，相同为 true', () => {
      expect(sameBytes(bytesOf('ab'), bytesOf('ab'))).toBe(true);
      expect(sameBytes(bytesOf('ab'), bytesOf('abc'))).toBe(false);
      expect(sameBytes(bytesOf('ab'), bytesOf('ac'))).toBe(false);
    });
  });

  describe('metadata 收窄 — toMetadata', () => {
    it('字符串映射原样保留并冻结', () => {
      const meta = toMetadata({ sourceId: 's1', lane: 'crawl' });
      expect(meta).toEqual({ sourceId: 's1', lane: 'crawl' });
      expect(Object.isFrozen(meta)).toBe(true);
    });

    it('null / undefined 视作空映射', () => {
      expect(toMetadata(null)).toEqual({});
      expect(toMetadata(undefined)).toEqual({});
    });

    it('非字符串值是脏数据，报错而不是静默丢弃', () => {
      expect(() => toMetadata({ count: 1 })).toThrow(MalformedArchiveRowError);
      expect(() => toMetadata(['not', 'an', 'object'])).toThrow(MalformedArchiveRowError);
      expect(() => toMetadata('not-an-object')).toThrow(MalformedArchiveRowError);
    });
  });

  describe('观测排序与最早采集', () => {
    const capture = (id: string, capturedAt: string): RawCapture => ({
      id: unsafeCaptureId(id),
      blobHash: unsafeSnapshotId('0'.repeat(64)),
      origin: `https://${id}.mm`,
      capturedAt: new Date(capturedAt),
      metadata: {},
    });

    it('capturedAt 升序，同刻按 id', () => {
      const list = [capture('b', '2026-08-02T00:00:00Z'), capture('a', '2026-08-01T00:00:00Z')];
      expect([...list].sort(compareCapturesAsc).map((c) => c.id)).toEqual(['a', 'b']);
    });

    it('earliestCapture 取最早一条；无观测时抛 OrphanBlobError', () => {
      const hash = unsafeSnapshotId('1'.repeat(64));
      const late = capture('late', '2026-08-09T00:00:00Z');
      const early = capture('early', '2026-08-01T00:00:00Z');
      expect(earliestCapture(hash, [late, early])).toBe(early);
      expect(() => earliestCapture(hash, [])).toThrow(OrphanBlobError);
    });

    it('兼容投影取自被指定的那一条观测', () => {
      const hash = unsafeSnapshotId('2'.repeat(64));
      const view = toLegacySnapshot(
        { hash, contentType: 'text/html', bytes: bytesOf('view') },
        capture('one', '2026-08-01T00:00:00Z'),
      );
      expect(view.id).toBe(hash);
      expect(view.origin).toBe('https://one.mm');
      expect(view.capturedAt.toISOString()).toBe('2026-08-01T00:00:00.000Z');
    });
  });

  describe('旧 raw_snapshots 映射（additive migration）', () => {
    const legacyRow = (): LegacySnapshotRow => ({
      id: 'c'.repeat(64),
      contentType: 'text/html',
      bytes: bytesOf('<html>legacy</html>'),
      capturedAt: new Date('2026-07-01T00:00:00Z'),
      origin: 'https://legacy.mm/x',
      meta: { sourceId: 'legacy-source', rawHash: 'c'.repeat(64) },
    });

    it('字节与 contentType 原样保留为内容身份', () => {
      const blob = legacyBlobOf(legacyRow());
      expect(blob.hash).toBe('c'.repeat(64));
      expect(blob.contentType).toBe('text/html');
      expect(new TextDecoder().decode(blob.bytes)).toBe('<html>legacy</html>');
    });

    it('capturedAt / origin / meta 无损映射为一条观测，旧 id 继续可解析', () => {
      const capture = legacyCaptureOf(legacyRow());
      expect(capture.id).toBe('c'.repeat(64)); // 旧 id 既是内容哈希也是当时的存档引用
      expect(capture.blobHash).toBe('c'.repeat(64));
      expect(capture.origin).toBe('https://legacy.mm/x');
      expect(capture.capturedAt.toISOString()).toBe('2026-07-01T00:00:00.000Z');
      expect(capture.metadata).toEqual({ sourceId: 'legacy-source', rawHash: 'c'.repeat(64) });
    });

    it('旧内容在新表回填后可继续接受新观测（共享同一个 blob）', async () => {
      const archive = new MemoryArchive();
      const bytes = bytesOf(`<html>backfill ${randomUUID()}</html>`);
      const hash = blobHashOf(bytes);
      await archive.putBlob({ contentType: 'text/html', bytes });
      const capture = await archive.recordCapture(hash, {
        origin: 'https://new.mm/x',
        capturedAt: new Date('2026-09-01T00:00:00Z'),
      });
      expect(capture.blobHash).toBe(hash);
      expect((await archive.capturesOf(hash)).map((c) => c.origin)).toEqual(['https://new.mm/x']);
    });
  });
});
