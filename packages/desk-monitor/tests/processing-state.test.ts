import { createHash } from 'node:crypto';
import { describe, expect, it, beforeEach } from 'vitest';
import {
  MemoryArchive,
  MemoryProcessingLedger,
  MemoryOperationalAudit,
  MemoryProductAnalytics,
  MemoryStore,
  processingKeyOf,
  type Archive,
  type CardId,
  type ProcessingFailure,
  type ProcessingIntent,
  type ProcessingLedger,
  type ProcessingRecord,
  type SnapshotId,
  type Store,
  type FactCard,
  type FactCardDraft,
} from '@xcrossify/core';
import {
  MockCrawlerService,
  TierViolationError,
  unwrap,
  type Source,
} from '@xcrossify/crawler-client';
import {
  Deduplicator,
  MonitorPipeline,
  SourceRegistry,
  type ExtractionResult,
  type IngestInput,
  type LlmExtractor,
  type MonitorPipelineDeps,
} from '../src/index.js';

/**
 * P0-01 — 可持久化处理状态：崩溃/失败边界故障注入测试。
 *
 * 验收目标：
 *   1. 抽卡之后、durable 卡片写入之前失败 —— 保持可重试（FAILED_RETRYABLE）；
 *   2. 重复重试不产生重复的 durable 结果（幂等键 + 内容寻址卡片）；
 *   3. 崩溃边界：进程死在「卡片已写入但完成标记未持久化」时，
 *      恢复后不得重复入库，也不得把可重试失败误判为 UNCHANGED。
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

/** 台账幂等键 —— rawHash 与 MockCrawlerService 同算法（SHA-256(document.text)）。 */
function keyFor(sourceId: string, text: string): string {
  return processingKeyOf(sourceId, createHash('sha256').update(text).digest('hex'));
}

interface Harness {
  store: MemoryStore;
  archive: MemoryArchive;
  ledger: MemoryProcessingLedger;
  crawler: MockCrawlerService;
  registry: SourceRegistry;
  dedup: Deduplicator;
  analytics: MemoryProductAnalytics;
  audit: MemoryOperationalAudit;
  deps: (
    extractor: LlmExtractor,
    over?: { store?: Store; archive?: Archive; ledger?: ProcessingLedger },
  ) => MonitorPipelineDeps;
}

function harness(): Harness {
  const store = new MemoryStore();
  const archive = new MemoryArchive();
  const ledger = new MemoryProcessingLedger();
  const crawler = new MockCrawlerService();
  const registry = new SourceRegistry(crawler);
  const dedup = new Deduplicator();
  // P0-07 分流：漏斗计数进产品分析通道，源站/URL/细节进受限审计通道。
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
    deps: (extractor, over) => ({
      store: over?.store ?? store,
      archive: over?.archive ?? archive,
      ledger: over?.ledger ?? ledger,
      crawler,
      registry,
      dedup,
      extractor,
      analytics,
      audit,
    }),
  };
}

/** 注册 A 类政府源 + 法规 fixture。 */
function registerGovSource(h: Harness, publishedAt: string | null = '2026-08-01'): void {
  h.registry.register(makeSource({ id: 'gov-1', tier: 'A', category: 'GOVERNMENT' }));
  h.crawler.addFixture({
    url: 'https://example.com/gov-1',
    text: REGULATION_HTML,
    items: [
      {
        title: 'Import tariff notification 52/2026',
        url: 'https://example.com/gov-1/a',
        publishedAt,
        excerpt: null,
      },
    ],
  });
}

/** putCard 首次调用抛错的 Store 包装 —— 模拟「抽卡之后、durable 写入之前」的存储故障。 */
class FlakyStore implements Store {
  private failNext = true;
  constructor(private readonly inner: MemoryStore) {}
  findSubject: Store['findSubject'] = (l) => this.inner.findSubject(l);
  ensureSubject: Store['ensureSubject'] = (d, o) => this.inner.ensureSubject(d, o);
  getSubject: Store['getSubject'] = (id) => this.inner.getSubject(id);
  addAlias: Store['addAlias'] = (id, a) => this.inner.addAlias(id, a);
  getCard: Store['getCard'] = (id) => this.inner.getCard(id);
  supersede: Store['supersede'] = (id, d) => this.inner.supersede(id, d);
  series: Store['series'] = (q) => this.inner.series(q);
  asOf: Store['asOf'] = (q) => this.inner.asOf(q);
  newest: Store['newest'] = (id) => this.inner.newest(id);
  async putCard(draft: FactCardDraft): Promise<FactCard> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('模拟存储故障：数据库连接中断');
    }
    return this.inner.putCard(draft);
  }
}

