/**
 * 回流消费 —— 从公共翻译服务的 missStats 生成待入库候选清单。
 *
 * missStats 是术语表建设的核心输入（SPEC §5.4）。本类只做两道工序：
 *   1. 透传时间窗与场景过滤维度（不在本地二次过滤 —— 窗口语义归服务侧，
 *      本地再滤一遍只会制造两处实现不一致的窗口）；
 *   2. 套用 k-of-n 门槛（isEligibleForReview），不达标者原样保留在
 *      skipped 里并记埋点 —— 未命中查询的原文是最有价值的需求信号，
 *      不得静默丢弃。
 */

import { NullProductAnalytics, type ProductAnalytics } from '@xcrossify/core';
import type { MissStat, TranslationService } from '@xcrossify/translation-client';
import { isEligibleForReview, type ReflowCandidate, type ReflowOrigin } from './reflow.js';

/** 过门槛的候选：携带样本原文与场景分布，供员工确认界面直接渲染。 */
export interface MissCandidate extends ReflowCandidate {
  readonly id: string;
  readonly frequencyKey: string;
  readonly sampleTexts: readonly string[];
  readonly scenes: readonly string[];
}

export interface MissIngestResult {
  readonly candidates: readonly MissCandidate[];
  /** 未过门槛的回流条目 —— 保持可见，供观察词频增长趋势。 */
  readonly skipped: readonly MissStat[];
}

/**
 * 回流候选的稳定 ID：同一 frequencyKey 在多次拉取间保持同一 id，
 * 员工界面不会把同一词条当成新候选反复展示。
 * FNV-1a 摘要，仅作标识，不含安全语义。
 */
export function candidateId(origin: ReflowOrigin, frequencyKey: string): string {
  const input = `${origin}${frequencyKey}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `cand-${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

export class MissIngestor {
  private readonly analytics: ProductAnalytics;

  constructor(
    private readonly service: TranslationService,
    analytics: ProductAnalytics = new NullProductAnalytics(),
  ) {
    this.analytics = analytics;
  }

  /**
   * 拉取并筛选一个窗口内的回流统计。
   * range 原样透传给公共服务，from/to 之外不做本地时间比较。
   */
  async collect(range: { from: Date; to: Date; sceneId?: string }): Promise<MissIngestResult> {
    const stats = await this.service.missStats(range);
    const candidates: MissCandidate[] = [];
    const skipped: MissStat[] = [];

    for (const stat of stats) {
      // 未命中统计天然对应 MISS_FREQUENCY 门槛；distinctUsers 不参与判定。
      const probe: ReflowCandidate = {
        text: stat.sampleTexts[0] ?? stat.frequencyKey,
        origin: 'MISS_FREQUENCY',
        occurrences: stat.count,
        distinctUsers: 0,
      };
      if (!isEligibleForReview(probe)) {
        skipped.push(stat);
        // P0-07：样本原文不进分析事件；原文仍随 MissCandidate.sampleTexts
        // 走词典复核界面（领域路径），埋点只记编码化信号。
        this.analytics.record({
          kind: 'NO_RECORD',
          subjectId: null,
          reason: 'LEXICON_MISS_BELOW_THRESHOLD',
          followUp: null,
        });
        continue;
      }
      candidates.push({
        ...probe,
        id: candidateId(probe.origin, stat.frequencyKey),
        frequencyKey: stat.frequencyKey,
        sampleTexts: stat.sampleTexts,
        scenes: stat.scenes,
      });
    }

    return { candidates, skipped };
  }
}
