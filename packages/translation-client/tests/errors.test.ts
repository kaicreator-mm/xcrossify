import { describe, expect, it } from 'vitest';
import {
  PROVIDER_FAILURE_KINDS,
  ProviderFailureError,
  isRetryableKind,
  normalizeProviderFailure,
  type ProviderFailureKind,
} from '../src/index.js';

const CTX = { correlationId: 'corr-1', attempts: 1 } as const;

function kindOf(input: Parameters<typeof normalizeProviderFailure>[0]): ProviderFailureKind {
  return normalizeProviderFailure(input).failure.kind;
}

describe('九类失败枚举', () => {
  it('枚举恰好是 P2-05 冻结的九类', () => {
    expect([...PROVIDER_FAILURE_KINDS].sort()).toEqual(
      [
        'AMBIGUOUS',
        'CONTRACT_MISMATCH',
        'INTEGRITY_FAILURE',
        'INVALID_REQUEST',
        'NOT_FOUND',
        'RATE_LIMITED',
        'STALE_OR_INSUFFICIENT',
        'TIMEOUT',
        'UNAVAILABLE',
      ].sort(),
    );
  });
});

describe('提供方错误码 → 九类枚举', () => {
  const table: readonly [string, ProviderFailureKind][] = [
    ['UNSUPPORTED_LANGUAGE_PAIR', 'CONTRACT_MISMATCH'],
    ['CONTRACT_VERSION_UNSUPPORTED', 'CONTRACT_MISMATCH'],
    ['UNKNOWN_SCENE', 'NOT_FOUND'],
    ['NOT_FOUND', 'NOT_FOUND'],
    ['INVALID_REQUEST', 'INVALID_REQUEST'],
    ['INTEGRITY_FAILURE', 'INTEGRITY_FAILURE'],
    ['REVIEW_REQUIRED', 'STALE_OR_INSUFFICIENT'],
    ['RATE_LIMITED', 'RATE_LIMITED'],
    ['UNAVAILABLE', 'UNAVAILABLE'],
    ['TIMEOUT', 'TIMEOUT'],
    ['AMBIGUOUS', 'AMBIGUOUS'],
  ];

  for (const [code, expected] of table) {
    it(`${code} → ${expected}`, () => {
      expect(kindOf({ ...CTX, providerCode: code })).toBe(expected);
    });
  }

  it('未知提供方码不猜语义，按 CONTRACT_MISMATCH 处理', () => {
    expect(kindOf({ ...CTX, providerCode: 'SOMETHING_NEW_FROM_YISHU' })).toBe('CONTRACT_MISMATCH');
  });
});

describe('HTTP 状态 → 九类枚举', () => {
  const table: readonly [number, ProviderFailureKind][] = [
    [400, 'INVALID_REQUEST'],
    [401, 'UNAVAILABLE'],
    [403, 'UNAVAILABLE'],
    [404, 'NOT_FOUND'],
    [408, 'TIMEOUT'],
    [409, 'AMBIGUOUS'],
    [422, 'INVALID_REQUEST'],
    [429, 'RATE_LIMITED'],
    [500, 'UNAVAILABLE'],
    [502, 'UNAVAILABLE'],
    [503, 'UNAVAILABLE'],
    [504, 'TIMEOUT'],
    [501, 'CONTRACT_MISMATCH'],
    [505, 'CONTRACT_MISMATCH'],
    // 未列出的状态按类别兜底，不做语义猜测。
    [418, 'CONTRACT_MISMATCH'],
    [599, 'UNAVAILABLE'],
  ];

  for (const [status, expected] of table) {
    it(`${status} → ${expected}`, () => {
      expect(kindOf({ ...CTX, httpStatus: status })).toBe(expected);
    });
  }

  it('提供方错误码优先于 HTTP 状态', () => {
    expect(kindOf({ ...CTX, httpStatus: 404, providerCode: 'UNSUPPORTED_LANGUAGE_PAIR' })).toBe(
      'CONTRACT_MISMATCH',
    );
  });
});

describe('传输层失败 → 九类枚举', () => {
  it('中止（超时）→ TIMEOUT', () => {
    expect(kindOf({ ...CTX, transport: 'ABORTED' })).toBe('TIMEOUT');
  });

  it('网络不可达 → UNAVAILABLE', () => {
    expect(kindOf({ ...CTX, transport: 'NETWORK' })).toBe('UNAVAILABLE');
  });

  it('响应体不是契约形状 → CONTRACT_MISMATCH', () => {
    expect(kindOf({ ...CTX, transport: 'MALFORMED_RESPONSE' })).toBe('CONTRACT_MISMATCH');
  });
});

describe('可重试性', () => {
  it('只有传输类失败可重试', () => {
    expect(isRetryableKind('UNAVAILABLE')).toBe(true);
    expect(isRetryableKind('TIMEOUT')).toBe(true);
    expect(isRetryableKind('RATE_LIMITED')).toBe(true);
    for (const kind of [
      'INVALID_REQUEST',
      'NOT_FOUND',
      'AMBIGUOUS',
      'STALE_OR_INSUFFICIENT',
      'CONTRACT_MISMATCH',
      'INTEGRITY_FAILURE',
    ] as const) {
      expect(isRetryableKind(kind)).toBe(false);
    }
  });

  it('语义类错误即使提供方要求重试也不重试（防重试风暴）', () => {
    const err = normalizeProviderFailure({
      ...CTX,
      providerCode: 'INVALID_REQUEST',
      providerRetryable: true,
    });
    expect(err.failure.retryable).toBe(false);
  });

  it('认证类状态可重试？不 —— 重试不会让凭据变好', () => {
    expect(
      normalizeProviderFailure({ ...CTX, transport: 'NETWORK', httpStatus: 401 }).failure.retryable,
    ).toBe(false);
    expect(
      normalizeProviderFailure({ ...CTX, transport: 'NETWORK', httpStatus: 503 }).failure.retryable,
    ).toBe(true);
  });

  it('提供方可以收窄可重试性', () => {
    expect(
      normalizeProviderFailure({ ...CTX, httpStatus: 503, providerRetryable: false }).failure
        .retryable,
    ).toBe(false);
  });
});

describe('失败形状', () => {
  it('始终携带 provider / correlationId / attempts / 归一化 message', () => {
    const err = normalizeProviderFailure({
      ...CTX,
      httpStatus: 503,
      providerCode: 'UNAVAILABLE',
      providerMessage: 'upstream exploded',
    });
    expect(err).toBeInstanceOf(ProviderFailureError);
    expect(err.failure.provider).toBe('YISHU');
    expect(err.correlationId).toBe('corr-1');
    expect(err.failure.attempts).toBe(1);
    expect(err.failure.message).toContain('UNAVAILABLE');
    expect(err.failure.message).toContain('corr-1');
    expect(err.failure.providerCode).toBe('UNAVAILABLE');
    expect(err.failure.providerMessage).toBe('upstream exploded');
    expect(err.kind).toBe('UNAVAILABLE');
  });

  it('很长的提供方消息被截断（不把上游原文整段外泄）', () => {
    const err = normalizeProviderFailure({
      ...CTX,
      httpStatus: 500,
      providerMessage: 'x'.repeat(1000),
    });
    expect(err.failure.providerMessage?.length).toBeLessThan(300);
  });
});
