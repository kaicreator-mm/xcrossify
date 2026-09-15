/**
 * COMMUNICATE 步骤实现（P3-05，LOW）—— 把 P3-01 冻结的 COMMUNICATE 定义接线成
 * 「输入 schema → YISHU 翻译请求组装 → 消费侧完整性闸门 → 结果 schema」的纯函数。
 *
 * 职责与分工（L3 P3-05：Task builds context/protected values → orchestrator →
 * local validation → ActionCard；PRD §7.5：翻译执行统一在 YISHU，xcrossify 只管
 * Scenario / Audience Context / Task Context / Protected Values / Validation / Presentation）：
 *   - Contract：First72CommunicateInput / First72CommunicateResult（Pattern A：schema 即类型）；
 *   - 场景话术：五个场景组（taxi / hotel / landlord / merchant / repair-service，
 *     TASK_PACK P3-05 的「repair/service」对应 ids.ts 的 REPAIR 与 SERVICE_COUNTER 两个枚举值，
 *     共用 repair-service 模板组），每组只有语言中性话术模板 key
 *     （first72.communicate.scenario.<组>.<话术>），代码内不出现任何话术文案；
 *   - 翻译请求组装：把「场景 + 话术模板 + 运行时数据（目的地/地址来自既有步骤产物或
 *     LocationRef.label）+ 受保护值清单 + 目标语言」确定性组装成 P2-02 契约的
 *     TranslateRequest 数据形态（契约不变）——翻译意图（目标语言、受保护值）交 YISHU 执行，
 *     平台不自己翻译（AGENTS.md §5；TRANSLATE 原语只表达意图）；
 *   - 消费侧完整性闸门（铁律 6，L3 P3-05 Do not：不得绕过 verifyIntegrity/assertDeliverable 模式）：
 *     对返回交付物独立重算 —— 不得残留占位符、PROTECTED_PASSTHROUGH 分段逐字节一致、
 *     受保护值在译文中逐字节出现、数字多重集与原文一致；再核对提供方自报 validation 与
 *     reviewRequired。任何一项不过 → REJECTED + INTEGRITY_FAILURE 拒绝码，
 *     绝不把未通过校验的交付物当可用话术（finalPhrase=null，COPY 卡保持占位）。
 *     包边界注记：life-task 源码不得横向依赖业务包（P1-01 package-boundary 守卫），
 *     因此本层在「重新过运行时 schema 的 P2-02 数据形态」上重述同一套消费方重算语义
 *     （与 packages/translation-client/src/integrity.ts 逐条对应），并在交付物信封上
 *     先做 clientRef 回带核对（与 client.toInternal 同一条规则）。
 *   - 证据/新鲜度（本地证据层）：地址类场景引用走 FIRST72_COMMUNICATE_REFERENCE_REQUIREMENT
 *     （可选，maxAgeDays=30）——无证据 → UNGROUNDED、超龄 → STALE、observedAt=null →
 *     UNKNOWN_FRESHNESS，均不得当当前建议（fail-closed）；翻译本身不产生地点主张，
 *     新鲜度不阻断翻译，只否决「可当当前地址引用」的呈现资格。
 *   - 动作卡：用 buildFirst72ActionCard 的槽位机制填充 P3-01 冻结的四张模板 ——
 *     COPY ← 完整性闸门放行后的最终话术、TRANSLATE ← 对方话语 + 用户语言（理解方向意图，
 *     执行归 YISHU）、NEED_HELP 恒为占位（求助摘要是用户自己的话，由用户在求助时填写，
 *     系统绝不代写用户文本）、MARK_COMPLETE 是 TEMPLATE 卡，创建即绑定。
 *
 * 失败处理（L3 P3-05 Failure handling）：交付物缺失/未请求 → COPY 卡占位并显式列出槽位，
 * 步骤仍可续做；提供方失败（九类归一化码）→ PROVIDER_FAILED 视图，步骤仍可续做；
 * 需人工（reviewRequired）→ HANDED_TO_HUMAN；完整性核对失败 → REJECTED/INTEGRITY_FAILURE
 * （结构化拒绝码，坏数据绝不流入结果）；不支持的语言 / 非语言中性 key / 隐私红线字段 →
 * 输入边界确定性拒绝，绝不静默降级或剥除。
 */

import { SUPPORTED_LANGUAGE_SCHEMA } from '../context/language.js';
import { checkEvidenceRequirements } from '../evidence/requirement.js';
import { EVIDENCE_REF_SCHEMA, type EvidenceRef } from '../evidence/ref.js';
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
  type Schema,
} from '../validators/schema.js';
import { prohibitedFieldIssues, scanProhibitedFields } from '../validators/sensitive.js';
import {
  buildFirst72ActionCard,
  FIRST72_STEP_CARD_TEMPLATES,
  type First72BoundActionCard,
} from './action-cards.js';
import {
  FIRST72_COMMUNICATE_CLAIMS,
  evaluateFirst72Claims,
  type First72ClaimReportSet,
} from './checks.js';
import { FIRST72_COMMUNICATE_REFERENCE_REQUIREMENT } from './evidence.js';
import {
  FIRST72_COMMUNICATE_SCENARIOS,
  FIRST72_PACK_ID,
  type First72CommunicateScenario,
  type First72StepId,
} from './ids.js';
import {
  FIRST72_COMMUNICATE_ROUTING_TABLE,
  first72CommunicateRoutingFacts,
  type First72CommunicateAction,
} from './routing.js';

// ---------------------------------------------------------------------------
// 场景组与话术模板（语言中性 key；用户可见文案在 P4-03 词典，话术原文由调用方词典渲染）
// ---------------------------------------------------------------------------

