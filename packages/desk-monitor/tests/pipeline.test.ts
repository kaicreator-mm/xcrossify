import { describe, expect, it, beforeEach } from 'vitest';
import {
  MemoryArchive,
  MemoryProcessingLedger,
  MemoryOperationalAudit,
  MemoryProductAnalytics,
  MemoryStore,
  type Store,
  type Archive,
  type ProcessingLedger,
} from '@xcrossify/core';
import {
  MockCrawlerService,
  TierViolationError,
  unwrap,
  type Source,
} from '@xcrossify/crawler-client';
import {
  ALLOWED_TIERS_BY_CARD_TYPE,
  Deduplicator,
  MonitorPipeline,
  SourceRegistry,
  UnknownSourceError,
  assemblePayload,
  type ExtractionResult,
  type IngestInput,
  type LlmExtractor,
  type MonitorPipelineDeps,
} from '../src/index.js';

/**
 * Pipeline —— 处理链路的端到端锁定：
 *   存档（铁律 11）→ 变更检测（幂等）→ 聚类 → 抽卡（Propose 注入）
 *   → 片段校验 → 分层判定 → 入库。
 * 测试重点全部是「违反不变量应当失败」，而不只是 happy path。
 */

function makeSource(over: Partial<Source> & { id: string; tier: Source['tier'] }): Source {
  return {
    name: over.id,
    url: `https://example.com/${over.id}`,
    lang: 'en',
    category: 'MEDIA',
    enabled: true,
    health: { successRate: 1, consecutiveFail: 0, lastSuccessAt: null, status: 'UNKNOWN' },
    ...over,
  };
}

const REGULATION_HTML =
  '<article><h1>Import tariff notification 52/2026</h1>' +
  '<p>The Ministry of Commerce announces that import tariff on palm oil rises to 10 percent ' +
  'effective from 2026-09-01. Published on 2026-08-01.</p></article>';

function regulationExtraction(): ExtractionResult {
  return {
    cardType: 'REGULATION',
    independentSourceCount: 1,
    fields: {
      title: { value: 'Import tariff notification 52/2026', sourceExcerpt: 'Import tariff notification 52/2026' },
      summaryZh: { value: '棕榈油进口关税上调至 10%', sourceExcerpt: 'import tariff on palm oil rises to 10 percent' },
      issuedAt: { value: '2026-08-01', sourceExcerpt: 'Published on 2026-08-01' },
      effectiveAt: { value: '2026-09-01', sourceExcerpt: 'effective from 2026-09-01' },
      'figure.tariff': { value: '10', sourceExcerpt: 'rises to 10 percent' },
    },
  };
}

const SUBJECT_TARGET: IngestInput['subject'] = {
  kind: 'REGULATION_DOC',
  canonical: 'reg:moc:52-2026',
  attrs: { kind: 'REGULATION_DOC', issuer: 'moc', docNumber: '52/2026', topic: 'tariff' },
};

interface Harness {
  store: Store;
  archive: Archive;
  ledger: ProcessingLedger;
  crawler: MockCrawlerService;
  registry: SourceRegistry;
  dedup: Deduplicator;
  analytics: MemoryProductAnalytics;
  audit: MemoryOperationalAudit;
  deps: (extractor: LlmExtractor) => MonitorPipelineDeps;
}

function harness(): Harness {
  const store = new MemoryStore();
  const archive = new MemoryArchive();
  const ledger = new MemoryProcessingLedger();
  const crawler = new MockCrawlerService();
  const registry = new SourceRegistry(crawler);
  const dedup = new Deduplicator();
  // P0-07 分流：漏斗计数进去标识产品分析，源站/URL/细节进受限操作审计。
  const analytics = new MemoryProductAnalytics();
  const audit = new MemoryOperationalAudit();
  return {
    store,
    archive,
    ledger,
    crawler,
    registry,
    dedup,
    analytics,
    audit,
    deps: (extractor) => ({ store, archive, ledger, crawler, registry, dedup, extractor, analytics, audit }),
  };
}

function fixedExtractor(result: ExtractionResult | null): LlmExtractor {
  return { extract: async () => result };
}

