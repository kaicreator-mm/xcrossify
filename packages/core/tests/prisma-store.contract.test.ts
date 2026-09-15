import { afterAll, describe } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PrismaStore, PrismaArchive } from '../src/index.js';
import { PrismaClient } from '../src/store/generated/prisma/client.js';
import { PrismaPg } from '@prisma/adapter-pg';
import { runStoreContractSuite } from './store-contract.test.js';

/**
 * PrismaStore 的契约测试 —— 与 MemoryStore 跑同一套断言。
 * 用 MM_TEST_DATABASE_URL 门控：未配置时整套跳过（本地/CI 无数据库不红）。
 *
 * 测试隔离（P0-03）：
 *   - 本文件只建一个 PrismaStore（不再每个用例一个连接池）；
 *   - fixture 全部带本次运行的 runTag 前缀，用例之间、重复运行之间都不共享行；
 *   - afterAll 按前缀清理本次造出的 Subject / FactCard / RawBlob / RawCapture
 *     （存档端口本身无 delete —— 铁律 11；清理只走测试侧原始客户端）。
 */
const url = process.env['MM_TEST_DATABASE_URL'];

const suite = url ? describe : describe.skip;

/** 本次运行专属前缀：既是用例隔离的命名空间，也是跑完清理的选择器。 */
const runTag = `contract-${randomUUID().slice(0, 8)}:`;

suite('PrismaStore 契约（MM_TEST_DATABASE_URL 门控）', () => {
  const store = new PrismaStore({ databaseUrl: url! });

  runStoreContractSuite(
    () => ({ store, archive: store.archive }),
    {
      // 同一 canonical 前缀下每次取一段随机后缀：真库上用例之间不共享行
      namespace: () => `${runTag}${randomUUID().slice(0, 6)}:`,
      // 存档字节里带 runTag：afterAll 才能按标记清掉本次写入的内容/观测
      contentTag: () => runTag,
    },
  );

  afterAll(async () => {
    const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    try {
      // 内容存档：先删观测（外键 Restrict），再删内容
      const blobs = await client.$queryRaw<{ hash: string }[]>`
        SELECT hash FROM raw_blobs WHERE encode(bytes, 'escape') LIKE ${`%${runTag}%`}
      `;
      const hashes = blobs.map((b) => b.hash);
      if (hashes.length > 0) {
        await client.rawCapture.deleteMany({ where: { blobHash: { in: hashes } } });
        await client.rawBlob.deleteMany({ where: { hash: { in: hashes } } });
      }
      // Subject / 卡片：先删卡片（外键），再删 Subject
      const subjects = await client.subject.findMany({
        where: { canonical: { startsWith: runTag } },
        select: { id: true },
      });
      const ids = subjects.map((s) => s.id);
      if (ids.length > 0) {
        await client.factCard.deleteMany({ where: { subjectId: { in: ids } } });
        await client.subject.deleteMany({ where: { id: { in: ids } } });
      }
    } finally {
      await client.$disconnect();
      await store.disconnect();
    }
  });
});

// 确保未配置时文件本身可加载、类型无误
void PrismaClient;
void PrismaPg;
void PrismaArchive;