/** put 首次调用抛错的 Archive 包装 —— 模拟存档阶段（RECEIVED 之后）失败。 */
class FlakyArchive implements Archive {
  private failNext = true;
  constructor(private readonly inner: MemoryArchive) {}
  get: Archive['get'] = (id) => this.inner.get(id);
  has: Archive['has'] = (id) => this.inner.has(id);
  async put(input: Parameters<Archive['put']>[0]): ReturnType<Archive['put']> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('模拟存档故障：写入超时');
    }
    return this.inner.put(input);
  }
}

/**
 * 在「完成标记持久化」边界模拟进程崩溃：
 * 卡片已被管线真实写入（durable），但 completeStored 与随后的失败登记
 * 都随进程死亡 —— 台账停留在 PROCESSING，与真实崩溃现场一致。
 */
class CrashAtCompletionLedger implements ProcessingLedger {
  private alive = true;
  constructor(private readonly inner: ProcessingLedger) {}
  receive(intent: ProcessingIntent): Promise<ProcessingRecord> {
    return this.inner.receive(intent);
  }
  begin(key: string, parts: { snapshotId: SnapshotId }): Promise<ProcessingRecord | null> {
    return this.inner.begin(key, parts);
  }
  completeSkipped(key: string, reason: string): Promise<ProcessingRecord> {
    return this.inner.completeSkipped(key, reason);
  }
  failTerminal(key: string, failure: ProcessingFailure): Promise<ProcessingRecord> {
    return this.inner.failTerminal(key, failure);
  }
  get(key: string): Promise<ProcessingRecord | null> {
    return this.inner.get(key);
  }
  async completeStored(key: string, cardId: CardId): Promise<ProcessingRecord> {
    if (this.alive) {
      this.alive = false;
      throw new Error('模拟进程崩溃：完成标记未持久化');
    }
    return this.inner.completeStored(key, cardId);
  }
  async failRetryable(key: string, failure: ProcessingFailure): Promise<ProcessingRecord> {
    if (!this.alive) throw new Error('模拟进程崩溃：失败登记也无法持久化');
    return this.inner.failRetryable(key, failure);
  }
}

