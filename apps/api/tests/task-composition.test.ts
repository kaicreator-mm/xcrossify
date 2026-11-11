/**
 * P4-02 Integration API Composition — 任务级装配端点与「provider 不泄漏到 Web」防线。
 *
 * 覆盖（协调者指令「Tests first」清单）：
 *   - assemble 主路径（zh/en）：GET_TO_DESTINATION（CLP resolve）、COMMUNICATE（YISHU
 *     场景发现 + 翻译）、CURRENT_SITUATION（CrawlKit 抓取 + 组合层话题映射）、
 *     GET_CONNECTED / MONEY（无 provider，纯上下文 + 已存证据）—— 响应是任务域投影
 *     （语言中性 key、LocationRef provider+id+label、警告 code+severity+messageKey、
 *     证据四态），Web 拿到即可渲染，无需再调 provider；
 *   - provider 失败三注入（CLP TIMEOUT / YISHU UNAVAILABLE / CrawlKit TIMEOUT）→
 *     既有确定性错误形状（PROVIDER_FAILURE + kind → 503），响应体不含 provider
 *     原始字段（details/requestId/providerCode/injected 等一律不透传）；
 *   - 序列化断言：成功响应整树不得出现 provider 泄漏键（requestId/clientRef/sceneId/
 *     confidence/freshnessStatus/validation/rawHash/fetchedAt/jobId/coordinates 等）；
 *   - 装配结果与 repo 落库状态一致：assemble 是只读投影 —— 步骤状态、进度、证据
 *     与仓储完全一致，不伪造任何进度；
 *   - 组合根注入位：生产 CLP 真实适配器（绝不回退 fake）、test 一律 fake、
 *     生产缺 CITY_LOCATION_SERVICE_URL 启动失败（fail-fast）。
 *
 * 全链路经 app.fetch（P0-08 模式），三个提供方都是契约 fake，零真实网络。
 */
import { describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { FIRST72_PACK_ID, FIRST72_STEP_IDS } from '@xcrossify/life-task';
import { FakeCityLocationService, HttpCityLocationClient } from '@xcrossify/city-location-client';
import {
  failure as crawlKitFailure,
  MockCrawlerService,
  type CrawlerService,
  type MockCrawlFixture,
} from '@xcrossify/crawler-client';
import { FakeYishuService } from '@xcrossify/translation-client';
import { compose, createApp, CompositionError, type Composition } from '../src/index.js';

// ---------------------------------------------------------------------------
// harness：契约 fake 注入（CLP fake / YISHU fake / CrawlKit mock）+ app.fetch
// ---------------------------------------------------------------------------

function harness(overrides: Partial<Composition> = {}): { app: Hono; comp: Composition } {
  const comp: Composition = { ...compose({ NODE_ENV: 'test' }), ...overrides };
  return { app: createApp(comp), comp };
}

const BASE = 'http://api.test';

function jsonRequest(method: string, path: string, body: string): Request {
  return new Request(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body,
  });
}

async function postJson(app: Hono, path: string, body: unknown): Promise<Response> {
  return app.fetch(jsonRequest('POST', path, JSON.stringify(body)));
}

async function putJson(app: Hono, path: string, body: unknown): Promise<Response> {
  return app.fetch(jsonRequest('PUT', path, JSON.stringify(body)));
}

async function get(app: Hono, path: string): Promise<Response> {
  return app.fetch(new Request(`${BASE}${path}`));
}

