/**
 * P4-02 Integration API Composition — 任务级步骤装配（assemble）。
 *
 * 这是「normalized adapter results → task results」的映射层（L3 P4-02）：
 *   - 输入只有任务级事实：用户上下文（语言/位置/就绪度）、已存证据引用
 *     （TaskRepository）与步骤特定的任务级参数（目的地检索词、沟通话术）；
 *   - provider 适配器（CLP / YISHU / CrawlKit）经 Composition 注入，本模块不
 *     构造、不选择实现；端点请求里绝不出现 provider 专有参数（YISHU 场景经
 *     能力发现只读取得，CrawlKit 喂给源来自组合根配置）；
 *   - 响应是任务域投影（白名单映射）：语言中性 key、LocationRef(provider+id+label)、
 *     警告 code+severity+messageKey、证据四态。CLP 候选原始字段（confidence/kind/
 *     freshness/coordinates/adminPath/provenance）、YISHU wire 字段（requestId/
 *     clientRef/自报 validation flags/场景键）、CrawlKit 抓取元数据（rawHash/
 *     fetchedAt/jobId/条目原文）一律不出本层；
 *   - provider 失败 → 归一化异常（provider-errors.ts 的既有九类 → HTTP 映射），
 *     不把 provider 原始错误体透传给 Web；域内解析拒绝 → 确定性 INVALID_INPUT；
 *   - 全程只读仓储：装配是投影，不产生任何转移或写入（进度只能由显式的
 *     transition 端点改变）；不存在跨远程调用的数据库事务。
 *
 * CURRENT_SITUATION 的话题映射（CrawlKit 条目 → 语言中性话题 key）是 P3-06
 * 登记的「组合层语义映射」缺口的最小确定性实现：标题/摘要的子串词表匹配，
 * 未命中词表的条目归 unclassified（域内按 NOT_RELEVANT 排除，零内容泄漏）。
 */

import { randomUUID } from 'node:crypto';
import { unwrap, type CrawlerService } from '@xcrossify/crawler-client';
import type { CityLocationService } from '@xcrossify/city-location-client';
import { ProviderFailureError, type TranslationService } from '@xcrossify/translation-client';
import {
  assembleFirst72CommunicateStep,
  assembleFirst72MoneyStep,
  assembleFirst72SituationStep,
  assembleGetConnectedStep,
  assembleGetToDestinationStep,
  FIRST72_SITUATION_RELEVANT_TOPICS,
  FIRST72_STEP_IDS,
  first72CardIsPresentableAsCurrent,
  parseFirst72CommunicateInput,
  type EvidenceRef,
  type First72BoundActionCard,
  type First72ClaimReportSet,
  type First72SituationEntry,
  type First72SituationTopic,
  type First72StepId,
  type LocationRef,
  type TaskRepository,
  type TaskStep,
  type UserContext,
} from '@xcrossify/life-task';
import { CityLocationFailureError } from './provider-errors.js';

// ---------------------------------------------------------------------------
// 注入面（Composition 的窄视图；测试注入契约 fake，生产为真实适配器）
// ---------------------------------------------------------------------------

/** CURRENT_SITUATION 的已登记抓取源（组合根配置，不是 Web 输入）。 */
export interface SituationFeed {
  readonly url: string;
  readonly sourceId?: string;
}

export interface StepAssembleDeps {
  readonly tasks: TaskRepository;
  readonly cityLocation: CityLocationService;
  readonly translation: TranslationService;
  readonly crawler: CrawlerService;
  readonly situationFeeds: readonly SituationFeed[];
}

export interface StepAssembleInput {
  readonly userId: string;
  readonly stepId: string;
  /** HTTP 边界校验后的任务级输入体（packId 必填，其余按步骤可选）。 */
  readonly body: {
    readonly packId: string;
    readonly destinationQuery?: string;
    readonly communicate?: unknown;
  };
}

/** 确定性失败（不走异常）：与 P4-01 的仓储拒绝码同构，路由层映射固定 HTTP 状态。 */
export type StepAssembleFailure =
  | { readonly kind: 'NOT_FOUND'; readonly issues: readonly string[] }
  | { readonly kind: 'STEP_NOT_FOUND'; readonly reason: string }
  | { readonly kind: 'INVALID_INPUT'; readonly issues: readonly string[] };

export type StepAssembleOutcome =
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | { readonly ok: false; readonly failure: StepAssembleFailure };

