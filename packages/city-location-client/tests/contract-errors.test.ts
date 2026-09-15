/**
 * P2-05 适配器韧性 / 错误归一化契约测试（P2-01 交付的一部分）。
 *
 * 验的是行为而非实现：provider 状态码/错误体/传输异常 → 九类归一化类别；
 * 超时经 AbortSignal；重试有界、只针对可重试的瞬时失败；correlation id 恒定；
 * 任何失败路径都不产出值（no fabricated fallback）。
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RETRY_POLICY,
  HttpCityLocationClient,
  PROVIDER_FAILURE_CODES,
  isProviderFailureCode,
  retryDelayMs,
  type FetchLike,
  type ProviderResult,
} from '../src/index.js';
import {
  CAPABILITIES_PATH,
  RESOLVE_PATH,
  capabilitiesRoute,
  createFixtureTransport,
  rawCandidate,
  rawErrorEnvelope,
  rawResolve,
  resolveRoute,
  type FixtureRoute,
} from './fixtures/clp-contract-v1.js';
import { harness } from './helpers.js';

const QUERY = { query: '瑟平市场', locale: 'zh-CN' as const };
const FIXTURE_BASE = 'https://clp.example.test';

/** 只在某条路径上失败的网络层：其余路径仍走 fixture。 */
function networkErrorOn(path: string, routes: readonly FixtureRoute[], error: Error): {
  readonly client: HttpCityLocationClient;
  readonly attempts: () => number;
} {
  const transport = createFixtureTransport(routes);
  let attempts = 0;
  const fetch: FetchLike = async (request) => {
    if (new URL(request.url).pathname === path) {
      attempts += 1;
      throw error;
    }
    return transport.fetch(request);
  };
  return {
    client: new HttpCityLocationClient({
      baseUrl: FIXTURE_BASE,
      fetch,
      sleep: async () => {},
      correlationIdFactory: () => 'corr-net',
      timeoutMs: 500,
    }),
    attempts: () => attempts,
  };
}

describe('归化类别集合是封闭的（P2-05）', () => {
  it('恰好九类，顺序即冻结顺序；集合外一律不认', () => {
    expect(PROVIDER_FAILURE_CODES).toEqual([
      'UNAVAILABLE',
      'TIMEOUT',
      'RATE_LIMITED',
      'INVALID_REQUEST',
      'NOT_FOUND',
      'AMBIGUOUS',
      'STALE_OR_INSUFFICIENT',
      'CONTRACT_MISMATCH',
      'INTEGRITY_FAILURE',
    ]);
    expect(PROVIDER_FAILURE_CODES).toHaveLength(9);
    for (const code of PROVIDER_FAILURE_CODES) {
      expect(isProviderFailureCode(code)).toBe(true);
    }
    expect(isProviderFailureCode('SOMETHING_NEW')).toBe(false);
    expect(isProviderFailureCode(undefined)).toBe(false);
    expect(isProviderFailureCode(503)).toBe(false);
  });
});

