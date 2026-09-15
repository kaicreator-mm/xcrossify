/**
 * P3-07 First72 End-to-End Gate — LOW（Phase 3 收口）。
 *
 * 把 P3-01..06 的五步装配、P1-07 任务仓储（MemoryTaskRepository）与三个外部适配器
 * 契约 fake（@xcrossify/city-location-client / @xcrossify/translation-client / @xcrossify/crawler-client）
 * 组合成完整用户旅程，验收六条门禁（每条至少一个用例、显式断言）：
 *
 *   1. 同一任务语义：zh-CN 与 en 两个用户走同一装配函数，产物差异只在用户语言相关的
 *      意图字段（TRANSLATE targetLanguage / YISHU 请求 sourceLang），entryKey /
 *      messageKey / 步骤顺序 / 证据要求完全一致（语义投影后两份产物全等）；
 *   2. provider 失败处理：CLP 超时（PROVIDER_UNAVAILABLE）、YISHU 不可用、
 *      CrawlKit 条目不相关三类注入下，步骤不崩溃、给出确定性拒绝码/占位，
 *      任务仍可续做或显式转人工；
 *   3. 歧义地点：CLP AMBIGUOUS 多候选 → 确定性 AMBIGUOUS + 消歧编号，不自动选中，
 *      任务进度不被污染；
 *   4. 陈旧证据不得变当前建议：>30 天地点证据 / >2 天汇率 / >1 天局势条目，
 *      对应卡片 first72CardIsPresentableAsCurrent=false 且警告/归档 messageKey 出现；
 *   5. 任务可恢复：memory-task-repo 持久化五步任务包，模拟中断（完成 2 步后重建上下文），
 *      状态、证据引用、动作卡槽位可从仓储重建且与中断前一致；
 *   6. 完成路径：五步依次 MARK_COMPLETE 走 task/state 转移表到 DONE，
 *      非法转移（BLOCKED→DONE 等）被确定性拒绝。
 *
 * 硬约束（AGENTS.md §8 / TASK_PACK P3-07）：零真实网络（三个 provider 全部走契约
 * fake）、常量 NOW、不使用 MM_TEST_DATABASE_URL 门控的真库套件（memory-task-repo）。
 * 场景内跨步骤数据流（组合层职责，与 P3-02..06 各自测试互补）：
 *   CLP resolve → 目的地 LocationRef/localName →（a）CLP nearby 找兑换点 → MONEY、
 *   （b）受保护地址值 → COMMUNICATE、（c）任务相关位置 → CURRENT_SITUATION；
 *   语言对语义比较刻意让两个用户共享同一套运行时数据（词典渲染的 phrase.text 等
 *   调用方展示数据不变），从而把「平台自身的语言泄漏」隔离成唯一可能的差异来源。
 */

import { FakeCityLocationService, type FakeLocationSeed } from '@xcrossify/city-location-client';
import { FakeYishuService, ProviderFailureError } from '@xcrossify/translation-client';
import { MockCrawlerService, unwrap, type MockCrawlFixture } from '@xcrossify/crawler-client';
import { describe, expect, it } from 'vitest';

import {
  assembleFirst72CommunicateStep,
  assembleFirst72MoneyStep,
  assembleFirst72SituationStep,
  assembleGetConnectedStep,
  assembleGetToDestinationStep,
  buildFirst72CommunicateTranslateRequest,
  createFirst72TaskPack,
  deriveFirst72Plan,
  FIRST72_PACK_ID,
  FIRST72_STEP_CARD_TEMPLATES,
  FIRST72_STEP_EVIDENCE_REQUIREMENTS,
  FIRST72_STEP_IDS,
  first72CardIsPresentableAsCurrent,
  first72StepDefinitions,
  GET_TO_DESTINATION_LOCAL_NAME_ENTRY_KEY,
  GET_TO_DESTINATION_PLACE_NAME_ENTRY_KEY,
  MemoryTaskRepository,
  parseFirst72CommunicateInput,
  parseFirst72TaskPack,
  resolveGetConnectedCompletion,
  summarizeTaskPack,
  toUserContextDto,
  transitionStepState,
  type EvidenceRef,
  type First72BoundActionCard,
  type First72CommunicateResult,
  type First72CommunicateTranslateRequest,
  type First72MoneyResult,
  type First72Plan,
  type First72SituationResult,
  type GetConnectedResult,
  type GetToDestinationResult,
  type ParseResult,
  type TaskPack,
  type UserContext,
} from '../src/index.js';

// ---------------------------------------------------------------------------
// 常量 NOW 与场景运行时数据（zh/en 两个用户共享，见文件头「语言对语义比较」注记）
// ---------------------------------------------------------------------------

