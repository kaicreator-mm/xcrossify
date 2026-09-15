/**
 * CrawlKit 消费方客户端（P2-03 + P2-05）。
 *
 * 一个调用点集中四件事，且顺序固定：
 *   1. 关联 id（correlation id）：每次逻辑调用生成一次，重试期间保持不变 ——
 *      provider 侧据此把重试看成同一次调用；
 *   2. 有界重试：只重试瞬时类别（UNAVAILABLE / TIMEOUT / RATE_LIMITED）且只重试
 *      幂等操作；语义失败（策略拒绝、验证码/登录、契约不符）一律不重试；
 *   3. 版本/能力检查：能力端点显式检查一次，另外每个响应只要回带契约版本头就再检查一次；
 *   4. 归一化：provider 原始码/HTTP 状态 → P2-05 九类；校验不通过一律拒绝，
 *      不返回「大致可用」的部分结果（无编造兜底）。
 *
 * 失败限流器（simple failure limiter，L3 P2-05）不是通用熔断框架：
 * 连续耗尽重试达阈值后短暂短路，避免每次调用都把超时窗口跑满；窗口过后自动放行。
 * 能力检查不受限流影响 —— 排障与恢复需要它能被调用。
 */

import {
  CONTRACT_VERSION_HEADER,
  RETRY_AFTER_HEADER,
  checkCapabilities,
  contractMajor,
  CRAWLKIT_CONTRACT_VERSION,
  CRAWLKIT_SUPPORTED_MAJOR,
  evidenceUnusableReason,
  failure,
  normalizeProviderErrorCode,
  type CrawlKitCapabilities,
  type CrawlResult,
  type CrawlSubmitRequest,
  type CrawlSubmitResponse,
  type CrawlerService,
  type ProviderFailure,
  type ProviderResult,
  type SourceHealth,
} from './contract.js';
import type { CrawlKitTransport, CrawlKitTransportResponse } from './transport.js';
import {
  parseCapabilitiesResponse,
  parseHealthResponse,
  parseResultResponse,
  parseSubmitResponse,
  type ParseOutcome,
} from './wire.js';

/** CrawlKit 消费方期望的端点（EXT-CRAWLKIT 缺口清单里逐条登记）。 */
export const CRAWLKIT_PATHS = {
  capabilities: '/v1/capabilities',
  submissions: '/v1/crawl/submissions',
  sourceHealth: '/v1/crawl/sources/health',
} as const;

export interface RetryOptions {
  /** 总尝试次数上限（含首次）。1 表示不重试。 */
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

export const DEFAULT_RETRY: RetryOptions = { maxAttempts: 3, baseDelayMs: 200, maxDelayMs: 2_000 };

export interface FailureLimiterOptions {
  /** 连续耗尽重试多少次后短路。 */
  readonly threshold: number;
  /** 短路时长。 */
  readonly openMs: number;
}

export const DEFAULT_FAILURE_LIMITER: FailureLimiterOptions = { threshold: 5, openMs: 30_000 };

export interface CrawlKitClientOptions {
  readonly transport: CrawlKitTransport;
  /** 单次请求超时。缺省 5s。 */
  readonly timeoutMs?: number;
  readonly retry?: RetryOptions;
  readonly failureLimiter?: FailureLimiterOptions;
  /** 注入时钟/休眠/关联 id 生成器，便于测试确定性。 */
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly newCorrelationId?: () => string;
}

interface CallSpec<T> {
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly query?: Readonly<Record<string, string>> | undefined;
  readonly body?: unknown;
  readonly parse: (bodyText: string) => ParseOutcome<T>;
  /** 解析成功后的本项目侧判定（证据可用性、能力检查）。返回失败即整体拒绝。 */
  readonly validate?: (value: T, correlationId: string) => ProviderFailure | null;
  /** 幂等操作才允许重试（GET，或带 clientRef 的提交）。 */
  readonly idempotent: boolean;
  /** 不受失败限流器影响（仅能力检查）。 */
  readonly limiterExempt?: boolean;
}

interface LimiterState {
  /** 连续失败调用次数（每次耗尽重试计一次），不是通用熔断器的滑窗统计。 */
  consecutiveExhaustedFailures: number;
  openUntil: number | null;
  readonly options: FailureLimiterOptions;
}

function parseRetryAfterMs(header: string | undefined, nowMs: number): number | undefined {
  if (header === undefined) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(header);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - nowMs);
}