const notFound = (issue: string): StepAssembleOutcome => ({
  ok: false,
  failure: { kind: 'NOT_FOUND', issues: [issue] },
});

const stepNotFound = (reason: string): StepAssembleOutcome => ({
  ok: false,
  failure: { kind: 'STEP_NOT_FOUND', reason },
});

const invalidInput = (issues: readonly string[]): StepAssembleOutcome => ({
  ok: false,
  failure: { kind: 'INVALID_INPUT', issues },
});

// ---------------------------------------------------------------------------
// CURRENT_SITUATION 话题映射（组合层最小确定性词表；EXT-CRAWLKIT 缺口的临时落点）
// ---------------------------------------------------------------------------

/** 未命中任何相关话题的条目归类：key 形态合法但不在相关词表 → 域内确定性排除。 */
const SITUATION_UNCLASSIFIED_TOPIC = 'first72.situation.topic.unclassified';

/** 相关话题 → 标题/摘要子串词表（大小写不敏感；可多话题命中，全量交给域内判定）。 */
const SITUATION_TOPIC_KEYWORDS: Readonly<Record<First72SituationTopic, readonly string[]>> = {
  'first72.situation.topic.visa': ['visa', '签证'],
  'first72.situation.topic.curfew': ['curfew', '宵禁'],
  'first72.situation.topic.power_outage': ['power outage', 'blackout', '停电'],
  'first72.situation.topic.water_quality': ['water quality', 'water safety', '水质'],
  'first72.situation.topic.traffic_control': ['traffic control', 'road closure', '交通管制', '封路'],
  'first72.situation.topic.mobile_network': ['mobile network', 'network outage', '网络中断', '断网'],
  'first72.situation.topic.public_holiday': ['public holiday', '公共假期', '公众假期'],
  'first72.situation.topic.air_quality': ['air quality', '空气质量'],
};

function classifySituationTopics(title: string, excerpt: string | null): string[] {
  const haystack = `${title} ${excerpt ?? ''}`.toLowerCase();
  const matched = FIRST72_SITUATION_RELEVANT_TOPICS.filter((topic) =>
    SITUATION_TOPIC_KEYWORDS[topic].some((keyword) => haystack.includes(keyword)),
  );
  return matched.length > 0 ? [...matched] : [SITUATION_UNCLASSIFIED_TOPIC];
}

/** 任务上下文的非空位置（当前位置/住处/办公室）：影响范围声明与范围对照的输入。 */
function taskLocationRefsOf(context: UserContext): readonly LocationRef[] {
  return [context.locations.current, context.locations.home, context.locations.office].filter(
    (ref): ref is LocationRef => ref !== null,
  );
}

/**
 * CrawlKit → 任务条目：CK-01 提交、CK-02 取结果、CK-03 rawHash 进条目元数据。
 * 归一化失败经 unwrap 抛 ProviderCallFailure（→ 既有确定性错误映射）；
 * 尚未产生结果（null）与 status=FAILED 的喂给源跳过 —— 「暂无结果」不是失败。
 * 条目只保留域内输入契约的最小投影（title/url/publishedAt/excerpt + meta），
 * 不携带任何其它抓取元数据（contentType/encoding/rawRef 等留在适配器层）。
 */
async function collectSituationEntries(
  deps: StepAssembleDeps,
  areaRefs: readonly LocationRef[],
): Promise<readonly First72SituationEntry[]> {
  const entries: First72SituationEntry[] = [];
  for (const feed of deps.situationFeeds) {
    const submitted = unwrap(
      await deps.crawler.submit({
        url: feed.url,
        ...(feed.sourceId === undefined ? {} : { sourceId: feed.sourceId }),
        options: { maxItems: 32 },
      }),
    );
    const crawl = unwrap(await deps.crawler.result(submitted.jobId));
    if (crawl === null || crawl.status === 'FAILED') continue;
    if (areaRefs.length === 0) continue; // 无任务位置就无法声明影响范围：条目不进结果
    for (const item of crawl.items) {
      entries.push({
        item: { title: item.title, url: item.url, publishedAt: item.publishedAt, excerpt: item.excerpt },
        meta: {
          sourceId: crawl.sourceId ?? feed.sourceId ?? 'unregistered',
          rawHash: crawl.rawHash,
          fetchedAt: crawl.fetchedAt,
        },
        topics: classifySituationTopics(item.title, item.excerpt),
        areaRefs: [...areaRefs],
      });
    }
  }
  return entries.slice(0, 32);
}