describe('Pipeline — 存档与幂等（铁律 11 / SPEC R4）', () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  it('抓取成功的原文必须先存档，卡片 sourceRef 指向该快照', async () => {
    h.registry.register(makeSource({ id: 'gov-1', tier: 'A', category: 'GOVERNMENT' }));
    h.crawler.addFixture({
      url: 'https://example.com/gov-1',
      text: REGULATION_HTML,
      items: [{ title: 'Import tariff notification 52/2026', url: 'https://example.com/gov-1/a', publishedAt: '2026-08-01', excerpt: null }],
    });
    const pipeline = new MonitorPipeline(h.deps(fixedExtractor(regulationExtraction())));
    const out = await pipeline.runSource('gov-1', { subject: SUBJECT_TARGET });

    expect(out.error).toBeNull();
    expect(out.results).toHaveLength(1);
    const r = out.results[0];
    expect(r?.kind).toBe('STORED');
    if (r?.kind !== 'STORED') return;

    // 铁律 11：存档真实发生，且卡片引用的就是这份快照
    expect(r.card.sourceRef).not.toBeNull();
    const snap = await h.archive.get(r.card.sourceRef!);
    expect(snap).not.toBeNull();
    expect(new TextDecoder().decode(snap!.bytes)).toBe(REGULATION_HTML);
    expect(snap!.meta['sourceId']).toBe('gov-1');
  });

  it('同一 rawHash 再次抓取：返回 UNCHANGED，不重复抽卡、不重复入库', async () => {
    h.registry.register(makeSource({ id: 'gov-1', tier: 'A', category: 'GOVERNMENT' }));
    h.crawler.addFixture({
      url: 'https://example.com/gov-1',
      text: REGULATION_HTML,
      items: [{ title: 'Import tariff notification 52/2026', url: 'https://example.com/gov-1/a', publishedAt: '2026-08-01', excerpt: null }],
    });
    let extractCalls = 0;
    const counting: LlmExtractor = {
      extract: async () => {
        extractCalls += 1;
        return regulationExtraction();
      },
    };
    const pipeline = new MonitorPipeline(h.deps(counting));

    const first = await pipeline.runSource('gov-1', { subject: SUBJECT_TARGET });
    const second = await pipeline.runSource('gov-1', { subject: SUBJECT_TARGET });

    expect(first.results[0]?.kind).toBe('STORED');
    expect(second.results[0]?.kind).toBe('UNCHANGED');
    expect(extractCalls).toBe(1); // LLM 额度不重复消耗
  });

  it('未登记的源站拒绝进入管线（先登记后抓取）', async () => {
    const pipeline = new MonitorPipeline(h.deps(fixedExtractor(null)));
    await expect(pipeline.submit('ghost')).rejects.toThrow(UnknownSourceError);
  });
});

