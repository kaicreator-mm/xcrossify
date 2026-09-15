/**
 * 测试 fake 的语义测试（P2-01「test fake」）。
 *
 * 两条必须成立的性质：
 *   1. fake 绝不编造 —— 没种子就没有结果，未知 id 就是 NOT_FOUND；
 *   2. fake 与真实客户端在同一个 provider 行为下给出同一个归一化结论
 *      （共享 contract.ts 的分类与新鲜度规则，本文件用 parity 用例把它钉住）。
 */

import { describe, expect, it } from 'vitest';
import {
  FakeCityLocationService,
  type ProviderResult,
  type ResolveOutcome,
} from '../src/index.js';
import {
  capabilitiesRoute,
  rawCandidate,
  rawResolve,
  resolveRoute,
} from './fixtures/clp-contract-v1.js';
import { harness } from './helpers.js';

const ZH = { query: '瑟平市场', locale: 'zh-CN' as const };

/** 把两种实现的结果压成可比较的字符串，便于断言「结论一致」。 */
function summarize(result: ProviderResult<ResolveOutcome>): string {
  if (!result.ok) return `FAILURE:${result.error.code}`;
  if (result.value.status === 'NO_MATCH') return 'NO_MATCH';
  if (result.value.status === 'AMBIGUOUS') return `AMBIGUOUS:${result.value.candidates.length}`;
  return `MATCH:${result.value.candidate.locationId}`;
}

describe('fake 不编造', () => {
  it('没有任何种子 ⇒ NO_MATCH（不是错误，也不是兜底项）', async () => {
    const fake = new FakeCityLocationService();
    const result = await fake.resolve({ query: '任何地点', locale: 'zh-CN' });
    if (!result.ok) throw new Error('expected ok');
    expect(result.value).toEqual({ status: 'NO_MATCH' });
  });

  it('未知 locationId ⇒ NOT_FOUND', async () => {
    const fake = new FakeCityLocationService();
    const result = await fake.detail({ locationId: 'clp-nonexistent', locale: 'zh-CN' });
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('NOT_FOUND');
    expect(result.error.details?.['locationId']).toBe('clp-nonexistent');
  });

  it('nearby 的中心未注册 ⇒ NOT_FOUND（不编造周边）', async () => {
    const fake = new FakeCityLocationService();
    fake.addLocation({ locationId: 'clp-market-1', categories: ['MARKET'] });
    const result = await fake.nearby({
      center: { locationId: 'clp-unknown' },
      categories: ['MARKET'],
      locale: 'zh-CN',
    });
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('NOT_FOUND');
  });

  it('nearby 无命中类目 ⇒ 空数组（显式空结果）', async () => {
    const fake = new FakeCityLocationService();
    fake.addLocation({ locationId: 'clp-market-1', categories: ['MARKET'] });
    const result = await fake.nearby({
      center: { locationId: 'clp-market-1' },
      categories: ['PHARMACY'],
      locale: 'zh-CN',
    });
    if (!result.ok) throw new Error('expected ok');
    expect(result.value).toEqual([]);
  });
});

describe('fake 检索语义', () => {
  it('按 displayName / localName / 别名命中 ⇒ MATCH', async () => {
    const fake = new FakeCityLocationService();
    fake.addLocation({
      locationId: 'clp-ygn-0001',
      displayName: 'သီးပင်စားဈေး',
      localName: 'သီးပင်စားဈေး',
      aliases: ['瑟平市场'],
    });

    for (const query of ['瑟平市场', 'သီးပင်စားဈေး', 'clp-ygn-0001']) {
      const result = await fake.resolve({ query, locale: 'zh-CN' });
      if (!result.ok || result.value.status !== 'MATCH') throw new Error(`expected MATCH for ${query}`);
      expect(result.value.candidate.locationId).toBe('clp-ygn-0001');
    }
  });

  it('多个种子命中同一检索词 ⇒ AMBIGUOUS（不替调用方选）', async () => {
    const fake = new FakeCityLocationService();
    fake.addLocation({ locationId: 'clp-m-1', displayName: '昂山市场' });
    fake.addLocation({ locationId: 'clp-m-2', displayName: '昂山市场（新馆）' });

    const result = await fake.resolve({ query: '昂山市场', locale: 'zh-CN' });
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.status).toBe('AMBIGUOUS');
    if (result.value.status !== 'AMBIGUOUS') throw new Error('expected AMBIGUOUS');
    expect(result.value.candidates.map((c) => c.locationId)).toEqual(['clp-m-1', 'clp-m-2']);
  });

  it('重复 locationId 的种子立即抛错（种子写错立刻暴露）', () => {
    const fake = new FakeCityLocationService();
    fake.addLocation({ locationId: 'clp-1' });
    expect(() => fake.addLocation({ locationId: 'clp-1' })).toThrow(TypeError);
  });

  it('nearby 按类目筛选；未标类目的种子不出现；radiusMeters 不参与筛选（几何属 CLP）', async () => {
    const fake = new FakeCityLocationService();
    fake.addLocation({ locationId: 'clp-market-1', categories: ['MARKET'] });
    fake.addLocation({ locationId: 'clp-pharmacy-1', categories: ['PHARMACY'] });
    fake.addLocation({ locationId: 'clp-uncategorized' });

    const result = await fake.nearby({
      center: { lat: 16.8, lng: 96.1 },
      categories: ['MARKET'],
      radiusMeters: 1,
      locale: 'zh-CN',
    });
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.map((c) => c.locationId)).toEqual(['clp-market-1']);
  });
});