describe('HTTP 状态码 → 归一化类别', () => {
  const cases: ReadonlyArray<{
    readonly status: number;
    readonly code: string;
    readonly retryable: boolean;
    readonly headers?: Readonly<Record<string, string>>;
  }> = [
    { status: 400, code: 'INVALID_REQUEST', retryable: false },
    { status: 401, code: 'UNAVAILABLE', retryable: false },
    { status: 403, code: 'UNAVAILABLE', retryable: false },
    { status: 404, code: 'NOT_FOUND', retryable: false },
    { status: 500, code: 'UNAVAILABLE', retryable: true },
    { status: 503, code: 'UNAVAILABLE', retryable: true },
    { status: 302, code: 'CONTRACT_MISMATCH', retryable: false },
  ];

  for (const testCase of cases) {
    it(`HTTP ${testCase.status} ⇒ ${testCase.code}`, async () => {
      const { client, transport } = harness([
        capabilitiesRoute(),
        {
          method: 'POST',
          path: RESOLVE_PATH,
          status: testCase.status,
          ...(testCase.headers === undefined ? {} : { headers: testCase.headers }),
        },
      ]);

      const result = await client.resolve(QUERY);
      if (result.ok) throw new Error('expected failure');
      expect(result.error.code).toBe(testCase.code);
      expect(result.error.retryable).toBe(testCase.retryable);
      expect(result.error.httpStatus).toBe(testCase.status);
      // PROVIDER_FAILURE_CODES 是封闭集合：任何路径都不得产出集合外的类别。
      expect(PROVIDER_FAILURE_CODES).toContain(result.error.code);
      if (testCase.status === 401) {
        expect(result.error.details?.['reason']).toBe('ACCESS_DENIED');
      }
      expect(transport.countOf(CAPABILITIES_PATH)).toBe(1);
    });
  }

  it('429 ⇒ RATE_LIMITED，带 Retry-After 秒数且不自行重试', async () => {
    const { client, transport } = harness([
      capabilitiesRoute(),
      { method: 'POST', path: RESOLVE_PATH, status: 429, headers: { 'retry-after': '30' } },
    ]);
    const result = await client.resolve(QUERY);
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('RATE_LIMITED');
    expect(result.error.retryable).toBe(false);
    expect(result.error.details?.['retryAfterSeconds']).toBe(30);
    expect(transport.countOf(RESOLVE_PATH)).toBe(1);
  });

  it('408 ⇒ TIMEOUT（可重试）', async () => {
    const { client } = harness([
      capabilitiesRoute(),
      { method: 'POST', path: RESOLVE_PATH, status: 408 },
    ]);
    const result = await client.resolve(QUERY);
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('TIMEOUT');
    expect(result.error.retryable).toBe(true);
  });

  it('非 JSON 的 5xx 响应按状态码归类并留下原文片段', async () => {
    const { client } = harness([
      capabilitiesRoute(),
      { method: 'POST', path: RESOLVE_PATH, status: 503, rawBody: '<html>bad gateway</html>' },
    ]);
    const result = await client.resolve(QUERY);
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('UNAVAILABLE');
    expect(result.error.details?.['providerMessage']).toBe('<html>bad gateway</html>');
  });

  it('provider 自造错误码 + 可归类状态码 ⇒ 按状态码归类（providerCode 留在 details）', async () => {
    const { client } = harness([
      capabilitiesRoute(),
      { method: 'POST', path: RESOLVE_PATH, status: 503, body: rawErrorEnvelope('BUSY_NEW_CODE', '忙') },
    ]);
    const result = await client.resolve(QUERY);
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('UNAVAILABLE');
    expect(result.error.details?.['providerCode']).toBe('BUSY_NEW_CODE');
  });

  it('provider 明确声明 retryable=false 时不被提升为可重试', async () => {
    const { client, transport } = harness([
      capabilitiesRoute(),
      {
        method: 'POST',
        path: RESOLVE_PATH,
        status: 503,
        body: rawErrorEnvelope('UNAVAILABLE', '维护中', { retryable: false }),
      },
    ]);
    const result = await client.resolve(QUERY);
    if (result.ok) throw new Error('expected failure');
    expect(result.error.retryable).toBe(false);
    expect(transport.countOf(RESOLVE_PATH)).toBe(1);
  });
});

describe('传输层异常', () => {
  it('网络错误 ⇒ UNAVAILABLE（可重试，cause 保留，attempts 有界）', async () => {
    const { client, attempts } = networkErrorOn(
      RESOLVE_PATH,
      [capabilitiesRoute()],
      new TypeError('fetch failed: ECONNREFUSED'),
    );

    const result = await client.resolve(QUERY);
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('UNAVAILABLE');
    expect(result.error.retryable).toBe(true);
    expect(result.error.details?.['reason']).toBe('NETWORK_ERROR');
    expect(result.error.details?.['cause']).toContain('ECONNREFUSED');
    expect(attempts()).toBe(DEFAULT_RETRY_POLICY.maxAttempts);
    expect(result.error.details?.['attempts']).toBe(DEFAULT_RETRY_POLICY.maxAttempts);
  });

  it('超时 ⇒ TIMEOUT（经 AbortSignal），同一逻辑调用 correlationId 恒定', async () => {
    const seenCorrelations: string[] = [];
    const fetch: FetchLike = async (request) => {
      seenCorrelations.push(request.headers['x-request-id'] ?? '');
      return new Promise((_resolve, reject) => {
        request.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        });
      });
    };
    const { client, transport } = harness([capabilitiesRoute()], { fetch, timeoutMs: 5 });

    const result = await client.resolve(QUERY);
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('TIMEOUT');
    expect(result.error.retryable).toBe(true);
    expect(result.error.details?.['timeoutMs']).toBe(5);
    // 握手先超时：默认 3 次尝试，全部共用同一个 correlationId。
    expect(seenCorrelations).toHaveLength(DEFAULT_RETRY_POLICY.maxAttempts);
    expect(new Set(seenCorrelations).size).toBe(1);
    expect(result.error.details?.['attempts']).toBe(DEFAULT_RETRY_POLICY.maxAttempts);
    // 数据请求根本没轮到发出。
    expect(transport.countOf(RESOLVE_PATH)).toBe(0);
  });
});

