import { describe, expect, it } from 'vitest';
import {
  CRAWLKIT_CONTRACT_VERSION,
  CRAWLKIT_ERROR_MAP,
  CRAWLKIT_ERROR_CODES,
  RETRYABLE_FAILURE_CODES,
  checkCapabilities,
  contractMajor,
  evidenceUnusableReason,
  normalizeProviderErrorCode,
  type CrawlKitErrorCode,
  type ProviderFailureCode,
} from '../src/index.js';

/**
 * P2-03 / P2-05 —— 契约归一化的表驱动测试。
 * 这里锁定的是「provider 原始码 → 九类」这张表本身：
 * 表错一格，业务侧就会把语义拒绝当瞬时故障去重试，或者反过来放弃可恢复的调用。
 */

describe('CK-06 错误码 → 九类归一化', () => {
  const EXPECTED: Readonly<Record<CrawlKitErrorCode, { code: ProviderFailureCode; retryable: boolean }>> = {
    INVALID_REQUEST: { code: 'INVALID_REQUEST', retryable: false },
    ROBOTS_OR_POLICY_BLOCKED: { code: 'INVALID_REQUEST', retryable: false },
    AUTH_REQUIRED: { code: 'INVALID_REQUEST', retryable: false },
    CAPTCHA_OR_HUMAN_REQUIRED: { code: 'INVALID_REQUEST', retryable: false },
    EXTRACTION_FAILED: { code: 'STALE_OR_INSUFFICIENT', retryable: false },
    TIMEOUT: { code: 'TIMEOUT', retryable: true },
    RATE_LIMITED: { code: 'RATE_LIMITED', retryable: true },
    UNAVAILABLE: { code: 'UNAVAILABLE', retryable: true },
    CONTRACT_VERSION_UNSUPPORTED: { code: 'CONTRACT_MISMATCH', retryable: false },
  };

  it('表覆盖 CK-06 全部错误码，且与映射表一致', () => {
    expect([...CRAWLKIT_ERROR_CODES].sort()).toEqual(Object.keys(EXPECTED).sort());
    expect(CRAWLKIT_ERROR_MAP).toEqual(EXPECTED);
  });

  it.each(CRAWLKIT_ERROR_CODES)('%s 归一化为预期类别与可重试性', (providerCode) => {
    const mapped = normalizeProviderErrorCode(providerCode);
    expect(mapped.code).toBe(EXPECTED[providerCode].code);
    expect(mapped.retryable).toBe(EXPECTED[providerCode].retryable);
  });

  it('策略拒绝 / 验证码 / 登录要求一律不可重试（本项目不实现绕行）', () => {
    for (const code of ['ROBOTS_OR_POLICY_BLOCKED', 'CAPTCHA_OR_HUMAN_REQUIRED', 'AUTH_REQUIRED'] as const) {
      expect(normalizeProviderErrorCode(code).retryable).toBe(false);
    }
  });

  it('未知 provider 码不猜语义：归为契约不符且不可重试', () => {
    const mapped = normalizeProviderErrorCode('SOME_NEW_PROVIDER_CODE');
    expect(mapped.code).toBe('CONTRACT_MISMATCH');
    expect(mapped.retryable).toBe(false);
  });

  it('可重试集合恰好是三类瞬时失败', () => {
    expect([...RETRYABLE_FAILURE_CODES].sort()).toEqual(['RATE_LIMITED', 'TIMEOUT', 'UNAVAILABLE']);
  });
});

describe('契约版本 / 能力检查', () => {
  it('major 解析：合法/非法', () => {
    expect(contractMajor('1.0.0')).toBe(1);
    expect(contractMajor('2.3')).toBe(2);
    expect(contractMajor('v1')).toBeNull();
    expect(contractMajor('')).toBeNull();
  });

  it('能力兼容时无失败', () => {
    expect(
      checkCapabilities(
        { contractVersion: CRAWLKIT_CONTRACT_VERSION, acquisitionModes: ['HTTP'], status: 'OK' },
        'corr-1',
      ),
    ).toBeNull();
  });

  it('major 不兼容 → CONTRACT_MISMATCH（不降级使用）', () => {
    const f = checkCapabilities(
      { contractVersion: '2.0.0', acquisitionModes: ['HTTP'], status: 'OK' },
      'corr-1',
    );
    expect(f?.code).toBe('CONTRACT_MISMATCH');
    expect(f?.retryable).toBe(false);
    expect(f?.correlationId).toBe('corr-1');
  });

  it('未声明任何采集模式 → CONTRACT_MISMATCH', () => {
    expect(
      checkCapabilities({ contractVersion: '1.0.0', acquisitionModes: [], status: 'OK' }, 'corr-1')?.code,
    ).toBe('CONTRACT_MISMATCH');
  });

  it('provider 自报 UNAVAILABLE → UNAVAILABLE（可重试）', () => {
    const f = checkCapabilities(
      { contractVersion: '1.0.0', acquisitionModes: ['HTTP'], status: 'UNAVAILABLE' },
      'corr-1',
    );
    expect(f?.code).toBe('UNAVAILABLE');
    expect(f?.retryable).toBe(true);
  });
});

describe('证据可用性判定（本项目侧，不看 provider 的乐观自报）', () => {
  const base = {
    status: 'SUCCESS' as const,
    rawHash: 'a'.repeat(64),
    rawRef: 'blob://x',
    document: null,
    contentType: 'text/html',
  };

  it('哈希 + 引用 + content type 齐备即可用', () => {
    expect(evidenceUnusableReason(base)).toBeNull();
  });

  it('只有 document（无 rawRef）也可用：抽取正文可复核', () => {
    expect(
      evidenceUnusableReason({
        ...base,
        rawRef: null,
        document: { title: null, text: 'body', publishedAt: null, canonicalUrl: null },
      }),
    ).toBeNull();
  });

  it('缺内容哈希 → 拒绝（无法与台账对齐、无法判重）', () => {
    expect(evidenceUnusableReason({ ...base, rawHash: '' })).toMatch(/内容哈希/);
  });

  it('既无 rawRef 也无 document → 拒绝（原始证据不可寻址）', () => {
    expect(evidenceUnusableReason({ ...base, rawRef: null })).toMatch(/不可寻址/);
  });

  it('缺 content type → 拒绝', () => {
    expect(evidenceUnusableReason({ ...base, contentType: ' ' })).toMatch(/content type/);
  });

  it('FAILED 结果不适用证据完整性判定（失败详情由 CK-06 结构化承载）', () => {
    expect(evidenceUnusableReason({ ...base, status: 'FAILED', rawHash: '', contentType: '' })).toBeNull();
  });
});
