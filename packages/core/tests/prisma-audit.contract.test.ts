import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  DEFAULT_AUDIT_BOUNDARY,
  MemoryProductAnalytics,
  PrismaAuditLog,
  PrismaStore,
  type AuditAccessGrant,
  type AuditBoundary,
} from '../src/index.js';
import { PrismaClient } from '../src/store/generated/prisma/client.js';
import { runOperationalAuditContractSuite } from './operational-audit-contract.test.js';

/**
 * P0-07 受限操作审计的持久化实现契约测试（MM_TEST_DATABASE_URL 门控）。
 *
 * 与 MemoryOperationalAudit / NullOperationalAudit 共用同一套契约断言
 * （operational-audit-contract.test.ts）；本文件补真库才能证明的事：
 *   - 边界元数据真的成列（retention_days / expires_at / access_roles 不可缺省）；
 *   - 审计与产品分析物理分表：受限原文进不了 telemetry_events；
 *   - 拒收事件在 SQL 之前被拦，表里连脏行都没有；
 *   - 读取侧 fail-closed：被绕过 core 写进来的行不得冒充合法审计事件；
 *   - 状态穿透持久化边界：换实例（模拟进程重启）仍能读到受限事件。
 *
 * 测试隔离（沿用 P0-03 模式）：fixture 全部带本次运行的 runTag（写在
 * clientRef / sourceId / 原文里），跑完按标记清理 —— 真库上表是共享的。
 */
const url = process.env['MM_TEST_DATABASE_URL'];

const suite = url ? describe : describe.skip;

/** 本次运行专属标记：既是用例隔离的命名空间，也是跑完清理的选择器。 */
const runTag = `audit-${randomUUID().slice(0, 8)}:`;

const OPS: AuditAccessGrant = { role: 'OPS', purpose: '翻译质量复核' };