const NOW = new Date('2026-09-12T00:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

function at(daysBeforeNow: number): Date {
  return new Date(NOW.getTime() - daysBeforeNow * DAY_MS);
}

/** 目的地的当地语名称（CLP localName，逐字节进入 COPY / 受保护值 / 消歧候选）。 */
const LOCAL_NAME = 'ရွှေမြင်ကွင်း ဟိုတယ်';

const CONNECT_GUIDE_ENTRIES = [
  { entryKey: 'first72.connect.guide.what-to-bring', kind: 'WHAT_TO_BRING', value: 'Passport with visa page' },
  { entryKey: 'first72.connect.guide.counter-script', kind: 'SCRIPT', value: 'I would like to buy a tourist SIM card.' },
  {
    entryKey: 'first72.connect.guide.activation-prompt',
    kind: 'OPERATOR_UI_TEXT',
    value: 'Please insert the SIM and dial *123# to activate.',
  },
  { entryKey: 'first72.connect.guide.shop-address', kind: 'SHOP_ADDRESS', value: 'Shop 12, Junction Square, Yangon' },
  { entryKey: 'first72.connect.guide.business-hours', kind: 'BUSINESS_HOURS', value: '09:00-21:00 daily' },
] as const;

const CONNECT_PROVIDER_HANDOFF = {
  operatorKey: 'first72.connect.provider.example_operator',
  pageUrl: 'https://operator.example.com/tourist-sim',
} as const;

const TAXI_TEMPLATE_KEY = 'first72.communicate.scenario.taxi.take_me_to_this_address';
/** fake 夹具场景（daily-emergency：reviewRequired=false）。 */
const YISHU_SCENE_ID = 'daily-emergency';
/** 对方话语（运行时数据，与用户语言无关）。 */
const COUNTERPART_TEXT = 'the driver said something in Burmese';
const FEED_SOURCE_ID = 'e2e-situation-feed';

// ---------------------------------------------------------------------------
// 证据构造（按 evidence/ref.ts 的时敏纪律：时敏数据显式声明过期时刻）
// ---------------------------------------------------------------------------

function guideEvidence(overrides: Partial<EvidenceRef> = {}): EvidenceRef {
  return {
    evidenceId: 'ev-connect-guide',
    kind: 'CONNECTIVITY',
    sourceRef: 'https://operator.example.com/mm/sim-guide',
    observedAt: at(0),
    expiresAt: null,
    ...overrides,
  };
}

function placeEvidence(overrides: Partial<EvidenceRef> = {}): EvidenceRef {
  return {
    evidenceId: 'ev-destination-place',
    kind: 'LOCATION',
    sourceRef: 'https://clp.example.invalid/places/clp-place-001',
    observedAt: at(0),
    expiresAt: at(-30), // 观测 + 30 天（新鲜证据的显式过期时刻）
    ...overrides,
  };
}

function rateEvidence(overrides: Partial<EvidenceRef> = {}): EvidenceRef {
  return {
    evidenceId: 'ev-money-rate',
    kind: 'RATE',
    sourceRef: 'https://rates.example.invalid/usd-mmk',
    observedAt: at(0),
    expiresAt: at(-2),
    ...overrides,
  };
}

function paymentEvidence(overrides: Partial<EvidenceRef> = {}): EvidenceRef {
  return {
    evidenceId: 'ev-money-payment',
    kind: 'PAYMENT',
    sourceRef: 'https://payments.example.invalid/mm/accepted',
    observedAt: at(1),
    expiresAt: at(-29),
    ...overrides,
  };
}

function exchangeEvidence(overrides: Partial<EvidenceRef> = {}): EvidenceRef {
  return {
    evidenceId: 'ev-money-exchange',
    kind: 'LOCATION',
    sourceRef: 'https://clp.example.invalid/atm/atm-0001',
    observedAt: at(1),
    expiresAt: at(-89),
    ...overrides,
  };
}

function referenceEvidence(overrides: Partial<EvidenceRef> = {}): EvidenceRef {
  return {
    evidenceId: 'ev-communicate-reference',
    kind: 'LOCATION',
    sourceRef: 'https://clp.example.invalid/places/clp-place-001',
    observedAt: at(0),
    expiresAt: at(-30),
    ...overrides,
  };
}

function areaEvidence(overrides: Partial<EvidenceRef> = {}): EvidenceRef {
  return {
    evidenceId: 'ev-situation-area',
    kind: 'LOCATION',
    sourceRef: 'https://clp.example.invalid/places/clp-place-001',
    observedAt: at(0),
    expiresAt: at(-30),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 契约 fake 组合（零真实网络）
// ---------------------------------------------------------------------------

/** CLP fake：目的地酒店 + 周边 ATM（MONEY 的兑换点来自 CLP nearby）。 */
function newE2eClp(): FakeCityLocationService {
  const fake = new FakeCityLocationService();
  const seeds: readonly FakeLocationSeed[] = [
    {
      locationId: 'clp-place-001',
      kind: 'HOTEL',
      displayName: 'Golden View Hotel',
      localName: LOCAL_NAME,
      aliases: ['golden view'],
      coordinates: { lat: 16.87, lng: 96.19 },
      confidence: 0.92,
      categories: ['hotel', 'lodging'],
      freshness: { status: 'CURRENT', evaluatedAt: at(0) },
    },
    {
      locationId: 'atm-0001',
      kind: 'ATM',
      displayName: 'KBZ ATM - Junction Square',
      localName: null,
      aliases: ['junction square atm'],
      coordinates: { lat: 16.87, lng: 96.18 },
      confidence: 0.8,
      categories: ['atm', 'bank'],
      freshness: { status: 'CURRENT', evaluatedAt: at(0) },
    },
  ];
  for (const seed of seeds) fake.addLocation(seed);
  return fake;
}

/** 宵禁条目（CrawlKit fixture；publishedAt 是原文明确标注的日期）。 */
function curfewFixture(publishedAt: string = '2026-09-11T18:00:00.000Z'): MockCrawlFixture {
  const title = 'Night curfew imposed around the Golden View Hotel area';
  const excerpt = 'Residents are advised to stay indoors between 20:00 and 06:00.';
  const url = 'https://news.example.invalid/yangon-curfew';
  return {
    url,
    title,
    text: excerpt,
    publishedAt,
    items: [{ title, url, publishedAt, excerpt }],
  };
}

/** 走真实 YishuClient + 契约 fake 传输完成一次翻译，并把结果/失败包成信封（数据形态）。 */
async function deliver(service: FakeYishuService, request: First72CommunicateTranslateRequest): Promise<unknown> {
  try {
    const res = await service.translate(request);
    return { ok: true, value: res };
  } catch (err) {
    if (err instanceof ProviderFailureError) return { ok: false, error: { code: err.failure.kind } };
    throw err;
  }
}

// ---------------------------------------------------------------------------
// 用户上下文与任务仓储会话
// ---------------------------------------------------------------------------

function userContext(lang: 'zh-CN' | 'en', overrides: Partial<UserContext> = {}): UserContext {
  return {
    preferredLanguage: lang,
    nationality: 'MM',
    arrivalDate: new Date('2026-09-10T00:00:00.000Z'),
    locations: {
      current: { provider: 'city-location', id: 'clp-current-yangon', label: 'Downtown Yangon' },
      home: null,
      office: null,
    },
    sim: { state: 'NOT_READY', providerLabel: 'Ooredoo' },
    payment: { state: 'READY', availableMethods: ['CASH', 'MOBILE_WALLET'] },
    ...overrides,
  };
}

function requireOk<T>(result: ParseResult<T>, what: string): T {
  if (!result.ok) throw new Error(`${what} 装配失败：${result.issues.join('；')}`);
  return result.value;
}

/** 独立的仓储会话：上下文 + 五步任务包落库（memory 实现，无真库、无门控环境变量）。 */
async function newTaskSession(
  userId: string,
  lang: 'zh-CN' | 'en',
): Promise<{ readonly repo: MemoryTaskRepository; readonly pack: TaskPack }> {
  const repo = new MemoryTaskRepository();
  const put = await repo.putUserContext(userId, toUserContextDto(userContext(lang)));
  if (!put.ok) throw new Error(`上下文落库失败：${put.issues.join('；')}`);
  const pack = createFirst72TaskPack();
  const created = await repo.createTaskPack(userId, pack);
  if (!created.ok) throw new Error(`任务包落库失败：${created.issues.join('；')}`);
  return { repo, pack };
}

/** 仓储里的第一步照常推进（provider 失败不阻断任务续做的证明）。 */
async function completeFirstStepInRepo(repo: MemoryTaskRepository, userId: string): Promise<void> {
  const toInProgress = await repo.transitionTaskStep(userId, FIRST72_PACK_ID, 'GET_CONNECTED', 'IN_PROGRESS');
  if (!toInProgress.ok) throw new Error(`第一步 IN_PROGRESS 被拒：${toInProgress.reason}`);
  const toDone = await repo.transitionTaskStep(userId, FIRST72_PACK_ID, 'GET_CONNECTED', 'DONE');
  if (!toDone.ok) throw new Error(`第一步 DONE 被拒：${toDone.reason}`);
  const pack = await repo.getTaskPack(userId, FIRST72_PACK_ID);
  if (pack === null) throw new Error('任务包读取失败');
  expect(summarizeTaskPack(pack).currentStepId).toBe('GET_TO_DESTINATION');
}

// ---------------------------------------------------------------------------
// E2E 场景装配：五步串联 + 任务仓储 + 三个契约 fake
// ---------------------------------------------------------------------------

interface First72Scenario {
  readonly lang: 'zh-CN' | 'en';
  readonly context: UserContext;
  readonly plan: First72Plan;
  readonly pack: TaskPack;
  readonly repo: MemoryTaskRepository;
  readonly userId: string;
  readonly connect: GetConnectedResult;
  readonly destination: GetToDestinationResult;
  readonly money: First72MoneyResult;
  readonly communicate: First72CommunicateResult;
  readonly situation: First72SituationResult;
}

async function runFirst72Scenario(lang: 'zh-CN' | 'en'): Promise<First72Scenario> {
  const clp = newE2eClp();
  const context = userContext(lang);

  // ── 计划装配（P3-01）：同一装配函数，两个用户只有 preferredLanguage 不同。
  const plan = deriveFirst72Plan(context, { now: NOW });

  // ── 任务仓储（P1-07）：上下文与五步任务包落库。
  const repo = new MemoryTaskRepository();
  const userId = `e2e-first72-${lang}`;
  const put = await repo.putUserContext(userId, toUserContextDto(context));
  if (!put.ok) throw new Error(`上下文落库失败：${put.issues.join('；')}`);
  const created = await repo.createTaskPack(userId, plan.pack);
  if (!created.ok) throw new Error(`任务包落库失败：${created.issues.join('；')}`);

  // ── 第 1 步 GET_CONNECTED（P3-02）：指南 + handoff + 槽位填充。
  const connect = requireOk(
    assembleGetConnectedStep(
      {
        sim: context.sim,
        preferredLanguage: lang,
        guideEntries: CONNECT_GUIDE_ENTRIES.map((entry) => ({ ...entry })),
        providerHandoff: { ...CONNECT_PROVIDER_HANDOFF },
        evidence: [guideEvidence()],
      },
      { now: NOW },
    ),
    'GET_CONNECTED',
  );

  // ── 第 2 步 GET_TO_DESTINATION（P3-03）：CLP resolve（fake 信封原样过输入边界）。
  const resolveEnvelope = await clp.resolve({ query: 'golden view', locale: lang });
  const destination = requireOk(
    assembleGetToDestinationStep(
      {
        preferredLanguage: lang,
        resolveResult: resolveEnvelope,
        evidence: [placeEvidence()],
      },
      { now: NOW },
    ),
    'GET_TO_DESTINATION',
  );
  const destinationView = destination.destination;
  if (destinationView === null) throw new Error('E2E 场景必须唯一命中目的地（EXACT_ONE）');
  const destinationRef = destinationView.locationRef;
  const destinationLocalName = destinationView.localName ?? destinationView.displayName;

  // ── 第 3 步 MONEY（P3-04）：兑换点来自 CLP nearby（目的地周边，跨步骤数据流）。
  const nearbyEnvelope = await clp.nearby({
    center: { locationId: destinationRef.id },
    categories: ['atm'],
    locale: lang,
  });
  if (!nearbyEnvelope.ok) throw new Error(`CLP nearby 失败：${nearbyEnvelope.error.code}`);
  const exchangeLocations = nearbyEnvelope.value.map((candidate) => ({
    provider: 'city-location' as const,
    id: candidate.locationId,
    label: candidate.displayName,
  }));
  const money = requireOk(
    assembleFirst72MoneyStep(
      {
        sim: context.sim,
        payment: context.payment,
        guideEntries: [
          {
            entryKey: 'first72.money.guide.cash-on-hand',
            kind: 'CASH_ON_HAND',
            value: 'Keep about MMK 50,000 in small notes.',
          },
          {
            entryKey: 'first72.money.guide.atm-withdrawal',
            kind: 'ATM_WITHDRAWAL',
            value: 'ATMs accept foreign cards; the fee is MMK 5,000 per withdrawal.',
          },
        ],
        exchangeLocations,
        rateQuote: {
          baseCurrency: 'USD',
          quoteCurrency: 'MMK',
          valueText: '2100',
          sourceUrl: 'https://rates.example.invalid/usd-mmk',
        },
        evidence: [rateEvidence(), paymentEvidence(), exchangeEvidence()],
      },
      { now: NOW },
    ),
    'MONEY',
  );

  // ── 第 4 步 COMMUNICATE（P3-05）：受保护地址 = 目的地当地语名称（跨步骤数据流），
  //     YISHU 请求 → 契约 fake 翻译 → 交付物信封 → 完整性闸门。
  const communicateBase = {
    scenario: 'TAXI',
    preferredLanguage: lang,
    counterpartLanguage: 'my',
    yishuSceneId: YISHU_SCENE_ID,
    phrase: {
      templateKey: TAXI_TEMPLATE_KEY,
      text: `Please take me to this address: ${destinationLocalName}`,
    },
    protectedValues: [
      {
        id: 'first72.communicate.protected.destination-address',
        value: destinationLocalName,
        type: 'ADDRESS',
      },
    ],
    delivery: null,
    counterpartText: COUNTERPART_TEXT,
    evidence: [referenceEvidence()],
  };
  const parsedCommunicate = requireOk(parseFirst72CommunicateInput(communicateBase), 'COMMUNICATE 输入');
  const translateRequest = buildFirst72CommunicateTranslateRequest(parsedCommunicate);
  const yishu = new FakeYishuService();
  const delivery = await deliver(yishu, translateRequest);
  const communicate = requireOk(
    assembleFirst72CommunicateStep({ ...communicateBase, delivery }, { now: NOW }),
    'COMMUNICATE',
  );

  // ── 第 5 步 CURRENT_SITUATION（P3-06）：CrawlKit 条目（fake 抓取，零网络），
  //     影响范围 = 目的地 LocationRef（跨步骤数据流）。
  const crawler = new MockCrawlerService();
  const fixture = curfewFixture();
  crawler.addFixture(fixture);
  const submitted = unwrap(await crawler.submit({ url: fixture.url, sourceId: FEED_SOURCE_ID }));
  const crawl = unwrap(await crawler.result(submitted.jobId));
  if (crawl === null) throw new Error('E2E 场景抓取结果未就绪');
  const item = crawl.items[0];
  if (item === undefined) throw new Error('E2E 场景抓取条目缺失');
  const situation = requireOk(
    assembleFirst72SituationStep(
      {
        preferredLanguage: lang,
        entries: [
          {
            item: { title: item.title, url: item.url, publishedAt: item.publishedAt, excerpt: item.excerpt },
            meta: { sourceId: crawl.sourceId ?? FEED_SOURCE_ID, rawHash: crawl.rawHash, fetchedAt: at(0) },
            topics: ['first72.situation.topic.curfew'],
            areaRefs: [destinationRef],
          },
        ],
        taskLocationRefs: [destinationRef],
        evidence: [areaEvidence()],
      },
      { now: NOW },
    ),
    'CURRENT_SITUATION',
  );

  return { lang, context, plan, pack: plan.pack, repo, userId, connect, destination, money, communicate, situation };
}

// ---------------------------------------------------------------------------
// 断言辅助：语义投影（隔离 provider 工件）、messageKey 收集、卡片定位
// ---------------------------------------------------------------------------

/**
 * 语义投影：为「zh 与 en 产物全等」服务。
 *   - Date → ISO 串（结构化比较，不受对象身份影响）；
 *   - requestId → 占位（provider 工件，不属于任务语义）；
 *   - targetLanguage / sourceLang → 占位（用户语言相关的意图字段，
 *     是否随语言正确变化由显式断言单独验证）。
 * 投影后两份产物仍不相等 ⇒ 一定存在平台侧的语言泄漏或装配漂移。
 */
function semanticProjection(value: unknown): unknown {
  if (value instanceof Date) return { $date: value.toISOString() };
  if (Array.isArray(value)) return value.map(semanticProjection);
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if ((key === 'requestId' || key === 'targetLanguage' || key === 'sourceLang') && typeof child === 'string') {
      out[key] = `$LANGUAGE_OR_PROVIDER_ARTIFACT`;
      continue;
    }
    out[key] = semanticProjection(child);
  }
  return out;
}

function artifactsOf(scenario: First72Scenario): Record<string, unknown> {
  return {
    plan: scenario.plan,
    connect: scenario.connect,
    destination: scenario.destination,
    money: scenario.money,
    communicate: scenario.communicate,
    situation: scenario.situation,
  };
}

/** 收集产物里全部 messageKey（含 blockMessageKey / failureMessageKey 等变体），顺序即结构序。 */
function collectMessageKeys(value: unknown, out: string[] = []): readonly string[] {
  if (value instanceof Date || value === null || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const element of value) collectMessageKeys(element, out);
    return out;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (typeof child === 'string' && /messageKey$/i.test(key)) out.push(child);
    else collectMessageKeys(child, out);
  }
  return out;
}

/** 按 payloadSlotId 定位某一步的绑定卡（模板即定义，槽位即契约）。 */
function cardBySlot(
  cards: readonly First72BoundActionCard[],
  stepId: keyof typeof FIRST72_STEP_CARD_TEMPLATES,
  slotId: string | null,
): First72BoundActionCard {
  const template = FIRST72_STEP_CARD_TEMPLATES[stepId].find((item) => item.payloadSlotId === slotId);
  if (template === undefined) throw new Error(`模板缺失：${String(stepId)} / ${String(slotId)}`);
  const bound = cards.find((item) => item.templateId === template.id);
  if (bound === undefined) throw new Error(`卡片缺失：${template.id}`);
  return bound;
}

function cardProjection(cards: readonly First72BoundActionCard[]): readonly unknown[] {
  return cards.map((bound) => ({
    templateId: bound.templateId,
    status: bound.status,
    unfilledSlots: bound.unfilledSlots,
    action: bound.card.action,
    warnings: bound.card.warnings.map((warning) => warning.messageKey),
  }));
}

// ---------------------------------------------------------------------------
// 验收点 1 — 同一任务语义
// ---------------------------------------------------------------------------

describe('P3-07 验收点 1 — 同一任务语义（zh-CN 与 en 走同一装配函数）', () => {
  it('两个用户各自端到端走完五步：语义投影全等；差异只有 TRANSLATE targetLanguage 与 YISHU sourceLang', async () => {
    const zh = await runFirst72Scenario('zh-CN');
    const en = await runFirst72Scenario('en');

    // 两个用户的五步全部装配成功且主张全通过（金色路径门禁）。
    for (const scenario of [zh, en]) {
      expect(scenario.connect.claims.ok, `${scenario.lang} connect claims`).toBe(true);
      expect(scenario.destination.claims.ok, `${scenario.lang} destination claims`).toBe(true);
      expect(scenario.money.claims.ok, `${scenario.lang} money claims`).toBe(true);
      expect(scenario.communicate.claims.ok, `${scenario.lang} communicate claims`).toBe(true);
      expect(scenario.situation.claims.ok, `${scenario.lang} situation claims`).toBe(true);
    }

    // 步骤顺序完全一致，且等于冻结词表顺序。
    const stepIdSequence = (scenario: First72Scenario): readonly string[] => [
      scenario.connect.stepId,
      scenario.destination.stepId,
      scenario.money.stepId,
      scenario.communicate.stepId,
      scenario.situation.stepId,
    ];
    expect(stepIdSequence(zh)).toEqual([...FIRST72_STEP_IDS]);
    expect(stepIdSequence(en)).toEqual([...FIRST72_STEP_IDS]);
    expect(zh.plan.steps.map((step) => step.stepId)).toEqual([...FIRST72_STEP_IDS]);
    expect(en.plan.steps.map((step) => step.stepId)).toEqual([...FIRST72_STEP_IDS]);

    // entryKey 完全一致（connect 指南 / destination 展示 / money 指引 / communicate 话术）。
    const entryKeysOf = (scenario: First72Scenario) => ({
      connect: scenario.connect.guide.entries.map((entry) => entry.entryKey),
      destination: (scenario.destination.destination?.entries ?? []).map((entry) => entry.entryKey),
      money: scenario.money.guideEntries.map((entry) => entry.entryKey),
      communicateSource: scenario.communicate.phrase.entryKey,
      communicateFinal: scenario.communicate.finalPhrase?.entryKey ?? null,
    });
    expect(entryKeysOf(zh)).toEqual(entryKeysOf(en));
    expect(entryKeysOf(zh).connect).toEqual([
      'first72.connect.guide.what-to-bring',
      'first72.connect.guide.counter-script',
      'first72.connect.guide.activation-prompt',
      'first72.connect.guide.shop-address',
      'first72.connect.guide.business-hours',
    ]);
    expect(entryKeysOf(zh).destination).toEqual([
      GET_TO_DESTINATION_PLACE_NAME_ENTRY_KEY,
      GET_TO_DESTINATION_LOCAL_NAME_ENTRY_KEY,
    ]);
    expect(entryKeysOf(zh).money).toEqual(['first72.money.guide.cash-on-hand', 'first72.money.guide.atm-withdrawal']);
    expect(entryKeysOf(zh).communicateFinal).toBe(TAXI_TEMPLATE_KEY);

    // messageKey 完全一致（同一批语言中性 key，P4-03 词典负责文案）。
    const zhMessageKeys = collectMessageKeys(artifactsOf(zh));
    const enMessageKeys = collectMessageKeys(artifactsOf(en));
    expect(zhMessageKeys).toEqual(enMessageKeys);
    expect(zhMessageKeys.length).toBeGreaterThan(10);
    expect(zhMessageKeys).toContain('first72.connect.guide.state.current');
    expect(zhMessageKeys).toContain('first72.destination.resolve.exact_one');
    expect(zhMessageKeys).toContain('first72.money.rate.state.current');
    expect(zhMessageKeys).toContain('first72.communicate.delivery.state.delivered');
    expect(zhMessageKeys).toContain('first72.situation.warning.curfew');

    // 证据要求完全一致：五步声明都来自同一张冻结表（两个用户共享同一装配来源）。
    expect(zh.plan.steps.map((step) => first72StepDefinitions().find((d) => d.stepId === step.stepId)?.evidenceRequirements.map((r) => r.id))).toEqual(
      en.plan.steps.map((step) => first72StepDefinitions().find((d) => d.stepId === step.stepId)?.evidenceRequirements.map((r) => r.id)),
    );
    expect(Object.fromEntries(Object.entries(FIRST72_STEP_EVIDENCE_REQUIREMENTS).map(([stepId, requirements]) => [stepId, requirements.map((r) => r.id)]))).toEqual({
      GET_CONNECTED: ['first72.connect.guide-evidence', 'first72.connect.registration-evidence'],
      GET_TO_DESTINATION: ['first72.destination.place-evidence', 'first72.destination.route-evidence'],
      MONEY: ['first72.money.rate-evidence', 'first72.money.payment-evidence', 'first72.money.exchange-location-evidence'],
      COMMUNICATE: ['first72.communicate.reference-evidence'],
      CURRENT_SITUATION: ['first72.situation.event-evidence', 'first72.situation.area-evidence'],
    });

    // 展示数据（provider 多语字段、跨步骤运行时数据）在两个用户间逐字节一致：
    // 平台不做本地翻译，语言差异只允许来自意图字段与调用方词典数据。
    expect(zh.destination.destination?.displayName).toBe(en.destination.destination?.displayName);
    expect(zh.destination.destination?.localName).toBe(en.destination.destination?.localName);
    expect(zh.communicate.phrase).toEqual(en.communicate.phrase);
    expect(zh.money.rate.text).toBe(en.money.rate.text);
    expect(zh.pack).toEqual(en.pack);

    // 用户语言相关的意图字段确实随语言变化（投影中被占位、此处单独显式断言）。
    expect(cardBySlot(zh.connect.cards, 'GET_CONNECTED', 'first72.connect/ui-text').card.action).toMatchObject({
      kind: 'TRANSLATE',
      targetLanguage: 'zh-CN',
    });
    expect(cardBySlot(en.connect.cards, 'GET_CONNECTED', 'first72.connect/ui-text').card.action).toMatchObject({
      kind: 'TRANSLATE',
      targetLanguage: 'en',
    });
    expect(cardBySlot(zh.destination.cards, 'GET_TO_DESTINATION', 'first72.destination/address-text').card.action).toMatchObject({
      targetLanguage: 'zh-CN',
    });
    expect(cardBySlot(en.destination.cards, 'GET_TO_DESTINATION', 'first72.destination/address-text').card.action).toMatchObject({
      targetLanguage: 'en',
    });
    expect(cardBySlot(zh.communicate.cards, 'COMMUNICATE', 'first72.communicate/counterpart-text').card.action).toMatchObject({
      targetLanguage: 'zh-CN',
    });
    expect(cardBySlot(en.communicate.cards, 'COMMUNICATE', 'first72.communicate/counterpart-text').card.action).toMatchObject({
      targetLanguage: 'en',
    });
    expect(cardBySlot(zh.situation.cards, 'CURRENT_SITUATION', 'first72.situation/update-text').card.action).toMatchObject({
      targetLanguage: 'zh-CN',
    });
    expect(cardBySlot(en.situation.cards, 'CURRENT_SITUATION', 'first72.situation/update-text').card.action).toMatchObject({
      targetLanguage: 'en',
    });
    expect(zh.communicate.request?.sourceLang).toBe('zh');
    expect(en.communicate.request?.sourceLang).toBe('en');
    expect(zh.communicate.request?.targetLang).toBe('my');
    expect(en.communicate.request?.targetLang).toBe('my');
    expect(zh.communicate.request?.clientRef).toBe(en.communicate.request?.clientRef);

    // 终判：掩去两类意图字段与 provider 工件后，两份端到端产物必须全等。
    expect(semanticProjection(artifactsOf(zh))).toEqual(semanticProjection(artifactsOf(en)));
  });
});

// ---------------------------------------------------------------------------
// 验收点 2 — provider 失败三类注入
// ---------------------------------------------------------------------------

describe('P3-07 验收点 2 — provider 失败三类注入（不崩溃、确定性拒绝码/占位、仍可续做或转人工）', () => {
  it('CLP 超时（TIMEOUT 注入）→ PROVIDER_UNAVAILABLE + ASK_HUMAN 显式转人工，实现卡全占位，任务仍可续做', async () => {
    const clp = newE2eClp();
    clp.failNext('resolve', 'TIMEOUT');
    const envelope = await clp.resolve({ query: 'golden view', locale: 'en' });

    const assembled = assembleGetToDestinationStep(
      { preferredLanguage: 'en', resolveResult: envelope, evidence: [placeEvidence()] },
      { now: NOW },
    );
    // 不崩溃：失败信封走确定性映射，返回结构化结果。
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    const result = assembled.value;
    expect(result.resolution).toBe('PROVIDER_UNAVAILABLE');
    expect(result.resolveFailure?.code).toBe('TIMEOUT');
    expect(result.resolveFailure?.messageKey).toBe('first72.destination.resolve.provider_unavailable');
    expect(result.routing).toBe('ASK_HUMAN'); // 显式转人工
    expect(result.destination).toBeNull();
    expect(result.disambiguation).toBeNull();
    // 实现卡全占位并显式列出槽位；MARK_COMPLETE 仍绑定（步骤可收尾/续做）。
    expect(result.cards.map((bound) => bound.status)).toEqual(['PLACEHOLDER', 'PLACEHOLDER', 'PLACEHOLDER', 'BOUND']);
    expect(result.cards.flatMap((bound) => bound.unfilledSlots)).toEqual([
      'first72.destination/place',
      'first72.destination/local-address-text',
      'first72.destination/address-text',
    ]);

    // 任务仍可续做：仓储里 GET_CONNECTED 照常推进，续做锚点移到失败步骤本身。
    const { repo } = await newTaskSession('e2e-clp-timeout', 'en');
    await completeFirstStepInRepo(repo, 'e2e-clp-timeout');
  });

  it('YISHU 不可用（UNAVAILABLE 注入）→ PROVIDER_FAILED + 确定性失败码，COPY 卡占位，人工出口在位，任务仍可续做', async () => {
    const base = {
      scenario: 'TAXI',
      preferredLanguage: 'zh-CN',
      counterpartLanguage: 'my',
      yishuSceneId: YISHU_SCENE_ID,
      phrase: { templateKey: TAXI_TEMPLATE_KEY, text: `Please take me to this address: ${LOCAL_NAME}` },
      protectedValues: [
        { id: 'first72.communicate.protected.destination-address', value: LOCAL_NAME, type: 'ADDRESS' },
      ],
      delivery: null,
      counterpartText: COUNTERPART_TEXT,
      evidence: [referenceEvidence()],
    };
    const parsed = requireOk(parseFirst72CommunicateInput(base), 'COMMUNICATE 输入');
    const request = buildFirst72CommunicateTranslateRequest(parsed);
    const service = new FakeYishuService();
    // times=5：故障要盖过握手 + 重试（与 P3-05 既有打法定一致），让 translate 本身失败。
    service.scriptFault({ status: 503, code: 'UNAVAILABLE', times: 5 });
    const delivery = await deliver(service, request);
    expect(delivery).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } });

    const assembled = assembleFirst72CommunicateStep({ ...base, delivery }, { now: NOW });
    // 不崩溃：提供方失败是显式视图，不是异常。
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    const result = assembled.value;
    expect(result.delivery.state).toBe('PROVIDER_FAILED');
    expect(result.delivery.failureCode).toBe('UNAVAILABLE');
    expect(result.delivery.failureMessageKey).toBe('first72.communicate.delivery.failure.unavailable');
    expect(result.delivery.requestId).toBeNull();
    expect(result.finalPhrase).toBeNull();
    expect(result.routing).toBe('REQUEST_TRANSLATION_VIA_YISHU'); // 路由不被提供方故障改写
    // COPY 卡保持占位并显式列出槽位；NEED_HELP 卡是恒在的人工出口。
    const copy = cardBySlot(result.cards, 'COMMUNICATE', 'first72.communicate/protected-values-text');
    expect(copy.status).toBe('PLACEHOLDER');
    expect(copy.unfilledSlots).toEqual(['first72.communicate/protected-values-text']);
    const helpCard = cardBySlot(result.cards, 'COMMUNICATE', 'first72.communicate/help-summary');
    expect(helpCard.card.action).toMatchObject({ kind: 'NEED_HELP' });
    expect(cardBySlot(result.cards, 'COMMUNICATE', null).card.action).toEqual({ kind: 'MARK_COMPLETE', stepId: 'COMMUNICATE' });

    // 任务仍可续做。
    const { repo } = await newTaskSession('e2e-yishu-unavailable', 'zh-CN');
    await completeFirstStepInRepo(repo, 'e2e-yishu-unavailable');
  });

  it('CrawlKit 条目不相关（词表外话题）→ 零内容泄漏只留计数，警告为空、卡占位、只记录不动作，任务仍可续做', async () => {
    const crawler = new MockCrawlerService();
    const fixture: MockCrawlFixture = {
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
    crawler.addFixture(fixture);
    const submitted = unwrap(await crawler.submit({ url: fixture.url, sourceId: FEED_SOURCE_ID }));
    const crawl = unwrap(await crawler.result(submitted.jobId));
    const item = crawl?.items[0];
    if (item === undefined) throw new Error('fixture 未产出条目');

    const assembled = assembleFirst72SituationStep(
      {
        preferredLanguage: 'en',
        entries: [
          {
            item: { title: item.title, url: item.url, publishedAt: item.publishedAt, excerpt: item.excerpt },
            meta: { sourceId: crawl.sourceId ?? FEED_SOURCE_ID, rawHash: crawl.rawHash, fetchedAt: at(0) },
            topics: ['first72.situation.topic.sports'], // 词表外话题：无相关性判定
            areaRefs: [{ provider: 'city-location', id: 'clp-place-001', label: 'Golden View Hotel' }],
          },
        ],
        taskLocationRefs: [{ provider: 'city-location', id: 'clp-place-001', label: 'Golden View Hotel' }],
        evidence: [areaEvidence()],
      },
      { now: NOW },
    );
    // 不崩溃：不相关是显式计数，不是错误。
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    const result = assembled.value;
    expect(result.evaluatedCount).toBe(1);
    expect(result.excluded).toEqual({ notRelevantCount: 1, scopeMismatchCount: 0 });
    expect(result.warnings).toEqual([]);
    expect(result.archived).toEqual([]);
    expect(result.routing).toBe('RECORD_ONLY_NO_ACTION');
    expect(result.presentable).toBe(false);
    // 零内容泄漏：不相关条目的标题/URL 不出现在结果任何字段（只剩确定性计数）。
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('Yangon United');
    expect(serialized).not.toContain('league-match');
    // 两张实现卡占位，MARK_COMPLETE 仍绑定。
    expect(result.cards.map((bound) => bound.status)).toEqual(['PLACEHOLDER', 'PLACEHOLDER', 'BOUND']);

    // 任务仍可续做。
    const { repo } = await newTaskSession('e2e-crawlkit-irrelevant', 'en');
    await completeFirstStepInRepo(repo, 'e2e-crawlkit-irrelevant');
  });
});

