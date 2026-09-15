/**
 * City Location Platform 消费方 HTTP 客户端（TASK_PACK P2-01 / P2-05）。
 *
 * 边界声明：
 *   - 这是消费方适配器，不是 CLP 的替代品：不建本地位置主数据、不做地址归一化、
 *     不做类目词表本地化。缺能力时返回确定性失败，绝不降级（铁律：不造内容）。
 *   - 不引入 provider SDK，只用 fetch；model routing / provider 选择不在本项目。
 *   - provider 响应用运行时 schema 校验（src/clp-schema.ts），不用类型断言当校验。
 *
 * 传输层可注入（FetchLike）：契约测试用 fixture transport 打真实客户端代码，
 * 不打真实网络；生产用默认实现（globalThis.fetch）。
 *
 * 重试：仅瞬时且幂等。本适配器的四个操作都是只读 GET/POST（resolve/detail/nearby
 * 均为查询语义），故可重试；重试条件严格限制在 failure.retryable === true
 * （TIMEOUT / 5xx 类 UNAVAILABLE），语义错误、歧义、契约不符、完整性问题一律不重试。
 * 一次调用内 correlationId 恒定（各次重试共用），便于与服务方日志对账。
 */

import { randomUUID } from 'node:crypto';
import {
  DEFAULT_FRESHNESS_POLICY,
  SUPPORTED_CLP_CONTRACT_MAJOR,
  assessCandidatePolicy,
  checkCapabilities,
  firstDuplicateLocationId,
  resolveOutcome,
  type CapabilityOperation,
  type CapabilityReport,
  type CityLocationService,
  type FreshnessPolicy,
  type LocationCandidate,
  type ResolveOutcome,
} from './contract.js';
import {
  CapabilitiesSchema,
  DetailResponseSchema,
  ErrorEnvelopeSchema,
  NearbyResponseSchema,
  ResolveResponseSchema,
  describeErrorEnvelope,
  probeRequestId,
  toCandidate,
  toCapabilityReport,
} from './clp-schema.js';
import {
  defaultRetryableFor,
  failureFromHttpStatus,
  mapHttpStatus,
  mapProviderErrorCode,
  providerFailure,
  withAttempt,
  type ProviderFailure,
  type ProviderResult,
} from './errors.js';
import {
  parseLocationDetailRequest,
  parseNearbyRequest,
  parseResolveRequest,
  type LocationDetailRequest,
  type NearbyRequest,
  type ResolveLocationRequest,
} from './requests.js';

// ---------------------------------------------------------------------------
// 传输层契约（可注入）
// ---------------------------------------------------------------------------

export interface HttpRequestLike {
  readonly url: string;
  readonly method: 'GET' | 'POST';
  readonly headers: Readonly<Record<string, string>>;
  /** GET 为 null。 */
  readonly body: string | null;
  /** 超时/取消信号；实现必须把它透传给底层。 */
  readonly signal: AbortSignal;
}

