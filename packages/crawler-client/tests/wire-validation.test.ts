import { describe, expect, it } from 'vitest';
import {
  parseCapabilitiesResponse,
  parseHealthResponse,
  parseResultResponse,
  parseSubmitResponse,
} from '../src/index.js';

/**
 * 运行时响应校验（P2-03 / AGENTS §7：每个新的 HTTP 边界都要运行时 schema 校验）。
 * 关键语义全部在负例里：缺字段必须失败，而不是被静默补成 null ——
 * 一旦静默补值，「原文未标注日期」与「provider 漏字段」就再也分不开了。
 */

const ISO = '2026-08-01T03:04:05.000Z';

function resultBody(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    jobId: 'job-1',
    clientRef: 'corr-1',
    sourceId: 'gov-1',
    url: 'https://example.com/gov-1',
    status: 'SUCCESS',
    fetchedAt: ISO,
    contentType: 'text/html',
    rawRef: 'blob://abc',
    rawHash: 'f'.repeat(64),
    encoding: { detected: 'unicode', confidence: 1 },
    document: { title: 't', text: 'body', publishedAt: null, canonicalUrl: 'https://example.com/gov-1' },
    items: [{ title: 't', url: 'https://example.com/gov-1/a', publishedAt: null, excerpt: null }],
    ...over,
  });
}

describe('parseSubmitResponse（CK-01）', () => {
  it('合法响应', () => {
    const r = parseSubmitResponse(JSON.stringify({ jobId: 'job-1', status: 'QUEUED' }));
    expect(r).toEqual({ ok: true, value: { jobId: 'job-1', status: 'QUEUED' } });
  });

  it('缺 jobId / 未知 status 一律失败', () => {
    expect(parseSubmitResponse(JSON.stringify({ status: 'QUEUED' })).ok).toBe(false);
    expect(parseSubmitResponse(JSON.stringify({ jobId: 'job-1', status: 'WEIRD' })).ok).toBe(false);
  });

  it('空响应体失败（不是合法 JSON 对象）', () => {
    expect(parseSubmitResponse('').ok).toBe(false);
  });
});

describe('parseResultResponse（CK-02 / CK-03）', () => {
  it('QUEUED / RUNNING 归一为 null —— 暂无结果不是失败', () => {
    expect(parseResultResponse(JSON.stringify({ jobId: 'j', status: 'RUNNING' }))).toEqual({
      ok: true,
      value: null,
    });
  });

  it('SUCCESS 结果完整归一化，publishedAt 为 null 时保持 null（禁止推断）', () => {
    const r = parseResultResponse(resultBody());
    if (!r.ok) throw new Error(`不应失败：${r.issues.join('；')}`);
    expect(r.value?.status).toBe('SUCCESS');
    expect(r.value?.fetchedAt).toBeInstanceOf(Date);
    expect(r.value?.items[0]?.publishedAt).toBeNull();
    expect(r.value?.document?.publishedAt).toBeNull();
    expect(r.value?.encoding).toEqual({ detected: 'unicode', confidence: 1 });
  });

  it('item 缺 publishedAt 字段 → 契约不符（不得与「原文未标注」混同）', () => {
    const r = parseResultResponse(
      resultBody({ items: [{ title: 't', url: 'https://x', excerpt: null }] }),
    );
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.issues.join('；')).toContain('publishedAt');
  });

  it('document 缺 publishedAt 字段 → 契约不符', () => {
    const r = parseResultResponse(resultBody({ document: { title: 't', text: 'b' } }));
    expect(r.ok).toBe(false);
  });

  it('FAILED 未带结构化 error → 契约不符（CK-06 不许把失败藏在通用 FAILED 后）', () => {
    const r = parseResultResponse(resultBody({ status: 'FAILED' }));
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('unreachable');
    expect(r.issues.join('；')).toContain('error');
  });

  it('FAILED 带 CK-06 错误码 → 归一化并保留 provider 原始码', () => {
    const r = parseResultResponse(
      resultBody({
        status: 'FAILED',
        rawHash: '',
        contentType: '',
        document: null,
        error: { code: 'CAPTCHA_OR_HUMAN_REQUIRED', message: '需要人工验证' },
      }),
    );
    if (!r.ok) throw new Error(`不应失败：${r.issues.join('；')}`);
    expect(r.value?.error?.code).toBe('INVALID_REQUEST');
    expect(r.value?.error?.providerCode).toBe('CAPTCHA_OR_HUMAN_REQUIRED');
  });

  it('fetchedAt 不带时区 → 契约不符', () => {
    expect(parseResultResponse(resultBody({ fetchedAt: '2026-08-01T03:04:05' })).ok).toBe(false);
  });

  it('非法编码枚举 → 契约不符', () => {
    expect(parseResultResponse(resultBody({ encoding: { detected: 'gbk' } })).ok).toBe(false);
  });

  it('非 JSON 响应体 → 契约不符', () => {
    expect(parseResultResponse('<html>502</html>').ok).toBe(false);
  });

  it('未知 status → 契约不符', () => {
    expect(parseResultResponse(resultBody({ status: 'PARTIAL' })).ok).toBe(false);
  });
});

describe('parseHealthResponse（CK-04）', () => {
  it('数组与 { sources: [...] } 两种形状都接受', () => {
    const row = { sourceId: 's1', successRate: 0.5, consecutiveFail: 2, lastSuccessAt: ISO };
    expect(parseHealthResponse(JSON.stringify([row])).ok).toBe(true);
    expect(parseHealthResponse(JSON.stringify({ sources: [row] })).ok).toBe(true);
  });

  it('未声明 status → UNKNOWN（不推断）', () => {
    const r = parseHealthResponse(
      JSON.stringify([{ sourceId: 's1', successRate: 1, consecutiveFail: 0, lastSuccessAt: null }]),
    );
    if (!r.ok) throw new Error('不应失败');
    expect(r.value[0]?.status).toBe('UNKNOWN');
    expect(r.value[0]?.lastSuccessAt).toBeNull();
  });

  it('successRate 越界 → 契约不符', () => {
    const r = parseHealthResponse(
      JSON.stringify([{ sourceId: 's1', successRate: 2, consecutiveFail: 0, lastSuccessAt: null }]),
    );
    expect(r.ok).toBe(false);
  });
});

describe('parseCapabilitiesResponse（CK-05）', () => {
  it('合法响应', () => {
    const r = parseCapabilitiesResponse(
      JSON.stringify({ contractVersion: '1.0.0', acquisitionModes: ['HTTP'], status: 'OK' }),
    );
    expect(r).toEqual({
      ok: true,
      value: { contractVersion: '1.0.0', acquisitionModes: ['HTTP'], status: 'OK' },
    });
  });

  it('acquisitionModes 非字符串数组 → 契约不符', () => {
    expect(
      parseCapabilitiesResponse(
        JSON.stringify({ contractVersion: '1.0.0', acquisitionModes: [1] }),
      ).ok,
    ).toBe(false);
  });
});
