/**
 * YISHU 消费方适配器（Anti-Corruption Layer）。
 *
 * 职责边界（L2 A3）：
 *   - 只有一个正式 translation execution service —— YISHU。本适配器不含翻译执行、
 *     模型路由、术语主库，也不落场景副本（不建第二套主库）；
 *   - 线上一律 unknown：形状解析在 yishu-parse.ts，失败归一化在 errors.ts；
 *   - 交付决策（覆盖率/风险闸门）不在这里 —— 见 deliverability.ts。
 *
 * 韧性策略（P2-05）：
 *   - 超时：每次请求带 AbortSignal，超时 → TIMEOUT；
 *   - 有界重试：只重试传输类失败（UNAVAILABLE / TIMEOUT / RATE_LIMITED），
 *     上限 maxAttempts，指数退避 + Retry-After 上限封顶；语义类错误永不重试；
 *   - 关联 ID：每次逻辑调用一个 correlationId，跨重试不变，随请求头下发，
 *     失败时随 ProviderFailure 返回（成功路径的关联键是 clientRef / requestId）；
 *   - 简单失败限流器：连续传输失败达阈值后，冷却窗口内直接归一化失败，
 *     不打网络（先于通用熔断器的轻量做法）；
 *   - 无编造 fallback：任何失败都不返回占位译文/空译文/本地 mock 结果，一律抛出。
 */

import type {
  Coverage,
  Lang,
  MissRecord,
  MissStat,
  Scene,
  Segment,
  SegmentOrigin,
  TranslateRequest,
  TranslateResponse,
  TranslationService,
} from './contract.js';
import { normalizeProviderFailure, ProviderFailureError } from './errors.js';
import {
  parseCapabilities,
  parseErrorBody,
  parseTranslateResponse,
  type YishuResolvedCapabilities,
} from './yishu-parse.js';
import {
  isProtectedValueType,
  isRecord,
  readArray,
  readNumber,
  readString,
  readStringArray,
  toWireLang,
  YISHU_CONTRACT_VERSION,
  type YishuProtectedValue,
  type YishuTranslateRequest,
  type YishuTranslateResponse,
} from './yishu-contract.js';

/** 注入点：契约测试用 fixture fetch，绝不打真实网络。 */
export type YishuFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface YishuClientOptions {
  /** YISHU 基址，如 https://yishu.internal/api。缺失即配置错误，构造时抛出。 */
  readonly baseUrl: string;
  readonly fetchImpl?: YishuFetch;
  /** 单次请求超时。 */
  readonly timeoutMs?: number;
  /** 一次逻辑调用的最大尝试次数（含首次）。 */
  readonly maxAttempts?: number;
  readonly retryBaseDelayMs?: number;
  /** 退避上限（Retry-After 同样受此封顶，避免被上游拖住）。 */
  readonly maxRetryDelayMs?: number;
  /** 退避等待实现，注入以便测试用假定时器。 */
  readonly sleep?: (ms: number) => Promise<void>;
  /** 可接受的契约版本白名单。默认只接受 YISHU_CONTRACT_VERSION。 */
  readonly contractVersions?: readonly string[];
  /**
   * 每个请求附带的静态头（如认证凭据）。认证方案归提供方与部署侧，
   * 适配器不猜机制，也不在源码里内置任何凭据。
   */
  readonly headers?: Readonly<Record<string, string>>;
  readonly correlationIdFactory?: () => string;
  readonly now?: () => Date;
  /** 简单失败限流器：连续传输失败阈值与冷却时长。 */
  readonly failureThreshold?: number;
  readonly cooldownMs?: number;
}

interface ResolvedOptions {
  readonly baseUrl: string;
  readonly fetchImpl: YishuFetch;
  readonly timeoutMs: number;
  readonly maxAttempts: number;
  readonly retryBaseDelayMs: number;
  readonly maxRetryDelayMs: number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly contractVersions: readonly string[];
  readonly headers: Readonly<Record<string, string>>;
  readonly correlationIdFactory: () => string;
  readonly now: () => Date;
  readonly failureThreshold: number;
  readonly cooldownMs: number;
}

