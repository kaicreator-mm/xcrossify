/**
 * Housing & Bills 步骤实现（P5-01，LOW）—— 把五类账务事项的定义接线成
 * 「输入边界 → 确定性装配 → 结果 schema」的纯函数，无引擎、无支付执行、无账单主数据。
 *
 * 职责与分工（TASK_PACK P5-01 / L3 P5-01；模式对齐 first-72-hours）：
 *   - Contract：HousingBillsInput / HousingBillsResult（Pattern A：schema 即类型）；
 *   - 输入边界顺序不能反：先隐私红线扫描（含本域追加的「账号类字段」确定性拒绝 ——
 *     平台不存任何户号/账号），再 schema 校验（sObject 会剥除未声明键），
 *     最后跨字段一致性 / 支付执行请求 / 话术登记表检查；
 *   - 金额只随 provider/收据证据呈现：账单条目是「语言中性 key + 运行时数据」的引用结构，
 *     没有裸的金额/账号字段；条目的呈现资格由证据新鲜度确定性判定（fail-closed）；
 *   - 六动作（VIEW/PREPARE/COPY/TRANSLATE/OPEN/COMPLETE）：
 *     VIEW → 账单摘要视图（四态：CURRENT/STALE/UNKNOWN_FRESHNESS/UNGROUNDED，
 *     非 CURRENT 一律不得当作当前应付）；
 *     PREPARE → 付款准备待办清单（CHECKLIST_ONLY，只是清单，submissionPayload 恒 null）；
 *     COPY ← 账单号/收款方引用（landlord 事项 ← 完整性闸门放行后的最终话术）；
 *     TRANSLATE ← 账单条目/话术的翻译意图（执行归 YISHU），交付物走 P3-05 的
 *     消费侧完整性闸门（复用 resolveFirst72CommunicateDelivery，不重述第二份语义）；
 *     OPEN ← 缴费/事务官方 URL（sSafeUrl 门禁；身份引用照填，新鲜度只否决呈现资格）；
 *     COMPLETE ← MARK_COMPLETE 卡 + task/state 既有转移表（平台无法核验支付结果，
 *     只能由用户显式确认驱动，绝不自动完成）；
 *   - landlord 通信复用 P3-05 COMMUNICATE 场景模式：语言中性话术模板登记表 +
 *     受保护值清单（P2-02 数据形态直接复用 first-72-hours/communicate.ts 的导出）。
 *
 * 数据源缺失（provider 取不到账单 / 无官方 URL / 交付物未放行）不是错误：
 * 对应卡保持 PLACEHOLDER 并显式列出槽位，事项仍可续做；陈旧金额绝不进可复制载荷
 * （L3 Failure handling: stale amount treated verified）；隐私红线字段确定性拒绝而非剥除。
 */

import { createActionCard, type ActionCard } from '../action-card/card.js';
import { parseActionPayload, sSafeUrl, type ActionPayload } from '../action-card/schema.js';
import { SUPPORTED_LANGUAGE_SCHEMA, type SupportedLanguage } from '../context/language.js';
import {
  checkEvidenceRequirements,
  type EvidenceCheckItem,
  type EvidenceRequirement,
} from '../evidence/requirement.js';
import { EVIDENCE_REF_SCHEMA, type EvidenceKind, type EvidenceRef } from '../evidence/ref.js';
import {
  FIRST72_COMMUNICATE_COUNTERPART_LANGUAGES,
  FIRST72_COMMUNICATE_DELIVERY_SCHEMA,
  FIRST72_COMMUNICATE_PROTECTED_VALUE_SCHEMA,
  resolveFirst72CommunicateDelivery,
  type First72CommunicateDeliveryView,
  type First72CommunicateTranslateRequest,
} from '../first-72-hours/communicate.js';
import { transitionStepState, type StepTransitionResult, type TaskStepState } from '../task/state.js';
import {
  DEFAULT_SCAN_DEPTH_LIMIT,
  DEFAULT_SCAN_NODE_LIMIT,
  normalizeFieldName,
  prohibitedFieldIssues,
  scanProhibitedFields,
} from '../validators/sensitive.js';
import {
  type Infer,
  type ParseResult,
  parseFail,
  parseOk,
  sArray,
  sBoolean,
  sEnum,
  sNullable,
  sObject,
  sOptional,
  sPattern,
  sString,
} from '../validators/schema.js';
import {
  HOUSING_BILL_ACTION_BINDINGS,
  HOUSING_BILL_ENTRY_KINDS,
  HOUSING_BILL_ITEM_DEFINITIONS,
  HOUSING_BILL_ITEM_IDS,
  HOUSING_BILL_ITEM_SLUGS,
  HOUSING_BILLS_PACK_ID,
  HOUSING_BILLS_PACK_TITLE_KEY,
  HOUSING_BILLS_PACK_VERSION,
  HOUSING_LANDLORD_ADDRESS_REFERENCE_REQUIREMENT,
  HOUSING_LANDLORD_PHRASE_TEMPLATES,
  housingBillEvidenceRequirement,
  housingBillKey,
  housingBillTitleKey,
  type HousingBillActionKind,
  type HousingBillEntryKind,
  type HousingBillItemId,
  type HousingBillingCycle,
} from './housing-bills-definition.js';

// ---------------------------------------------------------------------------
// 输入契约（HousingBills input schema）
// ---------------------------------------------------------------------------

/** 账单条目 key 的唯一形态：housing.<事项>.bill.<slug>（语言中性，P4-03 词典出文案）。 */
const BILL_ENTRY_KEY_RE = /^housing\.[a-z0-9_]+\.bill\.[a-z0-9_-]+$/;

/** provider 引用 key 的唯一形态：housing.provider.<slug>（语言中性引用名，不是译文）。 */
const PROVIDER_KEY_RE = /^housing\.provider\.[a-z0-9_-]+$/;

/** landlord 话术模板 key 的唯一形态：housing.landlord.phrase.<slug>。 */
const PHRASE_TEMPLATE_KEY_RE = /^housing\.landlord\.phrase\.[a-z0-9_-]+$/;

export const HOUSING_BILL_ENTRY_SCHEMA = sObject({
  entryKey: sPattern(BILL_ENTRY_KEY_RE, '必须是 housing.<事项>.bill.<slug> 形式的语言中性 key', {
    maxLength: 128,
  }),
  kind: sEnum(HOUSING_BILL_ENTRY_KINDS),
  /** 条目数据值（账期/金额/账单号等 provider 运行时数据），不是 UI 文案。 */
  value: sString({ maxLength: 4000 }),
});

