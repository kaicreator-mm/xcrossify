import { describe, expect, it } from 'vitest';
import { MemoryProductAnalytics } from '@xcrossify/core';
import type { MissStat, TranslationService } from '@xcrossify/translation-client';
import { MissIngestor, candidateId, isEligibleForReview } from '../src/index.js';

/** 测试桩：记录 missStats 收到的入参，返回预设统计。 */
class StubTranslationService implements Pick<TranslationService, 'missStats'> {
  public lastRange: { from: Date; to: Date; sceneId?: string } | undefined;
  constructor(private readonly stats: readonly MissStat[]) {}

  missStats(range: { from: Date; to: Date; sceneId?: string }): Promise<readonly MissStat[]> {
    this.lastRange = range;
    return Promise.resolve(this.stats);
  }
}

function stat(frequencyKey: string, count: number, scenes: string[] = ['market-inquiry']): MissStat {
  return {
    frequencyKey,
    sampleTexts: [`原文样例-${frequencyKey}`],
    count,
    scenes,
  };
}

describe('k-of-n 门槛（isEligibleForReview）', () => {
  it('未命中词频：2 次不进、3 次进', () => {
    expect(
      isEligibleForReview({ text: 'x', origin: 'MISS_FREQUENCY', occurrences: 2, distinctUsers: 0 }),
    ).toBe(false);
    expect(
      isEligibleForReview({ text: 'x', origin: 'MISS_FREQUENCY', occurrences: 3, distinctUsers: 0 }),
    ).toBe(true);
  });

  it('用户修正：2 个不同用户不进、3 个进', () => {
    expect(
      isEligibleForReview({ text: 'x', origin: 'USER_CORRECTION', occurrences: 5, distinctUsers: 2 }),
    ).toBe(false);
    expect(
      isEligibleForReview({ text: 'x', origin: 'USER_CORRECTION', occurrences: 3, distinctUsers: 3 }),
    ).toBe(true);
  });

  it('员工现场校正直接进候选', () => {
    expect(
      isEligibleForReview({ text: 'x', origin: 'STAFF_FIELD', occurrences: 1, distinctUsers: 1 }),
    ).toBe(true);
  });
});

describe('MissIngestor', () => {
  const FROM = new Date('2026-08-01T00:00:00Z');
  const TO = new Date('2026-08-09T00:00:00Z');

  it('过门槛的统计生成候选，携带 sampleTexts 与 scenes', async () => {
    const stub = new StubTranslationService([
      stat('交货周期', 5, ['market-inquiry', 'contract-review']),
      stat('散货', 2),
    ]);
    const r = await new MissIngestor(stub as TranslationService).collect({ from: FROM, to: TO });

    expect(r.candidates).toHaveLength(1);
    const c = r.candidates[0]!;
    expect(c.origin).toBe('MISS_FREQUENCY');
    expect(c.occurrences).toBe(5);
    expect(c.sampleTexts).toEqual(['原文样例-交货周期']);
    expect(c.scenes).toEqual(['market-inquiry', 'contract-review']);
    expect(c.text).toBe('原文样例-交货周期');
    expect(c.id).toBe(candidateId('MISS_FREQUENCY', '交货周期'));

    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0]?.frequencyKey).toBe('散货');
  });

  it('时间窗与场景过滤维度原样透传给公共服务，本地不再二次过滤', async () => {
    const stub = new StubTranslationService([stat('到岸价', 9)]);
    await new MissIngestor(stub as TranslationService).collect({
      from: FROM,
      to: TO,
      sceneId: 'contract-review',
    });
    expect(stub.lastRange).toEqual({ from: FROM, to: TO, sceneId: 'contract-review' });
  });

  it('不过门槛的条目记入 skipped 并落编码化埋点，不静默丢弃', async () => {
    const analytics = new MemoryProductAnalytics();
    const stub = new StubTranslationService([stat('冷门词', 1)]);
    const r = await new MissIngestor(stub as TranslationService, analytics).collect({
      from: FROM,
      to: TO,
    });

    expect(r.candidates).toHaveLength(0);
    expect(r.skipped).toHaveLength(1);

    const events = analytics.byKind('NO_RECORD');
    expect(events).toHaveLength(1);
    expect(events[0]?.reason).toBe('LEXICON_MISS_BELOW_THRESHOLD');
    // P0-07 去标识：样本原文不进分析事件 —— 原文仍随 candidate/skipped 走
    // 词典复核界面（领域路径），埋点只留编码化信号。
    expect(events[0]).not.toHaveProperty('rawText');
  });

  it('候选 id 稳定：同一 frequencyKey 两次拉取得到同一 id', async () => {
    const stub = new StubTranslationService([stat('水分', 3)]);
    const ingestor = new MissIngestor(stub as TranslationService);
    const r1 = await ingestor.collect({ from: FROM, to: TO });
    const r2 = await ingestor.collect({ from: FROM, to: TO });
    expect(r1.candidates[0]?.id).toBe(r2.candidates[0]?.id);
  });
});
