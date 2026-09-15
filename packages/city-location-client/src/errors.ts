/**
 * 归一化外部失败（TASK_PACK P2-05）。
 *
 * 任何 provider 的原始异常/状态码/错误体都在此收敛成九类之一，
 * 上层只认识这个联合 —— 不认识 HTTP 状态码，也不认识 CLP 私有错误码。
 *
 * 铁律：失败就是失败。这里的每个构造函数都只产出 `ok: false`，
 * 不存在「降级成一个看起来合理的值」的路径（no fabricated fallback）。
 */

/** P2-05 冻结的九类归一化失败。新增类别必须先改任务包，不得就地问候式扩展。 */
export const PROVIDER_FAILURE_CODES = [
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

export type ProviderFailureCode = (typeof PROVIDER_FAILURE_CODES)[number];

/** 运行时判定（供 fake/配置解析使用；不用断言当校验）。 */
export function isProviderFailureCode(value: unknown): value is ProviderFailureCode {
  return typeof value === 'string' && (PROVIDER_FAILURE_CODES as readonly string[]).includes(value);
}

export interface ProviderFailure {
  readonly code: ProviderFailureCode;
  /** xcrossify 侧确定性描述（中文）。provider 原文放 details.providerMessage。 */
  readonly message: string;
  /** 是否属于可安全重试的瞬时失败。语义错误/契约不符/完整性问题一律 false。 */
  readonly retryable: boolean;
  /** provider 自己给出的请求标识（响应头或错误体），用于对账。 */
  readonly requestId?: string;
  /** xcrossify 生成的关联 id，每次调用（含各次重试）恒定。 */
  readonly correlationId: string;
  /** provider 返回的 HTTP 状态码（有则记）。 */
  readonly httpStatus?: number;
  readonly details?: Readonly<Record<string, unknown>>;
}

/**
 * 调用结果信封（L3 Pattern B）。适配器返回 xcrossify 语义，绝不抛 provider 异常。
 * `correlationId` 恒有：没有关联 id 的失败无法与服务方日志对账。
 */
export type ProviderResult<T> =
  | {
      readonly ok: true;
      readonly value: T;
      readonly requestId?: string;
      readonly correlationId: string;
    }
  | { readonly ok: false; readonly error: ProviderFailure };

export interface ProviderFailureInput {
  readonly code: ProviderFailureCode;
  readonly message: string;
  readonly correlationId: string;
  readonly retryable?: boolean;
  readonly requestId?: string;
  readonly httpStatus?: number;
  readonly details?: Readonly<Record<string, unknown>>;
}

/** 构造失败值。retryable 缺省按类别判定（见 defaultRetryableFor）。 */
export function providerFailure(input: ProviderFailureInput): ProviderFailure {
  const retryable = input.retryable ?? defaultRetryableFor(input.code);
  return {
    code: input.code,
    message: input.message,
    retryable,
    correlationId: input.correlationId,
    ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
    ...(input.httpStatus !== undefined ? { httpStatus: input.httpStatus } : {}),
    ...(input.details !== undefined ? { details: input.details } : {}),
  };
}

/** 类别级默认可重试性：只有瞬时性类别默认 true，且调用点仍可用显式值覆盖。 */
export function defaultRetryableFor(code: ProviderFailureCode): boolean {
  switch (code) {
    case 'TIMEOUT':
    case 'UNAVAILABLE':
      return true;
    case 'RATE_LIMITED':
    case 'INVALID_REQUEST':
    case 'NOT_FOUND':
    case 'AMBIGUOUS':
    case 'STALE_OR_INSUFFICIENT':
    case 'CONTRACT_MISMATCH':
    case 'INTEGRITY_FAILURE':
      return false;
  }
}

// ---------------------------------------------------------------------------
// provider 错误码 → 归一化类别
// ---------------------------------------------------------------------------

/**
 * EXT-CLP CLP-07 要求 provider 至少提供这些错误语义。
 * 未列出的 provider 私有码不猜 —— 由调用点回落到 HTTP 状态映射，
 * 仍无法映射时判 CONTRACT_MISMATCH（对方在讲一种我们不认识的契约）。
 */
const PROVIDER_ERROR_CODE_MAP: Readonly<Record<string, ProviderFailureCode>> = {
  NO_MATCH: 'NOT_FOUND',
  AMBIGUOUS: 'AMBIGUOUS',
  INVALID_REQUEST: 'INVALID_REQUEST',
  UNAVAILABLE: 'UNAVAILABLE',
  RATE_LIMITED: 'RATE_LIMITED',
  CONTRACT_VERSION_UNSUPPORTED: 'CONTRACT_MISMATCH',
  STALE: 'STALE_OR_INSUFFICIENT',
  STALE_OR_INSUFFICIENT: 'STALE_OR_INSUFFICIENT',
};

/** 已知 provider 错误码 → 类别；未知码返回 null（调用点不得据此编造语义）。 */
export function mapProviderErrorCode(code: string): ProviderFailureCode | null {
  return PROVIDER_ERROR_CODE_MAP[code] ?? null;
}

/**
 * HTTP 状态码 → 类别（仅在 provider 未给出可识别错误码时使用）。
 *
 * 401/403 归 UNAVAILABLE 而非新类别：九类里没有 AUTH，且「provider 因凭据
 * 拒绝我们」对上层就是「现在用不了」，但绝不重试（重试不会让凭据变对）。
 * 401/403/429 都显式 retryable=false，避免无谓的重试风暴。
 * 未覆盖的状态码（3xx/409/2xx 等）返回 null，由调用点判 CONTRACT_MISMATCH。
 */
export function mapHttpStatus(status: number): ProviderFailureCode | null {
  if (status === 400) return 'INVALID_REQUEST';
  if (status === 401 || status === 403) return 'UNAVAILABLE';
  if (status === 404) return 'NOT_FOUND';
  if (status === 408) return 'TIMEOUT';
  if (status === 429) return 'RATE_LIMITED';
  if (status >= 500 && status <= 599) return 'UNAVAILABLE';
  return null;
}

/** 按状态码构造失败；未覆盖状态码判 CONTRACT_MISMATCH。 */
export function failureFromHttpStatus(input: {
  readonly status: number;
  readonly correlationId: string;
  readonly requestId?: string;
  readonly providerMessage?: string;
  /** provider 自报但不被识别/未被采纳的错误码，仅记录不参与归类。 */
  readonly providerCode?: string;
  readonly retryAfterSeconds?: number;
}): ProviderFailure {
  const { status, correlationId, requestId, providerMessage, providerCode, retryAfterSeconds } = input;
  const mapped = mapHttpStatus(status);
  const code: ProviderFailureCode = mapped ?? 'CONTRACT_MISMATCH';
  const details: Record<string, unknown> = { httpStatus: status };
  if (providerMessage !== undefined && providerMessage.length > 0) {
    details['providerMessage'] = providerMessage;
  }
  if (providerCode !== undefined && providerCode.length > 0) {
    details['providerCode'] = providerCode;
  }
  if (retryAfterSeconds !== undefined) details['retryAfterSeconds'] = retryAfterSeconds;
  if (code === 'UNAVAILABLE' && (status === 401 || status === 403)) {
    details['reason'] = 'ACCESS_DENIED';
  }
  return providerFailure({
    code,
    message: describeStatus(code, status),
    correlationId,
    // 401/403/429 与未覆盖状态码一律不重试；5xx/408 才允许。
    retryable: code === 'TIMEOUT' || (code === 'UNAVAILABLE' && status !== 401 && status !== 403),
    ...(requestId !== undefined ? { requestId } : {}),
    httpStatus: status,
    details,
  });
}

function describeStatus(code: ProviderFailureCode, status: number): string {
  if (code === 'UNAVAILABLE' && (status === 401 || status === 403)) {
    return `City Location 拒绝访问（HTTP ${status}）：凭据或权限配置问题，重试无效。`;
  }
  switch (code) {
    case 'INVALID_REQUEST':
      return `City Location 判定请求非法（HTTP ${status}）。`;
    case 'NOT_FOUND':
      return 'City Location 无匹配记录（HTTP 404）。';
    case 'TIMEOUT':
      return 'City Location 请求超时（HTTP 408）。';
    case 'RATE_LIMITED':
      return 'City Location 限流（HTTP 429）。';
    case 'UNAVAILABLE':
      return `City Location 不可用（HTTP ${status}）。`;
    default:
      return `City Location 返回了消费方契约未覆盖的响应（HTTP ${status}）。`;
  }
}

/** 在失败上补充一次尝试元数据（重试计数），不改类别与相关性。 */
export function withAttempt(failure: ProviderFailure, attempts: number): ProviderFailure {
  return {
    ...failure,
    details: { ...(failure.details ?? {}), attempts },
  };
}