export type HousingBillEntry = Infer<typeof HOUSING_BILL_ENTRY_SCHEMA>;

/**
 * 账单记录 —— 只收「provider 引用 + 条目」，没有任何账号/户号字段；
 * 金额只能以条目形式进入并受 PRICE 证据新鲜度门禁（不作为裸字段存储）。
 */
export const HOUSING_BILL_RECORD_SCHEMA = sObject({
  providerKey: sPattern(PROVIDER_KEY_RE, '必须是 housing.provider.<slug> 形式的语言中性引用 key', {
    maxLength: 128,
  }),
  entries: sArray(HOUSING_BILL_ENTRY_SCHEMA, { maxItems: 16 }),
});

export type HousingBillRecord = Infer<typeof HOUSING_BILL_RECORD_SCHEMA>;

/** landlord 话术（P3-05 场景模式：模板 key + 调用方词典渲染的运行时文本）。 */
export const HOUSING_LANDLORD_PHRASE_SCHEMA = sObject({
  templateKey: sPattern(PHRASE_TEMPLATE_KEY_RE, '必须是 housing.landlord.phrase.<slug> 形式的语言中性 key', {
    maxLength: 128,
  }),
  text: sString({ maxLength: 4000 }),
});

export type HousingLandlordPhrase = Infer<typeof HOUSING_LANDLORD_PHRASE_SCHEMA>;

/**
 * 翻译输入（受保护值 + 可选交付物）。受保护值与交付物直接复用 P3-05 的
 * P2-02 数据形态（FIRST72_COMMUNICATE_* schema），完整性语义只有一份。
 */
export const HOUSING_BILLS_TRANSLATION_INPUT_SCHEMA = sObject({
  protectedValues: sArray(FIRST72_COMMUNICATE_PROTECTED_VALUE_SCHEMA, { maxItems: 16 }),
  delivery: sNullable(FIRST72_COMMUNICATE_DELIVERY_SCHEMA),
});

export const HOUSING_BILLS_INPUT_SCHEMA = sObject({
  itemId: sEnum(HOUSING_BILL_ITEM_IDS),
  /** 用户语言：TRANSLATE 意图卡的 targetLanguage 与翻译请求的 sourceLang 来源。 */
  preferredLanguage: SUPPORTED_LANGUAGE_SCHEMA,
  /** 对方语言（翻译请求 targetLang；词表复用 P2-02 内部 Lang 词表）。 */
  counterpartLanguage: sEnum(FIRST72_COMMUNICATE_COUNTERPART_LANGUAGES),
  /** provider 不可用时为 null（不是错误：对应卡保持占位，事项仍可续做）。 */
  billRecord: sNullable(HOUSING_BILL_RECORD_SCHEMA),
  /** landlord 话术（仅 LANDLORD_COMMUNICATION；其它事项传入即拒绝，不静默剥除）。 */
  phrase: sNullable(HOUSING_LANDLORD_PHRASE_SCHEMA),
  /** 翻译输入（受保护值 + 可选交付物）；null = 未请求翻译。 */
  translation: sNullable(HOUSING_BILLS_TRANSLATION_INPUT_SCHEMA),
  /** YISHU 场景 ID（场景主数据归 YISHU；受保护值已声明时必填，不接受无场景翻译）。 */
  yishuSceneId: sOptional(sString({ maxLength: 128 })),
  /** 缴费/事务官方页 URL（OPEN 卡填充来源；sSafeUrl 门禁）。 */
  paymentPageUrl: sNullable(sSafeUrl()),
  /** 本地已有的证据引用（PRICE / LOCATION 等）；可为空数组，但不许缺席。 */
  evidence: sArray(EVIDENCE_REF_SCHEMA, { maxItems: 24 }),
  /** 上游是否请求平台执行支付提交：true 在解析层即确定性拒绝。 */
  requestedPaymentExecution: sOptional(sBoolean()),
});

export type HousingBillsInput = Infer<typeof HOUSING_BILLS_INPUT_SCHEMA>;

// ---------------------------------------------------------------------------
// 账号类字段边界（本域追加的确定性拒绝；先于 schema 剥除）
// ---------------------------------------------------------------------------

/** 账号/户号类字段（含 provider 侧户号的任何变体）：住房账务域一律不收。 */
const ACCOUNT_FIELD_TOKEN = 'account';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 账号类字段扫描（深度/规模上限与 validators/sensitive.ts 同款，fail-closed）。
 * 键名归一化后含 "account" 即命中：utilityAccount / accountRef / billingAccount 等
 * 变体都在隐私红线扫描之外，由本域显式拦截 —— 平台只需要 providerKey 引用，
 * 永远不需要用户的户号/账号（P5-01 无支付自动化的前提）。
 */
export function housingAccountFieldIssues(input: unknown): readonly string[] {
  const hits: { readonly path: string; readonly field: string }[] = [];
  let nodes = 0;
  let exceeded = false;
  const walk = (value: unknown, path: string, depth: number): void => {
    if (exceeded) return;
    nodes += 1;
    if (nodes > DEFAULT_SCAN_NODE_LIMIT || depth > DEFAULT_SCAN_DEPTH_LIMIT) {
      exceeded = true;
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((element, index) => walk(element, `${path}[${index}]`, depth + 1));
      return;
    }
    if (!isPlainRecord(value)) return;
    for (const [key, child] of Object.entries(value)) {
      const childPath = path === '' ? key : `${path}.${key}`;
      if (normalizeFieldName(key).includes(ACCOUNT_FIELD_TOKEN)) {
        hits.push({ path: childPath, field: key });
      }
      walk(child, childPath, depth + 1);
    }
  };
  walk(input, '', 0);
  if (exceeded) {
    hits.push({ path: '<scan-limit>', field: '<scan-limit>' });
  }
  return hits.map((hit) =>
    hit.field === '<scan-limit>'
      ? '账号字段扫描超出深度/规模上限：确定性拒绝（可能有未扫描到的账号类字段）'
      : `禁止字段 ${hit.path}：账号类字段（${hit.field}）不得进入住房账务域（P5-01：平台不存任何户号/账号）`,
  );
}

/**
 * 输入边界（组装前唯一入口）：隐私红线拒绝 → 账号字段拒绝 → 结构校验
 * → 支付执行拒绝 → 跨字段一致性 → 话术登记表 → 交付物可核对性。
 * 顺序不能反：sObject 会剥除未声明键，两类扫描都必须先于剥除。
 */
