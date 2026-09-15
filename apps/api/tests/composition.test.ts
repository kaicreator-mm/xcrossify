/**
 * P0-06 Production Composition / No Silent Mock — 组合根测试。
 *
 * 覆盖 L3 P0-06「Tests first」清单：test/dev/prod 三种模式的组合行为；
 * 生产缺 URL/配置必须在服务前抛出；生产组合必须是真实适配器
 * （P2-02 YISHU / P2-03 CrawlKit），绝不出现 Mock 实例；MockCrawler/MockTranslation
 * 只允许在显式 test/dev 模式出现；配置错误信息可操作（点名变量与外部系统）。
 *
 * compose(env) 接收字面量环境视图 —— 用例不触碰 process.env，
 * 也绝不因用例执行顺序互相污染。
 */
import { describe, expect, it } from 'vitest';
import {
  MemoryOperationalAudit,
  MemoryStore,
  NullOperationalAudit,
  PrismaAuditLog,
  PrismaStore,
} from '@xcrossify/core';
import { CrawlKitClient, MockCrawlerService } from '@xcrossify/crawler-client';
import {
  FakeCityLocationService,
  HttpCityLocationClient,
} from '@xcrossify/city-location-client';
import { MockTranslationService, YishuClient } from '@xcrossify/translation-client';
import { CompositionError, compose, parseAuthHeader } from '../src/index.js';

const PROD_ENV = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/mm',
  CRAWLER_SERVICE_URL: 'https://crawlkit.example.internal',
  TRANSLATION_SERVICE_URL: 'https://yishu.example.internal',
  // P4-02：City Location 注入位进入生产必需配置（EXT-CLP）。
  CITY_LOCATION_SERVICE_URL: 'https://clp.example.internal',
} as const;

