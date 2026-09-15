/**
 * T-107 埋点分层 — 无标识聚合层。
 * 世界的真相全量历史化（资产）；用户的行为只留无标识聚合计数（非轨迹）。
 *
 * P0-07 遥测/审计分流（本文件后两段）：
 *   ProductAnalytics    去标识产品分析 —— 结构上收不进原文与客户端身份；
 *   OperationalAudit    受限操作审计 —— 每条事件显式保留期，读取要授权。
 */

import { describe, expect, it } from 'vitest';
import {
  AuditAccessDenied,
  DEFAULT_AUDIT_BOUNDARY,
  MemoryAggregateTelemetry,
  MemoryMissLog,
  MemoryOperationalAudit,
  MemoryProductAnalytics,
  NullOperationalAudit,
  NullProductAnalytics,
  dayBucketOf,
} from '../src/index.js';

describe('T-107 聚合计数 — AggregateTelemetry', () => {
  it('increment 签名只有 metric / dimension / at —— 无身份参数（类型层保证）', async () => {
    const t = new MemoryAggregateTelemetry();
    // 编译通过即断言：签名中没有 userId / sessionId / IP 的位置。
    await t.increment('address_card.render', 'merchant:m-1');
    await t.increment('address_card.render', 'merchant:m-1');
    await t.increment('query.miss', 'category:bus');

    const all = await t.query({ from: new Date('2026-01-01T00:00:00Z'), to: new Date('2026-12-31T00:00:00Z') });
    const renders = all.filter((c) => c.metric === 'address_card.render');
    expect(renders).toHaveLength(1);
    expect(renders[0]?.count).toBe(2);
  });

  it('同 metric 不同 dimension 分开计数', async () => {
    const t = new MemoryAggregateTelemetry();
    await t.increment('query.miss', 'category:bus');
    await t.increment('query.miss', 'category:fx');
    await t.increment('query.miss', 'category:bus');

    const all = await t.query({ from: new Date('2026-01-01T00:00:00Z'), to: new Date('2026-12-31T00:00:00Z'), metric: 'query.miss' });
    expect(all).toHaveLength(2);
    expect(all.find((c) => c.dimension === 'category:bus')?.count).toBe(2);
    expect(all.find((c) => c.dimension === 'category:fx')?.count).toBe(1);
  });

  it('query 按日桶与时间范围过滤，跨日不串桶', async () => {
    const t = new MemoryAggregateTelemetry();
    await t.increment('m', 'd', new Date('2026-03-01T10:00:00Z'));
    await t.increment('m', 'd', new Date('2026-03-01T23:59:59Z'));
    await t.increment('m', 'd', new Date('2026-03-02T00:00:01Z'));

    const march1 = await t.query({ from: new Date('2026-03-01T00:00:00Z'), to: new Date('2026-03-01T23:59:59Z') });
    expect(march1).toHaveLength(1);
    expect(march1[0]?.bucket).toBe('2026-03-01');
    expect(march1[0]?.count).toBe(2);
  });

  it('dayBucketOf 只保留日粒度', () => {
    expect(dayBucketOf(new Date('2026-03-01T23:59:59.999Z'))).toBe('2026-03-01');
  });
});

describe('T-107 未命中原文 — MissLog', () => {
  it('时间参数是日粒度字符串而非 Date —— 类型层杜绝精确时间戳', async () => {
    const log = new MemoryMissLog();
    // record 的第二参是 'YYYY-MM-DD' 字符串：无法携带时分秒。
    await log.record('长途巴士 仰光 毛淡棉', '2026-03-01');
    await log.record('长途巴士 仰光 毛淡棉', '2026-03-01');
    await log.record('黑芝麻批发', '2026-03-01');
    await log.record('别家有的需求', '2026-03-02');

    const top = await log.topMisses('2026-03-01');
    expect(top).toEqual([
      { text: '长途巴士 仰光 毛淡棉', count: 2 },
      { text: '黑芝麻批发', count: 1 },
    ]);
  });

  it('topMisses 按频次降序且尊重 limit', async () => {
    const log = new MemoryMissLog();
    await log.record('a', '2026-03-01');
    await log.record('b', '2026-03-01');
    await log.record('b', '2026-03-01');
    const top = await log.topMisses('2026-03-01', 1);
    expect(top).toEqual([{ text: 'b', count: 2 }]);
  });

  it('不同日的记录互不合并 —— 日桶隔离', async () => {
    const log = new MemoryMissLog();
    await log.record('x', '2026-03-01');
    await log.record('x', '2026-03-02');
    expect(await log.topMisses('2026-03-01')).toEqual([{ text: 'x', count: 1 }]);
  });
});

// ---------------------------------------------------------------------------
// P0-07 去标识产品分析 —— ProductAnalytics
// ---------------------------------------------------------------------------