/**
 * 五个场景组（TASK_PACK P3-05：taxi / hotel / landlord / merchant / repair-service）。
 * REPAIR 与 SERVICE_COUNTER 两个枚举场景共用 repair-service 组 —— 组是「话术模板域」，
 * 场景枚举是 P3-01 冻结的任务词汇，两者是有意的一对多映射。
 */
export const FIRST72_COMMUNICATE_SCENARIO_GROUPS = [
  'taxi',
  'hotel',
  'landlord',
  'merchant',
  'repair-service',
] as const;

export type First72CommunicateScenarioGroup = (typeof FIRST72_COMMUNICATE_SCENARIO_GROUPS)[number];

/** 场景枚举值 → 话术模板组（确定性映射；repair/service 两值共用一组）。 */
export function first72CommunicateScenarioGroup(
  scenario: First72CommunicateScenario,
): First72CommunicateScenarioGroup {
  switch (scenario) {
    case 'TAXI':
      return 'taxi';
    case 'HOTEL':
      return 'hotel';
    case 'LANDLORD':
      return 'landlord';
    case 'MERCHANT':
      return 'merchant';
    case 'REPAIR':
    case 'SERVICE_COUNTER':
      return 'repair-service';
  }
}

/** 场景组 → 语言中性标签 messageKey（P4-03 词典负责文案）。 */
export const FIRST72_COMMUNICATE_SCENARIO_LABEL_MESSAGE_KEYS: Readonly<
  Record<First72CommunicateScenarioGroup, string>
> = {
  taxi: 'first72.communicate.scenario.taxi.label',
  hotel: 'first72.communicate.scenario.hotel.label',
  landlord: 'first72.communicate.scenario.landlord.label',
  merchant: 'first72.communicate.scenario.merchant.label',
  'repair-service': 'first72.communicate.scenario.repair-service.label',
};

/**
 * 每个场景组的语言中性话术模板 key（first72.communicate.scenario.<组>.<话术>）。
 * 这里只有 key：话术在用户语言下的文本由调用方词典渲染后随输入传入
 * （phrase.text 是运行时数据）；受保护值（地址/门牌/金额/日期）另行声明，翻译后逐字节核对。
 */
export const FIRST72_COMMUNICATE_SCENARIO_PHRASE_TEMPLATES: Readonly<
  Record<First72CommunicateScenarioGroup, readonly string[]>
> = {
  taxi: [
    'first72.communicate.scenario.taxi.take_me_to_this_address',
    'first72.communicate.scenario.taxi.what_is_the_fare_to_this_address',
    'first72.communicate.scenario.taxi.please_stop_here',
  ],
  hotel: [
    'first72.communicate.scenario.hotel.i_have_a_booking',
    'first72.communicate.scenario.hotel.please_show_me_the_room',
    'first72.communicate.scenario.hotel.what_is_the_check_out_time',
  ],
  landlord: [
    'first72.communicate.scenario.landlord.when_is_the_rent_due',
    'first72.communicate.scenario.landlord.how_much_is_the_deposit',
    'first72.communicate.scenario.landlord.something_in_the_room_needs_repair',
  ],
  merchant: [
    'first72.communicate.scenario.merchant.how_much_is_this',
    'first72.communicate.scenario.merchant.do_you_take_cash',
    'first72.communicate.scenario.merchant.may_i_have_a_receipt',
  ],
  'repair-service': [
    'first72.communicate.scenario.repair-service.please_come_to_this_address',
    'first72.communicate.scenario.repair-service.when_can_you_arrive',
    'first72.communicate.scenario.repair-service.how_much_is_the_repair_fee',
  ],
};

/** 话术模板 key 的唯一形态：first72.communicate.scenario.<组>.<话术>（语言中性）。 */
const PHRASE_TEMPLATE_KEY_RE = /^first72\.communicate\.scenario\.[a-z0-9_-]+\.[a-z0-9_-]+$/;

const PHRASE_TEMPLATE_KEY_SCHEMA = sPattern(
  PHRASE_TEMPLATE_KEY_RE,
  '必须是 first72.communicate.scenario.<组>.<话术> 形式的语言中性 key',
  { maxLength: 128 },
);

export const FIRST72_COMMUNICATE_PHRASE_SCHEMA = sObject({
  templateKey: PHRASE_TEMPLATE_KEY_SCHEMA,
  /** 话术在用户语言下的文本（调用方词典渲染的运行时数据，不是代码内文案）。 */
  text: sString({ maxLength: 4000 }),
});

export type First72CommunicatePhrase = Infer<typeof FIRST72_COMMUNICATE_PHRASE_SCHEMA>;

// ---------------------------------------------------------------------------
// 受保护值（P2-02 契约数据形态；翻译后必须逐字节核对）
// ---------------------------------------------------------------------------

/** P2-02 契约的受保护值类型集合（与 EXT-YISHU YS-02 逐项对齐，含 ADDRESS）。 */
export const FIRST72_COMMUNICATE_PROTECTED_VALUE_TYPES = [
  'NUMBER',
  'UNIT',
  'CURRENCY',
  'DATE',
  'PERCENTAGE',
  'STANDARD_CODE',
  'PROPER_NOUN',
  'CONTACT',
  'ADDRESS',
] as const;

export type First72CommunicateProtectedValueType = (typeof FIRST72_COMMUNICATE_PROTECTED_VALUE_TYPES)[number];

const PROTECTED_VALUE_TYPE_SCHEMA = sEnum(FIRST72_COMMUNICATE_PROTECTED_VALUE_TYPES);

export const FIRST72_COMMUNICATE_PROTECTED_VALUE_SCHEMA = sObject({
  /** 本项目侧标识（回填核对用；P2-02 契约字段，语义不变）。 */
  id: sString({ maxLength: 128 }),
  /** 必须在译文中逐字节保真的值（如目的地地址 = LocationRef.label）。 */
  value: sString({ maxLength: 512 }),
  type: PROTECTED_VALUE_TYPE_SCHEMA,
});

