/**
 * P2-01 / P2-06 消费方契约测试：解析、详情、附近。
 *
 * 真实客户端代码 + fixture transport（clp/v1）——不打真实 provider，不测 provider 内部。
 * 覆盖 L3 要求的用例：hit / no-match / ambiguous / stale / version 相关一致性检查。
 */

import { describe, expect, it } from 'vitest';
import {
  CAPABILITIES_PATH,
  RESOLVE_PATH,
  NEARBY_PATH,
  capabilitiesRoute,
  detailPath,
  detailRoute,
  nearbyRoute,
  rawCandidate,
  rawDetail,
  rawErrorEnvelope,
  rawMinimalCandidate,
  rawNearby,
  rawResolve,
  resolveRoute,
} from './fixtures/clp-contract-v1.js';
import { harness } from './helpers.js';

describe('resolve — 命中与投影映射', () => {
  it('单候选 ⇒ MATCH，字段映射为消费方投影', async () => {
    const { client, transport } = harness([
      capabilitiesRoute(),
      resolveRoute(rawResolve([rawCandidate()])),
    ]);

    const result = await client.resolve({ query: '瑟平市场', locale: 'zh-CN' });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    if (result.value.status !== 'MATCH') throw new Error(`expected MATCH, got ${result.value.status}`);

    const candidate = result.value.candidate;
    expect(candidate.locationId).toBe('clp-ygn-0001');
    expect(candidate.kind).toBe('MARKET');
    expect(candidate.displayName).toBe('သီးပင်စားဈေး');
    expect(candidate.localName).toBe('သီးပင်စားဈေး');
    expect(candidate.adminPath).toEqual([{ locationId: 'clp-ygn', displayName: 'ရန်ကုန်' }]);
    expect(candidate.coordinates).toEqual({ lat: 16.8409, lng: 96.1735 });
    expect(candidate.confidence).toBe(0.92);
    expect(candidate.provenance).toHaveLength(1);
    expect(candidate.provenance[0]?.sourceId).toBe('clp-field-survey');
    expect(candidate.provenance[0]?.observedAt).toBeInstanceOf(Date);
    expect(candidate.provenance[0]?.observedAt?.toISOString()).toBe('2026-08-01T00:00:00.000Z');
    expect(candidate.freshness.status).toBe('CURRENT');
    expect(candidate.freshness.evaluatedAt).toBeInstanceOf(Date);
    // provider 的 requestId 带出来供对账。
    expect(result.requestId).toBe('clp-req-1');
    expect(result.correlationId).toBe(transport.calls[1]?.headers['x-request-id']);
  });

  it('provider 新增未声明字段不破坏消费方，也不带出本包边界', async () => {
    const { client } = harness([
      capabilitiesRoute(),
      resolveRoute(rawResolve([rawCandidate({ newProviderField: 'x', nested: { a: 1 } })])),
    ]);

    const result = await client.resolve({ query: '瑟平市场', locale: 'zh-CN' });
    if (!result.ok || result.value.status !== 'MATCH') throw new Error('expected MATCH');
    expect(Object.keys(result.value.candidate)).not.toContain('newProviderField');
    expect(Object.keys(result.value.candidate)).not.toContain('nested');
  });

  it('provider 少报可选字段时映射为 null 而不是编造值', async () => {
    const { client } = harness([
      capabilitiesRoute(),
      resolveRoute(rawResolve([rawMinimalCandidate()])),
    ]);

    const result = await client.resolve({ query: 'လှိုင်သာယာ', locale: 'my' });
    if (!result.ok || result.value.status !== 'MATCH') throw new Error('expected MATCH');
    const candidate = result.value.candidate;
    expect(candidate.localName).toBeNull();
    expect(candidate.coordinates).toBeNull();
    expect(candidate.confidence).toBeNull();
    expect(candidate.adminPath).toEqual([]);
    expect(candidate.provenance[0]?.sourceType).toBeNull();
    expect(candidate.provenance[0]?.observedAt).toBeNull();
  });

  it('请求按 CLP-01 发出：POST、JSON 体、关联 id 头、GET 无体', async () => {
    const { client, transport } = harness([
      capabilitiesRoute(),
      resolveRoute(rawResolve([rawCandidate()])),
    ]);

    await client.resolve({ query: '瑟平市场', locale: 'zh-CN', adminHint: 'Yangon', limit: 5 });
    expect(transport.calls).toHaveLength(2);
    expect(transport.calls[0]?.method).toBe('GET');
    expect(transport.calls[0]?.pathname).toBe(CAPABILITIES_PATH);
    expect(transport.calls[0]?.headers['content-type']).toBeUndefined();

    const call = transport.calls[1];
    expect(call?.method).toBe('POST');
    expect(call?.pathname).toBe(RESOLVE_PATH);
    expect(call?.headers['content-type']).toBe('application/json');
    expect(call?.headers['accept']).toBe('application/json');
    expect(call?.headers['x-request-id']).toMatch(/^corr-\d+$/);
    expect(call?.headers['x-mm-client']).toBe('@xcrossify/city-location-client');
    expect(call?.body).toEqual({
      query: '瑟平市场',
      locale: 'zh-CN',
      adminHint: 'Yangon',
      limit: 5,
    });
  });
});

