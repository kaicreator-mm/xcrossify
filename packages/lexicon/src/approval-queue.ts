/**
 * 审批队列 —— 缅甸员工确认界面的后端（内存实现）。
 *
 * 本模块只存审批工作流，不存术语本体（术语主库在公共翻译服务）。
 * 队列是草稿的唯一写入点：所有状态变化都必须经过这里，
 * 迁移合法性由 draft.ts 的状态机保证，不存在第二条写路径。
 *
 * 注意：approve 只表示「审批通过」，推送公共服务由组合根另行编排，
 * 且推送必须经 PushAuditLog 留痕。
 */

import {
  type DraftStatus,
  type TermDraft,
  type TermDraftInput,
  transitionDraft,
} from './draft.js';

export class UnknownDraftError extends Error {
  constructor(readonly draftId: string) {
    super(`未知术语草稿：${draftId}`);
    this.name = 'UnknownDraftError';
  }
}

export class MissingSourceError extends Error {
  constructor(readonly draftId: string) {
    super(`草稿 ${draftId} 缺少权威出处（source），不得提交审批`);
    this.name = 'MissingSourceError';
  }
}

export class DuplicateDraftError extends Error {
  constructor(readonly draftId: string) {
    super(`草稿 ID 重复：${draftId}`);
    this.name = 'DuplicateDraftError';
  }
}

export class MissingReviewNoteError extends Error {
  constructor() {
    super('驳回必须填写理由（reviewNote），否则提交人无法修正');
    this.name = 'MissingReviewNoteError';
  }
}

/** 驳回理由留痕 —— 审批动作本身的说明，不污染草稿内容。 */
export interface ReviewRecord {
  readonly draftId: string;
  readonly action: 'APPROVED' | 'REJECTED';
  readonly reviewedBy: string;
  readonly reviewedAt: Date;
  readonly note: string | null;
}

export class ApprovalQueue {
  private readonly drafts = new Map<string, TermDraft>();
  private readonly reviews: ReviewRecord[] = [];

  constructor(private readonly newId: () => string = () => crypto.randomUUID()) {}

  /** 提出草稿：初始状态 DRAFT，不直接进待审。 */
  propose(input: TermDraftInput): TermDraft {
    const draft: TermDraft = {
      id: this.newId(),
      zh: input.zh,
      my: input.my,
      ...(input.en !== undefined ? { en: input.en } : {}),
      tags: input.tags,
      source: input.source,
      status: 'DRAFT',
      proposedBy: input.proposedBy,
      reviewedBy: null,
      reviewedAt: null,
      createdAt: new Date(),
    };
    this.drafts.set(draft.id, draft);
    return draft;
  }

  /** 测试与迁移工具：以既定 id 落一份草稿（默认 DRAFT 状态）。 */
  register(draft: TermDraft): void {
    if (this.drafts.has(draft.id)) throw new DuplicateDraftError(draft.id);
    this.drafts.set(draft.id, draft);
  }

  get(id: string): TermDraft | undefined {
    return this.drafts.get(id);
  }

  list(status?: DraftStatus): readonly TermDraft[] {
    const all = [...this.drafts.values()];
    return status ? all.filter((d) => d.status === status) : all;
  }

  reviewHistory(): readonly ReviewRecord[] {
    return this.reviews;
  }

  /** 提交待审：DRAFT → PENDING_REVIEW。无出处不得送审。 */
  submit(id: string): TermDraft {
    const d = this.mustGet(id);
    if (d.source.trim() === '') throw new MissingSourceError(id);
    return this.apply(id, (cur) => transitionDraft(cur, 'PENDING_REVIEW', new Date()));
  }

  approve(id: string, reviewedBy: string, note?: string): TermDraft {
    return this.review(id, 'APPROVED', reviewedBy, note);
  }

  /** 驳回必须给理由 —— 否则提交人不知道要补什么。 */
  reject(id: string, reviewedBy: string, note?: string): TermDraft {
    if (note === undefined || note.trim() === '') throw new MissingReviewNoteError();
    return this.review(id, 'REJECTED', reviewedBy, note);
  }

  private review(
    id: string,
    action: 'APPROVED' | 'REJECTED',
    reviewedBy: string,
    note?: string,
  ): TermDraft {
    const at = new Date();
    const updated = this.apply(id, (cur) => transitionDraft(cur, action, at, reviewedBy));
    this.reviews.push({
      draftId: id,
      action,
      reviewedBy,
      reviewedAt: at,
      note: note ?? null,
    });
    return updated;
  }

  private apply(id: string, fn: (d: TermDraft) => TermDraft): TermDraft {
    const updated = fn(this.mustGet(id));
    this.drafts.set(id, updated);
    return updated;
  }

  private mustGet(id: string): TermDraft {
    const d = this.drafts.get(id);
    if (!d) throw new UnknownDraftError(id);
    return d;
  }
}