export function parseHousingBillsInput(input: unknown): ParseResult<HousingBillsInput> {
  const issues = [...prohibitedFieldIssues(scanProhibitedFields(input)), ...housingAccountFieldIssues(input)];
  if (issues.length > 0) return parseFail(...issues);
  const parsed = HOUSING_BILLS_INPUT_SCHEMA.parse(input);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  if (value.requestedPaymentExecution === true) {
    return parseFail(
      'requestedPaymentExecution=true：平台不提交支付、不代持任何支付凭据（AGENTS.md §6；P5-01 无支付自动化）',
    );
  }
  // 跨字段一致性：错误归属的字段如果被静默剥除，上游会以为数据已保存。
  if (value.itemId === 'LANDLORD_COMMUNICATION') {
    if (value.billRecord !== null) {
      return parseFail(
        'billRecord 只对账单类事项有意义；LANDLORD_COMMUNICATION 的沟通内容走 phrase，不得静默剥除',
      );
    }
  } else if (value.phrase !== null) {
    return parseFail(
      `phrase 只对 LANDLORD_COMMUNICATION 有意义；${value.itemId} 的账单条目走 billRecord，不得静默剥除`,
    );
  }
  if (value.phrase !== null && !isRegistryKey(value.phrase.templateKey)) {
    return parseFail(
      `phrase.templateKey ${value.phrase.templateKey} 不属于 landlord 话术模板登记表：` +
        `合法 key 为 ${HOUSING_LANDLORD_PHRASE_TEMPLATES.join(' | ')}`,
    );
  }
  // 没有受保护值就没有逐字节核对基准：带交付物进来等于要求放行一个无法核对的译文。
  if (value.translation !== null && value.translation.delivery !== null && value.translation.protectedValues.length === 0) {
    return parseFail(
      'delivery 在受保护值未声明时不可核对（无逐字节比对基准）：先声明受保护值，不得提交无法核对的交付物',
    );
  }
  // 场景主数据归 YISHU：要组装可归因的翻译请求（进而核对交付物）就必须声明场景 ID。
  if (value.translation !== null && value.translation.protectedValues.length > 0 && value.yishuSceneId === undefined) {
    return parseFail(
      'translation 在受保护值已声明但 yishuSceneId 缺失时无法组装可归因的翻译请求（场景主数据归 YISHU）：先经能力发现取得场景 ID',
    );
  }
  return parsed;
}

function isRegistryKey(key: string): boolean {
  return (HOUSING_LANDLORD_PHRASE_TEMPLATES as readonly string[]).includes(key);
}

// ---------------------------------------------------------------------------
// VIEW：账单摘要视图（四态新鲜度，fail-closed）
// ---------------------------------------------------------------------------

export const HOUSING_BILL_SUMMARY_STATES = ['CURRENT', 'STALE', 'UNKNOWN_FRESHNESS', 'UNGROUNDED'] as const;

export type HousingBillSummaryState = (typeof HOUSING_BILL_SUMMARY_STATES)[number];

/** 状态 → 语言中性 messageKey（P4-03 词典负责文案）。 */
export function housingBillSummaryStateMessageKey(itemId: HousingBillItemId, state: HousingBillSummaryState): string {
  return `${housingBillKey(itemId, `summary.state.${state.toLowerCase()}`)}`;
}

/** 必需要求的聚合口径（最差者胜，STALE 优先于 UNKNOWN_FRESHNESS）：全部满足才 CURRENT。 */
function summaryStateOf(items: readonly EvidenceCheckItem[]): HousingBillSummaryState {
  const blocking = items.filter((item) => item.required && item.code !== 'SATISFIED');
  if (blocking.length === 0) return 'CURRENT';
  if (blocking.some((item) => item.code === 'STALE')) return 'STALE';
  if (blocking.some((item) => item.code === 'UNKNOWN_FRESHNESS')) return 'UNKNOWN_FRESHNESS';
  return 'UNGROUNDED';
}

/** 条目 → 证据要求：账期条目优先挂独立账期要求，其余挂默认（金额）要求。 */
function entryRequirementId(
  definition: (typeof HOUSING_BILL_ITEM_DEFINITIONS)[HousingBillItemId],
  kind: HousingBillEntryKind,
): string {
  return kind === 'BILL_PERIOD' && definition.billPeriodRequirementId !== null
    ? definition.billPeriodRequirementId
    : definition.defaultEntryRequirementId;
}

export interface HousingBillSummaryEntryView {
  readonly entryKey: string;
  readonly kind: HousingBillEntryKind;
  readonly value: string;
  /** 该条目对应的证据要求当前是否满足；不满足不得作为当前应付呈现。 */
  readonly current: boolean;
  readonly requirementId: string;
}

export interface HousingBillSummaryView {
  readonly state: HousingBillSummaryState;
  readonly messageKey: string;
  /** state === CURRENT 才允许把摘要作为当前应付呈现（陈旧/时间不明/无出处一律不行）。 */
  readonly presentable: boolean;
  readonly entries: readonly HousingBillSummaryEntryView[];
  /** 未满足的必需证据要求（供 UI 提示“缺什么”）。 */
  readonly blockingRequirementIds: readonly string[];
}

/** 组装账单摘要视图：一次证据判定同时驱动整体状态与逐条 current（判定入口只有一处）。 */
export function assembleHousingBillSummary(input: {
  readonly itemId: HousingBillItemId;
  readonly entries: readonly HousingBillEntry[];
  readonly evidence: readonly EvidenceRef[];
  readonly now: Date;
}): HousingBillSummaryView {
  const definition = HOUSING_BILL_ITEM_DEFINITIONS[input.itemId];
  const report = checkEvidenceRequirements(definition.evidenceRequirements, input.evidence, input.now);
  const state = summaryStateOf(report.items);
  const entries = input.entries.map((entry) => {
    const requirementId = entryRequirementId(definition, entry.kind);
    const item = report.items.find((candidate) => candidate.requirementId === requirementId);
    return {
      entryKey: entry.entryKey,
      kind: entry.kind,
      value: entry.value,
      current: item?.code === 'SATISFIED',
      requirementId,
    };
  });
  return {
    state,
    messageKey: housingBillSummaryStateMessageKey(input.itemId, state),
    presentable: state === 'CURRENT',
    entries,
    blockingRequirementIds: report.blockingRequirementIds,
  };
}

// ---------------------------------------------------------------------------
// TRANSLATE：翻译请求组装与交付闸门（复用 P3-05，语义只有一份）
// ---------------------------------------------------------------------------

export interface HousingBillsTranslationView {
  /** 组装出的 YISHU 翻译请求（意图）；数据源不足时为 null，不猜一个请求。 */
  readonly request: First72CommunicateTranslateRequest | null;
  /** 交付物视图（P3-05 五态；未通过完整性闸门的交付物不产生 finalText）。 */
  readonly delivery: First72CommunicateDeliveryView;
  /** 完整性闸门放行后的最终译文；其余一律 null。 */
  readonly finalText: string | null;
}

