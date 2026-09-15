/**
 * 分段标注呈现规则（SPEC-translation-service §7）。
 *
 * 译文必须逐段可视化其可信度：
 *   TERM_EXACT / PATTERN_FILL / DOCUMENT_FILL -> VERIFIED，绿色底，可放心使用
 *   PROTECTED_PASSTHROUGH                     -> LOCKED，锁定标记，原样透传
 *   MT_GENERATED（以及任何未来新增 origin）   -> UNVERIFIED，灰色底，未经校验
 *
 * 逐段标注比整体免责声明有效得多 —— 用户会本能地对灰色部分多看一眼。
 *
 * 该规则是前端的唯一判据：呈现层不得自行对 origin 做二次解释。
 */

export type SegmentBadge = 'VERIFIED' | 'LOCKED' | 'UNVERIFIED';

export function badgeFor(origin: string): SegmentBadge {
  switch (origin) {
    case 'TERM_EXACT':
    case 'PATTERN_FILL':
    case 'DOCUMENT_FILL':
      return 'VERIFIED';
    case 'PROTECTED_PASSTHROUGH':
      return 'LOCKED';
    default:
      return 'UNVERIFIED';
  }
}