// ---------------------------------------------------------------------------
// YISHU 场景发现（场景主数据归 YISHU：能力发现只读取得，Web 不传场景键）
// ---------------------------------------------------------------------------

/** 第一个 ACTIVE 的日常/紧急沟通场景（提供方返回顺序即确定性次序）。 */
async function pickCommunicateScene(
  translation: TranslationService,
): Promise<{ readonly id: string }> {
  const scenes = await translation.listScenes();
  const scene = scenes.find(
    (candidate) =>
      candidate.status === 'ACTIVE' && (candidate.domain === 'DAILY' || candidate.domain === 'EMERGENCY'),
  );
  if (scene === undefined) {
    throw new ProviderFailureError({
      provider: 'YISHU',
      kind: 'CONTRACT_MISMATCH',
      message:
        '场景发现未返回可用的日常沟通场景（DAILY/EMERGENCY 且 ACTIVE）：COMMUNICATE 不接受无场景翻译（EXT-YISHU）。',
      correlationId: randomUUID(),
      attempts: 1,
      retryable: false,
    });
  }
  return scene;
}

// ---------------------------------------------------------------------------
// 任务域投影（白名单映射：语言中性 key + LocationRef + 证据四态 + 警告）
// ---------------------------------------------------------------------------

function stepView(step: TaskStep): Record<string, unknown> {
  return {
    id: step.id,
    packId: step.packId,
    order: step.order,
    titleKey: step.titleKey,
    state: step.state,
    blockedReason: step.blockedReason,
  };
}

function cardView(bound: First72BoundActionCard, now: Date): Record<string, unknown> {
  return {
    templateId: bound.templateId,
    stepId: bound.stepId,
    status: bound.status,
    // Domain knowledge owns currentness. BOUND alone is not a freshness/authority proof.
    // This is presentation eligibility only, NOT permission to mark the step DONE.
    presentableAsCurrent: first72CardIsPresentableAsCurrent(bound, now),
    unfilledSlots: [...bound.unfilledSlots],
    card: {
      id: bound.card.id,
      taskPackId: bound.card.taskPackId,
      stepId: bound.card.stepId,
      labelKey: bound.card.labelKey,
      action: bound.card.action,
      evidence: bound.card.evidence,
      requiresEvidence: bound.card.requiresEvidence,
      warnings: bound.card.warnings.map((warning) => ({
        code: warning.code,
        severity: warning.severity,
        messageKey: warning.messageKey,
        ...(warning.detail === undefined ? {} : { detail: warning.detail }),
      })),
    },
  };
}

function claimsView(claims: First72ClaimReportSet): Record<string, unknown> {
  // 判定细节（reason 自由文本）属于日志，不进 Web 响应：只留结论与主张 ID。
  return { ok: claims.ok, failingClaimIds: [...claims.failingClaimIds] };
}

function cardsView(cards: readonly First72BoundActionCard[], now: Date): Record<string, unknown>[] {
  return cards.map((card) => cardView(card, now));
}

/** 结构化展示条目的白名单投影（entryKey/kind/value —— 语言中性 key + 运行时数据）。 */
function displayEntriesOf(
  entries: readonly { readonly entryKey: string; readonly kind: string; readonly value: string }[],
): Record<string, unknown>[] {
  return entries.map((entry) => ({ entryKey: entry.entryKey, kind: entry.kind, value: entry.value }));
}

function assembleResponse(step: TaskStep, assembly: Record<string, unknown>): Record<string, unknown> {
  return {
    packId: step.packId,
    stepId: step.id,
    step: stepView(step),
    assembly,
  };
}

// ---------------------------------------------------------------------------
// 逐步骤装配（provider 调用 → 域内总装 → 投影）
// ---------------------------------------------------------------------------

