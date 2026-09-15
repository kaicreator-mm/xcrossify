import { describe, expect, it } from 'vitest';
import {
  MemoryStore,
  QueryLayer,
  deriveProvenance,
  isNoRecord,
  observeFresh,
  CardConflictError,
  FutureObservationError,
  SelfSupersedeError,
  assessFreshness,
  type FactCardDraft,
  type SubjectDraft,
  type SubjectId,
} from '../src/index.js';
import { unsafeObserverId, unsafeSnapshotId } from '../src/types/unsafe-brand.js';

const OBSERVER = unsafeObserverId('staff-001');

const priceSubject: SubjectDraft = {
  kind: 'PRICE_ITEM',
  canonical: 'price:sesame.black:yangon.bayinnaung:A',
  attrs: {
    kind: 'PRICE_ITEM',
    category: 'sesame.black',
    market: 'yangon.bayinnaung',
    grade: 'A',
  },
};

function priceDraft(subjectId: SubjectId, observedAt: Date, amount: number): FactCardDraft {
  return {
    subjectId,
    payload: {
      type: 'PRICE',
      data: {
        amount,
        currency: 'MMK',
        perAmount: 1,
        perUnit: 'viss',
        tradeLevel: 'WHOLESALE',
      },
    },
    provenance: observeFresh(),
    observedAt,
    observerId: OBSERVER,
    evidence: [{ kind: 'PHOTO', snapshotId: unsafeSnapshotId('0'.repeat(64)), caption: '价签' }],
  };
}

// ---------------------------------------------------------------------------
// 铁律 3 — supersede 链：被取代的卡永不可用作当前值
// ---------------------------------------------------------------------------

describe('铁律 3 — supersede 链', () => {
  it('supersede 后旧卡退出当前值，新卡接管', async () => {
    const store = new MemoryStore();
    const q = new QueryLayer(store);
    const s = await store.ensureSubject(priceSubject);

    const oldCard = await store.putCard(priceDraft(s.id, new Date('2026-08-01T00:00:00Z'), 8000));
    const corrected = await store.supersede(
      oldCard.id,
      priceDraft(s.id, new Date('2026-08-01T12:00:00Z'), 8200),
    );

    const r = await q.current(s.id, { now: new Date('2026-08-02T00:00:00Z') });
    expect(r.kind).toBe('HIT');
    if (r.kind === 'HIT') {
      expect(r.card.id).toBe(corrected.id);
      expect(r.card.payload.data).toMatchObject({ amount: 8200 });
    }

    const oldAfter = await store.getCard(oldCard.id);
    expect(oldAfter?.supersededBy).toBe(corrected.id);
  });

  it('supersede 自环被显式拒绝：同内容修正不得让数据消失', async () => {
    const store = new MemoryStore();
    const s = await store.ensureSubject(priceSubject);
    const observed = new Date('2026-08-01T00:00:00Z');
    const card = await store.putCard(priceDraft(s.id, observed, 8000));

    // 与旧卡内容完全相同的「修正」——此前会形成 supersededBy 指向自身的环
    await expect(store.supersede(card.id, priceDraft(s.id, observed, 8000))).rejects.toThrow(
      SelfSupersedeError,
    );

    // 原卡不受影响，仍可作为当前值
    const q = new QueryLayer(store);
    const r = await q.current(s.id, { now: new Date('2026-08-02T00:00:00Z') });
    expect(r.kind).toBe('HIT');
  });

  it('幂等写入携带不同 evidence 时拒绝而非静默丢弃', async () => {
    const store = new MemoryStore();
    const s = await store.ensureSubject(priceSubject);
    const observed = new Date('2026-08-01T00:00:00Z');
    await store.putCard(priceDraft(s.id, observed, 8000));

    // 内容相同，但补挂了一张新证据照片 —— 幂等返回会静默丢弃它
    const withExtraEvidence: FactCardDraft = {
      ...priceDraft(s.id, observed, 8000),
      evidence: [
        { kind: 'PHOTO', snapshotId: unsafeSnapshotId('0'.repeat(64)), caption: '价签' },
        { kind: 'PHOTO', snapshotId: unsafeSnapshotId('1'.repeat(64)), caption: '补传' },
      ],
    };
    await expect(store.putCard(withExtraEvidence)).rejects.toThrow(CardConflictError);
  });

  it('完全相同的重复写入保持幂等', async () => {
    const store = new MemoryStore();
    const s = await store.ensureSubject(priceSubject);
    const observed = new Date('2026-08-01T00:00:00Z');
    const draft = priceDraft(s.id, observed, 8000);
    const a = await store.putCard(draft);
    const b = await store.putCard(draft);
    expect(a.id).toBe(b.id);
  });
});

// ---------------------------------------------------------------------------
// 铁律 3 — 新鲜期边界与未来时间
// ---------------------------------------------------------------------------