const DEFAULTS = {
  timeoutMs: 5_000,
  maxAttempts: 3,
  retryBaseDelayMs: 200,
  maxRetryDelayMs: 2_000,
  failureThreshold: 5,
  cooldownMs: 30_000,
} as const;

/** 基址缺失是配置错误，不是提供方失败 —— 启动即失败，不猜默认值。 */
export class YishuClientConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'YishuClientConfigError';
  }
}

function resolveFetch(fetchImpl: YishuFetch | undefined): YishuFetch {
  if (fetchImpl) return fetchImpl;
  const globalFetch = (globalThis as { fetch?: YishuFetch }).fetch;
  if (typeof globalFetch !== 'function') {
    throw new YishuClientConfigError(
      '运行环境没有 fetch：请在 Node >= 20 下运行，或通过 fetchImpl 注入传输实现。',
    );
  }
  return globalFetch;
}

/** 提供方分段来源标签 → 本项目内部枚举。未知/缺失一律保守降级，绝不据此提升可信度。 */
const ORIGIN_MAP: Record<string, SegmentOrigin> = {
  TERM_EXACT: 'TERM_EXACT',
  PATTERN_FILL: 'PATTERN_FILL',
  DOCUMENT_FILL: 'DOCUMENT_FILL',
  PROTECTED_PASSTHROUGH: 'PROTECTED_PASSTHROUGH',
  MT_GENERATED: 'MT_GENERATED',
};

function mapOrigin(raw: string | undefined): SegmentOrigin {
  if (raw === undefined) return 'MT_GENERATED';
  return ORIGIN_MAP[raw] ?? 'MT_GENERATED';
}

/**
 * 覆盖率由本项目侧确定性推导，不采信提供方自报的数字。
 * 归一化分母是原文长度；分段重叠加总超出原文时按 1 封顶。
 */
export function deriveCoverage(sourceText: string, segments: readonly Segment[]): Coverage {
  const totalChars = sourceText.length;
  let termHitChars = 0;
  let patternHitChars = 0;
  let protectedChars = 0;
  for (const seg of segments) {
    const len = seg.source.length;
    if (seg.origin === 'TERM_EXACT') termHitChars += len;
    else if (seg.origin === 'PATTERN_FILL' || seg.origin === 'DOCUMENT_FILL') patternHitChars += len;
    else if (seg.origin === 'PROTECTED_PASSTHROUGH') protectedChars += len;
  }
  const hit = termHitChars + patternHitChars + protectedChars;
  const generatedChars = Math.max(0, totalChars - hit);
  const hitRate = totalChars === 0 ? 0 : Math.min(1, hit / totalChars);
  return { totalChars, termHitChars, patternHitChars, protectedChars, generatedChars, hitRate };
}

/** 未命中片段在本地派生（术语表回流的输入），不由 YISHU 声明。 */
export function deriveMisses(
  segments: readonly Segment[],
  sceneId: string,
  at: Date,
): readonly MissRecord[] {
  const misses: MissRecord[] = [];
  for (const seg of segments) {
    if (seg.origin !== 'MT_GENERATED') continue;
    const trimmed = seg.source.trim();
    if (trimmed.length === 0) continue;
    misses.push({
      text: trimmed,
      frequencyKey: trimmed.toLowerCase(),
      occurredAt: at,
      sceneId,
    });
  }
  return misses;
}

interface RawHttpResult {
  readonly status: number;
  readonly json: unknown;
  readonly retryAfterSeconds?: number;
}

interface JsonResult {
  readonly json: unknown;
  /** 已发生的尝试次数（含首次）。 */
  readonly attempts: number;
}

export class YishuClient implements TranslationService {
  private readonly opts: ResolvedOptions;
  private capabilitiesPromise?: Promise<YishuResolvedCapabilities>;
  private consecutiveFailures = 0;
  private limitedUntilMs = 0;

