import { describe, expect, it } from 'vitest';
import {
  MockTranslationService,
  TranslationRejectedError,
  verifyIntegrity,
  type TranslateRequest,
  type TranslateResponse,
} from '../src/index.js';

const BASE_REQ: TranslateRequest = {
  text: '交货期 30 天，报价 8500 缅币',
  sceneId: 'market-inquiry',
  sourceLang: 'zh',
  targetLang: 'my',
  clientRef: 'vi-1',
};

function baseResponse(overrides: Partial<TranslateResponse> = {}): TranslateResponse {
  return {
    requestId: 'r',
    clientRef: 'vi-1',
    segments: [
      { source: '交货期', target: 'ပေးပို့ချိန်', origin: 'TERM_EXACT', termId: 'T0003' },
      { source: ' 30 天，报价 ', target: ' 30 天，报价 ', origin: 'MT_GENERATED' },
      { source: '8500 缅币', target: '8500 缅币', origin: 'PROTECTED_PASSTHROUGH', protectedType: 'CURRENCY' },
    ],
    coverage: {
      totalChars: 16,
      termHitChars: 3,
      patternHitChars: 0,
      protectedChars: 7,
      generatedChars: 6,
      hitRate: 0.625,
    },
    validation: { placeholderIntact: true, numbersIntact: true },
    reviewRequired: false,
    misses: [],
    ...overrides,
  };
}

describe('verifyIntegrity — 本项目侧独立重算（铁律 6）', () => {
  it('占位符残留在译文中即拒绝，与服务方自报无关', () => {
    const res = baseResponse({
      segments: [
        { source: '交货期', target: '⟦T0003⟧', origin: 'TERM_EXACT', termId: 'T0003' },
        { source: ' 30 天，报价 ', target: ' 30 天，报价 ', origin: 'MT_GENERATED' },
        { source: '8500 缅币', target: '8500 缅币', origin: 'PROTECTED_PASSTHROUGH' },
      ],
      validation: { placeholderIntact: true, numbersIntact: true }, // 服务方声称一切正常
    });
    expect(() => verifyIntegrity(BASE_REQ, res)).toThrow(TranslationRejectedError);
  });

  it('PROTECTED_PASSTHROUGH 段 target 与 source 不一致即拒绝', () => {
    const res = baseResponse({
      segments: [
        { source: '交货期', target: 'ပေးပို့ချိန်', origin: 'TERM_EXACT', termId: 'T0003' },
        { source: ' 30 天，报价 ', target: ' 30 天，报价 ', origin: 'MT_GENERATED' },
        { source: '8500 缅币', target: '8600 缅币', origin: 'PROTECTED_PASSTHROUGH' }, // 被改写
      ],
    });
    expect(() => verifyIntegrity(BASE_REQ, res)).toThrow(/受保护实体被改写/);
  });

  it('译文数字与原文多重集不一致即拒绝（服务方漏报场景）', () => {
    const res = baseResponse({
      segments: [
        { source: '交货期', target: 'ပေးပို့ချိန်', origin: 'TERM_EXACT', termId: 'T0003' },
        { source: ' 30 天，报价 ', target: ' 13 天，报价 ', origin: 'MT_GENERATED' }, // 30→13
        { source: '8500 缅币', target: '8500 缅币', origin: 'PROTECTED_PASSTHROUGH' },
      ],
      validation: { placeholderIntact: true, numbersIntact: true }, // 服务方漏报
    });
    expect(() => verifyIntegrity(BASE_REQ, res)).toThrow(/数字保真重算失败/);
  });

  it('完整一致的响应正常通过', () => {
    expect(() => verifyIntegrity(BASE_REQ, baseResponse())).not.toThrow();
  });

  it('随行受保护值在译文中丢失即拒绝（不依赖服务方自报的保护协议）', () => {
    const req: TranslateRequest = {
      ...BASE_REQ,
      protectedValues: [
        { id: 'pv-1', value: '8500 缅币', type: 'CURRENCY' },
        { id: 'pv-2', value: '30', type: 'NUMBER' },
      ],
    };
    const res = baseResponse({
      // 数字保真通过（30 还在），但受保护值 8500 缅币 被整体丢掉 —— 只查数字多重集抓不到
      segments: [
        { source: '交货期', target: 'ပေးပို့ချိန်', origin: 'TERM_EXACT', termId: 'T0003' },
        { source: ' 30 天，报价 ', target: ' 30 天，报价 ', origin: 'MT_GENERATED' },
      ],
    });
    expect(() => verifyIntegrity(req, res)).toThrow(/受保护值被改写或丢失/);
  });

  it('随行受保护值逐字节保真时通过', () => {
    const req: TranslateRequest = {
      ...BASE_REQ,
      protectedValues: [{ id: 'pv-1', value: '8500 缅币', type: 'CURRENCY' }],
    };
    expect(() => verifyIntegrity(req, baseResponse())).not.toThrow();
  });
});

describe('MockTranslationService — 故障注入与回流维度', () => {
  it('reportNumbersIntact=false 时模拟服务方漏报，verifyIntegrity 仍能兜住', async () => {
    const svc = new MockTranslationService();
    svc.reportNumbersIntact = false;
    // mock 自身的翻译路径不改写数字，构造一个含数字的 plain 文本
    const req: TranslateRequest = {
      text: '大约 30 天左右',
      sceneId: 'market-inquiry',
      sourceLang: 'zh',
      targetLang: 'my',
      clientRef: 'vi-2',
    };
    const res = await svc.translate(req);
    // 服务方自报 numbersIntact=true（漏报），但译文实际数字一致 —— 重算不抛
    expect(res.validation.numbersIntact).toBe(true);
    expect(() => verifyIntegrity(req, res)).not.toThrow();
  });

  it('missStats 按时间窗口与场景过滤', async () => {
    const svc = new MockTranslationService();
    await svc.translate({
      text: '请问明天能发货吗',
      sceneId: 'market-inquiry',
      sourceLang: 'zh',
      targetLang: 'my',
      clientRef: 'vi-3',
    });
    const all = await svc.missStats();
    expect(all.length).toBeGreaterThan(0);
    expect(all[0]?.scenes).toContain('market-inquiry');

    const future = await svc.missStats({
      from: new Date(Date.now() + 60_000),
      to: new Date(Date.now() + 120_000),
    });
    expect(future).toHaveLength(0);

    const wrongScene = await svc.missStats({
      from: new Date(Date.now() - 60_000),
      to: new Date(Date.now() + 60_000),
      sceneId: 'contract-review',
    });
    expect(wrongScene).toHaveLength(0);
  });
});
