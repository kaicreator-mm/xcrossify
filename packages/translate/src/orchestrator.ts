/**
 * TranslationOrchestrator — 对外翻译的调用编排。
 *
 * 执行在公共翻译服务，本模块负责串联三道确定性关卡（铁律 6）：
 *   1. TranslationService.translate   —— 服务方自报 validation
 *   2. verifyIntegrity                —— 本项目侧独立重算，不读服务方自报
 *   3. assertDeliverable              —— 交付闸门，高危/低覆盖一律不交付
 *
 * 任何一道不过关：占位符/数字问题直接抛 TranslationRejectedError（坏数据
 * 不得进入人工队列，防止复核界面看到已被篡改的译文）；不可交付则进
 * HumanReviewQueue，向用户返回「已转人工」。
 *
 * 每次调用都记埋点（不补记就没了）。P0-07 起分两条通道：
 *   - 产品分析 TRANSLATION：场景 · 命中率 · 是否转人工（无原文、无 clientRef）；
 *   - 操作审计 TRANSLATION_REQUEST：原文 · clientRef（显式保留期、受限读取），
 *     这是术语词频回流之外、质量复核与争议追溯的受限数据来源。
 */

import {
  NullOperationalAudit,
  NullProductAnalytics,
  type OperationalAudit,
  type ProductAnalytics,
} from '@xcrossify/core';
import {
  assertDeliverable,
  verifyIntegrity,
  type Coverage,
  type TranslateRequest,
  type TranslationService,
} from '@xcrossify/translation-client';
import type { HumanReviewQueue } from './human-review-queue.js';
import type { SceneSelector } from './scene-selector.js';
import { badgeFor, type SegmentBadge } from './badge.js';

/**
 * 翻译请求审计的保留天数 —— 占位值，待隐私评审（human gate）确认。
 * 必须不超过注入 sink 的 AuditBoundary.maxRetentionDays（默认边界为 90 天）。
 */
export const TRANSLATION_AUDIT_RETENTION_DAYS = 90;

/** 交付给前端的分段：带上逐段可信度标注（SPEC §7）。 */
export interface AnnotatedSegment {
  readonly source: string;
  readonly target: string;
  readonly origin: string;
  readonly badge: SegmentBadge;
  readonly termId?: string;
  readonly patternId?: string;
}

export type OrchestrateOutcome =
  | {
      readonly kind: 'DELIVERED';
      readonly requestId: string;
      readonly clientRef: string;
      readonly sceneId: string;
      readonly segments: readonly AnnotatedSegment[];
      readonly coverage: Coverage;
    }
  | {
      /** 译文未交付，已进入人工复核队列（SPEC §8：同时是人工翻译的变现入口）。 */
      readonly kind: 'HANDED_TO_HUMAN';
      readonly reviewId: string;
      readonly reason: string;
      readonly clientRef: string;
    };

export class TranslationOrchestrator {
  constructor(
    private readonly service: TranslationService,
    private readonly scenes: SceneSelector,
    private readonly reviewQueue: HumanReviewQueue,
    private readonly analytics: ProductAnalytics = new NullProductAnalytics(),
    /** 命中率阈值，低于此值转人工；默认沿用翻译契约的 DEFAULT_HIT_RATE_THRESHOLD。 */
    private readonly hitRateThreshold?: number,
    /** 受限审计通道：翻译原文与 clientRef 只进这里（显式保留期、授权读取）。 */
    private readonly audit: OperationalAudit = new NullOperationalAudit(),
  ) {}

  /** P0-07 分流记录：聚合安全字段进产品分析；原文/clientRef 进受限审计。 */
  private recordTranslation(sceneId: string, hitRate: number, handedToHuman: boolean, req: TranslateRequest): void {
    this.analytics.record({
      kind: 'TRANSLATION',
      sceneId,
      hitRate,
      handedToHuman,
    });
    this.audit.record({
      kind: 'TRANSLATION_REQUEST',
      sceneId,
      sourceText: req.text,
      hitRate,
      handedToHuman,
      clientRef: req.clientRef,
      retentionDays: TRANSLATION_AUDIT_RETENTION_DAYS,
    });
  }

  async translate(req: TranslateRequest): Promise<OrchestrateOutcome> {
    const scene = await this.scenes.getScene(req.sceneId);
    if (!scene) {
      // 未知场景：服务方会直接报错，但本项目侧也要把这次尝试记为
      // hitRate=0 且已转人工的埋点 —— 未知场景的请求同样是需求信号。
      this.recordTranslation(req.sceneId, 0, true, req);
      throw new UnknownSceneError(req.sceneId);
    }

    const res = await this.service.translate(req);

    // 铁律 6：独立重算。即使服务方自报 numbersIntact=true，
    // 这里也可能抛 TranslationRejectedError —— 不把安全性外包出去。
    verifyIntegrity(req, res);

    const verdict = assertDeliverable(res, scene, this.hitRateThreshold);
    this.recordTranslation(scene.id, res.coverage.hitRate, !verdict.deliverable, req);

    if (!verdict.deliverable) {
      const reviewId = this.reviewQueue.enqueue({
        reviewReason: verdict.reason ?? 'UNKNOWN',
        scene,
        request: req,
        segments: res.segments,
        coverage: res.coverage,
      });
      return {
        kind: 'HANDED_TO_HUMAN',
        reviewId,
        reason: verdict.reason ?? 'UNKNOWN',
        clientRef: req.clientRef,
      };
    }

    return {
      kind: 'DELIVERED',
      requestId: res.requestId,
      clientRef: res.clientRef,
      sceneId: scene.id,
      segments: res.segments.map((s) => ({
        source: s.source,
        target: s.target,
        origin: s.origin,
        badge: badgeFor(s.origin),
        ...(s.termId ? { termId: s.termId } : {}),
        ...(s.patternId ? { patternId: s.patternId } : {}),
      })),
      coverage: res.coverage,
    };
  }
}

/** 未知场景是一等错误，调用方据此提示「请选择一个场景」，不做任何推断填充。 */
export class UnknownSceneError extends Error {
  constructor(readonly sceneId: string) {
    super(`未知翻译场景：${sceneId}`);
    this.name = 'UnknownSceneError';
  }
}
