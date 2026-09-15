/**
 * P2-02 / P2-03 — ProviderFailure → HTTP 语义映射测试。
 *
 * 覆盖三条线：
 *   1. 映射表全表驱动（九类 × 两个提供方形状）：
 *      - YISHU 形状：ProviderFailureError（failure.kind，retryAfterSeconds）；
 *      - CrawlKit 形状：ProviderCallFailure / ProviderResult（failure.code，retryAfterMs）。
 *   2. 全链路（app.fetch）：真实形状的失败经 onError 出口成为确定性 HTTP 响应 ——
 *      机器可读 error kind + correlationId，无堆栈；RATE_LIMITED 附 Retry-After。
 *   3. 窄适配边界：普通 Error 不是提供方失败（交回 500 出口），
 *      词表外类别落 CONTRACT_MISMATCH（不猜语义）。
 */
import { describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import type { TranslationService } from '@xcrossify/translation-client';
import { MockTranslationService, ProviderFailureError } from '@xcrossify/translation-client';
import { ProviderCallFailure, failure as crawlKitFailure } from '@xcrossify/crawler-client';
import {
  PROVIDER_ERROR_KINDS,
  PROVIDER_HTTP_STATUS,
  asProviderFailure,
  providerFailureOfResult,
  type ProviderErrorKind,
} from '../src/provider-errors.js';
import { compose, createApp, type Composition } from '../src/index.js';

// ---------------------------------------------------------------------------
// harness：抛指定 kind 的真实形状失败，经 app.fetch 走全链路
// ---------------------------------------------------------------------------

/** 抛出指定 kind 之 ProviderFailureError 的服务方（场景发现保持真实 Mock 可用）。 */
function failingTranslation(kind: ProviderErrorKind, correlationId = 'corr-test'): TranslationService {
  const real = new MockTranslationService();
  return {
    translate: () => {
      throw new ProviderFailureError({
        provider: 'YISHU',
        kind,
        message: `提供方失败 ${kind}（映射表用例）`,
        correlationId,
        attempts: 1,
        retryable: kind === 'UNAVAILABLE' || kind === 'TIMEOUT' || kind === 'RATE_LIMITED',
        ...(kind === 'RATE_LIMITED' ? { retryAfterSeconds: 7 } : {}),
      });
    },
    getScene: (id) => real.getScene(id),
    listScenes: () => real.listScenes(),
    missStats: (range) => real.missStats(range),
  };
}

function harnessWith(translation: TranslationService): Hono {
  const comp: Composition = { ...compose({ NODE_ENV: 'test' }), translation };
  return createApp(comp);
}

const BASE = 'http://api.test';

function postTranslate(app: Hono): Promise<Response> {
  return app.fetch(
    new Request(`${BASE}/api/translate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: '黑芝麻报价8500缅币',
        sceneId: 'market-inquiry',
        sourceLang: 'zh',
        targetLang: 'my',
        clientRef: 'provider-failure-test',
      }),
    }),
  );
}

// ---------------------------------------------------------------------------
// 映射表：全表驱动经 app.fetch（P2-02/P2-03 登记的映射逐行验证）
// ---------------------------------------------------------------------------

describe('ProviderFailure → HTTP 状态映射表（全表驱动，经 app.fetch 全链路）', () => {
  for (const kind of PROVIDER_ERROR_KINDS) {
    it(`${kind} → ${PROVIDER_HTTP_STATUS[kind]}`, async () => {
      const res = await postTranslate(harnessWith(failingTranslation(kind)));
      expect(res.status).toBe(PROVIDER_HTTP_STATUS[kind]);

      const body = (await res.json()) as {
        error?: string;
        provider?: string;
        kind?: string;
        correlationId?: string;
        retryable?: boolean;
        message?: string;
        stack?: string;
      };
      expect(body.error).toBe('PROVIDER_FAILURE');
      expect(body.provider).toBe('YISHU');
      expect(body.kind).toBe(kind);
      expect(body.correlationId).toBe('corr-test');
      expect(typeof body.message).toBe('string');
      // 不泄漏内部堆栈：响应体没有 stack 字段，消息也不含堆栈帧。
      expect(body.stack).toBeUndefined();
      expect(body.message).not.toMatch(/at .+:\d+:\d+/);
    });
  }

  it('RATE_LIMITED 且提供方给了回退时间 → 附 Retry-After 响应头（秒）', async () => {
    const res = await postTranslate(harnessWith(failingTranslation('RATE_LIMITED')));
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('7');
  });

  it('非限流类别不携带 Retry-After', async () => {
    const res = await postTranslate(harnessWith(failingTranslation('TIMEOUT')));
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 窄适配：两个提供方的失败形状差异在 api 层抹平（运行时判别，不用 cast）
// ---------------------------------------------------------------------------

describe('两个适配器失败形状的差异在 api 层窄适配', () => {
  it('YISHU ProviderFailureError（failure.kind / retryAfterSeconds）→ 窄形状', () => {
    const mapped = asProviderFailure(
      new ProviderFailureError({
        provider: 'YISHU',
        kind: 'TIMEOUT',
        message: 'YISHU 提供方失败 TIMEOUT',
        correlationId: 'y-1',
        attempts: 3,
        retryable: true,
      }),
    );
    expect(mapped).toEqual({
      provider: 'YISHU',
      kind: 'TIMEOUT',
      message: 'YISHU 提供方失败 TIMEOUT',
      correlationId: 'y-1',
      retryable: true,
    });
  });

  it('CrawlKit ProviderCallFailure（failure.code / retryAfterMs→秒，向上取整）→ 窄形状', () => {
    const mapped = asProviderFailure(
      new ProviderCallFailure(
        crawlKitFailure({
          code: 'RATE_LIMITED',
          message: 'CrawlKit 被限流',
          correlationId: 'c-1',
          retryAfterMs: 7_500,
          providerCode: 'RATE_LIMITED',
        }),
      ),
    );
    expect(mapped).toEqual({
      provider: 'CRAWLKIT',
      kind: 'RATE_LIMITED',
      message: 'CrawlKit 被限流',
      correlationId: 'c-1',
      retryable: true,
      retryAfterSeconds: 8,
    });
  });

  it('CrawlKit 端口返回式失败（ProviderResult）→ providerFailureOfResult；成功 → null', () => {
    const failed = providerFailureOfResult({
      ok: false as const,
      error: crawlKitFailure({
        code: 'STALE_OR_INSUFFICIENT',
        message: '证据不足',
        correlationId: 'c-2',
      }),
    });
    expect(failed).toMatchObject({ provider: 'CRAWLKIT', kind: 'STALE_OR_INSUFFICIENT' });
    expect(failed?.retryAfterSeconds).toBeUndefined();

    expect(providerFailureOfResult({ ok: true as const, value: 1, correlationId: 'c-3' })).toBeNull();
  });

  it('九类在两个提供方言表下都映射到同一 HTTP 状态（双通道一致性）', () => {
    for (const kind of PROVIDER_ERROR_KINDS) {
      const viaYishu = asProviderFailure(
        new ProviderFailureError({
          provider: 'YISHU',
          kind,
          message: 'm',
          correlationId: 'c',
          attempts: 1,
          retryable: false,
        }),
      );
      const viaCrawlKit = providerFailureOfResult({
        ok: false as const,
        error: crawlKitFailure({ code: kind, message: 'm', correlationId: 'c' }),
      });
      expect(viaYishu).not.toBeNull();
      expect(viaCrawlKit).not.toBeNull();
      if (viaYishu !== null && viaCrawlKit !== null) {
        expect(viaYishu.kind).toBe(kind);
        expect(viaCrawlKit.kind).toBe(kind);
        expect(PROVIDER_HTTP_STATUS[viaYishu.kind]).toBe(PROVIDER_HTTP_STATUS[kind]);
      }
    }
  });

  it('普通 Error / 非错误值不是提供方失败 → null（交回 500 INTERNAL_ERROR 出口）', () => {
    expect(asProviderFailure(new Error('boom'))).toBeNull();
    expect(asProviderFailure(undefined)).toBeNull();
    expect(asProviderFailure('RATE_LIMITED')).toBeNull();
  });
});