describe('铁律 3 — 新鲜期边界', () => {
  it('ageDays 恰好等于 freshDays 时仍为 FRESH（<= 语义锁定）', async () => {
    const store = new MemoryStore();
    const s = await store.ensureSubject(priceSubject);
    const card = await store.putCard(priceDraft(s.id, new Date('2026-07-10T00:00:00Z'), 8000));
    const got = await store.getCard(card.id);
    expect(got).not.toBeNull();
    // 恰好 30 天
    expect(assessFreshness(got!, new Date('2026-08-09T00:00:00Z'))).toBe('FRESH');
    // 超出 1 毫秒即 STALE
    expect(assessFreshness(got!, new Date('2026-08-09T00:00:00.001Z'))).toBe('STALE');
  });

  it('observedAt 在未来：assessFreshness 判 STALE，不进入当前值', async () => {
    const store = new MemoryStore();
    const q = new QueryLayer(store);
    const s = await store.ensureSubject(priceSubject);
    // 未来 12 小时（容忍窗口内，可入库但不可用作当前值）
    const future = new Date(Date.now() + 12 * 60 * 60 * 1000);
    await store.putCard(priceDraft(s.id, future, 8000));

    const r = await q.current(s.id);
    expect(isNoRecord(r)).toBe(true);
    if (isNoRecord(r)) expect(r.reason).toBe('ALL_STALE');
  });

  it('observedAt 超出时钟容忍窗口：写入即拒收', async () => {
    const store = new MemoryStore();
    const s = await store.ensureSubject(priceSubject);
    const farFuture = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    await expect(store.putCard(priceDraft(s.id, farFuture, 8000))).rejects.toThrow(
      FutureObservationError,
    );
  });

  it('最新卡不可用（未来时间）时回退到更早的可用卡', async () => {
    const store = new MemoryStore();
    const q = new QueryLayer(store);
    const s = await store.ensureSubject(priceSubject);

    await store.putCard(priceDraft(s.id, new Date('2026-08-08T00:00:00Z'), 8000));
    const future = new Date(Date.now() + 6 * 60 * 60 * 1000);
    await store.putCard(priceDraft(s.id, future, 9999));

    const r = await q.current(s.id, { now: new Date('2026-08-09T12:00:00Z') });
    expect(r.kind).toBe('HIT');
    if (r.kind === 'HIT') {
      expect(r.card.payload.data).toMatchObject({ amount: 8000 });
    }
  });

  it('RATE 2 天窗口：超期即退出当前值', async () => {
    const store = new MemoryStore();
    const q = new QueryLayer(store);
    const s = await store.ensureSubject({
      kind: 'RATE_PAIR',
      canonical: 'rate:USD:MMK:MARKET',
      attrs: { kind: 'RATE_PAIR', base: 'USD', quote: 'MMK', channel: 'MARKET' },
    });
    await store.putCard({
      subjectId: s.id,
      payload: { type: 'RATE', data: { rate: 3600, channel: 'MARKET' } },
      provenance: deriveProvenance('REPORTED', 'REPORTED'),
      observedAt: new Date('2026-08-05T00:00:00Z'),
      observerId: OBSERVER,
    });
    const r = await q.current(s.id, { now: new Date('2026-08-09T00:00:00Z') });
    expect(isNoRecord(r)).toBe(true);
  });

  it('REGULATION 无新鲜期：EVERGREEN 长期可用直至被修订链取代', async () => {
    const store = new MemoryStore();
    const q = new QueryLayer(store);
    const s = await store.ensureSubject({
      kind: 'REGULATION_DOC',
      canonical: 'reg:customs:tariff-2024',
      attrs: { kind: 'REGULATION_DOC', issuer: 'customs', topic: 'tariff' },
    });
    const snap = unsafeSnapshotId('a'.repeat(64));
    await store.putCard({
      subjectId: s.id,
      payload: {
        type: 'REGULATION',
        data: { title: '关税表', summaryZh: '摘要', issuedAt: '2024-01-01', effectiveAt: null, figures: [] },
      },
      provenance: deriveProvenance('REPORTED', 'REPORTED'),
      observedAt: new Date('2024-01-01T00:00:00Z'),
      observerId: OBSERVER,
      sourceRef: snap,
    });
    const r = await q.current(s.id, { now: new Date('2026-08-09T00:00:00Z') });
    expect(r.kind).toBe('HIT');
    if (r.kind === 'HIT') {
      expect(r.freshness).toBe('EVERGREEN');
      expect(r.needsReviewBadge).toBe(false);
    }
  });

  it('MERCHANT 类目顺序不影响 Subject 归并', async () => {
    const store = new MemoryStore();
    const a = await store.ensureSubject({
      kind: 'MERCHANT',
      canonical: '',
      attrs: { kind: 'MERCHANT', township: 'yangon', categories: ['rice', 'sesame'] },
    });
    const b = await store.ensureSubject({
      kind: 'MERCHANT',
      canonical: '',
      attrs: { kind: 'MERCHANT', township: 'yangon', categories: ['sesame', 'rice'] },
    });
    expect(a.id).toBe(b.id);
  });
});