describe('Pipeline — 分层判定（确定性代码）', () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  const RISK_HTML =
    '<article><h1>Earthquake damages warehouses in Mandalay</h1>' +
    '<p>A magnitude 5.8 earthquake struck near Mandalay on 2026-08-03, ' +
    'damaging several warehouses and disrupting trucking routes. ' +
    'The disaster management department issued an advisory.</p></article>';

  function riskExtraction(independentSourceCount: number): ExtractionResult {
    return {
      cardType: 'RISK',
      independentSourceCount,
      fields: {
        headline: {
          value: 'Earthquake damages warehouses in Mandalay',
          sourceExcerpt: 'Earthquake damages warehouses in Mandalay',
        },
        summaryZh: {
          value: '曼德勒附近 5.8 级地震致多处仓库受损',
          sourceExcerpt: 'damaging several warehouses and disrupting trucking routes',
        },
        officialSource: {
          value: 'disaster management department',
          sourceExcerpt: 'The disaster management department issued an advisory',
        },
        issuedAt: { value: '2026-08-03', sourceExcerpt: 'on 2026-08-03' },
      },
    };
  }

  const RISK_SUBJECT: IngestInput['subject'] = {
    kind: 'WEB_SOURCE',
    canonical: 'risk:mandalay-quake-2026-08',
    attrs: { kind: 'WEB_SOURCE', domain: 'example.com', lang: 'en' },
  };

  it('B 类单源：assertPublishable 抛 TierViolationError，不入库', async () => {
    h.registry.register(makeSource({ id: 'media-1', tier: 'B' }));
    h.crawler.addFixture({
      url: 'https://example.com/media-1',
      text: RISK_HTML,
      items: [{ title: 't', url: 'https://example.com/media-1/a', publishedAt: '2026-08-03', excerpt: null }],
    });
    // LLM 上报的独立来源数必须来自聚类：这里如实回填（真实实现由 Propose 层读入参）。
    const honest: LlmExtractor = {
      extract: async (input) => riskExtraction(input.independentSourceCount),
    };
    const pipeline = new MonitorPipeline(h.deps(honest));
    await expect(
      pipeline.runSource('media-1', { subject: RISK_SUBJECT }),
    ).rejects.toThrow(TierViolationError);
    // 不入库：Subject 下没有任何卡片
    const subject = await h.store.findSubject({ kind: 'WEB_SOURCE', canonical: 'risk:mandalay-quake-2026-08' });
    expect(subject).toBeNull();
  });

  it('B 类两源交叉印证后可入库（聚类输出的独立来源数是分层判定的输入）', async () => {
    const secondHtml =
      '<article><h1>Quake near Mandalay hits warehouses</h1>' +
      '<p>A 5.8 magnitude earthquake struck near Mandalay on 2026-08-03. ' +
      'Several warehouses were damaged and trucking routes disrupted, ' +
      'the disaster management department said in an advisory.</p></article>';
    h.registry.register(makeSource({ id: 'media-1', tier: 'B' }));
    h.registry.register(makeSource({ id: 'media-2', tier: 'B' }));
    h.crawler.addFixture({
      url: 'https://example.com/media-1',
      text: RISK_HTML,
      items: [{ title: 'Earthquake damages warehouses in Mandalay', url: 'https://example.com/media-1/a', publishedAt: '2026-08-03', excerpt: null }],
    });
    h.crawler.addFixture({
      url: 'https://example.com/media-2',
      text: secondHtml,
      items: [{ title: 'Quake near Mandalay hits warehouses', url: 'https://example.com/media-2/a', publishedAt: '2026-08-03', excerpt: null }],
    });
    const extractor: LlmExtractor = {
      extract: async (input) => {
        const base = riskExtraction(input.independentSourceCount);
        if (input.url.includes('media-2')) {
          return {
            ...base,
            fields: {
              headline: { value: 'Quake near Mandalay hits warehouses', sourceExcerpt: 'Quake near Mandalay hits warehouses' },
              summaryZh: {
                value: '曼德勒附近 5.8 级地震致多处仓库受损',
                sourceExcerpt: 'Several warehouses were damaged and trucking routes disrupted',
              },
              officialSource: { value: 'disaster management department', sourceExcerpt: 'the disaster management department said' },
              issuedAt: { value: '2026-08-03', sourceExcerpt: 'on 2026-08-03' },
            },
          };
        }
        return base;
      },
    };
    const pipeline = new MonitorPipeline(h.deps(extractor));
    // 第一源到达时交叉印证不足：抛 TierViolationError，但聚类已记录该来源。
    await expect(pipeline.runSource('media-1', { subject: RISK_SUBJECT })).rejects.toThrow(
      TierViolationError,
    );
    // 第二家独立报道到达：聚类归并为同一事件，独立来源数 = 2，放行入库。
    const second = await pipeline.runSource('media-2', { subject: RISK_SUBJECT });
    const r = second.results[0];
    expect(r?.kind === 'SKIPPED' ? `SKIPPED:${r.reason}:${r.detail}` : 'STORED').toBe('STORED');
    if (r?.kind !== 'STORED') return;
    expect(r.cluster.independentSourceCount).toBe(2);
    expect(r.card.payload.type).toBe('RISK');
    expect(r.card.provenance).toBe('REPORTED');
  });

  it('D 类永不发布：即使内容完整也 SKIPPED（TIER_NOT_ALLOWED），不入库不抛错', async () => {
    h.registry.register(makeSource({ id: 'social-1', tier: 'D', category: 'SOCIAL' }));
    h.crawler.addFixture({
      url: 'https://example.com/social-1',
      text: REGULATION_HTML,
      items: [{ title: 't', url: 'https://example.com/social-1/a', publishedAt: '2026-08-01', excerpt: null }],
    });
    const pipeline = new MonitorPipeline(h.deps(fixedExtractor(regulationExtraction())));
    const out = await pipeline.runSource('social-1', { subject: SUBJECT_TARGET });
    const r = out.results[0];
    expect(r?.kind).toBe('SKIPPED');
    if (r?.kind === 'SKIPPED') {
      expect(r.reason).toBe('TIER_NOT_ALLOWED');
    }
    const subject = await h.store.findSubject({ kind: 'REGULATION_DOC', canonical: 'reg:moc:52-2026' });
    expect(subject).toBeNull();
    // 无记录事件已埋点（内容到达但无法产出）
    expect(h.analytics.byKind('NO_RECORD').length).toBeGreaterThan(0);
  });

  it('桌产四类的层级门槛映射存在且收紧方向正确', () => {
    // 法规与汇率只信 A 类；风险/物流放宽但不接受 D 类。
    expect(ALLOWED_TIERS_BY_CARD_TYPE.REGULATION).toEqual(['A']);
    expect(ALLOWED_TIERS_BY_CARD_TYPE.RATE).toEqual(['A']);
    expect(ALLOWED_TIERS_BY_CARD_TYPE.RISK).not.toContain('D');
    expect(ALLOWED_TIERS_BY_CARD_TYPE.LOGISTICS).not.toContain('D');
  });
});

