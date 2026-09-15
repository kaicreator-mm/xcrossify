import { describe, expect, it } from 'vitest';
import {
  CONTRACT_VERSION_HEADER,
  CORRELATION_ID_HEADER,
  CrawlKitClient,
  CRAWLKIT_PATHS,
  HttpCrawlKitTransport,
  RETRY_AFTER_HEADER,
  type CrawlKitTransport,
  type CrawlKitTransportRequest,
  type ProviderResult,
  type TransportOutcome,
} from '../src/index.js';

/**
 * P2-03 / P2-05 / P2-06 —— 真实客户端代码 + fixtures/假 fetch 的消费方契约测试。
 * 全程不打真实网络：传输层被替换成脚本化的假响应，跑的是真实的
 * 重试 / 关联 id / 版本检查 / 归一化 / 校验代码路径。
 */

const ISO = '2026-08-01T03:04:05.000Z';

function resultWire(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    jobId: 'job-1',
    clientRef: 'corr-1',
    sourceId: 'gov-1',
    url: 'https://example.com/gov-1',
    status: 'SUCCESS',
    fetchedAt: ISO,
    contentType: 'text/html',
    rawRef: 'blob://abc',
    rawHash: 'f'.repeat(64),
    encoding: { detected: 'unicode', confidence: 1 },
    document: { title: 't', text: 'body', publishedAt: null, canonicalUrl: null },
    items: [{ title: 't', url: 'https://example.com/gov-1/a', publishedAt: null, excerpt: null }],
    ...over,
  };
}

function http(body: unknown, status = 200, headers: Record<string, string> = {}): TransportOutcome {
  return {
    ok: true,
    response: {
      status,
      headers,
      bodyText: typeof body === 'string' ? body : JSON.stringify(body),
    },
  };
}

function transportFailure(kind: 'TIMEOUT' | 'NETWORK'): TransportOutcome {
  return {
    ok: false,
    kind,
    message: kind === 'TIMEOUT' ? '请求在 5000ms 内未完成' : 'connect ECONNREFUSED',
  };
}

class StubTransport implements CrawlKitTransport {
  readonly calls: CrawlKitTransportRequest[] = [];

  constructor(private readonly script: (index: number) => TransportOutcome) {}

  async send(request: CrawlKitTransportRequest): Promise<TransportOutcome> {
    this.calls.push(request);
    return this.script(this.calls.length - 1);
  }
}

function makeClient(script: (index: number) => TransportOutcome) {
  const transport = new StubTransport(script);
  const delays: number[] = [];
  const clock = { value: 1_000 };
  let seq = 0;
  const client = new CrawlKitClient({
    transport,
    timeoutMs: 5_000,
    retry: { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1_000 },
    failureLimiter: { threshold: 2, openMs: 1_000 },
    now: () => clock.value,
    sleep: async (ms) => {
      delays.push(ms);
    },
    newCorrelationId: () => `corr-${(seq += 1)}`,
  });
  return { client, transport, delays, clock };
}

/** 失败路径的硬约束：绝不返回 value（无编造兜底）。 */
function expectFailure<T>(result: ProviderResult<T>, code: string): void {
  expect(result.ok).toBe(false);
  expect('value' in result).toBe(false);
  if (result.ok) throw new Error('unreachable');
  expect(result.error.code).toBe(code);
}

