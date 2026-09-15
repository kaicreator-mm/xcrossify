/**
 * P2-01 版本 / 能力握手契约测试（EXT-CLP CLP-06、CLP-07 的消费侧）。
 *
 * 核心不变量：缺能力返回确定性失败（CONTRACT_MISMATCH），绝不降级 ——
 * 不改用其它操作、不省略 locale、不返回近似结果，也不重复探测能力。
 */

import { describe, expect, it } from 'vitest';
import { checkCapabilities, contractMajorOf, type CapabilityReport } from '../src/index.js';
import {
  CAPABILITIES_PATH,
  NEARBY_PATH,
  RESOLVE_PATH,
  capabilitiesRoute,
  detailPath,
  rawCandidate,
  rawErrorEnvelope,
  rawResolve,
  resolveRoute,
} from './fixtures/clp-contract-v1.js';
import { harness } from './helpers.js';

const ZH = { query: '瑟平市场', locale: 'zh-CN' as const };

const FULL_REPORT: CapabilityReport = {
  contractVersion: '1.4.2',
  supportedLocales: ['zh-CN', 'en', 'my'],
  operations: ['RESOLVE', 'DETAIL', 'NEARBY'],
  status: 'OK',
  categoryVocabularyVersion: '1',
};

describe('capabilities — provider 自报能力', () => {
  it('映射 CLP-06 字段；未报类目词表版本时据实为 null', async () => {
    const { client } = harness([
      capabilitiesRoute({ categoryVocabularyVersion: undefined }),
      resolveRoute(rawResolve([rawCandidate()])),
    ]);

    const result = await client.capabilities();
    if (!result.ok) throw new Error('expected ok');
    expect(result.value).toEqual({
      contractVersion: '1.0.0',
      supportedLocales: ['zh-CN', 'en', 'my'],
      operations: ['RESOLVE', 'DETAIL', 'NEARBY'],
      status: 'OK',
      categoryVocabularyVersion: null,
    });
    expect(result.requestId).toBeUndefined();
  });

  it('handshake() 可显式调用（组合根 fail-fast），且不重复探测', async () => {
    const { client, transport } = harness([capabilitiesRoute(), resolveRoute(rawResolve([rawCandidate()]))]);
    const first = await client.handshake();
    const second = await client.handshake();
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(transport.countOf(CAPABILITIES_PATH)).toBe(1);
  });

  it('能力探测对数据调用只发生一次（记忆化）', async () => {
    const { client, transport } = harness([
      capabilitiesRoute(),
      resolveRoute(rawResolve([rawCandidate()])),
      {
        method: 'GET',
        path: detailPath('clp-ygn-0001'),
        body: { requestId: 'r', location: rawCandidate() },
      },
      { method: 'POST', path: NEARBY_PATH, body: { requestId: 'r', results: [] } },
    ]);

    await client.resolve(ZH);
    await client.detail({ locationId: 'clp-ygn-0001', locale: 'zh-CN' });
    await client.nearby({ center: { locationId: 'clp-ygn-0001' }, categories: ['MARKET'], locale: 'zh-CN' });

    expect(transport.countOf(CAPABILITIES_PATH)).toBe(1);
  });

  it('capabilityCheck=OFF 时不做自动握手（显式契约由调用方负责）', async () => {
    const { client, transport } = harness([resolveRoute(rawResolve([rawCandidate()]))], {
      capabilityCheck: 'OFF',
    });
    const result = await client.resolve(ZH);
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.status).toBe('MATCH');
    expect(transport.calls).toHaveLength(1);
    expect(transport.countOf(CAPABILITIES_PATH)).toBe(0);
  });
});