describe('fake 新鲜度与来源闸门', () => {
  it('陈旧种子 ⇒ STALE_OR_INSUFFICIENT（理由可区分）', async () => {
    const fake = new FakeCityLocationService();
    fake.addLocation({
      locationId: 'clp-old',
      displayName: '老市场',
      freshness: { status: 'STALE', evaluatedAt: new Date('2026-09-10T00:00:00Z') },
    });
    const result = await fake.resolve({ query: '老市场', locale: 'zh-CN' });
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('STALE_OR_INSUFFICIENT');
    expect(result.error.details?.['reason']).toBe('FRESHNESS_STALE');
  });

  it('未报新鲜度 ⇒ 默认拒收（FRESHNESS_NOT_REPORTED）', async () => {
    const fake = new FakeCityLocationService();
    fake.addLocation({
      locationId: 'clp-nofresh',
      displayName: '无新鲜度',
      freshness: { status: 'UNKNOWN', evaluatedAt: null },
    });
    const result = await fake.resolve({ query: '无新鲜度', locale: 'zh-CN' });
    if (result.ok) throw new Error('expected failure');
    expect(result.error.details?.['reason']).toBe('FRESHNESS_NOT_REPORTED');
  });

  it('来源为空 ⇒ PROVENANCE_MISSING', async () => {
    const fake = new FakeCityLocationService();
    fake.addLocation({ locationId: 'clp-noprov', displayName: '无来源', provenance: [] });
    const result = await fake.resolve({ query: '无来源', locale: 'zh-CN' });
    if (result.ok) throw new Error('expected failure');
    expect(result.error.details?.['reason']).toBe('PROVENANCE_MISSING');
  });

  it('放宽策略后未报新鲜度的种子可用，且状态标 UNKNOWN（不代 provider 编造）', async () => {
    const fake = new FakeCityLocationService({
      freshnessPolicy: { acceptableStatuses: ['CURRENT'], rejectWhenMissing: false },
    });
    fake.addLocation({
      locationId: 'clp-nofresh',
      displayName: '无新鲜度',
      freshness: { status: 'UNKNOWN', evaluatedAt: null },
    });
    const result = await fake.resolve({ query: '无新鲜度', locale: 'zh-CN' });
    if (!result.ok || result.value.status !== 'MATCH') throw new Error('expected MATCH');
    expect(result.value.candidate.freshness).toEqual({ status: 'UNKNOWN', evaluatedAt: null });
  });
});

