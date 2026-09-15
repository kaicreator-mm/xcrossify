/**
 * 助手（模块 8）测试。
 *
 * 重点不是 happy path，而是「违反不变量必须失败」：
 *   - Subject 查不到必须是 null（铁律 7/8），不得模糊命中
 *   - 拒答主题绝不触发查询与 QUERY 埋点
 *   - NO_RECORD 回复必须携带最近采集时间且禁止推断填充
 *   - 过期数据不得作为当前值呈现（铁律 3，判定在 core 查询层）
 *   - 用户原文绝不进分析事件（P0-07），只进 MissLog（日粒度、无身份）
 */
import { describe, expect, it } from 'vitest';
import {
  dayBucketOf,
  MemoryMissLog,
  MemoryProductAnalytics,
  MemoryStore,
  observeFresh,
  type ObserverId,
  type Subject,
} from '@xcrossify/core';
import {
  Assistant,
  noRecordText,
  parseDateText,
  QueryExecutor,
  RuleBasedIntentClassifier,
  SubjectMatcher,
  type QueryIntent,
  type SubjectLexiconEntry,
} from '../src/index.js';

// 测试侧无公开 ObserverId 构造入口；观察者身份只是归因标签，不参与不变量判定。
const OBSERVER = 'staff-test' as ObserverId;
const EVIDENCE = [{ kind: 'PHOTO' as const, snapshotId: '0'.repeat(64) as never }];

/** 固定「现在」：2026-08-09 本地时间，所有相对日期断言以此为锚。 */
const NOW = new Date(2026, 7, 9, 12, 0, 0);
const daysAgo = (n: number): Date => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000);

// ---------------------------------------------------------------------------
// 测试夹具
// ---------------------------------------------------------------------------

const LEXICON: readonly SubjectLexiconEntry[] = [
  {
    kind: 'PRICE_ITEM',
    canonical: 'price:sesame.black:yangon.bayinnaung:A',
    aliases: ['黑芝麻', '芝麻'],
    displayName: '黑芝麻',
  },
  {
    kind: 'BUS_ROUTE',
    canonical: 'bus:yangon:mandalay:any',
    aliases: ['仰光到曼德勒', '仰光-曼德勒', '仰光曼德勒'],
    displayName: '仰光-曼德勒大巴',
  },
];

async function seedStore() {
  const store = new MemoryStore();
  const sesame = await store.ensureSubject({
    kind: 'PRICE_ITEM',
    canonical: 'price:sesame.black:yangon.bayinnaung:A',
    attrs: {
      kind: 'PRICE_ITEM',
      category: 'sesame.black',
      market: 'yangon.bayinnaung',
      grade: 'A',
    },
  });
  const bus = await store.ensureSubject({
    kind: 'BUS_ROUTE',
    canonical: 'bus:yangon:mandalay:any',
    attrs: { kind: 'BUS_ROUTE', origin: 'yangon', destination: 'mandalay' },
  });
  return { store, sesame, bus };
}

async function putPrice(store: MemoryStore, subject: Subject, observedAt: Date, amount: number) {
  return store.putCard({
    subjectId: subject.id,
    payload: {
      type: 'PRICE',
      data: { amount, currency: 'MMK', perAmount: 1, perUnit: 'viss', tradeLevel: 'WHOLESALE' },
    },
    provenance: observeFresh(),
    observedAt,
    observerId: OBSERVER,
    evidence: EVIDENCE,
  });
}

async function putFare(store: MemoryStore, subject: Subject, observedAt: Date, fare: number) {
  return store.putCard({
    subjectId: subject.id,
    payload: {
      type: 'TRANSPORT',
      data: { operator: 'Test Express', departures: ['08:00'], fareAmount: fare },
    },
    provenance: observeFresh(),
    observedAt,
    observerId: OBSERVER,
  });
}

/**
 * P0-07 后埋点分两条通道：去标识产品分析（analytics）+ 未命中原文
 * （missLog，日粒度、无身份）。原文与身份都不在分析事件里。
 */
interface Channels {
  readonly analytics: MemoryProductAnalytics;
  readonly missLog: MemoryMissLog;
}