export interface HttpResponseLike {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export type FetchLike = (request: HttpRequestLike) => Promise<HttpResponseLike>;

const defaultFetch: FetchLike = async (request) => {
  const response = await fetch(request.url, {
    method: request.method,
    headers: request.headers,
    ...(request.body === null ? {} : { body: request.body }),
    signal: request.signal,
  });
  return { status: response.status, headers: response.headers, text: () => response.text() };
};

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

export interface RetryPolicy {
  /** 总尝试次数（含首次）。1 表示不重试。 */
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1000 };

/** 指数退避（completedAttempts 为已完成的尝试次数，从 1 起）。确定性、无抖动。 */
export function retryDelayMs(completedAttempts: number, policy: RetryPolicy): number {
  const exponent = Math.max(0, completedAttempts - 1);
  return Math.min(policy.baseDelayMs * 2 ** exponent, policy.maxDelayMs);
}

export interface CityLocationEndpoints {
  readonly capabilities: string;
  readonly resolve: string;
  /** 必须含 {locationId} 占位。 */
  readonly detail: string;
  readonly nearby: string;
}

/**
 * 默认路径。provider 的权威 wire 规范尚未冻结（EXT-CLP-08），
 * 因此路径全部可配置：真规范到手后只改配置，不改客户端代码。
 */
export const DEFAULT_ENDPOINTS: CityLocationEndpoints = {
  capabilities: '/v1/capabilities',
  resolve: '/v1/locations:resolve',
  detail: '/v1/locations/{locationId}',
  nearby: '/v1/locations:nearby',
};

export interface CityLocationClientConfig {
  /** 外部 CLP 服务地址（xcrossify 不拥有该服务）。 */
  readonly baseUrl: string;
  readonly fetch?: FetchLike;
  /** 单次尝试超时。默认 5000ms。 */
  readonly timeoutMs?: number;
  readonly retry?: Partial<RetryPolicy>;
  readonly freshnessPolicy?: FreshnessPolicy;
  /**
   * LAZY（默认）：数据方法首次调用时做一次能力握手并记忆化。
   * OFF：不自动握手（由调用方自己调用 handshake()），仅用于明确知道自己在做什么的场景。
   */
  readonly capabilityCheck?: 'LAZY' | 'OFF';
  readonly endpoints?: Partial<CityLocationEndpoints>;
  readonly correlationIdFactory?: () => string;
  /** 退避等待注入点（测试用假时钟，避免真实 sleep）。 */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly contractMajor?: number;
  /** 进 x-mm-client 头，便于 provider 侧识别消费方。 */
  readonly clientName?: string;
}

const DEFAULT_TIMEOUT_MS = 5000;

// ---------------------------------------------------------------------------
// 客户端
// ---------------------------------------------------------------------------

type OkCall = Extract<ProviderResult<unknown>, { ok: true }>;

type AttemptOutcome =
  | { readonly kind: 'OK'; readonly json: unknown; readonly requestId: string | null }
  | { readonly kind: 'FAILURE'; readonly failure: ProviderFailure };

interface CallInput {
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  /** 失败信息里的操作名，也是重试策略的作用范围。 */
  readonly operation: string;
}

function isSuccessStatus(status: number): boolean {
  return status >= 200 && status <= 299;
}

function parseJson(text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  if (text.trim().length === 0) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

function headerOf(headers: HttpResponseLike['headers'], name: string): string | null {
  try {
    const value = headers.get(name);
    return value === null || value === '' ? null : value;
  } catch {
    return null;
  }
}

/** Retry-After 秒数（只接受非负整数秒；HTTP-date 形式不解析，宁可不猜）。 */
function retryAfterSecondsOf(headers: HttpResponseLike['headers']): number | undefined {
  const raw = headerOf(headers, 'retry-after');
  if (raw === null) return undefined;
  const seconds = Number(raw.trim());
  return Number.isInteger(seconds) && seconds >= 0 ? seconds : undefined;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

function bodyPreview(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > 200 ? `${trimmed.slice(0, 200)}…` : trimmed;
}

export class HttpCityLocationClient implements CityLocationService {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly retryPolicy: RetryPolicy;
  private readonly freshnessPolicy: FreshnessPolicy;
  private readonly capabilityCheck: 'LAZY' | 'OFF';
  private readonly endpoints: CityLocationEndpoints;
  private readonly correlationIdFactory: () => string;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly contractMajor: number;
  private readonly clientName: string;
  /** 握手记忆化：能力在一次进程生命周期内不反复探测；并发调用共用一个 Promise。 */
  private handshakeState: Promise<ProviderResult<CapabilityReport>> | null = null;

  constructor(config: CityLocationClientConfig) {
    if (typeof config.baseUrl !== 'string' || config.baseUrl.trim().length === 0) {
      throw new TypeError('city-location-client: baseUrl 必填（指向外部 CLP 服务）。');
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(config.baseUrl);
    } catch {
      throw new TypeError(`city-location-client: baseUrl 不是合法 URL：${config.baseUrl}`);
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new TypeError(`city-location-client: baseUrl 必须是 http/https，实际 ${parsedUrl.protocol}`);
    }
    const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new TypeError('city-location-client: timeoutMs 必须是正数。');
    }
    const retry = { ...DEFAULT_RETRY_POLICY, ...(config.retry ?? {}) };
    if (!Number.isInteger(retry.maxAttempts) || retry.maxAttempts < 1) {
      throw new TypeError('city-location-client: retry.maxAttempts 必须 >= 1。');
    }
    if (retry.baseDelayMs < 0 || retry.maxDelayMs < 0) {
      throw new TypeError('city-location-client: retry 延迟不得为负。');
    }
    const endpoints = { ...DEFAULT_ENDPOINTS, ...(config.endpoints ?? {}) };
    if (!endpoints.detail.includes('{locationId}')) {
      throw new TypeError('city-location-client: endpoints.detail 必须含 {locationId} 占位。');
    }

    this.baseUrl = `${parsedUrl.origin}${parsedUrl.pathname.replace(/\/+$/, '')}`;
    this.fetchImpl = config.fetch ?? defaultFetch;
    this.timeoutMs = timeoutMs;
    this.retryPolicy = retry;
    this.freshnessPolicy = config.freshnessPolicy ?? DEFAULT_FRESHNESS_POLICY;
    this.capabilityCheck = config.capabilityCheck ?? 'LAZY';
    this.endpoints = endpoints;
    this.correlationIdFactory = config.correlationIdFactory ?? (() => randomUUID());
    this.sleep = config.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.contractMajor = config.contractMajor ?? SUPPORTED_CLP_CONTRACT_MAJOR;
    this.clientName = config.clientName ?? '@xcrossify/city-location-client';
  }

  // -------------------------------------------------------------------------
  // 能力
  // -------------------------------------------------------------------------

  async capabilities(): Promise<ProviderResult<CapabilityReport>> {
    return this.fetchCapabilities();
  }

  /** 显式握手（记忆化）。组合根可在启动时调用以 fail-fast。 */
  async handshake(): Promise<ProviderResult<CapabilityReport>> {
    return this.handshakeReport();
  }

  private handshakeReport(): Promise<ProviderResult<CapabilityReport>> {
    if (this.handshakeState === null) {
      this.handshakeState = this.performHandshake();
    }
    return this.handshakeState;
  }

  private async performHandshake(): Promise<ProviderResult<CapabilityReport>> {
    const raw = await this.fetchCapabilities();
    if (!raw.ok) return raw;
    const failure = checkCapabilities(
      raw.value,
      { contractMajor: this.contractMajor },
      {
        correlationId: raw.correlationId,
        ...(raw.requestId === undefined ? {} : { requestId: raw.requestId }),
      },
    );
    if (failure !== null) return { ok: false, error: failure };
    return { ok: true, value: raw.value, correlationId: raw.correlationId, ...(raw.requestId === undefined ? {} : { requestId: raw.requestId }) };
  }

  private async fetchCapabilities(): Promise<ProviderResult<CapabilityReport>> {
    const call = await this.callJson({
      method: 'GET',
      path: this.endpoints.capabilities,
      operation: 'capabilities',
    });
    if (!call.ok) return call;
    const parsed = CapabilitiesSchema.parse(call.value);
    if (!parsed.ok) {
      return {
        ok: false,
        error: this.contractFailure('capabilities', parsed.issues, call),
      };
    }
    return {
      ok: true,
      value: toCapabilityReport(parsed.value),
      correlationId: call.correlationId,
      ...(call.requestId === undefined ? {} : { requestId: call.requestId }),
    };
  }

  /**
   * 数据调用前的能力闸门。缺能力 ⇒ CONTRACT_MISMATCH（确定性、可操作），
   * 不降级、不改用其它操作、不返回近似结果。
   */
  private async capabilityGate(operation: CapabilityOperation, locale: string): Promise<ProviderFailure | null> {
    if (this.capabilityCheck === 'OFF') return null;
    const report = await this.handshakeReport();
    if (!report.ok) return report.error;
    return checkCapabilities(
      report.value,
      { contractMajor: this.contractMajor, operation, locale },
      {
        correlationId: report.correlationId,
        ...(report.requestId === undefined ? {} : { requestId: report.requestId }),
      },
    );
  }

  // -------------------------------------------------------------------------
  // 数据方法
  // -------------------------------------------------------------------------

  async resolve(input: ResolveLocationRequest): Promise<ProviderResult<ResolveOutcome>> {
    const parsed = parseResolveRequest(input);
    if (!parsed.ok) return this.invalidRequestFailure('resolve', parsed.issues);
    const request = parsed.value;

    const gate = await this.capabilityGate('RESOLVE', request.locale);
    if (gate !== null) return { ok: false, error: gate };

    const call = await this.callJson({
      method: 'POST',
      path: this.endpoints.resolve,
      body: request,
      operation: 'resolve',
    });
    if (!call.ok) return call;

    const body = ResolveResponseSchema.parse(call.value);
    if (!body.ok) return { ok: false, error: this.contractFailure('resolve', body.issues, call) };

    // 一致性核对：provider 回显了 query 就必须与我们问的一致。
    if (body.value.query !== undefined && body.value.query !== request.query) {
      return {
        ok: false,
        error: this.integrityFailure(
          'resolve',
          `provider 回显的 query 与请求不一致（请求「${request.query}」，回显「${body.value.query}」）。`,
          call,
          { requestedQuery: request.query, returnedQuery: body.value.query },
        ),
      };
    }

    const candidates = body.value.candidates.map(toCandidate);
    const duplicate = firstDuplicateLocationId(candidates);
    if (duplicate !== null) {
      return {
        ok: false,
        error: this.integrityFailure('resolve', `同一响应内重复 locationId：${duplicate}。`, call, {
          locationId: duplicate,
        }),
      };
    }

    const outcome = resolveOutcome(candidates, body.value.ambiguous === true);
    if (outcome.status === 'MATCH') {
      const verdict = assessCandidatePolicy(outcome.candidate, this.freshnessPolicy);
      if (!verdict.ok) {
        return {
          ok: false,
          error: this.staleFailure('resolve', call, {
            reason: verdict.reason,
            locationId: outcome.candidate.locationId,
          }),
        };
      }
    }
    return {
      ok: true,
      value: outcome,
      correlationId: call.correlationId,
      ...(call.requestId === undefined ? {} : { requestId: call.requestId }),
    };
  }

  async detail(input: LocationDetailRequest): Promise<ProviderResult<LocationCandidate>> {
    const parsed = parseLocationDetailRequest(input);
    if (!parsed.ok) return this.invalidRequestFailure('detail', parsed.issues);
    const request = parsed.value;

    const gate = await this.capabilityGate('DETAIL', request.locale);
    if (gate !== null) return { ok: false, error: gate };

    const call = await this.callJson({
      method: 'GET',
      path: this.endpoints.detail.replace('{locationId}', () => encodeURIComponent(request.locationId)),
      query: { locale: request.locale },
      operation: 'detail',
    });
    if (!call.ok) return call;

    const body = DetailResponseSchema.parse(call.value);
    if (!body.ok) return { ok: false, error: this.contractFailure('detail', body.issues, call) };

    const candidate = toCandidate(body.value.location);
    if (candidate.locationId !== request.locationId) {
      return {
        ok: false,
        error: this.integrityFailure(
          'detail',
          `provider 返回了另一个位置：请求 ${request.locationId}，返回 ${candidate.locationId}。`,
          call,
          { requestedLocationId: request.locationId, returnedLocationId: candidate.locationId },
        ),
      };
    }
    const verdict = assessCandidatePolicy(candidate, this.freshnessPolicy);
    if (!verdict.ok) {
      return {
        ok: false,
        error: this.staleFailure('detail', call, { reason: verdict.reason, locationId: candidate.locationId }),
      };
    }
    return {
      ok: true,
      value: candidate,
      correlationId: call.correlationId,
      ...(call.requestId === undefined ? {} : { requestId: call.requestId }),
    };
  }

  async nearby(input: NearbyRequest): Promise<ProviderResult<readonly LocationCandidate[]>> {
    const parsed = parseNearbyRequest(input);
    if (!parsed.ok) return this.invalidRequestFailure('nearby', parsed.issues);
    const request = parsed.value;

    const gate = await this.capabilityGate('NEARBY', request.locale);
    if (gate !== null) return { ok: false, error: gate };

    const call = await this.callJson({
      method: 'POST',
      path: this.endpoints.nearby,
      body: request,
      operation: 'nearby',
    });
    if (!call.ok) return call;

    const body = NearbyResponseSchema.parse(call.value);
    if (!body.ok) return { ok: false, error: this.contractFailure('nearby', body.issues, call) };

    const candidates = body.value.results.map(toCandidate);
    const duplicate = firstDuplicateLocationId(candidates);
    if (duplicate !== null) {
      return {
        ok: false,
        error: this.integrityFailure('nearby', `同一响应内重复 locationId：${duplicate}。`, call, {
          locationId: duplicate,
        }),
      };
    }
    // 空结果集是显式事实，不是错误，也不编造兜底项。
    for (const candidate of candidates) {
      const verdict = assessCandidatePolicy(candidate, this.freshnessPolicy);
      if (!verdict.ok) {
        return {
          ok: false,
          error: this.staleFailure('nearby', call, {
            reason: verdict.reason,
            locationId: candidate.locationId,
          }),
        };
      }
    }
    return {
      ok: true,
      value: candidates,
      correlationId: call.correlationId,
      ...(call.requestId === undefined ? {} : { requestId: call.requestId }),
    };
  }

  // -------------------------------------------------------------------------
  // 失败构造（本类内唯一的失败出口，保证类别与字段齐全）
  // -------------------------------------------------------------------------

  private invalidRequestFailure(operation: string, issues: readonly string[]): ProviderResult<never> {
    return {
      ok: false,
      error: providerFailure({
        code: 'INVALID_REQUEST',
        message: `city-location ${operation} 请求未通过运行时校验。`,
        correlationId: this.correlationIdFactory(),
        retryable: false,
        details: { operation, issues },
      }),
    };
  }

  private contractFailure(operation: string, issues: readonly string[], call: OkCall): ProviderFailure {
    return providerFailure({
      code: 'CONTRACT_MISMATCH',
      message: `City Location ${operation} 响应不符合消费方契约。`,
      correlationId: call.correlationId,
      retryable: false,
      ...(call.requestId === undefined ? {} : { requestId: call.requestId }),
      details: { operation, issues },
    });
  }

  private integrityFailure(
    operation: string,
    message: string,
    call: OkCall,
    details: Readonly<Record<string, unknown>>,
  ): ProviderFailure {
    return providerFailure({
      code: 'INTEGRITY_FAILURE',
      message,
      correlationId: call.correlationId,
      retryable: false,
      ...(call.requestId === undefined ? {} : { requestId: call.requestId }),
      details: { operation, ...details },
    });
  }

  private staleFailure(
    operation: string,
    call: OkCall,
    details: Readonly<Record<string, unknown>>,
  ): ProviderFailure {
    return providerFailure({
      code: 'STALE_OR_INSUFFICIENT',
      message: 'City Location 结果不能作为「当前」事实使用（新鲜度或来源不足）。',
      correlationId: call.correlationId,
      retryable: false,
      ...(call.requestId === undefined ? {} : { requestId: call.requestId }),
      details: { operation, ...details },
    });
  }

  // -------------------------------------------------------------------------
  // 传输：单次尝试 + 有界重试
  // -------------------------------------------------------------------------

  private buildUrl(path: string, query?: Readonly<Record<string, string>>): string {
    const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    if (query === undefined) return url;
    const search = new URLSearchParams(query).toString();
    return search.length === 0 ? url : `${url}?${search}`;
  }

  private headersFor(correlationId: string, hasBody: boolean): Record<string, string> {
    return {
      accept: 'application/json',
      ...(hasBody ? { 'content-type': 'application/json' } : {}),
      'x-request-id': correlationId,
      'x-mm-client': this.clientName,
    };
  }

  /** 一次逻辑调用：固定 correlationId，按策略重试可重试失败，返回解析后的 JSON。 */
  private async callJson(input: CallInput): Promise<ProviderResult<unknown>> {
    const correlationId = this.correlationIdFactory();
    const url = this.buildUrl(input.path, input.query);
    const body = input.body === undefined ? null : JSON.stringify(input.body);
    const headers = this.headersFor(correlationId, body !== null);

    let attempt = 1;
    for (;;) {
      const outcome = await this.attempt({ url, method: input.method, headers, body, operation: input.operation }, correlationId);
      if (outcome.kind === 'OK') {
        return {
          ok: true,
          value: outcome.json,
          correlationId,
          ...(outcome.requestId === null ? {} : { requestId: outcome.requestId }),
        };
      }
      const failure = withAttempt(outcome.failure, attempt);
      if (!failure.retryable || attempt >= this.retryPolicy.maxAttempts) {
        return { ok: false, error: failure };
      }
      await this.sleep(retryDelayMs(attempt, this.retryPolicy));
      attempt += 1;
    }
  }

  private async attempt(
    input: {
      readonly url: string;
      readonly method: 'GET' | 'POST';
      readonly headers: Readonly<Record<string, string>>;
      readonly body: string | null;
      readonly operation: string;
    },
    correlationId: string,
  ): Promise<AttemptOutcome> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl({
        url: input.url,
        method: input.method,
        headers: input.headers,
        body: input.body,
        signal: controller.signal,
      });
      const text = await response.text();
      const headerRequestId = headerOf(response.headers, 'x-request-id');
      const json = parseJson(text);

      if (json.ok) {
        // 结构化错误信封优先：provider 可能在任何状态码下返回它。
        const envelope = ErrorEnvelopeSchema.parse(json.value);
        if (envelope.ok) {
          return { kind: 'FAILURE', failure: this.failureFromEnvelope(envelope.value, response, correlationId, input.operation) };
        }
        if (isSuccessStatus(response.status)) {
          return { kind: 'OK', json: json.value, requestId: headerRequestId ?? probeRequestId(json.value) };
        }
        return {
          kind: 'FAILURE',
          failure: failureFromHttpStatus({
            status: response.status,
            correlationId,
            requestId: headerRequestId ?? probeRequestId(json.value) ?? undefined,
            retryAfterSeconds: retryAfterSecondsOf(response.headers),
          }),
        };
      }

      // 响应体不是 JSON：2xx 是契约不符；非 2xx 按状态码归类并留下原文片段。
      if (isSuccessStatus(response.status)) {
        return {
          kind: 'FAILURE',
          failure: providerFailure({
            code: 'CONTRACT_MISMATCH',
            message: `City Location ${input.operation} 响应体不是合法 JSON。`,
            correlationId,
            retryable: false,
            httpStatus: response.status,
            details: { operation: input.operation, bodyPreview: bodyPreview(text) },
          }),
        };
      }
      return {
        kind: 'FAILURE',
        failure: failureFromHttpStatus({
          status: response.status,
          correlationId,
          requestId: headerRequestId ?? undefined,
          providerMessage: bodyPreview(text),
          retryAfterSeconds: retryAfterSecondsOf(response.headers),
        }),
      };
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) {
        return {
          kind: 'FAILURE',
          failure: providerFailure({
            code: 'TIMEOUT',
            message: `City Location ${input.operation} 请求超时（${this.timeoutMs}ms）。`,
            correlationId,
            retryable: true,
            details: { operation: input.operation, timeoutMs: this.timeoutMs },
          }),
        };
      }
      return {
        kind: 'FAILURE',
        failure: providerFailure({
          code: 'UNAVAILABLE',
          message: `City Location ${input.operation} 不可达。`,
          correlationId,
          retryable: true,
          details: {
            operation: input.operation,
            reason: 'NETWORK_ERROR',
            cause: error instanceof Error ? error.message : String(error),
          },
        }),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private failureFromEnvelope(
    envelope: Parameters<typeof describeErrorEnvelope>[0],
    response: HttpResponseLike,
    correlationId: string,
    operation: string,
  ): ProviderFailure {
    const info = describeErrorEnvelope(envelope);
    const requestId = info.requestId ?? headerOf(response.headers, 'x-request-id') ?? undefined;
    const details: Record<string, unknown> = {
      operation,
      providerCode: info.code,
      providerMessage: info.message,
      ...(info.details === undefined ? {} : { providerDetails: info.details }),
    };
    const mapped = mapProviderErrorCode(info.code);
    if (mapped !== null) {
      return providerFailure({
        code: mapped,
        message: `City Location 返回错误 ${info.code}：${info.message}`,
        correlationId,
        retryable: info.retryable ?? defaultRetryableFor(mapped),
        requestId,
        httpStatus: response.status,
        details,
      });
    }
    // 未知 provider 码：回落状态码；状态码也无法映射 ⇒ 对方在讲我们不懂的契约。
    const byStatus = mapHttpStatus(response.status);
    if (byStatus !== null) {
      return failureFromHttpStatus({
        status: response.status,
        correlationId,
        requestId,
        providerMessage: info.message,
        providerCode: info.code,
        retryAfterSeconds: retryAfterSecondsOf(response.headers),
      });
    }
    return providerFailure({
      code: 'CONTRACT_MISMATCH',
      message: `City Location 返回了消费方契约未覆盖的错误码 ${info.code}（HTTP ${response.status}）。`,
      correlationId,
      retryable: false,
      requestId,
      httpStatus: response.status,
      details,
    });
  }
}

export function createCityLocationClient(config: CityLocationClientConfig): HttpCityLocationClient {
  return new HttpCityLocationClient(config);
}