describe('P0-01 — 失败后可重试（不静默变成 UNCHANGED）', () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  it('抽卡调用崩溃：记 FAILED_RETRYABLE，重试后 STORED，且只有一张卡', async () => {
    registerGovSource(h);
    let calls = 0;
    const crashing: LlmExtractor = {
      extract: async () => {
        calls += 1;
        if (calls === 1) throw new Error('模拟 LLM 服务超时');
        return regulationExtraction();
      },
    };
    const pipeline = new MonitorPipeline(h.deps(crashing));
    const key = keyFor('gov-1', REGULATION_HTML);

    // 第一次：抽卡崩溃 —— 错误如实上抛，台账记 FAILED_RETRYABLE
    await expect(pipeline.runSource('gov-1', { subject: SUBJECT_TARGET })).rejects.toThrow(
      '模拟 LLM 服务超时',
    );
    const rec = await h.ledger.get(key);
    expect(rec!.state).toBe('FAILED_RETRYABLE');
    expect(rec!.failure?.code).toBe('EXTRACTION_ERROR');

    // 重试：同内容再次到达 —— 不是 UNCHANGED，而是真正重跑并入库
    const second = await pipeline.runSource('gov-1', { subject: SUBJECT_TARGET });
    expect(second.results[0]?.kind).toBe('STORED');
    expect(calls).toBe(2);

    const stored = second.results[0];
    if (stored?.kind !== 'STORED') throw new Error('应入库');
    const cards = await h.store.series({ subjectId: stored.card.subjectId });
    expect(cards).toHaveLength(1);
    const done = await h.ledger.get(key);
    expect(done!.state).toBe('STORED');
    expect(done!.attempts).toBe(2);
    expect(done!.cardId).toBe(stored.card.id);
  });

  it('抽卡成功但 durable 写入失败（存储故障）：FAILED_RETRYABLE，重试 STORED 且不重复入库', async () => {
    registerGovSource(h);
    const flaky = new FlakyStore(h.store);
    const pipeline = new MonitorPipeline(
      h.deps({ extract: async () => regulationExtraction() }, { store: flaky }),
    );
    const key = keyFor('gov-1', REGULATION_HTML);

    await expect(pipeline.runSource('gov-1', { subject: SUBJECT_TARGET })).rejects.toThrow(
      '模拟存储故障',
    );
    expect((await h.ledger.get(key))!.state).toBe('FAILED_RETRYABLE');
    // 失败时不得有任何卡片残留
    const subject = await h.store.findSubject({
      kind: 'REGULATION_DOC',
      canonical: 'reg:moc:52-2026',
    });
    if (subject) {
      expect(await h.store.series({ subjectId: subject.id })).toHaveLength(0);
    }

    const second = await pipeline.runSource('gov-1', { subject: SUBJECT_TARGET });
    expect(second.results[0]?.kind).toBe('STORED');
    const stored = second.results[0];
    if (stored?.kind !== 'STORED') throw new Error('应入库');
    expect(await h.store.series({ subjectId: stored.card.subjectId })).toHaveLength(1);

    // 第三次到达：终态短路为 UNCHANGED，不重复入库
    const third = await pipeline.runSource('gov-1', { subject: SUBJECT_TARGET });
    expect(third.results[0]?.kind).toBe('UNCHANGED');
    expect(await h.store.series({ subjectId: stored.card.subjectId })).toHaveLength(1);
  });

  it('存档阶段失败：RECEIVED 记为 FAILED_RETRYABLE，重试走完全程', async () => {
    registerGovSource(h);
    const flakyArchive = new FlakyArchive(h.archive);
    const pipeline = new MonitorPipeline(
      h.deps({ extract: async () => regulationExtraction() }, { archive: flakyArchive }),
    );
    const key = keyFor('gov-1', REGULATION_HTML);

    await expect(pipeline.runSource('gov-1', { subject: SUBJECT_TARGET })).rejects.toThrow(
      '模拟存档故障',
    );
    const rec = await h.ledger.get(key);
    expect(rec!.state).toBe('FAILED_RETRYABLE');
    expect(rec!.failure?.code).toBe('ARCHIVE_ERROR');

    const second = await pipeline.runSource('gov-1', { subject: SUBJECT_TARGET });
    expect(second.results[0]?.kind).toBe('STORED');
    expect((await h.ledger.get(key))!.state).toBe('STORED');
  });
});

