/**
 * 消费方契约 fixture（clp/v1）—— TASK_PACK P2-06。
 *
 * 这些是 xcrossify（消费方）拥有的、版本化的 provider 响应样本，形状取自
 * docs/v0.2.0/EXTERNAL_SYSTEM_REQUIREMENTS.md 第 2 节（EXT-CLP）。
 * 全部标注为 `unknown`：契约测试验的是客户端的运行时 schema，
 * 不是把类型标注当成校验。
 *
 * provider 的权威 wire 规范尚未交付（EXT-CLP-08）；本文件同时是「我们期望的
 * 形状」的可执行说明，规范到手后按差异更新此处。
 *
 * 测试不打真实网络：FixtureTransport 就是 client 的注入点。
 */

import type { FetchLike, HttpRequestLike, HttpResponseLike } from '../../src/index.js';

// ---------------------------------------------------------------------------
// 路径（与 client.ts 的 DEFAULT_ENDPOINTS 对应）
// ---------------------------------------------------------------------------

export const CAPABILITIES_PATH = '/v1/capabilities';
export const RESOLVE_PATH = '/v1/locations:resolve';
export const NEARBY_PATH = '/v1/locations:nearby';
export function detailPath(locationId: string): string {
  return `/v1/locations/${encodeURIComponent(locationId)}`;
}

// ---------------------------------------------------------------------------
// 原始 payload
// ---------------------------------------------------------------------------

const CAPABILITIES_FIELDS: Record<string, unknown> = {
  contractVersion: '1.0.0',
  supportedLocales: ['zh-CN', 'en', 'my'],
  operations: ['RESOLVE', 'DETAIL', 'NEARBY'],
  status: 'OK',
  categoryVocabularyVersion: '1',
};

/** CLP-06 能力清单。 */
export function rawCapabilities(overrides: Record<string, unknown> = {}): unknown {
  return { ...CAPABILITIES_FIELDS, ...overrides };
}

const CANDIDATE_FIELDS: Record<string, unknown> = {
  locationId: 'clp-ygn-0001',
  kind: 'MARKET',
  displayName: 'သီးပင်စားဈေး',
  localName: 'သီးပင်စားဈေး',
  adminPath: [{ locationId: 'clp-ygn', displayName: 'ရန်ကုန်' }],
  coordinates: { lat: 16.8409, lng: 96.1735 },
  confidence: 0.92,
  provenance: [
    {
      sourceId: 'clp-field-survey',
      sourceType: 'FIELD_SURVEY',
      observedAt: '2026-08-01T00:00:00Z',
      fetchedAt: '2026-09-01T00:00:00Z',
    },
  ],
  freshness: { status: 'CURRENT', evaluatedAt: '2026-09-10T00:00:00Z' },
};

/**
 * 一条 CLP-01/CLP-02 候选。传 `undefined` 覆盖可让该键在 JSON 序列化时消失，
 * 用于「缺必填字段」的负例（schema 必须拦下）。
 */
export function rawCandidate(overrides: Record<string, unknown> = {}): unknown {
  return { ...CANDIDATE_FIELDS, ...overrides };
}

/** 只有稳定 id 与展示名的最小候选（provider 可以少报可选字段）。 */
export function rawMinimalCandidate(overrides: Record<string, unknown> = {}): unknown {
  return {
    locationId: 'clp-ygn-0002',
    kind: 'TOWNSHIP',
    displayName: 'လှိုင်သာယာ',
    provenance: [{ sourceId: 'clp-registry' }],
    freshness: { status: 'CURRENT', evaluatedAt: '2026-09-10T00:00:00Z' },
    ...overrides,
  };
}

export function rawResolve(candidates: readonly unknown[], overrides: Record<string, unknown> = {}): unknown {
  return { requestId: 'clp-req-1', candidates, ...overrides };
}

export function rawDetail(location: unknown, overrides: Record<string, unknown> = {}): unknown {
  return { requestId: 'clp-req-2', location, ...overrides };
}

export function rawNearby(results: readonly unknown[], overrides: Record<string, unknown> = {}): unknown {
  return { requestId: 'clp-req-3', results, ...overrides };
}

/** 通用错误信封（EXTERNAL_SYSTEM_REQUIREMENTS 第 1 节）。 */
export function rawErrorEnvelope(
  code: string,
  message = 'provider 自报错误',
  overrides: Record<string, unknown> = {},
): unknown {
  return { requestId: 'clp-req-err', error: { code, message, ...overrides } };
}

