/**
 * ProviderFailure → HTTP 语义映射（P2-02 / P2-03 收尾：真实适配器接入 api 层）。
 *
 * 两个消费方适配器的失败形状不同、收口方式也不同：
 *   - @xcrossify/translation-client（YISHU）：抛出 ProviderFailureError，
 *     类别在 failure.kind，限流回退时间是 retryAfterSeconds；
 *   - @xcrossify/crawler-client（CrawlKit）：端口返回 ProviderResult（经 unwrap 后
 *     抛 ProviderCallFailure），类别在 failure.code，限流回退时间是 retryAfterMs。
 *
 * 差异只在本模块做窄适配（AGENTS §7：运行时判别，不用 `as` 断言兜底）：
 *   - 按异常类型 instanceof 判别来源，取各自 failure 字段，不做类型断言；
 *   - 九类类别词表在本模块独立持有并逐值校验：任一提供方词表漂移、
 *     或出现词表外的类别，一律落 CONTRACT_MISMATCH（502）—— 不把没见过的类别猜成其它语义。
 *
 * 响应体只带机器可读 kind 与可运维归因字段（correlationId / message），
 * 不透传堆栈与提供方内部异常形状（P0-05 failure handling）。
 */

import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { ProviderFailure as CityLocationProviderFailure } from '@xcrossify/city-location-client';
import {
  ProviderFailureError,
  type ProviderFailure as YishuProviderFailure,
} from '@xcrossify/translation-client';
import {
  ProviderCallFailure,
  type ProviderFailure as CrawlKitProviderFailure,
  type ProviderResult,
} from '@xcrossify/crawler-client';

/** 九类归一化失败类别（api 层自有词表，与两个 client 包的词表逐值校验）。 */
export const PROVIDER_ERROR_KINDS = [
  'UNAVAILABLE',
  'TIMEOUT',
  'RATE_LIMITED',
  'INVALID_REQUEST',
  'NOT_FOUND',
  'AMBIGUOUS',
  'STALE_OR_INSUFFICIENT',
  'CONTRACT_MISMATCH',
  'INTEGRITY_FAILURE',
] as const;

export type ProviderErrorKind = (typeof PROVIDER_ERROR_KINDS)[number];

export type ProviderName = 'YISHU' | 'CRAWLKIT' | 'CITY_LOCATION';

/** api 层的窄失败形状：两个提供方的字段差异（kind/code、秒/毫秒）在此抹平。 */
export interface ProviderHttpFailure {
  readonly provider: ProviderName;
  readonly kind: ProviderErrorKind;
  /** 归一化后的可读描述（client 包已保证不含堆栈）。 */
  readonly message: string;
  readonly correlationId: string;
  readonly retryable: boolean;
  /** 仅限流语义下可能存在（CrawlKit 的 retryAfterMs 统一换算成秒，向上取整）。 */
  readonly retryAfterSeconds?: number;
}

/**
 * kind → HTTP 状态映射表（唯一事实来源）：
 *   TIMEOUT / UNAVAILABLE      → 503（上游瞬时不可用：不是本服务错误，可稍后重试）；
 *   RATE_LIMITED               → 429（附 Retry-After 响应头，当提供方给了回退时间）；
 *   NOT_FOUND                  → 404；
 *   INVALID_REQUEST            → 400；
 *   AMBIGUOUS                  → 409（请求在提供方处存在冲突解释、无法消解 ——
 *                                   语义拒绝而非载荷问题，区别于 422）；
 *   STALE_OR_INSUFFICIENT      → 422（内容不可处理：证据不足/需人工 —— 转复核而非重试）；
 *   CONTRACT_MISMATCH          → 502（上游契约漂移：本服务无错但无解）；
 *   INTEGRITY_FAILURE          → 502（上游证据/完整性故障：绝不降级透传）。
 */
export const PROVIDER_HTTP_STATUS = {
  TIMEOUT: 503,
  UNAVAILABLE: 503,
  RATE_LIMITED: 429,
  NOT_FOUND: 404,
  INVALID_REQUEST: 400,
  AMBIGUOUS: 409,
  STALE_OR_INSUFFICIENT: 422,
  CONTRACT_MISMATCH: 502,
  INTEGRITY_FAILURE: 502,
} as const satisfies Record<ProviderErrorKind, ContentfulStatusCode>;

