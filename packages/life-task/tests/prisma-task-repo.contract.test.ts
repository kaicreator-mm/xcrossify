import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
// 生成客户端经 core 公开桶唯一出口拿到（铁律 9 的下游形态）
import { Prisma, PrismaClient } from '@xcrossify/core';
import { PrismaTaskRepository, type TaskRepository } from '../src/index.js';
import { runTaskRepositoryContractSuite } from './task-repo.contract.test.js';

/**
 * PrismaTaskRepository 契约测试（P1-07）—— 与 MemoryTaskRepository 跑同一套
 * 共享断言。用 MM_TEST_DATABASE_URL 门控：未配置时整套跳过（本地/CI 无数据库不红）。
 *
 * 本文件补真库才能证明的事：
 *   - 9 张任务表真实成列（P1-06 的加性迁移落在 xcrossify_test）；
 *   - 持久化穿透边界：新实例（模拟进程重启）读得到已有上下文/任务包/证据；
 *   - LocationRef 可空 JSON 列在清空时显式落 NULL（DbNull），不留残值。
 *
 * 测试隔离（沿用 P0-03 模式）：runTag 是用户标识命名空间前缀，跑完按前缀清理
 * 本次运行写入的全部任务行（任务表可删，不同于 append-only 的存档表）。
 */
const url = process.env['MM_TEST_DATABASE_URL'];

const suite = url ? describe : describe.skip;

/** 本次运行专属前缀：既是用例隔离的命名空间，也是跑完清理的选择器。 */
const runTag = `repo-${randomUUID().slice(0, 8)}:`;

/** P1-06 落地的任务表（存在性断言用）。 */
const TASK_TABLES = [
  'user_contexts',
  'task_packs',
  'task_steps',
  'task_evidence_refs',
  'saved_places',
  'saved_contacts',
  'reminders',
  'task_corrections',
  'help_requests',
] as const;

/** 清理顺序：task_steps 对 task_packs 是 RESTRICT 外键，必须先删子表。 */
const CLEANUP_ORDER = [
  'task_steps',
  'task_evidence_refs',
  'task_packs',
  'user_contexts',
  'saved_places',
  'saved_contacts',
  'reminders',
  'task_corrections',
  'help_requests',
] as const;

suite('PrismaTaskRepository 契约（MM_TEST_DATABASE_URL 门控）', () => {
  const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  const makeRepo = async (): Promise<TaskRepository> => new PrismaTaskRepository(client);

  // 与内存实现同一套断言（往返 / 非法拒绝 / 并发写）
  runTaskRepositoryContractSuite(makeRepo, { runTag });

  it('P1-06 加性迁移：9 张任务表在测试库真实存在', async () => {
    const rows = await client.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public'
    `;
    const names = new Set(rows.map((r) => r.tablename));
    for (const table of TASK_TABLES) {
      expect(names.has(table), `缺少任务表：${table}`).toBe(true);
    }
  });

  it('持久化穿透边界：新实例（模拟进程重启）读得到既有上下文与任务包', async () => {
    const first = await makeRepo();
    const userId = `${runTag}restart`;
    const packId = `p-restart-${randomUUID().slice(0, 6)}`;
    expect(
      await first.putUserContext(userId, {
        preferredLanguage: 'zh-CN',
        nationality: null,
        arrivalDate: '2026-09-10',
        locations: { current: null, home: { provider: 'city-location', id: 'poi-yangon' }, office: null },
        sim: { state: 'IN_PROGRESS' },
        payment: { state: 'UNKNOWN', availableMethods: [] },
      }),
    ).toMatchObject({ ok: true });
    expect(
      await first.createTaskPack(userId, {
        id: packId,
        version: 1,
        titleKey: 'pack.first72',
        steps: [
          { id: 's1', packId, order: 1, titleKey: 'step.1', state: 'DONE', blockedReason: null },
          { id: 's2', packId, order: 2, titleKey: 'step.2', state: 'TODO', blockedReason: null },
        ],
      }),
    ).toMatchObject({ ok: true, changed: true });
    expect(
      await first.putStepEvidence(userId, packId, 's2', [
        {
          evidenceId: 'card-restart',
          kind: 'CONNECTIVITY',
          sourceRef: 'https://example.invalid/carrier',
          observedAt: '2026-09-11T00:00:00Z',
          expiresAt: null,
        },
      ]),
    ).toMatchObject({ ok: true });

    // 「进程 2」：全新实例（同一个客户端、不同的仓储对象）读同一批行
    const second = await makeRepo();
    const context = await second.getUserContext(userId);
    expect(context?.preferredLanguage).toBe('zh-CN');
    expect(context?.arrivalDate?.toISOString()).toBe('2026-09-10T00:00:00.000Z');
    const pack = await second.getTaskPack(userId, packId);
    expect(pack?.steps.map((s) => s.state)).toEqual(['DONE', 'TODO']);
    const refs = await second.getStepEvidence(userId, packId, 's2');
    expect(refs.map((r) => r.evidenceId)).toEqual(['card-restart']);

    // 步骤状态在重启后仍按转移表裁决（持久化的状态机器，不是内存里的）
    expect(await second.transitionTaskStep(userId, packId, 's2', 'IN_PROGRESS'))
      .toMatchObject({ ok: true, changed: true });
    expect(await second.transitionTaskStep(userId, packId, 's2', 'DONE'))
      .toMatchObject({ ok: true, changed: true });
    // DONE 不可隐式重开
    expect(await second.transitionTaskStep(userId, packId, 's2', 'TODO'))
      .toMatchObject({ ok: false, code: 'ILLEGAL_TRANSITION' });
  });

  it('可空 LocationRef JSON 列：清空时显式落 NULL（DbNull），不留残值', async () => {
    const repo = await makeRepo();
    const userId = `${runTag}dbnull`;
    expect(
      await repo.putUserContext(userId, {
        preferredLanguage: 'en',
        nationality: null,
        arrivalDate: null,
        locations: {
          current: { provider: 'city-location', id: 'poi-a' },
          home: null,
          office: null,
        },
        sim: { state: 'READY' },
        payment: { state: 'READY', availableMethods: ['CASH'] },
      }),
    ).toMatchObject({ ok: true });

    const rows = await client.$queryRaw<{ current_location: unknown; home_location: unknown }[]>`
      SELECT current_location, home_location FROM user_contexts WHERE user_id = ${userId}
    `;
    expect(rows.length).toBe(1);
    expect(rows[0]?.home_location).toBeNull();
    expect(rows[0]?.current_location).not.toBeNull();

    // 整行替换清空 current 后，列必须真的回 NULL（不能留下一次的残值）
    expect(
      await repo.putUserContext(userId, {
        preferredLanguage: 'en',
        nationality: null,
        arrivalDate: null,
        locations: { current: null, home: null, office: null },
        sim: { state: 'READY' },
        payment: { state: 'READY', availableMethods: ['CASH'] },
      }),
    ).toMatchObject({ ok: true });
    const cleared = await client.$queryRaw<{ current_location: unknown }[]>`
      SELECT current_location FROM user_contexts WHERE user_id = ${userId}
    `;
    expect(cleared[0]?.current_location).toBeNull();
  });

  afterAll(async () => {
    try {
      // 任务表可删：按本次 runTag 前缀清掉全部行，重复运行之间不共享数据
      for (const table of CLEANUP_ORDER) {
        await client.$executeRaw`DELETE FROM ${Prisma.raw(`"${table}"`)} WHERE user_id LIKE ${`${runTag}%`}`;
      }
    } finally {
      await client.$disconnect();
    }
  });
});
