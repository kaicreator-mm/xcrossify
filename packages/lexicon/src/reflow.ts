/**
 * 回流候选的入库门槛（k-of-n 原则）。
 *
 * 用户修正不可直接入库：单一用户反馈不能直接改变事实。
 *   - 未命中词频：出现 ≥ 3 次进入候选队列
 *   - 用户修正：≥ 3 个不同用户独立提出同一修正
 *   - 员工现场校正：员工确认即可（但送审时仍需填写出处）
 */

export type ReflowOrigin = 'MISS_FREQUENCY' | 'USER_CORRECTION' | 'STAFF_FIELD';

export interface ReflowCandidate {
  readonly text: string;
  readonly origin: ReflowOrigin;
  readonly occurrences: number;
  readonly distinctUsers: number;
}

export function isEligibleForReview(c: ReflowCandidate): boolean {
  switch (c.origin) {
    case 'MISS_FREQUENCY':
      return c.occurrences >= 3;
    case 'USER_CORRECTION':
      return c.distinctUsers >= 3;
    case 'STAFF_FIELD':
      return true;
  }
}
