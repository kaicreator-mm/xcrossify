import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  AuditAccessDenied,
  MemoryOperationalAudit,
  assertValidAuditBoundary,
  validateOperationalAuditEvent,
  type AuditAccessGrant,
  type AuditBoundary,
  type OperationalAudit,
  type StampedOperationalAuditEvent,
} from '../src/index.js';

/**
 * P0-07 受限操作审计 —— OperationalAudit 契约套件（通道二）。
 *
 * 内存实现与生产持久化实现（PrismaAuditLog）必须通过同一套断言：白名单校验、
 * 保留边界、访问边界三件事在任何实现里都不得放宽 —— 放宽一条，分流承诺即失效。
 * 真库侧由 prisma-audit.contract.test.ts 用 MM_TEST_DATABASE_URL 门控复用
 * （与 processing-ledger-contract.test.ts 同构）。
 *
 * 测试隔离：本套件的 fixture 一律带「本次运行标记 + 用例标记」（clientRef /
 * sourceId 前缀）。真库上表是共享的，读回后按标记过滤 —— 断言不得依赖
 * 「表里只有本次写入的行」；purgeExpired 作用于全表，故只断言「本次的行」的结果。
 */

export interface OperationalAuditSuiteOptions {
  /** 本次运行的标记前缀：真库侧用它 afterAll 清理，也用于读回过滤。 */
  readonly runTag?: string;
}