/** 用户语言 → 内部翻译源语言（P2-02 Lang 词表；zh 在线上由适配器映射为 zh-CN）。 */
const SOURCE_LANG_BY_USER_LANGUAGE: Readonly<Record<SupportedLanguage, 'zh' | 'en'>> = {
  'zh-CN': 'zh',
  en: 'en',
};

/** 请求关联键（与 P3-05 同一规则：取稳定的语言中性 key，同一装配确定性一致）。 */
export function housingBillsTranslateClientRef(input: HousingBillsInput): string {
  return input.itemId === 'LANDLORD_COMMUNICATION' && input.phrase !== null
    ? input.phrase.templateKey
    : `${housingBillKey(input.itemId, 'translate.summary')}`;
}

/**
 * 翻译交付解析（纯函数）：请求可组装（有源文本 + 受保护值 + 场景 ID）→ 组装并过闸门；
 * 请求不可组装但调用方仍提交了交付物 → 确定性拒绝（不得提交无法归因核对的交付物）；
 * 未请求翻译 → NOT_REQUESTED（不是错误，事项仍可续做）。
 */
export function resolveHousingBillsTranslation(
  input: HousingBillsInput,
  sourceText: string | null,
): ParseResult<HousingBillsTranslationView> {
  const protectedValues = input.translation?.protectedValues ?? [];
  const delivery = input.translation?.delivery ?? null;
  const yishuSceneId = input.yishuSceneId;
  const requestReady = sourceText !== null && protectedValues.length > 0 && yishuSceneId !== undefined;
  if (!requestReady) {
    if (delivery !== null) {
      return parseFail(
        'delivery 在翻译请求未组装时不可核对（无源文本/未声明受保护值/缺 yishuSceneId）：不得提交无法归因核对的交付物',
      );
    }
    const idle = resolveFirst72CommunicateDelivery({ request: null, delivery: null });
    if (!idle.ok) return idle;
    return parseOk({ request: null, delivery: idle.value.view, finalText: null });
  }
  const request: First72CommunicateTranslateRequest = {
    text: sourceText,
    sceneId: yishuSceneId,
    sourceLang: SOURCE_LANG_BY_USER_LANGUAGE[input.preferredLanguage],
    targetLang: input.counterpartLanguage,
    context: {
      domain: 'DAILY',
      taskType: 'resident-essentials/HOUSING_BILLS',
      audience: HOUSING_BILL_ITEM_SLUGS[input.itemId],
    },
    protectedValues,
    clientRef: housingBillsTranslateClientRef(input),
  };
  const gate = resolveFirst72CommunicateDelivery({ request, delivery });
  if (!gate.ok) return gate;
  return parseOk({ request, delivery: gate.value.view, finalText: gate.value.finalPhrase });
}

// ---------------------------------------------------------------------------
// 动作卡模板与装配（COPY / TRANSLATE / OPEN / COMPLETE；VIEW/PREPARE 是结构化视图）
// ---------------------------------------------------------------------------

/** 卡片动作词（动作词表中落到动作原语的四个）。 */
export type HousingBillCardActionWord = 'COPY' | 'TRANSLATE' | 'OPEN' | 'COMPLETE';

export interface HousingBillCardTemplate {
  readonly id: string;
  readonly itemId: HousingBillItemId;
  readonly actionWord: HousingBillCardActionWord;
  /** 语言中性 UI key（P4-03 词典负责翻译）。 */
  readonly labelKey: string;
  /** TEMPLATE = 定义即最终值（创建即绑定）；IMPLEMENTATION = 由实现方填充。 */
  readonly payloadSource: 'TEMPLATE' | 'IMPLEMENTATION';
  readonly payloadSlotId: string | null;
  /** 占位载荷：结构合法（placeholder:// 文本 / .invalid URL），永不被当作真实数据。 */
  readonly placeholderPayload: ActionPayload;
  /** 依赖的证据要求 ID（必须存在于本事项声明中）。 */
  readonly evidenceRequirementIds: readonly string[];
}

export function housingBillCopySlot(itemId: HousingBillItemId): string {
  return `housing.${HOUSING_BILL_ITEM_SLUGS[itemId]}/copy-reference-text`;
}

export function housingBillTranslateSlot(itemId: HousingBillItemId): string {
  return `housing.${HOUSING_BILL_ITEM_SLUGS[itemId]}/translate-source-text`;
}

export function housingBillOpenSlot(itemId: HousingBillItemId): string {
  return `housing.${HOUSING_BILL_ITEM_SLUGS[itemId]}/open-official-page`;
}

/** 卡片 → 证据要求：账单数值类载荷（COPY）与摘要同门槛；OPEN 挂事项引用类要求。 */
function cardEvidenceRequirementIds(itemId: HousingBillItemId, actionWord: HousingBillCardActionWord): readonly string[] {
  const required = HOUSING_BILL_ITEM_DEFINITIONS[itemId].evidenceRequirements
    .filter((requirement) => requirement.required)
    .map((requirement) => requirement.id);
  switch (actionWord) {
    case 'COPY':
      // landlord 的 COPY 是完整性闸门放行的话术（交接，不是本地事实主张）——不挂证据。
      return itemId === 'LANDLORD_COMMUNICATION' ? [] : required;
    case 'OPEN':
      // 官方页是身份引用：账单类挂必需的账单证据；landlord 挂可选地址引用。
      return itemId === 'LANDLORD_COMMUNICATION' ? [HOUSING_LANDLORD_ADDRESS_REFERENCE_REQUIREMENT.id] : required;
    case 'TRANSLATE':
    case 'COMPLETE':
      // 翻译意图是交接（YISHU 执行），标记完成只依赖事项 ID —— 都不是事实主张。
      return [];
  }
}

const HOUSING_BILLS_PLACEHOLDER_PREFIX = 'placeholder://';
const HOUSING_BILLS_PLACEHOLDER_HOST = 'placeholder.invalid';
const HOUSING_BILLS_PLACEHOLDER_EVIDENCE_LABEL_KEY = 'housing.evidence.placeholder';

function housingPlaceholderText(slotId: string): string {
  return `${HOUSING_BILLS_PLACEHOLDER_PREFIX}${slotId}`;
}

function housingPlaceholderUrl(slotId: string): string {
  return `https://${HOUSING_BILLS_PLACEHOLDER_HOST}/${slotId}`;
}

