/**
 * 术语草稿与审批状态机。
 *
 * 状态图（有向、终态封闭）：
 *   DRAFT → PENDING_REVIEW → APPROVED
 *                          ↘ REJECTED
 *
 * DRAFT 不能直接 APPROVED；APPROVED / REJECTED 是终态。
 * 被打回的词条以新草稿重新提出，而不是复活旧草稿 —— 审批链保持单向，
 * 每一份草稿都是一段不可改写的工作流记录。
 */

export type DraftStatus = 'DRAFT' | 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED';

export interface TermDraft {
  readonly id: string;
  readonly zh: string;
  readonly my: string;
  readonly en?: string;
  readonly tags: readonly string[];
  /** 权威出处，必填 —— codex 晋升三条件之一。 */
  readonly source: string;
  readonly status: DraftStatus;
  readonly proposedBy: string;
  /** 审批人与审批时间成对出现：没有这两个字段的「批准」不算批准。 */
  readonly reviewedBy: string | null;
  readonly reviewedAt: Date | null;
  readonly createdAt: Date;
}

/** 提出草稿所需的内容字段；id/status/审批痕迹由 ApprovalQueue 管理。 */
export interface TermDraftInput {
  readonly zh: string;
  readonly my: string;
  readonly en?: string;
  readonly tags: readonly string[];
  readonly source: string;
  readonly proposedBy: string;
}

export class IllegalTransitionError extends Error {
  constructor(
    readonly from: DraftStatus,
    readonly to: DraftStatus,
  ) {
    super(`术语草稿状态迁移非法：${from} → ${to}`);
    this.name = 'IllegalTransitionError';
  }
}

/** 合法迁移表 —— 状态机的唯一事实来源，UI 与写路径共用。 */
const ALLOWED_TRANSITIONS: Readonly<Record<DraftStatus, readonly DraftStatus[]>> = {
  DRAFT: ['PENDING_REVIEW'],
  PENDING_REVIEW: ['APPROVED', 'REJECTED'],
  APPROVED: [],
  REJECTED: [],
};

export function assertTransition(from: DraftStatus, to: DraftStatus): void {
  if (!ALLOWED_TRANSITIONS[from].includes(to)) {
    throw new IllegalTransitionError(from, to);
  }
}

/** 某状态的合法后继 —— 员工确认界面据此渲染可用操作。 */
export function nextStatuses(from: DraftStatus): readonly DraftStatus[] {
  return ALLOWED_TRANSITIONS[from];
}

/**
 * 纯函数迁移：校验合法性后返回新对象，不改原草稿。
 * 审批迁移（APPROVED / REJECTED）在类型层强制携带 reviewedBy。
 */
export function transitionDraft(draft: TermDraft, to: 'PENDING_REVIEW', at: Date): TermDraft;
export function transitionDraft(
  draft: TermDraft,
  to: 'APPROVED' | 'REJECTED',
  at: Date,
  reviewedBy: string,
): TermDraft;
export function transitionDraft(
  draft: TermDraft,
  to: DraftStatus,
  at: Date,
  reviewedBy?: string,
): TermDraft {
  assertTransition(draft.status, to);
  if (to === 'PENDING_REVIEW') {
    return { ...draft, status: to };
  }
  return { ...draft, status: to, reviewedBy: reviewedBy ?? null, reviewedAt: at };
}
