import { describe, expect, it } from 'vitest';
import {
  ApprovalQueue,
  MissingReviewNoteError,
  MissingSourceError,
  UnknownDraftError,
} from '../src/index.js';

function makeQueue(): ApprovalQueue {
  return new ApprovalQueue();
}

describe('审批队列', () => {
  it('完整链路：propose → submit → approve，reviewedBy 与时间成对记录', () => {
    const q = makeQueue();
    const d = q.propose({
      zh: '提单',
      my: 'ကုန်တင်စာရွက်',
      en: 'bill of lading',
      tags: ['business.trade'],
      source: '缅甸商务部商品名录 2026',
      proposedBy: 'staff-a',
    });
    expect(d.status).toBe('DRAFT');
    expect(d.reviewedBy).toBeNull();

    const pending = q.submit(d.id);
    expect(pending.status).toBe('PENDING_REVIEW');

    const approved = q.approve(d.id, 'reviewer-mg', '与商务部名录一致');
    expect(approved.status).toBe('APPROVED');
    expect(approved.reviewedBy).toBe('reviewer-mg');
    expect(approved.reviewedAt).toBeInstanceOf(Date);

    const history = q.reviewHistory();
    expect(history).toHaveLength(1);
    expect(history[0]?.action).toBe('APPROVED');
    expect(history[0]?.note).toBe('与商务部名录一致');
  });

  it('reject 必须给理由，空理由抛错', () => {
    const q = makeQueue();
    const d = q.propose({
      zh: '交货期',
      my: 'ပေးပို့ချိန်',
      tags: ['business.trade'],
      source: '缅甸商务部商品名录 2026',
      proposedBy: 'staff-a',
    });
    q.submit(d.id);
    expect(() => q.reject(d.id, 'reviewer-mg')).toThrow(MissingReviewNoteError);
    expect(() => q.reject(d.id, 'reviewer-mg', '   ')).toThrow(MissingReviewNoteError);

    const rejected = q.reject(d.id, 'reviewer-mg', '缅译与名录不符');
    expect(rejected.status).toBe('REJECTED');
  });

  it('DRAFT 不能越级 approve：状态机经由队列同样生效', () => {
    const q = makeQueue();
    const d = q.propose({
      zh: '报价',
      my: 'ဈေးနှုန်း',
      tags: ['business.trade'],
      source: '缅甸商务部商品名录 2026',
      proposedBy: 'staff-a',
    });
    expect(() => q.approve(d.id, 'boss')).toThrow();
    expect(q.get(d.id)?.status).toBe('DRAFT'); // 失败的动作不留下半迁移状态
  });

  it('无权威出处不得送审', () => {
    const q = makeQueue();
    const d = q.propose({
      zh: '水分',
      my: 'အစိုဓာတ်',
      tags: ['quality'],
      source: '   ',
      proposedBy: 'staff-a',
    });
    expect(() => q.submit(d.id)).toThrow(MissingSourceError);
  });

  it('未知草稿 id 抛 UnknownDraftError', () => {
    const q = makeQueue();
    expect(() => q.submit('nope')).toThrow(UnknownDraftError);
    expect(() => q.approve('nope', 'x')).toThrow(UnknownDraftError);
  });

  it('list 按状态过滤，员工界面取待审列表', () => {
    const q = makeQueue();
    const a = q.propose({
      zh: '甲',
      my: 'x',
      tags: [],
      source: 's',
      proposedBy: 'p',
    });
    q.propose({ zh: '乙', my: 'y', tags: [], source: 's', proposedBy: 'p' });
    q.submit(a.id);
    expect(q.list('PENDING_REVIEW').map((d) => d.zh)).toEqual(['甲']);
    expect(q.list('DRAFT').map((d) => d.zh)).toEqual(['乙']);
    expect(q.list()).toHaveLength(2);
  });
});