/** 证据观测时刻按真实时钟回退 —— 新鲜度判定用的是请求时刻的真实 now。 */
function daysAgoIso(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

// ---------------------------------------------------------------------------
// 种子：CLP fake 种子、CrawlKit fixture、用户上下文与任务包
// ---------------------------------------------------------------------------

const DESTINATION_ID = 'poi:hotel:golden-view';
const DESTINATION_LABEL = 'Golden View Hotel';
const DESTINATION_LOCAL_NAME = 'ရွှေမြင်ကိန်း ဟိုတယ်';

function newClp(): FakeCityLocationService {
  const clp = new FakeCityLocationService();
  clp.addLocation({
    locationId: DESTINATION_ID,
    kind: 'HOTEL',
    displayName: DESTINATION_LABEL,
    localName: DESTINATION_LOCAL_NAME,
    aliases: ['golden view'],
  });
  return clp;
}

const FEED_URL = 'https://news.example.invalid/yangon';
const CURFEW_ITEM_URL = 'https://news.example.invalid/yangon/curfew-notice';
const CURFEW_TITLE = 'Night curfew imposed in downtown Yangon';

function newCrawler(): MockCrawlerService {
  const crawler = new MockCrawlerService();
  const fixture: MockCrawlFixture = {
    url: FEED_URL,
    text: CURFEW_TITLE,
    items: [
      {
        title: CURFEW_TITLE,
        url: CURFEW_ITEM_URL,
        publishedAt: daysAgoIso(0),
        excerpt: 'Authorities announced a night curfew for several downtown townships.',
      },
    ],
  };
  crawler.addFixture(fixture);
  return crawler;
}

/** CrawlKit 失败注入：submit 直接返回归一化失败信封（经 unwrap 抛 ProviderCallFailure）。 */
function failingCrawler(): CrawlerService {
  const real = new MockCrawlerService();
  return {
    submit: async () => ({
      ok: false as const,
      error: crawlKitFailure({
        code: 'TIMEOUT',
        message: '注入：CrawlKit 采集超时',
        correlationId: 'ck-inject-1',
      }),
    }),
    result: real.result.bind(real),
    health: real.health.bind(real),
    capabilities: real.capabilities.bind(real),
  };
}

const USER_ZH = 'p4-02-zh';
const USER_EN = 'p4-02-en';

function userContext(preferredLanguage: 'zh-CN' | 'en'): Record<string, unknown> {
  return {
    preferredLanguage,
    nationality: 'MM',
    arrivalDate: '2026-09-01T08:00:00Z',
    locations: {
      current: { provider: 'city-location', id: 'poi:yangon:1', label: 'Downtown Yangon' },
      home: null,
      office: null,
    },
    sim: { state: 'READY' },
    payment: { state: 'READY', availableMethods: ['CASH'] },
  };
}

/** 建包 + 按步骤写入证据引用（已存证据是装配的唯一证据来源）。 */
async function seedUser(
  app: Hono,
  userId: string,
  lang: 'zh-CN' | 'en',
  evidenceByStep: Record<string, unknown[]> = {},
): Promise<void> {
  const put = await putJson(app, `/api/task/context?userId=${userId}`, userContext(lang));
  expect(put.status).toBe(200);
  const pack = await postJson(app, '/api/task/packs', { userId, context: userContext(lang) });
  expect([200, 201]).toContain(pack.status);
  for (const [stepId, evidence] of Object.entries(evidenceByStep)) {
    const res = await putJson(app, `/api/task/packs/${userId}/steps/${stepId}/evidence`, {
      packId: FIRST72_PACK_ID,
      evidence,
    });
    expect(res.status).toBe(200);
  }
}

const placeEvidence = (id = 'ev-dest-place') => ({
  evidenceId: id,
  kind: 'LOCATION',
  sourceRef: 'https://maps.example.invalid/place/golden-view',
  observedAt: daysAgoIso(1),
  expiresAt: null,
});

const connectivityEvidence = (id = 'ev-connect-guide') => ({
  evidenceId: id,
  kind: 'CONNECTIVITY',
  sourceRef: 'https://operator.example.invalid/coverage',
  observedAt: daysAgoIso(2),
  expiresAt: null,
});

const rateEvidence = (id = 'ev-money-rate') => ({
  evidenceId: id,
  kind: 'RATE',
  sourceRef: 'https://rates.example.invalid/usd-mmk',
  observedAt: daysAgoIso(0),
  expiresAt: null,
});

const areaEvidence = (id = 'ev-situation-area') => ({
  evidenceId: id,
  kind: 'LOCATION',
  sourceRef: 'https://maps.example.invalid/area/yangon',
  observedAt: daysAgoIso(0),
  expiresAt: null,
});

// ---------------------------------------------------------------------------
// 序列化防线：成功响应整树禁止出现 provider 泄漏键
// ---------------------------------------------------------------------------

/** provider 原始载荷 / wire 字段的键名黑名单（小写比较）。 */
const LEAKED_KEY_BLACKLIST = [
  // YISHU wire（requestId/clientRef/自报 validation flags/场景主数据键）
  'requestid',
  'clientref',
  'sceneid',
  'validation',
  // CLP 候选原始字段（confidence/kind 之外的新鲜度与层级投影、坐标）
  'confidence',
  'freshnessstatus',
  'adminpath',
  'provenance',
  'coordinates',
  // CrawlKit 抓取元数据（rawHash/sourceUrl 之外的作业与传输细节）
  'rawhash',
  'fetchedat',
  'rawref',
  'jobid',
  'sourceid',
  'contenttype',
  // 失败信封的传输细节
  'correlationid',
  'providercode',
  'providerrequestid',
  'retryafterms',
  'retryafterseconds',
  // 通用
  'stack',
  'message',
] as const;

function assertNoProviderLeak(value: unknown, path = '$'): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoProviderLeak(item, `${path}[${index}]`));
    return;
  }
  if (value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    expect(LEAKED_KEY_BLACKLIST).not.toContain(key.toLowerCase(), `响应 ${path}.${key} 泄漏 provider 字段`);
    assertNoProviderLeak(child, `${path}.${key}`);
  }
}

/** 既有确定性 provider 错误形状：恰好六个键（TIMEOUT/UNAVAILABLE 无 Retry-After）。 */
function expectProviderFailureBody(
  body: Record<string, unknown>,
  provider: string,
  kind: string,
): void {
  expect(body['error']).toBe('PROVIDER_FAILURE');
  expect(body['provider']).toBe(provider);
  expect(body['kind']).toBe(kind);
  expect(typeof body['correlationId']).toBe('string');
  expect(typeof body['retryable']).toBe('boolean');
  expect(typeof body['message']).toBe('string');
  expect(Object.keys(body).sort()).toEqual([
    'correlationId',
    'error',
    'kind',
    'message',
    'provider',
    'retryable',
  ]);
  // 不泄漏堆栈与 provider 原始错误体（details/injected/providerCode/requestId 等）。
  expect(body['message']).not.toMatch(/at .+:\d+:\d+/);
}

// ---------------------------------------------------------------------------
// 主路径：GET_TO_DESTINATION（CLP）
// ---------------------------------------------------------------------------