describe('P0-07 产品分析通道 — ProductAnalytics', () => {
  it('合法 QUERY 事件落库并补时间戳；事件键集合即契约（无原文、无身份位）', () => {
    const t = new MemoryProductAnalytics();
    const r = t.record({
      kind: 'QUERY',
      hit: true,
      channel: 'ASSISTANT',
      subjectId: 'subj-1',
      strongIntent: 'BUS',
      at: new Date('2026-03-01T10:00:00Z'),
    });
    expect(r).toEqual({ ok: true });

    const events = t.byKind('QUERY');
    expect(events).toHaveLength(1);
    // 键集合快照：契约里没有 rawText / clientRef / sessionId 的位置。
    expect(Object.keys(events[0] ?? {}).sort()).toEqual([
      'at',
      'channel',
      'hit',
      'kind',
      'strongIntent',
      'subjectId',
    ]);
  });

  it('analytics 结构性拒收用户原文：rawText / sourceText 进不了事件', () => {
    const t = new MemoryProductAnalytics();
    const withRawText = t.record({
      kind: 'QUERY',
      hit: false,
      channel: 'WEB',
      subjectId: null,
      strongIntent: null,
      // 旧契约字段 —— 分流后必须被拒。
      rawText: '今天黑芝麻价格多少',
    });
    expect(withRawText.ok).toBe(false);
    if (!withRawText.ok) expect(withRawText.reason).toContain('rawText');

    const withSourceText = t.record({
      kind: 'TRANSLATION',
      sceneId: 'contract-review',
      hitRate: 0.9,
      handedToHuman: false,
      sourceText: '合同原文',
    });
    expect(withSourceText.ok).toBe(false);
    if (!withSourceText.ok) expect(withSourceText.reason).toContain('sourceText');

    expect(t.all()).toHaveLength(0);
  });

  it('analytics 拒收稳定客户端身份：clientRef / sessionId / userId / ip / correlationId', () => {
    const t = new MemoryProductAnalytics();
    const base = {
      kind: 'QUERY' as const,
      hit: true,
      channel: 'API' as const,
      subjectId: null,
      strongIntent: null,
    };
    for (const key of ['clientRef', 'sessionId', 'userId', 'ip', 'correlationId']) {
      const r = t.record({ ...base, [key]: 'x-1' });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toContain(key);
    }
    expect(t.all()).toHaveLength(0);
  });

  it('analytics 结构性排除敏感凭据字段（password/OTP/支付/护照/政务）', () => {
    const t = new MemoryProductAnalytics();
    const base = {
      kind: 'CONTENT_VIEW' as const,
      path: '/rates/sesame',
      subjectId: null,
    };
    for (const key of ['password', 'otp', 'cardNumber', 'cvv', 'passportNumber', 'govAccount']) {
      const r = t.record({ ...base, [key]: 'secret' });
      expect(r.ok).toBe(false);
    }
    expect(t.all()).toHaveLength(0);
  });

  it('拒收未知 kind 与非法字段值（自由文本 reason、带查询串的 path、越界 hitRate）', () => {
    const t = new MemoryProductAnalytics();
    expect(t.record({ kind: 'EVERYTHING' }).ok).toBe(false);

    const freeTextReason = t.record({
      kind: 'NO_RECORD',
      subjectId: null,
      reason: '用户原话会污染聚合', // reason 只能是编码，不是自由文本
      followUp: null,
    });
    expect(freeTextReason.ok).toBe(false);

    const pathWithQuery = t.record({
      kind: 'CONTENT_VIEW',
      path: '/search?q=用户原文', // 查询串可携带原文/身份 —— 拒
      subjectId: null,
    });
    expect(pathWithQuery.ok).toBe(false);

    expect(
      t.record({ kind: 'TRANSLATION', sceneId: 's', hitRate: 1.5, handedToHuman: false }).ok,
    ).toBe(false);
    expect(t.all()).toHaveLength(0);
  });

  it('拒收不抛错：record 返回结构化失败，业务链路不阻塞', () => {
    const t = new MemoryProductAnalytics();
    const r = t.record('not-an-event');
    expect(r.ok).toBe(false);
  });

  it('NullProductAnalytics 同样执行校验（契约反馈一致），只是不落库', () => {
    const n = new NullProductAnalytics();
    expect(
      n.record({ kind: 'QUERY', hit: true, channel: 'WEB', subjectId: null, strongIntent: null })
        .ok,
    ).toBe(true);
    expect(
      n.record({
        kind: 'QUERY',
        hit: true,
        channel: 'WEB',
        subjectId: null,
        strongIntent: null,
        rawText: 'x',
      }).ok,
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// P0-07 受限操作审计 —— OperationalAudit
// ---------------------------------------------------------------------------

const OPS = { role: 'OPS' as const, purpose: '翻译质量复核' };

describe('P0-07 操作审计通道 — OperationalAudit', () => {
  it('审计事件允许携带原文与关联 ID —— 但仅限本通道', () => {
    const a = new MemoryOperationalAudit(DEFAULT_AUDIT_BOUNDARY);
    const r = a.record({
      kind: 'TRANSLATION_REQUEST',
      sceneId: 'contract-review',
      sourceText: '租房合同第三条款原文',
      hitRate: 0.62,
      handedToHuman: true,
      clientRef: 'req-2026-0001',
      retentionDays: 30,
      at: new Date('2026-03-01T10:00:00Z'),
    });
    expect(r).toEqual({ ok: true });

    const entries = a.entries(OPS);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ sourceText: '租房合同第三条款原文', clientRef: 'req-2026-0001' });
  });

  it('保留期缺失即拒收（retention missing 是确定失败，不是默认可选项）', () => {
    const a = new MemoryOperationalAudit(DEFAULT_AUDIT_BOUNDARY);
    const r = a.record({
      kind: 'TRANSLATION_REQUEST',
      sceneId: 's',
      sourceText: 'x',
      hitRate: 1,
      handedToHuman: false,
      clientRef: 'c',
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('retentionDays');
    expect(a.entries(OPS)).toHaveLength(0);
  });

  it('保留期不得超过 sink 边界上限', () => {
    const a = new MemoryOperationalAudit({ maxRetentionDays: 30, accessRoles: ['OPS'] });
    const r = a.record({
      kind: 'TRANSLATION_REQUEST',
      sceneId: 's',
      sourceText: 'x',
      hitRate: 1,
      handedToHuman: false,
      clientRef: 'c',
      retentionDays: 31,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('maxRetentionDays');
  });

  it('审计同样结构性排除敏感凭据字段与未知键', () => {
    const a = new MemoryOperationalAudit(DEFAULT_AUDIT_BOUNDARY);
    const r = a.record({
      kind: 'TRANSLATION_REQUEST',
      sceneId: 's',
      sourceText: 'x',
      hitRate: 1,
      handedToHuman: false,
      clientRef: 'c',
      retentionDays: 7,
      password: 'p@ss',
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('password');
  });

  it('访问边界：未授权角色/无用途声明不得读取，越权抛 AuditAccessDenied', () => {
    const a = new MemoryOperationalAudit({ maxRetentionDays: 90, accessRoles: ['PRIVACY_OFFICER'] });
    a.record({
      kind: 'TRANSLATION_REQUEST',
      sceneId: 's',
      sourceText: 'x',
      hitRate: 1,
      handedToHuman: false,
      clientRef: 'c',
      retentionDays: 7,
    });

    expect(() => a.entries({ role: 'OPS', purpose: '排障' })).toThrow(AuditAccessDenied);
    expect(() => a.entries({ role: 'PRIVACY_OFFICER', purpose: '' })).toThrow(AuditAccessDenied);
    expect(a.entries({ role: 'PRIVACY_OFFICER', purpose: '合规抽查' })).toHaveLength(1);
  });

  it('保留期执行：purgeExpired 按事件自身 retentionDays 清除过期条目', () => {
    const a = new MemoryOperationalAudit(DEFAULT_AUDIT_BOUNDARY);
    const base = {
      sceneId: 's',
      sourceText: 'x',
      hitRate: 1,
      handedToHuman: false,
      clientRef: 'c',
    };
    a.record({ ...base, kind: 'TRANSLATION_REQUEST', retentionDays: 7, at: new Date('2026-03-01T00:00:00Z') });
    a.record({ ...base, kind: 'TRANSLATION_REQUEST', retentionDays: 30, at: new Date('2026-03-01T00:00:00Z') });

    // 第 8 天：7 天条目过期，30 天条目保留。
    const removed = a.purgeExpired(new Date('2026-03-09T00:00:00Z'));
    expect(removed).toBe(1);
    expect(a.entries(OPS)).toHaveLength(1);
  });

  it('NullOperationalAudit 执行校验但不落库（默认边界显式存在）', () => {
    const n = new NullOperationalAudit();
    expect(n.boundary.maxRetentionDays).toBeGreaterThan(0);
    const ok = n.record({
      kind: 'TRANSLATION_REQUEST',
      sceneId: 's',
      sourceText: 'x',
      hitRate: 1,
      handedToHuman: false,
      clientRef: 'c',
      retentionDays: 7,
    });
    expect(ok.ok).toBe(true);
    expect(
      n.record({
        kind: 'TRANSLATION_REQUEST',
        sceneId: 's',
        sourceText: 'x',
        hitRate: 1,
        handedToHuman: false,
        clientRef: 'c',
      }).ok,
    ).toBe(false);
  });

  // P0-07 收尾：读取/保留边界进端口 —— Null 也必须执行访问闸门，
  // 否则「换了实现就没人管授权」会成为静默的合规缺口。
  it('NullOperationalAudit 的读取闸门照常执行：越权抛 AuditAccessDenied，授权读到空集', () => {
    const n = new NullOperationalAudit({ maxRetentionDays: 90, accessRoles: ['OPS'] });
    expect(() => n.entries({ role: 'PRIVACY_OFFICER', purpose: '抽查' })).toThrow(
      AuditAccessDenied,
    );
    expect(() => n.entries({ role: 'OPS', purpose: '' })).toThrow(AuditAccessDenied);
    expect(n.entries(OPS)).toEqual([]);
    expect(n.purgeExpired(new Date('2026-06-01T00:00:00Z'))).toBe(0);
  });
});
