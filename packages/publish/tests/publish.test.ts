/**
 * 模块 5 发布 — 测试。
 *
 * 优先覆盖「违反不变量应当失败」的用例：
 *   铁律 3  过期卡不得计入固定字段计数，也不得进正文
 *   铁律 4  正文出现未溯源数字时闸门拦截；SKIP 时不生成推文
 *   铁律 8  序列查询无记录时透传 NO_RECORD，不画假数据
 */

import { describe, expect, it } from 'vitest';
import {
  MemoryProductAnalytics,
  MemoryStore,
  QueryLayer,
  isNoRecord,
  observeFresh,
  runPublishGate,
  type FactCard,
  type FactCardDraft,
  type ObserverId,
  type Store,
  type Subject,
  type SubjectDraft,
} from '@xcrossify/core';
import {
  AnchorInjector,
  DailyBriefComposer,
  DegradeStrategy,
  PermalinkRouter,
  SeriesChart,
  decideBriefTier,
} from '../src/index.js';

// 测试是唯一被允许绕开品牌构造的地方（unsafe* 不导出桶文件，这里用 as never）。
const OBSERVER = 'staff-001' as never as ObserverId;
const SNAPSHOT = '0'.repeat(64) as never;

const NOW = new Date('2026-08-09T08:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// fixture 构造
// ---------------------------------------------------------------------------

async function ensureRateSubject(store: Store): Promise<Subject> {
  const draft: SubjectDraft = {
    kind: 'RATE_PAIR',
    canonical: 'rate:USD:MMK:MARKET',
    attrs: { kind: 'RATE_PAIR', base: 'USD', quote: 'MMK', channel: 'MARKET' },
  };
  return store.ensureSubject(draft);
}

async function ensureFuelSubject(store: Store): Promise<Subject> {
  return store.ensureSubject({
    kind: 'FUEL_ITEM',
    canonical: 'fuel:92RON:yangon',
    attrs: { kind: 'FUEL_ITEM', product: '92RON', region: 'yangon' },
  });
}

async function ensureBullionSubject(store: Store): Promise<Subject> {
  return store.ensureSubject({
    kind: 'BULLION_ITEM',
    canonical: 'bullion:24K:kyat_tical',
    attrs: { kind: 'BULLION_ITEM', purity: '24K', unit: 'kyat_tical' },
  });
}

async function ensurePriceSubject(store: Store): Promise<Subject> {
  return store.ensureSubject({
    kind: 'PRICE_ITEM',
    canonical: 'price:sesame.black:yangon.bayinnaung:A',
    attrs: {
      kind: 'PRICE_ITEM',
      category: 'sesame.black',
      market: 'yangon.bayinnaung',
      grade: 'A',
    },
  });
}

function rateCard(subjectId: Subject['id'], rate: number, observedAt: Date): FactCardDraft {
  return {
    subjectId,
    payload: { type: 'RATE', data: { rate, channel: 'MARKET' } },
    provenance: observeFresh(),
    observedAt,
    observerId: OBSERVER,
  };
}

function priceCard(
  subjectId: Subject['id'],
  amount: number,
  observedAt: Date,
): FactCardDraft {
  return {
    subjectId,
    payload: {
      type: 'PRICE',
      data: { amount, currency: 'MMK', perAmount: 1, perUnit: 'viss', tradeLevel: 'WHOLESALE' },
    },
    provenance: observeFresh(),
    observedAt,
    observerId: OBSERVER,
    evidence: [{ kind: 'PHOTO', snapshotId: SNAPSHOT, caption: '价签' }],
  };
}

function regulationCard(subjectId: Subject['id'], observedAt: Date): FactCardDraft {
  return {
    subjectId,
    payload: {
      type: 'REGULATION',
      data: {
        title: '关税调整公告',
        summaryZh: '摘要',
        issuedAt: '2026-08-01',
        effectiveAt: null,
        figures: [],
      },
    },
    provenance: observeFresh(),
    observedAt,
    observerId: OBSERVER,
    sourceRef: SNAPSHOT,
  };
}

/** 搭好「三固定字段齐全」的最小场景。 */
async function seedFixedFields(store: Store) {
  const rate = await ensureRateSubject(store);
  const fuel = await ensureFuelSubject(store);
  const bullion = await ensureBullionSubject(store);
  const rateC = await store.putCard(rateCard(rate.id, 8500, NOW));
  const fuelC = await store.putCard(priceCard(fuel.id, 2300, NOW));
  const bullionC = await store.putCard(priceCard(bullion.id, 10500000, NOW));
  return { rate, fuel, bullion, rateC, fuelC, bullionC };
}

// ---------------------------------------------------------------------------
// decideBriefTier — 纯规则
// ---------------------------------------------------------------------------

describe('decideBriefTier', () => {
  it('法规+风险 ≥3 且有固定字段 → FULL', () => {
    expect(
      decideBriefTier({ regulationCards: 2, riskCards: 1, hasRate: true, hasFuel: false, hasBullion: false }),
    ).toBe('FULL');
  });

  it('只有固定字段 → MINIMAL', () => {
    expect(
      decideBriefTier({ regulationCards: 0, riskCards: 0, hasRate: true, hasFuel: true, hasBullion: false }),
    ).toBe('MINIMAL');
  });

  it('固定字段全缺 → SKIP', () => {
    expect(
      decideBriefTier({ regulationCards: 5, riskCards: 5, hasRate: false, hasFuel: false, hasBullion: false }),
    ).toBe('SKIP');
  });
});

// ---------------------------------------------------------------------------
// DegradeStrategy — 铁律 3 的聚合侧
// ---------------------------------------------------------------------------

describe('DegradeStrategy', () => {
  it('过期汇率卡不计入固定字段 → 计划降级为 SKIP', async () => {
    // RATE 新鲜期 2 天，10 天前的卡必然过期。
    const staleStore = new MemoryStore();
    const rate = await ensureRateSubject(staleStore);
    const staleRate = await staleStore.putCard(
      rateCard(rate.id, 8500, new Date(NOW.getTime() - 10 * DAY_MS)),
    );

    const query = new QueryLayer(staleStore);
    const plan = await new DegradeStrategy(query).plan(
      { rate: [staleRate], fuel: [], bullion: [], regulation: [], risk: [] },
      NOW,
    );
    expect(plan.rate).toBeNull();
    expect(plan.tier).toBe('SKIP');
  });

  it('新鲜固定字段计入，过期的不计入', async () => {
    const store = new MemoryStore();
    const { rateC, bullionC } = await seedFixedFields(store);
    // 油价卡改到 40 天前（PRICE 新鲜期 30 天）→ 过期。
    const fuel = await ensureFuelSubject(store);
    const staleFuel = await store.putCard(
      priceCard(fuel.id, 2200, new Date(NOW.getTime() - 40 * DAY_MS)),
    );

    const query = new QueryLayer(store);
    const plan = await new DegradeStrategy(query).plan(
      { rate: [rateC], fuel: [staleFuel], bullion: [bullionC], regulation: [], risk: [] },
      NOW,
    );
    expect(plan.rate?.id).toBe(rateC.id);
    expect(plan.fuel).toBeNull(); // 过期，不计入
    expect(plan.bullion?.id).toBe(bullionC.id);
    expect(plan.tier).toBe('MINIMAL'); // 仍有 rate + bullion 两个固定字段
  });

  it('被取代的卡不计入法规/风险统计', async () => {
    const store = new MemoryStore();
    const { rateC } = await seedFixedFields(store);
    const doc = await store.ensureSubject({
      kind: 'REGULATION_DOC',
      canonical: 'reg:customs:tariff',
      attrs: { kind: 'REGULATION_DOC', issuer: 'customs', topic: 'tariff' },
    });
    const old = await store.putCard(regulationCard(doc.id, new Date(NOW.getTime() - 5 * DAY_MS)));
    const next = await store.supersede(old.id, regulationCard(doc.id, NOW));

    const query = new QueryLayer(store);
    const plan = await new DegradeStrategy(query).plan(
      { rate: [rateC], fuel: [], bullion: [], regulation: [old, next], risk: [] },
      NOW,
    );
    // 同一 Subject 一旧一新：current 只认新卡，旧卡已被取代不计入。
    expect(plan.regulationCards).toBe(1);
  });

  it('SKIP 时不生成推文：调用方按 tier 短路，不进组装器', async () => {
    const store = new MemoryStore();
    const query = new QueryLayer(store);
    const plan = await new DegradeStrategy(query).plan(
      { rate: [], fuel: [], bullion: [], regulation: [], risk: [] },
      NOW,
    );
    expect(plan.tier).toBe('SKIP');
    // 发布流水线的契约：SKIP → 告警，不 compose。这里断言短路条件本身成立。
    const shouldCompose = plan.tier !== 'SKIP';
    expect(shouldCompose).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// DailyBriefComposer — 铁律 4
// ---------------------------------------------------------------------------

describe('DailyBriefComposer', () => {
  it('组装的简报全部数字来自槽位，过闸门', async () => {
    const store = new MemoryStore();
    const { rateC, fuelC, bullionC } = await seedFixedFields(store);
    const query = new QueryLayer(store);
    const strategy = new DegradeStrategy(query);
    const plan = await strategy.plan(
      { rate: [rateC], fuel: [fuelC], bullion: [bullionC], regulation: [], risk: [] },
      NOW,
    );
    expect(plan.tier).toBe('MINIMAL');

    const composer = new DailyBriefComposer(query);
    const result = await composer.compose(plan, {
      channel: 'WECHAT_MP',
      date: NOW,
      highlights: [],
      prices: [],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.draft.slots).toHaveLength(3);
      expect(result.draft.citedCards).toHaveLength(3);
      // 渲染值确实进了正文
      expect(result.draft.body).toContain('8,500');
      expect(result.draft.body).toContain('2,300');
      expect(result.draft.body).toContain('10,500,000');
      expect(result.draft.body).toContain('今日无重大动态');
      // 独立再过一次闸门，确认不是组装器自说自话
      expect(runPublishGate(result.draft).ok).toBe(true);
    }
  });

  it('正文混入未溯源数字时闸门拦截，返回失败明细而非发布', async () => {
    const store = new MemoryStore();
    const { rateC, fuelC, bullionC } = await seedFixedFields(store);
    const query = new QueryLayer(store);
    const plan = await new DegradeStrategy(query).plan(
      { rate: [rateC], fuel: [fuelC], bullion: [bullionC], regulation: [], risk: [] },
      NOW,
    );
    const composer = new DailyBriefComposer(query);
    // highlights 由调用方提供；混入一个带数字的「分析」标题，闸门必须拦截。
    const result = await composer.compose(plan, {
      channel: 'WEB',
      date: NOW,
      highlights: ['预计下周涨至 9200'],
      prices: [],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const codes = result.failures.map((f) => f.code);
      expect(codes).toContain('UNSOURCED_NUMBER');
      const hit = result.failures.find((f) => f.code === 'UNSOURCED_NUMBER');
      expect(hit && 'value' in hit ? hit.value : '').toBe('9200');
    }
  });

  it('过期卡不进正文：价格段取不到当前值时整段省略', async () => {
    const store = new MemoryStore();
    const { rateC, fuelC, bullionC } = await seedFixedFields(store);
    const price = await ensurePriceSubject(store);
    const stalePrice = await store.putCard(
      priceCard(price.id, 8888, new Date(NOW.getTime() - 40 * DAY_MS)),
    );

    const query = new QueryLayer(store);
    const plan = await new DegradeStrategy(query).plan(
      { rate: [rateC], fuel: [fuelC], bullion: [bullionC], regulation: [], risk: [] },
      NOW,
    );
    const composer = new DailyBriefComposer(query);
    const result = await composer.compose(plan, {
      channel: 'WEB',
      date: NOW,
      highlights: [],
      prices: [{ label: '黑芝麻批发价', cards: [stalePrice] }],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.draft.body).not.toContain('黑芝麻');
      expect(result.draft.body).not.toContain('8,888');
    }
  });

  it('无记录事件经 QueryLayer 埋点上报', async () => {
    const store = new MemoryStore();
    const analytics = new MemoryProductAnalytics();
    const query = new QueryLayer(store, undefined, analytics);
    const rate = await ensureRateSubject(store);
    const stale = await store.putCard(rateCard(rate.id, 8500, new Date(NOW.getTime() - 10 * DAY_MS)));

    await new DegradeStrategy(query).plan(
      { rate: [stale], fuel: [], bullion: [], regulation: [], risk: [] },
      NOW,
    );
    const noRecords = analytics.byKind('NO_RECORD');
    expect(noRecords.length).toBeGreaterThan(0);
    expect(noRecords[0]?.reason).toBe('ALL_STALE');
  });
});

// ---------------------------------------------------------------------------
// PermalinkRouter — 双向往返
// ---------------------------------------------------------------------------

describe('PermalinkRouter', () => {
  const router = new PermalinkRouter();

  it('toUrl 格式 /p/<kind>/<canonical>', () => {
    const url = router.toUrl({ kind: 'RATE_PAIR', canonical: 'rate:USD:MMK:MARKET' });
    expect(url).toBe('/p/rate_pair/rate~USD~MMK~MARKET');
  });

  it('双向往返还原 kind 与 canonical', () => {
    const subject = { kind: 'PRICE_ITEM', canonical: 'price:sesame.black:yangon.bayinnaung:A' } as const;
    const url = router.toUrl(subject);
    const back = router.fromUrl(url);
    expect(back).not.toBeNull();
    expect(back?.kind).toBe(subject.kind);
    expect(back?.canonical).toBe(subject.canonical);
  });

  it('canonical 含特殊字符时经 encodeURIComponent 往返无损', () => {
    const subject = { kind: 'WEB_SOURCE', canonical: 'web:example.com/行情:zh' } as const;
    const url = router.toUrl(subject);
    expect(url).not.toContain('/行情');
    const back = router.fromUrl(url);
    expect(back?.canonical).toBe(subject.canonical);
  });

  it('非法路径返回 null，不做模糊猜测', () => {
    expect(router.fromUrl('/other/rate/x')).toBeNull();
    expect(router.fromUrl('/p/')).toBeNull();
    expect(router.fromUrl('/p/rate_pair/')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// SeriesChart — freshness 标注
// ---------------------------------------------------------------------------

describe('SeriesChart', () => {
  it('输出 labels/values 且每个点带 freshness', async () => {
    const store = new MemoryStore();
    const price = await ensurePriceSubject(store);
    await store.putCard(priceCard(price.id, 8000, new Date(NOW.getTime() - 40 * DAY_MS)));
    await store.putCard(priceCard(price.id, 8500, new Date(NOW.getTime() - 2 * DAY_MS)));

    const chart = new SeriesChart(new QueryLayer(store));
    const data = await chart.render(
      price.id,
      (p) => (p.card.payload.type === 'PRICE' ? p.card.payload.data.amount : null),
      {},
      NOW,
    );
    expect(isNoRecord(data)).toBe(false);
    if (!isNoRecord(data)) {
      expect(data.labels).toHaveLength(2);
      expect(data.values).toEqual([8000, 8500]);
      expect(data.labels[0]).toBe('2026-06-30');
      // 40 天前的点超 30 天新鲜期 → STALE；2 天前 → FRESH
      expect(data.points[0]?.freshness).toBe('STALE');
      expect(data.points[1]?.freshness).toBe('FRESH');
      expect(data.gapDays).toBeCloseTo(38, 0);
    }
  });

  it('无记录时透传 NO_RECORD，不产空图', async () => {
    const store = new MemoryStore();
    const price = await ensurePriceSubject(store);
    const chart = new SeriesChart(new QueryLayer(store));
    const data = await chart.render(price.id, () => 1, {}, NOW);
    expect(isNoRecord(data)).toBe(true);
    if (isNoRecord(data)) expect(data.reason).toBe('NO_CARDS');
  });
});

// ---------------------------------------------------------------------------
// AnchorInjector — 引流锚点
// ---------------------------------------------------------------------------

describe('AnchorInjector', () => {
  it('锚点 URL 来自 PermalinkRouter，注入正文末尾', () => {
    const injector = new AnchorInjector(new PermalinkRouter());
    const body = injector.inject('正文', [
      { label: '查今日汇率', subject: { kind: 'RATE_PAIR', canonical: 'rate:USD:MMK:MARKET' } },
    ]);
    expect(body).toBe('正文\n\n查今日汇率 → /p/rate_pair/rate~USD~MMK~MARKET');
  });

  it('空锚点列表原样返回', () => {
    const injector = new AnchorInjector(new PermalinkRouter());
    expect(injector.inject('正文', [])).toBe('正文');
  });

  it('锚点不含数字，不影响闸门扫描', async () => {
    const store = new MemoryStore();
    const { rateC, fuelC, bullionC } = await seedFixedFields(store);
    const query = new QueryLayer(store);
    const plan = await new DegradeStrategy(query).plan(
      { rate: [rateC], fuel: [fuelC], bullion: [bullionC], regulation: [], risk: [] },
      NOW,
    );
    const composer = new DailyBriefComposer(query);
    const result = await composer.compose(plan, {
      channel: 'WECHAT_MP',
      date: NOW,
      highlights: [],
      prices: [],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const injector = new AnchorInjector(new PermalinkRouter());
      const withAnchors = injector.inject(result.draft.body, [
        { label: '查今日汇率', subject: { kind: 'RATE_PAIR', canonical: 'rate:USD:MMK:MARKET' } },
      ]);
      // 注入锚点后的正文再过闸门，仍应通过（锚点 URL 无数字）。
      expect(runPublishGate({ ...result.draft, body: withAnchors }).ok).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// 卡片类型守卫：fixture 不产生类型错配
// ---------------------------------------------------------------------------

describe('fixture 自检', () => {
  it('固定字段卡片 payload 类型与槽位字段路径一致', async () => {
    const store = new MemoryStore();
    const { rateC, fuelC, bullionC } = await seedFixedFields(store);
    const expectPayload = (card: FactCard, type: string): void => {
      expect(card.payload.type).toBe(type);
    };
    expectPayload(rateC, 'RATE');
    expectPayload(fuelC, 'PRICE');
    expectPayload(bullionC, 'PRICE');
  });
});