describe('P0-06 模式解析', () => {
  it('未知 NODE_ENV → CompositionError，信息列出全部合法值', () => {
    expect(() => compose({ NODE_ENV: 'staging' })).toThrow(CompositionError);
    try {
      compose({ NODE_ENV: 'staging' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(CompositionError);
      const message = (err as Error).message;
      expect(message).toContain('staging');
      expect(message).toContain('development');
      expect(message).toContain('test');
      expect(message).toContain('production');
    }
  });

  it('NODE_ENV 缺省 → development（本地开发零配置可跑）', () => {
    const comp = compose({});
    expect(comp.mode).toBe('development');
    return comp.close();
  });
});

describe('P0-06 生产 fail-fast：缺配置必须在服务前抛出', () => {
  it('全缺 → 单个错误一次性点名全部缺失变量与用途', () => {
    expect(() => compose({ NODE_ENV: 'production' })).toThrow(CompositionError);
    try {
      compose({ NODE_ENV: 'production' });
      expect.unreachable();
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain('DATABASE_URL');
      expect(message).toContain('CRAWLER_SERVICE_URL');
      expect(message).toContain('TRANSLATION_SERVICE_URL');
      expect(message).toContain('EXT-CRAWLKIT');
      expect(message).toContain('EXT-YISHU');
    }
  });

  it('缺一项 → 错误只点名缺失的那一项', () => {
    const { TRANSLATION_SERVICE_URL: _missing, ...partial } = PROD_ENV;
    void _missing;
    try {
      compose(partial);
      expect.unreachable();
    } catch (err) {
      const message = (err as Error).message;
      expect(message).toContain('TRANSLATION_SERVICE_URL');
      expect(message).not.toContain('- DATABASE_URL');
      expect(message).not.toContain('- CRAWLER_SERVICE_URL');
    }
  });
});

describe('P2-02/P2-03 生产组合真实适配器（禁止静默 Mock）', () => {
  it('配置齐备 → 组合 CrawlKitClient + YishuClient + 真实 CLP 客户端，绝不回退 Mock', async () => {
    const comp = compose(PROD_ENV);
    expect(comp.mode).toBe('production');
    expect(comp.crawler).toBeInstanceOf(CrawlKitClient);
    expect(comp.translation).toBeInstanceOf(YishuClient);
    // P4-02：City Location 注入位 —— 生产必须是真实客户端，绝不回退 fake。
    expect(comp.cityLocation).toBeInstanceOf(HttpCityLocationClient);
    expect(comp.cityLocation).not.toBeInstanceOf(FakeCityLocationService);
    // 回归守卫：生产组合里不允许出现任何 Mock 实例。
    expect(comp.crawler).not.toBeInstanceOf(MockCrawlerService);
    expect(comp.translation).not.toBeInstanceOf(MockTranslationService);
    await comp.close();
  });

  it('生产设置 SKIP_PROVIDER_CAPABILITY_CHECK → CompositionError（握手是生产强制门）', () => {
    expect(() => compose({ ...PROD_ENV, SKIP_PROVIDER_CAPABILITY_CHECK: '1' })).toThrow(
      CompositionError,
    );
    try {
      compose({ ...PROD_ENV, SKIP_PROVIDER_CAPABILITY_CHECK: 'true' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(CompositionError);
      expect((err as Error).message).toContain('SKIP_PROVIDER_CAPABILITY_CHECK');
    }
  });
});

describe('P2-02/P2-03 development：URL 在场即接真实适配器', () => {
  it('外部 URL 在场 → 真实适配器（compose 只构造不握手，握手在 boot 阶段）', async () => {
    const comp = compose({
      NODE_ENV: 'development',
      CRAWLER_SERVICE_URL: 'https://crawlkit.example.internal',
      TRANSLATION_SERVICE_URL: 'https://yishu.example.internal',
    });
    expect(comp.crawler).toBeInstanceOf(CrawlKitClient);
    expect(comp.translation).toBeInstanceOf(YishuClient);
    await comp.close();
  });

  it('test 模式忽略外部 URL：一律 Mock（测试必须确定、不打外部网络）', async () => {
    const comp = compose({
      NODE_ENV: 'test',
      CRAWLER_SERVICE_URL: 'https://crawlkit.example.internal',
      TRANSLATION_SERVICE_URL: 'https://yishu.example.internal',
    });
    expect(comp.crawler).toBeInstanceOf(MockCrawlerService);
    expect(comp.translation).toBeInstanceOf(MockTranslationService);
    await comp.close();
  });
});

describe('P2-02/P2-03 认证头注入（EXT-YISHU 认证方案未定稿前的最小契约）', () => {
  it('未设置/空白 → {}（认证可选，部署侧决定）', () => {
    expect(parseAuthHeader(undefined, 'TRANSLATION_AUTH_HEADER')).toEqual({});
    expect(parseAuthHeader('', 'TRANSLATION_AUTH_HEADER')).toEqual({});
    expect(parseAuthHeader('   ', 'CRAWLER_AUTH_HEADER')).toEqual({});
  });

  it('裸值（无冒号）→ Authorization 头', () => {
    expect(parseAuthHeader('Bearer yishu-token', 'TRANSLATION_AUTH_HEADER')).toEqual({
      authorization: 'Bearer yishu-token',
    });
  });

  it('"Header-Name: value" → 按指定头注入（头名小写规范化，值可含冒号）', () => {
    expect(parseAuthHeader('X-Api-Key: k:123', 'CRAWLER_AUTH_HEADER')).toEqual({
      'x-api-key': 'k:123',
    });
  });

  it('非法头名/空值 → CompositionError 点名环境变量', () => {
    expect(() => parseAuthHeader('Bad Header: v', 'CRAWLER_AUTH_HEADER')).toThrow(CompositionError);
    try {
      parseAuthHeader('X-Key:', 'TRANSLATION_AUTH_HEADER');
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(CompositionError);
      expect((err as Error).message).toContain('TRANSLATION_AUTH_HEADER');
    }
  });
});

describe('P0-06 test/dev 显式允许 Mock 与内存实现', () => {
  it('test 模式无 DATABASE_URL → MemoryStore + Mock 公共服务', async () => {
    const comp = compose({ NODE_ENV: 'test' });
    expect(comp.mode).toBe('test');
    expect(comp.store).toBeInstanceOf(MemoryStore);
    expect(comp.crawler).toBeInstanceOf(MockCrawlerService);
    expect(comp.translation).toBeInstanceOf(MockTranslationService);
    await comp.close();
  });

  it('development 模式无 DATABASE_URL → MemoryStore（显式允许）', async () => {
    const comp = compose({ NODE_ENV: 'development' });
    expect(comp.store).toBeInstanceOf(MemoryStore);
    await comp.close();
  });

  it('test 模式配置 DATABASE_URL → PrismaStore（MM_TEST_DATABASE_URL 路径）', () => {
    const comp = compose({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/mm_test',
    });
    expect(comp.store).toBeInstanceOf(PrismaStore);
    return comp.close();
  });
});

describe('P0-07 审计通道注入（与 P0-06 fail-fast 同源）', () => {
  it('test/dev 无 DATABASE_URL → 内存审计实现（真实端口实现，绝不是 Null）', async () => {
    const comp = compose({ NODE_ENV: 'test' });
    expect(comp.audit).toBeInstanceOf(MemoryOperationalAudit);
    expect(comp.audit).not.toBeInstanceOf(NullOperationalAudit);
    // 边界随 sink 显式存在，且校验/保留/访问三条闸门都在
    expect(comp.audit.boundary.maxRetentionDays).toBeGreaterThan(0);
    expect(comp.audit.boundary.accessRoles.length).toBeGreaterThan(0);
    // 内存实现在这里返回同步结果；端口类型允许 Promise（持久化实现必须异步），
    // 调用方 await 两种形态都安全。
    const recorded = await comp.audit.record({
      kind: 'MONITOR_SKIP',
      sourceId: 'src-1',
      url: 'https://mm.example/doc',
      reason: 'MONITOR_NO_DATE',
      detail: '',
      retentionDays: 1,
    });
    expect(recorded).toEqual({ ok: true });
    await comp.close();
  });

  it('配置 DATABASE_URL → 审计与存储同一持久化边界（PrismaAuditLog）', async () => {
    const comp = compose({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/mm_test',
    });
    expect(comp.audit).toBeInstanceOf(PrismaAuditLog);
    // 组合根只注入一个持久化边界：store 持有的审计 sink 就是跨模块共用的那个
    expect(comp.audit).toBe((comp.store as PrismaStore).audit);
    await comp.close();
  });

  it('生产缺 DATABASE_URL → 启动失败，绝不让审计落到 Null/内存实现', () => {
    const { DATABASE_URL: _omitted, ...env } = PROD_ENV;
    void _omitted;
    try {
      compose(env);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(CompositionError);
      expect((err as Error).message).toContain('DATABASE_URL');
    }
  });
});