describe('resolve — 零匹配与歧义都必须显式', () => {
  it('零候选 ⇒ NO_MATCH 结果（不是错误，也不是兜底）', async () => {
    const { client } = harness([capabilitiesRoute(), resolveRoute(rawResolve([]))]);
    const result = await client.resolve({ query: '不存在的地点', locale: 'zh-CN' });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected ok');
    expect(result.value).toEqual({ status: 'NO_MATCH' });
  });

  it('provider 错误码 NO_MATCH ⇒ NOT_FOUND 失败', async () => {
    const { client } = harness([
      capabilitiesRoute(),
      resolveRoute(rawErrorEnvelope('NO_MATCH', '零匹配'), 404),
    ]);
    const result = await client.resolve({ query: '不存在的地点', locale: 'zh-CN' });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('NOT_FOUND');
    expect(result.error.retryable).toBe(false);
    expect(result.error.httpStatus).toBe(404);
    expect(result.error.details?.['providerCode']).toBe('NO_MATCH');
    expect(result.error.requestId).toBe('clp-req-err');
  });

  it('provider 错误码 AMBIGUOUS ⇒ AMBIGUOUS 失败（不替用户选）', async () => {
    const { client } = harness([
      capabilitiesRoute(),
      resolveRoute(rawErrorEnvelope('AMBIGUOUS', '候选过多'), 409),
    ]);
    const result = await client.resolve({ query: '市场', locale: 'zh-CN' });
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('AMBIGUOUS');
  });

  it('多候选 ⇒ AMBIGUOUS，即使 provider 声称唯一', async () => {
    const { client } = harness([
      capabilitiesRoute(),
      resolveRoute(
        rawResolve(
          [
            rawCandidate(),
            rawCandidate({ locationId: 'clp-ygn-0002', displayName: 'အခြားဈေး' }),
          ],
          { ambiguous: false },
        ),
      ),
    ]);
    const result = await client.resolve({ query: '市场', locale: 'zh-CN' });
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.status).toBe('AMBIGUOUS');
    if (result.value.status !== 'AMBIGUOUS') throw new Error('expected AMBIGUOUS');
    expect(result.value.candidates.map((c) => c.locationId)).toEqual(['clp-ygn-0001', 'clp-ygn-0002']);
  });

  it('provider 标 ambiguous 但只回一条 ⇒ 仍 AMBIGUOUS', async () => {
    const { client } = harness([
      capabilitiesRoute(),
      resolveRoute(rawResolve([rawCandidate()], { ambiguous: true })),
    ]);
    const result = await client.resolve({ query: '市场', locale: 'zh-CN' });
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.status).toBe('AMBIGUOUS');
  });

  it('provider 标 ambiguous 且零候选 ⇒ 不凭空造候选，归 NO_MATCH', async () => {
    const { client } = harness([
      capabilitiesRoute(),
      resolveRoute(rawResolve([], { ambiguous: true })),
    ]);
    const result = await client.resolve({ query: '市场', locale: 'zh-CN' });
    if (!result.ok) throw new Error('expected ok');
    expect(result.value).toEqual({ status: 'NO_MATCH' });
  });
});