describe('CrawlKitClient —— 提交与关联 id', () => {
  it('提交成功：返回归一化结果，关联 id 透传给传输层', async () => {
    const { client, transport } = makeClient(() => http({ jobId: 'job-7', status: 'QUEUED' }));
    const r = await client.submit({ sourceId: 'gov-1', url: 'https://example.com/gov-1' });
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('unreachable');
    expect(r.value).toEqual({ jobId: 'job-7', status: 'QUEUED' });
    // 返回的关联 id 必须就是本次往返带出去的那个
    expect(r.correlationId).toBe(transport.calls[0]?.correlationId);
    expect(r.correlationId).toBeTruthy();
    expect(transport.calls[0]?.method).toBe('POST');
    expect(transport.calls[0]?.path).toBe(CRAWLKIT_PATHS.submissions);
  });

  it('重试期间 clientRef 与 correlationId 保持不变（避免网络抖动产生第二个 job）', async () => {
    const { client, transport, delays } = makeClient((i) =>
      i < 2 ? transportFailure('TIMEOUT') : http({ jobId: 'job-7', status: 'QUEUED' }),
    );
    const r = await client.submit({ sourceId: 'gov-1', url: 'https://example.com/gov-1' });
    expect(r.ok).toBe(true);
    expect(transport.calls).toHaveLength(3);
    const refs = transport.calls.map((c) => (c.body as { clientRef?: string }).clientRef);
    expect(new Set(refs).size).toBe(1);
    expect(new Set(transport.calls.map((c) => c.correlationId)).size).toBe(1);
    // 有界退避：100ms、200ms
    expect(delays).toEqual([100, 200]);
  });

  it('有界重试：耗尽后返回最后一次归一化失败，且仍无 value', async () => {
    const { client, transport, delays } = makeClient(() => http({ code: 'UNAVAILABLE', message: 'down' }, 503));
    const r = await client.submit({ sourceId: 's', url: 'https://x' });
    expectFailure(r, 'UNAVAILABLE');
    expect(transport.calls).toHaveLength(3);
    expect(delays).toEqual([100, 200]);
  });

  it('语义失败一律不重试（策略拒绝 / 登录要求 / 验证码）', async () => {
    for (const code of ['ROBOTS_OR_POLICY_BLOCKED', 'AUTH_REQUIRED', 'CAPTCHA_OR_HUMAN_REQUIRED']) {
      const { client, transport } = makeClient(() => http({ code, message: '拒绝' }, 403));
      const r = await client.submit({ sourceId: 's', url: 'https://x' });
      expectFailure(r, 'INVALID_REQUEST');
      if (r.ok) throw new Error('unreachable');
      expect(r.error.providerCode).toBe(code);
      expect(transport.calls).toHaveLength(1);
    }
  });

  it('404 → NOT_FOUND；未约定状态无信封 → CONTRACT_MISMATCH（都不重试）', async () => {
    const notFound = makeClient(() => http('', 404));
    expectFailure(await notFound.client.submit({ sourceId: 's', url: 'https://x' }), 'NOT_FOUND');
    expect(notFound.transport.calls).toHaveLength(1);

    const teapot = makeClient(() => http('', 418));
    expectFailure(await teapot.client.submit({ sourceId: 's', url: 'https://x' }), 'CONTRACT_MISMATCH');
    expect(teapot.transport.calls).toHaveLength(1);
  });

  it('未知 provider 码不猜语义：CONTRACT_MISMATCH 且不重试', async () => {
    const { client, transport } = makeClient(() => http({ code: 'BRAND_NEW_CODE', message: '?' }, 400));
    expectFailure(await client.submit({ sourceId: 's', url: 'https://x' }), 'CONTRACT_MISMATCH');
    expect(transport.calls).toHaveLength(1);
  });

  it('429 尊重 Retry-After（上限内），并带出 retryAfterMs', async () => {
    const { client, transport, delays } = makeClient(() =>
      http({ code: 'RATE_LIMITED', message: 'slow down' }, 429, { [RETRY_AFTER_HEADER]: '5' }),
    );
    const r = await client.submit({ sourceId: 's', url: 'https://x' });
    expectFailure(r, 'RATE_LIMITED');
    if (r.ok) throw new Error('unreachable');
    expect(r.error.retryAfterMs).toBe(5_000);
    expect(transport.calls).toHaveLength(3);
    // Retry-After 被 maxDelayMs 夹住：不会因为 provider 让等 5s 就把调用挂住 15s
    expect(delays).toEqual([1_000, 1_000]);
  });

  it('超时与连接失败分别归一为 TIMEOUT / UNAVAILABLE（都可重试）', async () => {
    const timeout = makeClient(() => transportFailure('TIMEOUT'));
    const r1 = await timeout.client.submit({ sourceId: 's', url: 'https://x' });
    expectFailure(r1, 'TIMEOUT');
    expect(timeout.transport.calls).toHaveLength(3);

    const network = makeClient(() => transportFailure('NETWORK'));
    expectFailure(await network.client.submit({ sourceId: 's', url: 'https://x' }), 'UNAVAILABLE');
  });

  it('响应头契约版本不兼容 → CONTRACT_MISMATCH，且不重试', async () => {
    const { client, transport } = makeClient(() =>
      http({ jobId: 'j', status: 'QUEUED' }, 200, { [CONTRACT_VERSION_HEADER]: '2.0.0' }),
    );
    expectFailure(await client.submit({ sourceId: 's', url: 'https://x' }), 'CONTRACT_MISMATCH');
    expect(transport.calls).toHaveLength(1);
  });
});