/** 由证据要求生成占位引用：observedAt = null → 新鲜度恒为 UNKNOWN（fail-closed）。 */
function housingPlaceholderEvidenceRef(requirement: EvidenceRequirement): EvidenceRef {
  return {
    evidenceId: `${HOUSING_BILLS_PLACEHOLDER_PREFIX}${requirement.id}`,
    kind: requirement.kind,
    sourceRef: `${HOUSING_BILLS_PLACEHOLDER_PREFIX}${requirement.id}`,
    observedAt: null,
    expiresAt: null,
    labelKey: HOUSING_BILLS_PLACEHOLDER_EVIDENCE_LABEL_KEY,
  };
}

function cardTemplatesFor(itemId: HousingBillItemId): readonly HousingBillCardTemplate[] {
  const slug = HOUSING_BILL_ITEM_SLUGS[itemId];
  return [
    {
      id: `housing.${slug}.card.copy-reference`,
      itemId,
      actionWord: 'COPY',
      labelKey: `housing.${slug}.action.copy_reference`,
      payloadSource: 'IMPLEMENTATION',
      payloadSlotId: housingBillCopySlot(itemId),
      placeholderPayload: { kind: 'COPY', text: housingPlaceholderText(housingBillCopySlot(itemId)) },
      evidenceRequirementIds: cardEvidenceRequirementIds(itemId, 'COPY'),
    },
    {
      id: `housing.${slug}.card.translate-source`,
      itemId,
      actionWord: 'TRANSLATE',
      labelKey: `housing.${slug}.action.translate_source`,
      payloadSource: 'IMPLEMENTATION',
      payloadSlotId: housingBillTranslateSlot(itemId),
      placeholderPayload: {
        kind: 'TRANSLATE',
        sourceText: housingPlaceholderText(housingBillTranslateSlot(itemId)),
        targetLanguage: 'en',
      },
      evidenceRequirementIds: cardEvidenceRequirementIds(itemId, 'TRANSLATE'),
    },
    {
      id: `housing.${slug}.card.open-official-page`,
      itemId,
      actionWord: 'OPEN',
      labelKey: `housing.${slug}.action.open_official_page`,
      payloadSource: 'IMPLEMENTATION',
      payloadSlotId: housingBillOpenSlot(itemId),
      placeholderPayload: { kind: 'OPEN_URL', url: housingPlaceholderUrl(housingBillOpenSlot(itemId)) },
      evidenceRequirementIds: cardEvidenceRequirementIds(itemId, 'OPEN'),
    },
    {
      id: `housing.${slug}.card.mark-complete`,
      itemId,
      actionWord: 'COMPLETE',
      labelKey: `housing.${slug}.action.mark_complete`,
      payloadSource: 'TEMPLATE',
      payloadSlotId: null,
      placeholderPayload: { kind: 'MARK_COMPLETE', stepId: itemId },
      evidenceRequirementIds: cardEvidenceRequirementIds(itemId, 'COMPLETE'),
    },
  ];
}

/** 每事项的初始动作卡模板（顺序即展示优先级；每类都覆盖 COPY/TRANSLATE/OPEN/COMPLETE）。 */
export const HOUSING_BILL_CARD_TEMPLATES: Readonly<
  Record<HousingBillItemId, readonly HousingBillCardTemplate[]>
> = {
  RENT: cardTemplatesFor('RENT'),
  ELECTRICITY: cardTemplatesFor('ELECTRICITY'),
  WATER: cardTemplatesFor('WATER'),
  INTERNET: cardTemplatesFor('INTERNET'),
  LANDLORD_COMMUNICATION: cardTemplatesFor('LANDLORD_COMMUNICATION'),
};

export interface HousingBillBoundActionCard {
  readonly templateId: string;
  readonly itemId: HousingBillItemId;
  readonly actionWord: HousingBillCardActionWord;
  readonly card: ActionCard;
  /** BOUND = 载荷与证据都已填充；PLACEHOLDER = 仍是定义阶段的占位。 */
  readonly status: 'BOUND' | 'PLACEHOLDER';
  /** 未填充的槽位（payload 槽位 ID / evidence:<requirementId>），PLACEHOLDER 时非空。 */
  readonly unfilledSlots: readonly string[];
}

export interface HousingBillCardInput {
  readonly taskPackId: string;
  readonly now: Date;
  /** 实现方填充的载荷（省略 = 使用模板占位载荷）。 */
  readonly payload?: unknown;
  /** 实现方取得的证据引用（省略 = 为该卡每条证据要求生成占位引用）。 */
  readonly evidence?: readonly EvidenceRef[];
}

/**
 * 装配一张卡片（镜像 first-72-hours 的槽位机制，证据要求解析到本事项定义）：
 * 隐私红线拒绝 → 载荷校验 → 动作词/原语一致性 → 证据要求解析 → 派生警告。
 * 填充载荷的原语类型必须与模板动作词的绑定一致（不一致是接线错误，确定性拒绝）。
 */