export type First72CommunicateProtectedValue = Infer<typeof FIRST72_COMMUNICATE_PROTECTED_VALUE_SCHEMA>;

// ---------------------------------------------------------------------------
// 交付物信封（P2-02 TranslateResponse 的数据形态 + Pattern B ok/error 信封；信封外字段剥除）
// ---------------------------------------------------------------------------

const DELIVERY_ORIGIN_SCHEMA = sEnum([
  'TERM_EXACT',
  'PATTERN_FILL',
  'DOCUMENT_FILL',
  'PROTECTED_PASSTHROUGH',
  'MT_GENERATED',
] as const);

const DELIVERY_SEGMENT_SCHEMA = sObject({
  source: sString({ maxLength: 4000 }),
  target: sString({ maxLength: 4000 }),
  origin: DELIVERY_ORIGIN_SCHEMA,
  termId: sOptional(sString({ maxLength: 128 })),
  patternId: sOptional(sString({ maxLength: 128 })),
  protectedType: sOptional(PROTECTED_VALUE_TYPE_SCHEMA),
});

const DELIVERY_VALIDATION_SCHEMA = sObject({
  placeholderIntact: sBoolean(),
  numbersIntact: sBoolean(),
});

export const FIRST72_COMMUNICATE_DELIVERY_VALUE_SCHEMA = sObject({
  requestId: sString({ maxLength: 128 }),
  clientRef: sString({ maxLength: 128 }),
  segments: sArray(DELIVERY_SEGMENT_SCHEMA, { minItems: 1, maxItems: 64 }),
  validation: DELIVERY_VALIDATION_SCHEMA,
  reviewRequired: sBoolean(),
  reviewReason: sOptional(sString({ maxLength: 128 })),
});

export type First72CommunicateDeliverySegment = Infer<typeof DELIVERY_SEGMENT_SCHEMA>;
export type First72CommunicateDeliveryValue = Infer<typeof FIRST72_COMMUNICATE_DELIVERY_VALUE_SCHEMA>;

/** P2-05 归一化的九类提供方失败码（与 errors.ts 的 PROVIDER_FAILURE_KINDS 一致）。 */
export const FIRST72_COMMUNICATE_PROVIDER_FAILURE_CODES = [
  'UNAVAILABLE',
  'TIMEOUT',
  'RATE_LIMITED',
  'INVALID_REQUEST',
  'NOT_FOUND',
  'AMBIGUOUS',
  'STALE_OR_INSUFFICIENT',
  'CONTRACT_MISMATCH',
  'INTEGRITY_FAILURE',
] as const;

export type First72CommunicateProviderFailureCode = (typeof FIRST72_COMMUNICATE_PROVIDER_FAILURE_CODES)[number];

const PROVIDER_FAILURE_CODE_SCHEMA = sEnum(FIRST72_COMMUNICATE_PROVIDER_FAILURE_CODES);

const DELIVERY_OK_FLAG_SCHEMA = sBoolean();

const DELIVERY_OK_SCHEMA = sObject({ ok: DELIVERY_OK_FLAG_SCHEMA, value: FIRST72_COMMUNICATE_DELIVERY_VALUE_SCHEMA });
const DELIVERY_ERROR_SCHEMA = sObject({
  ok: DELIVERY_OK_FLAG_SCHEMA,
  error: sObject({ code: PROVIDER_FAILURE_CODE_SCHEMA }),
});

export type First72CommunicateDelivery =
  | Infer<typeof DELIVERY_OK_SCHEMA>
  | Infer<typeof DELIVERY_ERROR_SCHEMA>;

/** 逐 ok 分派的交付物信封校验（显式 switch，无断言；get-to-destination 同款）。 */
function parseFirst72CommunicateDelivery(input: unknown): ParseResult<First72CommunicateDelivery> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return parseFail('交付物信封必须是 JSON 对象');
  }
  const ok = DELIVERY_OK_FLAG_SCHEMA.parse((input as Record<string, unknown>)['ok']);
  if (!ok.ok) return { ok: false, issues: ok.issues.map((issue) => `ok: ${issue}`) };
  return ok.value ? DELIVERY_OK_SCHEMA.parse(input) : DELIVERY_ERROR_SCHEMA.parse(input);
}

export const FIRST72_COMMUNICATE_DELIVERY_SCHEMA: Schema<First72CommunicateDelivery> = {
  parse: parseFirst72CommunicateDelivery,
};

// ---------------------------------------------------------------------------
// 输入契约（First72 communicate input schema）
// ---------------------------------------------------------------------------

/** 对方话语的翻译方向只可能是 P2-02 内部 Lang 词表（目标语言在请求里表达）。 */
export const FIRST72_COMMUNICATE_COUNTERPART_LANGUAGES = ['my', 'en', 'zh'] as const;

const COUNTERPART_LANGUAGE_SCHEMA = sEnum(FIRST72_COMMUNICATE_COUNTERPART_LANGUAGES);

const SCENARIO_SCHEMA = sEnum(FIRST72_COMMUNICATE_SCENARIOS);