  constructor(options: YishuClientOptions) {
    if (options.baseUrl.trim().length === 0) {
      throw new YishuClientConfigError('YISHU baseUrl 不能为空：请在组合根显式配置提供方地址。');
    }
    this.opts = {
      baseUrl: options.baseUrl.replace(/\/+$/, ''),
      fetchImpl: resolveFetch(options.fetchImpl),
      timeoutMs: options.timeoutMs ?? DEFAULTS.timeoutMs,
      maxAttempts: options.maxAttempts ?? DEFAULTS.maxAttempts,
      retryBaseDelayMs: options.retryBaseDelayMs ?? DEFAULTS.retryBaseDelayMs,
      maxRetryDelayMs: options.maxRetryDelayMs ?? DEFAULTS.maxRetryDelayMs,
      sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      contractVersions: options.contractVersions ?? [YISHU_CONTRACT_VERSION],
      headers: options.headers ?? {},
      correlationIdFactory: options.correlationIdFactory ?? (() => crypto.randomUUID()),
      now: options.now ?? (() => new Date()),
      failureThreshold: options.failureThreshold ?? DEFAULTS.failureThreshold,
      cooldownMs: options.cooldownMs ?? DEFAULTS.cooldownMs,
    };
  }

  // -------------------------------------------------------------------------
  // 能力 / 版本检查（YS-03、YS-04、YS-06）
  // -------------------------------------------------------------------------

  /** 能力发现结果（进程内缓存）。失败不缓存：瞬时不可用不该被永久钉死。 */
  capabilities(): Promise<YishuResolvedCapabilities> {
    const cached = this.capabilitiesPromise;
    if (cached) return cached;
    const pending = this.fetchCapabilities().catch((err: unknown) => {
      this.capabilitiesPromise = undefined;
      throw err;
    });
    this.capabilitiesPromise = pending;
    return pending;
  }

  private async fetchCapabilities(): Promise<YishuResolvedCapabilities> {
    const correlationId = this.opts.correlationIdFactory();
    const result = await this.requestJson('GET', '/v1/capabilities', correlationId);
    const caps = parseCapabilities(result.json, {
      correlationId,
      attempts: result.attempts,
    });
    if (!this.opts.contractVersions.includes(caps.contractVersion)) {
      throw normalizeProviderFailure({
        correlationId,
        attempts: result.attempts,
        providerCode: 'CONTRACT_VERSION_UNSUPPORTED',
        providerMessage: `提供方契约版本 ${caps.contractVersion}，本消费方接受 [${this.opts.contractVersions.join(', ')}]`,
      });
    }
    return caps;
  }

  private async assertPairSupported(
    sourceLang: Lang,
    targetLang: Lang,
    correlationId: string,
  ): Promise<void> {
    const caps = await this.capabilities();
    const source = toWireLang(sourceLang);
    const target = toWireLang(targetLang);
    const supported = caps.supportedPairs.some(
      (p) => p.sourceLang === source && p.targetLang === target,
    );
    if (!supported) {
      // 不支持的方向必须是机器可读错误，绝不静默回退到别的语言。
      throw normalizeProviderFailure({
        correlationId,
        attempts: 1,
        providerCode: 'UNSUPPORTED_LANGUAGE_PAIR',
        providerMessage: `提供方不支持 ${source} → ${target}`,
      });
    }
  }

  // -------------------------------------------------------------------------
  // 翻译（YS-02 / YS-03）
  // -------------------------------------------------------------------------