async function assembleGetConnected(
  deps: StepAssembleDeps,
  args: {
    readonly lang: 'zh-CN' | 'en';
    readonly context: UserContext;
    readonly evidence: readonly EvidenceRef[];
    readonly now: Date;
    readonly step: TaskStep;
  },
): Promise<StepAssembleOutcome> {
  const assembled = assembleGetConnectedStep(
    {
      sim: args.context.sim,
      preferredLanguage: args.lang,
      // 运营商指南内容与官方页面引用属外部接线（P3-02 遗留的 P4/EXT 项）：
      // 数据源缺席时对应卡显式保持 PLACEHOLDER，步骤仍可续做（不编造内容）。
      guideEntries: [],
      providerHandoff: null,
      evidence: args.evidence,
    },
    { now: args.now },
  );
  if (!assembled.ok) return invalidInput(assembled.issues);
  const value = assembled.value;
  return {
    ok: true,
    body: assembleResponse(args.step, {
      routing: value.routing,
      guide: {
        state: value.guide.state,
        messageKey: value.guide.messageKey,
        presentable: value.guide.presentable,
        entries: value.guide.entries.map((entry) => ({
          entryKey: entry.entryKey,
          kind: entry.kind,
          value: entry.value,
          current: entry.current,
          requirementId: entry.requirementId,
        })),
        blockingRequirementIds: [...value.guide.blockingRequirementIds],
      },
      providerHandoff: value.providerHandoff,
      completion: {
        simState: value.completion.simState,
        readyToComplete: value.completion.readyToComplete,
        blockCode: value.completion.blockCode,
        blockMessageKey: value.completion.blockMessageKey,
      },
      cards: cardsView(value.cards, args.now),
      claims: claimsView(value.claims),
    }),
  };
}

async function assembleGetToDestination(
  deps: StepAssembleDeps,
  args: {
    readonly lang: 'zh-CN' | 'en';
    readonly evidence: readonly EvidenceRef[];
    readonly now: Date;
    readonly step: TaskStep;
    readonly destinationQuery: unknown;
  },
): Promise<StepAssembleOutcome> {
  if (typeof args.destinationQuery !== 'string' || args.destinationQuery.trim().length === 0) {
    return invalidInput(['destinationQuery：GET_TO_DESTINATION 装配需要目的地检索词（非空字符串）']);
  }
  const result = await deps.cityLocation.resolve({
    query: args.destinationQuery,
    locale: args.lang,
  });
  if (!result.ok) throw new CityLocationFailureError(result.error);
  const assembled = assembleGetToDestinationStep(
    {
      preferredLanguage: args.lang,
      resolveResult: { ok: true as const, value: result.value },
      evidence: args.evidence,
    },
    { now: args.now },
  );
  if (!assembled.ok) return invalidInput(assembled.issues);
  const value = assembled.value;
  return {
    ok: true,
    body: assembleResponse(args.step, {
      routing: value.routing,
      resolution: value.resolution,
      resolutionMessageKey: value.resolutionMessageKey,
      // 目的地视图收敛为任务域 DTO：LocationRef + 语言中性展示条目。
      // confidence/kind/freshnessStatus/coordinates 是 CLP 候选原始字段，不透出。
      destination:
        value.destination === null
          ? null
          : {
              locationRef: value.destination.locationRef,
              entries: displayEntriesOf(value.destination.entries),
            },
      disambiguation:
        value.disambiguation === null
          ? null
          : {
              options: value.disambiguation.options.map((option) => ({
                optionKey: option.optionKey,
                locationRef: option.candidate.locationRef,
                displayName: option.candidate.displayName,
                localName: option.candidate.localName,
              })),
            },
      evidence: {
        state: value.evidence.state,
        messageKey: value.evidence.messageKey,
        presentable: value.evidence.presentable,
        blockingRequirementIds: [...value.evidence.blockingRequirementIds],
      },
      // resolveFailure 的归一化失败码（provider 词表）不透出：resolution +
      // resolutionMessageKey 已承载任务级语义（PROVIDER_UNAVAILABLE → ASK_HUMAN）。
      cards: cardsView(value.cards, args.now),
      claims: claimsView(value.claims),
    }),
  };
}