export const FIRST72_COMMUNICATE_INPUT_SCHEMA = sObject({
  scenario: SCENARIO_SCHEMA,
  /** 用户语言：翻译请求的 sourceLang 来源 + 对方话语的 TRANSLATE 意图目标（不支持即拒绝）。 */
  preferredLanguage: SUPPORTED_LANGUAGE_SCHEMA,
  counterpartLanguage: COUNTERPART_LANGUAGE_SCHEMA,
  /** YISHU 场景 ID（场景主数据归 YISHU，经能力发现只读取得；不接受无场景翻译）。 */
  yishuSceneId: sString({ maxLength: 128 }),
  phrase: FIRST72_COMMUNICATE_PHRASE_SCHEMA,
  /** 受保护值清单（可为空：路由转 ASK_FOR_PROTECTED_VALUES，先补齐再请求翻译）。 */
  protectedValues: sArray(FIRST72_COMMUNICATE_PROTECTED_VALUE_SCHEMA, { maxItems: 16 }),
  /** YISHU 交付物信封；null = 尚未请求（COPY 卡保持占位，步骤仍可续做）。 */
  delivery: sNullable(FIRST72_COMMUNICATE_DELIVERY_SCHEMA),
  /** 对方说的话语（运行时数据；提供时填充 TRANSLATE 意图卡，缺失则该卡占位）。 */
  counterpartText: sOptional(sString({ maxLength: 4000 })),
  /** 本地已有的证据引用（地址类场景引用；可为空数组，但不许缺席）。 */
  evidence: sArray(EVIDENCE_REF_SCHEMA, { maxItems: 24 }),
});

export type First72CommunicateInput = Infer<typeof FIRST72_COMMUNICATE_INPUT_SCHEMA>;

/** 话术模板 key 必须属于该场景组的模板登记表（场景与 key 不一致是确定性拒绝）。 */
function scenarioTemplateIssues(scenario: First72CommunicateScenario, templateKey: string): readonly string[] {
  const group = first72CommunicateScenarioGroup(scenario);
  const templates = FIRST72_COMMUNICATE_SCENARIO_PHRASE_TEMPLATES[group];
  return templates.includes(templateKey)
    ? []
    : [
        `phrase.templateKey ${templateKey} 不属于场景 ${scenario}（${group}）的话术模板登记表：` +
          `合法 key 为 ${templates.join(' | ')}`,
      ];
}

/**
 * 输入边界（组装前唯一入口）：隐私红线拒绝 → 结构校验 → 场景/模板一致性 → 交付物可核对性。
 * 顺序不能反：sObject 会剥除未声明键，红线扫描必须先于剥除
 * （受保护值条目与 YISHU 交付物分段同样不得夹带证件/凭据字段）。
 */
