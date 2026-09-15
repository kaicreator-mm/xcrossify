/**
 * HumanReviewQueue — 高风险与低覆盖率译文的待审队列（内存实现）。
 *
 * 触发人工复核的译文不直接交付用户（SPEC §8），先进本队列。
 * 队列条目同时携带分段内容与覆盖率 —— 复核界面需要逐段标注渲染，
 * 不能要求复核员重新发起一次翻译请求。
 */

import type { Coverage, Scene, Segment, TranslateRequest } from '@xcrossify/translation-client';

export interface ReviewItem {
  readonly id: string;
  /** 触发复核的原因：HIGH_RISK_SCENE / LOW_COVERAGE / SERVICE_FLAGGED / UNKNOWN_SCENE / …… */
  readonly reviewReason: string;
  readonly scene: Scene;
  readonly request: TranslateRequest;
  readonly segments: readonly Segment[];
  readonly coverage: Coverage;
  readonly enqueuedAt: Date;
  readonly resolved: boolean;
  readonly resolvedAt: Date | null;
  readonly resolution: string | null;
}

export class HumanReviewQueue {
  private readonly items: ReviewItem[] = [];
  private seq = 0;

  /** 入队，返回生成的复核单 ID。 */
  enqueue(input: {
    reviewReason: string;
    scene: Scene;
    request: TranslateRequest;
    segments: readonly Segment[];
    coverage: Coverage;
    at?: Date;
  }): string {
    this.seq += 1;
    const id = `review-${this.seq}`;
    this.items.push({
      id,
      reviewReason: input.reviewReason,
      scene: input.scene,
      request: input.request,
      segments: input.segments,
      coverage: input.coverage,
      enqueuedAt: input.at ?? new Date(),
      resolved: false,
      resolvedAt: null,
      resolution: null,
    });
    return id;
  }

  /** 取走队首的待审项（FIFO，已解决的跳过）。无待审返回 null。 */
  dequeue(): ReviewItem | null {
    return this.items.find((i) => !i.resolved) ?? null;
  }

  /** 只读查看队首，不移除。 */
  peek(): ReviewItem | null {
    return this.dequeue();
  }

  /** 待审数量。 */
  pendingCount(): number {
    return this.items.filter((i) => !i.resolved).length;
  }

  /** 全部待审项（按入队顺序）。 */
  pending(): readonly ReviewItem[] {
    return this.items.filter((i) => !i.resolved);
  }

  /**
   * 标记已复核。resolution 记录复核结论（如「复核通过」「已人工改译」）。
   * 不删除条目 —— 复核记录是审计依据；未知 ID 返回 false。
   */
  markResolved(id: string, resolution: string, at?: Date): boolean {
    const item = this.items.find((i) => i.id === id);
    if (!item) return false;
    const idx = this.items.indexOf(item);
    this.items[idx] = {
      ...item,
      resolved: true,
      resolvedAt: at ?? new Date(),
      resolution,
    };
    return true;
  }

  /** 按 ID 查看条目（含已解决）。 */
  get(id: string): ReviewItem | null {
    return this.items.find((i) => i.id === id) ?? null;
  }
}
