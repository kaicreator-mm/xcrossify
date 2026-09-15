/**
 * 模块 6 — 对外翻译界面与编排
 *
 * 执行在公共翻译服务，本模块负责：场景选择、调用编排、分段标注呈现、
 * 高风险转人工队列、用户修正采集、请求埋点（术语词频回流的数据来源）。
 *
 * 分段标注呈现规则（详见 badge.ts）：
 *   TERM_EXACT / PATTERN_FILL / DOCUMENT_FILL -> VERIFIED，绿色底
 *   PROTECTED_PASSTHROUGH                     -> LOCKED，锁定标记
 *   MT_GENERATED                              -> UNVERIFIED，灰色底
 *
 * 逐段标注比整体免责声明有效得多。
 */

export { badgeFor, type SegmentBadge } from './badge.js';
export { SceneSelector } from './scene-selector.js';
export {
  TranslationOrchestrator,
  UnknownSceneError,
  type AnnotatedSegment,
  type OrchestrateOutcome,
} from './orchestrator.js';
export { HumanReviewQueue, type ReviewItem } from './human-review-queue.js';
export {
  CorrectionCollector,
  CORRECTION_USER_THRESHOLD,
  type CorrectionInput,
  type UserCorrection,
} from './correction-collector.js';