describe('Pipeline — 校验与 provenance', () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  it('excerpt 无法在原文定位的字段被置 null；必填字段幻觉则整篇跳过（铁律 8）', async () => {
    h.registry.register(makeSource({ id: 'gov-1', tier: 'A', category: 'GOVERNMENT' }));
    h.crawler.addFixture({
      url: 'https://example.com/gov-1',
      text: REGULATION_HTML,
      items: [{ title: 't', url: 'https://example.com/gov-1/a', publishedAt: '2026-08-01', excerpt: null }],
    });
    const hallucinated = regulationExtraction();
    // title 的片段在原文不存在 —— 必填字段幻觉
    const bad: ExtractionResult = {
      ...hallucinated,
      fields: {
        ...hallucinated.fields,
        title: { value: '虚构标题', sourceExcerpt: '这一段根本不在原文里' },
      },
    };
    const pipeline = new MonitorPipeline(h.deps(fixedExtractor(bad)));
    const out = await pipeline.runSource('gov-1', { subject: SUBJECT_TARGET });
    const r = out.results[0];
    expect(r?.kind).toBe('SKIPPED');
    if (r?.kind === 'SKIPPED') expect(r.reason).toBe('MISSING_FIELD');
  });

  it('入库卡片的 provenance 一律 REPORTED，永不 OBSERVED（铁律 2）', async () => {
    h.registry.register(makeSource({ id: 'gov-1', tier: 'A', category: 'GOVERNMENT' }));
    h.crawler.addFixture({
      url: 'https://example.com/gov-1',
      text: REGULATION_HTML,
      items: [{ title: 't', url: 'https://example.com/gov-1/a', publishedAt: '2026-08-01', excerpt: null }],
    });
    const pipeline = new MonitorPipeline(h.deps(fixedExtractor(regulationExtraction())));
    const out = await pipeline.runSource('gov-1', { subject: SUBJECT_TARGET });
    const r = out.results[0];
    expect(r?.kind).toBe('STORED');
    if (r?.kind !== 'STORED') return;
    expect(r.card.provenance).toBe('REPORTED');
    expect(r.card.subjectId).toBeTruthy();
    // REGULATION 必填 sourceRef，由 Store 层再校验一次（缺了会抛 MissingSourceError）
    expect(r.card.sourceRef).not.toBeNull();
    // 法规数字逐个绑定原文片段（铁律 4 的上游形态）
    if (r.card.payload.type === 'REGULATION') {
      expect(r.card.payload.data.figures).toHaveLength(1);
      expect(REGULATION_HTML).toContain(r.card.payload.data.figures[0]!.sourceExcerpt);
    }
  });

  it('observedAt 取原文标注日期，而非抓取时间', async () => {
    h.registry.register(makeSource({ id: 'gov-1', tier: 'A', category: 'GOVERNMENT' }));
    h.crawler.addFixture({
      url: 'https://example.com/gov-1',
      text: REGULATION_HTML,
      items: [{ title: 't', url: 'https://example.com/gov-1/a', publishedAt: '2026-08-01', excerpt: null }],
    });
    const pipeline = new MonitorPipeline(h.deps(fixedExtractor(regulationExtraction())));
    const out = await pipeline.runSource('gov-1', { subject: SUBJECT_TARGET });
    const r = out.results[0];
    if (r?.kind !== 'STORED') throw new Error('应入库');
    expect(r.card.observedAt.toISOString().startsWith('2026-08-01')).toBe(true);
  });
});