describe('缺能力 ⇒ 确定性失败，不降级', () => {
  it('provider 不支持 RESOLVE ⇒ CONTRACT_MISMATCH，且不发数据请求', async () => {
    const { client, transport } = harness([
      capabilitiesRoute({ operations: ['DETAIL'] }),
      resolveRoute(rawResolve([rawCandidate()])),
    ]);

    const result = await client.resolve(ZH);
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('CONTRACT_MISMATCH');
    expect(result.error.retryable).toBe(false);
    expect(result.error.details?.['missing']).toEqual(['operations:RESOLVE']);
    expect(transport.countOf(RESOLVE_PATH)).toBe(0);
  });

  it('provider 不支持所需 locale ⇒ CONTRACT_MISMATCH；支持的语言照常可用', async () => {
    const routes = [
      capabilitiesRoute({ supportedLocales: ['zh-CN', 'en'] }),
      resolveRoute(rawResolve([rawCandidate()])),
    ];

    const unsupported = harness(routes);
    const failed = await unsupported.client.resolve({ query: 'ဈေး', locale: 'my' });
    if (failed.ok) throw new Error('expected failure');
    expect(failed.error.code).toBe('CONTRACT_MISMATCH');
    expect(failed.error.details?.['missing']).toEqual(['locales:my']);
    expect(unsupported.transport.countOf(RESOLVE_PATH)).toBe(0);

    const supported = harness(routes);
    const ok = await supported.client.resolve(ZH);
    expect(ok.ok).toBe(true);
  });

  it('契约主版本不匹配 ⇒ CONTRACT_MISMATCH（provider 版本留在 details）', async () => {
    const { client, transport } = harness([
      capabilitiesRoute({ contractVersion: '2.0.0' }),
      resolveRoute(rawResolve([rawCandidate()])),
    ]);

    const handshake = await client.handshake();
    if (handshake.ok) throw new Error('expected failure');
    expect(handshake.error.code).toBe('CONTRACT_MISMATCH');
    expect(handshake.error.details?.['providerContractVersion']).toBe('2.0.0');
    expect(handshake.error.details?.['supportedMajor']).toBe(1);

    const result = await client.resolve(ZH);
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('CONTRACT_MISMATCH');
    expect(transport.countOf(RESOLVE_PATH)).toBe(0);
  });

  it('provider 报 CONTRACT_VERSION_UNSUPPORTED ⇒ CONTRACT_MISMATCH 且不重试', async () => {
    const { client, transport } = harness([
      {
        method: 'GET',
        path: CAPABILITIES_PATH,
        status: 400,
        body: rawErrorEnvelope('CONTRACT_VERSION_UNSUPPORTED', '版本不受支持'),
      },
      resolveRoute(rawResolve([rawCandidate()])),
    ]);

    const result = await client.resolve(ZH);
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('CONTRACT_MISMATCH');
    expect(result.error.details?.['providerCode']).toBe('CONTRACT_VERSION_UNSUPPORTED');
    expect(transport.countOf(CAPABILITIES_PATH)).toBe(1);
    expect(transport.countOf(RESOLVE_PATH)).toBe(0);
  });

  it('provider 自报非 OK 状态 ⇒ UNAVAILABLE（不作为可用依赖）', async () => {
    const { client } = harness([
      capabilitiesRoute({ status: 'DEGRADED' }),
      resolveRoute(rawResolve([rawCandidate()])),
    ]);
    const result = await client.resolve(ZH);
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('UNAVAILABLE');
    expect(result.error.retryable).toBe(false);
    expect(result.error.details?.['status']).toBe('DEGRADED');
  });

  it('声明 NEARBY 却不提供类目词表版本 ⇒ CONTRACT_MISMATCH（CLP-03）', async () => {
    const { client, transport } = harness([
      capabilitiesRoute({ categoryVocabularyVersion: undefined }),
      { method: 'POST', path: NEARBY_PATH, body: { results: [] } },
    ]);
    const result = await client.nearby({
      center: { locationId: 'clp-ygn-0001' },
      categories: ['MARKET'],
      locale: 'zh-CN',
    });
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('CONTRACT_MISMATCH');
    expect(result.error.details?.['reason']).toBe('CATEGORY_VOCABULARY_NOT_VERSIONED');
    expect(transport.calls).toHaveLength(1);
  });

  it('不支持 NEARBY 时，缺类目词表版本不再构成问题', async () => {
    const { client } = harness([
      capabilitiesRoute({ operations: ['RESOLVE'], categoryVocabularyVersion: undefined }),
      resolveRoute(rawResolve([rawCandidate()])),
    ]);
    const result = await client.resolve(ZH);
    expect(result.ok).toBe(true);
  });

  it('握手失败（5xx）按其类别传播，不误报为契约问题', async () => {
    const { client, transport } = harness([
      { method: 'GET', path: CAPABILITIES_PATH, status: 500 },
      resolveRoute(rawResolve([rawCandidate()])),
    ]);
    const result = await client.resolve(ZH);
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('UNAVAILABLE');
    expect(transport.countOf(CAPABILITIES_PATH)).toBe(3); // 可重试类别按策略重试
    expect(transport.countOf(RESOLVE_PATH)).toBe(0);
  });

  it('能力探测自身的契约不符 ⇒ CONTRACT_MISMATCH', async () => {
    const { client } = harness([capabilitiesRoute({ contractVersion: undefined })]);
    const result = await client.capabilities();
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('CONTRACT_MISMATCH');
    expect(result.error.details?.['operation']).toBe('capabilities');
  });

  it('contractMajor 可配置：provider 主版本与配置一致时放行', async () => {
    const { client } = harness(
      [capabilitiesRoute({ contractVersion: '2.1.0' }), resolveRoute(rawResolve([rawCandidate()]))],
      { contractMajor: 2 },
    );
    const result = await client.resolve(ZH);
    expect(result.ok).toBe(true);
  });
});

describe('checkCapabilities — 握手断言的直接单测', () => {
  const context = { correlationId: 'corr-unit' };

  it('契约版本解析：只认数字开头的主版本', () => {
    expect(contractMajorOf('1')).toBe(1);
    expect(contractMajorOf('1.2.3')).toBe(1);
    expect(contractMajorOf(' 10.0.0')).toBe(10);
    expect(contractMajorOf('v1')).toBeNull();
    expect(contractMajorOf('')).toBeNull();
    expect(contractMajorOf('latest')).toBeNull();
  });

  it('全部满足时返回 null', () => {
    expect(
      checkCapabilities(FULL_REPORT, { contractMajor: 1, operation: 'RESOLVE', locale: 'my' }, context),
    ).toBeNull();
  });

  it('缺操作与缺语言同时出现时一并列出', () => {
    const failure = checkCapabilities(
      { ...FULL_REPORT, operations: ['DETAIL'], supportedLocales: ['en'] },
      { contractMajor: 1, operation: 'RESOLVE', locale: 'my' },
      context,
    );
    expect(failure?.code).toBe('CONTRACT_MISMATCH');
    expect(failure?.details?.['missing']).toEqual(['operations:RESOLVE', 'locales:my']);
    expect(failure?.correlationId).toBe('corr-unit');
  });

  it('版本不可解析与版本不符都判 CONTRACT_MISMATCH', () => {
    for (const contractVersion of ['latest', '2.0.0']) {
      const failure = checkCapabilities({ ...FULL_REPORT, contractVersion }, { contractMajor: 1 }, context);
      expect(failure?.code).toBe('CONTRACT_MISMATCH');
    }
  });

  it('状态先于具体能力判定', () => {
    const failure = checkCapabilities(
      { ...FULL_REPORT, status: 'DOWN', operations: [] },
      { contractMajor: 1, operation: 'RESOLVE' },
      context,
    );
    expect(failure?.code).toBe('UNAVAILABLE');
  });
});