describe('有界重试', () => {
  it('5xx 重试到上限后返回最后一次失败，并记录尝试次数', async () => {
    const { client, transport } = harness([
      capabilitiesRoute(),
      { method: 'POST', path: RESOLVE_PATH, status: 500 },
    ]);
    const result = await client.resolve(QUERY);
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('UNAVAILABLE');
    expect(result.error.details?.['attempts']).toBe(3);
    expect(transport.countOf(RESOLVE_PATH)).toBe(3);
  });

  it('第一次失败、第二次成功 ⇒ 结果成功，两次请求 correlationId 相同', async () => {
    const { client, transport } = harness([
      capabilitiesRoute(),
      {
        method: 'POST',
        path: RESOLVE_PATH,
        sequence: [{ status: 500 }, { status: 200, body: rawResolve([rawCandidate()]) }],
      },
    ]);
    const result = await client.resolve(QUERY);
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.status).toBe('MATCH');
    const resolveCalls = transport.calls.filter((c) => c.pathname === RESOLVE_PATH);
    expect(resolveCalls).toHaveLength(2);
    expect(resolveCalls[0]?.headers['x-request-id']).toBe(resolveCalls[1]?.headers['x-request-id']);
    expect(result.correlationId).toBe(resolveCalls[0]?.headers['x-request-id']);
  });

  it('退避是指数且有上限', async () => {
    const delays: number[] = [];
    const { client } = harness(
      [capabilitiesRoute(), { method: 'POST', path: RESOLVE_PATH, status: 500 }],
      { sleep: async (ms) => void delays.push(ms) },
    );
    await client.resolve(QUERY);
    expect(delays).toEqual([100, 200]);
    expect(retryDelayMs(1, DEFAULT_RETRY_POLICY)).toBe(100);
    expect(retryDelayMs(5, DEFAULT_RETRY_POLICY)).toBe(DEFAULT_RETRY_POLICY.maxDelayMs);
  });

  it('maxAttempts=1 时完全不重试', async () => {
    const { client, transport } = harness(
      [capabilitiesRoute(), { method: 'POST', path: RESOLVE_PATH, status: 500 }],
      { retry: { maxAttempts: 1 } },
    );
    const result = await client.resolve(QUERY);
    if (result.ok) throw new Error('expected failure');
    expect(result.error.details?.['attempts']).toBe(1);
    expect(transport.countOf(RESOLVE_PATH)).toBe(1);
  });

  it('语义错误一律不重试（每类只发一次请求）', async () => {
    const cases: ReadonlyArray<{ readonly name: string; readonly route: FixtureRoute }> = [
      { name: 'INVALID_REQUEST', route: { method: 'POST', path: RESOLVE_PATH, status: 400 } },
      { name: 'NOT_FOUND', route: { method: 'POST', path: RESOLVE_PATH, status: 404 } },
      { name: 'RATE_LIMITED', route: { method: 'POST', path: RESOLVE_PATH, status: 429 } },
      {
        name: 'AMBIGUOUS',
        route: {
          method: 'POST',
          path: RESOLVE_PATH,
          status: 409,
          body: rawErrorEnvelope('AMBIGUOUS', '候选过多'),
        },
      },
      {
        name: 'CONTRACT_MISMATCH',
        route: {
          method: 'POST',
          path: RESOLVE_PATH,
          body: rawResolve([rawCandidate({ locationId: undefined })]),
        },
      },
      {
        name: 'INTEGRITY_FAILURE',
        route: { method: 'POST', path: RESOLVE_PATH, body: rawResolve([rawCandidate(), rawCandidate()]) },
      },
      {
        name: 'STALE_OR_INSUFFICIENT',
        route: {
          method: 'POST',
          path: RESOLVE_PATH,
          body: rawResolve([
            rawCandidate({ freshness: { status: 'STALE', evaluatedAt: '2026-09-10T00:00:00Z' } }),
          ]),
        },
      },
    ];

    for (const testCase of cases) {
      const { client, transport } = harness([capabilitiesRoute(), testCase.route]);
      const result = await client.resolve(QUERY);
      if (result.ok) throw new Error(`expected failure for ${testCase.name}`);
      expect(result.error.code).toBe(testCase.name);
      expect(result.error.retryable).toBe(false);
      expect(transport.countOf(RESOLVE_PATH)).toBe(1);
    }
  });
});

