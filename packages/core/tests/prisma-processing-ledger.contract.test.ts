import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PrismaStore, processingKeyOf } from '../src/index.js';
import { PrismaClient } from '../src/store/generated/prisma/client.js';
import { PrismaPg } from '@prisma/adapter-pg';
import { runProcessingLedgerContractSuite } from './processing-ledger-contract.test.js';
import { unsafeSnapshotId } from '../src/types/unsafe-brand.js';

/**
 * PrismaProcessingLedger 的契约测试 —— 与 MemoryProcessingLedger 跑同一套断言。
 * 用 MM_TEST_DATABASE_URL 门控：未配置时整套跳过（本地/CI 无数据库不红）。
 *
 * P0-01 的核心验收在这里：处理状态必须穿透持久化边界 ——
 * 换一个实例（模拟进程重启）仍能读到崩溃遗留的状态。
 *
 * 测试隔离（P0-03）：台账只有幂等键、没有 delete，fixture key 跨用例复用会让
 * 上一个用例的终态结论泄漏进下一个用例（终态短路 + attempts 累加）。
 * 这里给每次运行一段 runTag 前缀（用例内部再各自加随机段），跑完按前缀清理。
 */
const url = process.env['MM_TEST_DATABASE_URL'];

const suite = url ? describe : describe.skip;

const runTag = `ledger-${randomUUID().slice(0, 8)}:`;

suite('PrismaProcessingLedger 契约（MM_TEST_DATABASE_URL 门控）', () => {
  const store = new PrismaStore({ databaseUrl: url! });

  runProcessingLedgerContractSuite(() => store.processingLedger, { keyPrefix: runTag });

  it('状态穿透持久化边界：新实例（模拟进程重启）读到崩溃遗留的 PROCESSING 并恢复', async () => {
    const snap = unsafeSnapshotId('c'.repeat(64));
    const key = processingKeyOf(`${runTag}restart-src`, 'restart-hash');

    // 「进程 1」：认领后崩溃 —— 没有任何完成/失败登记
    const proc1 = new PrismaStore({ databaseUrl: url! });
    try {
      await proc1.processingLedger.receive({
        key,
        sourceId: 'restart-src',
        rawHash: 'restart-hash',
      });
      const claimed = await proc1.processingLedger.begin(key, { snapshotId: snap });
      expect(claimed!.state).toBe('PROCESSING');
    } finally {
      await proc1.disconnect();
    }

    // 「进程 2」：全新客户端实例（不共享任何内存）必须看到 PROCESSING 并能恢复
    const proc2 = new PrismaStore({ databaseUrl: url! });
    try {
      const seen = await proc2.processingLedger.get(key);
      expect(seen).not.toBeNull();
      expect(seen!.state).toBe('PROCESSING');
      expect(seen!.attempts).toBe(1);

      const recovered = await proc2.processingLedger.begin(key, { snapshotId: snap });
      expect(recovered).not.toBeNull();
      expect(recovered!.state).toBe('PROCESSING');
      expect(recovered!.attempts).toBe(2);
    } finally {
      await proc2.disconnect();
    }
  });

  afterAll(async () => {
    // 只清理本次运行造出的台账行（按 runTag 前缀；生产台账本身无 delete）
    const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    try {
      await client.processingRecord.deleteMany({ where: { key: { startsWith: runTag } } });
    } finally {
      await client.$disconnect();
      await store.disconnect();
    }
  });
});