describe('resolve — 完整性与新鲜度闸门', () => {
  it('回显 query 与请求不一致 ⇒ INTEGRITY_FAILURE', async () => {
    const { client } = harness([
      capabilitiesRoute(),
      resolveRoute(rawResolve([rawCandidate()], { query: '别的地点' })),
    ]);
    const result = await client.resolve({ query: '瑟平市场', locale: 'zh-CN' });
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('INTEGRITY_FAILURE');
    expect(result.error.details?.['returnedQuery']).toBe('别的地点');
  });

  it('同一响应内重复 locationId ⇒ INTEGRITY_FAILURE（先于歧义判定）', async () => {
    const { client } = harness([
      capabilitiesRoute(),
      resolveRoute(rawResolve([rawCandidate(), rawCandidate()])),
    ]);
    const result = await client.resolve({ query: '瑟平市场', locale: 'zh-CN' });
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('INTEGRITY_FAILURE');
    expect(result.error.details?.['locationId']).toBe('clp-ygn-0001');
  });

  it('provider 报 STALE ⇒ STALE_OR_INSUFFICIENT，且理由可区分', async () => {
    const { client } = harness([
      capabilitiesRoute(),
      resolveRoute(
        rawResolve([rawCandidate({ freshness: { status: 'STALE', evaluatedAt: '2026-09-10T00:00:00Z' } })]),
      ),
    ]);
    const result = await client.resolve({ query: '瑟平市场', locale: 'zh-CN' });
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('STALE_OR_INSUFFICIENT');
    expect(result.error.details?.['reason']).toBe('FRESHNESS_STALE');
  });

  it('provider 报 AGING ⇒ 默认策略拒收（只接受 CURRENT）', async () => {
    const { client } = harness([
      capabilitiesRoute(),
      resolveRoute(
        rawResolve([rawCandidate({ freshness: { status: 'AGING', evaluatedAt: '2026-09-10T00:00:00Z' } })]),
      ),
    ]);
    const result = await client.resolve({ query: '瑟平市场', locale: 'zh-CN' });
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('STALE_OR_INSUFFICIENT');
    expect(result.error.details?.['reason']).toBe('FRESHNESS_AGING');
  });

  it('provider 未报新鲜度 ⇒ 默认拒收；显式放宽策略时才接受，且状态标 UNKNOWN', async () => {
    const routes = [
      capabilitiesRoute(),
      resolveRoute(rawResolve([rawCandidate({ freshness: undefined })])),
    ];

    const strict = harness(routes);
    const rejected = await strict.client.resolve({ query: '瑟平市场', locale: 'zh-CN' });
    if (rejected.ok) throw new Error('expected failure');
    expect(rejected.error.code).toBe('STALE_OR_INSUFFICIENT');
    expect(rejected.error.details?.['reason']).toBe('FRESHNESS_NOT_REPORTED');

    const lenient = harness(routes, {
      freshnessPolicy: { acceptableStatuses: ['CURRENT'], rejectWhenMissing: false },
    });
    const accepted = await lenient.client.resolve({ query: '瑟平市场', locale: 'zh-CN' });
    if (!accepted.ok || accepted.value.status !== 'MATCH') throw new Error('expected MATCH');
    expect(accepted.value.candidate.freshness).toEqual({ status: 'UNKNOWN', evaluatedAt: null });
  });

  it('来源为空 ⇒ STALE_OR_INSUFFICIENT (PROVENANCE_MISSING)', async () => {
    const { client } = harness([
      capabilitiesRoute(),
      resolveRoute(rawResolve([rawCandidate({ provenance: [] })])),
    ]);
    const result = await client.resolve({ query: '瑟平市场', locale: 'zh-CN' });
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('STALE_OR_INSUFFICIENT');
    expect(result.error.details?.['reason']).toBe('PROVENANCE_MISSING');
  });
});