describe('绝不编造兜底结果', () => {
  it('失败结果只含 { ok, error }，不存在任何值', async () => {
    const { client } = harness([capabilitiesRoute(), { method: 'POST', path: RESOLVE_PATH, status: 500 }]);
    const result: ProviderResult<unknown> = await client.resolve(QUERY);
    expect(result.ok).toBe(false);
    expect(Object.keys(result)).toEqual(['ok', 'error']);
  });

  it('provider 不可达时也不会返回空数组之类的「看起来能用」兜底', async () => {
    const { client } = harness([capabilitiesRoute()], {
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });
    const nearby = await client.nearby({
      center: { locationId: 'clp-ygn-0001' },
      categories: ['MARKET'],
      locale: 'zh-CN',
    });
    expect(nearby.ok).toBe(false);
    if (nearby.ok) throw new Error('expected failure');
    expect(nearby.error.code).toBe('UNAVAILABLE');
    expect(Object.keys(nearby)).toEqual(['ok', 'error']);
  });
});

describe('本地请求校验（不触达 provider）', () => {
  const badRequests: ReadonlyArray<{ readonly name: string; readonly input: Record<string, unknown> }> = [
    { name: 'query 缺失', input: { locale: 'zh-CN' } },
    { name: 'query 空白', input: { query: '   ', locale: 'zh-CN' } },
    { name: 'locale 未声明', input: { query: '市场', locale: 'th' } },
    { name: 'near 只有 lat', input: { query: '市场', locale: 'zh-CN', near: { lat: 16.8 } } },
    { name: 'near 为空对象', input: { query: '市场', locale: 'zh-CN', near: {} } },
    { name: 'limit 为 0', input: { query: '市场', locale: 'zh-CN', limit: 0 } },
    { name: 'limit 非整数', input: { query: '市场', locale: 'zh-CN', limit: 1.5 } },
    { name: 'locationId 含路径分隔符', input: { query: '市场', locale: 'zh-CN', near: { locationId: 'a/b' } } },
  ];

  for (const testCase of badRequests) {
    it(`${testCase.name} ⇒ INVALID_REQUEST 且不发请求`, async () => {
      const { client, transport } = harness([
        capabilitiesRoute(),
        resolveRoute(rawResolve([rawCandidate()])),
      ]);
      const result = await client.resolve(testCase.input);
      if (result.ok) throw new Error('expected failure');
      expect(result.error.code).toBe('INVALID_REQUEST');
      expect(result.error.retryable).toBe(false);
      expect(result.error.details?.['issues']).toBeDefined();
      expect(transport.calls).toHaveLength(0);
    });
  }

  it('detail / nearby 的本地校验同样先于任何网络调用', async () => {
    const { client, transport } = harness([capabilitiesRoute()]);

    const badDetail = await client.detail({ locationId: '  ', locale: 'zh-CN' });
    if (badDetail.ok) throw new Error('expected failure');
    expect(badDetail.error.code).toBe('INVALID_REQUEST');

    const badNearby = await client.nearby({ center: { locationId: 'clp-1' }, categories: [], locale: 'zh-CN' });
    if (badNearby.ok) throw new Error('expected failure');
    expect(badNearby.error.code).toBe('INVALID_REQUEST');

    const badRadius = await client.nearby({
      center: { lat: 16.8, lng: 96.1 },
      categories: ['MARKET'],
      radiusMeters: 0,
      locale: 'zh-CN',
    });
    if (badRadius.ok) throw new Error('expected failure');
    expect(badRadius.error.code).toBe('INVALID_REQUEST');

    expect(transport.calls).toHaveLength(0);
  });

  it('配置错误在构造期就抛（组合根 fail-fast）', () => {
    expect(() => harness([], { baseUrl: '' })).toThrow(TypeError);
    expect(() => harness([], { baseUrl: 'ftp://clp.example.test' })).toThrow(TypeError);
    expect(() => harness([], { baseUrl: 'not a url' })).toThrow(TypeError);
    expect(() => harness([], { timeoutMs: 0 })).toThrow(TypeError);
    expect(() => harness([], { retry: { maxAttempts: 0 } })).toThrow(TypeError);
    expect(() => harness([], { endpoints: { detail: '/v1/locations' } })).toThrow(TypeError);
  });
});
