import { describe, expect, it } from 'vitest';
import {
  MockTranslationService,
  TranslationRejectedError,
  assertDeliverable,
  type Scene,
} from '../src/index.js';

const svc = new MockTranslationService();

async function sceneOf(id: string): Promise<Scene> {
  const s = await svc.getScene(id);
  if (!s) throw new Error(`missing scene ${id}`);
  return s;
}

describe('场景约束', () => {
  it('必须携带场景，未知场景抛错', async () => {
    await expect(
      svc.translate({
        text: '你好',
        sceneId: 'nonexistent',
        sourceLang: 'zh',
        targetLang: 'my',
        clientRef: 'r1',
      }),
    ).rejects.toThrow();
  });

  it('术语按场景范围激活', async () => {
    const res = await svc.translate({
      text: '黑芝麻报价多少',
      sceneId: 'market-inquiry',
      sourceLang: 'zh',
      targetLang: 'my',
      clientRef: 'r2',
    });
    const termIds = res.segments.filter((s) => s.origin === 'TERM_EXACT').map((s) => s.termId);
    expect(termIds).toContain('T0001'); // 黑芝麻
    expect(termIds).toContain('T0004'); // 报价
  });

  it('紧急场景不激活农产品术语', async () => {
    const res = await svc.translate({
      text: '黑芝麻',
      sceneId: 'daily-emergency',
      sourceLang: 'zh',
      targetLang: 'my',
      clientRef: 'r3',
    });
    const hasTerm = res.segments.some((s) => s.origin === 'TERM_EXACT');
    expect(hasTerm).toBe(false);
  });
});

describe('受保护实体', () => {
  it('数字与单位原样透传', async () => {
    const res = await svc.translate({
      text: '需要 500 kg 黑芝麻',
      sceneId: 'market-inquiry',
      sourceLang: 'zh',
      targetLang: 'my',
      clientRef: 'r4',
    });
    const protectedSegs = res.segments.filter((s) => s.origin === 'PROTECTED_PASSTHROUGH');
    expect(protectedSegs.length).toBeGreaterThan(0);
    for (const seg of protectedSegs) {
      expect(seg.target).toBe(seg.source);
    }
  });

  it('数字保真校验通过', async () => {
    const res = await svc.translate({
      text: '交货期 30 天，报价 8500',
      sceneId: 'market-inquiry',
      sourceLang: 'zh',
      targetLang: 'my',
      clientRef: 'r5',
    });
    expect(res.validation.numbersIntact).toBe(true);
  });
});

describe('交付闸门', () => {
  it('高风险场景不可直接交付', async () => {
    const scene = await sceneOf('contract-review');
    const res = await svc.translate({
      text: '违约金为合同总额 10%',
      sceneId: 'contract-review',
      sourceLang: 'zh',
      targetLang: 'my',
      clientRef: 'r6',
    });
    const gate = assertDeliverable(res, scene);
    expect(gate.deliverable).toBe(false);
    expect(gate.reason).toBe('HIGH_RISK_SCENE');
  });

  it('占位符校验失败则抛错而非降级返回', async () => {
    const scene = await sceneOf('market-inquiry');
    const broken = {
      requestId: 'x',
      clientRef: 'r7',
      segments: [],
      coverage: {
        totalChars: 10,
        termHitChars: 0,
        patternHitChars: 0,
        protectedChars: 0,
        generatedChars: 10,
        hitRate: 0,
      },
      validation: { placeholderIntact: false, numbersIntact: true },
      reviewRequired: false,
      misses: [],
    };
    expect(() => assertDeliverable(broken, scene)).toThrow(TranslationRejectedError);
  });

  it('低覆盖率转人工', async () => {
    const scene = await sceneOf('market-inquiry');
    const res = await svc.translate({
      text: '关于上次那件事情我们再商量商量吧最好尽快给个说法',
      sceneId: 'market-inquiry',
      sourceLang: 'zh',
      targetLang: 'my',
      clientRef: 'r8',
    });
    const gate = assertDeliverable(res, scene);
    expect(gate.deliverable).toBe(false);
    expect(gate.reason).toBe('LOW_COVERAGE');
  });
});

describe('回流统计', () => {
  it('未命中片段被记录，可用于术语表建设', async () => {
    const local = new MockTranslationService();
    await local.translate({
      text: '请问明天能发货吗',
      sceneId: 'market-inquiry',
      sourceLang: 'zh',
      targetLang: 'my',
      clientRef: 'r9',
    });
    const stats = await local.missStats();
    expect(stats.length).toBeGreaterThan(0);
    expect(stats[0]?.count).toBeGreaterThanOrEqual(1);
  });
});
