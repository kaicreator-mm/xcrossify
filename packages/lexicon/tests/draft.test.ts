import { describe, expect, it } from 'vitest';
import {
  IllegalTransitionError,
  assertTransition,
  nextStatuses,
  transitionDraft,
  type TermDraft,
} from '../src/index.js';

function draftOf(status: TermDraft['status']): TermDraft {
  return {
    id: 'd1',
    zh: '黑芝麻',
    my: 'နှမ်းနက်',
    tags: ['category.agri'],
    source: '缅甸商务部商品名录 2026',
    status,
    proposedBy: 'staff-a',
    reviewedBy: null,
    reviewedAt: null,
    createdAt: new Date('2026-08-01T00:00:00Z'),
  };
}

describe('术语草稿状态机', () => {
  it('合法迁移：DRAFT → PENDING_REVIEW → APPROVED / REJECTED', () => {
    expect(() => assertTransition('DRAFT', 'PENDING_REVIEW')).not.toThrow();
    expect(() => assertTransition('PENDING_REVIEW', 'APPROVED')).not.toThrow();
    expect(() => assertTransition('PENDING_REVIEW', 'REJECTED')).not.toThrow();
  });

  it('DRAFT 不能直接 APPROVED', () => {
    expect(() => assertTransition('DRAFT', 'APPROVED')).toThrow(IllegalTransitionError);
    expect(() => transitionDraft(draftOf('DRAFT'), 'APPROVED', new Date(), 'boss')).toThrow(
      IllegalTransitionError,
    );
  });

  it('DRAFT 不能直接 REJECTED', () => {
    expect(() => assertTransition('DRAFT', 'REJECTED')).toThrow(IllegalTransitionError);
  });

  it('终态封闭：APPROVED / REJECTED 不得再迁移', () => {
    expect(() => assertTransition('APPROVED', 'PENDING_REVIEW')).toThrow(IllegalTransitionError);
    expect(() => assertTransition('APPROVED', 'DRAFT')).toThrow(IllegalTransitionError);
    expect(() => assertTransition('REJECTED', 'DRAFT')).toThrow(IllegalTransitionError);
    expect(() => assertTransition('REJECTED', 'PENDING_REVIEW')).toThrow(IllegalTransitionError);
    expect(nextStatuses('APPROVED')).toEqual([]);
    expect(nextStatuses('REJECTED')).toEqual([]);
  });

  it('自迁移同样非法（PENDING_REVIEW → PENDING_REVIEW 不是无操作）', () => {
    expect(() => assertTransition('DRAFT', 'DRAFT')).toThrow(IllegalTransitionError);
    expect(() => assertTransition('PENDING_REVIEW', 'PENDING_REVIEW')).toThrow(
      IllegalTransitionError,
    );
  });

  it('迁移是纯函数：原草稿不被改动，审批痕迹成对写入', () => {
    const d = draftOf('PENDING_REVIEW');
    const at = new Date('2026-08-09T08:00:00Z');
    const approved = transitionDraft(d, 'APPROVED', at, 'reviewer-mg');
    expect(approved.status).toBe('APPROVED');
    expect(approved.reviewedBy).toBe('reviewer-mg');
    expect(approved.reviewedAt).toBe(at);
    // 原对象冻结在工作流语义上：状态与审批痕迹都未变
    expect(d.status).toBe('PENDING_REVIEW');
    expect(d.reviewedBy).toBeNull();
    expect(d.reviewedAt).toBeNull();
  });
});