describe('fake 控制面', () => {
  it('本地校验失败先于能力探测：只留一条 INVALID_REQUEST 轨迹，没有能力探测', async () => {
    const fake = new FakeCityLocationService();
    const result = await fake.resolve({ query: '   ', locale: 'zh-CN' });
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('INVALID_REQUEST');
    // callLog 记的是「服务方法被调用」，含被本地拒收的调用；关键是没有任何能力探测。
    expect(fake.callLog.map((c) => c.operation)).toEqual(['resolve']);
    expect(fake.callLog[0]?.failureCode).toBe('INVALID_REQUEST');
  });

  it('failNext 只失败一次，之后恢复', async () => {
    const fake = new FakeCityLocationService();
    fake.addLocation({ locationId: 'clp-m-1', displayName: '昂山市场' });
    fake.failNext('resolve', 'TIMEOUT');

    const first = await fake.resolve({ query: '昂山市场', locale: 'zh-CN' });
    if (first.ok) throw new Error('expected failure');
    expect(first.error.code).toBe('TIMEOUT');
    expect(first.error.retryable).toBe(true);

    const second = await fake.resolve({ query: '昂山市场', locale: 'zh-CN' });
    expect(second.ok).toBe(true);

    const resolveCalls = fake.callLog.filter((c) => c.operation === 'resolve');
    expect(resolveCalls.map((c) => c.failureCode)).toEqual(['TIMEOUT', null]);
    expect(resolveCalls.every((c) => c.correlationId.length > 0)).toBe(true);
  });

  it('setFailure 持续失败，clearFailures 后可恢复', async () => {
    const fake = new FakeCityLocationService();
    fake.setFailure('detail', 'UNAVAILABLE');
    const failing = await fake.detail({ locationId: 'clp-1', locale: 'zh-CN' });
    if (failing.ok) throw new Error('expected failure');
    expect(failing.error.code).toBe('UNAVAILABLE');

    fake.clearFailures();
    const recovered = await fake.detail({ locationId: 'clp-1', locale: 'zh-CN' });
    if (recovered.ok) throw new Error('expected failure');
    // 没有种子，所以仍是 NOT_FOUND —— 但已不再是被注入的 UNAVAILABLE。
    expect(recovered.error.code).toBe('NOT_FOUND');
  });

  it('能力探测失败 ⇒ 数据调用按其类别传播，不发数据调用', async () => {
    const fake = new FakeCityLocationService();
    fake.addLocation({ locationId: 'clp-m-1', displayName: '昂山市场' });
    fake.setFailure('capabilities', 'UNAVAILABLE');

    const result = await fake.resolve({ query: '昂山市场', locale: 'zh-CN' });
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('UNAVAILABLE');
    // 能力探测已失败（记为 capabilities），数据调用只留下失败轨迹，没有真正的数据获取。
    expect(fake.callLog.map((c) => `${c.operation}:${String(c.failureCode)}`)).toEqual([
      'capabilities:UNAVAILABLE',
      'resolve:UNAVAILABLE',
    ]);
  });

  it('能力变更（版本/状态/语言）立刻生效，不需要重建 fake', async () => {
    const fake = new FakeCityLocationService();
    fake.addLocation({ locationId: 'clp-m-1', displayName: '昂山市场' });

    fake.setCapabilities({ contractVersion: '2.0.0' });
    const versionMismatch = await fake.resolve({ query: '昂山市场', locale: 'zh-CN' });
    if (versionMismatch.ok) throw new Error('expected failure');
    expect(versionMismatch.error.code).toBe('CONTRACT_MISMATCH');

    fake.setCapabilities({ contractVersion: '1.1.0', status: 'DOWN' });
    const down = await fake.resolve({ query: '昂山市场', locale: 'zh-CN' });
    if (down.ok) throw new Error('expected failure');
    expect(down.error.code).toBe('UNAVAILABLE');

    fake.setCapabilities({ status: 'OK', supportedLocales: ['zh-CN'] });
    const localeMissing = await fake.resolve({ query: '昂山市场', locale: 'my' });
    if (localeMissing.ok) throw new Error('expected failure');
    expect(localeMissing.error.code).toBe('CONTRACT_MISMATCH');
    expect(localeMissing.error.details?.['missing']).toEqual(['locales:my']);
  });
});

describe('parity — fake 与真实客户端的归一化结论一致', () => {
  const scenarios: ReadonlyArray<{
    readonly name: string;
    readonly expected: string;
    readonly routes: Parameters<typeof harness>[0];
    readonly seed: (fake: FakeCityLocationService) => void;
  }> = [
    {
      name: '命中',
      expected: 'MATCH:clp-ygn-0001',
      routes: [capabilitiesRoute(), resolveRoute(rawResolve([rawCandidate()]))],
      seed: (fake) => {
        fake.addLocation({ locationId: 'clp-ygn-0001', displayName: '瑟平市场' });
      },
    },
    {
      name: '零匹配',
      expected: 'NO_MATCH',
      routes: [capabilitiesRoute(), resolveRoute(rawResolve([]))],
      seed: () => {},
    },
    {
      name: '歧义',
      expected: 'AMBIGUOUS:2',
      routes: [
        capabilitiesRoute(),
        resolveRoute(
          rawResolve([rawCandidate(), rawCandidate({ locationId: 'clp-ygn-0002', displayName: '另一个市场' })]),
        ),
      ],
      seed: (fake) => {
        fake.addLocation({ locationId: 'clp-ygn-0001', displayName: '瑟平市场' });
        fake.addLocation({ locationId: 'clp-ygn-0002', displayName: '瑟平市场二号' });
      },
    },
    {
      name: '陈旧',
      expected: 'FAILURE:STALE_OR_INSUFFICIENT',
      routes: [
        capabilitiesRoute(),
        resolveRoute(
          rawResolve([rawCandidate({ freshness: { status: 'STALE', evaluatedAt: '2026-09-10T00:00:00Z' } })]),
        ),
      ],
      seed: (fake) => {
        fake.addLocation({
          locationId: 'clp-ygn-0001',
          displayName: '瑟平市场',
          freshness: { status: 'STALE', evaluatedAt: new Date('2026-09-10T00:00:00Z') },
        });
      },
    },
    {
      name: '来源不足',
      expected: 'FAILURE:STALE_OR_INSUFFICIENT',
      routes: [capabilitiesRoute(), resolveRoute(rawResolve([rawCandidate({ provenance: [] })]))],
      seed: (fake) => {
        fake.addLocation({ locationId: 'clp-ygn-0001', displayName: '瑟平市场', provenance: [] });
      },
    },
  ];

  for (const scenario of scenarios) {
    it(`${scenario.name}：两条路径结论相同`, async () => {
      const { client } = harness(scenario.routes);
      const fake = new FakeCityLocationService();
      scenario.seed(fake);

      const viaHttp = await client.resolve(ZH);
      const viaFake = await fake.resolve(ZH);

      expect(summarize(viaHttp)).toBe(scenario.expected);
      expect(summarize(viaFake)).toBe(scenario.expected);
      expect(summarize(viaFake)).toBe(summarize(viaHttp));
    });
  }
});