async function assembleMoney(
  deps: StepAssembleDeps,
  args: {
    readonly lang: 'zh-CN' | 'en';
    readonly context: UserContext;
    readonly evidence: readonly EvidenceRef[];
    readonly now: Date;
    readonly step: TaskStep;
  },
): Promise<StepAssembleOutcome> {
  const assembled = assembleFirst72MoneyStep(
    {
      sim: args.context.sim,
      payment: args.context.payment,
      // 现金/兑换指引内容与汇率报价源属外部接线（P3-04 数据源）：
      // 缺席时对应卡显式保持 PLACEHOLDER、汇率视图 fail-closed（数值不进载荷）。
      guideEntries: [],
      exchangeLocations: [],
      rateQuote: null,
      evidence: args.evidence,
    },
    { now: args.now },
  );
  if (!assembled.ok) return invalidInput(assembled.issues);
  const value = assembled.value;
  return {
    ok: true,
    body: assembleResponse(args.step, {
      routing: value.routing,
      readiness: {
        state: value.readiness.state,
        simState: value.readiness.simState,
        availableMethods: [...value.readiness.availableMethods],
        canPay: value.readiness.canPay,
        methodsState: value.readiness.methodsState,
        methodsMessageKey: value.readiness.methodsMessageKey,
        methodsPresentable: value.readiness.methodsPresentable,
        blockCode: value.readiness.blockCode,
        blockMessageKey: value.readiness.blockMessageKey,
        notices: value.readiness.notices.map((notice) => ({
          code: notice.code,
          messageKey: notice.messageKey,
        })),
      },
      rate: {
        state: value.rate.state,
        messageKey: value.rate.messageKey,
        presentable: value.rate.presentable,
        evidenceId: value.rate.evidenceId,
        sourceUrl: value.rate.sourceUrl,
        text: value.rate.text,
        blockingRequirementIds: [...value.rate.blockingRequirementIds],
      },
      exchange: {
        state: value.exchange.state,
        messageKey: value.exchange.messageKey,
        locations: [...value.exchange.locations],
        selected: value.exchange.selected,
      },
      guideEntries: value.guideEntries.map((entry) => ({
        entryKey: entry.entryKey,
        kind: entry.kind,
        value: entry.value,
      })),
      cards: cardsView(value.cards, args.now),
      claims: claimsView(value.claims),
    }),
  };
}

async function assembleCommunicate(
  deps: StepAssembleDeps,
  args: {
    readonly lang: 'zh-CN' | 'en';
    readonly evidence: readonly EvidenceRef[];
    readonly now: Date;
    readonly step: TaskStep;
    readonly communicate: unknown;
  },
): Promise<StepAssembleOutcome> {
  if (typeof args.communicate !== 'object' || args.communicate === null || Array.isArray(args.communicate)) {
    return invalidInput(['communicate：COMMUNICATE 装配需要话术意图对象（scenario/phrase/counterpartLanguage）']);
  }
  const raw = args.communicate as Record<string, unknown>;
  const scene = await pickCommunicateScene(deps.translation);

  // 任务域输入边界（P3-05）是校验权威：隐私红线 → 形状 → 场景/模板一致性。
  // yishuSceneId 与 delivery 由组合层供给，不是 Web 输入。
  const base = {
    scenario: raw['scenario'],
    preferredLanguage: args.lang,
    counterpartLanguage: raw['counterpartLanguage'],
    yishuSceneId: scene.id,
    phrase: raw['phrase'],
    protectedValues: raw['protectedValues'] ?? [],
    delivery: null,
    ...(raw['counterpartText'] === undefined ? {} : { counterpartText: raw['counterpartText'] }),
    evidence: args.evidence,
  };
  const parsed = parseFirst72CommunicateInput(base);
  if (!parsed.ok) return invalidInput(parsed.issues);

  const first = assembleFirst72CommunicateStep(parsed.value, { now: args.now });
  if (!first.ok) return invalidInput(first.issues);
  let value = first.value;

  // 路由判定来自域内决策表；只有「经 YISHU 翻译」才发起 provider 调用。
  // 翻译失败抛 ProviderFailureError → 既有确定性错误映射（不组装降级结果）。
  if (value.routing === 'REQUEST_TRANSLATION_VIA_YISHU' && value.request !== null) {
    const response = await deps.translation.translate(value.request);
    const second = assembleFirst72CommunicateStep(
      { ...parsed.value, delivery: { ok: true as const, value: response } },
      { now: args.now },
    );
    if (!second.ok) return invalidInput(second.issues);
    value = second.value;
  }

  return {
    ok: true,
    body: assembleResponse(args.step, {
      routing: value.routing,
      scenario: value.scenario,
      scenarioMessageKey: value.scenarioMessageKey,
      phrase: { entryKey: value.phrase.entryKey, kind: value.phrase.kind, value: value.phrase.value },
      finalPhrase:
        value.finalPhrase === null
          ? null
          : { entryKey: value.finalPhrase.entryKey, kind: value.finalPhrase.kind, value: value.finalPhrase.value },
      // 交付物五态投影：自报 validation flags、requestId、provider 失败码等
      // wire 字段一律不透出，只留语言中性 state/messageKey。
      delivery: {
        state: value.delivery.state,
        messageKey: value.delivery.messageKey,
        failureMessageKey: value.delivery.failureMessageKey,
        rejectionMessageKey: value.delivery.rejectionMessageKey,
      },
      reference: { state: value.reference.state, messageKey: value.reference.messageKey },
      cards: cardsView(value.cards, args.now),
      claims: claimsView(value.claims),
    }),
  };
}