describe('resolve — 响应不符合消费方契约', () => {
  const cases: ReadonlyArray<{ readonly name: string; readonly candidate: unknown }> = [
    { name: '缺 locationId', candidate: rawCandidate({ locationId: undefined }) },
    { name: '缺 provenance', candidate: rawCandidate({ provenance: undefined }) },
    { name: 'locationId 为空白', candidate: rawCandidate({ locationId: '   ' }) },
    { name: 'provenance.sourceId 为空白', candidate: rawCandidate({ provenance: [{ sourceId: ' ' }] }) },
    { name: '坐标越界', candidate: rawCandidate({ coordinates: { lat: 120, lng: 96 } }) },
    { name: 'confidence 不在 [0,1]', candidate: rawCandidate({ confidence: 1.5 }) },
    {
      name: '新鲜度状态未声明',
      candidate: rawCandidate({ freshness: { status: 'FRESH', evaluatedAt: '2026-09-10T00:00:00Z' } }),
    },
    {
      name: 'evaluatedAt 不是有效日历日期',
      candidate: rawCandidate({ freshness: { status: 'CURRENT', evaluatedAt: '2026-02-30T00:00:00Z' } }),
    },
  ];

  for (const testCase of cases) {
    it(`${testCase.name} ⇒ CONTRACT_MISMATCH（带 issue 路径、不重试）`, async () => {
      const { client, transport } = harness([
        capabilitiesRoute(),
        resolveRoute(rawResolve([testCase.candidate])),
      ]);
      const result = await client.resolve({ query: '瑟平市场', locale: 'zh-CN' });
      if (result.ok) throw new Error('expected failure');
      expect(result.error.code).toBe('CONTRACT_MISMATCH');
      expect(result.error.retryable).toBe(false);
      const issues = result.error.details?.['issues'];
      expect(Array.isArray(issues)).toBe(true);
      if (!Array.isArray(issues)) throw new Error('expected issues');
      expect(issues.length).toBeGreaterThan(0);
      expect(transport.countOf(RESOLVE_PATH)).toBe(1);
    });
  }

  it('响应体不是 JSON ⇒ CONTRACT_MISMATCH（附原文片段）', async () => {
    const { client } = harness([
      capabilitiesRoute(),
      { method: 'POST', path: RESOLVE_PATH, rawBody: '<html>gateway</html>' },
    ]);
    const result = await client.resolve({ query: '瑟平市场', locale: 'zh-CN' });
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('CONTRACT_MISMATCH');
    expect(result.error.details?.['bodyPreview']).toBe('<html>gateway</html>');
  });

  it('provider 自造未声明错误码且状态码无法归类 ⇒ CONTRACT_MISMATCH', async () => {
    const { client } = harness([
      capabilitiesRoute(),
      { method: 'POST', path: RESOLVE_PATH, status: 200, body: rawErrorEnvelope('SOMETHING_NEW', '新语义') },
    ]);
    const result = await client.resolve({ query: '瑟平市场', locale: 'zh-CN' });
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('CONTRACT_MISMATCH');
    expect(result.error.details?.['providerCode']).toBe('SOMETHING_NEW');
  });
});

