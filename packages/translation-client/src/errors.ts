/**
 * 外部提供方失败的归一化形状 —— P2-05。
 *
 * 只有一套 ProviderFailure：提供方特有的异常形状、错误码、HTTP 状态
 * 在适配器边界内被翻译成九类枚举之一，life-task / translate / api 永远看不到
 * 提供方私有码（YISHU 的 UNSUPPORTED_LANGUAGE_PAIR 之类不外泄）。
 *
 * 归一化不是猜测：
 *   - 未知错误码不映射到「大概的意思」，而是 CONTRACT_MISMATCH —— 契约视图错了；
 *   - 提供方可以收窄可重试性（retryable=false），但不能放宽：
 *     语义类错误（INVALID_REQUEST / NOT_FOUND / …）永不重试，避免重试风暴；
 *   - 任何失败都不产生「用别的内容顶上」的产物 —— 无编造 fallback。
 */

import { isYishuErrorCode, type YishuErrorCode } from './yishu-contract.js';

export const PROVIDER_FAILURE_KINDS = [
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

export type ProviderFailureKind = (typeof PROVIDER_FAILURE_KINDS)[number];

/** 只有传输类失败可重试：语义类错误重试多少次都是同一个答案。 */
const RETRYABLE_KINDS: readonly ProviderFailureKind[] = ['UNAVAILABLE', 'TIMEOUT', 'RATE_LIMITED'];

/** 认证/授权与「提供方没实现该端点」都不因重试而变好。 */
const NON_RETRYABLE_STATUSES: readonly number[] = [401, 403, 501, 505];

export function isRetryableKind(kind: ProviderFailureKind): boolean {
  return RETRYABLE_KINDS.includes(kind);
}

/** YS-06 提供方错误码 → 九类枚举。 */
const CODE_TO_KIND: Record<YishuErrorCode, ProviderFailureKind> = {
  // 语言方向不支持 = 我们对提供方能力的假设错了，不是「请求写坏了」。
  UNSUPPORTED_LANGUAGE_PAIR: 'CONTRACT_MISMATCH',
  CONTRACT_VERSION_UNSUPPORTED: 'CONTRACT_MISMATCH',
  UNKNOWN_SCENE: 'NOT_FOUND',
  NOT_FOUND: 'NOT_FOUND',
  INVALID_REQUEST: 'INVALID_REQUEST',
  INTEGRITY_FAILURE: 'INTEGRITY_FAILURE',
  // 提供方无法交付该译文（质量/置信不足）→ 本项目侧转人工，而不是静默降级。
  REVIEW_REQUIRED: 'STALE_OR_INSUFFICIENT',
  RATE_LIMITED: 'RATE_LIMITED',
  UNAVAILABLE: 'UNAVAILABLE',
  TIMEOUT: 'TIMEOUT',
  AMBIGUOUS: 'AMBIGUOUS',
};

/** HTTP 状态 → 九类枚举。未列出的状态按类别兜底，不做语义猜测。 */
const STATUS_TO_KIND: Record<number, ProviderFailureKind> = {
  400: 'INVALID_REQUEST',
  401: 'UNAVAILABLE',
  403: 'UNAVAILABLE',
  404: 'NOT_FOUND',
  405: 'CONTRACT_MISMATCH',
  408: 'TIMEOUT',
  409: 'AMBIGUOUS',
  410: 'NOT_FOUND',
  413: 'INVALID_REQUEST',
  415: 'CONTRACT_MISMATCH',
  422: 'INVALID_REQUEST',
  429: 'RATE_LIMITED',
  501: 'CONTRACT_MISMATCH',
  504: 'TIMEOUT',
  505: 'CONTRACT_MISMATCH',
};

/** 传输层失败（未拿到可解析的响应）。 */
export type TransportFailure = 'ABORTED' | 'NETWORK' | 'MALFORMED_RESPONSE';

export interface ProviderFailure {
  readonly provider: 'YISHU';
  readonly kind: ProviderFailureKind;
  /** 归一化后的可读描述，不含堆栈。 */
  readonly message: string;
  /** 跨重试保持不变的关联 ID（本项目生成，随请求头下发）。 */
  readonly correlationId: string;
  /** 已发生的尝试次数（含首次）。 */
  readonly attempts: number;
  readonly retryable: boolean;
  readonly httpStatus?: number;
  /** 提供方私有错误码，仅供运维归因；调用方应按 kind 分支。 */
  readonly providerCode?: string;
  /** 提供方原始消息（截断），仅供运维归因。 */
  readonly providerMessage?: string;
  readonly retryAfterSeconds?: number;
}

export class ProviderFailureError extends Error {
  readonly failure: ProviderFailure;

  constructor(failure: ProviderFailure) {
    super(failure.message);
    this.name = 'ProviderFailureError';
    this.failure = failure;
  }

  get kind(): ProviderFailureKind {
    return this.failure.kind;
  }

  get correlationId(): string {
    return this.failure.correlationId;
  }
}

export interface NormalizeInput {
  readonly correlationId: string;
  readonly attempts: number;
  readonly transport?: TransportFailure;
  readonly httpStatus?: number;
  readonly providerCode?: string;
  readonly providerMessage?: string;
  /** 提供方自报的可重试性 —— 只能收窄。 */
  readonly providerRetryable?: boolean;
  readonly retryAfterSeconds?: number;
}

const MAX_PROVIDER_MESSAGE = 200;

function truncate(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  return text.length > MAX_PROVIDER_MESSAGE ? `${text.slice(0, MAX_PROVIDER_MESSAGE)}…` : text;
}

function kindOf(input: NormalizeInput): ProviderFailureKind {
  if (input.transport === 'ABORTED') return 'TIMEOUT';
  if (input.transport === 'NETWORK') return 'UNAVAILABLE';
  // 响应体不是契约声明的形状 = 契约不匹配，而不是「内容为空」。
  if (input.transport === 'MALFORMED_RESPONSE') return 'CONTRACT_MISMATCH';

  if (input.providerCode !== undefined && isYishuErrorCode(input.providerCode)) {
    return CODE_TO_KIND[input.providerCode];
  }
  // 未知错误码：不猜语义，按契约不匹配处理。
  if (input.providerCode !== undefined) return 'CONTRACT_MISMATCH';

  const status = input.httpStatus;
  if (status !== undefined) {
    const mapped = STATUS_TO_KIND[status];
    if (mapped !== undefined) return mapped;
    if (status >= 500) return 'UNAVAILABLE';
    if (status >= 400) return 'CONTRACT_MISMATCH';
  }
  return 'UNAVAILABLE';
}

/** 单一归一化入口：提供方私有失败 → ProviderFailureError。 */
export function normalizeProviderFailure(input: NormalizeInput): ProviderFailureError {
  const kind = kindOf(input);
  const statusBlocksRetry =
    input.httpStatus !== undefined && NON_RETRYABLE_STATUSES.includes(input.httpStatus);
  const retryable =
    isRetryableKind(kind) && !statusBlocksRetry && input.providerRetryable !== false;

  const attribution: string[] = [`correlationId=${input.correlationId}`, `attempts=${input.attempts}`];
  if (input.httpStatus !== undefined) attribution.push(`status=${input.httpStatus}`);
  if (input.providerCode !== undefined) attribution.push(`code=${input.providerCode}`);

  const message = `YISHU 提供方失败 ${kind}（${attribution.join('，')}）`;
  const providerMessage = truncate(input.providerMessage);

  return new ProviderFailureError({
    provider: 'YISHU',
    kind,
    message,
    correlationId: input.correlationId,
    attempts: input.attempts,
    retryable,
    ...(input.httpStatus !== undefined ? { httpStatus: input.httpStatus } : {}),
    ...(input.providerCode !== undefined ? { providerCode: input.providerCode } : {}),
    ...(providerMessage !== undefined ? { providerMessage } : {}),
    ...(input.retryAfterSeconds !== undefined ? { retryAfterSeconds: input.retryAfterSeconds } : {}),
  });
}