async function assembleSituation(
  deps: StepAssembleDeps,
  args: {
    readonly lang: 'zh-CN' | 'en';
    readonly context: UserContext;
    readonly evidence: readonly EvidenceRef[];
    readonly now: Date;
    readonly step: TaskStep;
  },
): Promise<StepAssembleOutcome> {
  const taskLocationRefs = taskLocationRefsOf(args.context);
  const entries = await collectSituationEntries(deps, taskLocationRefs);
  const assembled = assembleFirst72SituationStep(
    {
      preferredLanguage: args.lang,
      entries,
      taskLocationRefs,
      evidence: args.evidence,
    },
    { now: args.now },
  );
  if (!assembled.ok) return invalidInput(assembled.issues);
  const value = assembled.value;
  return {
    ok: true,
    body: assembleResponse(args.step, {
      routing: value.routing,
      event: { state: value.event.state, messageKey: value.event.messageKey },
      area: { state: value.area.state, messageKey: value.area.messageKey },
      presentable: value.presentable,
      warnings: value.warnings.map((warning) => ({
        topicKey: warning.topicKey,
        severity: warning.severity,
        messageKey: warning.messageKey,
        adviceMessageKey: warning.adviceMessageKey,
        affectedSteps: [...warning.affectedSteps],
        evidenceId: warning.evidenceId,
        sourceUrl: warning.sourceUrl,
        observedAt: warning.observedAt,
      })),
      archived: value.archived.map((item) => ({
        evidenceId: item.evidenceId,
        title: item.title,
        sourceUrl: item.sourceUrl,
        observedAt: item.observedAt,
        reason: item.reason,
        messageKey: item.messageKey,
      })),
      // 被排除条目只留确定性计数：不相关/范围不符的条目内容零泄漏（域内保证）。
      excluded: {
        notRelevantCount: value.excluded.notRelevantCount,
        scopeMismatchCount: value.excluded.scopeMismatchCount,
      },
      evaluatedCount: value.evaluatedCount,
      cards: cardsView(value.cards, args.now),
      claims: claimsView(value.claims),
    }),
  };
}

// ---------------------------------------------------------------------------
// 步骤总装入口（路由层唯一调用点）
// ---------------------------------------------------------------------------

export async function assembleFirst72Step(
  deps: StepAssembleDeps,
  input: StepAssembleInput,
): Promise<StepAssembleOutcome> {
  if (!(FIRST72_STEP_IDS as readonly string[]).includes(input.stepId)) {
    return stepNotFound(`任务包 ${input.body.packId} 中不存在步骤：${input.stepId}`);
  }
  const context = await deps.tasks.getUserContext(input.userId);
  if (context === null) {
    return notFound(`用户上下文不存在：${input.userId}`);
  }
  const pack = await deps.tasks.getTaskPack(input.userId, input.body.packId);
  const step = pack?.steps.find((candidate) => candidate.id === input.stepId);
  if (pack === null || step === undefined) {
    return stepNotFound(`任务包 ${input.body.packId} 中不存在步骤：${input.stepId}`);
  }
  // 已存证据是装配的唯一证据来源（整组读取；assemble 不写库）。
  const evidence = await deps.tasks.getStepEvidence(input.userId, input.body.packId, input.stepId);
  const now = new Date();
  const lang = context.preferredLanguage;
  const args = { lang, context, evidence, now, step };

  switch (input.stepId as First72StepId) {
    case 'GET_CONNECTED':
      return assembleGetConnected(deps, args);
    case 'GET_TO_DESTINATION':
      return assembleGetToDestination(deps, { ...args, destinationQuery: input.body.destinationQuery });
    case 'MONEY':
      return assembleMoney(deps, args);
    case 'COMMUNICATE':
      return assembleCommunicate(deps, { ...args, communicate: input.body.communicate });
    case 'CURRENT_SITUATION':
      return assembleSituation(deps, args);
  }
}