export function parseFirst72CommunicateInput(input: unknown): ParseResult<First72CommunicateInput> {
  const hits = scanProhibitedFields(input);
  const issues = prohibitedFieldIssues(hits);
  if (issues.length > 0) return parseFail(...issues);
  const parsed = FIRST72_COMMUNICATE_INPUT_SCHEMA.parse(input);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  const templateIssues = scenarioTemplateIssues(value.scenario, value.phrase.templateKey);
  if (templateIssues.length > 0) return parseFail(...templateIssues);
  // 没有受保护值就没有逐字节核对基准：带交付物进来等于要求放行一个无法核对的译文。
  if (value.delivery !== null && value.protectedValues.length === 0) {
    return parseFail(
      'delivery 在受保护值未声明时不可核对（无逐字节比对基准）：先声明受保护值（路由 ASK_FOR_PROTECTED_VALUES），不得提交无法核对的交付物',
    );
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// 翻译请求组装（任务域 → P2-02 契约数据形态；执行归 YISHU）
// ---------------------------------------------------------------------------

/** 用户语言 → 内部翻译源语言（P2-02 Lang 词表；zh 在线上由适配器映射为 zh-CN）。 */
const SOURCE_LANG_BY_USER_LANGUAGE: Readonly<Record<'zh-CN' | 'en', 'zh' | 'en'>> = {
  'zh-CN': 'zh',
  en: 'en',
};

/**
 * 任务域组装的 YISHU 翻译请求（P2-02 TranslateRequest 数据形态，契约不变）：
 *   - text：话术原文（调用方词典渲染的运行时数据）；
 *   - sceneId：调用方经 YISHU 能力发现取得的场景 ID（场景主数据归 YISHU，平台不落副本）；
 *   - context：任务域上下文（PRD §7.5 的 Task/Audience Context，语言中性 slug）；
 *   - protectedValues：受保护值清单（翻译后逐字节核对的基准）；
 *   - clientRef：本项目侧请求关联键 —— 取话术模板 key（同一装配确定性一致）。
 * 只表达意图：平台不执行翻译，本函数的产物交给翻译执行路径（orchestrator / YISHU 客户端）。
 */
export function buildFirst72CommunicateTranslateRequest(
  input: First72CommunicateInput,
): First72CommunicateTranslateRequest {
  return {
    text: input.phrase.text,
    sceneId: input.yishuSceneId,
    sourceLang: SOURCE_LANG_BY_USER_LANGUAGE[input.preferredLanguage],
    targetLang: input.counterpartLanguage,
    context: {
      domain: 'DAILY',
      taskType: 'first-72-hours/COMMUNICATE',
      audience: first72CommunicateScenarioGroup(input.scenario),
    },
    protectedValues: input.protectedValues,
    clientRef: input.phrase.templateKey,
  };
}

export interface First72CommunicateTranslateRequest {
  readonly text: string;
  readonly sceneId: string;
  readonly sourceLang: 'zh' | 'en';
  readonly targetLang: 'zh' | 'my' | 'en';
  readonly context: {
    readonly domain: string;
    readonly taskType: string;
    readonly audience: string;
  };
  readonly protectedValues: readonly First72CommunicateProtectedValue[];
  readonly clientRef: string;
}

// ---------------------------------------------------------------------------
// 消费侧完整性闸门（铁律 6：独立重算，不读服务方自报）
// ---------------------------------------------------------------------------

/** 消费侧拒绝码：INTEGRITY_FAILURE = 完整性/交付闸门不过；CONTRACT_MISMATCH = 响应错配。 */
export const FIRST72_COMMUNICATE_REJECTION_CODES = ['INTEGRITY_FAILURE', 'CONTRACT_MISMATCH'] as const;

export type First72CommunicateRejectionCode = (typeof FIRST72_COMMUNICATE_REJECTION_CODES)[number];

/** 拒绝码 → 语言中性 messageKey（P4-03 词典负责文案）。 */
export const FIRST72_COMMUNICATE_REJECTION_MESSAGE_KEYS: Readonly<
  Record<First72CommunicateRejectionCode, string>
> = {
  INTEGRITY_FAILURE: 'first72.communicate.delivery.rejected.integrity_failure',
  CONTRACT_MISMATCH: 'first72.communicate.delivery.rejected.contract_mismatch',
};

/** 拒绝细节（稳定诊断码，供日志/UI 区分失败原因；不是用户文案）。 */
export const FIRST72_COMMUNICATE_REJECTION_DETAILS = [
  'PLACEHOLDER_LEFTOVER',
  'PROTECTED_PASSTHROUGH_REWRITTEN',
  'PROTECTED_VALUE_MISSING',
  'NUMBER_FIDELITY_FAILED',
  'SELF_REPORT_FAILED',
  'CLIENT_REF_MISMATCH',
] as const;

export type First72CommunicateRejectionDetail = (typeof FIRST72_COMMUNICATE_REJECTION_DETAILS)[number];

/** 译文全文拼接 —— 各项完整性重算的共同输入（integrity.ts 的 targetTextOf 语义）。 */
function deliveredTargetText(delivery: First72CommunicateDeliveryValue): string {
  return delivery.segments.map((segment) => segment.target).join('');
}

/** 未回填占位符形态（integrity.ts 同一正则：⟦Txxxx⟧ / ⟦Pxxxx⟧）。 */
const PLACEHOLDER_LEFTOVER = /⟦[TP]\d{4}⟧/;

function numbersMultiset(text: string): readonly string[] {
  return (text.match(/\d[\d,.]*/g) ?? []).sort();
}

/**
 * 独立重算（与 packages/translation-client/src/integrity.ts 的 verifyIntegrity 逐条对应）：
 *   1. 译文中不得残留未回填占位符；
 *   2. PROTECTED_PASSTHROUGH 分段的 target 必须与 source 逐字节一致；
 *   3. 随行受保护值必须在译文中逐字节出现；
 *   4. 译文数字多重集必须与原文一致。
 * 通过返回 null；否则返回命中的稳定细节码。
 */
function integrityRejectionDetail(
  request: First72CommunicateTranslateRequest,
  delivery: First72CommunicateDeliveryValue,
): First72CommunicateRejectionDetail | null {
  const targetText = deliveredTargetText(delivery);
  if (PLACEHOLDER_LEFTOVER.test(targetText)) return 'PLACEHOLDER_LEFTOVER';
  for (const segment of delivery.segments) {
    if (segment.origin === 'PROTECTED_PASSTHROUGH' && segment.target !== segment.source) {
      return 'PROTECTED_PASSTHROUGH_REWRITTEN';
    }
  }
  for (const protectedValue of request.protectedValues) {
    if (protectedValue.value.length === 0) continue;
    if (!targetText.includes(protectedValue.value)) return 'PROTECTED_VALUE_MISSING';
  }
  const sourceNumbers = numbersMultiset(request.text).join('|');
  const targetNumbers = numbersMultiset(targetText).join('|');
  if (sourceNumbers !== targetNumbers) return 'NUMBER_FIDELITY_FAILED';
  return null;
}

// ---------------------------------------------------------------------------
// 交付物视图（五态；坏数据绝不流入结果）
// ---------------------------------------------------------------------------

export const FIRST72_COMMUNICATE_DELIVERY_STATES = [
  'NOT_REQUESTED',
  'DELIVERED',
  'HANDED_TO_HUMAN',
  'PROVIDER_FAILED',
  'REJECTED',
] as const;

export type First72CommunicateDeliveryState = (typeof FIRST72_COMMUNICATE_DELIVERY_STATES)[number];

/** 状态 → 语言中性 messageKey（P4-03 词典负责文案）。 */
export const FIRST72_COMMUNICATE_DELIVERY_STATE_MESSAGE_KEYS: Readonly<
  Record<First72CommunicateDeliveryState, string>
> = {
  NOT_REQUESTED: 'first72.communicate.delivery.state.not_requested',
  DELIVERED: 'first72.communicate.delivery.state.delivered',
  HANDED_TO_HUMAN: 'first72.communicate.delivery.state.handed_to_human',
  PROVIDER_FAILED: 'first72.communicate.delivery.state.provider_failed',
  REJECTED: 'first72.communicate.delivery.state.rejected',
};

/** 九类提供方失败码 → 语言中性 messageKey。 */
export const FIRST72_COMMUNICATE_PROVIDER_FAILURE_MESSAGE_KEYS: Readonly<
  Record<First72CommunicateProviderFailureCode, string>
> = Object.fromEntries(
  FIRST72_COMMUNICATE_PROVIDER_FAILURE_CODES.map((code) => [
    code,
    `first72.communicate.delivery.failure.${code.toLowerCase()}`,
  ]),
) as Readonly<Record<First72CommunicateProviderFailureCode, string>>;

export interface First72CommunicateDeliveryView {
  readonly state: First72CommunicateDeliveryState;
  readonly messageKey: string;
  /** PROVIDER_FAILED 时的归一化失败码（九类）；其余一律 null。 */
  readonly failureCode: First72CommunicateProviderFailureCode | null;
  readonly failureMessageKey: string | null;
  /** REJECTED 时的消费侧拒绝码；其余一律 null。 */
  readonly rejectionCode: First72CommunicateRejectionCode | null;
  readonly rejectionDetail: First72CommunicateRejectionDetail | null;
  readonly rejectionMessageKey: string | null;
  /** DELIVERED 时交付物的 requestId（其余一律 null：提供方其余字段不透传）。 */
  readonly requestId: string | null;
}

function deliveryViewOf(
  state: First72CommunicateDeliveryState,
  extra: {
    readonly failureCode?: First72CommunicateProviderFailureCode;
    readonly rejectionCode?: First72CommunicateRejectionCode;
    readonly rejectionDetail?: First72CommunicateRejectionDetail;
    readonly requestId?: string;
  } = {},
): First72CommunicateDeliveryView {
  return {
    state,
    messageKey: FIRST72_COMMUNICATE_DELIVERY_STATE_MESSAGE_KEYS[state],
    failureCode: extra.failureCode ?? null,
    failureMessageKey:
      extra.failureCode === undefined ? null : FIRST72_COMMUNICATE_PROVIDER_FAILURE_MESSAGE_KEYS[extra.failureCode],
    rejectionCode: extra.rejectionCode ?? null,
    rejectionDetail: extra.rejectionDetail ?? null,
    rejectionMessageKey:
      extra.rejectionCode === undefined ? null : FIRST72_COMMUNICATE_REJECTION_MESSAGE_KEYS[extra.rejectionCode],
    requestId: extra.requestId ?? null,
  };
}

export interface First72CommunicateDeliveryResolution {
  readonly view: First72CommunicateDeliveryView;
  /** 闸门放行后的最终话术（逐字节 = 交付分段 target 拼接）；其余一律 null。 */
  readonly finalPhrase: string | null;
}

/**
 * 交付闸门（纯函数；编排次序与 packages/translate 的 TranslationOrchestrator 一致）：
 *   信封未提供 → NOT_REQUESTED；失败信封 → PROVIDER_FAILED（九类归一化码，步骤仍可续做）；
 *   成功信封 → clientRef 回带核对（错配 = 响应不是这次请求的答案）→ 独立重算完整性
 *   → 提供方自报 validation（自报失败同样是 INTEGRITY_FAILURE，不把安全外包出去）
 *   → reviewRequired → HANDED_TO_HUMAN；全部通过才 DELIVERED 并交出最终话术。
 * 请求未组装（受保护值缺失等）时收到交付物属于调用方契约违约 → 确定性拒绝。
 */
export function resolveFirst72CommunicateDelivery(input: {
  readonly request: First72CommunicateTranslateRequest | null;
  readonly delivery: First72CommunicateDelivery | null;
}): ParseResult<First72CommunicateDeliveryResolution> {
  if (input.delivery === null) {
    return parseOk({ view: deliveryViewOf('NOT_REQUESTED'), finalPhrase: null });
  }
  if (input.request === null) {
    return parseFail(
      'delivery 在翻译请求未组装时不可核对（受保护值缺失/场景未就绪）：不得提交无法归因核对的交付物',
    );
  }
  if ('error' in input.delivery) {
    return parseOk({
      view: deliveryViewOf('PROVIDER_FAILED', { failureCode: input.delivery.error.code }),
      finalPhrase: null,
    });
  }
  const value = input.delivery.value;
  if (value.clientRef !== input.request.clientRef) {
    return parseOk({
      view: deliveryViewOf('REJECTED', {
        rejectionCode: 'CONTRACT_MISMATCH',
        rejectionDetail: 'CLIENT_REF_MISMATCH',
      }),
      finalPhrase: null,
    });
  }
  const detail = integrityRejectionDetail(input.request, value);
  if (detail !== null) {
    return parseOk({
      view: deliveryViewOf('REJECTED', { rejectionCode: 'INTEGRITY_FAILURE', rejectionDetail: detail }),
      finalPhrase: null,
    });
  }
  if (!value.validation.placeholderIntact || !value.validation.numbersIntact) {
    return parseOk({
      view: deliveryViewOf('REJECTED', {
        rejectionCode: 'INTEGRITY_FAILURE',
        rejectionDetail: 'SELF_REPORT_FAILED',
      }),
      finalPhrase: null,
    });
  }
  if (value.reviewRequired) {
    return parseOk({ view: deliveryViewOf('HANDED_TO_HUMAN'), finalPhrase: null });
  }
  return parseOk({
    view: deliveryViewOf('DELIVERED', { requestId: value.requestId }),
    finalPhrase: deliveredTargetText(value),
  });
}

// ---------------------------------------------------------------------------
// 场景引用新鲜度（本地证据层，四态 fail-closed；翻译本身不产生地点主张）
// ---------------------------------------------------------------------------

export const FIRST72_COMMUNICATE_REFERENCE_STATES = ['CURRENT', 'STALE', 'UNKNOWN_FRESHNESS', 'UNGROUNDED'] as const;

export type First72CommunicateReferenceState = (typeof FIRST72_COMMUNICATE_REFERENCE_STATES)[number];

/** 状态 → 语言中性 messageKey（P4-03 词典负责文案）。 */
export const FIRST72_COMMUNICATE_REFERENCE_STATE_MESSAGE_KEYS: Readonly<
  Record<First72CommunicateReferenceState, string>
> = {
  CURRENT: 'first72.communicate.reference.state.current',
  STALE: 'first72.communicate.reference.state.stale',
  UNKNOWN_FRESHNESS: 'first72.communicate.reference.state.unknown_freshness',
  UNGROUNDED: 'first72.communicate.reference.state.ungrounded',
};

export interface First72CommunicateReferenceView {
  readonly state: First72CommunicateReferenceState;
  readonly messageKey: string;
  /** state === CURRENT 才允许把地址类引用作为当前引用呈现（陈旧/时间不明/无出处一律不行）。 */
  readonly presentable: boolean;
  /** 未满足的必需证据要求（本要求为可选：缺失不阻断步骤，只降低呈现资格）。 */
  readonly blockingRequirementIds: readonly string[];
}

/** 组装场景引用视图：判定入口只有 checkEvidenceRequirements 一处（与其它步骤同口径）。 */
export function assembleFirst72CommunicateReferenceView(input: {
  readonly evidence: readonly EvidenceRef[];
  readonly now: Date;
}): First72CommunicateReferenceView {
  const report = checkEvidenceRequirements([FIRST72_COMMUNICATE_REFERENCE_REQUIREMENT], input.evidence, input.now);
  const item = report.items.find(
    (candidate) => candidate.requirementId === FIRST72_COMMUNICATE_REFERENCE_REQUIREMENT.id,
  );
  const state: First72CommunicateReferenceState =
    item === undefined || item.code === 'SATISFIED'
      ? 'CURRENT'
      : item.code === 'STALE'
        ? 'STALE'
        : item.code === 'UNKNOWN_FRESHNESS'
          ? 'UNKNOWN_FRESHNESS'
          : 'UNGROUNDED';
  return {
    state,
    messageKey: FIRST72_COMMUNICATE_REFERENCE_STATE_MESSAGE_KEYS[state],
    presentable: state === 'CURRENT',
    blockingRequirementIds: report.blockingRequirementIds,
  };
}

// ---------------------------------------------------------------------------
// 动作卡槽位填充（buildFirst72ActionCard 机制）
// ---------------------------------------------------------------------------

/** COMMUNICATE 三张待填充卡片的槽位 ID（必须与 P3-01 模板一致；不一致在装配时确定性拒绝）。 */
export const FIRST72_COMMUNICATE_PAYLOAD_SLOTS = {
  counterpartText: 'first72.communicate/counterpart-text',
  protectedValuesText: 'first72.communicate/protected-values-text',
  helpSummary: 'first72.communicate/help-summary',
} as const;

function evidenceOfKind(evidence: readonly EvidenceRef[], kind: EvidenceRef['kind']): readonly EvidenceRef[] {
  return evidence.filter((ref) => ref.kind === kind);
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 卡片证据的有效期收敛到本地证据要求（money.ts cardEvidence 同一条策略的投影：
 * P1-04 的卡片警告按 evidence[].expiresAt 派生，未声明 expiresAt 的时敏证据会被
 * 当成 EVERGREEN；把本地已声明的 maxAgeDays 显式落到卡片证据上，既不延长也不缩短）。
 * 观察项：与 money.ts 各有一份（第二处真实使用），抽取共享可等协调者统一处理。
 */
function convergeEvidenceToRequirement(
  refs: readonly EvidenceRef[],
  requirement: { readonly maxAgeDays: number | null },
): readonly EvidenceRef[] {
  const maxAgeDays = requirement.maxAgeDays;
  if (maxAgeDays === null) return refs;
  return refs.map((ref) => {
    if (ref.observedAt === null) return ref;
    const policyExpiry = new Date(ref.observedAt.getTime() + maxAgeDays * DAY_MS);
    if (ref.expiresAt !== null && ref.expiresAt.getTime() <= policyExpiry.getTime()) return ref;
    return { ...ref, expiresAt: policyExpiry };
  });
}

/**
 * 槽位 → 该卡挂载的证据（money.ts 同款按槽位映射，规则显式）：
 *   - protected-values-text ← LOCATION（场景引用证据，有效期收敛到引用要求 maxAgeDays=30）；
 *   - 其余（counterpart-text / help-summary / MARK_COMPLETE）不挂证据：
 *     翻译意图是交接不是本地事实主张（P3-01 同款取舍）。
 */
function slotEvidence(input: First72CommunicateInput, slotId: string | null): readonly EvidenceRef[] {
  if (slotId === FIRST72_COMMUNICATE_PAYLOAD_SLOTS.protectedValuesText) {
    return convergeEvidenceToRequirement(
      evidenceOfKind(input.evidence, 'LOCATION'),
      FIRST72_COMMUNICATE_REFERENCE_REQUIREMENT,
    );
  }
  return [];
}

/**
 * 填充 P3-01 冻结的四张 COMMUNICATE 模板。每张卡只有一个指定数据源，无组合、无回落：
 *   - first72.communicate/counterpart-text ← 对方话语 + 用户语言（TRANSLATE 意图，执行归 YISHU）；
 *   - first72.communicate/protected-values-text ← 闸门放行后的最终话术（COPY）；
 *   - first72.communicate/help-summary ← 恒不填充：求助摘要是用户自己的话（求助时填写），
 *     系统绝不代写用户文本 —— 该卡作为人工出口保持占位并显式列出槽位；
 *   - MARK_COMPLETE 是 TEMPLATE 卡，创建即绑定。
 * 数据源缺失（无对方话语 / 交付物未放行）→ 该卡保持 PLACEHOLDER 并显式列出槽位，步骤仍可续做。
 */
function assembleFirst72CommunicateCards(
  input: First72CommunicateInput,
  finalPhrase: string | null,
  now: Date,
): ParseResult<readonly First72BoundActionCard[]> {
  const cards: First72BoundActionCard[] = [];
  for (const template of FIRST72_STEP_CARD_TEMPLATES.COMMUNICATE) {
    let payload: unknown;
    if (template.payloadSource === 'IMPLEMENTATION') {
      switch (template.payloadSlotId) {
        case FIRST72_COMMUNICATE_PAYLOAD_SLOTS.counterpartText:
          payload =
            input.counterpartText === undefined
              ? undefined
              : { kind: 'TRANSLATE', sourceText: input.counterpartText, targetLanguage: input.preferredLanguage };
          break;
        case FIRST72_COMMUNICATE_PAYLOAD_SLOTS.protectedValuesText:
          // 未通过完整性闸门的交付物绝不会产出 finalPhrase：无放行话术就无可复制文本。
          payload = finalPhrase === null ? undefined : { kind: 'COPY', text: finalPhrase };
          break;
        case FIRST72_COMMUNICATE_PAYLOAD_SLOTS.helpSummary:
          payload = undefined;
          break;
        default:
          return parseFail(`${template.id}: 未知的 COMMUNICATE 槽位 ${template.payloadSlotId ?? '<null>'}`);
      }
    }
    const built = buildFirst72ActionCard(template, {
      taskPackId: FIRST72_PACK_ID,
      now,
      ...(payload === undefined ? {} : { payload }),
      evidence: slotEvidence(input, template.payloadSlotId),
    });
    if (!built.ok) return built;
    cards.push(built.value);
  }
  return { ok: true, value: cards };
}

// ---------------------------------------------------------------------------
// 结果契约与步骤总装
// ---------------------------------------------------------------------------

export const FIRST72_COMMUNICATE_PHRASE_ENTRY_KINDS = ['SOURCE_PHRASE', 'FINAL_PHRASE'] as const;

export type First72CommunicatePhraseEntryKind = (typeof FIRST72_COMMUNICATE_PHRASE_ENTRY_KINDS)[number];

/** 话术条目：entryKey 是语言中性模板 key，value 是运行时数据（原文/放行译文），不内嵌文案。 */
export interface First72CommunicatePhraseEntry {
  readonly entryKey: string;
  readonly kind: First72CommunicatePhraseEntryKind;
  readonly value: string;
}

export interface First72CommunicateResult {
  readonly packId: string;
  readonly stepId: First72StepId;
  /** 既有 COMMUNICATE 路由表的当前动作（条件全部来自本地事实，不看提供方自报）。 */
  readonly routing: First72CommunicateAction;
  readonly scenario: First72CommunicateScenario;
  readonly scenarioGroup: First72CommunicateScenarioGroup;
  readonly scenarioMessageKey: string;
  /** 话术原文条目（entryKey = 模板 key，value = 用户语言原文）。 */
  readonly phrase: First72CommunicatePhraseEntry;
  /** 组装出的 YISHU 翻译请求（意图；路由未就绪时为 null，不猜一个请求）。 */
  readonly request: First72CommunicateTranslateRequest | null;
  /** 交付物视图（五态；未通过完整性闸门的交付物不产生 finalPhrase）。 */
  readonly delivery: First72CommunicateDeliveryView;
  /** 最终话术条目（仅 DELIVERED；value 逐字节 = 交付分段 target 拼接）。 */
  readonly finalPhrase: First72CommunicatePhraseEntry | null;
  /** 场景引用新鲜度（四态 fail-closed；翻译不产生地点主张，只影响呈现资格）。 */
  readonly reference: First72CommunicateReferenceView;
  readonly cards: readonly First72BoundActionCard[];
  /** 复用 P3-01 的 COMMUNICATE 主张判定（语言对/受保护值声明/凭据字段逐条拦截）。 */
  readonly claims: First72ClaimReportSet;
}

/**
 * COMMUNICATE 步骤总装（纯函数）：
 * 输入边界 → 路由 → 翻译请求组装 → 交付闸门 → 卡片 → 主张 → 引用新鲜度。
 * 同一输入 + 同一 now 结果稳定；任何拒绝都带稳定 issue，不抛异常。
 */
export function assembleFirst72CommunicateStep(
  input: unknown,
  options: { readonly now: Date },
): ParseResult<First72CommunicateResult> {
  const parsed = parseFirst72CommunicateInput(input);
  if (!parsed.ok) return parsed;
  const value = parsed.value;

  const routingOutcome = FIRST72_COMMUNICATE_ROUTING_TABLE.evaluate(
    first72CommunicateRoutingFacts({
      scenario: value.scenario,
      targetLanguage: value.preferredLanguage,
      protectedValues: value.protectedValues.map((protectedValue) => protectedValue.value),
    }),
  );
  // 表带兜底行，正常恒 matched；matched=false 属于定义错误，显式拒绝而不是猜一个动作。
  if (!routingOutcome.matched) {
    return parseFail(`COMMUNICATE 路由表未命中（含兜底）：${routingOutcome.reason}`);
  }

  const request =
    routingOutcome.action === 'REQUEST_TRANSLATION_VIA_YISHU'
      ? buildFirst72CommunicateTranslateRequest(value)
      : null;

  const delivery = resolveFirst72CommunicateDelivery({ request, delivery: value.delivery });
  if (!delivery.ok) return delivery;

  const cards = assembleFirst72CommunicateCards(value, delivery.value.finalPhrase, options.now);
  if (!cards.ok) return cards;

  const claims = evaluateFirst72Claims(
    FIRST72_COMMUNICATE_CLAIMS,
    {
      facts: {
        scenario: value.scenario,
        targetLanguage: value.preferredLanguage,
        protectedValues: value.protectedValues.map((protectedValue) => protectedValue.value),
        // 将呈现/落库的全部字段（主张自行扫描敏感键名）。
        submitted: value,
      },
      evidence: value.evidence,
    },
    options.now,
  );

  const group = first72CommunicateScenarioGroup(value.scenario);
  return parseOk({
    packId: FIRST72_PACK_ID,
    stepId: 'COMMUNICATE',
    routing: routingOutcome.action,
    scenario: value.scenario,
    scenarioGroup: group,
    scenarioMessageKey: FIRST72_COMMUNICATE_SCENARIO_LABEL_MESSAGE_KEYS[group],
    phrase: { entryKey: value.phrase.templateKey, kind: 'SOURCE_PHRASE', value: value.phrase.text },
    request,
    delivery: delivery.value.view,
    finalPhrase:
      delivery.value.finalPhrase === null
        ? null
        : { entryKey: value.phrase.templateKey, kind: 'FINAL_PHRASE', value: delivery.value.finalPhrase },
    reference: assembleFirst72CommunicateReferenceView({ evidence: value.evidence, now: options.now }),
    cards: cards.value,
    claims,
  } satisfies First72CommunicateResult);
}