describe('Pipeline — 无日期内容降级（禁止静默当作真实观察时间）', () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  it('publishedAt 为 null 且未声明充数：跳过并记 NO_DATE', async () => {
    h.registry.register(makeSource({ id: 'gov-1', tier: 'A', category: 'GOVERNMENT' }));
    h.crawler.addFixture({
      url: 'https://example.com/gov-1',
      text: REGULATION_HTML,
      items: [{ title: 't', url: 'https://example.com/gov-1/a', publishedAt: null, excerpt: null }],
    });
    const pipeline = new MonitorPipeline(h.deps(fixedExtractor(regulationExtraction())));
    const out = await pipeline.runSource('gov-1', { subject: SUBJECT_TARGET });
    const r = out.results[0];
    expect(r?.kind).toBe('SKIPPED');
    if (r?.kind === 'SKIPPED') expect(r.reason).toBe('NO_DATE');
  });

  it('声明充数后以 fetchedAt 入库，并在卡片上标注「日期由抓取时间充数」', async () => {
    h.registry.register(makeSource({ id: 'gov-1', tier: 'A', category: 'GOVERNMENT' }));
    h.crawler.addFixture({
      url: 'https://example.com/gov-1',
      text: REGULATION_HTML,
      items: [{ title: 't', url: 'https://example.com/gov-1/a', publishedAt: null, excerpt: null }],
    });
    const pipeline = new MonitorPipeline(h.deps(fixedExtractor(regulationExtraction())));
    const out = await pipeline.runSource('gov-1', {
      subject: SUBJECT_TARGET,
      allowObservedAtFallback: true,
    });
    const r = out.results[0];
    expect(r?.kind).toBe('STORED');
    if (r?.kind !== 'STORED') return;
    expect(r.card.location?.market).toContain('日期由抓取时间充数');
  });
});

describe('assemblePayload — 确定性装配', () => {
  it('REGULATION：非法日期降级为 null，figure 无片段不进 figures', () => {
    const r: ExtractionResult = {
      cardType: 'REGULATION',
      independentSourceCount: 1,
      fields: {
        title: { value: 't', sourceExcerpt: 't' },
        summaryZh: { value: 's', sourceExcerpt: 's' },
        issuedAt: { value: '近日', sourceExcerpt: '近日' }, // 非 ISO，禁止推断
        'figure.good': { value: '5', sourceExcerpt: '5 items' },
        'figure.bad': { value: null, sourceExcerpt: null },
      },
    };
    const p = assemblePayload(r);
    if (p.type !== 'REGULATION') throw new Error('类型不符');
    expect(p.data.issuedAt).toBeNull();
    expect(p.data.figures).toHaveLength(1);
    expect(p.data.figures[0]?.label).toBe('good');
  });

  it('LOGISTICS：非法枚举值降级 UNKNOWN', () => {
    const p = assemblePayload({
      cardType: 'LOGISTICS',
      independentSourceCount: 1,
      fields: {
        summaryZh: { value: '口岸拥堵', sourceExcerpt: 'x' },
        gateStatus: { value: '半开半闭', sourceExcerpt: 'x' },
        waitHours: { value: 6, sourceExcerpt: 'x' },
      },
    });
    if (p.type !== 'LOGISTICS') throw new Error('类型不符');
    expect(p.data.gateStatus).toBe('UNKNOWN');
    expect(p.data.waitHours).toBe(6);
  });

  it('RATE：数值非法按缺字段拒绝（宁缺毋滥）', () => {
    expect(() =>
      assemblePayload({
        cardType: 'RATE',
        independentSourceCount: 1,
        fields: {
          rate: { value: '约两千一', sourceExcerpt: 'x' },
          channel: { value: 'OFFICIAL', sourceExcerpt: 'x' },
        },
      }),
    ).toThrow();
  });
});

describe('SourceRegistry — 源站白名单与健康监控', () => {
  it('登记/启停/列表；连续失败源进入 unhealthy 清单', async () => {
    const crawler = new MockCrawlerService();
    const registry = new SourceRegistry(crawler);
    registry.register(makeSource({ id: 'ok-1', tier: 'A' }));
    registry.register(makeSource({ id: 'bad-1', tier: 'B' }));
    expect(registry.listEnabled()).toHaveLength(2);

    // bad-1 连续失败：无 fixture 的 URL 触发 FAILED 并记入健康日志
    for (let i = 0; i < 3; i += 1) {
      unwrap(await crawler.submit({ sourceId: 'bad-1', url: 'https://no-fixture.example.com' }));
    }
    await registry.refreshHealth();
    const bad = registry.get('bad-1');
    expect(bad?.health.consecutiveFail).toBe(3);
    expect(registry.unhealthy(3).map((s) => s.id)).toEqual(['bad-1']);

    registry.setEnabled('bad-1', false);
    expect(registry.listEnabled().map((s) => s.id)).toEqual(['ok-1']);
    expect(() => registry.setEnabled('ghost', true)).toThrow(UnknownSourceError);
  });
});