  async translate(req: TranslateRequest): Promise<TranslateResponse> {
    const correlationId = this.opts.correlationIdFactory();
    this.assertLocalRequest(req, correlationId);

    await this.assertPairSupported(req.sourceLang, req.targetLang, correlationId);

    const wireRequest: YishuTranslateRequest = {
      text: req.text,
      sourceLang: toWireLang(req.sourceLang),
      targetLang: toWireLang(req.targetLang),
      sceneId: req.sceneId,
      ...(req.toneOverride !== undefined ? { tone: req.toneOverride } : {}),
      ...(req.context !== undefined ? { context: req.context } : {}),
      ...(req.protectedValues !== undefined
        ? { protectedValues: req.protectedValues.map(toWireProtectedValue) }
        : {}),
      clientRef: req.clientRef,
    };

    const raw = await this.requestJson('POST', '/v1/translate', correlationId, wireRequest);
    const parsed = parseTranslateResponse(raw.json, {
      correlationId,
      attempts: raw.attempts,
    });
    return this.toInternal(req, parsed, correlationId, raw.attempts);
  }

  /** 本地必填校验：这些是消费方契约要求，错在调用方，不打网络。 */
  private assertLocalRequest(req: TranslateRequest, correlationId: string): void {
    const invalid = (detail: string): never => {
      throw normalizeProviderFailure({
        correlationId,
        attempts: 0,
        providerCode: 'INVALID_REQUEST',
        providerMessage: detail,
      });
    };
    if (typeof req.text !== 'string' || req.text.length === 0) invalid('text 不能为空');
    if (typeof req.clientRef !== 'string' || req.clientRef.trim().length === 0) {
      invalid('clientRef 不能为空（成功路径的关联键）');
    }
    if (typeof req.sceneId !== 'string' || req.sceneId.trim().length === 0) {
      invalid('sceneId 不能为空（不接受无场景翻译）');
    }
  }

  private toInternal(
    req: TranslateRequest,
    res: YishuTranslateResponse,
    correlationId: string,
    attempts: number,
  ): TranslateResponse {
    // clientRef 回带不一致 = 响应不是这次请求的答案，必须失败而不是错配。
    if (res.clientRef !== req.clientRef) {
      throw normalizeProviderFailure({
        correlationId,
        attempts,
        providerCode: 'CONTRACT_MISMATCH',
        providerMessage: `响应 clientRef=${res.clientRef} 与请求 clientRef=${req.clientRef} 不一致`,
      });
    }

    // 只给 text 的提供方：合成单段，来源按最低可信度处理（不提升可信度）。
    const rawSegments =
      res.segments ??
      ([{ source: req.text, target: res.text ?? '', origin: 'MT_GENERATED' }] as const);

    // 可选溯源字段缺失时不做推断：宁可少显示来源，也不虚报来源。
    const segments: readonly Segment[] = rawSegments.map((s) => ({
      source: s.source,
      target: s.target,
      origin: mapOrigin(s.origin),
      ...(s.termId !== undefined ? { termId: s.termId } : {}),
      ...(s.patternId !== undefined ? { patternId: s.patternId } : {}),
      ...(s.protectedType !== undefined && isProtectedValueType(s.protectedType)
        ? { protectedType: s.protectedType }
        : {}),
    }));

    const misses = deriveMisses(segments, req.sceneId, this.opts.now());

    return {
      requestId: res.requestId,
      clientRef: res.clientRef,
      segments,
      coverage: deriveCoverage(req.text, segments),
      // 字段名映射：线上 protectedValuesIntact ↔ 内部 placeholderIntact。
      validation: {
        placeholderIntact: res.validation.protectedValuesIntact,
        numbersIntact: res.validation.numbersIntact,
      },
      reviewRequired: res.reviewRequired,
      ...(res.reviewReason !== undefined ? { reviewReason: res.reviewReason } : {}),
      misses,
    };
  }

  // -------------------------------------------------------------------------
  // 场景（YS-04：只读消费，不落副本）
  // -------------------------------------------------------------------------

  async listScenes(): Promise<readonly Scene[]> {
    const caps = await this.capabilities();
    if (caps.scenes === undefined) {
      throw normalizeProviderFailure({
        correlationId: this.opts.correlationIdFactory(),
        attempts: 1,
        providerCode: 'CONTRACT_MISMATCH',
        providerMessage: '提供方未公开场景发现能力（YS-04）：不能把「没有 scenes 字段」当成「场景集合为空」',
      });
    }
    return caps.scenes;
  }