// ---------------------------------------------------------------------------
// 验收点 3 — 歧义地点
// ---------------------------------------------------------------------------

describe('P3-07 验收点 3 — 歧义地点（AMBIGUOUS 多候选 → 消歧编号，不自动选中，进度不被污染）', () => {
  it('两个酒店命中同一查询 → 确定性 AMBIGUOUS + 稳定消歧选项，destination 为 null，单候选主张失败，仓储进度不变', async () => {
    const clp = newE2eClp();
    clp.addLocation({
      locationId: 'clp-place-002',
      kind: 'HOTEL',
      displayName: 'Riverside Hotel',
      localName: null,
      aliases: ['riverside hotel'],
      freshness: { status: 'CURRENT', evaluatedAt: at(0) },
    });
    const envelope = await clp.resolve({ query: 'hotel', locale: 'en' });

    const assembled = assembleGetToDestinationStep(
      { preferredLanguage: 'en', resolveResult: envelope, evidence: [placeEvidence()] },
      { now: NOW },
    );
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    const result = assembled.value;

    // 确定性 AMBIGUOUS + 消歧编号（按 provider 顺序 1 起连续）。
    expect(result.resolution).toBe('AMBIGUOUS');
    expect(result.resolutionMessageKey).toBe('first72.destination.resolve.ambiguous');
    expect(result.routing).toBe('ASK_DISAMBIGUATE');
    expect(result.disambiguation?.options.map((option) => option.optionKey)).toEqual([
      'first72.destination.resolve.option.1',
      'first72.destination.resolve.option.2',
    ]);
    expect(result.disambiguation?.options.map((option) => option.candidate.locationRef.id)).toEqual([
      'clp-place-001',
      'clp-place-002',
    ]);

    // 不自动选中：目的地视图为 null，没有任何卡拿到候选地点，单候选主张确定性失败。
    expect(result.destination).toBeNull();
    expect(result.cards.map((bound) => bound.status)).toEqual(['PLACEHOLDER', 'PLACEHOLDER', 'PLACEHOLDER', 'BOUND']);
    expect(result.claims.failingClaimIds).toContain('first72.destination.single-candidate');

    // 任务进度不被污染：装配是纯函数，仓储里的包保持装配前的状态与续做锚点。
    const { repo, pack } = await newTaskSession('e2e-ambiguous', 'en');
    const after = await repo.getTaskPack('e2e-ambiguous', FIRST72_PACK_ID);
    expect(after).toEqual(pack);
    const progress = summarizeTaskPack(after ?? pack);
    expect(progress.currentStepId).toBe('GET_CONNECTED');
    expect(progress.done).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 验收点 4 — 陈旧证据不得变当前建议
// ---------------------------------------------------------------------------

describe('P3-07 验收点 4 — 陈旧证据不得变当前建议（>30 天地点 / >2 天汇率 / >1 天局势）', () => {
  it('>30 天地点证据 → 目的地视图 STALE 且 presentable=false，全部卡不可当当前建议，EVIDENCE_STALE messageKey 出现', async () => {
    const clp = newE2eClp();
    const envelope = await clp.resolve({ query: 'golden view', locale: 'en' });
    const assembled = assembleGetToDestinationStep(
      {
        preferredLanguage: 'en',
        resolveResult: envelope,
        // provider 侧命中是新鲜的；本地证据层才是「可否当当前」的唯一口径。
        evidence: [placeEvidence({ observedAt: at(31), expiresAt: at(1) })],
      },
      { now: NOW },
    );
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    const result = assembled.value;
    expect(result.resolution).toBe('EXACT_ONE'); // 解析成功 ≠ 可以当当前建议
    expect(result.evidence.state).toBe('STALE');
    expect(result.evidence.messageKey).toBe('first72.destination.evidence.state.stale');
    expect(result.evidence.presentable).toBe(false);
    expect(result.claims.failingClaimIds).toContain('first72.destination.addressable');
    // 四张卡（含已绑定的 MARK_COMPLETE）都不可当当前建议，且卡面警告带语言中性 messageKey。
    expect(result.cards.map((bound) => first72CardIsPresentableAsCurrent(bound, NOW))).toEqual([false, false, false, false]);
    const openMap = cardBySlot(result.cards, 'GET_TO_DESTINATION', 'first72.destination/place');
    expect(openMap.card.warnings.map((warning) => warning.code)).toContain('EVIDENCE_STALE');
    expect(openMap.card.warnings.map((warning) => warning.messageKey)).toContain('action.warning.evidence_stale');
  });

  it('>2 天汇率 → rate 视图 STALE 且数值绝不进入结果，汇率卡占位并带陈旧警告 messageKey，其余指引照常', async () => {
    const assembled = assembleFirst72MoneyStep(
      {
        sim: { state: 'READY' },
        payment: { state: 'READY', availableMethods: ['CASH', 'BANK_CARD'] },
        guideEntries: [
          {
            entryKey: 'first72.money.guide.cash-on-hand',
            kind: 'CASH_ON_HAND',
            value: 'Keep about MMK 50,000 in small notes.',
          },
        ],
        exchangeLocations: [{ provider: 'city-location', id: 'atm-0001', label: 'KBZ ATM - Junction Square' }],
        rateQuote: {
          baseCurrency: 'USD',
          quoteCurrency: 'MMK',
          valueText: '2100',
          sourceUrl: 'https://rates.example.invalid/usd-mmk',
        },
        evidence: [rateEvidence({ observedAt: at(3), expiresAt: at(-1) }), paymentEvidence(), exchangeEvidence()],
      },
      { now: NOW },
    );
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    const result = assembled.value;
    // 视图层：STALE + 确定性 messageKey，数值/可呈现资格双双关闭。
    expect(result.rate.state).toBe('STALE');
    expect(result.rate.messageKey).toBe('first72.money.rate.state.stale');
    expect(result.rate.presentable).toBe(false);
    expect(result.rate.text).toBeNull();
    // 载荷层：过期数值绝不进入结果（不给可复制的过期数字）。
    expect(JSON.stringify(result)).not.toContain('2100');
    const rateCard = cardBySlot(result.cards, 'MONEY', 'first72.money/rate-text');
    expect(rateCard.status).toBe('PLACEHOLDER');
    expect(rateCard.unfilledSlots).toEqual(['first72.money/rate-text']);
    expect(first72CardIsPresentableAsCurrent(rateCard, NOW)).toBe(false);
    // 卡片证据有效期已收敛到要求 maxAgeDays=2：陈旧警告 messageKey 出现在卡面。
    expect(rateCard.card.warnings.map((warning) => warning.code)).toContain('EVIDENCE_STALE');
    expect(rateCard.card.warnings.map((warning) => warning.messageKey)).toContain('action.warning.evidence_stale');
    // 步骤仍可续做：现金指引（新鲜 PAYMENT 证据）照常绑定且可呈现。
    const cashCard = cardBySlot(result.cards, 'MONEY', 'first72.money/cash-guidance-text');
    expect(cashCard.status).toBe('BOUND');
    expect(first72CardIsPresentableAsCurrent(cashCard, NOW)).toBe(true);
    expect(result.claims.failingClaimIds).toContain('first72.money.rate-current');
  });

  it('>1 天局势条目 → 归档（STALE）绝不进警告与卡片载荷，事件视图 STALE，步骤不可当当前建议', async () => {
    const crawler = new MockCrawlerService();
    const fixture = curfewFixture('2026-09-09T12:00:00.000Z'); // NOW 前 2.5 天：超过 1 天新鲜度上限
    crawler.addFixture(fixture);
    const submitted = unwrap(await crawler.submit({ url: fixture.url, sourceId: FEED_SOURCE_ID }));
    const crawl = unwrap(await crawler.result(submitted.jobId));
    const item = crawl?.items[0];
    if (item === undefined) throw new Error('fixture 未产出条目');

    const assembled = assembleFirst72SituationStep(
      {
        preferredLanguage: 'en',
        entries: [
          {
            item: { title: item.title, url: item.url, publishedAt: item.publishedAt, excerpt: item.excerpt },
            meta: { sourceId: crawl.sourceId ?? FEED_SOURCE_ID, rawHash: crawl.rawHash, fetchedAt: at(0) },
            topics: ['first72.situation.topic.curfew'],
            areaRefs: [{ provider: 'city-location', id: 'clp-place-001', label: 'Golden View Hotel' }],
          },
        ],
        taskLocationRefs: [{ provider: 'city-location', id: 'clp-place-001', label: 'Golden View Hotel' }],
        evidence: [areaEvidence()],
      },
      { now: NOW },
    );
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    const result = assembled.value;
    // 相关条目但陈旧：归档参考（带原因 messageKey），绝不产生任务警告。
    expect(result.warnings).toEqual([]);
    expect(result.archived).toHaveLength(1);
    expect(result.archived[0]?.reason).toBe('STALE');
    expect(result.archived[0]?.messageKey).toBe('first72.situation.archive.reason.stale');
    // 事件视图 STALE + 确定性 messageKey；整体不可当当前建议。
    expect(result.event.state).toBe('STALE');
    expect(result.event.messageKey).toBe('first72.situation.event.state.stale');
    expect(result.presentable).toBe(false);
    expect(result.routing).toBe('RECORD_ONLY_NO_ACTION');
    // 卡片：陈旧条目不进载荷（两张实现卡占位），因而不可当当前建议。
    expect(result.cards.map((bound) => bound.status)).toEqual(['PLACEHOLDER', 'PLACEHOLDER', 'BOUND']);
    const openSource = cardBySlot(result.cards, 'CURRENT_SITUATION', 'first72.situation/source-url');
    const translateUpdate = cardBySlot(result.cards, 'CURRENT_SITUATION', 'first72.situation/update-text');
    expect(first72CardIsPresentableAsCurrent(openSource, NOW)).toBe(false);
    expect(first72CardIsPresentableAsCurrent(translateUpdate, NOW)).toBe(false);
    expect(JSON.stringify(result.cards)).not.toContain('yangon-curfew');
    // 陈旧条目最多归档：其证据/出处仍留在归档清单里供人工复核（不是静默丢弃）。
    expect(JSON.stringify(result.archived)).toContain('yangon-curfew');
  });
});

// ---------------------------------------------------------------------------
// 验收点 5 — 任务可恢复
// ---------------------------------------------------------------------------

describe('P3-07 验收点 5 — 任务可恢复（memory-task-repo 持久化，中断后从仓储重建）', () => {
  it('完成 GET_CONNECTED、GET_TO_DESTINATION 做到一半后中断：状态/证据引用/动作卡槽位从仓储重建且与中断前一致', async () => {
    // 中断前：完整场景装配（含仓储落库）。
    const before = await runFirst72Scenario('zh-CN');
    const repo = before.repo;
    const userId = before.userId;

    // 第 1 步完成（证据落库 + 转移到 DONE）。
    const putConnectEvidence = await repo.putStepEvidence(userId, FIRST72_PACK_ID, 'GET_CONNECTED', [guideEvidence()]);
    expect(putConnectEvidence).toMatchObject({ ok: true, changed: true });
    expect(await repo.transitionTaskStep(userId, FIRST72_PACK_ID, 'GET_CONNECTED', 'IN_PROGRESS')).toMatchObject({ ok: true });
    expect(await repo.transitionTaskStep(userId, FIRST72_PACK_ID, 'GET_CONNECTED', 'DONE')).toMatchObject({ ok: true, changed: true });

    // 第 2 步做到一半（IN_PROGRESS = 中断点），证据落库。
    const putPlaceEvidence = await repo.putStepEvidence(userId, FIRST72_PACK_ID, 'GET_TO_DESTINATION', [placeEvidence()]);
    expect(putPlaceEvidence).toMatchObject({ ok: true, changed: true });
    expect(await repo.transitionTaskStep(userId, FIRST72_PACK_ID, 'GET_TO_DESTINATION', 'IN_PROGRESS')).toMatchObject({
      ok: true,
      changed: true,
    });

    // ── 中断：丢弃一切内存工作态，只从仓储重建上下文 ──
    const restoredContext = await repo.getUserContext(userId);
    expect(restoredContext).not.toBeNull();
    expect(restoredContext?.preferredLanguage).toBe('zh-CN');
    const restoredPack = await repo.getTaskPack(userId, FIRST72_PACK_ID);
    expect(restoredPack).not.toBeNull();
    expect(parseFirst72TaskPack(restoredPack).ok).toBe(true); // 读回即过边界校验
    const progress = summarizeTaskPack(restoredPack ?? before.pack);
    expect(progress.done).toBe(1);
    expect(progress.inProgress).toBe(1);
    expect(progress.currentStepId).toBe('GET_TO_DESTINATION'); // 续做锚点恢复到中断步骤
    expect(progress.isComplete).toBe(false);

    // 证据引用可从仓储重建（写读往返一致）。
    const restoredConnectEvidence = await repo.getStepEvidence(userId, FIRST72_PACK_ID, 'GET_CONNECTED');
    const restoredPlaceEvidence = await repo.getStepEvidence(userId, FIRST72_PACK_ID, 'GET_TO_DESTINATION');
    expect(restoredConnectEvidence).toEqual([guideEvidence()]);
    expect(restoredPlaceEvidence).toEqual([placeEvidence()]);

    // 动作卡槽位可从仓储重建：恢复的上下文 + 恢复的证据 → 与中断前装配一致。
    const rebuilt = assembleGetConnectedStep(
      {
        sim: restoredContext?.sim,
        preferredLanguage: restoredContext?.preferredLanguage,
        guideEntries: CONNECT_GUIDE_ENTRIES.map((entry) => ({ ...entry })),
        providerHandoff: { ...CONNECT_PROVIDER_HANDOFF },
        evidence: restoredConnectEvidence,
      },
      { now: NOW },
    );
    expect(rebuilt.ok).toBe(true);
    if (!rebuilt.ok) return;
    expect(cardProjection(rebuilt.value.cards)).toEqual(cardProjection(before.connect.cards));
    expect(rebuilt.value.guide).toEqual(before.connect.guide);
    expect(rebuilt.value.completion).toEqual(before.connect.completion);

    // 重建计划推导：恢复的上下文不会伪造进度（步骤状态恒 TODO），进度只来自仓储；
    // 前提推导与中断前一致。
    const rebuiltPlan = deriveFirst72Plan(restoredContext ?? before.context, { now: NOW });
    expect(rebuiltPlan.steps.map((step) => step.state)).toEqual(['TODO', 'TODO', 'TODO', 'TODO', 'TODO']);
    expect(rebuiltPlan.prerequisites.states).toEqual(before.plan.prerequisites.states);
  });
});

// ---------------------------------------------------------------------------
// 验收点 6 — 完成路径
// ---------------------------------------------------------------------------

/** MARK_COMPLETE 卡的载荷决定要推进的步骤（跨层一致性：卡片 → 仓储转移）。 */
function markCompleteStepIdsOf(scenario: First72Scenario): readonly string[] {
  return (
    [
      [scenario.connect.cards, 'GET_CONNECTED'],
      [scenario.destination.cards, 'GET_TO_DESTINATION'],
      [scenario.money.cards, 'MONEY'],
      [scenario.communicate.cards, 'COMMUNICATE'],
      [scenario.situation.cards, 'CURRENT_SITUATION'],
    ] as const
  ).map(([cards, stepId]) => {
    const card = cardBySlot(cards as readonly First72BoundActionCard[], stepId, null);
    if (card.card.action.kind !== 'MARK_COMPLETE') throw new Error(`${stepId} 的收尾卡不是 MARK_COMPLETE`);
    return card.card.action.stepId;
  });
}

describe('P3-07 验收点 6 — 完成路径（五步 MARK_COMPLETE 走 task/state 转移表到 DONE，非法转移被拒）', () => {
  it('五步依次 IN_PROGRESS → DONE 走仓储转移表，进度锚点逐级前进，最后 isComplete=true', async () => {
    const scenario = await runFirst72Scenario('zh-CN');
    const markCompleteStepIds = markCompleteStepIdsOf(scenario);
    expect(markCompleteStepIds).toEqual([...FIRST72_STEP_IDS]);

    const userId = 'e2e-complete-path';
    const repo = new MemoryTaskRepository();
    const put = await repo.putUserContext(
      userId,
      toUserContextDto(userContext('zh-CN', { sim: { state: 'READY', providerLabel: 'Ooredoo' } })),
    );
    expect(put).toMatchObject({ ok: true });
    const created = await repo.createTaskPack(userId, createFirst72TaskPack());
    expect(created).toMatchObject({ ok: true, changed: true });

    for (const [index, stepId] of markCompleteStepIds.entries()) {
      const toInProgress = await repo.transitionTaskStep(userId, FIRST72_PACK_ID, stepId, 'IN_PROGRESS');
      expect(toInProgress, `${stepId} → IN_PROGRESS`).toMatchObject({ ok: true, changed: true });
      if (stepId === 'GET_CONNECTED') {
        // GET_CONNECTED 的 DONE 还要过 SIM 就绪度 + 用户显式确认门禁（P3-02），放行才转移。
        const completion = resolveGetConnectedCompletion({
          stepState: 'IN_PROGRESS',
          simState: 'READY',
          userConfirmedComplete: true,
        });
        expect(completion.canComplete).toBe(true);
        expect(completion.blockCode).toBeNull();
      }
      const toDone = await repo.transitionTaskStep(userId, FIRST72_PACK_ID, stepId, 'DONE');
      expect(toDone, `${stepId} → DONE`).toMatchObject({ ok: true, changed: true });
      // 进度锚点逐级前进：第一个非 DONE 步骤 = 词表里的下一步（全部完成时为 null）。
      const pack = await repo.getTaskPack(userId, FIRST72_PACK_ID);
      const expectedAnchor = index + 1 < markCompleteStepIds.length ? markCompleteStepIds[index + 1] : null;
      expect(pack !== null && summarizeTaskPack(pack).currentStepId).toBe(expectedAnchor);
    }

    const final = await repo.getTaskPack(userId, FIRST72_PACK_ID);
    expect(final).not.toBeNull();
    const progress = summarizeTaskPack(final ?? createFirst72TaskPack());
    expect(progress.isComplete).toBe(true);
    expect(progress.currentStepId).toBeNull();
    expect(final?.steps.every((step) => step.state === 'DONE')).toBe(true);
  });

  it('非法转移被确定性拒绝：TODO→DONE、BLOCKED→DONE、DONE→IN_PROGRESS、未知状态；拒绝不改写仓储', async () => {
    // 转移表本身的口径（task/state.ts 是唯一事实来源）。
    expect(transitionStepState({ from: 'BLOCKED', to: 'DONE' })).toMatchObject({ ok: false, code: 'ILLEGAL_TRANSITION' });
    expect(transitionStepState({ from: 'TODO', to: 'DONE' })).toMatchObject({ ok: false, code: 'ILLEGAL_TRANSITION' });
    expect(transitionStepState({ from: 'DONE', to: 'IN_PROGRESS' })).toMatchObject({ ok: false, code: 'ILLEGAL_TRANSITION' });

    const userId = 'e2e-illegal-path';
    const { repo } = await newTaskSession(userId, 'en');

    // TODO → DONE：跳过 IN_PROGRESS 被拒。
    expect(await repo.transitionTaskStep(userId, FIRST72_PACK_ID, 'GET_CONNECTED', 'DONE')).toMatchObject({
      ok: false,
      code: 'ILLEGAL_TRANSITION',
    });

    // 进入 BLOCKED 必须带理由；BLOCKED → DONE 非法；BLOCKED → IN_PROGRESS 合法（解除阻塞）。
    expect(
      await repo.transitionTaskStep(userId, FIRST72_PACK_ID, 'GET_CONNECTED', 'BLOCKED', 'operator outage'),
    ).toMatchObject({ ok: true, changed: true });
    expect(await repo.transitionTaskStep(userId, FIRST72_PACK_ID, 'GET_TO_DESTINATION', 'BLOCKED')).toMatchObject({
      ok: false,
      code: 'BLOCKING_REASON_REQUIRED',
    });
    expect(await repo.transitionTaskStep(userId, FIRST72_PACK_ID, 'GET_CONNECTED', 'DONE')).toMatchObject({
      ok: false,
      code: 'ILLEGAL_TRANSITION',
    });
    expect(await repo.transitionTaskStep(userId, FIRST72_PACK_ID, 'GET_CONNECTED', 'IN_PROGRESS')).toMatchObject({
      ok: true,
      changed: true,
    });

    // DONE 不可隐式重开（重开要走纠错记录，不是状态回退）。
    expect(await repo.transitionTaskStep(userId, FIRST72_PACK_ID, 'GET_CONNECTED', 'DONE')).toMatchObject({
      ok: true,
      changed: true,
    });
    expect(await repo.transitionTaskStep(userId, FIRST72_PACK_ID, 'GET_CONNECTED', 'IN_PROGRESS')).toMatchObject({
      ok: false,
      code: 'ILLEGAL_TRANSITION',
    });

    // 未知状态串在边界即拒。
    expect(await repo.transitionTaskStep(userId, FIRST72_PACK_ID, 'GET_TO_DESTINATION', 'FINISHED')).toMatchObject({
      ok: false,
      code: 'UNKNOWN_STATE',
    });

    // 全部拒绝之后，仓储状态只反映合法转移的结果（拒绝从不改写）。
    const pack = await repo.getTaskPack(userId, FIRST72_PACK_ID);
    expect(pack === null ? null : Object.fromEntries(pack.steps.map((step) => [step.id, step.state]))).toEqual({
      GET_CONNECTED: 'DONE',
      GET_TO_DESTINATION: 'TODO',
      MONEY: 'TODO',
      COMMUNICATE: 'TODO',
      CURRENT_SITUATION: 'TODO',
    });
  });
});
