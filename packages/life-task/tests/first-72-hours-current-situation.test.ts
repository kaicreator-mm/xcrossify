/**
 * P3-06 Current Situation 步骤实现 — CrawlKit 证据 → 外国人相关性判定 → 受影响任务/地点
 * 关联 → 严重度/可行动性分级 → 任务警告动作卡（L3 Tests first）。
 *
 * 关键不变量：
 *   - 不是通用新闻流：无相关性判定的条目绝不进结果；不相关条目在结果里零内容泄漏
 *     （只有确定性计数，标题/URL/摘要/话题键一律不出现）；
 *   - 新鲜度 fail-closed：条目无观测时刻（publishedAt=null 或无法解析）→ UNKNOWN_FRESHNESS；
 *     超过 1 天 → STALE；陈旧条目最多归档参考，卡片绝不以陈旧证据当当前建议；
 *     无证据 → UNGROUNDED（证据要求 FIRST72_SITUATION_EVENT_REQUIREMENT.maxAgeDays=1）；
 *   - 严重度/可行动性是确定性决策表：INFO/WARN/ACT_NOW，且必须能映射到具体建议动作
 *     才算可行动；不可行动的相关条目只归档，绝不产生任务警告；
 *   - 话题词表是语言中性常量（first72.situation.topic.<slug>），词表外话题一律不相关；
 *   - 隐私红线先于 schema 剥除；不安全 URL（非 http/https、内嵌凭据）确定性拒绝。
 *
 * 契约打法：条目来自 @xcrossify/crawler-client 的 MockCrawlerService（fixtures 传输层 + 真实
 * 客户端解析/归一化路径），零真实网络；时间一律用常量 NOW。
 */

import { MockCrawlerService, unwrap, type CrawlResult, type MockCrawlFixture } from '@xcrossify/crawler-client';
import { describe, expect, it } from 'vitest';

import {
  FIRST72_SITUATION_AREA_REQUIREMENT,
  FIRST72_SITUATION_EVENT_REQUIREMENT,
  FIRST72_SITUATION_ROUTING_TABLE,
  FIRST72_STEP_CARD_TEMPLATES,
  FIRST72_STEP_IDS,
  first72CardIsPresentableAsCurrent,
  first72SituationRoutingFacts,
  type EvidenceRef,
  type LocationRef,
} from '../src/index.js';
import {
  assembleFirst72SituationStep,
  evaluateFirst72SituationEntry,
  FIRST72_SITUATION_PAYLOAD_SLOTS,
  FIRST72_SITUATION_RELEVANT_TOPICS,
  FIRST72_SITUATION_SEVERITIES,
  FIRST72_SITUATION_TOPIC_RULES,
  first72SituationMatchedTopics,
  parseFirst72SituationEntry,
  parseFirst72SituationInput,
} from '../src/first-72-hours/current-situation.js';