function newChannels(): Channels {
  return { analytics: new MemoryProductAnalytics(), missLog: new MemoryMissLog() };
}

function makeAssistant(store: MemoryStore, channels: Channels) {
  return new Assistant(store, new RuleBasedIntentClassifier(() => NOW), {
    analytics: channels.analytics,
    missLog: channels.missLog,
    lexicon: LEXICON,
  });
}

// ---------------------------------------------------------------------------
// parseDateText
// ---------------------------------------------------------------------------

describe('parseDateText', () => {
  it('解析 ISO 与中文全日期', () => {
    expect(parseDateText('2026-07-15', NOW)).toEqual(new Date(2026, 6, 15));
    expect(parseDateText('2026年3月5日', NOW)).toEqual(new Date(2026, 2, 5));
  });

  it('「M月D日」补当前年份；尚未到达的日历日解释为去年', () => {
    expect(parseDateText('3月5日', NOW)).toEqual(new Date(2026, 2, 5));
    // NOW 是 8 月：12月1日 在今年尚未到达，应解释为 2025-12-01。
    expect(parseDateText('12月1日', NOW)).toEqual(new Date(2025, 11, 1));
  });

  it('带时分秒与带时区后缀的 ISO 按精确时间解析', () => {
    expect(parseDateText('2026-08-09T10:30:00', NOW)).toEqual(new Date(2026, 7, 9, 10, 30, 0));
    const zoned = parseDateText('2026-08-09T10:30:00.000Z', NOW);
    expect(zoned?.getTime()).toBe(Date.UTC(2026, 7, 9, 10, 30, 0));
  });

  it('非法日期与无日期返回 null，禁止顺延或猜测', () => {
    expect(parseDateText('2026-02-30', NOW)).toBeNull();
    expect(parseDateText('2026-13-01', NOW)).toBeNull();
    expect(parseDateText('2026-08-09T25:00', NOW)).toBeNull();
    expect(parseDateText('改天', NOW)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// RuleBasedIntentClassifier
// ---------------------------------------------------------------------------

describe('RuleBasedIntentClassifier', () => {
  const classifier = new RuleBasedIntentClassifier(() => NOW);

  it('「今天黑芝麻价格多少」→ LATEST', async () => {
    const intent = await classifier.classify('今天黑芝麻价格多少');
    expect(intent).toEqual({ kind: 'LATEST', subjectHint: '今天黑芝麻价格多少' });
  });

  it('「3月到5月黑芝麻价格走势」→ SERIES（显式区间）', async () => {
    const intent = await classifier.classify('3月到5月黑芝麻价格走势');
    expect(intent.kind).toBe('SERIES');
    if (intent.kind !== 'SERIES') return;
    expect(intent.range).toEqual({ from: '2026-03-01', to: '2026-05-31' });
  });

  it('「最近30天汇率变化」→ SERIES（相对天数）', async () => {
    const intent = await classifier.classify('最近30天美元汇率变化');
    expect(intent).toEqual({ kind: 'SERIES', subjectHint: '最近30天美元汇率变化', range: { days: 30 } });
  });

  it('「7月15日你们当时报的是多少」→ AS_OF', async () => {
    const intent = await classifier.classify('7月15日你们当时报的是多少');
    expect(intent).toEqual({ kind: 'AS_OF', subjectHint: '7月15日你们当时报的是多少', at: '2026-07-15T00:00:00' });
  });

  it('「当时」但无明确日期 → OUT_OF_SCOPE（不得猜日期）', async () => {
    const intent = await classifier.classify('你们当时说的是多少');
    expect(intent.kind).toBe('OUT_OF_SCOPE');
  });

  it.each([
    ['现在去妙瓦底安全吗', 'SAFETY_ASSESSMENT'],
    ['黑芝麻值得投资吗', 'INVESTMENT_ADVICE'],
    ['这样操作合法吗', 'LEGAL_OPINION'],
    ['这家供应商靠谱吗', 'SUPPLIER_TRUSTWORTHINESS'],
  ])('拒答主题：%s → OUT_OF_SCOPE(%s)', async (text, topic) => {
    const intent = await classifier.classify(text);
    expect(intent.kind).toBe('OUT_OF_SCOPE');
    if (intent.kind === 'OUT_OF_SCOPE') expect(intent.reason).toContain(topic);
  });
});

// ---------------------------------------------------------------------------
// SubjectMatcher
// ---------------------------------------------------------------------------

describe('SubjectMatcher', () => {
  it('别名精确命中（含问句噪声剥离与最长匹配优先）', async () => {
    const { store, sesame } = await seedStore();
    const matcher = new SubjectMatcher(store, LEXICON);
    const hit = await matcher.match('今天黑芝麻价格多少？');
    expect(hit?.subject.id).toBe(sesame.id);
    // 「黑芝麻」必须赢过「芝麻」—— 否则匹配到错误品类。
    expect(hit?.matchedOn).toBe('黑芝麻');
  });

  it('词典与库中都不存在的词返回 null，不得模糊猜测（铁律 7/8）', async () => {
    const { store } = await seedStore();
    const matcher = new SubjectMatcher(store, LEXICON);
    await expect(matcher.match('牛油果多少钱')).resolves.toBeNull();
    await expect(matcher.match('芝嘛价格')).resolves.toBeNull(); // 错别字不得容错命中
  });

  it('词典有词但库中无 Subject 同样返回 null', async () => {
    const store = new MemoryStore(); // 空库
    const matcher = new SubjectMatcher(store, LEXICON);
    await expect(matcher.match('黑芝麻价格')).resolves.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// QueryExecutor
// ---------------------------------------------------------------------------

describe('QueryExecutor', () => {
  it('LATEST 走 current：返回最新可用卡', async () => {
    const { store, sesame } = await seedStore();
    await putPrice(store, sesame, daysAgo(10), 5000);
    await putPrice(store, sesame, daysAgo(2), 5200);
    const executor = new QueryExecutor(store);
    const reply = await executor.execute(
      { kind: 'LATEST', subjectHint: '黑芝麻' },
      sesame,
      { now: NOW },
    );
    expect(reply.kind).toBe('ANSWER');
    if (reply.kind !== 'ANSWER') return;
    expect(reply.intentKind).toBe('LATEST');
    expect(reply.needsReviewBadge).toBe(false);
    expect(reply.points).toHaveLength(1);
    expect((reply.points[0]?.payload as { amount: number }).amount).toBe(5200);
  });

  it('SERIES 显式区间走 series(subject, from, to)，且不被新鲜期过滤（历史完整）', async () => {
    const { store, sesame } = await seedStore();
    await putPrice(store, sesame, new Date(2026, 2, 10), 4800); // 3月10日
    await putPrice(store, sesame, new Date(2026, 3, 15), 4900); // 4月15日
    await putPrice(store, sesame, new Date(2026, 6, 1), 5100); // 7月1日（区间外）
    const executor = new QueryExecutor(store);
    const reply = await executor.execute(
      {
        kind: 'SERIES',
        subjectHint: '黑芝麻',
        range: { from: '2026-03-01', to: '2026-05-31' },
      },
      sesame,
      { now: NOW },
    );
    expect(reply.kind).toBe('ANSWER');
    if (reply.kind !== 'ANSWER') return;
    expect(reply.points).toHaveLength(2);
    // 两张卡距今均超 30 天新鲜期，必须逐点标注 STALE 而不是被丢弃（铁律 3）。
    expect(reply.points.map((p) => p.freshness)).toEqual(['STALE', 'STALE']);
  });

  it('SERIES 相对天数区间以 now 为锚展开', async () => {
    const { store, sesame } = await seedStore();
    await putPrice(store, sesame, daysAgo(5), 5000);
    await putPrice(store, sesame, daysAgo(40), 4500); // 30 天窗口外
    const executor = new QueryExecutor(store);
    const reply = await executor.execute(
      { kind: 'SERIES', subjectHint: '黑芝麻', range: { days: 30 } },
      sesame,
      { now: NOW },
    );
    expect(reply.kind).toBe('ANSWER');
    if (reply.kind !== 'ANSWER') return;
    expect(reply.points).toHaveLength(1);
  });

  it('AS_OF 走双时态回溯：返回该时刻系统已知的最晚记录', async () => {
    const { store, sesame } = await seedStore();
    const executor = new QueryExecutor(store);
    // asOf 按 recordedAt（真实入库时间）过滤。锚点取「明天零点」：
    // 当前已入库的一切必在其之前（今天入库的记录 recordedAt < 明天零点恒成立），
    // 断言不再依赖毫秒级时序。
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const at = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, '0')}-${String(
      tomorrow.getDate(),
    ).padStart(2, '0')}`;
    const intent: QueryIntent = { kind: 'AS_OF', subjectHint: '黑芝麻', at };

    const before = await executor.execute(intent, sesame);
    expect(before.kind).toBe('NO_RECORD'); // 此刻系统一无所知，禁止推断填充

    await putPrice(store, sesame, new Date(), 5300);
    const after = await executor.execute(intent, sesame);
    expect(after.kind).toBe('ANSWER');
    if (after.kind !== 'ANSWER') return;
    expect((after.points[0]?.payload as { amount: number }).amount).toBe(5300);
  });

  it('无法解析的区间被拒绝执行，不进查询流程', async () => {
    const { store, sesame } = await seedStore();
    const executor = new QueryExecutor(store);
    const bad = await executor.execute(
      { kind: 'SERIES', subjectHint: '黑芝麻', range: { from: '2026-05-01', to: '2026-03-01' } },
      sesame,
      { now: NOW },
    );
    expect(bad.kind).toBe('REFUSAL');
    const zero = await executor.execute(
      { kind: 'SERIES', subjectHint: '黑芝麻', range: { days: 0 } },
      sesame,
      { now: NOW },
    );
    expect(zero.kind).toBe('REFUSAL');
  });
});

// ---------------------------------------------------------------------------
// NoRecordResponder
// ---------------------------------------------------------------------------

describe('NoRecordResponder', () => {
  it('回复包含原因、最近采集时间与实地核实入口', () => {
    const text = noRecordText('黑芝麻', {
      kind: 'NO_RECORD',
      reason: 'ALL_STALE',
      subjectId: null,
      lastKnownObservedAt: new Date(2026, 6, 20),
    });
    expect(text).toContain('黑芝麻');
    expect(text).toContain('超出新鲜期');
    expect(text).toContain('2026-07-20'); // lastKnownObservedAt 必须呈现
    expect(text).toContain('实地核实');
  });

  it('从未采集过时不得编造日期（铁律 8）', () => {
    const text = noRecordText('黑芝麻', {
      kind: 'NO_RECORD',
      reason: 'NO_CARDS',
      subjectId: null,
      lastKnownObservedAt: null,
    });
    expect(text).toContain('还没有任何采集记录');
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });
});

// ---------------------------------------------------------------------------
// Assistant 端到端
// ---------------------------------------------------------------------------

describe('Assistant', () => {
  it('LATEST 命中：记 QUERY(hit=true, ASSISTANT)，strongIntent 为 null', async () => {
    const { store, sesame } = await seedStore();
    await putPrice(store, sesame, daysAgo(1), 5200);
    const channels = newChannels();
    const assistant = makeAssistant(store, channels);

    const reply = await assistant.ask('今天黑芝麻价格多少', { now: NOW });
    expect(reply.kind).toBe('ANSWER');

    const queries = channels.analytics.byKind('QUERY');
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatchObject({
      subjectId: sesame.id,
      hit: true,
      channel: 'ASSISTANT',
      strongIntent: null,
    });
    // P0-07 去标识：分析事件里没有查询原文的字段位。
    expect(queries[0]).not.toHaveProperty('rawText');
  });

  it('BUS_ROUTE 查询：strongIntent=BUS 单独标记（意图信号最强）', async () => {
    const { store, bus } = await seedStore();
    await putFare(store, bus, daysAgo(3), 15000);
    const channels = newChannels();
    const assistant = makeAssistant(store, channels);

    const reply = await assistant.ask('仰光到曼德勒大巴票价多少', { now: NOW });
    expect(reply.kind).toBe('ANSWER');

    const queries = channels.analytics.byKind('QUERY');
    expect(queries).toHaveLength(1);
    expect(queries[0]?.strongIntent).toBe('BUS');
    expect(queries[0]?.hit).toBe(true);
    expect(queries[0]?.channel).toBe('ASSISTANT');
  });

  it('全部超期：NO_RECORD 回复含最近采集时间，QUERY(hit=false) 与编码化 NO_RECORD 落账', async () => {
    const { store, sesame } = await seedStore();
    await putPrice(store, sesame, daysAgo(45), 5000); // PRICE 新鲜期 30 天
    const channels = newChannels();
    const assistant = makeAssistant(store, channels);

    const reply = await assistant.ask('今天黑芝麻价格多少', { now: NOW });
    expect(reply.kind).toBe('NO_RECORD');
    if (reply.kind !== 'NO_RECORD') return;
    expect(reply.text).toContain('黑芝麻');
    expect(reply.text).toContain('实地核实');

    const queries = channels.analytics.byKind('QUERY');
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatchObject({ hit: false, subjectId: sesame.id, channel: 'ASSISTANT' });

    // 两条并存：查询层记「系统缺什么」（ALL_STALE），助手记「用户在找什么」。
    const noRecords = channels.analytics.byKind('NO_RECORD');
    expect(noRecords.map((e) => e.reason).sort()).toEqual(['ALL_STALE', 'QUERY_NO_RECORD']);
    // followUp 由前端在用户动作后补记；模块侧一律 null。
    expect(noRecords.every((e) => e.subjectId === sesame.id && e.followUp === null)).toBe(true);
    // 原文不进分析通道（结构性排除）。
    expect(noRecords.some((e) => Object.hasOwn(e, 'rawText'))).toBe(false);

    // 原文只进 MissLog：日粒度、无身份 —— 需求信号保留，轨迹不保留。
    expect(await channels.missLog.topMisses(dayBucketOf(NOW))).toEqual([
      { text: '今天黑芝麻价格多少', count: 1 },
    ]);
  });

  it('Subject 未命中：NO_RECORD + QUERY(hit=false, subjectId=null)，不编造规范名', async () => {
    const { store } = await seedStore();
    const channels = newChannels();
    const assistant = makeAssistant(store, channels);

    const reply = await assistant.ask('牛油果今天多少钱', { now: NOW });
    expect(reply.kind).toBe('NO_RECORD');
    if (reply.kind !== 'NO_RECORD') return;
    expect(reply.subjectId).toBeNull();
    expect(reply.text).toContain('牛油果今天多少钱'); // label 只能是原文

    const queries = channels.analytics.byKind('QUERY');
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatchObject({ hit: false, subjectId: null, channel: 'ASSISTANT' });
    // 原文只落在 MissLog 的日桶里，不进分析事件。
    expect(queries[0]).not.toHaveProperty('rawText');
    expect(await channels.missLog.topMisses(dayBucketOf(NOW))).toEqual([
      { text: '牛油果今天多少钱', count: 1 },
    ]);
  });

  it('拒答主题：固定文案、不进入查询流程、不产生任何埋点', async () => {
    const { store } = await seedStore();
    const channels = newChannels();
    const assistant = makeAssistant(store, channels);

    const reply = await assistant.ask('这家供应商靠谱吗', { now: NOW });
    expect(reply.kind).toBe('REFUSAL');
    if (reply.kind !== 'REFUSAL') return;
    expect(reply.topic).toBe('SUPPLIER_TRUSTWORTHINESS');
    expect(reply.text).toContain('不评估');

    // 拒答不是数据查询：QUERY / NO_RECORD 都不得产生，否则污染需求信号。
    expect(channels.analytics.all()).toHaveLength(0);
    // 原文也不得因为一次拒答而被当成未命中查询记下来。
    expect(await channels.missLog.topMisses(dayBucketOf(NOW))).toEqual([]);
  });

  it('LATEST 绝不呈现过期卡为当前值（铁律 3，判定在 core 查询层）', async () => {
    const { store, sesame } = await seedStore();
    await putPrice(store, sesame, daysAgo(60), 4700);
    const channels = newChannels();
    const assistant = makeAssistant(store, channels);

    const reply = await assistant.ask('黑芝麻现在多少钱', { now: NOW });
    // 唯一的一张卡已超期：回答必须是 NO_RECORD，而不是把旧价当现价。
    expect(reply.kind).toBe('NO_RECORD');
  });
});