describe('detail — 同一 locationId 的权威详情', () => {
  it('命中：GET 带 locale 查询，locationId 正确转义', async () => {
    const locationId = 'clp-ygn:0001';
    const { client, transport } = harness([
      capabilitiesRoute(),
      detailRoute(locationId, rawDetail(rawCandidate({ locationId }))),
    ]);

    const result = await client.detail({ locationId, locale: 'zh-CN' });
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.locationId).toBe(locationId);
    expect(transport.calls[1]?.method).toBe('GET');
    expect(transport.calls[1]?.pathname).toBe(detailPath(locationId));
    expect(transport.calls[1]?.url).toContain('locale=zh-CN');
  });

  it('返回了另一个位置 ⇒ INTEGRITY_FAILURE（不接受张冠李戴）', async () => {
    const { client } = harness([
      capabilitiesRoute(),
      detailRoute('clp-ygn-0001', rawDetail(rawCandidate({ locationId: 'clp-ygn-9999' }))),
    ]);
    const result = await client.detail({ locationId: 'clp-ygn-0001', locale: 'zh-CN' });
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('INTEGRITY_FAILURE');
    expect(result.error.details?.['returnedLocationId']).toBe('clp-ygn-9999');
  });

  it('provider 无此 id ⇒ NOT_FOUND', async () => {
    const { client } = harness([
      capabilitiesRoute(),
      detailRoute('clp-ygn-0404', rawErrorEnvelope('NO_MATCH', '无此位置'), 404),
    ]);
    const result = await client.detail({ locationId: 'clp-ygn-0404', locale: 'zh-CN' });
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('NOT_FOUND');
  });

  it('详情同样受新鲜度闸门约束', async () => {
    const { client } = harness([
      capabilitiesRoute(),
      detailRoute(
        'clp-ygn-0001',
        rawDetail(rawCandidate({ freshness: { status: 'STALE', evaluatedAt: '2026-09-10T00:00:00Z' } })),
      ),
    ]);
    const result = await client.detail({ locationId: 'clp-ygn-0001', locale: 'zh-CN' });
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('STALE_OR_INSUFFICIENT');
    expect(result.error.details?.['operation']).toBe('detail');
  });
});

describe('nearby — 类目检索（Money 用）', () => {
  it('命中：请求体带 center/categories/radius，结果为投影数组', async () => {
    const { client, transport } = harness([
      capabilitiesRoute(),
      nearbyRoute(rawNearby([rawCandidate(), rawMinimalCandidate()])),
    ]);

    const result = await client.nearby({
      center: { locationId: 'clp-ygn-0001' },
      categories: ['MARKET', 'PHARMACY'],
      radiusMeters: 1500,
      locale: 'zh-CN',
      limit: 10,
    });
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.map((c) => c.locationId)).toEqual(['clp-ygn-0001', 'clp-ygn-0002']);
    expect(transport.calls[1]?.pathname).toBe(NEARBY_PATH);
    expect(transport.calls[1]?.body).toEqual({
      center: { locationId: 'clp-ygn-0001' },
      categories: ['MARKET', 'PHARMACY'],
      radiusMeters: 1500,
      locale: 'zh-CN',
      limit: 10,
    });
  });

  it('空结果集是显式事实：返回空数组，不编造周边', async () => {
    const { client } = harness([capabilitiesRoute(), nearbyRoute(rawNearby([]))]);
    const result = await client.nearby({
      center: { lat: 16.8409, lng: 96.1735 },
      categories: ['PHARMACY'],
      locale: 'en',
    });
    if (!result.ok) throw new Error('expected ok');
    expect(result.value).toEqual([]);
  });

  it('结果里出现重复 locationId ⇒ INTEGRITY_FAILURE', async () => {
    const { client } = harness([
      capabilitiesRoute(),
      nearbyRoute(rawNearby([rawCandidate(), rawCandidate()])),
    ]);
    const result = await client.nearby({
      center: { locationId: 'clp-ygn-0001' },
      categories: ['MARKET'],
      locale: 'zh-CN',
    });
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('INTEGRITY_FAILURE');
  });

  it('结果里有不可用项 ⇒ 整体失败并指出是哪一条（不静默过滤）', async () => {
    const { client } = harness([
      capabilitiesRoute(),
      nearbyRoute(
        rawNearby([
          rawCandidate(),
          rawCandidate({
            locationId: 'clp-ygn-0002',
            freshness: { status: 'STALE', evaluatedAt: '2026-09-10T00:00:00Z' },
          }),
        ]),
      ),
    ]);
    const result = await client.nearby({
      center: { locationId: 'clp-ygn-0001' },
      categories: ['MARKET'],
      locale: 'zh-CN',
    });
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('STALE_OR_INSUFFICIENT');
    expect(result.error.details?.['locationId']).toBe('clp-ygn-0002');
  });
});