export function buildHousingBillActionCard(
  template: HousingBillCardTemplate,
  input: HousingBillCardInput,
): ParseResult<HousingBillBoundActionCard> {
  const payloadProvided = input.payload !== undefined;
  // 实现方填充的载荷/证据是边界输入：红线字段必须拒绝而非剥除（扫描先于 parse）。
  if (payloadProvided) {
    const payloadIssues = prohibitedFieldIssues(scanProhibitedFields(input.payload));
    if (payloadIssues.length > 0) {
      return parseFail(...payloadIssues.map((issue) => `${template.id}: ${issue}`));
    }
  }
  if (input.evidence !== undefined) {
    const evidenceIssues = prohibitedFieldIssues(scanProhibitedFields(input.evidence));
    if (evidenceIssues.length > 0) {
      return parseFail(...evidenceIssues.map((issue) => `${template.id}: ${issue}`));
    }
  }
  const parsedPayload = parseActionPayload(payloadProvided ? input.payload : template.placeholderPayload);
  if (!parsedPayload.ok) {
    return parseFail(...parsedPayload.issues.map((issue) => `${template.id}: 动作载荷不合法：${issue}`));
  }
  const expectedKind = HOUSING_BILL_ACTION_BINDINGS[template.actionWord];
  if (parsedPayload.value.kind !== expectedKind) {
    return parseFail(
      `${template.id}: 动作载荷类型必须是 ${expectedKind}，实际为 ${parsedPayload.value.kind}`,
    );
  }
  if (parsedPayload.value.kind === 'MARK_COMPLETE' && parsedPayload.value.stepId !== template.itemId) {
    return parseFail(
      `${template.id}: MARK_COMPLETE 载荷的 stepId=${parsedPayload.value.stepId} 与卡所属事项 ${template.itemId} 不一致`,
    );
  }

  const requirements: EvidenceRequirement[] = [];
  for (const requirementId of template.evidenceRequirementIds) {
    const requirement = housingBillEvidenceRequirement(template.itemId, requirementId);
    if (requirement === undefined) {
      return parseFail(`${template.id}: 引用了事项 ${template.itemId} 未声明的证据要求 ${requirementId}`);
    }
    requirements.push(requirement);
  }

  const unfilledSlots: string[] = [];
  if (template.payloadSource === 'IMPLEMENTATION' && !payloadProvided) {
    unfilledSlots.push(template.payloadSlotId ?? 'payload');
  }
  const evidenceProvided = input.evidence !== undefined;
  if (!evidenceProvided) {
    for (const requirement of requirements) unfilledSlots.push(`evidence:${requirement.id}`);
  }
  const evidence = evidenceProvided ? input.evidence : requirements.map(housingPlaceholderEvidenceRef);

  const created = createActionCard(
    {
      id: template.id,
      taskPackId: input.taskPackId,
      stepId: template.itemId,
      labelKey: template.labelKey,
      action: parsedPayload.value,
      evidence,
      requiresEvidence: requirements.some((requirement) => requirement.required),
      createdAt: input.now,
    },
    input.now,
  );
  if (!created.ok) {
    return parseFail(...created.issues.map((issue) => `${template.id}: ${issue}`));
  }

  return parseOk({
    templateId: template.id,
    itemId: template.itemId,
    actionWord: template.actionWord,
    card: created.value,
    status: unfilledSlots.length === 0 ? 'BOUND' : 'PLACEHOLDER',
    unfilledSlots,
  });
}

// ---------------------------------------------------------------------------
// 卡片证据：有效期收敛到本域证据要求（与 money.ts / communicate.ts 同一策略的投影）
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 卡片证据的有效期收敛到本地证据要求（P1-04 的卡片警告按 evidence[].expiresAt 派生，
 * 未声明 expiresAt 的时敏证据会被当成 EVERGREEN；把本地已声明的 maxAgeDays 显式落到
 * 卡片证据上，既不延长也不缩短）。
 * 观察项：与 money.ts / communicate.ts 各有一份（第三处真实使用），抽取共享可等协调者统一处理。
 */
function convergeEvidenceToRequirement(ref: EvidenceRef, maxAgeDays: number): EvidenceRef {
  if (ref.observedAt === null) return ref;
  const policyExpiry = new Date(ref.observedAt.getTime() + maxAgeDays * DAY_MS);
  if (ref.expiresAt !== null && ref.expiresAt.getTime() <= policyExpiry.getTime()) return ref;
  return { ...ref, expiresAt: policyExpiry };
}

/**
 * 槽位 → 该卡挂载的证据：按模板声明的证据要求的 kind 过滤，并把有效期收敛到
 * 该 kind 下最严格的 maxAgeDays（每个槽位只对它自身的证据负责，规则显式）。
 */
function slotEvidence(
  evidence: readonly EvidenceRef[],
  itemId: HousingBillItemId,
  template: HousingBillCardTemplate,
): readonly EvidenceRef[] {
  const requirements = template.evidenceRequirementIds
    .map((requirementId) => housingBillEvidenceRequirement(itemId, requirementId))
    .filter((requirement): requirement is EvidenceRequirement => requirement !== undefined);
  if (requirements.length === 0) return [];
  const maxAgeByKind = new Map<EvidenceKind, number>();
  for (const requirement of requirements) {
    if (requirement.maxAgeDays === null) continue;
    const current = maxAgeByKind.get(requirement.kind);
    maxAgeByKind.set(requirement.kind, current === undefined ? requirement.maxAgeDays : Math.min(current, requirement.maxAgeDays));
  }
  const out: EvidenceRef[] = [];
  for (const ref of evidence) {
    const maxAge = maxAgeByKind.get(ref.kind);
    if (maxAge === undefined) continue;
    out.push(convergeEvidenceToRequirement(ref, maxAge));
  }
  return out;
}

// ---------------------------------------------------------------------------
// 卡片载荷数据源（每张卡只有一个指定数据源，无组合、无回落）
// ---------------------------------------------------------------------------

/** 摘要文本：条目 value 按声明顺序以换行连接（TRANSLATE 的源文本）。 */
function billSummaryText(entries: readonly HousingBillEntry[]): string {
  return entries.map((entry) => entry.value).join('\n');
}

/** 复制文本：账单号/收款方引用（账单类事项的 COPY 数据源）。 */
function billCopyReferenceText(entries: readonly HousingBillEntry[]): string | null {
  const texts = entries
    .filter((entry) => entry.kind === 'BILL_NUMBER' || entry.kind === 'PAYEE_NAME')
    .map((entry) => entry.value);
  return texts.length === 0 ? null : texts.join('\n');
}

/**
 * 填充本事项的四张模板。数据源缺失 → 该卡保持 PLACEHOLDER 并显式列出槽位：
 *   - COPY ← 账单号/收款方引用，且仅当账单摘要 CURRENT（陈旧账单号绝不给可复制载荷）；
 *     landlord 事项 ← 完整性闸门放行后的最终话术（P3-05 同款）；
 *   - TRANSLATE ← 账单条目/话术的翻译意图（执行归 YISHU）；账单类同样要 CURRENT
 *     （不给可复制的过期数字），landlord 类只要话术在场（话术是用户自己的话）；
 *   - OPEN ← paymentPageUrl（官方页是身份引用，照填，新鲜度只否决呈现资格）；
 *   - COMPLETE 是 TEMPLATE 卡，创建即绑定。
 */