export function runOperationalAuditContractSuite(
  makeAudit: (boundary?: AuditBoundary) => OperationalAudit,
  opts: OperationalAuditSuiteOptions = {},
): void {
  const runTag = opts.runTag ?? '';
  const OPS: AuditAccessGrant = { role: 'OPS', purpose: '翻译质量复核' };

  /** 每个用例一段独立标记：真库上用例之间不共享行，读回也只认自己的行。 */
  const caseTag = (): string => `${runTag}${randomUUID().slice(0, 8)}:`;

  /** 本次标记只打在关联 ID 上（clientRef / sourceId）—— 过滤读回结果的锚点。 */
  const owns = (tag: string, e: StampedOperationalAuditEvent): boolean =>
    (e.kind === 'TRANSLATION_REQUEST' ? e.clientRef : e.sourceId).startsWith(tag);

  /**
   * 越权读取的实现无关断言：内存实现同步抛、持久化实现异步 reject ——
   * 两者都必须抛 AuditAccessDenied，调用方不得按「同步/异步」分叉判定。
   */
  async function expectAccessDenied(run: () => unknown): Promise<void> {
    let thrown: unknown;
    try {
      await run();
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(AuditAccessDenied);
  }

  async function mine(
    audit: OperationalAudit,
    tag: string,
  ): Promise<readonly StampedOperationalAuditEvent[]> {
    const events = await audit.entries(OPS);
    return events.filter((e) => owns(tag, e));
  }

  function translationEvent(tag: string, overrides: Record<string, unknown> = {}): unknown {
    return {
      kind: 'TRANSLATION_REQUEST',
      sceneId: 'contract-review',
      sourceText: '租房合同第三条款原文',
      hitRate: 0.62,
      handedToHuman: true,
      clientRef: `${tag}req-1`,
      retentionDays: 30,
      ...overrides,
    };
  }

  function monitorEvent(tag: string, overrides: Record<string, unknown> = {}): unknown {
    return {
      kind: 'MONITOR_SKIP',
      sourceId: `${tag}src-1`,
      url: 'https://mm.example/doc',
      reason: 'MONITOR_TIER_NOT_ALLOWED',
      detail: '抽取失败：无日期',
      retentionDays: 30,
      ...overrides,
    };
  }

  describe('OperationalAudit 契约（P0-07）— 白名单 · 保留边界 · 访问边界', () => {
    it('两类事件落库/读取无损：受限字段（原文 · clientRef · URL · 排障细节）原样往返', async () => {
      const audit = makeAudit();
      const tag = caseTag();
      const at = new Date('2026-03-01T10:00:00Z');

      expect(await audit.record(translationEvent(tag, { at }))).toEqual({ ok: true });
      expect(await audit.record(monitorEvent(tag, { at }))).toEqual({ ok: true });

      const events = await mine(audit, tag);
      expect(events).toHaveLength(2);
      const translation = events.find((e) => e.kind === 'TRANSLATION_REQUEST');
      expect(translation).toMatchObject({
        sceneId: 'contract-review',
        sourceText: '租房合同第三条款原文',
        hitRate: 0.62,
        handedToHuman: true,
        clientRef: `${tag}req-1`,
        retentionDays: 30,
      });
      const skip = events.find((e) => e.kind === 'MONITOR_SKIP');
      expect(skip).toMatchObject({
        sourceId: `${tag}src-1`,
        url: 'https://mm.example/doc',
        reason: 'MONITOR_TIER_NOT_ALLOWED',
        detail: '抽取失败：无日期',
        retentionDays: 30,
      });
      // 事件时间原样往返（不是「读回来的那一刻」）
      expect(translation?.at.toISOString()).toBe(at.toISOString());
      expect(skip?.at.toISOString()).toBe(at.toISOString());
    });

    it('未给 at → 落库时补时间戳（读回是合法时刻，不晚于当前）', async () => {
      const audit = makeAudit();
      const tag = caseTag();
      const before = Date.now();
      expect(await audit.record(translationEvent(tag))).toEqual({ ok: true });

      const [event] = await mine(audit, tag);
      expect(event).toBeDefined();
      expect(Number.isFinite(event!.at.getTime())).toBe(true);
      expect(event!.at.getTime()).toBeGreaterThanOrEqual(before - 1000);
      expect(event!.at.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    });

    it('保留期缺失即拒收（retention missing 是确定失败，不是默认可选项）且不落库', async () => {
      const audit = makeAudit();
      const tag = caseTag();
      const { retentionDays: _omitted, ...noRetention } = translationEvent(tag) as Record<
        string,
        unknown
      >;
      void _omitted;

      const result = await audit.record(noRetention);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe('AUDIT_RETENTION_MISSING:retentionDays');
      expect(await mine(audit, tag)).toHaveLength(0);
    });

    it('保留期不得超过 sink 边界上限，且写入前就被拒（不留半条脏行）', async () => {
      const audit = makeAudit({ maxRetentionDays: 30, accessRoles: ['OPS'] });
      const tag = caseTag();

      const result = await audit.record(translationEvent(tag, { retentionDays: 31 }));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toContain('maxRetentionDays');
      expect(await mine(audit, tag)).toHaveLength(0);
    });

    it('白名单外键一律结构性拒收：原文以外的身份/凭据根本进不来', async () => {
      const audit = makeAudit();
      const tag = caseTag();
      const forbidden: readonly string[] = [
        'rawText',
        'sessionId',
        'userId',
        'ip',
        'correlationId',
        'password',
        'otp',
        'cardNumber',
        'cvv',
        'passportNumber',
        'govAccount',
      ];

      for (const key of forbidden) {
        const result = await audit.record(translationEvent(tag, { [key]: 'secret' }));
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.reason).toBe(`AUDIT_FORBIDDEN_FIELD:${key}`);
      }
      expect(await mine(audit, tag)).toHaveLength(0);
    });

    it('拒收不抛错：非对象 / 未知 kind / 非法字段值都返回结构化失败', async () => {
      const audit = makeAudit();
      const tag = caseTag();
      expect((await audit.record('not-an-event')).ok).toBe(false);
      expect((await audit.record({ kind: 'SOMETHING_ELSE' })).ok).toBe(false);
      // 排障 detail 只能是文本；reason 只能是编码（自由文本是原文偷渡的常见路径）
      expect((await audit.record(monitorEvent(tag, { reason: '排障说明' }))).ok).toBe(false);
      expect((await audit.record(monitorEvent(tag, { detail: 42 }))).ok).toBe(false);
      expect(await mine(audit, tag)).toHaveLength(0);
    });

    it('访问边界：越权角色 / 无用途 / 空白用途都不得读取，抛 AuditAccessDenied', async () => {
      const audit = makeAudit({ maxRetentionDays: 90, accessRoles: ['PRIVACY_OFFICER'] });
      const tag = caseTag();
      expect(await audit.record(translationEvent(tag))).toEqual({ ok: true });

      await expectAccessDenied(() => audit.entries({ role: 'OPS', purpose: '排障' }));
      await expectAccessDenied(() => audit.entries({ role: 'PRIVACY_OFFICER', purpose: '' }));
      await expectAccessDenied(() => audit.entries({ role: 'PRIVACY_OFFICER', purpose: '   ' }));
      // 授权角色 + 非空用途：拿得到
      const granted = await audit.entries({ role: 'PRIVACY_OFFICER', purpose: '合规抽查' });
      expect(granted.filter((e) => owns(tag, e))).toHaveLength(1);
    });

    it('保留边界执行：purgeExpired 只清除已过期条目，未过期的仍在', async () => {
      const audit = makeAudit();
      const tag = caseTag();
      const now = new Date('2026-06-01T00:00:00Z');
      // 7 天保留 + 事件在 30 天前 = 已过期；30 天保留 + 事件在 1 天前 = 未过期
      expect(
        await audit.record(
          translationEvent(tag, {
            clientRef: `${tag}expired`,
            retentionDays: 7,
            at: new Date('2026-05-02T00:00:00Z'),
          }),
        ),
      ).toEqual({ ok: true });
      expect(
        await audit.record(
          translationEvent(tag, {
            clientRef: `${tag}kept`,
            retentionDays: 30,
            at: new Date('2026-05-31T00:00:00Z'),
          }),
        ),
      ).toEqual({ ok: true });
      expect(await mine(audit, tag)).toHaveLength(2);

      const removed = await audit.purgeExpired(now);
      expect(removed).toBeGreaterThanOrEqual(1);

      const left = await mine(audit, tag);
      expect(left).toHaveLength(1);
      const kept = left[0];
      expect(kept?.kind).toBe('TRANSLATION_REQUEST');
      if (kept?.kind === 'TRANSLATION_REQUEST') expect(kept.clientRef).toBe(`${tag}kept`);

      // 二次执行幂等：本次的行已无过期项
      await audit.purgeExpired(now);
      expect(await mine(audit, tag)).toHaveLength(1);
    });

    it('非法边界在构造 sink 时就拒绝（不猜默认值）', () => {
      expect(() => makeAudit({ maxRetentionDays: 0, accessRoles: ['OPS'] })).toThrow();
      expect(() => makeAudit({ maxRetentionDays: 1.5, accessRoles: ['OPS'] })).toThrow();
      expect(() => assertValidAuditBoundary({ maxRetentionDays: -1, accessRoles: [] })).toThrow();
    });
  });
}

// 校验器自身的不变量（纯函数，不经存储）：白名单拒绝理由必须能被调用方区分。
describe('审计事件校验器（P0-07）', () => {
  it('拒绝理由确定性且可区分：缺失保留期 / 越界保留期 / 契约外字段', () => {
    const boundary = { maxRetentionDays: 30, accessRoles: ['OPS'] as const };
    const base = {
      kind: 'MONITOR_SKIP',
      sourceId: 's-1',
      url: 'https://mm.example/doc',
      reason: 'MONITOR_NO_DATE',
      detail: '',
      retentionDays: 1,
    };
    expect(validateOperationalAuditEvent(base, boundary).ok).toBe(true);
    expect(validateOperationalAuditEvent({ ...base, retentionDays: 31 }, boundary)).toEqual({
      ok: false,
      reason: 'AUDIT_RETENTION_EXCEEDS_MAX:maxRetentionDays=30',
    });
    const { retentionDays: _dropped, ...missingRetention } = base;
    void _dropped;
    expect(validateOperationalAuditEvent(missingRetention, boundary)).toEqual({
      ok: false,
      reason: 'AUDIT_RETENTION_MISSING:retentionDays',
    });
    expect(validateOperationalAuditEvent({ ...base, password: 'x' }, boundary)).toEqual({
      ok: false,
      reason: 'AUDIT_FORBIDDEN_FIELD:password',
    });
  });
});

// 内存实现跑同一套契约断言（工厂必须转交边界：套件里有边界相关用例）
runOperationalAuditContractSuite((boundary) => new MemoryOperationalAudit(boundary));