function providerEnvelope(bodyText: string): Record<string, unknown> | null {
  if (bodyText.trim() === '') return null;
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export class CrawlKitClient implements CrawlerService {
  private readonly transport: CrawlKitTransport;
  private readonly timeoutMs: number;
  private readonly retry: RetryOptions;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly newCorrelationId: () => string;
  private readonly limiter: LimiterState;

  constructor(options: CrawlKitClientOptions) {
    this.transport = options.transport;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.retry = options.retry ?? DEFAULT_RETRY;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.newCorrelationId = options.newCorrelationId ?? (() => crypto.randomUUID());
    this.limiter = {
      consecutiveExhaustedFailures: 0,
      openUntil: null,
      options: options.failureLimiter ?? DEFAULT_FAILURE_LIMITER,
    };
  }

  /** 本适配器实现的消费方契约版本。 */
  get contractVersion(): string {
    return CRAWLKIT_CONTRACT_VERSION;
  }

  async submit(input: CrawlSubmitRequest): Promise<ProviderResult<CrawlSubmitResponse>> {
    // clientRef 只生成一次：重试复用同一个值，CrawlKit 侧据此幂等去重，
    // 网络抖动不会变成两个 job（EXT-CRAWLKIT CK-01）。
    const clientRef = input.clientRef ?? this.newCorrelationId();
    return this.call({
      method: 'POST',
      path: CRAWLKIT_PATHS.submissions,
      body: {
        sourceId: input.sourceId,
        url: input.url,
        clientRef,
        options: input.options,
      },
      parse: parseSubmitResponse,
      idempotent: true,
    });
  }

  async result(jobId: string): Promise<ProviderResult<CrawlResult | null>> {
    return this.call({
      method: 'GET',
      path: `${CRAWLKIT_PATHS.submissions}/${encodeURIComponent(jobId)}`,
      parse: parseResultResponse,
      validate: (value, correlationId) => {
        if (value === null) return null;
        const reason = evidenceUnusableReason(value);
        if (reason === null) return null;
        // 证据不可复核即整体失败：不返回缺哈希/缺原文引用的「结果」。
        return failure({
          code: 'INTEGRITY_FAILURE',
          message: `CrawlKit 结果不可作为证据使用：${reason}`,
          correlationId,
          httpStatus: 200,
        });
      },
      idempotent: true,
    });
  }

  async health(): Promise<ProviderResult<readonly SourceHealth[]>> {
    return this.call({ method: 'GET', path: CRAWLKIT_PATHS.sourceHealth, parse: parseHealthResponse, idempotent: true });
  }

  async capabilities(): Promise<ProviderResult<CrawlKitCapabilities>> {
    return this.call({
      method: 'GET',
      path: CRAWLKIT_PATHS.capabilities,
      parse: parseCapabilitiesResponse,
      validate: (caps, correlationId) => checkCapabilities(caps, correlationId),
      idempotent: true,
      limiterExempt: true,
    });
  }

  // -------------------------------------------------------------------------
  // 调用主循环
  // -------------------------------------------------------------------------

  private async call<T>(spec: CallSpec<T>): Promise<ProviderResult<T>> {
    const correlationId = this.newCorrelationId();

    if (spec.limiterExempt !== true) {
      const blocked = this.limiterBlocks(correlationId);
      if (blocked !== null) return { ok: false, error: blocked };
    }

    // 非幂等操作不重试：重试可能产生第二份副作用。当前三个端点都是幂等的
    // （GET 或带 clientRef 的提交），保留该开关以防将来新增非幂等端点。
    const maxAttempts = spec.idempotent ? Math.max(1, this.retry.maxAttempts) : 1;
    let lastError: ProviderFailure = failure({
      code: 'UNAVAILABLE',
      message: '未发起任何调用（内部错误）',
      correlationId,
    });

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const outcome = await this.transport.send({
        method: spec.method,
        path: spec.path,
        query: spec.query,
        body: spec.body,
        correlationId,
        timeoutMs: this.timeoutMs,
      });

      const mapped: ProviderResult<T> = outcome.ok
        ? this.mapResponse(outcome.response, spec, correlationId)
        : this.mapTransportFailure(outcome.kind, outcome.message, correlationId);

      if (mapped.ok) {
        this.recordSuccess(spec);
        return mapped;
      }

      lastError = mapped.error;
      if (!mapped.error.retryable || attempt === maxAttempts) break;
      await this.sleep(this.backoffMs(attempt, mapped.error.retryAfterMs));
    }

    // 只有「瞬时失败且重试耗尽」才计入限流器：语义失败（策略拒绝/验证码/契约不符）
    // 是确定性结论，把它也计入只会让后续正常调用被无谓短路。
    if (lastError.retryable) this.recordExhaustedFailure(spec);
    return { ok: false, error: lastError };
  }

  private mapResponse<T>(
    response: CrawlKitTransportResponse,
    spec: CallSpec<T>,
    correlationId: string,
  ): ProviderResult<T> {
    // 版本检查（P2-03）：provider 只要回带契约版本，就必须与本适配器兼容。
    const headerVersion = response.headers[CONTRACT_VERSION_HEADER];
    if (headerVersion !== undefined && contractMajor(headerVersion) !== CRAWLKIT_SUPPORTED_MAJOR) {
      return {
        ok: false,
        error: failure({
          code: 'CONTRACT_MISMATCH',
          message: `响应头声明的 CrawlKit 契约版本不受支持：${headerVersion}（本项目支持 major ${CRAWLKIT_SUPPORTED_MAJOR}）`,
          correlationId,
          httpStatus: response.status,
        }),
      };
    }

    if (response.status >= 200 && response.status < 300) {
      const parsed = spec.parse(response.bodyText);
      if (!parsed.ok) {
        return {
          ok: false,
          error: failure({
            code: 'CONTRACT_MISMATCH',
            message: `CrawlKit 响应不符合消费方契约：${parsed.issues.join('；')}`,
            correlationId,
            httpStatus: response.status,
          }),
        };
      }
      const extra = spec.validate?.(parsed.value, correlationId) ?? null;
      if (extra !== null) return { ok: false, error: extra };
      return { ok: true, value: parsed.value, correlationId };
    }

    return { ok: false, error: this.httpFailure(response, correlationId) };
  }

  /** HTTP 非 2xx 的归一化：结构化 error 信封优先于状态码。 */
  private httpFailure(response: CrawlKitTransportResponse, correlationId: string): ProviderFailure {
    const envelope = providerEnvelope(response.bodyText);
    const providerCode = typeof envelope?.['code'] === 'string' ? (envelope['code'] as string) : null;
    const providerRequestId =
      typeof envelope?.['requestId'] === 'string' ? (envelope['requestId'] as string) : undefined;
    const retryAfterMs = parseRetryAfterMs(response.headers[RETRY_AFTER_HEADER], this.now());

    if (providerCode !== null) {
      const mapped = normalizeProviderErrorCode(providerCode);
      return failure({
        code: mapped.code,
        message:
          typeof envelope?.['message'] === 'string'
            ? `CrawlKit ${providerCode}：${envelope['message']}`
            : `CrawlKit 返回错误码 ${providerCode}`,
        correlationId,
        providerCode,
        providerRequestId,
        httpStatus: response.status,
        ...(mapped.code === 'RATE_LIMITED' && retryAfterMs !== undefined ? { retryAfterMs } : {}),
      });
    }

    // 无结构化信封时按状态码归类；未覆盖的状态一律按契约不符处理（不猜）。
    const byStatus: Record<number, { code: ProviderFailure['code']; note: string }> = {
      400: { code: 'INVALID_REQUEST', note: '请求被拒绝' },
      401: { code: 'INVALID_REQUEST', note: '需要凭证 —— 本项目不实现登录代理' },
      403: { code: 'INVALID_REQUEST', note: '被策略拒绝 —— 重试必然同样失败' },
      404: { code: 'NOT_FOUND', note: '资源不存在' },
      408: { code: 'TIMEOUT', note: 'provider 侧超时' },
      429: { code: 'RATE_LIMITED', note: '被限流' },
    };
    const known = byStatus[response.status];
    if (known !== undefined) {
      return failure({
        code: known.code,
        message: `CrawlKit HTTP ${response.status}：${known.note}`,
        correlationId,
        httpStatus: response.status,
        ...(known.code === 'RATE_LIMITED' && retryAfterMs !== undefined ? { retryAfterMs } : {}),
      });
    }
    if (response.status >= 500) {
      return failure({
        code: 'UNAVAILABLE',
        message: `CrawlKit HTTP ${response.status}：服务暂时不可用`,
        correlationId,
        httpStatus: response.status,
      });
    }
    return failure({
      code: 'CONTRACT_MISMATCH',
      message: `CrawlKit 返回未约定的 HTTP ${response.status}，且无结构化错误信封`,
      correlationId,
      httpStatus: response.status,
    });
  }

  private mapTransportFailure(
    kind: 'TIMEOUT' | 'NETWORK',
    message: string,
    correlationId: string,
  ): ProviderResult<never> {
    if (kind === 'TIMEOUT') {
      return {
        ok: false,
        error: failure({ code: 'TIMEOUT', message: `CrawlKit 调用超时：${message}`, correlationId }),
      };
    }
    return {
      ok: false,
      error: failure({ code: 'UNAVAILABLE', message: `CrawlKit 连接失败：${message}`, correlationId }),
    };
  }

  /** 指数退避 + 上限；provider 给了 Retry-After 就至少等那么久。 */
  private backoffMs(attempt: number, retryAfterMs: number | undefined): number {
    const exponential = Math.min(
      this.retry.maxDelayMs,
      this.retry.baseDelayMs * 2 ** (attempt - 1),
    );
    return retryAfterMs === undefined ? exponential : Math.min(this.retry.maxDelayMs, Math.max(exponential, retryAfterMs));
  }

  private limiterBlocks(correlationId: string): ProviderFailure | null {
    const { openUntil } = this.limiter;
    if (openUntil === null) return null;
    if (this.now() >= openUntil) {
      this.limiter.openUntil = null;
      this.limiter.consecutiveExhaustedFailures = 0;
      return null;
    }
    const remainMs = openUntil - this.now();
    return failure({
      code: 'UNAVAILABLE',
      message:
        `CrawlKit 连续 ${this.limiter.options.threshold} 次重试耗尽后短路，` +
        `约 ${Math.ceil(remainMs / 1000)}s 后自动恢复（简单失败限流器，非通用熔断）。`,
      correlationId,
    });
  }

  private recordSuccess(spec: { readonly limiterExempt?: boolean | undefined }): void {
    if (spec.limiterExempt === true) return;
    this.limiter.consecutiveExhaustedFailures = 0;
    this.limiter.openUntil = null;
  }

  private recordExhaustedFailure(spec: { readonly limiterExempt?: boolean | undefined }): void {
    if (spec.limiterExempt === true) return;
    this.limiter.consecutiveExhaustedFailures += 1;
    if (this.limiter.consecutiveExhaustedFailures >= this.limiter.options.threshold) {
      this.limiter.openUntil = this.now() + this.limiter.options.openMs;
    }
  }
}