// ---------------------------------------------------------------------------
// Fixture transport
// ---------------------------------------------------------------------------

export interface FixtureRoute {
  readonly method: 'GET' | 'POST';
  /** URL pathname（不含查询串）。 */
  readonly path: string;
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** 响应体（JSON 序列化）。用 rawBody 表达非 JSON。 */
  readonly body?: unknown;
  readonly rawBody?: string;
  /** true：永不返回，只响应 abort —— 用于测超时。 */
  readonly hang?: boolean;
  /**
   * 按次序返回的响应（最后一次重复）。用于「第一次失败、第二次成功」这类重试用例。
   * 与 status/body/rawBody 互斥：给了 sequence 就以它为准。
   */
  readonly sequence?: readonly FixtureStep[];
}

export interface FixtureStep {
  readonly status?: number;
  readonly body?: unknown;
  readonly rawBody?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly pathname: string;
  readonly headers: Readonly<Record<string, string>>;
  /** 已解析的 JSON 请求体；无体为 null。 */
  readonly body: unknown;
}

function makeResponse(
  status: number,
  headers: Readonly<Record<string, string>>,
  text: string,
): HttpResponseLike {
  const normalized = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    status,
    headers: { get: (name: string) => normalized.get(name.toLowerCase()) ?? null },
    text: async () => text,
  };
}

export interface FixtureTransport {
  readonly fetch: FetchLike;
  readonly calls: readonly RecordedRequest[];
  /** 某路径收到的请求数（断言「没有发出去」「只发一次」用）。 */
  countOf(path: string): number;
}

/** 真实客户端代码打 fixture：这就是 P2-06 的注入点，全流程不触网。 */
export function createFixtureTransport(routes: readonly FixtureRoute[]): FixtureTransport {
  const calls: RecordedRequest[] = [];
  const hits = new Map<FixtureRoute, number>();
  const fetch: FetchLike = async (request: HttpRequestLike) => {
    const url = new URL(request.url);
    calls.push({
      method: request.method,
      url: request.url,
      pathname: url.pathname,
      headers: request.headers,
      body: request.body === null ? null : (JSON.parse(request.body) as unknown),
    });
    const route = routes.find((r) => r.method === request.method && r.path === url.pathname);
    if (route === undefined) {
      return makeResponse(
        404,
        { 'content-type': 'application/json' },
        JSON.stringify(rawErrorEnvelope('NO_MATCH', `fixture 未注册路由 ${request.method} ${url.pathname}`)),
      );
    }
    if (route.hang === true) {
      // 只等 abort：模拟真实网络挂住，让客户端超时路径被真正走到。
      return new Promise<HttpResponseLike>((_resolve, reject) => {
        const abort = (): void => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        };
        if (request.signal.aborted) {
          abort();
          return;
        }
        request.signal.addEventListener('abort', abort);
      });
    }
    const hit = hits.get(route) ?? 0;
    hits.set(route, hit + 1);
    const step =
      route.sequence === undefined
        ? undefined
        : route.sequence[Math.min(hit, route.sequence.length - 1)];
    const status = step?.status ?? route.status ?? 200;
    const headers = step?.headers ?? route.headers ?? { 'content-type': 'application/json' };
    const text =
      step?.rawBody ??
      (step?.body !== undefined
        ? JSON.stringify(step.body)
        : route.rawBody ?? JSON.stringify(route.body ?? {}));
    return makeResponse(status, headers, text);
  };
  return {
    fetch,
    calls,
    countOf: (path: string) => calls.filter((c) => c.pathname === path).length,
  };
}

// ---------------------------------------------------------------------------
// 常用路由组合
// ---------------------------------------------------------------------------

export function capabilitiesRoute(overrides: Record<string, unknown> = {}): FixtureRoute {
  return { method: 'GET', path: CAPABILITIES_PATH, body: rawCapabilities(overrides) };
}

export function resolveRoute(body: unknown, status = 200): FixtureRoute {
  return { method: 'POST', path: RESOLVE_PATH, body, status };
}

export function detailRoute(locationId: string, body: unknown, status = 200): FixtureRoute {
  return { method: 'GET', path: detailPath(locationId), body, status };
}

export function nearbyRoute(body: unknown, status = 200): FixtureRoute {
  return { method: 'POST', path: NEARBY_PATH, body, status };
}