describe('CrawlKitClient —— 结果与证据完整性', () => {
  it('RUNNING（202）归一为 null：暂无结果不是失败', async () => {
    const { client } = makeClient(() => http({ jobId: 'job-1', status: 'RUNNING' }, 202));
    const r = await client.result('job-1');
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('unreachable');
    expect(r.value).toBeNull();
  });

  it('SUCCESS 且证据齐备 → 归一化结果（时间戳转 Date、null 日期保持 null）', async () => {
    const { client } = makeClient(() => http(resultWire()));
    const r = await client.result('job-1');
    if (!r.ok) throw new Error('unreachable');
    expect(r.value?.fetchedAt).toBeInstanceOf(Date);
    expect(r.value?.items[0]?.publishedAt).toBeNull();
  });

  it('SUCCESS 缺内容哈希 → INTEGRITY_FAILURE（不返回不可复核的结果）', async () => {
    const { client } = makeClient(() => http(resultWire({ rawHash: '' })));
    expectFailure(await client.result('job-1'), 'INTEGRITY_FAILURE');
  });

  it('SUCCESS 既无 rawRef 也无 document → INTEGRITY_FAILURE', async () => {
    const { client } = makeClient(() => http(resultWire({ rawRef: null, document: null })));
    expectFailure(await client.result('job-1'), 'INTEGRITY_FAILURE');
  });

  it('响应体不是 JSON → CONTRACT_MISMATCH（不当成空结果）', async () => {
    const { client } = makeClient(() => http('<html>gateway error</html>'));
    expectFailure(await client.result('job-1'), 'CONTRACT_MISMATCH');
  });

  it('请求路径带 jobId（URL 编码）', async () => {
    const { client, transport } = makeClient(() => http({ jobId: 'j', status: 'RUNNING' }, 202));
    await client.result('job/1');
    expect(transport.calls[0]?.path).toBe(`${CRAWLKIT_PATHS.submissions}/job%2F1`);
  });
});

describe('CrawlKitClient —— 健康与能力', () => {
  it('健康数据归一化（lastSuccessAt 转 Date，未声明 status 记 UNKNOWN）', async () => {
    const { client } = makeClient(() =>
      http([{ sourceId: 's1', successRate: 0.5, consecutiveFail: 2, lastSuccessAt: ISO }]),
    );
    const r = await client.health();
    if (!r.ok) throw new Error('unreachable');
    expect(r.value[0]?.lastSuccessAt).toBeInstanceOf(Date);
    expect(r.value[0]?.status).toBe('UNKNOWN');
  });

  it('能力兼容 → ok；major 不兼容 → CONTRACT_MISMATCH', async () => {
    const good = makeClient(() => http({ contractVersion: '1.0.0', acquisitionModes: ['HTTP'], status: 'OK' }));
    expect((await good.client.capabilities()).ok).toBe(true);

    const bad = makeClient(() => http({ contractVersion: '3.0.0', acquisitionModes: ['HTTP'], status: 'OK' }));
    expectFailure(await bad.client.capabilities(), 'CONTRACT_MISMATCH');
    expect(bad.transport.calls).toHaveLength(1);
  });
});