describe('P4-02 assemble 主路径：GET_TO_DESTINATION（CLP → 任务域投影）', () => {
  const destinationBody = { packId: FIRST72_PACK_ID, destinationQuery: 'golden view' };

  it('zh 用户：CLP 唯一命中 → 任务域投影（LocationRef + entries + 绑定卡），无 provider 泄漏', async () => {
    const { app } = harness({ cityLocation: newClp() });
    await seedUser(app, USER_ZH, 'zh-CN', { GET_TO_DESTINATION: [placeEvidence()] });

    const res = await postJson(app, `/api/task/packs/${USER_ZH}/steps/GET_TO_DESTINATION/assemble`, destinationBody);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      packId: string;
      stepId: string;
      step: { id: string; state: string; titleKey: string };
      assembly: {
        resolution: string;
        resolutionMessageKey: string;
        destination: {
          locationRef: { provider: string; id: string; label: string };
          entries: Array<{ entryKey: string; kind: string; value: string }>;
        } | null;
        evidence: { state: string; messageKey: string; presentable: boolean };
        cards: Array<{
          status: string;
          unfilledSlots: string[];
          card: {
            labelKey: string;
            action: { kind: string; location?: { provider: string; id: string } };
            warnings: Array<{ code: string; severity: string; messageKey: string }>;
          };
        }>;
        claims: { ok: boolean; failingClaimIds: string[] };
      };
    };

    expect(body.packId).toBe(FIRST72_PACK_ID);
    expect(body.stepId).toBe('GET_TO_DESTINATION');
    expect(body.step.state).toBe('TODO');
    expect(body.step.titleKey).toBe('first72.destination.title');

    // 目的地视图收敛为任务域 DTO：LocationRef(provider+id+label) + 语言中性条目。
    expect(body.assembly.resolution).toBe('EXACT_ONE');
    expect(body.assembly.resolutionMessageKey).toBe('first72.destination.resolve.exact_one');
    expect(body.assembly.destination).not.toBeNull();
    expect(body.assembly.destination?.locationRef).toEqual({
      provider: 'city-location',
      id: DESTINATION_ID,
      label: DESTINATION_LABEL,
    });
    expect(body.assembly.destination?.entries).toEqual([
      { entryKey: 'first72.destination.display.place_name', kind: 'PLACE_NAME', value: DESTINATION_LABEL },
      { entryKey: 'first72.destination.display.local_name', kind: 'LOCAL_NAME', value: DESTINATION_LOCAL_NAME },
    ]);
    expect(body.assembly.evidence).toMatchObject({ state: 'CURRENT', presentable: true });

    // 动作卡投影：OPEN_MAP 已绑定 LocationRef；无 CRITICAL 警告。
    const openMap = body.assembly.cards.find((card) => card.card.action.kind === 'OPEN_MAP');
    expect(openMap?.status).toBe('BOUND');
    expect(openMap?.card.action.location).toEqual({
      provider: 'city-location',
      id: DESTINATION_ID,
      label: DESTINATION_LABEL,
    });
    expect(openMap?.card.warnings).toEqual([]);
    expect(body.assembly.cards.every((card) => card.status === 'BOUND')).toBe(true);
    expect(body.assembly.claims.ok).toBe(true);

    assertNoProviderLeak(body);
  });

  it('en 用户：同一任务语义，语言相关字段随用户语言变化（TRANSLATE 意图 targetLanguage）', async () => {
    const { app } = harness({ cityLocation: newClp() });
    await seedUser(app, USER_EN, 'en', { GET_TO_DESTINATION: [placeEvidence()] });

    const res = await postJson(app, `/api/task/packs/${USER_EN}/steps/GET_TO_DESTINATION/assemble`, destinationBody);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      assembly: {
        resolution: string;
        destination: { locationRef: { id: string } } | null;
        cards: Array<{ status: string; card: { action: { kind: string; targetLanguage?: string } } }>;
      };
    };
    expect(body.assembly.resolution).toBe('EXACT_ONE');
    expect(body.assembly.destination?.locationRef.id).toBe(DESTINATION_ID);
    const translate = body.assembly.cards.find((card) => card.card.action.kind === 'TRANSLATE');
    expect(translate?.card.action.targetLanguage).toBe('en');
    assertNoProviderLeak(body);
  });

  it('缺 destinationQuery → 400 INVALID_INPUT（任务级输入缺失，不触达 provider）', async () => {
    const clp = newClp();
    const { app } = harness({ cityLocation: clp });
    await seedUser(app, USER_ZH, 'zh-CN');
    const res = await postJson(app, `/api/task/packs/${USER_ZH}/steps/GET_TO_DESTINATION/assemble`, {
      packId: FIRST72_PACK_ID,
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('INVALID_INPUT');
    expect(clp.callLog).toHaveLength(0);
  });

  it('红线字段（destinationQuery 所在 body 混入 password）→ 400 INVALID_INPUT，不经 provider', async () => {
    const clp = newClp();
    const { app } = harness({ cityLocation: clp });
    await seedUser(app, USER_ZH, 'zh-CN');
    const res = await postJson(app, `/api/task/packs/${USER_ZH}/steps/GET_TO_DESTINATION/assemble`, {
      ...destinationBody,
      password: 'hunter2',
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('INVALID_INPUT');
    expect(clp.callLog).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 主路径：COMMUNICATE（YISHU 场景发现 + 翻译）
// ---------------------------------------------------------------------------

describe('P4-02 assemble 主路径：COMMUNICATE（YISHU → 任务域投影）', () => {
  const communicateBody = {
    packId: FIRST72_PACK_ID,
    communicate: {
      scenario: 'TAXI',
      phrase: {
        templateKey: 'first72.communicate.scenario.taxi.take_me_to_this_address',
        text: 'Please take me to this address: Golden View Hotel',
      },
      counterpartLanguage: 'my',
      protectedValues: [{ id: 'pv-destination', value: DESTINATION_LABEL, type: 'ADDRESS' }],
      counterpartText: 'မင်္ဂလာဆောင်သွားကျ',
    },
  };

  it('zh 用户：场景经能力发现只读取得，翻译交付 → 任务域五态投影，requestId/clientRef 不透传', async () => {
    const { app } = harness();
    await seedUser(app, USER_ZH, 'zh-CN');

    const res = await postJson(app, `/api/task/packs/${USER_ZH}/steps/COMMUNICATE/assemble`, communicateBody);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      stepId: string;
      assembly: {
        routing: string;
        scenario: string;
        scenarioMessageKey: string;
        phrase: { entryKey: string; kind: string; value: string };
        finalPhrase: { entryKey: string; kind: string; value: string } | null;
        delivery: { state: string; messageKey: string };
        cards: Array<{ status: string; card: { action: { kind: string; targetLanguage?: string } } }>;
      };
    };

    expect(body.stepId).toBe('COMMUNICATE');
    expect(body.assembly.routing).toBe('REQUEST_TRANSLATION_VIA_YISHU');
    expect(typeof body.assembly.scenarioMessageKey).toBe('string');
    expect(body.assembly.phrase.entryKey).toBe('first72.communicate.scenario.taxi.take_me_to_this_address');
    expect(body.assembly.delivery.state).toBe('DELIVERED');
    expect(typeof body.assembly.delivery.messageKey).toBe('string');
    // 最终话术是运行时数据条目：受保护值逐字节保真。
    expect(body.assembly.finalPhrase?.value).toContain(DESTINATION_LABEL);
    // 对方话语的翻译意图卡随用户语言绑定。
    const translate = body.assembly.cards.find((card) => card.card.action.kind === 'TRANSLATE');
    expect(translate?.status).toBe('BOUND');
    expect(translate?.card.action.targetLanguage).toBe('zh-CN');

    // YISHU wire 字段（requestId/clientRef/自报 validation）不得出现在任务域响应里。
    assertNoProviderLeak(body);
  });

  it('en 用户：同一任务语义（delivery/finalPhrase 同构），意图字段随语言变化', async () => {
    const { app } = harness();
    await seedUser(app, USER_EN, 'en');

    const res = await postJson(app, `/api/task/packs/${USER_EN}/steps/COMMUNICATE/assemble`, communicateBody);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      assembly: {
        delivery: { state: string };
        finalPhrase: { value: string } | null;
        cards: Array<{ card: { action: { kind: string; targetLanguage?: string } } }>;
      };
    };
    expect(body.assembly.delivery.state).toBe('DELIVERED');
    expect(body.assembly.finalPhrase?.value).toContain(DESTINATION_LABEL);
    const translate = body.assembly.cards.find((card) => card.card.action.kind === 'TRANSLATE');
    expect(translate?.card.action.targetLanguage).toBe('en');
    assertNoProviderLeak(body);
  });

  it('未声明受保护值 → 路由转补齐受保护值，不调用 YISHU 翻译，COPY 卡占位且步骤可续做', async () => {
    const { app } = harness();
    await seedUser(app, USER_ZH, 'zh-CN');
    const res = await postJson(app, `/api/task/packs/${USER_ZH}/steps/COMMUNICATE/assemble`, {
      packId: FIRST72_PACK_ID,
      communicate: {
        scenario: 'TAXI',
        phrase: {
          templateKey: 'first72.communicate.scenario.taxi.take_me_to_this_address',
          text: 'Please take me to this address: Golden View Hotel',
        },
        counterpartLanguage: 'my',
      },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      assembly: {
        routing: string;
        delivery: { state: string };
        finalPhrase: unknown;
        cards: Array<{ status: string; card: { labelKey: string } }>;
      };
    };
    expect(body.assembly.routing).toBe('ASK_FOR_PROTECTED_VALUES');
    expect(body.assembly.delivery.state).toBe('NOT_REQUESTED');
    expect(body.assembly.finalPhrase).toBeNull();
    expect(body.assembly.cards.some((card) => card.card.labelKey.endsWith('translate_counterpart'))).toBe(true);
    assertNoProviderLeak(body);
  });

  it('话术模板 key 与场景不一致 → 400 INVALID_INPUT（任务域校验，非 provider 参数问题）', async () => {
    const { app } = harness();
    await seedUser(app, USER_ZH, 'zh-CN');
    const res = await postJson(app, `/api/task/packs/${USER_ZH}/steps/COMMUNICATE/assemble`, {
      ...communicateBody,
      communicate: {
        ...communicateBody.communicate,
        phrase: {
          templateKey: 'first72.communicate.scenario.hotel.i_have_a_booking',
          text: 'Please take me to this address: Golden View Hotel',
        },
      },
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; issues: string[] };
    expect(body.error).toBe('INVALID_INPUT');
    expect(body.issues[0]).toContain('first72.communicate.scenario.hotel.i_have_a_booking');
  });
});

// ---------------------------------------------------------------------------
// 主路径：CURRENT_SITUATION（CrawlKit → 组合层话题映射 → 任务域警告）
// ---------------------------------------------------------------------------

describe('P4-02 assemble 主路径：CURRENT_SITUATION（CrawlKit → 任务域警告）', () => {
  function situationHarness(): { app: Hono; crawler: MockCrawlerService } {
    const crawler = newCrawler();
    const app = harness({ crawler, situationFeeds: [{ url: FEED_URL, sourceId: 'feed-yangon' }] }).app;
    return { app, crawler };
  }

  it('zh 用户：相关条目 → messageKey+severity 警告与绑定卡，抓取元数据零泄漏', async () => {
    const { app } = situationHarness();
    await seedUser(app, USER_ZH, 'zh-CN', { CURRENT_SITUATION: [areaEvidence()] });

    const res = await postJson(app, `/api/task/packs/${USER_ZH}/steps/CURRENT_SITUATION/assemble`, {
      packId: FIRST72_PACK_ID,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      stepId: string;
      assembly: {
        routing: string;
        event: { state: string; messageKey: string };
        area: { state: string; messageKey: string };
        presentable: boolean;
        warnings: Array<{
          topicKey: string;
          severity: string;
          messageKey: string;
          adviceMessageKey: string;
          sourceUrl: string;
        }>;
        excluded: { notRelevantCount: number; scopeMismatchCount: number };
        cards: Array<{ status: string; card: { action: { kind: string; url?: string } } }>;
      };
    };

    expect(body.stepId).toBe('CURRENT_SITUATION');
    expect(body.assembly.routing).toBe('SURFACE_IN_AFFECTED_STEP');
    expect(body.assembly.event.state).toBe('CURRENT');
    expect(body.assembly.area.state).toBe('CURRENT');
    expect(body.assembly.presentable).toBe(true);
    expect(body.assembly.warnings).toHaveLength(1);
    expect(body.assembly.warnings[0]).toMatchObject({
      topicKey: 'first72.situation.topic.curfew',
      severity: 'ACT_NOW',
      messageKey: 'first72.situation.warning.curfew',
      adviceMessageKey: 'first72.situation.advice.curfew',
      sourceUrl: CURFEW_ITEM_URL,
    });
    expect(body.assembly.excluded).toEqual({ notRelevantCount: 0, scopeMismatchCount: 0 });
    const openUrl = body.assembly.cards.find((card) => card.card.action.kind === 'OPEN_URL');
    expect(openUrl?.status).toBe('BOUND');
    expect(openUrl?.card.action.url).toBe(CURFEW_ITEM_URL);

    // CrawlKit 条目原文（title/excerpt）与抓取元数据不进响应：只有任务域警告与卡。
    assertNoProviderLeak(body);
  });

  it('词表外条目 → 零内容泄漏（只有确定性计数），警告为空、任务仍可续做', async () => {
    const crawler = new MockCrawlerService();
    crawler.addFixture({
      url: FEED_URL,
      text: 'Sports results from the local league',
      items: [
        {
          title: 'Local football league announces new season schedule',
          url: 'https://news.example.invalid/yangon/football',
          publishedAt: daysAgoIso(0),
          excerpt: 'The league season starts next month.',
        },
      ],
    });
    const app = harness({ crawler, situationFeeds: [{ url: FEED_URL }] }).app;
    await seedUser(app, USER_ZH, 'zh-CN', { CURRENT_SITUATION: [areaEvidence()] });

    const res = await postJson(app, `/api/task/packs/${USER_ZH}/steps/CURRENT_SITUATION/assemble`, {
      packId: FIRST72_PACK_ID,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      assembly: {
        routing: string;
        warnings: unknown[];
        excluded: { notRelevantCount: number };
        evaluatedCount: number;
      };
    };
    expect(body.assembly.routing).toBe('RECORD_ONLY_NO_ACTION');
    expect(body.assembly.warnings).toEqual([]);
    expect(body.assembly.excluded.notRelevantCount).toBe(1);
    expect(body.assembly.evaluatedCount).toBe(1);
    assertNoProviderLeak(body);
  });

  it('无已登记喂给源（situationFeeds 为空）→ 跳过抓取，事件证据 UNGROUNDED，零状态合法', async () => {
    const crawler = newCrawler();
    const app = harness({ crawler, situationFeeds: [] }).app;
    await seedUser(app, USER_ZH, 'zh-CN');

    const res = await postJson(app, `/api/task/packs/${USER_ZH}/steps/CURRENT_SITUATION/assemble`, {
      packId: FIRST72_PACK_ID,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      assembly: { event: { state: string }; warnings: unknown[]; evaluatedCount: number };
    };
    expect(body.assembly.event.state).toBe('UNGROUNDED');
    expect(body.assembly.warnings).toEqual([]);
    expect(body.assembly.evaluatedCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 主路径：GET_CONNECTED / MONEY（无 provider 调用，上下文 + 已存证据）
// ---------------------------------------------------------------------------

describe('P4-02 assemble 主路径：GET_CONNECTED 与 MONEY（无 provider，占位显式）', () => {
  it('GET_CONNECTED：指南内容无数据源 → 占位卡显式列槽位，MARK_COMPLETE 即绑，步骤可续做', async () => {
    const { app } = harness();
    await seedUser(app, USER_ZH, 'zh-CN', { GET_CONNECTED: [connectivityEvidence()] });

    const res = await postJson(app, `/api/task/packs/${USER_ZH}/steps/GET_CONNECTED/assemble`, {
      packId: FIRST72_PACK_ID,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      assembly: {
        routing: string;
        guide: { state: string; messageKey: string; entries: unknown[] };
        completion: { simState: string; readyToComplete: boolean; blockCode: string | null };
        cards: Array<{ status: string; presentableAsCurrent: boolean; unfilledSlots: string[]; card: { action: { kind: string } } }>;
      };
    };
    expect(body.assembly.routing).toBe('CHECK_MOBILE_DATA');
    expect(body.assembly.guide.state).toBe('CURRENT');
    expect(body.assembly.guide.entries).toEqual([]);
    expect(body.assembly.completion).toMatchObject({ simState: 'READY', readyToComplete: true, blockCode: null });

    const statuses = body.assembly.cards.map((card) => card.status);
    expect(statuses).toEqual(['PLACEHOLDER', 'PLACEHOLDER', 'PLACEHOLDER', 'BOUND']);
    // The domain owns presentation freshness: placeholders are never current,
    // even if the step-level guide itself has a valid evidence reference.
    expect(body.assembly.cards.slice(0, 3).every((card) => card.presentableAsCurrent === false)).toBe(true);
    expect(body.assembly.cards[3]?.card.action.kind).toBe('MARK_COMPLETE');
    expect(body.assembly.cards[3]?.presentableAsCurrent).toBe(true);
    // A visible MARK_COMPLETE action is not proof that it was clicked or persisted.
    const packView = await get(app, `/api/task/packs/${USER_ZH}`);
    const packSummary = (await packView.json()) as { pack: { steps: Array<{ id: string; state: string }> } };
    expect(packSummary.pack.steps.find((step) => step.id === 'GET_CONNECTED')?.state).toBe('TODO');
    assertNoProviderLeak(body);
  });

  it('MONEY：上下文就绪度只读透传；有 RATE 证据但无数值来源 → 汇率不进载荷（fail-closed）', async () => {
    const { app } = harness();
    await seedUser(app, USER_ZH, 'zh-CN', { MONEY: [rateEvidence()] });

    const res = await postJson(app, `/api/task/packs/${USER_ZH}/steps/MONEY/assemble`, {
      packId: FIRST72_PACK_ID,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      assembly: {
        readiness: { state: string; canPay: boolean; blockCode: string | null };
        rate: { state: string; presentable: boolean; text: string | null };
        exchange: { locations: unknown[]; selected: unknown };
        cards: Array<{ status: string; presentableAsCurrent: boolean; card: { labelKey: string; action: { kind: string; text?: string } } }>;
      };
    };
    expect(body.assembly.readiness).toMatchObject({ state: 'READY', canPay: true, blockCode: null });
    expect(body.assembly.rate.state).toBe('CURRENT');
    expect(body.assembly.rate.presentable).toBe(false);
    expect(body.assembly.rate.text).toBeNull();
    expect(body.assembly.exchange.locations).toEqual([]);
    expect(body.assembly.exchange.selected).toBeNull();
    // 汇率数值无来源时 COPY 卡必须保持占位，绝不编造可复制的数字。
    const rateCard = body.assembly.cards.find((card) => card.card.labelKey.endsWith('show_current_rate'));
    expect(rateCard?.status).toBe('PLACEHOLDER');
    expect(rateCard?.presentableAsCurrent).toBe(false);
    assertNoProviderLeak(body);
  });
});

// ---------------------------------------------------------------------------
// provider 失败三注入：确定性错误形状，响应体不含 provider 原始字段
// ---------------------------------------------------------------------------

describe('P4-02 provider 失败三注入 → 既有确定性错误形状（无原始错误体）', () => {
  it('CLP TIMEOUT → 503 PROVIDER_FAILURE（provider=CITY_LOCATION），注入细节不透传', async () => {
    const clp = newClp();
    clp.failNext('resolve', 'TIMEOUT');
    const { app } = harness({ cityLocation: clp });
    await seedUser(app, USER_ZH, 'zh-CN', { GET_TO_DESTINATION: [placeEvidence()] });

    const res = await postJson(app, `/api/task/packs/${USER_ZH}/steps/GET_TO_DESTINATION/assemble`, {
      packId: FIRST72_PACK_ID,
      destinationQuery: 'golden view',
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as Record<string, unknown>;
    expectProviderFailureBody(body, 'CITY_LOCATION', 'TIMEOUT');
    // CLP fake 注入的 details（operation/injected 等 provider 侧诊断载荷）不透传；
    // correlationId 是本项目侧运维归因字段，属于既有确定性形状的一部分。
    expect(body).not.toHaveProperty('details');
    expect(body).not.toHaveProperty('requestId');
  });

  it('YISHU UNAVAILABLE → 503 PROVIDER_FAILURE（provider=YISHU），wire 字段不透传', async () => {
    const yishu = new FakeYishuService();
    yishu.scriptFault({ status: 503, code: 'UNAVAILABLE', message: 'YISHU 计划内不可用', times: 99 });
    const { app } = harness({ translation: yishu });
    await seedUser(app, USER_ZH, 'zh-CN');

    const res = await postJson(app, `/api/task/packs/${USER_ZH}/steps/COMMUNICATE/assemble`, {
      packId: FIRST72_PACK_ID,
      communicate: {
        scenario: 'TAXI',
        phrase: {
          templateKey: 'first72.communicate.scenario.taxi.take_me_to_this_address',
          text: 'Please take me to this address: Golden View Hotel',
        },
        counterpartLanguage: 'my',
        protectedValues: [{ id: 'pv-destination', value: DESTINATION_LABEL, type: 'ADDRESS' }],
      },
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as Record<string, unknown>;
    expectProviderFailureBody(body, 'YISHU', 'UNAVAILABLE');
    // YISHU wire 字段（requestId/clientRef/segments/validation）不透传给 Web。
    expect(JSON.stringify(body)).not.toContain('requestId');
    expect(JSON.stringify(body)).not.toContain('clientRef');
  });

  it('CrawlKit 失败 → 503 PROVIDER_FAILURE（provider=CRAWLKIT），归一化错误体不透传', async () => {
    const { app } = harness({ crawler: failingCrawler(), situationFeeds: [{ url: FEED_URL }] });
    await seedUser(app, USER_ZH, 'zh-CN', { CURRENT_SITUATION: [areaEvidence()] });

    const res = await postJson(app, `/api/task/packs/${USER_ZH}/steps/CURRENT_SITUATION/assemble`, {
      packId: FIRST72_PACK_ID,
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as Record<string, unknown>;
    expectProviderFailureBody(body, 'CRAWLKIT', 'TIMEOUT');
    // 归一化失败信封的其余字段（providerCode/providerRequestId/retryAfterMs）不透传；
    // correlationId 是本项目侧运维归因字段（此处为注入值），属于既有确定性形状。
    expect(body).not.toHaveProperty('providerCode');
    expect(body).not.toHaveProperty('providerRequestId');
  });

  it('provider 失败不落任何仓储状态：步骤状态与证据保持原样（任务可续做）', async () => {
    const clp = newClp();
    clp.failNext('resolve', 'TIMEOUT');
    const { app, comp } = harness({ cityLocation: clp });
    await seedUser(app, USER_ZH, 'zh-CN', { GET_TO_DESTINATION: [placeEvidence()] });
    const before = await comp.tasks.getTaskPack(USER_ZH, FIRST72_PACK_ID);
    const evidenceBefore = await comp.tasks.getStepEvidence(USER_ZH, FIRST72_PACK_ID, 'GET_TO_DESTINATION');

    await postJson(app, `/api/task/packs/${USER_ZH}/steps/GET_TO_DESTINATION/assemble`, {
      packId: FIRST72_PACK_ID,
      destinationQuery: 'golden view',
    });

    const after = await comp.tasks.getTaskPack(USER_ZH, FIRST72_PACK_ID);
    expect(after).toEqual(before);
    expect(await comp.tasks.getStepEvidence(USER_ZH, FIRST72_PACK_ID, 'GET_TO_DESTINATION')).toEqual(
      evidenceBefore,
    );
  });
});

// ---------------------------------------------------------------------------
// 装配结果与 repo 落库状态一致（只读投影，不伪造进度）
// ---------------------------------------------------------------------------

describe('P4-02 装配结果与 repo 落库状态一致', () => {
  it('assemble 前后：步骤状态、进度汇总、证据引用与仓储完全一致', async () => {
    const { app, comp } = harness({ cityLocation: newClp() });
    await seedUser(app, USER_ZH, 'zh-CN', { GET_TO_DESTINATION: [placeEvidence()] });
    const progressBefore = await comp.tasks.listTaskPacks(USER_ZH);

    const res = await postJson(app, `/api/task/packs/${USER_ZH}/steps/GET_TO_DESTINATION/assemble`, {
      packId: FIRST72_PACK_ID,
      destinationQuery: 'golden view',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      step: { id: string; state: string };
      assembly: { cards: unknown[] };
    };

    // 响应里的步骤状态 = 仓储读回的步骤状态（全 TODO，assemble 不产生转移）。
    const pack = await comp.tasks.getTaskPack(USER_ZH, FIRST72_PACK_ID);
    expect(pack).not.toBeNull();
    const repoStep = pack?.steps.find((step) => step.id === 'GET_TO_DESTINATION');
    expect(repoStep?.state).toBe('TODO');
    expect(body.step.state).toBe(repoStep?.state);
    await expect(comp.tasks.listTaskPacks(USER_ZH)).resolves.toEqual(progressBefore);

    // 已存证据原样成为卡片证据：响应证据与仓储证据一致（同一引用组）。
    const stored = await comp.tasks.getStepEvidence(USER_ZH, FIRST72_PACK_ID, 'GET_TO_DESTINATION');
    const card = (body.assembly.cards as Array<{ card: { evidence: Array<{ evidenceId: string }> } }>).find(
      (item) => item.card.evidence.length > 0,
    );
    expect(card?.card.evidence.map((ref) => ref.evidenceId)).toEqual(stored.map((ref) => ref.evidenceId));
  });

  it('上下文不存在 → 404 NOT_FOUND；包不存在 / 未知步骤 → 404 STEP_NOT_FOUND', async () => {
    const { app } = harness({ cityLocation: newClp() });

    const noContext = await postJson(app, `/api/task/packs/nobody/steps/GET_CONNECTED/assemble`, {
      packId: FIRST72_PACK_ID,
    });
    expect(noContext.status).toBe(404);
    expect(((await noContext.json()) as { error: string }).error).toBe('NOT_FOUND');

    await seedUser(app, USER_ZH, 'zh-CN');
    const noPack = await postJson(app, `/api/task/packs/${USER_ZH}/steps/GET_CONNECTED/assemble`, {
      packId: 'no-such-pack',
    });
    expect(noPack.status).toBe(404);
    expect(((await noPack.json()) as { error: string }).error).toBe('STEP_NOT_FOUND');

    const badStep = await postJson(app, `/api/task/packs/${USER_ZH}/steps/NO_SUCH_STEP/assemble`, {
      packId: FIRST72_PACK_ID,
    });
    expect(badStep.status).toBe(404);
    expect(((await badStep.json()) as { error: string }).error).toBe('STEP_NOT_FOUND');

    const missingBody = await postJson(app, `/api/task/packs/${USER_ZH}/steps/GET_CONNECTED/assemble`, {});
    expect(missingBody.status).toBe(400);
    expect(((await missingBody.json()) as { error: string }).error).toBe('VALIDATION_ERROR');
  });

  it('五个 First72 步骤全部可装配（步骤词表外的 stepId 才被拒）', async () => {
    const { app } = harness({ cityLocation: newClp(), crawler: newCrawler(), situationFeeds: [{ url: FEED_URL }] });
    await seedUser(app, USER_ZH, 'zh-CN', {
      GET_TO_DESTINATION: [placeEvidence()],
      CURRENT_SITUATION: [areaEvidence()],
    });
    for (const stepId of FIRST72_STEP_IDS) {
      const res = await postJson(app, `/api/task/packs/${USER_ZH}/steps/${stepId}/assemble`, {
        packId: FIRST72_PACK_ID,
        ...(stepId === 'GET_TO_DESTINATION' ? { destinationQuery: 'golden view' } : {}),
        ...(stepId === 'COMMUNICATE'
          ? {
              communicate: {
                scenario: 'TAXI',
                phrase: {
                  templateKey: 'first72.communicate.scenario.taxi.please_stop_here',
                  text: 'Please stop here.',
                },
                counterpartLanguage: 'my',
              },
            }
          : {}),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { stepId: string };
      expect(body.stepId).toBe(stepId);
    }
  });
});

// ---------------------------------------------------------------------------
// 组合根注入位：生产禁 mock 断言覆盖新增注入位（CLP / situationFeeds）
// ---------------------------------------------------------------------------

describe('P4-02 组合根：CLP 注入位与 situation feeds', () => {
  const PROD_ENV = {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/mm',
    CRAWLER_SERVICE_URL: 'https://crawlkit.example.internal',
    TRANSLATION_SERVICE_URL: 'https://yishu.example.internal',
    CITY_LOCATION_SERVICE_URL: 'https://clp.example.internal',
  } as const;

  it('生产 + CITY_LOCATION_SERVICE_URL → 真实 CLP 客户端，绝不回退 fake', async () => {
    const comp = compose(PROD_ENV);
    expect(comp.cityLocation).toBeInstanceOf(HttpCityLocationClient);
    expect(comp.cityLocation).not.toBeInstanceOf(FakeCityLocationService);
    await comp.close();
  });

  it('生产缺 CITY_LOCATION_SERVICE_URL → CompositionError 点名变量与 EXT-CLP（不静默降级）', () => {
    const { CITY_LOCATION_SERVICE_URL: _omitted, ...env } = PROD_ENV;
    void _omitted;
    try {
      compose(env);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(CompositionError);
      expect((err as Error).message).toContain('CITY_LOCATION_SERVICE_URL');
      expect((err as Error).message).toContain('EXT-CLP');
    }
  });

  it('test 模式忽略 CLP URL：一律 fake（测试必须确定、不打外部网络）', async () => {
    const comp = compose({ NODE_ENV: 'test', CITY_LOCATION_SERVICE_URL: 'https://clp.example.internal' });
    expect(comp.cityLocation).toBeInstanceOf(FakeCityLocationService);
    await comp.close();
  });

  it('development：URL 在场接真实客户端，缺省用 fake（本地零配置可跑，绝不进生产）', async () => {
    const withUrl = compose({ NODE_ENV: 'development', CITY_LOCATION_SERVICE_URL: 'https://clp.example.internal' });
    expect(withUrl.cityLocation).toBeInstanceOf(HttpCityLocationClient);
    await withUrl.close();

    const withoutUrl = compose({ NODE_ENV: 'development' });
    expect(withoutUrl.cityLocation).toBeInstanceOf(FakeCityLocationService);
    await withoutUrl.close();
  });

  it('SITUATION_FEED_URLS → 组合根解析为 situationFeeds 注入位（缺省为空）', async () => {
    const comp = compose({
      NODE_ENV: 'test',
      SITUATION_FEED_URLS: 'https://a.example.invalid/feed, https://b.example.invalid/feed',
    });
    expect(comp.situationFeeds).toEqual([
      { url: 'https://a.example.invalid/feed' },
      { url: 'https://b.example.invalid/feed' },
    ]);
    await comp.close();

    const empty = compose({ NODE_ENV: 'test' });
    expect(empty.situationFeeds).toEqual([]);
    await empty.close();
  });

  it('boot 前不握手：compose 只构造；CLP 能力握手随 verifyProviderCapabilities 暴露（dev 可跳过）', async () => {
    // URL 在场的 dev 组合：握手推迟到 boot（verifyProviderCapabilities），构造期不联网。
    const comp = compose({
      NODE_ENV: 'development',
      CITY_LOCATION_SERVICE_URL: 'http://127.0.0.1:9',
      SKIP_PROVIDER_CAPABILITY_CHECK: '1',
    });
    await expect(comp.verifyProviderCapabilities()).resolves.toBeUndefined();
    await comp.close();
  });
});