export function assembleHousingBillsCards(
  input: HousingBillsInput,
  summary: HousingBillSummaryView,
  translation: HousingBillsTranslationView,
  now: Date,
): ParseResult<readonly HousingBillBoundActionCard[]> {
  const entries = input.billRecord?.entries ?? [];
  const copyText =
    input.itemId === 'LANDLORD_COMMUNICATION'
      ? translation.finalText
      : summary.presentable
        ? billCopyReferenceText(entries)
        : null;
  const summaryText = billSummaryText(entries);
  const translateText =
    input.itemId === 'LANDLORD_COMMUNICATION'
      ? (input.phrase?.text ?? null)
      : summary.presentable && summaryText !== ''
        ? summaryText
        : null;

  const cards: HousingBillBoundActionCard[] = [];
  for (const template of HOUSING_BILL_CARD_TEMPLATES[input.itemId]) {
    let payload: unknown;
    if (template.payloadSource === 'IMPLEMENTATION') {
      switch (template.payloadSlotId) {
        case housingBillCopySlot(input.itemId):
          payload = copyText === null ? undefined : { kind: 'COPY', text: copyText };
          break;
        case housingBillTranslateSlot(input.itemId):
          payload =
            translateText === null
              ? undefined
              : { kind: 'TRANSLATE', sourceText: translateText, targetLanguage: input.preferredLanguage };
          break;
        case housingBillOpenSlot(input.itemId):
          payload = input.paymentPageUrl === null ? undefined : { kind: 'OPEN_URL', url: input.paymentPageUrl };
          break;
        default:
          return parseFail(`${template.id}: 未知的 HOUSING_BILLS 槽位 ${template.payloadSlotId ?? '<null>'}`);
      }
    }
    const built = buildHousingBillActionCard(template, {
      taskPackId: HOUSING_BILLS_PACK_ID,
      now,
      ...(payload === undefined ? {} : { payload }),
      evidence: slotEvidence(input.evidence, input.itemId, template),
    });
    if (!built.ok) return built;
    cards.push(built.value);
  }
  return parseOk(cards);
}

// ---------------------------------------------------------------------------
// PREPARE：付款准备待办清单（CHECKLIST_ONLY，只是清单，绝不提交支付）
// ---------------------------------------------------------------------------

export const HOUSING_BILL_CHECKLIST_STATUSES = ['READY_TO_ACT', 'PENDING_INPUT', 'BLOCKED'] as const;

export type HousingBillChecklistStatus = (typeof HOUSING_BILL_CHECKLIST_STATUSES)[number];

const CHECKLIST_STATUS_SLUGS: Readonly<Record<HousingBillChecklistStatus, string>> = {
  READY_TO_ACT: 'ready_to_act',
  PENDING_INPUT: 'pending_input',
  BLOCKED: 'blocked',
};

export interface HousingBillChecklistItem {
  /** 语言中性条目 key（P4-03 词典负责文案）。 */
  readonly itemKey: string;
  readonly status: HousingBillChecklistStatus;
  readonly messageKey: string;
}

export interface HousingBillPreparationChecklist {
  /** CHECKLIST_ONLY：清单是待办结构，不是支付载荷（P5-01 无支付自动化）。 */
  readonly kind: 'CHECKLIST_ONLY';
  /** 恒为 null：显式表达「本清单不含任何可提交的支付载荷」。 */
  readonly submissionPayload: null;
  readonly items: readonly HousingBillChecklistItem[];
}

function checklistItem(itemKey: string, status: HousingBillChecklistStatus): HousingBillChecklistItem {
  return { itemKey, status, messageKey: `${itemKey}.${CHECKLIST_STATUS_SLUGS[status]}` };
}

/** 组装付款准备待办清单（纯函数；状态由既有装配结果确定，不引入新事实）。 */
export function assembleHousingBillPreparation(input: {
  readonly itemId: HousingBillItemId;
  readonly summary: HousingBillSummaryView;
  readonly copyBound: boolean;
  readonly openBound: boolean;
  readonly phrasePresent: boolean;
  readonly protectedValuesCount: number;
  readonly deliveryState: First72CommunicateDeliveryView['state'];
}): HousingBillPreparationChecklist {
  if (input.itemId === 'LANDLORD_COMMUNICATION') {
    const translationReady = input.deliveryState === 'DELIVERED';
    const items = [
      checklistItem(
        'housing.landlord.prepare.phrase_prepared',
        input.phrasePresent ? 'READY_TO_ACT' : 'PENDING_INPUT',
      ),
      checklistItem(
        'housing.landlord.prepare.protected_values_declared',
        input.protectedValuesCount > 0 ? 'READY_TO_ACT' : 'PENDING_INPUT',
      ),
      checklistItem(
        'housing.landlord.prepare.translation_verified',
        translationReady ? 'READY_TO_ACT' : input.deliveryState === 'REJECTED' ? 'BLOCKED' : 'PENDING_INPUT',
      ),
      checklistItem(
        'housing.landlord.prepare.contact_landlord_yourself',
        input.phrasePresent && translationReady ? 'READY_TO_ACT' : 'PENDING_INPUT',
      ),
    ];
    return { kind: 'CHECKLIST_ONLY', submissionPayload: null, items };
  }
  const slug = HOUSING_BILL_ITEM_SLUGS[input.itemId];
  const items = [
    checklistItem(
      `housing.${slug}.prepare.bill_current`,
      input.summary.presentable ? 'READY_TO_ACT' : 'PENDING_INPUT',
    ),
    checklistItem(`housing.${slug}.prepare.reference_ready`, input.copyBound ? 'READY_TO_ACT' : 'PENDING_INPUT'),
    checklistItem(`housing.${slug}.prepare.official_channel`, input.openBound ? 'READY_TO_ACT' : 'PENDING_INPUT'),
    checklistItem(
      `housing.${slug}.prepare.manual_payment`,
      input.summary.presentable && input.openBound ? 'READY_TO_ACT' : 'PENDING_INPUT',
    ),
  ];
  return { kind: 'CHECKLIST_ONLY', submissionPayload: null, items };
}

// ---------------------------------------------------------------------------
// COMPLETE：完成判定（既有状态转移表；平台无法核验支付结果）
// ---------------------------------------------------------------------------

/**
 * 完成策略（常量）：平台不提交支付、也无法核验支付结果，因此装配永远不产生完成；
 * 置 DONE 只能由用户显式确认驱动，并走 task/state 的既有转移表。
 */
export const HOUSING_BILLS_COMPLETION_POLICY = {
  canAutoComplete: false,
  requiresUserConfirmation: true,
  messageKey: 'housing.completion.policy.user_confirmed_only',
} as const;

export const HOUSING_BILLS_COMPLETION_BLOCK_CODES = ['MISSING_USER_CONFIRMATION', 'ILLEGAL_TRANSITION'] as const;

export type HousingBillsCompletionBlockCode = (typeof HOUSING_BILLS_COMPLETION_BLOCK_CODES)[number];

/** 阻塞码 → 语言中性 messageKey（P4-03 词典负责文案）。 */
export const HOUSING_BILLS_COMPLETION_BLOCK_MESSAGE_KEYS: Readonly<
  Record<HousingBillsCompletionBlockCode, string>
> = {
  MISSING_USER_CONFIRMATION: 'housing.completion.block.missing_user_confirmation',
  ILLEGAL_TRANSITION: 'housing.completion.block.illegal_transition',
};