describe('CrawlKitClient —— 简单失败限流器（P2-05）', () => {
  it('连续耗尽重试达阈值后短路，窗口过后自动恢复', async () => {
    const { client, transport, clock } = makeClient(() => http('', 500));

    expectFailure(await client.submit({ sourceId: 's', url: 'https://x' }), 'UNAVAILABLE');
    expect(transport.calls).toHaveLength(3);
    expectFailure(await client.submit({ sourceId: 's', url: 'https://x' }), 'UNAVAILABLE');
    expect(transport.calls).toHaveLength(6);

    // 第三次：短路，不再打传输层
    expectFailure(await client.submit({ sourceId: 's', url: 'https://x' }), 'UNAVAILABLE');
    expect(transport.calls).toHaveLength(6);

    // 窗口过后重新放行（退避/熔断都不改变「失败不编造结果」这一点）
    clock.value += 1_001;
    expectFailure(await client.submit({ sourceId: 's', url: 'https://x' }), 'UNAVAILABLE');
    expect(transport.calls).toHaveLength(9);
  });

  it('语义失败不计入限流器：确定性结论不该短路后续正常调用', async () => {
    const { client, transport } = makeClient(() => http('', 404));
    for (let i = 0; i < 5; i += 1) {
      expectFailure(await client.submit({ sourceId: 's', url: 'https://x' }), 'NOT_FOUND');
    }
    // 限流器未触发：每次都真实打了传输层（各 1 次，不重试）
    expect(transport.calls).toHaveLength(5);
  });
});

describe('HttpCrawlKitTransport —— 真实传输层（假 fetch）', () => {
  const fetchOk = (calls: { url: string; init: RequestInit | undefined }[]) =>
    (async (input: unknown, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify({ jobId: 'j', status: 'QUEUED' }), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          [CONTRACT_VERSION_HEADER]: '1.0.0',
          [RETRY_AFTER_HEADER]: '3',
        },
      });
    }) as unknown as typeof fetch;

  it('拼接 URL/查询串，带上关联 id、附加头与 JSON 请求体', async () => {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const transport = new HttpCrawlKitTransport({
      baseUrl: 'https://crawlkit.internal/',
      headers: { authorization: 'Bearer test' },
      fetchImpl: fetchOk(calls),
    });

    const outcome = await transport.send({
      method: 'POST',
      path: CRAWLKIT_PATHS.submissions,
      query: { locale: 'en' },
      body: { url: 'https://example.com' },
      correlationId: 'corr-9',
      timeoutMs: 1_000,
    });

    expect(outcome.ok).toBe(true);
    expect(calls[0]?.url).toBe('https://crawlkit.internal/v1/crawl/submissions?locale=en');
    expect(calls[0]?.init?.method).toBe('POST');
    expect(calls[0]?.init?.body).toBe(JSON.stringify({ url: 'https://example.com' }));
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers[CORRELATION_ID_HEADER]).toBe('corr-9');
    expect(headers['authorization']).toBe('Bearer test');
    if (!outcome.ok) throw new Error('unreachable');
    // 只有适配器语义需要的响应头被透传
    expect(outcome.response.headers[CONTRACT_VERSION_HEADER]).toBe('1.0.0');
    expect(outcome.response.headers[RETRY_AFTER_HEADER]).toBe('3');
    expect(outcome.response.bodyText).toContain('jobId');
  });

  it('超时经 AbortSignal 中止，报 TIMEOUT（不是网络失败）', async () => {
    let aborted = false;
    const fetchImpl = ((_input: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('The operation was aborted'));
        });
      })) as unknown as typeof fetch;

    const transport = new HttpCrawlKitTransport({ baseUrl: 'https://crawlkit.internal', fetchImpl });
    const outcome = await transport.send({
      method: 'GET',
      path: CRAWLKIT_PATHS.capabilities,
      correlationId: 'corr-1',
      timeoutMs: 5,
    });
    expect(aborted).toBe(true);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error('unreachable');
    expect(outcome.kind).toBe('TIMEOUT');
  });

  it('连接层失败报 NETWORK', async () => {
    const fetchImpl = (async () => {
      throw new Error('connect ECONNREFUSED');
    }) as unknown as typeof fetch;
    const transport = new HttpCrawlKitTransport({ baseUrl: 'https://crawlkit.internal', fetchImpl });
    const outcome = await transport.send({
      method: 'GET',
      path: CRAWLKIT_PATHS.capabilities,
      correlationId: 'corr-1',
      timeoutMs: 100,
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error('unreachable');
    expect(outcome.kind).toBe('NETWORK');
    expect(outcome.message).toContain('ECONNREFUSED');
  });

  it('空 baseUrl 直接拒绝（禁止静默回退假服务）', () => {
    expect(() => new HttpCrawlKitTransport({ baseUrl: '  ' })).toThrow(/baseUrl/);
  });
});
