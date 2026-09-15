import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/store/generated/prisma/client.js';
import { PrismaStore, UnknownBlobError } from '../src/index.js';
import { unsafeSnapshotId } from '../src/types/unsafe-brand.js';

/**
 * P0-02 迁移兼容测试（MM_TEST_DATABASE_URL 门控）。
 *
 * 场景：拆分前写入 raw_snapshots 的存档（id = 内容哈希，capturedAt/origin/meta
 * 与内容混在一行）。迁移只做加法 —— 旧行不删不改，读路径仍能把旧行解析为
 * 「blob + 一条 capture」，字节与观测字段都不得损失。
 */
const url = process.env['MM_TEST_DATABASE_URL'];

const suite = url ? describe : describe.skip;

suite('P0-02 旧 raw_snapshots 迁移兼容（MM_TEST_DATABASE_URL 门控）', () => {
  // 每次运行用全新的内容与 id：同一测试库反复跑不互相影响。
  // 旧行的 id 就是内容哈希（拆分前的写入方式），内容里带随机值保证每次唯一。
  const legacyBytes = new TextEncoder().encode(`<html>legacy ${randomUUID()}</html>`);
  const legacyId = unsafeSnapshotId(
    createHash('sha256').update(legacyBytes).digest('hex'),
  );
  const legacyCapturedAt = new Date('2026-07-01T00:00:00Z');

  let client: PrismaClient;
  let store: PrismaStore;

  beforeAll(async () => {
    client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    store = new PrismaStore({ databaseUrl: url! });
    // 模拟迁移前留下的旧行（本测试自己造数据，不经 core 写入路径）
    await client.rawSnapshot.create({
      data: {
        id: legacyId,
        contentType: 'text/html',
        bytes: Buffer.from(legacyBytes),
        capturedAt: legacyCapturedAt,
        origin: 'https://legacy.mm/x',
        meta: { sourceId: 'legacy-source', rawHash: legacyId },
      },
    });
  });

  afterAll(async () => {
    // 只清理本次测试造出的 fixture 行（存档端口本身没有 delete）
    await client.rawCapture.deleteMany({ where: { blobHash: legacyId } });
    await client.rawBlob.deleteMany({ where: { hash: legacyId } });
    await client.rawSnapshot.deleteMany({ where: { id: legacyId } });
    await store.disconnect();
    await client.$disconnect();
  });

  it('旧快照字节完整可读（内容身份未因迁移丢失）', async () => {
    const blob = await store.archive.getBlob(legacyId);
    expect(blob?.hash).toBe(legacyId);
    expect(blob?.contentType).toBe('text/html');
    expect(new TextDecoder().decode(blob?.bytes)).toBe(
      new TextDecoder().decode(legacyBytes),
    );
    expect(await store.archive.hasBlob(legacyId)).toBe(true);
  });

  it('旧快照的观测字段无损映射为一条 capture，旧 id 仍可解析', async () => {
    const captures = await store.archive.capturesOf(legacyId);
    expect(captures).toHaveLength(1);
    const capture = captures[0]!;
    expect(capture.blobHash).toBe(legacyId);
    expect(capture.origin).toBe('https://legacy.mm/x');
    expect(capture.capturedAt.toISOString()).toBe(legacyCapturedAt.toISOString());
    expect(capture.metadata).toEqual({ sourceId: 'legacy-source', rawHash: legacyId });

    // 兼容视图（拆分前 put/get 的形状）取值与旧行一致
    const view = await store.archive.get(legacyId);
    expect(view?.id).toBe(legacyId);
    expect(view?.origin).toBe('https://legacy.mm/x');
    expect(view?.capturedAt.toISOString()).toBe(legacyCapturedAt.toISOString());
    expect(view?.meta).toEqual({ sourceId: 'legacy-source', rawHash: legacyId });
    expect(await store.archive.has(legacyId)).toBe(true);

    // 旧 capture id = 旧快照 id
    expect(await store.archive.getCapture(capture.id)).not.toBeNull();
  });

  it('未回填的旧内容不接受新观测（写路径不悬空引用）', async () => {
    await expect(
      store.archive.recordCapture(legacyId, { origin: 'https://new.mm/x' }),
    ).rejects.toThrow(UnknownBlobError);
  });

  it('回填后新旧观测共存于同一 blob，旧观测不被改写', async () => {
    // 回填 = 把旧行字节写入新内容表（内容身份幂等，hash 与旧 id 相同）
    const blob = await store.archive.putBlob({
      contentType: 'text/html',
      bytes: legacyBytes,
    });
    expect(blob.hash).toBe(legacyId);

    const added = await store.archive.recordCapture(legacyId, {
      origin: 'https://new.mm/x',
      capturedAt: new Date('2026-09-01T00:00:00Z'),
    });

    const captures = await store.archive.capturesOf(legacyId);
    expect(captures.map((c) => c.origin)).toEqual(['https://legacy.mm/x', 'https://new.mm/x']);
    expect(captures.some((c) => c.id === added.id)).toBe(true);
    const legacyCapture = captures.find((c) => c.origin === 'https://legacy.mm/x');
    expect(legacyCapture?.capturedAt.toISOString()).toBe(legacyCapturedAt.toISOString());
  });
});
