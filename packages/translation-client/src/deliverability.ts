/**
 * 交付闸门 —— 本项目侧的交付决策（不外包给 YISHU）。
 *
 * 区分（L2 §6）：
 *   「提供方说这段译文存在」 ≠ 「这段译文可以交给用户」
 *
 * 关键区别：assertDeliverable 属于消费方策略，不属于适配器传输层；
 * client.ts 只做形状翻译与失败归一化，不做交付判断。
 */

import type { Scene, TranslateResponse } from './contract.js';
import { TranslationRejectedError } from './integrity.js';

/** 覆盖率低于此值触发人工复核。可配置。 */
export const DEFAULT_HIT_RATE_THRESHOLD = 0.5;

/**
 * 交付前闸门。即便 YISHU 返回 reviewRequired=false，
 * 本项目仍独立判定一次 —— 不把安全性外包出去。
 */
export function assertDeliverable(
  res: TranslateResponse,
  scene: Scene,
  threshold: number = DEFAULT_HIT_RATE_THRESHOLD,
): { deliverable: boolean; reason?: string } {
  if (!res.validation.placeholderIntact) {
    throw new TranslationRejectedError('占位符完整性校验失败');
  }
  if (!res.validation.numbersIntact) {
    throw new TranslationRejectedError('数字保真校验失败');
  }
  if (scene.riskLevel === 'HIGH') {
    return { deliverable: false, reason: 'HIGH_RISK_SCENE' };
  }
  if (res.coverage.hitRate < threshold) {
    return { deliverable: false, reason: 'LOW_COVERAGE' };
  }
  if (res.reviewRequired) {
    return { deliverable: false, reason: res.reviewReason ?? 'SERVICE_FLAGGED' };
  }
  return { deliverable: true };
}