  async getScene(sceneId: string): Promise<Scene | null> {
    return (await this.listScenes()).find((s) => s.id === sceneId) ?? null;
  }

  // -------------------------------------------------------------------------
  // 未命中统计（可选能力：未声明即失败，不返回空数组充数）
  // -------------------------------------------------------------------------

  async missStats(range?: {
    from: Date;
    to: Date;
    sceneId?: string;
  }): Promise<readonly MissStat[]> {
    const caps = await this.capabilities();
    if (caps.missStats !== true) {
      throw normalizeProviderFailure({
        correlationId: this.opts.correlationIdFactory(),
        attempts: 1,
        providerCode: 'CONTRACT_MISMATCH',
        providerMessage: '提供方未声明 missStats 能力：空数组会被误读为「没有未命中」',
      });
    }
    const query = new URLSearchParams();
    if (range) {
      query.set('from', range.from.toISOString());
      query.set('to', range.to.toISOString());
      if (range.sceneId !== undefined) query.set('sceneId', range.sceneId);
    }
    const suffix = query.size > 0 ? `?${query.toString()}` : '';
    const correlationId = this.opts.correlationIdFactory();
    const raw = await this.requestJson('GET', `/v1/miss-stats${suffix}`, correlationId);
    return parseMissStats(raw.json, { correlationId, attempts: raw.attempts });
  }

  // -------------------------------------------------------------------------
  // 传输：超时 + 有界重试 + 关联 ID + 失败限流
  // -------------------------------------------------------------------------

  private assertNotLimited(correlationId: string): void {
    if (this.opts.now().getTime() >= this.limitedUntilMs) return;
    // 连续失败达阈值：冷却窗口内直接失败，不打网络（轻量限流，不是通用熔断框架）。
    throw normalizeProviderFailure({
      correlationId,
      attempts: 0,
      providerCode: 'UNAVAILABLE',
      providerMessage: `连续传输失败达 ${this.opts.failureThreshold} 次，冷却窗口内不发起调用`,
    });
  }

  private noteSuccess(): void {
    this.consecutiveFailures = 0;
    this.limitedUntilMs = 0;
  }