describe('P0-01 — 崩溃边界与幂等', () => {
  let h: Harness;
  beforeEach(() => {
    h = harness();
  });

  it('进程死在「卡片已写入、完成标记未持久化」：恢复后 STORED，不重复入库', async () => {
    registerGovSource(h);
    let extractCalls = 0;
    const counting: LlmExtractor = {
      extract: async () => {
        extractCalls += 1;
        return regulationExtraction();
      },
    };
    const crashLedger = new CrashAtCompletionLedger(h.ledger);
    const pipeline = new MonitorPipeline(h.deps(counting, { ledger: crashLedger }));
    const key = keyFor('gov-1', REGULATION_HTML);

    // 第一次：卡片真实写入，完成标记随进程死亡 —— 台账留在 PROCESSING（真实崩溃现场）
    await expect(pipeline.runSource('gov-1', { subject: SUBJECT_TARGET })).rejects.toThrow();
    const crashed = await h.ledger.get(key);
    expect(crashed!.state).toBe('PROCESSING');
    expect(crashed!.attempts).toBe(1);

    // 「重启后的进程」：同内容再次到达，台账恢复崩溃现场，重跑但命中幂等
    const recovered = await pipeline.runSource('gov-1', { subject: SUBJECT_TARGET });
    expect(recovered.results[0]?.kind).toBe('STORED');
    const stored = recovered.results[0];
    if (stored?.kind !== 'STORED') throw new Error('应入库');

    // 幂等：内容寻址卡片只存在一张（重试没有产生重复的 durable 结果）
    expect(await h.store.series({ subjectId: stored.card.subjectId })).toHaveLength(1);
    const done = await h.ledger.get(key);
    expect(done!.state).toBe('STORED');
    expect(done!.attempts).toBe(2);
    expect(extractCalls).toBe(2);
  });

  it('确定性跳过是终态成功：SKIPPED 落账，重复到达短路 UNCHANGED 且不重抽', async () => {
    h.registry.register(makeSource({ id: 'social-1', tier: 'D', category: 'SOCIAL' }));
    h.crawler.addFixture({
      url: 'https://example.com/social-1',
      text: REGULATION_HTML,
      items: [{ title: 't', url: 'https://example.com/social-1/a', publishedAt: '2026-08-01', excerpt: null }],
    });
    let extractCalls = 0;
    const counting: LlmExtractor = {
      extract: async () => {
        extractCalls += 1;
        return regulationExtraction();
      },
    };
    const pipeline = new MonitorPipeline(h.deps(counting));
    const key = keyFor('social-1', REGULATION_HTML);

    const first = await pipeline.runSource('social-1', { subject: SUBJECT_TARGET });
    expect(first.results[0]?.kind).toBe('SKIPPED');
    const rec = await h.ledger.get(key);
    expect(rec!.state).toBe('SKIPPED');
    expect(rec!.skipReason).toBe('TIER_NOT_ALLOWED');

    const second = await pipeline.runSource('social-1', { subject: SUBJECT_TARGET });
    expect(second.results[0]?.kind).toBe('UNCHANGED');
    expect(extractCalls).toBe(1);
    expect((await h.ledger.get(key))!.attempts).toBe(1);
  });

  it('终态失败不重试：确定性违例记 FAILED_TERMINAL，重复到达回报 FAILED 且不重抽', async () => {
    // publishedAt 远超时钟容忍窗口 —— putCard 的 FutureObservationError 是确定性违例，
    // 同样输入重试必然同样失败，必须落 FAILED_TERMINAL 而非无限重试。
    registerGovSource(h, '2099-01-01');
    let extractCalls = 0;
    const counting: LlmExtractor = {
      extract: async () => {
        extractCalls += 1;
        return regulationExtraction();
      },
    };
    const pipeline = new MonitorPipeline(h.deps(counting));
    const key = keyFor('gov-1', REGULATION_HTML);

    await expect(pipeline.runSource('gov-1', { subject: SUBJECT_TARGET })).rejects.toThrow();
    const rec = await h.ledger.get(key);
    expect(rec!.state).toBe('FAILED_TERMINAL');
    expect(rec!.failure?.code).toBe('FutureObservationError');

    const again = await pipeline.runSource('gov-1', { subject: SUBJECT_TARGET });
    const out = again.results[0];
    expect(out?.kind).toBe('FAILED');
    if (out?.kind === 'FAILED') {
      expect(out.failure.code).toBe('FutureObservationError');
    }
    expect(extractCalls).toBe(1);
    expect((await h.ledger.get(key))!.attempts).toBe(1);
  });
});

describe('P0-01 — 分层不足的失败保持可重试', () => {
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

  it('B 类单源 TierViolationError 落 FAILED_RETRYABLE；第二源到达后重试第一源可入库', async () => {
    const secondHtml =
      '<article><h1>Quake near Mandalay hits warehouses</h1>' +
      '<p>A 5.8 magnitude earthquake struck near Mandalay on 2026-08-03. ' +
      'Several warehouses were damaged and trucking routes disrupted, ' +
      'the disaster management department said in an advisory.</p></article>';
    const h = harness();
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
    const honest: LlmExtractor = {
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
    const pipeline = new MonitorPipeline(h.deps(honest));

    // 第一源：交叉印证不足 —— 错误上抛，且台账记 FAILED_RETRYABLE（不是 UNCHANGED）
    await expect(pipeline.runSource('media-1', { subject: RISK_SUBJECT })).rejects.toThrow(
      TierViolationError,
    );
    const key1 = keyFor('media-1', RISK_HTML);
    expect((await h.ledger.get(key1))!.state).toBe('FAILED_RETRYABLE');

    // 第二源到达：独立来源数 = 2，入库
    const second = await pipeline.runSource('media-2', { subject: RISK_SUBJECT });
    expect(second.results[0]?.kind).toBe('STORED');

    // 重试第一源内容：FAILED_RETRYABLE 被重新认领，分层通过，入库
    const retried = await pipeline.runSource('media-1', { subject: RISK_SUBJECT });
    const r = retried.results[0];
    expect(r?.kind === 'SKIPPED' ? `SKIPPED:${r.reason}:${r.detail}` : r?.kind).toBe('STORED');
    expect((await h.ledger.get(key1))!.state).toBe('STORED');
  });
});
