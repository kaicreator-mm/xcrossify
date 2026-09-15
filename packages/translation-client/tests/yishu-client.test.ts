/**
 * YISHU 消费方契约测试（P2-06）。
 *
 * 跑的是真实 client 代码（序列化/解析/错误归一化/韧性），
 * 只把传输换成契约 fake —— 一起不打真实网络。
 * 只覆盖本项目实际消费的交互，不测提供方内部实现。
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_HIT_RATE_THRESHOLD,
  FakeYishuTransport,
  ProviderFailureError,
  TranslationRejectedError,
  YISHU_CONTRACT_VERSION,
  YishuClient,
  YishuClientConfigError,
  createYishuClient,
  parseCapabilities,
  verifyIntegrity,
  type Scene,
  type TranslateRequest,
} from '../src/index.js';

const BASE_URL = 'http://yishu.test.invalid';

interface Harness {
  readonly client: YishuClient;
  readonly fake: FakeYishuTransport;
  readonly waits: number[];
  readonly calls: readonly { method: string; path: string; correlationId: string | null; contractVersion: string | null; body: unknown }[];
}

function harness(
  fakeOptions: ConstructorParameters<typeof FakeYishuTransport>[0] = {},
  clientOptions: Partial<ConstructorParameters<typeof YishuClient>[0]> = {},
): Harness {
  const fake = new FakeYishuTransport(fakeOptions);
  const waits: number[] = [];
  const client = createYishuClient({
    baseUrl: BASE_URL,
    fetchImpl: fake.fetch,
    // 退避注入：不真的等待，但可断言等待时长。
    sleep: async (ms: number) => {
      waits.push(ms);
    },
    ...clientOptions,
  });
  return { client, fake, waits, calls: fake.calls };
}

const REQ: TranslateRequest = {
  text: '黑芝麻报价多少',
  sceneId: 'market-inquiry',
  sourceLang: 'zh',
  targetLang: 'my',
  clientRef: 'c-1',
};

async function sceneOf(client: YishuClient, id: string): Promise<Scene> {
  const scene = await client.getScene(id);
  if (!scene) throw new Error(`夹具缺少场景 ${id}`);
  return scene;
}

// ---------------------------------------------------------------------------
// 能力 / 版本检查（YS-01、YS-04、YS-06）
// ---------------------------------------------------------------------------

describe('能力与版本检查', () => {
  it('能力发现：契约版本、方向、场景、能力位', async () => {
    const { client } = harness();
    const caps = await client.capabilities();
    expect(caps.contractVersion).toBe(YISHU_CONTRACT_VERSION);
    expect(caps.supportedPairs).toContainEqual({ sourceLang: 'zh-CN', targetLang: 'my' });
    expect(caps.scenes?.map((s) => s.id)).toContain('market-inquiry');
    expect(caps.missStats).toBe(true);
  });

  it('每次请求都带契约版本头与关联 ID（可运维归因）', async () => {
    const { client, fake } = harness();
    await client.translate(REQ);
    for (const call of fake.calls) {
      expect(call.contractVersion).toBe(YISHU_CONTRACT_VERSION);
      expect(call.correlationId).toBeTruthy();
    }
  });

  it('提供方契约版本不在白名单 → CONTRACT_MISMATCH，不继续翻译', async () => {
    const { client, fake } = harness({ contractVersion: '从未来来的版本' });
    const err = await client.translate(REQ).catch((e: unknown) => e as ProviderFailureError);
    expect(err).toBeInstanceOf(ProviderFailureError);
    expect(err.kind).toBe('CONTRACT_MISMATCH');
    expect(err.failure.providerCode).toBe('CONTRACT_VERSION_UNSUPPORTED');
    expect(fake.calls.some((c) => c.path === '/v1/translate')).toBe(false);
  });

  it('不支持的语言方向 → CONTRACT_MISMATCH，且不发翻译请求（不回退其它语言）', async () => {
    const { client, fake } = harness({ supportedPairs: [{ sourceLang: 'zh-CN', targetLang: 'en' }] });
    const err = await client
      .translate({ ...REQ, sourceLang: 'my' })
      .catch((e: unknown) => e as ProviderFailureError);
    expect(err.kind).toBe('CONTRACT_MISMATCH');
    expect(err.failure.providerCode).toBe('UNSUPPORTED_LANGUAGE_PAIR');
    expect(fake.calls.some((c) => c.path === '/v1/translate')).toBe(false);
  });

  it('提供方未公开场景发现能力 → 抛 CONTRACT_MISMATCH，不把缺失当成空集', async () => {
    const { client } = harness({ exposeScenes: false });
    await expect(client.listScenes()).rejects.toBeInstanceOf(ProviderFailureError);
    await expect(client.getScene('market-inquiry')).rejects.toBeInstanceOf(ProviderFailureError);
  });

  it('未声明 missStats 能力 → 抛 CONTRACT_MISMATCH，不用空数组充数', async () => {
    const { client } = harness({ missStats: false });
    await expect(client.missStats()).rejects.toBeInstanceOf(ProviderFailureError);
  });

  it('缺少 baseUrl 是配置错误，在构造时失败（不猜默认提供方地址）', () => {
    expect(() => createYishuClient({ baseUrl: '  ' })).toThrow(YishuClientConfigError);
  });

  it('静态头（认证等）随每个请求发出，适配器不内置凭据', async () => {
    const { client, fake } = harness({}, { headers: { authorization: 'Bearer test-token' } });
    await client.translate(REQ);
    expect(fake.calls.length).toBeGreaterThan(0);
    for (const call of fake.calls) {
      expect(call.headers['authorization']).toBe('Bearer test-token');
    }
  });
});

// ---------------------------------------------------------------------------
// 响应映射（YS-02 / YS-03）
// ---------------------------------------------------------------------------

describe('翻译响应映射', () => {
  it('wire 字段名映射到内部契约，且 clientRef 原样回带', async () => {
    const { client } = harness();
    const res = await client.translate(REQ);
    expect(res.clientRef).toBe('c-1');
    expect(res.requestId).toBeTruthy();
    // 线上 protectedValuesIntact ↔ 内部 placeholderIntact
    expect(res.validation).toEqual({ placeholderIntact: true, numbersIntact: true });
    expect(res.segments.length).toBeGreaterThan(0);
  });

  it('分段来源与术语溯源被保留（TERM_EXACT + termId）', async () => {
    const { client } = harness();
    const res = await client.translate(REQ);
    const term = res.segments.find((s) => s.origin === 'TERM_EXACT');
    expect(term?.termId).toBe('T0001');
  });

  it('覆盖率由本项目侧推导，不采信提供方自报', async () => {
    const { client } = harness();
    const res = await client.translate(REQ);
    // 「黑芝麻报价多少」：术语 5 字命中 / 共 7 字
    expect(res.coverage.totalChars).toBe(REQ.text.length);
    expect(res.coverage.termHitChars).toBe(5);
    expect(res.coverage.generatedChars).toBe(2);
    expect(res.coverage.hitRate).toBeCloseTo(5 / 7, 5);
    expect(res.coverage.hitRate).toBeGreaterThan(DEFAULT_HIT_RATE_THRESHOLD);
  });

  it('未命中片段在本地派生，供术语表回流', async () => {
    const { client } = harness();
    const res = await client.translate(REQ);
    expect(res.misses.map((m) => m.text)).toContain('多少');
    expect(res.misses[0]?.sceneId).toBe('market-inquiry');
    expect(res.misses[0]?.occurredAt).toBeInstanceOf(Date);
  });

  it('只返回 text 的提供方：合成单段并按最低可信度处理，不虚报命中率', async () => {
    const fake = new FakeYishuTransport();
    const client = createYishuClient({
      baseUrl: BASE_URL,
      // 该提供方只回 text（YS-03 允许）：segment 缺失
      fetchImpl: async (input, init) => {
        if (input.endsWith('/v1/capabilities')) return fake.fetch(input, init);
        return new Response(
          JSON.stringify({
            requestId: 'r-text-only',
            clientRef: 'c-1',
            text: '[MT:my]黑芝麻报价多少',
            validation: { protectedValuesIntact: true, numbersIntact: true },
            reviewRequired: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
      sleep: async () => {},
    });
    const res = await client.translate(REQ);
    expect(res.segments).toEqual([
      { source: REQ.text, target: '[MT:my]黑芝麻报价多少', origin: 'MT_GENERATED' },
    ]);
    expect(res.coverage.hitRate).toBe(0);
  });

  it('响应 clientRef 与请求不一致 → CONTRACT_MISMATCH（不错配结果）', async () => {
    const fake = new FakeYishuTransport();
    const client = createYishuClient({
      baseUrl: BASE_URL,
      fetchImpl: async (input, init) => {
        if (input.endsWith('/v1/capabilities')) return fake.fetch(input, init);
        return new Response(
          JSON.stringify({
            requestId: 'r',
            clientRef: '别的请求',
            segments: [{ source: REQ.text, target: REQ.text, origin: 'MT_GENERATED' }],
            validation: { protectedValuesIntact: true, numbersIntact: true },
            reviewRequired: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
      sleep: async () => {},
    });
    const err = await client.translate(REQ).catch((e: unknown) => e as ProviderFailureError);
    expect(err.kind).toBe('CONTRACT_MISMATCH');
  });

  it('响应缺少 validation → CONTRACT_MISMATCH（不是「读成 undefined 继续跑」）', async () => {
    const fake = new FakeYishuTransport();
    const client = createYishuClient({
      baseUrl: BASE_URL,
      fetchImpl: async (input, init) => {
        if (input.endsWith('/v1/capabilities')) return fake.fetch(input, init);
        return new Response(JSON.stringify({ requestId: 'r', clientRef: 'c-1', text: 'x' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
      sleep: async () => {},
    });
    const err = await client.translate(REQ).catch((e: unknown) => e as ProviderFailureError);
    expect(err.kind).toBe('CONTRACT_MISMATCH');
  });

  it('本地必填校验失败（空 text / 空 clientRef）→ INVALID_REQUEST，不打网络', async () => {
    const { client, fake } = harness();
    const emptyText = await client
      .translate({ ...REQ, text: '' })
      .catch((e: unknown) => e as ProviderFailureError);
    expect(emptyText.kind).toBe('INVALID_REQUEST');
    const emptyRef = await client
      .translate({ ...REQ, clientRef: '  ' })
      .catch((e: unknown) => e as ProviderFailureError);
    expect(emptyRef.kind).toBe('INVALID_REQUEST');
    expect(fake.calls.some((c) => c.path === '/v1/translate')).toBe(false);
  });

  it('场景描述符缺风险等级/状态时按最保守值解析（HIGH / DRAFT）', () => {
    const caps = parseCapabilities(
      {
        contractVersion: YISHU_CONTRACT_VERSION,
        supportedPairs: [],
        tones: ['DIRECT'],
        scenes: [{ id: 's-partial', defaultTone: 'DIRECT', domain: 'DAILY', version: 1 }],
      },
      { correlationId: 'c-parse', attempts: 1 },
    );
    expect(caps.scenes?.[0]?.riskLevel).toBe('HIGH');
    expect(caps.scenes?.[0]?.status).toBe('DRAFT');
    expect(caps.scenes?.[0]?.nameZh).toBe('s-partial');
  });
});

// ---------------------------------------------------------------------------
// 消费方正确性资产不被削弱
// ---------------------------------------------------------------------------

describe('完整性重算（铁律 6）在真实 client 路径上依然生效', () => {
  it('服务方自报完好但输出被篡改 → 本地重算拒绝', async () => {
    const { client, fake } = harness();
    fake.tamperProtectedValues = true;
    const req: TranslateRequest = { ...REQ, text: '黑芝麻 5 kg 报价' };
    const res = await client.translate(req);
    expect(res.validation.placeholderIntact).toBe(true); // 服务方声称完好
    expect(() => verifyIntegrity(req, res)).toThrow(TranslationRejectedError);
  });

  it('随行受保护值被改写 → 本地重算拒绝', async () => {
    const { client, fake } = harness();
    fake.tamperProtectedValues = true;
    const req: TranslateRequest = {
      ...REQ,
      text: '合同号 MMK-2026-0001 生效',
      protectedValues: [{ id: 'pv-1', value: 'MMK-2026-0001', type: 'STANDARD_CODE' }],
    };
    const res = await client.translate(req);
    expect(() => verifyIntegrity(req, res)).toThrow(TranslationRejectedError);
    expect(() => verifyIntegrity(req, res)).toThrow(/被改写/);
  });

  it('随行受保护值原样保真时通过，且值真的发到了提供方', async () => {
    const { client, fake } = harness();
    const req: TranslateRequest = {
      ...REQ,
      text: '合同号 MMK-2026-0001 生效',
      protectedValues: [{ id: 'pv-1', value: 'MMK-2026-0001', type: 'STANDARD_CODE' }],
    };
    const res = await client.translate(req);
    expect(() => verifyIntegrity(req, res)).not.toThrow();
    const sent = fake.calls.find((c) => c.path === '/v1/translate');
    expect(sent?.body).toMatchObject({
      protectedValues: [{ id: 'pv-1', value: 'MMK-2026-0001', type: 'STANDARD_CODE' }],
      sceneId: 'market-inquiry',
      sourceLang: 'zh-CN',
      targetLang: 'my',
      clientRef: 'c-1',
    });
  });
});

// ---------------------------------------------------------------------------
// 韧性（P2-05）：超时 / 有界重试 / 关联 ID / 无编造 fallback
// ---------------------------------------------------------------------------

describe('超时与有界重试', () => {
  it('超时 → TIMEOUT，重试到上限后失败，不留任何编造结果', async () => {
    const { client, fake, waits } = harness(
      {},
      { timeoutMs: 10, maxAttempts: 3, retryBaseDelayMs: 1, maxRetryDelayMs: 2 },
    );
    fake.scriptFault({ hangMs: 60, times: 5 });
    const err = await client.translate(REQ).catch((e: unknown) => e as ProviderFailureError);
    expect(err.kind).toBe('TIMEOUT');
    expect(err.failure.retryable).toBe(true);
    expect(err.failure.attempts).toBe(3);
    // 3 次尝试之间发生 2 次退避；上限被封顶
    expect(waits).toHaveLength(2);
    expect(Math.max(...waits)).toBeLessThanOrEqual(2);
  });

  it('瞬时 503 后有界重试成功，返回真实结果（不是 fallback）', async () => {
    const { client, fake } = harness(
      {},
      { maxAttempts: 3, retryBaseDelayMs: 1, maxRetryDelayMs: 2 },
    );
    fake.scriptFault({ status: 503, code: 'UNAVAILABLE', times: 1 });
    fake.scriptFault({ status: 503, code: 'UNAVAILABLE', times: 1 });
    const res = await client.translate(REQ);
    expect(res.segments.length).toBeGreaterThan(0);
    expect(res.requestId).toBeTruthy();
  });

  it('语义类错误不重试：400 INVALID_REQUEST 只打一次网络', async () => {
    const { client, fake, waits } = harness();
    await client.capabilities(); // 故障只作用于翻译请求
    fake.scriptFault({ status: 400, code: 'INVALID_REQUEST', times: 5 });
    const err = await client.translate(REQ).catch((e: unknown) => e as ProviderFailureError);
    expect(err.kind).toBe('INVALID_REQUEST');
    expect(err.failure.retryable).toBe(false);
    expect(err.failure.attempts).toBe(1);
    expect(waits).toHaveLength(0);
    // 能力发现 1 次 + 翻译 1 次
    expect(fake.calls.filter((c) => c.path === '/v1/translate')).toHaveLength(1);
  });

  it('429 + Retry-After：等待时长被 maxRetryDelayMs 封顶', async () => {
    const { client, fake, waits } = harness(
      {},
      { maxAttempts: 2, retryBaseDelayMs: 1, maxRetryDelayMs: 50 },
    );
    fake.scriptFault({ status: 429, code: 'RATE_LIMITED', retryAfterSeconds: 5, times: 2 });
    const err = await client.translate(REQ).catch((e: unknown) => e as ProviderFailureError);
    expect(err.kind).toBe('RATE_LIMITED');
    expect(waits).toEqual([50]);
  });

  it('网络不可达 → UNAVAILABLE，关联 ID 跨重试保持不变', async () => {
    const { client, fake } = harness({}, { maxAttempts: 3, retryBaseDelayMs: 1, maxRetryDelayMs: 1 });
    await client.capabilities(); // 先完成能力发现，故障只作用于翻译请求
    fake.scriptFault({ networkError: true, times: 2 });
    const res = await client.translate(REQ);
    const translateCalls = fake.calls.filter((c) => c.path === '/v1/translate');
    expect(translateCalls).toHaveLength(3);
    const ids = new Set(translateCalls.map((c) => c.correlationId));
    expect(ids.size).toBe(1);
    expect(res.requestId).toBeTruthy();
  });

  it('响应体不是 JSON → CONTRACT_MISMATCH，不重试（重试同样的坏响应没有意义）', async () => {
    const { client, fake } = harness();
    fake.scriptFault({ status: 200, malformedBody: '<html>gateway</html>' });
    const err = await client.translate(REQ).catch((e: unknown) => e as ProviderFailureError);
    expect(err.kind).toBe('CONTRACT_MISMATCH');
    expect(err.failure.attempts).toBe(1);
  });

  it('连续失败达阈值后进入冷却：窗口内不再打网络', async () => {
    let nowMs = 1_000_000;
    const { client, fake } = harness(
      {},
      {
        maxAttempts: 1,
        failureThreshold: 2,
        cooldownMs: 60_000,
        now: () => new Date(nowMs),
        sleep: async () => {},
      },
    );
    fake.scriptFault({ status: 503, times: 10 });
    await client.translate(REQ).catch(() => undefined);
    await client.translate(REQ).catch(() => undefined);
    const callsBefore = fake.calls.length;
    const err = await client.translate(REQ).catch((e: unknown) => e as ProviderFailureError);
    expect(err.kind).toBe('UNAVAILABLE');
    expect(err.failure.attempts).toBe(0); // 0 = 未发起网络调用
    expect(fake.calls.length).toBe(callsBefore);

    // 冷却结束后恢复真实调用（不是永久熔断）
    nowMs += 61_000;
    const after = await client.translate(REQ).catch((e: unknown) => e as ProviderFailureError);
    expect(fake.calls.length).toBeGreaterThan(callsBefore);
    expect(after.failure.attempts).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 场景与回流（YS-04）
// ---------------------------------------------------------------------------

describe('场景与未命中聚合', () => {
  it('场景只读消费：生效版本来自提供方，未找到返回 null（不推断填充）', async () => {
    const { client } = harness();
    const scene = await sceneOf(client, 'market-inquiry');
    expect(scene.nameZh).toBe('市场问价');
    expect(scene.version).toBe(1);
    await expect(client.getScene('no-such-scene')).resolves.toBeNull();
  });

  it('missStats 带上时间窗与场景维度，聚合由提供方解释', async () => {
    const { client, fake } = harness();
    await client.translate(REQ);
    const stats = await client.missStats({
      from: new Date(Date.now() - 60_000),
      to: new Date(Date.now() + 60_000),
      sceneId: 'market-inquiry',
    });
    expect(stats.length).toBeGreaterThan(0);
    expect(stats[0]?.scenes).toContain('market-inquiry');
    const call = fake.calls.find((c) => c.path === '/v1/miss-stats');
    expect(call?.body).toBeUndefined();
  });

  it('missStats 响应形状不符合契约 → CONTRACT_MISMATCH', async () => {
    const fake = new FakeYishuTransport();
    const client = createYishuClient({
      baseUrl: BASE_URL,
      fetchImpl: async (input, init) => {
        if (input.includes('/v1/miss-stats')) {
          return new Response(JSON.stringify({ items: [{ frequencyKey: 'x' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return fake.fetch(input, init);
      },
      sleep: async () => {},
    });
    await expect(client.missStats()).rejects.toBeInstanceOf(ProviderFailureError);
  });
});