export interface HousingBillsCompletion {
  readonly userConfirmedComplete: boolean;
  /** 只有用户显式确认 + 转移表放行才为 true。 */
  readonly canComplete: boolean;
  readonly blockCode: HousingBillsCompletionBlockCode | null;
  readonly blockMessageKey: string | null;
  /** 置 DONE 的转移请求结果（走 task/state.ts 既有转移表）；未尝试时为 null。 */
  readonly transition: StepTransitionResult | null;
}

/**
 * 完成判定（纯函数）：
 *   - 无用户显式确认 → MISSING_USER_CONFIRMATION（不产生转移请求，不伪造 DONE）；
 *   - 确认 → 交给既有转移表：放行即 DONE（幂等自转移 changed=false），
 *     表拒绝（如 BLOCKED → DONE）则 ILLEGAL_TRANSITION，本层不另立规则。
 */
export function resolveHousingBillsCompletion(input: {
  readonly stepState: TaskStepState;
  readonly userConfirmedComplete: boolean;
}): HousingBillsCompletion {
  if (!input.userConfirmedComplete) {
    return {
      userConfirmedComplete: false,
      canComplete: false,
      blockCode: 'MISSING_USER_CONFIRMATION',
      blockMessageKey: HOUSING_BILLS_COMPLETION_BLOCK_MESSAGE_KEYS.MISSING_USER_CONFIRMATION,
      transition: null,
    };
  }
  const transition = transitionStepState({ from: input.stepState, to: 'DONE' });
  if (transition.ok) {
    return {
      userConfirmedComplete: true,
      canComplete: true,
      blockCode: null,
      blockMessageKey: null,
      transition,
    };
  }
  return {
    userConfirmedComplete: true,
    canComplete: false,
    blockCode: 'ILLEGAL_TRANSITION',
    blockMessageKey: HOUSING_BILLS_COMPLETION_BLOCK_MESSAGE_KEYS.ILLEGAL_TRANSITION,
    transition,
  };
}

// ---------------------------------------------------------------------------
// 结果契约与总装
// ---------------------------------------------------------------------------

/** 话术条目：entryKey 是语言中性模板 key，value 是运行时数据（原文/放行译文）。 */
export interface HousingBillPhraseEntry {
  readonly entryKey: string;
  readonly kind: 'SOURCE_PHRASE' | 'FINAL_PHRASE';
  readonly value: string;
}

export interface HousingBillsResult {
  readonly packId: string;
  readonly packVersion: number;
  readonly packTitleKey: string;
  readonly itemId: HousingBillItemId;
  readonly titleKey: string;
  /** 账单周期语义（语言中性枚举 + messageKey）。 */
  readonly billingCycle: HousingBillingCycle;
  readonly billingCycleMessageKey: string;
  /** provider 引用（账单类事项；landlord 事项恒为 null）。 */
  readonly providerKey: string | null;
  /** VIEW：账单摘要视图（四态 fail-closed）。 */
  readonly summary: HousingBillSummaryView;
  /** PREPARE：付款准备待办清单（CHECKLIST_ONLY，绝不提交）。 */
  readonly preparation: HousingBillPreparationChecklist;
  /** TRANSLATE：请求 + 交付闸门 + 放行译文。 */
  readonly translation: HousingBillsTranslationView;
  /** landlord 事项的话术原文/放行译文条目；账单类事项恒为 null。 */
  readonly phraseEntry: HousingBillPhraseEntry | null;
  readonly finalPhraseEntry: HousingBillPhraseEntry | null;
  /** COPY / TRANSLATE / OPEN_URL / MARK_COMPLETE 四张卡。 */
  readonly cards: readonly HousingBillBoundActionCard[];
  readonly completionPolicy: typeof HOUSING_BILLS_COMPLETION_POLICY;
}

/**
 * Housing & Bills 事项总装（纯函数）：
 * 输入边界 → 摘要视图 → 翻译解析 → 卡片 → 待办清单。
 * 同一输入 + 同一 now 结果稳定；任何拒绝都带稳定 issue，不抛异常。
 */
export function assembleHousingBillsStep(
  input: unknown,
  options: { readonly now: Date },
): ParseResult<HousingBillsResult> {
  const parsed = parseHousingBillsInput(input);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  const definition = HOUSING_BILL_ITEM_DEFINITIONS[value.itemId];
  const entries = value.billRecord?.entries ?? [];

  const summary = assembleHousingBillSummary({
    itemId: value.itemId,
    entries,
    evidence: value.evidence,
    now: options.now,
  });

  const summaryText = billSummaryText(entries);
  const translateSourceText =
    value.itemId === 'LANDLORD_COMMUNICATION'
      ? (value.phrase?.text ?? null)
      : summary.presentable && summaryText !== ''
        ? summaryText
        : null;
  const translation = resolveHousingBillsTranslation(value, translateSourceText);
  if (!translation.ok) return translation;

  const cards = assembleHousingBillsCards(value, summary, translation.value, options.now);
  if (!cards.ok) return cards;

  const preparation = assembleHousingBillPreparation({
    itemId: value.itemId,
    summary,
    copyBound: cards.value.some((bound) => bound.actionWord === 'COPY' && bound.status === 'BOUND'),
    openBound: cards.value.some((bound) => bound.actionWord === 'OPEN' && bound.status === 'BOUND'),
    phrasePresent: value.phrase !== null,
    protectedValuesCount: value.translation?.protectedValues.length ?? 0,
    deliveryState: translation.value.delivery.state,
  });

  const isLandlord = value.itemId === 'LANDLORD_COMMUNICATION';
  return parseOk({
    packId: HOUSING_BILLS_PACK_ID,
    packVersion: HOUSING_BILLS_PACK_VERSION,
    packTitleKey: HOUSING_BILLS_PACK_TITLE_KEY,
    itemId: value.itemId,
    titleKey: housingBillTitleKey(value.itemId),
    billingCycle: definition.billingCycle,
    billingCycleMessageKey: definition.billingCycleMessageKey,
    providerKey: value.billRecord?.providerKey ?? null,
    summary,
    preparation,
    translation: translation.value,
    phraseEntry:
      isLandlord && value.phrase !== null
        ? { entryKey: value.phrase.templateKey, kind: 'SOURCE_PHRASE', value: value.phrase.text }
        : null,
    finalPhraseEntry:
      isLandlord && value.phrase !== null && translation.value.finalText !== null
        ? { entryKey: value.phrase.templateKey, kind: 'FINAL_PHRASE', value: translation.value.finalText }
        : null,
    cards: cards.value,
    completionPolicy: HOUSING_BILLS_COMPLETION_POLICY,
  } satisfies HousingBillsResult);
}