suite('PrismaAuditLog 契约（MM_TEST_DATABASE_URL 门控）', () => {
  const store = new PrismaStore({ databaseUrl: url! });
  /** 与 store 分开的原始客户端：只用于核对列值与清理 fixture（不经 core 写路径）。 */
  const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  const makeAudit = (boundary?: AuditBoundary): PrismaAuditLog =>
    new PrismaAuditLog(client, boundary);

  // 与内存实现同一套断言（含白名单 / 保留边界 / 访问边界）
  runOperationalAuditContractSuite(makeAudit, { runTag });

  it('边界元数据显式成列且不可缺省（retention_days / expires_at / access_roles）', async () => {
    const at = new Date('2026-03-01T00:00:00Z');
    const tagged = `${runTag}meta`;
    expect(
      await store.audit.record({
        kind: 'TRANSLATION_REQUEST',
        sceneId: 'contract-review',
        sourceText: `边界元数据用例原文 ${tagged}`,
        hitRate: 0.5,
        handedToHuman: true,
        clientRef: tagged,
        retentionDays: 30,
        at,
      }),
    ).toEqual({ ok: true });

    const [row] = await client.$queryRaw<
      { retention_days: number; expires_at: Date; event_at: Date; access_roles: string[] }[]
    >`SELECT retention_days, expires_at, event_at, access_roles
        FROM operational_audit_events WHERE payload::text LIKE ${`%${tagged}%`}`;
    expect(row).toBeDefined();
    expect(row!.retention_days).toBe(30);
    expect(row!.event_at.toISOString()).toBe(at.toISOString());
    // expires_at = event_at + retention_days —— purgeExpired 的唯一依据
    expect(row!.expires_at.getTime() - row!.event_at.getTime()).toBe(30 * 24 * 60 * 60 * 1000);
    expect(row!.access_roles).toEqual([...DEFAULT_AUDIT_BOUNDARY.accessRoles]);

    // 标量边界列一律不可为空：保留期与过期时刻不是「部署期口头约定」。
    // （access_roles 是 Prisma 的标量列表列，Postgres 侧恒为 nullable，
    //   其「写入必落值」由上面这行断言保证，与 subjects.aliases 同一形态。）
    const columns = await client.$queryRaw<{ column_name: string; is_nullable: string }[]>`
      SELECT column_name, is_nullable FROM information_schema.columns
      WHERE table_name = 'operational_audit_events'
        AND column_name IN ('event_at', 'retention_days', 'expires_at')`;
    expect(columns).toHaveLength(3);
    expect(columns.every((c) => c.is_nullable === 'NO')).toBe(true);
  });

  it('物理分表：受限原文只进 operational_audit_events，telemetry_events 里没有任何一行', async () => {
    const tables = await client.$queryRaw<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_name IN ('telemetry_events', 'operational_audit_events')
      ORDER BY table_name`;
    expect(tables.map((t) => t.table_name)).toEqual([
      'operational_audit_events',
      'telemetry_events',
    ]);

    const marker = `${runTag}split`;
    expect(
      await store.audit.record({
        kind: 'TRANSLATION_REQUEST',
        sceneId: 'contract-review',
        sourceText: `分表用例原文 ${marker}`,
        hitRate: 0.5,
        handedToHuman: false,
        clientRef: marker,
        retentionDays: 7,
      }),
    ).toEqual({ ok: true });

    // 分析表里不得出现任何含该标记的行（原文/关联 ID 都不许进分析侧）
    const inAudit = await client.$queryRaw<{ count: bigint }[]>`
      SELECT count(*) FROM operational_audit_events WHERE payload::text LIKE ${`%${marker}%`}`;
    const inAnalytics = await client.$queryRaw<{ count: bigint }[]>`
      SELECT count(*) FROM telemetry_events WHERE payload::text LIKE ${`%${marker}%`}`;
    expect(Number(inAudit[0]!.count)).toBe(1);
    expect(Number(inAnalytics[0]!.count)).toBe(0);

    // 同一份受限载荷：审计通道收下，产品分析通道结构化拒收 ——
    // 通道不对称是设计本身（原文与 clientRef 只允许存在于审计侧）。
    const analytics = new MemoryProductAnalytics();
    const refused = analytics.record({
      kind: 'TRANSLATION',
      sceneId: 'contract-review',
      hitRate: 0.5,
      handedToHuman: false,
      sourceText: `分表用例原文 ${marker}`,
      clientRef: marker,
    });
    expect(refused.ok).toBe(false);
    expect(analytics.all()).toHaveLength(0);
  });

  it('拒收事件在 SQL 之前被拦：表里连脏行都不会留下', async () => {
    const marker = `${runTag}rejected`;
    const rejected = await store.audit.record({
      kind: 'TRANSLATION_REQUEST',
      sceneId: 'contract-review',
      sourceText: `被拒用例原文 ${marker}`,
      hitRate: 0.5,
      handedToHuman: false,
      clientRef: marker,
      retentionDays: 7,
      password: 'p@ss', // 契约外字段：白名单在写入前拒绝
    });
    expect(rejected.ok).toBe(false);

    const rows = await client.$queryRaw<{ count: bigint }[]>`
      SELECT count(*) FROM operational_audit_events WHERE payload::text LIKE ${`%${marker}%`}`;
    expect(Number(rows[0]!.count)).toBe(0);
  });

  it('读取侧 fail-closed：手写脏行（绕过 core）不得冒充合法审计事件', async () => {
    const marker = `${runTag}rogue`;
    const created = await client.operationalAuditEvent.create({
      data: {
        kind: 'TRANSLATION_REQUEST',
        eventAt: new Date('2026-03-01T00:00:00Z'),
        retentionDays: 30,
        expiresAt: new Date('2026-03-31T00:00:00Z'),
        accessRoles: [...DEFAULT_AUDIT_BOUNDARY.accessRoles],
        // 绕过 core 直接塞凭据字段：形状与合法行同构，白名单必须让它 fail-closed
        payload: {
          sceneId: 'contract-review',
          sourceText: '脏行原文',
          hitRate: 0.5,
          handedToHuman: true,
          clientRef: marker,
          password: 'p@ss',
        },
      },
    });
    try {
      await expect(store.audit.entries(OPS)).rejects.toThrow(/不满足事件契约/);
    } finally {
      await client.operationalAuditEvent.delete({ where: { id: created.id } });
    }
  });

  it('状态穿透持久化边界：新实例（模拟进程重启）读到崩溃前留下的受限事件', async () => {
    const marker = `${runTag}restart`;
    const at = new Date('2026-05-01T00:00:00Z');
    expect(
      await store.audit.record({
        kind: 'MONITOR_SKIP',
        sourceId: marker,
        url: 'https://mm.example/restart',
        reason: 'MONITOR_NO_DATE',
        detail: '重启用例排障细节',
        retentionDays: 15,
        at,
      }),
    ).toEqual({ ok: true });

    // 「进程 2」：全新客户端实例（不共享任何内存）必须读到同一行
    const restarted = new PrismaStore({ databaseUrl: url! });
    try {
      const events = await restarted.audit.entries(OPS);
      const found = events.filter((e) => e.kind === 'MONITOR_SKIP' && e.sourceId === marker);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({
        url: 'https://mm.example/restart',
        detail: '重启用例排障细节',
        retentionDays: 15,
      });
      expect(found[0]!.at.toISOString()).toBe(at.toISOString());
      // 越权读取在新实例上同样抛错（访问边界不随实例变化）
      await expect(restarted.audit.entries({ role: 'OPS', purpose: '' })).rejects.toThrow();
    } finally {
      await restarted.disconnect();
    }
  });

  afterAll(async () => {
    try {
      // 只清理本次运行造出的审计行（按 runTag 标记；审计端口本身没有 delete）
      const rows = await client.$queryRaw<{ id: string }[]>`
        SELECT id FROM operational_audit_events WHERE payload::text LIKE ${`%${runTag}%`}`;
      if (rows.length > 0) {
        await client.operationalAuditEvent.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
      }
    } finally {
      await client.$disconnect();
      await store.disconnect();
    }
  });
});