const NOW = new Date('2026-09-12T00:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

function at(daysBeforeNow: number): Date {
  return new Date(NOW.getTime() - daysBeforeNow * DAY_MS);
}

const FEED_SOURCE_ID = 'situation-feed';
/** 抓取时刻常量：仅审计元数据，绝不充当条目观测时刻（观测时刻只来自原文标注日期）。 */
const FETCHED_AT = at(0);

const YANGON_REF: LocationRef = { provider: 'city-location', id: 'area-yangon', label: 'Yangon' };
const MANDALAY_REF: LocationRef = { provider: 'city-location', id: 'area-mandalay', label: 'Mandalay' };

const TOPIC = {
  visa: 'first72.situation.topic.visa',
  curfew: 'first72.situation.topic.curfew',
  powerOutage: 'first72.situation.topic.power_outage',
  waterQuality: 'first72.situation.topic.water_quality',
  trafficControl: 'first72.situation.topic.traffic_control',
  mobileNetwork: 'first72.situation.topic.mobile_network',
  publicHoliday: 'first72.situation.topic.public_holiday',
  airQuality: 'first72.situation.topic.air_quality',
  sports: 'first72.situation.topic.sports',
  gossip: 'first72.situation.topic.celebrity_gossip',
} as const;

function areaEvidence(overrides: Partial<EvidenceRef> = {}): EvidenceRef {
  return {
    evidenceId: 'ev-situation-area',
    kind: 'LOCATION',
    sourceRef: 'https://clp.example.invalid/areas/area-yangon',
    observedAt: at(0),
    expiresAt: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// CrawlKit 契约 fake：条目由真实客户端（fixtures 传输层）产出，零真实网络
// ---------------------------------------------------------------------------

function curfewFixture(publishedAt: string | null = '2026-09-11T18:00:00.000Z'): MockCrawlFixture {
  return {
    url: 'https://news.example.invalid/yangon-curfew',
    title: 'Night curfew imposed in Yangon',
    text: 'Residents are advised to stay indoors between 20:00 and 06:00.',
    publishedAt,
    items: [
      {
        title: 'Night curfew imposed in Yangon',
        url: 'https://news.example.invalid/yangon-curfew',
        publishedAt,
        excerpt: 'Residents are advised to stay indoors between 20:00 and 06:00.',
      },
    ],
  };
}

const outageFixture: MockCrawlFixture = {
  url: 'https://news.example.invalid/power-outage',
  title: 'Rolling power outages across Yangon this week',
  text: 'The power company announced rotating blackouts in several townships.',
  publishedAt: '2026-09-11T09:00:00.000Z',
  items: [
    {
      title: 'Rolling power outages across Yangon this week',
      url: 'https://news.example.invalid/power-outage',
      publishedAt: '2026-09-11T09:00:00.000Z',
      excerpt: 'The power company announced rotating blackouts in several townships.',
    },
  ],
};

const trafficFixture: MockCrawlFixture = {
  url: 'https://news.example.invalid/traffic-control',
  title: 'Traffic control around Sule road on Sunday',
  text: 'Several roads will be closed to traffic on Sunday morning.',
  publishedAt: '2026-09-11T12:00:00.000Z',
  items: [
    {
      title: 'Traffic control around Sule road on Sunday',
      url: 'https://news.example.invalid/traffic-control',
      publishedAt: '2026-09-11T12:00:00.000Z',
      excerpt: 'Several roads will be closed to traffic on Sunday morning.',
    },
  ],
};

const holidayFixture: MockCrawlFixture = {
  url: 'https://news.example.invalid/public-holiday',
  title: 'Public holiday declared next Monday',
  text: 'Banks and government offices will be closed next Monday.',
  publishedAt: '2026-09-11T08:00:00.000Z',
  items: [
    {
      title: 'Public holiday declared next Monday',
      url: 'https://news.example.invalid/public-holiday',
      publishedAt: '2026-09-11T08:00:00.000Z',
      excerpt: 'Banks and government offices will be closed next Monday.',
    },
  ],
};

const visaFixture: MockCrawlFixture = {
  url: 'https://news.example.invalid/visa-notice',
  title: 'Immigration office publishes new visa notice',
  text: 'The immigration office published an informational visa notice.',
  publishedAt: '2026-09-11T07:00:00.000Z',
  items: [
    {
      title: 'Immigration office publishes new visa notice',
      url: 'https://news.example.invalid/visa-notice',
      publishedAt: '2026-09-11T07:00:00.000Z',
      excerpt: 'The immigration office published an informational visa notice.',
    },
  ],
};

const airQualityFixture: MockCrawlFixture = {
  url: 'https://news.example.invalid/air-quality',
  title: 'Air quality report for the dry season',
  text: 'The seasonal air quality report was published this morning.',
  publishedAt: '2026-09-11T06:00:00.000Z',
  items: [
    {
      title: 'Air quality report for the dry season',
      url: 'https://news.example.invalid/air-quality',
      publishedAt: '2026-09-11T06:00:00.000Z',
      excerpt: 'The seasonal air quality report was published this morning.',
    },
  ],
};

const sportsFixture: MockCrawlFixture = {
  url: 'https://news.example.invalid/league-match',
  title: 'Yangon United league match postponed',
  text: 'The football league match was postponed to next month.',
  publishedAt: '2026-09-11T10:00:00.000Z',
  items: [
    {
      title: 'Yangon United league match postponed',
      url: 'https://news.example.invalid/league-match',
      publishedAt: '2026-09-11T10:00:00.000Z',
      excerpt: 'The football league match was postponed to next month.',
    },
  ],
};

const gossipFixture: MockCrawlFixture = {
  url: 'https://news.example.invalid/celebrity-wedding',
  title: 'Celebrity wedding photos go viral',
  text: 'Photos from the celebrity wedding spread across social media.',
  publishedAt: '2026-09-11T11:00:00.000Z',
  items: [
    {
      title: 'Celebrity wedding photos go viral',
      url: 'https://news.example.invalid/celebrity-wedding',
      publishedAt: '2026-09-11T11:00:00.000Z',
      excerpt: 'Photos from the celebrity wedding spread across social media.',
    },
  ],
};

interface EntrySpec {
  readonly fixture: MockCrawlFixture;
  readonly topics: readonly string[];
  readonly areaRefs?: readonly LocationRef[];
}

/** 用真实 CrawlKit 客户端（mock 传输层）抓一条，再把条目映射成步骤输入（组合层职责）。 */
async function crawledEntries(...specs: readonly EntrySpec[]): Promise<{ entry: unknown; crawl: CrawlResult }[]> {
  const service = new MockCrawlerService();
  for (const spec of specs) service.addFixture(spec.fixture);
  const out: { entry: unknown; crawl: CrawlResult }[] = [];
  for (const spec of specs) {
    const submitted = unwrap(await service.submit({ url: spec.fixture.url, sourceId: FEED_SOURCE_ID }));
    const crawl = unwrap(await service.result(submitted.jobId));
    if (crawl === null) throw new Error(`mock 结果未就绪：${spec.fixture.url}`);
    const item = crawl.items[0];
    if (item === undefined) throw new Error(`fixture 未产出条目：${spec.fixture.url}`);
    out.push({
      crawl,
      entry: {
        item: { title: item.title, url: item.url, publishedAt: item.publishedAt, excerpt: item.excerpt },
        meta: { sourceId: crawl.sourceId ?? FEED_SOURCE_ID, rawHash: crawl.rawHash, fetchedAt: FETCHED_AT },
        topics: spec.topics,
        areaRefs: spec.areaRefs ?? [YANGON_REF],
      },
    });
  }
  return out;
}

/** 手工构造条目（边界形态；schema 是输入边界，与 P3-03 手工候选同款打法）。 */
interface HandEntry {
  item: { title: string; url: string; publishedAt: string | null; excerpt: string | null };
  meta: { sourceId: string; rawHash: string; fetchedAt: Date };
  topics: string[];
  areaRefs: LocationRef[];
}

function handEntry(overrides: {
  readonly title?: string;
  readonly url?: string;
  readonly publishedAt?: string | null;
  readonly excerpt?: string | null;
  readonly rawHash?: string;
  readonly topics?: readonly string[];
  readonly areaRefs?: readonly LocationRef[];
} = {}): HandEntry {
  return {
    item: {
      title: overrides.title ?? 'Night curfew imposed in Yangon',
      url: overrides.url ?? 'https://news.example.invalid/yangon-curfew',
      publishedAt: overrides.publishedAt ?? '2026-09-11T18:00:00.000Z',
      excerpt: overrides.excerpt ?? 'Residents are advised to stay indoors between 20:00 and 06:00.',
    },
    meta: {
      sourceId: FEED_SOURCE_ID,
      rawHash: overrides.rawHash ?? 'a1b2c3d4e5f6a7b8',
      fetchedAt: FETCHED_AT,
    },
    topics: [...(overrides.topics ?? [TOPIC.curfew])],
    areaRefs: [...(overrides.areaRefs ?? [YANGON_REF])],
  };
}

function situationInput(
  entries: readonly unknown[],
  overrides: {
    readonly preferredLanguage?: 'zh-CN' | 'en';
    readonly taskLocationRefs?: readonly LocationRef[];
    readonly evidence?: readonly EvidenceRef[];
  } = {},
): unknown {
  return {
    preferredLanguage: 'en',
    entries: [...entries],
    taskLocationRefs: [YANGON_REF],
    evidence: [areaEvidence()],
    ...overrides,
  };
}

function assembled(input: unknown) {
  const result = assembleFirst72SituationStep(input, { now: NOW });
  if (!result.ok) throw new Error(`装配失败：${result.issues.join('；')}`);
  return result.value;
}

function parsedEntry(entry: unknown) {
  const parsed = parseFirst72SituationEntry(entry);
  if (!parsed.ok) throw new Error(`条目解析失败：${parsed.issues.join('；')}`);
  return parsed.value;
}

function cardBySlot(cards: readonly { templateId: string; unfilledSlots: readonly string[] }[], slotId: string) {
  const template = FIRST72_STEP_CARD_TEMPLATES.CURRENT_SITUATION.find((item) => item.payloadSlotId === slotId);
  if (template === undefined) throw new Error(`模板缺失：${slotId}`);
  return cards.find((item) => item.templateId === template.id);
}

// ---------------------------------------------------------------------------
// 输入契约（隐私红线先于 schema 剥除、不安全 URL、语言中性 key）
// ---------------------------------------------------------------------------

describe('P3-06 输入契约（隐私红线先于 schema 剥除、不安全 URL、语言中性 key）', () => {
  it.each([null, undefined, 'situation', 42, [], {}])('垃圾输入 %s → 拒绝且不抛异常', (input) => {
    const parsed = parseFirst72SituationInput(input);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.issues.length).toBeGreaterThan(0);
  });

  it('隐私红线字段拒绝而非剥除：passportNumber 藏在条目/顶层/证据里都不行（先扫描后剥除）', () => {
    // 藏在条目对象里：schema 未声明该键 —— 若先跑 schema 会被静默剥除而静默通过。
    const inItem = parseFirst72SituationInput(
      situationInput([
        {
          ...handEntry(),
          item: { ...handEntry().item, passportNumber: 'X1234567' },
        },
      ]),
    );
    expect(inItem.ok).toBe(false);
    if (!inItem.ok) expect(inItem.issues.join('；')).toContain('passport');

    const topLevel = parseFirst72SituationInput({ ...situationInput([]), api_key: 'secret' });
    expect(topLevel.ok).toBe(false);
    if (!topLevel.ok) expect(topLevel.issues.join('；')).toContain('api');

    const inEvidence = parseFirst72SituationInput(
      situationInput([], { evidence: [{ ...areaEvidence(), otp: '123456' } as unknown as EvidenceRef] }),
    );
    expect(inEvidence.ok).toBe(false);
    if (!inEvidence.ok) expect(inEvidence.issues.join('；')).toContain('otp');
  });

  it('不安全 URL 拒绝：javascript: / data: / 内嵌凭据一律拒绝；http(s) 放行（http 由卡片层警告）', () => {
    const javascript = parseFirst72SituationInput(situationInput([handEntry({ url: 'javascript:alert(1)' })]));
    expect(javascript.ok).toBe(false);
    if (!javascript.ok) expect(javascript.issues.join('；')).toContain('http');

    const dataUri = parseFirst72SituationInput(
      situationInput([handEntry({ url: 'data:text/html;base64,PGI+' })]),
    );
    expect(dataUri.ok).toBe(false);
    if (!dataUri.ok) expect(dataUri.issues.join('；')).toContain('http');

    const embeddedCreds = parseFirst72SituationInput(
      situationInput([handEntry({ url: 'https://user:pass@news.example.invalid/x' })]),
    );
    expect(embeddedCreds.ok).toBe(false);
    if (!embeddedCreds.ok) expect(embeddedCreds.issues.join('；')).toContain('凭据');

    const plainHttp = parseFirst72SituationInput(situationInput([handEntry({ url: 'http://news.example.invalid/x' })]));
    expect(plainHttp.ok).toBe(true);
  });

  it('话题 key 必须是 first72.situation.topic.<slug> 形式；空话题/空范围条目拒绝（无判定依据宁拒不猜）', () => {
    const malformed = parseFirst72SituationInput(situationInput([handEntry({ topics: ['CURFEW'] })]));
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) expect(malformed.issues.join('；')).toContain('first72.situation.topic.');

    const noTopics = parseFirst72SituationInput(situationInput([handEntry({ topics: [] })]));
    expect(noTopics.ok).toBe(false);

    const noAreas = parseFirst72SituationInput(situationInput([handEntry({ areaRefs: [] })]));
    expect(noAreas.ok).toBe(false);
  });

  it('条目可单独解析（parseFirst72SituationEntry 与整包输入同一 schema）', () => {
    expect(parseFirst72SituationEntry(handEntry()).ok).toBe(true);
    const bad = parseFirst72SituationEntry(handEntry({ publishedAt: 42 as unknown as string }));
    expect(bad.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 外国人相关性判定（命中 / 不命中 / 词表外；无新闻流保证）
// ---------------------------------------------------------------------------

describe('P3-06 相关性判定（词表为语言中性常量；不相关条目零泄漏）', () => {
  it('话题命中词表 → 相关并产生警告；话题键语言中性，代码内无任何译文', async () => {
    const [{ entry }] = await crawledEntries({ fixture: curfewFixture(), topics: [TOPIC.curfew] });
    const result = assembled(situationInput([entry]));
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]?.topicKey).toBe(TOPIC.curfew);
    expect(result.excluded).toEqual({ notRelevantCount: 0, scopeMismatchCount: 0 });
  });

  it('词表外话题（规范格式但不在外国人生活域）→ 不相关，内容零泄漏', async () => {
    const [{ entry }] = await crawledEntries({ fixture: sportsFixture, topics: [TOPIC.sports] });
    const result = assembled(situationInput([entry]));
    expect(result.warnings).toEqual([]);
    expect(result.archived).toEqual([]);
    expect(result.excluded).toEqual({ notRelevantCount: 1, scopeMismatchCount: 0 });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('Yangon United');
    expect(serialized).not.toContain('league-match');
    expect(serialized).not.toContain(TOPIC.sports);
  });

  it('任意词表外话题（celebrity_gossip）同样不相关 —— 相关性只认词表常量', async () => {
    const [{ entry }] = await crawledEntries({ fixture: gossipFixture, topics: [TOPIC.gossip] });
    const result = assembled(situationInput([entry]));
    expect(result.warnings).toEqual([]);
    expect(result.excluded.notRelevantCount).toBe(1);
    expect(JSON.stringify(result)).not.toContain('wedding');
  });

  it('混合批次：只有相关条目进结果，不相关条目只剩计数（无新闻流保证）', async () => {
    const crawled = await crawledEntries(
      { fixture: curfewFixture(), topics: [TOPIC.curfew] },
      { fixture: sportsFixture, topics: [TOPIC.sports] },
      { fixture: gossipFixture, topics: [TOPIC.gossip] },
    );
    const result = assembled(situationInput(crawled.map((item) => item.entry)));
    expect(result.evaluatedCount).toBe(3);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]?.sourceUrl).toBe('https://news.example.invalid/yangon-curfew');
    expect(result.excluded).toEqual({ notRelevantCount: 2, scopeMismatchCount: 0 });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('league-match');
    expect(serialized).not.toContain('celebrity-wedding');
    expect(serialized).not.toContain('postponed');
  });

  it('first72SituationMatchedTopics：命中返回词表键，词表外一律空', () => {
    expect(first72SituationMatchedTopics([TOPIC.curfew, TOPIC.powerOutage])).toEqual([TOPIC.curfew, TOPIC.powerOutage]);
    expect(first72SituationMatchedTopics([TOPIC.sports])).toEqual([]);
    expect(first72SituationMatchedTopics([TOPIC.gossip])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 严重度/可行动性决策表（INFO/WARN/ACT_NOW；可行动 = 能映射到具体建议动作）
// ---------------------------------------------------------------------------

describe('P3-06 严重度/可行动性决策表（确定性，P3-06 冻结词汇）', () => {
  it('词表规则闭合：severity 在词汇内、messageKey 派生自话题、advice 为 null 或合法 key、affectedSteps ⊆ 五步', () => {
    for (const topic of FIRST72_SITUATION_RELEVANT_TOPICS) {
      const rule = FIRST72_SITUATION_TOPIC_RULES[topic];
      expect(FIRST72_SITUATION_SEVERITIES).toContain(rule.severity);
      const slug = topic.slice('first72.situation.topic.'.length);
      expect(rule.messageKey).toBe(`first72.situation.warning.${slug}`);
      if (rule.adviceMessageKey !== null) {
        expect(rule.adviceMessageKey).toBe(`first72.situation.advice.${slug}`);
      }
      for (const step of rule.affectedSteps) expect(FIRST72_STEP_IDS).toContain(step);
    }
    const severities = FIRST72_SITUATION_RELEVANT_TOPICS.map((topic) => FIRST72_SITUATION_TOPIC_RULES[topic].severity);
    expect(severities).toContain('ACT_NOW');
    expect(severities).toContain('WARN');
    expect(severities).toContain('INFO');
    // 可行动性必须由「能否映射到具体建议动作」决定：词表里必须有无建议动作的话题。
    expect(FIRST72_SITUATION_RELEVANT_TOPICS.some((topic) => FIRST72_SITUATION_TOPIC_RULES[topic].adviceMessageKey === null)).toBe(
      true,
    );
  });

  it.each([
    ['curfew', 'ACT_NOW'],
    ['powerOutage', 'WARN'],
    ['trafficControl', 'WARN'],
    ['waterQuality', 'WARN'],
    ['publicHoliday', 'INFO'],
  ] as const)('%s 话题 → %s 且可行动（有具体建议动作）', (topicName, severity) => {
    const outcome = evaluateFirst72SituationEntry(parsedEntry(handEntry({ topics: [TOPIC[topicName]] })), {
      taskLocationRefs: [YANGON_REF],
      now: NOW,
    });
    expect(outcome.kind).toBe('WARNING');
    if (outcome.kind !== 'WARNING') return;
    expect(outcome.warning.severity).toBe(severity);
    expect(outcome.warning.adviceMessageKey).not.toBeNull();
    expect(outcome.warning.messageKey).toBe(`first72.situation.warning.${TOPIC[topicName].slice('first72.situation.topic.'.length)}`);
  });

  it('INFO 且无建议动作 → 不可行动：只归档，绝不产生任务警告', () => {
    for (const topicName of ['visa', 'airQuality'] as const) {
      const outcome = evaluateFirst72SituationEntry(parsedEntry(handEntry({ topics: [TOPIC[topicName]] })), {
        taskLocationRefs: [YANGON_REF],
        now: NOW,
      });
      expect(outcome.kind, topicName).toBe('ARCHIVED');
      if (outcome.kind !== 'ARCHIVED') continue;
      expect(outcome.reason, topicName).toBe('NOT_ACTIONABLE');
      expect(outcome.messageKey).toBe('first72.situation.archive.reason.not_actionable');
    }
  });

  it('多话题取最严重档（ACT_NOW > WARN > INFO），affectedSteps 取并集且顺序确定', () => {
    const outcome = evaluateFirst72SituationEntry(
      parsedEntry(handEntry({ topics: [TOPIC.airQuality, TOPIC.powerOutage, TOPIC.curfew] })),
      { taskLocationRefs: [YANGON_REF], now: NOW },
    );
    expect(outcome.kind).toBe('WARNING');
    if (outcome.kind !== 'WARNING') return;
    expect(outcome.warning.severity).toBe('ACT_NOW');
    expect(outcome.warning.topicKey).toBe(TOPIC.curfew);
    expect(outcome.warning.affectedSteps).toEqual(['GET_TO_DESTINATION', 'GET_CONNECTED', 'MONEY']);
  });

  it('同档并列按词表声明顺序（power_outage 先于 traffic_control 声明）', () => {
    const outcome = evaluateFirst72SituationEntry(
      parsedEntry(handEntry({ topics: [TOPIC.trafficControl, TOPIC.powerOutage] })),
      { taskLocationRefs: [YANGON_REF], now: NOW },
    );
    expect(outcome.kind).toBe('WARNING');
    if (outcome.kind !== 'WARNING') return;
    expect(outcome.warning.topicKey).toBe(TOPIC.powerOutage);
    expect(outcome.warning.severity).toBe('WARN');
  });
});

// ---------------------------------------------------------------------------
// 新鲜度 fail-closed（四态与 1 天边界）
// ---------------------------------------------------------------------------

describe('P3-06 新鲜度 fail-closed（UNKNOWN_FRESHNESS / STALE / CURRENT / UNGROUNDED，1 天边界）', () => {
  it('条目无观测时刻（publishedAt=null）→ UNKNOWN_FRESHNESS：归档参考、绝不当当前警告、卡片占位', async () => {
    const [{ entry }] = await crawledEntries({ fixture: curfewFixture(null), topics: [TOPIC.curfew] });
    const result = assembled(situationInput([entry]));
    expect(result.warnings).toEqual([]);
    expect(result.archived).toHaveLength(1);
    expect(result.archived[0]?.reason).toBe('UNKNOWN_FRESHNESS');
    expect(result.archived[0]?.messageKey).toBe('first72.situation.archive.reason.unknown_freshness');
    expect(result.event.state).toBe('UNKNOWN_FRESHNESS');
    expect(result.event.messageKey).toBe('first72.situation.event.state.unknown_freshness');
    expect(result.presentable).toBe(false);
    expect(result.routing).toBe('RECORD_ONLY_NO_ACTION');
    expect(cardBySlot(result.cards, FIRST72_SITUATION_PAYLOAD_SLOTS.sourceUrl)?.unfilledSlots).toEqual([
      'first72.situation/source-url',
    ]);
  });

  it('无法解析的原文日期同样时间不明（禁止推断观测时刻）', () => {
    const result = assembled(situationInput([handEntry({ publishedAt: '11 Sep 2026' })]));
    expect(result.event.state).toBe('UNKNOWN_FRESHNESS');
    expect(result.warnings).toEqual([]);
    expect(result.archived[0]?.reason).toBe('UNKNOWN_FRESHNESS');
    expect(result.archived[0]?.observedAt).toBeNull();
  });

  it('恰好 1 天仍算 CURRENT（警告可产生，实现卡可当当前建议）', () => {
    const result = assembled(situationInput([handEntry({ publishedAt: '2026-09-11T00:00:00.000Z' })]));
    expect(result.event.state).toBe('CURRENT');
    expect(result.warnings).toHaveLength(1);
    expect(result.presentable).toBe(true);
    expect(
      result.cards
        .filter((bound) => bound.card.action.kind !== 'MARK_COMPLETE')
        .every((bound) => first72CardIsPresentableAsCurrent(bound, NOW)),
    ).toBe(true);
    expect(result.cards[2]?.status).toBe('BOUND');
  });

  it('超过 1 天 1ms 即 STALE（条目证据显式声明过期时刻，把边界收敛到整 1 天）', () => {
    const result = assembled(situationInput([handEntry({ publishedAt: '2026-09-10T23:59:59.999Z' })]));
    expect(result.event.state).toBe('STALE');
    expect(result.warnings).toEqual([]);
    expect(result.archived).toHaveLength(1);
    expect(result.archived[0]?.reason).toBe('STALE');
    expect(result.archived[0]?.messageKey).toBe('first72.situation.archive.reason.stale');
    expect(result.routing).toBe('RECORD_ONLY_NO_ACTION');
    // 陈旧条目绝不进卡片载荷（最多归档参考）。
    expect(cardBySlot(result.cards, FIRST72_SITUATION_PAYLOAD_SLOTS.sourceUrl)?.unfilledSlots).toEqual([
      'first72.situation/source-url',
    ]);
    expect(cardBySlot(result.cards, FIRST72_SITUATION_PAYLOAD_SLOTS.updateText)?.unfilledSlots).toEqual([
      'first72.situation/update-text',
    ]);
  });

  it('2 天前 → STALE（要求 maxAgeDays=1 由既有证据判定路径把关）', () => {
    const result = assembled(situationInput([handEntry({ publishedAt: '2026-09-10T00:00:00.000Z' })]));
    expect(result.event.state).toBe('STALE');
    expect(result.warnings).toEqual([]);
  });

  it('无任何条目且无证据 → UNGROUNDED：卡片占位、路由 RECORD_ONLY、步骤仍可续做', () => {
    const result = assembled(situationInput([], { evidence: [] }));
    expect(result.event.state).toBe('UNGROUNDED');
    expect(result.event.messageKey).toBe('first72.situation.event.state.ungrounded');
    expect(result.area.state).toBe('UNGROUNDED');
    expect(result.presentable).toBe(false);
    expect(result.warnings).toEqual([]);
    expect(result.routing).toBe('RECORD_ONLY_NO_ACTION');
    expect(result.cards.map((bound) => bound.status)).toEqual(['PLACEHOLDER', 'PLACEHOLDER', 'BOUND']);
    expect(result.claims.failingClaimIds).toContain('first72.situation.evidence-minimum');
  });

  it('新鲜但不可行动的条目也会接住事件证据（event CURRENT），只是不产生警告', () => {
    const result = assembled(situationInput([handEntry({ topics: [TOPIC.visa] })]));
    expect(result.event.state).toBe('CURRENT');
    expect(result.warnings).toEqual([]);
    expect(result.archived[0]?.reason).toBe('NOT_ACTIONABLE');
  });
});

// ---------------------------------------------------------------------------
// 受影响任务/地点关联与路由（既有决策表）
// ---------------------------------------------------------------------------

describe('P3-06 范围/任务关联与路由（既有 FIRST72_SITUATION_ROUTING_TABLE）', () => {
  it('影响范围与任务位置匹配才产生警告；不匹配 → 确定性计数 + RECORD_ONLY + scope-match 主张失败', async () => {
    const [{ entry }] = await crawledEntries({
      fixture: curfewFixture(),
      topics: [TOPIC.curfew],
      areaRefs: [MANDALAY_REF],
    });
    const result = assembled(situationInput([entry]));
    expect(result.warnings).toEqual([]);
    expect(result.excluded).toEqual({ notRelevantCount: 0, scopeMismatchCount: 1 });
    expect(result.routing).toBe('RECORD_ONLY_NO_ACTION');
    expect(result.claims.failingClaimIds).toContain('first72.situation.scope-match');
  });

  it('无任务位置 → 全部范围不符（fail-closed：没有位置就不猜范围）', async () => {
    const [{ entry }] = await crawledEntries({ fixture: curfewFixture(), topics: [TOPIC.curfew] });
    const result = assembled(situationInput([entry], { taskLocationRefs: [] }));
    expect(result.warnings).toEqual([]);
    expect(result.excluded.scopeMismatchCount).toBe(1);
    expect(result.routing).toBe('RECORD_ONLY_NO_ACTION');
  });

  it('相关且新鲜且范围匹配且可行动 → SURFACE_IN_AFFECTED_STEP（既有表放行才浮现）', async () => {
    const crawled = await crawledEntries(
      { fixture: curfewFixture(), topics: [TOPIC.curfew] },
      { fixture: outageFixture, topics: [TOPIC.powerOutage] },
    );
    const result = assembled(situationInput(crawled.map((item) => item.entry)));
    expect(result.routing).toBe('SURFACE_IN_AFFECTED_STEP');
    expect(result.warnings.map((warning) => warning.severity)).toEqual(['ACT_NOW', 'WARN']);
  });

  it('既有路由表直接评估：任一条件不满足 → RECORD_ONLY；全满足 → SURFACE；词表外落兜底', () => {
    const freshSituation: EvidenceRef = {
      evidenceId: 'ev-situation',
      kind: 'SITUATION',
      sourceRef: 'https://news.example.invalid/x',
      observedAt: at(0),
      expiresAt: null,
    };
    const base = {
      eventEvidence: [freshSituation],
      evidenceAreaRefs: [YANGON_REF],
      taskLocationRefs: [YANGON_REF],
      affectsPlannedTask: true,
      now: NOW,
    };
    expect(FIRST72_SITUATION_ROUTING_TABLE.evaluate(first72SituationRoutingFacts(base)).action).toBe(
      'SURFACE_IN_AFFECTED_STEP',
    );
    for (const broken of [
      { ...base, eventEvidence: [] },
      { ...base, evidenceAreaRefs: [MANDALAY_REF] },
      { ...base, affectsPlannedTask: false },
    ]) {
      expect(FIRST72_SITUATION_ROUTING_TABLE.evaluate(first72SituationRoutingFacts(broken)).action).toBe(
        'RECORD_ONLY_NO_ACTION',
      );
    }
    expect(FIRST72_SITUATION_ROUTING_TABLE.evaluate({}).action).toBe('RECORD_ONLY_NO_ACTION');
  });
});

// ---------------------------------------------------------------------------
// 任务警告动作卡（P3-01 冻结模板槽位填充）
// ---------------------------------------------------------------------------

describe('P3-06 任务警告动作卡（按 P3-01 模板 payloadSlotId 填充，警告走 messageKey + severity）', () => {
  it('干净输入：OPEN_URL ← 条目出处，TRANSLATE ← 条目原文 + 用户语言，证据按槽位挂载', async () => {
    const [{ entry }] = await crawledEntries({ fixture: curfewFixture(), topics: [TOPIC.curfew] });
    const result = assembled(situationInput([entry]));
    expect(result.cards.map((bound) => bound.card.action.kind)).toEqual(['OPEN_URL', 'TRANSLATE', 'MARK_COMPLETE']);
    expect(result.cards.every((bound) => bound.status === 'BOUND')).toBe(true);
    expect(result.cards[0]?.card.action).toEqual({ kind: 'OPEN_URL', url: 'https://news.example.invalid/yangon-curfew' });
    expect(result.cards[1]?.card.action).toEqual({
      kind: 'TRANSLATE',
      sourceText: 'Night curfew imposed in Yangon\nResidents are advised to stay indoors between 20:00 and 06:00.',
      targetLanguage: 'en',
    });
    expect(result.cards[2]?.card.action).toEqual({ kind: 'MARK_COMPLETE', stepId: 'CURRENT_SITUATION' });

    const sourceUrlEvidence = result.cards[0]?.card.evidence.map((ref) => ref.kind) ?? [];
    expect(sourceUrlEvidence).toEqual(['SITUATION', 'LOCATION']);
    expect(result.cards[1]?.card.evidence.map((ref) => ref.kind)).toEqual(['SITUATION']);
    // 卡片证据带 1 天过期时刻（与条目新鲜度同口径，卡片警告因此不会把陈旧当 EVERGREEN）。
    const situationRef = result.cards[1]?.card.evidence[0];
    expect(situationRef?.expiresAt?.getTime()).toBe(NOW.getTime() + DAY_MS - 6 * 60 * 60 * 1000);
  });

  it('多条警告按严重度选择数据源：ACT_NOW 的条目填充两张实现卡', async () => {
    const crawled = await crawledEntries(
      { fixture: outageFixture, topics: [TOPIC.powerOutage] },
      { fixture: curfewFixture(), topics: [TOPIC.curfew] },
    );
    const result = assembled(situationInput(crawled.map((item) => item.entry)));
    expect(result.warnings.map((warning) => warning.severity)).toEqual(['ACT_NOW', 'WARN']);
    expect(result.cards[0]?.card.action).toEqual({ kind: 'OPEN_URL', url: 'https://news.example.invalid/yangon-curfew' });
    expect(result.cards[1]?.card.action).toMatchObject({
      kind: 'TRANSLATE',
      sourceText: 'Night curfew imposed in Yangon\nResidents are advised to stay indoors between 20:00 and 06:00.',
    });
  });

  it('无警告（无条目）→ 两张实现卡 PLACEHOLDER 并显式列出槽位；MARK_COMPLETE 照常绑定', () => {
    const result = assembled(situationInput([], { evidence: [] }));
    expect(cardBySlot(result.cards, FIRST72_SITUATION_PAYLOAD_SLOTS.sourceUrl)?.unfilledSlots).toEqual([
      'first72.situation/source-url',
    ]);
    expect(cardBySlot(result.cards, FIRST72_SITUATION_PAYLOAD_SLOTS.updateText)?.unfilledSlots).toEqual([
      'first72.situation/update-text',
    ]);
    expect(result.cards[2]?.status).toBe('BOUND');
  });

  it('用户语言 zh-CN → TRANSLATE 的 targetLanguage 跟随输入（不内嵌语言）', async () => {
    const [{ entry }] = await crawledEntries({ fixture: curfewFixture(), topics: [TOPIC.curfew] });
    const result = assembled(situationInput([entry], { preferredLanguage: 'zh-CN' }));
    expect(result.cards[1]?.card.action).toMatchObject({ kind: 'TRANSLATE', targetLanguage: 'zh-CN' });
  });

  it('http: 出处可解析但卡片层派生 INSECURE_URL 警告（CAUTION）', () => {
    const httpEntry = handEntry({ url: 'http://news.example.invalid/yangon-curfew' });
    expect(parseFirst72SituationInput(situationInput([httpEntry])).ok).toBe(true);
    const result = assembled(situationInput([httpEntry]));
    const sourceUrlCard = cardBySlot(result.cards, FIRST72_SITUATION_PAYLOAD_SLOTS.sourceUrl);
    expect(sourceUrlCard?.unfilledSlots).toEqual([]);
    expect(
      result.cards.some((bound) => bound.card.warnings.some((warning) => warning.code === 'INSECURE_URL')),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 主张复用与确定性
// ---------------------------------------------------------------------------

describe('P3-06 主张复用（P3-01 冻结）与确定性', () => {
  it('干净输入全部主张通过（证据下限 + 范围匹配）', async () => {
    const [{ entry }] = await crawledEntries({ fixture: curfewFixture(), topics: [TOPIC.curfew] });
    const result = assembled(situationInput([entry]));
    expect(result.claims.ok).toBe(true);
    expect(result.claims.failingClaimIds).toEqual([]);
  });

  it('无范围地点证据 → evidence-minimum 主张失败（范围要求 required，缺口显式呈现而非假装接地）', async () => {
    const [{ entry }] = await crawledEntries({ fixture: curfewFixture(), topics: [TOPIC.curfew] });
    const result = assembled(situationInput([entry], { evidence: [] }));
    expect(result.claims.failingClaimIds).toContain('first72.situation.evidence-minimum');
    expect(result.area.state).toBe('UNGROUNDED');
    expect(result.area.messageKey).toBe('first72.situation.area.state.ungrounded');
    expect(result.presentable).toBe(false);
    // 产品动作的门禁在条目新鲜度 + 范围匹配 + 可行动性：条目级警告照常产生（语义决策）。
    expect(result.warnings).toHaveLength(1);
  });

  it('范围证据陈旧 → area STALE、presentable=false，但不影响条目级新鲜度判定', async () => {
    const [{ entry }] = await crawledEntries({ fixture: curfewFixture(), topics: [TOPIC.curfew] });
    const result = assembled(
      situationInput([entry], { evidence: [areaEvidence({ observedAt: at(31) })] }),
    );
    expect(result.area.state).toBe('STALE');
    expect(result.area.messageKey).toBe('first72.situation.area.state.stale');
    expect(result.event.state).toBe('CURRENT');
    expect(result.presentable).toBe(false);
  });

  it('同一输入 + 同一 now → 两次装配全等（确定性，无时钟无随机）', async () => {
    const [{ entry }] = await crawledEntries({ fixture: curfewFixture(), topics: [TOPIC.curfew] });
    const left = assembleFirst72SituationStep(situationInput([entry]), { now: NOW });
    const right = assembleFirst72SituationStep(situationInput([entry]), { now: NOW });
    expect(left).toEqual(right);
  });

  it('证据要求与 P3-01 冻结一致：事件 1 天、范围 30 天', () => {
    expect(FIRST72_SITUATION_EVENT_REQUIREMENT.maxAgeDays).toBe(1);
    expect(FIRST72_SITUATION_EVENT_REQUIREMENT.required).toBe(true);
    expect(FIRST72_SITUATION_AREA_REQUIREMENT.kind).toBe('LOCATION');
  });
});