  private noteTransientFailure(): void {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.opts.failureThreshold) {
      this.limitedUntilMs = this.opts.now().getTime() + this.opts.cooldownMs;
    }
  }

  private async requestJson(
    method: 'GET' | 'POST',
    path: string,
    correlationId: string,
    body?: unknown,
  ): Promise<JsonResult> {
    const url = `${this.opts.baseUrl}${path}`;
    let lastFailure: ProviderFailureError | undefined;

    for (let attempt = 1; attempt <= this.opts.maxAttempts; attempt += 1) {
      this.assertNotLimited(correlationId);
      const result = await this.attempt(method, url, correlationId, body, attempt);
      if (result instanceof ProviderFailureError) {
        lastFailure = result;
        this.noteTransientFailure();
        // 只有传输类失败重试；语义类错误重试多少次都是同一个答案。
        if (!result.failure.retryable || attempt >= this.opts.maxAttempts) throw result;
        await this.opts.sleep(this.backoffMs(attempt, result.failure.retryAfterSeconds));
        continue;
      }
      this.noteSuccess();
      return { json: result.json, attempts: attempt };
    }

    // 循环必然以 return 或 throw 结束；保留兜底以免未来改动静默返回 undefined。
    throw (
      lastFailure ??
      normalizeProviderFailure({
        correlationId,
        attempts: this.opts.maxAttempts,
        transport: 'NETWORK',
      })
    );
  }

  private backoffMs(attempt: number, retryAfterSeconds?: number): number {
    const exponential = this.opts.retryBaseDelayMs * 2 ** (attempt - 1);
    const fromHeader = retryAfterSeconds !== undefined ? retryAfterSeconds * 1000 : exponential;
    return Math.min(Math.max(exponential, fromHeader), this.opts.maxRetryDelayMs);
  }

  private async attempt(
    method: 'GET' | 'POST',
    url: string,
    correlationId: string,
    body: unknown,
    attempt: number,
  ): Promise<RawHttpResult | ProviderFailureError> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.opts.timeoutMs);
    let response: Response;
    try {
      response = await this.opts.fetchImpl(url, {
        method,
        headers: {
          ...this.opts.headers,
          accept: 'application/json',
          'x-correlation-id': correlationId,
          'x-yishu-contract-version': this.opts.contractVersions[0] ?? YISHU_CONTRACT_VERSION,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
    } catch (err: unknown) {
      const aborted = controller.signal.aborted || (err instanceof Error && err.name === 'AbortError');
      return normalizeProviderFailure({
        correlationId,
        attempts: attempt,
        transport: aborted ? 'ABORTED' : 'NETWORK',
        providerMessage: err instanceof Error ? err.message : String(err),
      });
    } finally {
      clearTimeout(timer);
    }

    const retryAfterSeconds = readRetryAfter(response.headers.get('retry-after'));
    let json: unknown;
    try {
      const text = await response.text();
      json = text.length === 0 ? undefined : JSON.parse(text);
    } catch (err: unknown) {
      return normalizeProviderFailure({
        correlationId,
        attempts: attempt,
        transport: 'MALFORMED_RESPONSE',
        httpStatus: response.status,
        providerMessage: err instanceof Error ? err.message : String(err),
      });
    }

    if (response.ok) return { status: response.status, json, ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}) };

    const errorBody = parseErrorBody(json);
    return normalizeProviderFailure({
      correlationId,
      attempts: attempt,
      httpStatus: response.status,
      ...(errorBody.code !== undefined ? { providerCode: errorBody.code } : {}),
      ...(errorBody.message !== undefined ? { providerMessage: errorBody.message } : {}),
      ...(errorBody.retryable !== undefined ? { providerRetryable: errorBody.retryable } : {}),
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    });
  }
}

function toWireProtectedValue(value: {
  readonly id: string;
  readonly value: string;
  readonly type: YishuProtectedValue['type'];
}): YishuProtectedValue {
  return { id: value.id, value: value.value, type: value.type };
}

/** Retry-After 只接受「秒」形式；HTTP 日期形式不做猜测。 */
function readRetryAfter(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const seconds = Number(raw.trim());
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

export interface ParseStatsContext {
  readonly correlationId: string;
  readonly attempts: number;
}

function parseMissStats(raw: unknown, ctx: ParseStatsContext): readonly MissStat[] {
  const items = Array.isArray(raw) ? raw : readArray(isRecord(raw) ? raw : {}, 'items');
  if (items === null) {
    throw normalizeProviderFailure({
      correlationId: ctx.correlationId,
      attempts: ctx.attempts,
      providerCode: 'CONTRACT_MISMATCH',
      providerMessage: 'missStats 响应不是数组',
    });
  }
  return items.map((item) => {
    if (!isRecord(item)) {
      throw normalizeProviderFailure({
        correlationId: ctx.correlationId,
        attempts: ctx.attempts,
        providerCode: 'CONTRACT_MISMATCH',
        providerMessage: 'missStats 条目不是对象',
      });
    }
    const frequencyKey = readString(item, 'frequencyKey');
    const count = readNumber(item, 'count');
    const sampleTexts = readStringArray(item, 'sampleTexts');
    const scenes = readStringArray(item, 'scenes');
    if (frequencyKey === null || count === null || sampleTexts === null || scenes === null) {
      throw normalizeProviderFailure({
        correlationId: ctx.correlationId,
        attempts: ctx.attempts,
        providerCode: 'CONTRACT_MISMATCH',
        providerMessage: 'missStats 条目字段缺失或类型不符',
      });
    }
    return { frequencyKey, sampleTexts, count, scenes };
  });
}

/** 生产组合用工厂：显式传 baseUrl，绝不静默回退 mock。 */
export function createYishuClient(options: YishuClientOptions): YishuClient {
  return new YishuClient(options);
}