function isProviderErrorKind(value: string): value is ProviderErrorKind {
  return PROVIDER_ERROR_KINDS.some((kind) => kind === value);
}

/** 词表外类别 = 本项目对提供方失败形状的视图错了 → CONTRACT_MISMATCH，不猜。 */
function toKind(value: string): ProviderErrorKind {
  return isProviderErrorKind(value) ? value : 'CONTRACT_MISMATCH';
}

function yishuToProviderFailure(failure: YishuProviderFailure): ProviderHttpFailure {
  return {
    provider: 'YISHU',
    kind: toKind(failure.kind),
    message: failure.message,
    correlationId: failure.correlationId,
    retryable: failure.retryable,
    ...(failure.retryAfterSeconds !== undefined
      ? { retryAfterSeconds: failure.retryAfterSeconds }
      : {}),
  };
}

function crawlKitToProviderFailure(failure: CrawlKitProviderFailure): ProviderHttpFailure {
  return {
    provider: 'CRAWLKIT',
    kind: toKind(failure.code),
    message: failure.message,
    correlationId: failure.correlationId,
    retryable: failure.retryable,
    ...(failure.retryAfterMs !== undefined
      ? { retryAfterSeconds: Math.ceil(failure.retryAfterMs / 1000) }
      : {}),
  };
}

/**
 * City Location（EXT-CLP，P4-02 任务装配注入）：
 * 适配器只返回 ProviderResult 信封（无 throw 语义），组合层需要把失败抛进
 * 全局错误出口时经 CityLocationFailureError 收口 —— 归一化失败值原样携带，
 * provider 自报 requestId 只留在 failure 内部，不进 HTTP 响应。
 */
export class CityLocationFailureError extends Error {
  constructor(readonly failure: CityLocationProviderFailure) {
    super(`City Location 调用失败 [${failure.code}]：${failure.message}`);
    this.name = 'CityLocationFailureError';
  }
}

function cityLocationToProviderFailure(failure: CityLocationProviderFailure): ProviderHttpFailure {
  return {
    provider: 'CITY_LOCATION',
    kind: toKind(failure.code),
    message: failure.message,
    correlationId: failure.correlationId,
    retryable: failure.retryable,
  };
}

/**
 * 运行时判别入口：把任一适配器抛出的失败收窄成 ProviderHttpFailure；
 * 不是提供方失败（普通 Error 等）返回 null，交回通用错误出口（500）。
 */
export function asProviderFailure(err: unknown): ProviderHttpFailure | null {
  if (err instanceof ProviderFailureError) return yishuToProviderFailure(err.failure);
  if (err instanceof ProviderCallFailure) return crawlKitToProviderFailure(err.failure);
  if (err instanceof CityLocationFailureError) return cityLocationToProviderFailure(err.failure);
  return null;
}

/** 端口返回式失败（CrawlerService 的 ProviderResult）→ 窄失败形状；成功返回 null。 */
export function providerFailureOfResult<T>(result: ProviderResult<T>): ProviderHttpFailure | null {
  return result.ok ? null : crawlKitToProviderFailure(result.error);
}

/**
 * 统一的提供方失败响应：机器可读 kind + 运维归因字段，无堆栈；
 * RATE_LIMITED 且提供方给了回退时间时附 Retry-After 响应头。
 */
export function providerFailureResponse(ctx: Context, failure: ProviderHttpFailure): Response {
  const retryAfter =
    failure.kind === 'RATE_LIMITED' && failure.retryAfterSeconds !== undefined
      ? String(failure.retryAfterSeconds)
      : undefined;
  return ctx.json(
    {
      error: 'PROVIDER_FAILURE',
      provider: failure.provider,
      kind: failure.kind,
      correlationId: failure.correlationId,
      retryable: failure.retryable,
      message: failure.message,
    },
    PROVIDER_HTTP_STATUS[failure.kind],
    retryAfter !== undefined ? { 'retry-after': retryAfter } : undefined,
  );
}
