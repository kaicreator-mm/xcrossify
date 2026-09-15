import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FRESHNESS,
  MemoryArchive,
  MemoryStore,
  ProvenanceUpgradeError,
  QueryLayer,
  UnknownSubjectError,
  MissingEvidenceError,
  MissingSourceError,
  convertMass,
  deriveProvenance,
  isNoRecord,
  isPublishableAsFact,
  observeFresh,
  runPublishGate,
  weakestProvenance,
  VISS_IN_KG,
  type FactCardDraft,
  type SubjectDraft,
} from '../src/index.js';
import { unsafeObserverId, unsafeSubjectId } from '../src/types/unsafe-brand.js';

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

function priceDraft(
  subjectId: ReturnType<typeof unsafeSubjectId>,
  observedAt: Date,
  amount: number,
): FactCardDraft {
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
    evidence: [
      { kind: 'PHOTO', snapshotId: '0'.repeat(64) as never, caption: '价签' },
    ],
  };
}

// ---------------------------------------------------------------------------
// 铁律 2 — provenance 不可提升
// ---------------------------------------------------------------------------

describe('铁律 2 — provenance 不可提升', () => {
  it('REPORTED 不能派生出 OBSERVED', () => {
    expect(() => deriveProvenance('REPORTED', 'OBSERVED')).toThrow(ProvenanceUpgradeError);
  });

  it('INFERRED 不能派生出 REPORTED', () => {
    expect(() => deriveProvenance('INFERRED', 'REPORTED')).toThrow(ProvenanceUpgradeError);
  });

  it('同级或降级允许', () => {
    expect(deriveProvenance('OBSERVED', 'OBSERVED')).toBe('OBSERVED');
    expect(deriveProvenance('OBSERVED', 'REPORTED')).toBe('REPORTED');
    expect(deriveProvenance('REPORTED', 'INFERRED')).toBe('INFERRED');
  });

  it('多来源合并取最弱', () => {
    expect(weakestProvenance(['OBSERVED', 'REPORTED'])).toBe('REPORTED');
    expect(weakestProvenance(['OBSERVED', 'OBSERVED'])).toBe('OBSERVED');
    expect(weakestProvenance([])).toBe('INFERRED');
  });

  it('只有 OBSERVED 可发布为事实', () => {
    expect(isPublishableAsFact('OBSERVED')).toBe(true);
    expect(isPublishableAsFact('REPORTED')).toBe(false);
    expect(isPublishableAsFact('INFERRED')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 铁律 10 — 必须绑定 Subject
// ---------------------------------------------------------------------------

describe('铁律 10 — 卡片必须绑定 Subject', () => {
  it('未知 Subject 的写入被拒绝', async () => {
    const store = new MemoryStore();
    const ghost = unsafeSubjectId('does-not-exist');
    await expect(store.putCard(priceDraft(ghost, new Date(), 8500))).rejects.toThrow(
      UnknownSubjectError,
    );
  });

  it('同一属性组合幂等产生同一 Subject', async () => {
    const store = new MemoryStore();
    const a = await store.ensureSubject(priceSubject);
    const b = await store.ensureSubject(priceSubject);
    expect(a.id).toBe(b.id);
  });

  it('别名只增不减', async () => {
    const store = new MemoryStore();
    const s = await store.ensureSubject(priceSubject);
    const withAlias = await store.addAlias(s.id, '黑芝麻 甲级');
    expect(withAlias.aliases).toContain('黑芝麻 甲级');
    const again = await store.addAlias(s.id, '黑芝麻 甲级');
    expect(again.aliases).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 结构性要求 — evidence / source
// ---------------------------------------------------------------------------

describe('结构性要求', () => {
  it('PRICE 缺 evidence 被拒绝', async () => {
    const store = new MemoryStore();
    const s = await store.ensureSubject(priceSubject);
    const draft = { ...priceDraft(s.id, new Date(), 8500), evidence: [] };
    await expect(store.putCard(draft)).rejects.toThrow(MissingEvidenceError);
  });

  it('REGULATION 缺 sourceRef 被拒绝', async () => {
    const store = new MemoryStore();
    const s = await store.ensureSubject({
      kind: 'REGULATION_DOC',
      canonical: 'reg:customs:2026-01',
      attrs: { kind: 'REGULATION_DOC', issuer: 'customs', topic: 'tariff' },
    });
    await expect(
      store.putCard({
        subjectId: s.id,
        payload: {
          type: 'REGULATION',
          data: {
            title: '关税调整',
            summaryZh: '摘要',
            issuedAt: '2026-01-15',
            effectiveAt: null,
            figures: [],
          },
        },
        provenance: deriveProvenance('REPORTED', 'REPORTED'),
        observedAt: new Date(),
        observerId: OBSERVER,
      }),
    ).rejects.toThrow(MissingSourceError);
  });
});

// ---------------------------------------------------------------------------
// 铁律 3 + 8 — 新鲜期与无记录
// ---------------------------------------------------------------------------

describe('铁律 3 / 8 — 新鲜期与无记录', () => {
  it('PRICE 默认新鲜期为 30 天', () => {
    expect(DEFAULT_FRESHNESS.PRICE.freshDays).toBe(30);
    expect(DEFAULT_FRESHNESS.PRICE.onStale).toBe('EXCLUDE_FROM_CURRENT');
  });

  it('超期 PRICE 不出现在当前值，但历史完整', async () => {
    const store = new MemoryStore();
    const q = new QueryLayer(store);
    const s = await store.ensureSubject(priceSubject);

    const old = new Date('2026-01-01T00:00:00Z');
    await store.putCard(priceDraft(s.id, old, 8000));

    const now = new Date('2026-03-01T00:00:00Z'); // 59 天后
    const current = await q.current(s.id, { now });
    expect(isNoRecord(current)).toBe(true);
    if (isNoRecord(current)) {
      expect(current.reason).toBe('ALL_STALE');
      expect(current.lastKnownObservedAt).toEqual(old);
    }

    const series = await q.series(s.id, {}, { now });
    expect(isNoRecord(series)).toBe(false);
    if (!isNoRecord(series)) {
      expect(series.points).toHaveLength(1);
      expect(series.points[0]?.freshness).toBe('STALE');
    }
  });

  it('新鲜 PRICE 正常返回', async () => {
    const store = new MemoryStore();
    const q = new QueryLayer(store);
    const s = await store.ensureSubject(priceSubject);
    const observed = new Date('2026-03-01T00:00:00Z');
    await store.putCard(priceDraft(s.id, observed, 8500));
    const result = await q.current(s.id, { now: new Date('2026-03-10T00:00:00Z') });
    expect(result.kind).toBe('HIT');
    if (result.kind === 'HIT') {
      expect(result.freshness).toBe('FRESH');
      expect(result.needsReviewBadge).toBe(false);
    }
  });

  it('Subject 可覆盖新鲜期', async () => {
    const store = new MemoryStore();
    const q = new QueryLayer(store);
    const s = await store.ensureSubject({ ...priceSubject, freshnessOverrideDays: 3 });
    await store.putCard(priceDraft(s.id, new Date('2026-03-01T00:00:00Z'), 8500));
    const result = await q.current(s.id, { now: new Date('2026-03-07T00:00:00Z') });
    expect(isNoRecord(result)).toBe(true);
  });

  it('无 Subject 返回 NO_RECORD 而非抛错', async () => {
    const store = new MemoryStore();
    const q = new QueryLayer(store);
    const r = await q.current(unsafeSubjectId('nope'));
    expect(isNoRecord(r)).toBe(true);
    if (isNoRecord(r)) expect(r.reason).toBe('NO_SUBJECT');
  });

  it('TRANSPORT 超期仍返回但带待复核标记', async () => {
    const store = new MemoryStore();
    const q = new QueryLayer(store);
    const s = await store.ensureSubject({
      kind: 'BUS_ROUTE',
      canonical: 'bus:yangon:mandalay:any',
      attrs: { kind: 'BUS_ROUTE', origin: 'yangon', destination: 'mandalay' },
    });
    await store.putCard({
      subjectId: s.id,
      payload: {
        type: 'TRANSPORT',
        data: { operator: 'JJ Express', departures: ['08:00', '20:00'], chineseSpoken: false },
      },
      provenance: observeFresh(),
      observedAt: new Date('2026-01-01T00:00:00Z'),
      observerId: OBSERVER,
    });
    const r = await q.current(s.id, { now: new Date('2026-04-01T00:00:00Z') }); // 90 天
    expect(r.kind).toBe('HIT');
    if (r.kind === 'HIT') expect(r.needsReviewBadge).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 双时态
// ---------------------------------------------------------------------------

describe('双时态 asOf', () => {
  it('可复现历史时点的系统认知', async () => {
    const store = new MemoryStore();
    const q = new QueryLayer(store);
    const s = await store.ensureSubject(priceSubject);

    const c1 = await store.putCard(priceDraft(s.id, new Date('2026-03-01T00:00:00Z'), 8000));
    await new Promise((r) => setTimeout(r, 5));
    const cutoff = new Date();
    await new Promise((r) => setTimeout(r, 5));
    await store.putCard(priceDraft(s.id, new Date('2026-03-02T00:00:00Z'), 8600));

    const past = await q.asOf(s.id, cutoff);
    expect(isNoRecord(past)).toBe(false);
    if (!isNoRecord(past)) expect(past.card.id).toBe(c1.id);
  });
});

// ---------------------------------------------------------------------------
// 铁律 11 — 原始存档不可删除
// ---------------------------------------------------------------------------

describe('铁律 11 — 原始存档', () => {
  it('Archive 接口不暴露 delete', () => {
    const archive = new MemoryArchive();
    expect((archive as unknown as Record<string, unknown>)['delete']).toBeUndefined();
  });

  it('内容寻址且幂等', async () => {
    const archive = new MemoryArchive();
    const bytes = new TextEncoder().encode('<html>test</html>');
    const a = await archive.put({ contentType: 'text/html', bytes, origin: 'https://x.mm' });
    const b = await archive.put({ contentType: 'text/html', bytes, origin: 'https://x.mm' });
    expect(a.id).toBe(b.id);
    expect(await archive.has(a.id)).toBe(true);
  });

  it('同内容重复采集追加观测而非覆盖（P0-02）', async () => {
    const archive = new MemoryArchive();
    const bytes = new TextEncoder().encode('<html>append-only</html>');
    const capturedAt = new Date('2026-08-01T00:00:00Z');

    const a = await archive.put({
      contentType: 'text/html',
      bytes,
      origin: 'https://a.mm',
      capturedAt,
    });
    const b = await archive.put({
      contentType: 'text/html',
      bytes,
      origin: 'https://b.mm',
      capturedAt: new Date('2026-08-02T00:00:00Z'),
    });

    // 内容身份相同（一个 blob），观测身份不同（两条 capture）
    expect(a.id).toBe(b.id);
    const captures = await archive.capturesOf(a.id);
    expect(captures).toHaveLength(2);
    expect(captures[0]?.origin).toBe('https://a.mm');
    expect(captures[1]?.origin).toBe('https://b.mm');
    // 第一次采集的内容不被后来的采集改写
    expect((await archive.getCapture(captures[0]!.id))?.capturedAt.getTime()).toBe(
      capturedAt.getTime(),
    );
  });
});

// ---------------------------------------------------------------------------
// 单位换算 — 代码计算，不经翻译
// ---------------------------------------------------------------------------

describe('单位换算', () => {
  it('viss 到 kg 使用固定常量', () => {
    expect(convertMass(1, 'viss', 'kg')).toBeCloseTo(VISS_IN_KG, 5);
    expect(convertMass(10, 'viss', 'kg')).toBeCloseTo(16.3293, 4);
  });

  it('往返换算无损', () => {
    const kg = convertMass(7, 'viss', 'kg');
    expect(convertMass(kg, 'kg', 'viss')).toBeCloseTo(7, 8);
  });
});

// ---------------------------------------------------------------------------
// 铁律 4 — 发布闸门
// ---------------------------------------------------------------------------

describe('铁律 4 — 发布闸门', () => {
  it('未溯源数字被拦截', () => {
    const r = runPublishGate({
      channel: 'WECHAT_MP',
      title: '今日行情',
      body: '黑芝麻批发价 8500 缅币每 viss。据估算下周将涨至 9200。',
      slots: [
        {
          key: 'sesame_price',
          rendered: '8500',
          cardId: 'c1' as never,
          fieldPath: 'payload.data.amount',
        },
      ],
      citedCards: ['c1' as never],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const codes = r.failures.map((f) => f.code);
      expect(codes).toContain('UNSOURCED_NUMBER');
      const unsourced = r.failures.find((f) => f.code === 'UNSOURCED_NUMBER');
      expect(unsourced && 'value' in unsourced ? unsourced.value : '').toBe('9200');
    }
  });

  it('全部数字有槽位则通过', () => {
    const r = runPublishGate({
      channel: 'WECHAT_MP',
      title: '今日行情',
      body: '2026-03-01 黑芝麻批发价 8500 缅币每 viss。',
      slots: [
        {
          key: 'sesame_price',
          rendered: '8500',
          cardId: 'c1' as never,
          fieldPath: 'payload.data.amount',
        },
      ],
      citedCards: ['c1' as never],
    });
    expect(r.ok).toBe(true);
  });

  it('槽位卡片未被引用则拦截', () => {
    const r = runPublishGate({
      channel: 'WEB',
      title: 't',
      body: '价格 8500。',
      slots: [
        { key: 'p', rendered: '8500', cardId: 'c1' as never, fieldPath: 'x' },
      ],
      citedCards: [],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.failures.map((f) => f.code)).toContain('SLOT_CARD_NOT_CITED');
  });
});

// ---------------------------------------------------------------------------
// 回归：四位数误判为年份
// ---------------------------------------------------------------------------

describe('铁律 4 — 回归用例', () => {
  it('四位数价格不得被当作年份放行', () => {
    const r = runPublishGate({
      channel: 'WECHAT_MP',
      title: 't',
      body: '预计涨至 9200 缅币。',
      slots: [],
      citedCards: [],
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      const v = r.failures.find((f) => f.code === 'UNSOURCED_NUMBER');
      expect(v && 'value' in v ? v.value : '').toBe('9200');
    }
  });

  it('中文日期表达式免登记', () => {
    const r = runPublishGate({
      channel: 'WECHAT_MP',
      title: 't',
      body: '2026年3月1日，黑芝麻批发价 8500 缅币。',
      slots: [
        { key: 'p', rendered: '8500', cardId: 'c1' as never, fieldPath: 'x' },
      ],
      citedCards: ['c1' as never],
    });
    expect(r.ok).toBe(true);
  });

  it('五位数金额同样被拦截', () => {
    const r = runPublishGate({
      channel: 'WEB',
      title: 't',
      body: '金价约 10500000 缅币。',
      slots: [],
      citedCards: [],
    });
    expect(r.ok).toBe(false);
  });
});
