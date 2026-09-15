/**
 * MONEY 步骤实现（P3-04，HIGH）—— 把 P3-01 冻结的 MONEY 定义接线成
 * 「输入 schema → 确定性装配 → 结果 schema」的纯函数，无引擎、无支付执行、无本地地点主数据。
 *
 * 职责与分工（L3 P3-04）：
 *   - Contract：First72MoneyInput / First72MoneyResult（Pattern A：schema 即类型）；
 *   - 支付就绪度：从 UserContext 原样透传 SIM / 支付就绪度标记（本层不重新推断），
 *     只读地回答「上下文是否表明用户已具备支付条件」并给出语言中性提示
 *     （UNKNOWN 绝不当 READY，fail-closed）；「支付方式可用性」是证据主张，另由 PAYMENT 证据判定；
 *   - 现金/兑换指引：结构化条目（entryKey 是语言中性 labelKey，value 是运行时数据
 *     如 ATM 手续费/取现限额文本，不是代码内嵌译文）；
 *   - 相关地点引用：兑换点/ATM 只存 City Location 适配器结果的 (provider, id)，
 *     适配器原始字段必须先映射成平台 LocationRef；本地不持有地名/坐标/行政区划主数据（AGENTS.md §5）；
 *   - 汇率新鲜度：RATE 证据超过 evidence.ts 的 maxAgeDays（2 天）→ STALE、缺失 → UNGROUNDED、
 *     observedAt = null → UNKNOWN_FRESHNESS，三态都不得当作现行汇率。
 *
 * 明确阻止（L3 P3-04 Do not；AGENTS.md §6）：
 *   - 支付提交：动作原语词表本身没有支付类原语（P1-04），本层还拒绝 requestedPaymentExecution=true，
 *     结果里不存在任何可提交支付或代持凭据的载荷；
 *   - 凭据存储：卡号/CVV/OTP/密码等键名命中即整体拒绝（拒绝而非剥除）；
 *   - 陈旧汇率当现行：汇率数值只在证据 CURRENT 时才进入可复制载荷；陈旧/时间不明/无证据时
 *     该卡保持 PLACEHOLDER，并携带 STALE / UNKNOWN / MISSING 警告 messageKey。
 *
 * 与 P3-02 的取舍说明（有意更严）：get-connected 对陈旧指南仍填载荷、只靠新鲜度否决「可当当前建议」；
 * 本步对**汇率数值**更严一档 —— 陈旧数值根本不进载荷，因为一个可复制的过期数字
 * 一旦被 UI 直出就是「把过期汇率说成 current」，而 P3-04 对此是明令禁止。
 * 地点引用（OPEN_MAP 的 provider+id）是身份而不是数值，不随证据陈旧而失效，
 * 因此照 P3-02 的做法：载荷照填，新鲜度只决定能否当「当前建议」呈现。
 *
 * 失败处理（L3 P3-04 Failure handling）：provider 取不到数据（无汇率数值 / 无兑换点 / 无指引条目）
 * 不是错误 —— 对应卡保持 PLACEHOLDER 并显式列出槽位，步骤仍可续做；不安全 URL、
 * 适配器原始地点字段、本地地点主数据、隐私红线字段一律确定性拒绝，绝不静默降级或剥除。
 */

import { sSafeUrl } from '../action-card/schema.js';
import { LOCATION_REF_SCHEMA, type LocationRef } from '../context/location-ref.js';
import {
  PAYMENT_READINESS_SCHEMA,
  SIM_READINESS_SCHEMA,
  type PaymentMethodKind,
  type PaymentReadiness,
  type ReadinessState,
  type SimReadiness,
} from '../context/user-context.js';
import type { EvidenceKind, EvidenceRef } from '../evidence/ref.js';
import { EVIDENCE_REF_SCHEMA } from '../evidence/ref.js';
import {
  checkEvidenceRequirements,
  type EvidenceIssueCode,
  type EvidenceRequirement,
} from '../evidence/requirement.js';
import {
  type Infer,
  type ParseResult,
  parseFail,
  sArray,
  sBoolean,
  sEnum,
  sNullable,
  sObject,
  sOptional,
  sPattern,
  sString,
} from '../validators/schema.js';
import { prohibitedFieldIssues, scanProhibitedFields } from '../validators/sensitive.js';
import {
  buildFirst72ActionCard,
  FIRST72_STEP_CARD_TEMPLATES,
  type First72BoundActionCard,
} from './action-cards.js';
import {
  FIRST72_MONEY_CLAIMS,
  evaluateFirst72Claims,
  type First72ClaimReportSet,
  type First72MoneyFacts,
} from './checks.js';
import {
  FIRST72_MONEY_EXCHANGE_LOCATION_REQUIREMENT,
  FIRST72_MONEY_PAYMENT_REQUIREMENT,
  FIRST72_MONEY_RATE_REQUIREMENT,
} from './evidence.js';
import { FIRST72_PACK_ID, type First72StepId } from './ids.js';
import {
  FIRST72_MONEY_ROUTING_TABLE,
  first72MoneyRoutingFacts,
  type First72MoneyAction,
} from './routing.js';

// ---------------------------------------------------------------------------
// 输入契约（First72 money input schema）
// ---------------------------------------------------------------------------

/** 现金/兑换指引条目的语义角色（PRD §7.3 的现金与兑换准备）。 */
export const FIRST72_MONEY_GUIDE_ENTRY_KINDS = [
  'CASH_ON_HAND',
  'ATM_WITHDRAWAL',
  'EXCHANGE_COUNTER',
  'CARD_ACCEPTANCE',
  'WITHDRAWAL_LIMIT',
] as const;

export type First72MoneyGuideEntryKind = (typeof FIRST72_MONEY_GUIDE_ENTRY_KINDS)[number];

const GUIDE_ENTRY_KIND_SCHEMA = sEnum(FIRST72_MONEY_GUIDE_ENTRY_KINDS);

/** 指引条目 key 的唯一形态：first72.money.guide.<slug>（语言中性，P4-03 词典出文案）。 */
const GUIDE_ENTRY_KEY_RE = /^first72\.money\.guide\.[a-z0-9_-]+$/;

const GUIDE_ENTRY_KEY_SCHEMA = sPattern(
  GUIDE_ENTRY_KEY_RE,
  '必须是 first72.money.guide.<slug> 形式的语言中性 key',
  { maxLength: 128 },
);

export const FIRST72_MONEY_GUIDE_ENTRY_SCHEMA = sObject({
  entryKey: GUIDE_ENTRY_KEY_SCHEMA,
  kind: GUIDE_ENTRY_KIND_SCHEMA,
  /** 条目数据值（如当地语手续费说明/限额），是给用户复制/出示的数据，不是 UI 文案。 */
  value: sString({ maxLength: 4000 }),
});

export type First72MoneyGuideEntry = Infer<typeof FIRST72_MONEY_GUIDE_ENTRY_SCHEMA>;

/** ISO 4217 三位大写货币代码；不做大小写归一（只校验不改值），小写输入显式拒绝。 */
const CURRENCY_CODE_RE = /^[A-Z]{3}$/;

const CURRENCY_CODE_SCHEMA = sPattern(CURRENCY_CODE_RE, '必须是 ISO 4217 三位大写货币代码（如 MMK）', {
  maxLength: 3,
});

/**
 * 汇率数值用十进制字符串表达（避免浮点精度与隐式转型：
 * validators 里没有浮点 schema，而「1 USD = 2100 MMK」里的 2100 是展示数据不是计算量）。
 */
const RATE_VALUE_RE = /^\d{1,12}(?:\.\d{1,6})?$/;

const RATE_VALUE_SCHEMA = sPattern(RATE_VALUE_RE, '必须是十进制数字串（最多 12 位整数、6 位小数）', {
  maxLength: 19,
});

/**
 * 汇率报价 —— 平台不是汇率提供方：数值与新鲜度必须由调用方配对提供，
 * 数值本身不含观测时间（观测时刻在 RATE 证据引用里，判定只认那份，避免两个时间打架）。
 */
export const FIRST72_MONEY_RATE_QUOTE_SCHEMA = sObject({
  baseCurrency: CURRENCY_CODE_SCHEMA,
  quoteCurrency: CURRENCY_CODE_SCHEMA,
  /** 1 单位 baseCurrency 对应的 quoteCurrency 数量。 */
  valueText: RATE_VALUE_SCHEMA,
  /** 官方汇率页 URL（人工复核用出处；与本平台其它交接 URL 同一安全门禁）。 */
  sourceUrl: sOptional(sSafeUrl()),
});

export type First72MoneyRateQuote = Infer<typeof FIRST72_MONEY_RATE_QUOTE_SCHEMA>;

export const FIRST72_MONEY_INPUT_SCHEMA = sObject({
  /** SIM 就绪度：从 UserContext 原样透传（只用于提示，不重新推断）。 */
  sim: SIM_READINESS_SCHEMA,
  /** 支付就绪度：从 UserContext 原样透传（本层不把 UNKNOWN 当 READY）。 */
  payment: PAYMENT_READINESS_SCHEMA,
  /** 现金/兑换指引条目（结构化、语言中性 key，value 是运行时数据）。 */
  guideEntries: sArray(FIRST72_MONEY_GUIDE_ENTRY_SCHEMA, { maxItems: 16 }),
  /** 兑换点/ATM 的 provider 引用；顺序即适配器给出的相关度顺序，本地不重排。 */
  exchangeLocations: sArray(LOCATION_REF_SCHEMA, { maxItems: 8 }),
  /** provider 未取到汇率时为 null（不是错误：汇率卡保持占位，步骤仍可续做）。 */
  rateQuote: sNullable(FIRST72_MONEY_RATE_QUOTE_SCHEMA),
  /** 本地已有的证据引用（RATE / PAYMENT / LOCATION）；可为空数组，但不许缺席。 */
  evidence: sArray(EVIDENCE_REF_SCHEMA, { maxItems: 24 }),
  /** 上游是否请求平台执行支付提交：true 在解析层即确定性拒绝。 */
  requestedPaymentExecution: sOptional(sBoolean()),
});

export type First72MoneyInput = Infer<typeof FIRST72_MONEY_INPUT_SCHEMA>;

// ---------------------------------------------------------------------------
// 地点引用边界（无本地主数据 / 适配器结果必须先映射）
// ---------------------------------------------------------------------------

/** 本地地点主数据键名：坐标/地址/行政区划（AGENTS.md §5 归 City Location Platform）。 */
const LOCAL_LOCATION_MASTER_DATA_RE =
  /^(lat|latitude|longitude|lng|coord|coords|coordinates|geohash|geopoint|point|street|streetaddress|address|addressline|addr|postal|postalcode|postcode|zip|zipcode|admin|adminarea|ward|township|prefecture|municipality|district)$/i;

/** City Location 适配器投影的原始字段名：必须先映射成平台 LocationRef，不得直接传入。 */
const UNMAPPED_LOCATION_CANDIDATE_RE =
  /^(locationid|displayname|localname|adminpath|provenance|confidence|freshness|evaluatedat)$/i;

/**
 * 地点引用边界（组装前扫描，必须先于 schema 剥除）：
 *   ① 本地地点主数据（坐标/地址/行政区划）→ 拒绝：平台只持 (provider, id) 引用；
 *   ② 适配器原始投影字段（locationId/displayName/adminPath/...）→ 拒绝：
 *      sObject 会静默剥掉未声明键，静默丢字段等于把「映射漏了」藏起来。
 * 非数组输入不在此处报错（结构错误由 schema 给出带路径的 issue）。
 */
export function locationReferenceIssues(locations: unknown): readonly string[] {
  if (!Array.isArray(locations)) return [];
  const issues: string[] = [];
  locations.forEach((location, index) => {
    if (typeof location !== 'object' || location === null || Array.isArray(location)) return;
    for (const key of Object.keys(location)) {
      if (LOCAL_LOCATION_MASTER_DATA_RE.test(key)) {
        issues.push(
          `exchangeLocations[${index}].${key}：平台不持有本地地点主数据（坐标/地址/行政区划归 City Location Platform，AGENTS.md §5），只接受 provider+id 引用`,
        );
        continue;
      }
      if (UNMAPPED_LOCATION_CANDIDATE_RE.test(key)) {
        issues.push(
          `exchangeLocations[${index}].${key}：City Location 适配器结果必须先映射成平台 LocationRef（provider+id+label?），不得直接传入适配器字段`,
        );
      }
    }
  });
  return issues;
}

/**
 * 输入边界（组装前唯一入口）：隐私红线拒绝 → 地点引用拒绝 → 结构校验 → 支付提交拒绝。
 * 顺序不能反：sObject 会剥除未声明键，两类扫描都必须先于剥除。
 */
export function parseFirst72MoneyInput(input: unknown): ParseResult<First72MoneyInput> {
  const issues = prohibitedFieldIssues(scanProhibitedFields(input));
  if (issues.length > 0) return parseFail(...issues);
  const rawLocations =
    typeof input === 'object' && input !== null && !Array.isArray(input)
      ? (input as Record<string, unknown>)['exchangeLocations']
      : undefined;
  const locationIssues = locationReferenceIssues(rawLocations);
  if (locationIssues.length > 0) return parseFail(...locationIssues);
  const parsed = FIRST72_MONEY_INPUT_SCHEMA.parse(input);
  if (!parsed.ok) return parsed;
  if (parsed.value.requestedPaymentExecution === true) {
    return parseFail(
      'requestedPaymentExecution=true：平台不提交支付、不代持支付凭据（AGENTS.md §6；P3-04 Do not）',
    );
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// 新鲜度四态（与证据判定码一一对应，不发明新词汇）
// ---------------------------------------------------------------------------

export const FIRST72_MONEY_FRESHNESS_STATES = ['CURRENT', 'STALE', 'UNKNOWN_FRESHNESS', 'UNGROUNDED'] as const;

export type First72MoneyFreshnessState = (typeof FIRST72_MONEY_FRESHNESS_STATES)[number];

/** 判定码 → 四态：SATISFIED = CURRENT，MISSING = 无出处 (UNGROUNDED)。 */
export function first72MoneyStateFromIssueCode(code: EvidenceIssueCode): First72MoneyFreshnessState {
  switch (code) {
    case 'SATISFIED':
      return 'CURRENT';
    case 'STALE':
      return 'STALE';
    case 'UNKNOWN_FRESHNESS':
      return 'UNKNOWN_FRESHNESS';
    case 'MISSING':
      return 'UNGROUNDED';
  }
}

/** 状态 → 语言中性 messageKey 的域（rate / payment / exchange，P4-03 词典负责文案）。 */
export type First72MoneyFreshnessScope = 'rate' | 'payment' | 'exchange';

const MONEY_STATE_SLUGS: Readonly<Record<First72MoneyFreshnessState, string>> = {
  CURRENT: 'current',
  STALE: 'stale',
  UNKNOWN_FRESHNESS: 'unknown_freshness',
  UNGROUNDED: 'ungrounded',
};

export function first72MoneyStateMessageKey(
  scope: First72MoneyFreshnessScope,
  state: First72MoneyFreshnessState,
): string {
  return `first72.money.${scope}.state.${MONEY_STATE_SLUGS[state]}`;
}

/** 单个证据要求 → 视图状态（判定入口只有 checkEvidenceRequirements 一处）。 */
function evidenceState(
  requirement: EvidenceRequirement,
  evidence: readonly EvidenceRef[],
  now: Date,
): {
  readonly state: First72MoneyFreshnessState;
  readonly evidenceId: string | null;
  readonly blocking: readonly string[];
} {
  const report = checkEvidenceRequirements([requirement], evidence, now);
  const item = report.items[0];
  return {
    state: first72MoneyStateFromIssueCode(item?.code ?? 'MISSING'),
    evidenceId: item?.evidenceId ?? null,
    blocking: report.blockingRequirementIds,
  };
}

// ---------------------------------------------------------------------------
// 支付就绪度评估（只读上下文标记 + PAYMENT 证据判定）
// ---------------------------------------------------------------------------

export const FIRST72_MONEY_READINESS_BLOCK_CODES = [
  'PAYMENT_STATE_UNKNOWN',
  'PAYMENT_NOT_READY',
  'PAYMENT_IN_PROGRESS',
  'PAYMENT_BLOCKED',
  'NO_AVAILABLE_METHODS',
] as const;

export type First72MoneyReadinessBlockCode = (typeof FIRST72_MONEY_READINESS_BLOCK_CODES)[number];

/** 阻塞码 → 语言中性 messageKey（P4-03 词典负责文案）。 */
export const FIRST72_MONEY_READINESS_BLOCK_MESSAGE_KEYS: Readonly<
  Record<First72MoneyReadinessBlockCode, string>
> = {
  PAYMENT_STATE_UNKNOWN: 'first72.money.readiness.block.payment_state_unknown',
  PAYMENT_NOT_READY: 'first72.money.readiness.block.payment_not_ready',
  PAYMENT_IN_PROGRESS: 'first72.money.readiness.block.payment_in_progress',
  PAYMENT_BLOCKED: 'first72.money.readiness.block.payment_blocked',
  NO_AVAILABLE_METHODS: 'first72.money.readiness.block.no_available_methods',
};

/**
 * 只读提示（不阻断任何东西，只提示去确认）：
 * 手机钱包类方式通常依赖可用 SIM/网络，SIM 就绪度未知或未就绪时不作断言，只提示去确认。
 */
export const FIRST72_MONEY_NOTICE_CODES = ['MOBILE_WALLET_NEEDS_SIM'] as const;

export type First72MoneyNoticeCode = (typeof FIRST72_MONEY_NOTICE_CODES)[number];

export const FIRST72_MONEY_NOTICE_MESSAGE_KEYS: Readonly<Record<First72MoneyNoticeCode, string>> = {
  MOBILE_WALLET_NEEDS_SIM: 'first72.money.notice.mobile_wallet_needs_sim',
};

export interface First72MoneyNotice {
  readonly code: First72MoneyNoticeCode;
  readonly messageKey: string;
}

export interface First72MoneyReadinessView {
  /** 支付就绪度（原样透传，UNKNOWN 绝不当 READY）。 */
  readonly state: ReadinessState;
  /** SIM 就绪度（原样透传，仅用于提示）。 */
  readonly simState: ReadinessState;
  readonly availableMethods: readonly PaymentMethodKind[];
  /** 上下文是否表明用户已具备支付条件（READY 且有可用方式）—— 不等于允许平台代付。 */
  readonly canPay: boolean;
  /** 「支付方式可用性」证据判定（也是现金/刷卡受理类指引的支撑）。 */
  readonly methodsState: First72MoneyFreshnessState;
  readonly methodsMessageKey: string;
  /** 方式可用性只有 CURRENT 才可呈现为当前（陈旧/时间不明/无出处一律不行）。 */
  readonly methodsPresentable: boolean;
  /** 未就绪/未知时的语言中性阻塞码（READY 且方式齐备时为 null）。 */
  readonly blockCode: First72MoneyReadinessBlockCode | null;
  readonly blockMessageKey: string | null;
  readonly notices: readonly First72MoneyNotice[];
}

/**
 * 就绪度评估（纯函数）：标记透传 + 方式证据判定。
 * 与 user-context.ts 的 userContextCanPay 同语义（READY 且有可用方式），
 * 此处只消费透传进来的就绪度，不做第二份推断；方式可用性的「是否新鲜」由证据判定。
 */
export function resolveFirst72MoneyReadiness(input: {
  readonly sim: SimReadiness;
  readonly payment: PaymentReadiness;
  readonly evidence: readonly EvidenceRef[];
  readonly now: Date;
}): First72MoneyReadinessView {
  const methods = evidenceState(FIRST72_MONEY_PAYMENT_REQUIREMENT, input.evidence, input.now);
  const state = input.payment.state;
  const blockCode: First72MoneyReadinessBlockCode | null =
    state === 'UNKNOWN'
      ? 'PAYMENT_STATE_UNKNOWN'
      : state === 'NOT_READY'
        ? 'PAYMENT_NOT_READY'
        : state === 'IN_PROGRESS'
          ? 'PAYMENT_IN_PROGRESS'
          : state === 'BLOCKED'
            ? 'PAYMENT_BLOCKED'
            : input.payment.availableMethods.length === 0
              ? 'NO_AVAILABLE_METHODS'
              : null;
  const notices: First72MoneyNotice[] = [];
  if (input.payment.availableMethods.includes('MOBILE_WALLET') && input.sim.state !== 'READY') {
    notices.push({
      code: 'MOBILE_WALLET_NEEDS_SIM',
      messageKey: FIRST72_MONEY_NOTICE_MESSAGE_KEYS.MOBILE_WALLET_NEEDS_SIM,
    });
  }
  return {
    state,
    simState: input.sim.state,
    availableMethods: input.payment.availableMethods,
    canPay: state === 'READY' && input.payment.availableMethods.length > 0,
    methodsState: methods.state,
    methodsMessageKey: first72MoneyStateMessageKey('payment', methods.state),
    methodsPresentable: methods.state === 'CURRENT',
    blockCode,
    blockMessageKey: blockCode === null ? null : FIRST72_MONEY_READINESS_BLOCK_MESSAGE_KEYS[blockCode],
    notices,
  };
}

// ---------------------------------------------------------------------------
// 汇率新鲜度（fail-closed：非 CURRENT 时数值绝不交出）
// ---------------------------------------------------------------------------

export interface First72MoneyRateView {
  readonly state: First72MoneyFreshnessState;
  readonly messageKey: string;
  /** 只有 CURRENT 且取到数值时，才允许把汇率当现行值呈现（陈旧/时间不明/无出处/无数值一律不行）。 */
  readonly presentable: boolean;
  /** 命中（或最差）的 RATE 证据 ID（无候选时为 null）。 */
  readonly evidenceId: string | null;
  /** 官方汇率页出处（人工复核用）：它不是数值主张，因此不受新鲜度门禁。 */
  readonly sourceUrl: string | null;
  /** 可直接复制/展示的汇率文本；非 CURRENT 或无数值时为 null —— 陈旧数值绝不进入载荷。 */
  readonly text: string | null;
  /** 未满足的必需证据要求（供 UI 提示「缺什么」）。 */
  readonly blockingRequirementIds: readonly string[];
}

/** 汇率文本（语言中立：数字 + 货币代码）。1 单位 base = valueText 单位 quote。 */
export function first72MoneyRateText(quote: First72MoneyRateQuote): string {
  return `1 ${quote.baseCurrency} = ${quote.valueText} ${quote.quoteCurrency}`;
}

export function resolveFirst72MoneyRate(input: {
  readonly rateQuote: First72MoneyRateQuote | null;
  readonly evidence: readonly EvidenceRef[];
  readonly now: Date;
}): First72MoneyRateView {
  const rate = evidenceState(FIRST72_MONEY_RATE_REQUIREMENT, input.evidence, input.now);
  const hasQuote = input.rateQuote !== null;
  return {
    state: rate.state,
    messageKey: first72MoneyStateMessageKey('rate', rate.state),
    presentable: rate.state === 'CURRENT' && hasQuote,
    evidenceId: rate.evidenceId,
    sourceUrl: input.rateQuote?.sourceUrl ?? null,
    text: rate.state === 'CURRENT' && input.rateQuote !== null ? first72MoneyRateText(input.rateQuote) : null,
    blockingRequirementIds: rate.blocking,
  };
}

// ---------------------------------------------------------------------------
// 兑换点/ATM 引用（只存 provider+id；新鲜度只决定能否当「当前建议」）
// ---------------------------------------------------------------------------

export interface First72MoneyExchangeView {
  readonly state: First72MoneyFreshnessState;
  readonly messageKey: string;
  /** 适配器给的地点引用（顺序即相关度顺序，本地不重排、不持有主数据）。 */
  readonly locations: readonly LocationRef[];
  /** 卡片选用的地点引用（恒为 locations[0]）；无候选时为 null。 */
  readonly selected: LocationRef | null;
}

export function resolveFirst72MoneyExchange(input: {
  readonly exchangeLocations: readonly LocationRef[];
  readonly evidence: readonly EvidenceRef[];
  readonly now: Date;
}): First72MoneyExchangeView {
  const location = evidenceState(FIRST72_MONEY_EXCHANGE_LOCATION_REQUIREMENT, input.evidence, input.now);
  return {
    state: location.state,
    messageKey: first72MoneyStateMessageKey('exchange', location.state),
    locations: input.exchangeLocations,
    selected: input.exchangeLocations[0] ?? null,
  };
}

// ---------------------------------------------------------------------------
// 动作卡槽位填充（buildFirst72ActionCard 机制）
// ---------------------------------------------------------------------------

/** MONEY 三张待填充卡片的槽位 ID（必须与 P3-01 模板一致；不一致在装配时确定性拒绝）。 */
export const FIRST72_MONEY_PAYLOAD_SLOTS = {
  cashGuidanceText: 'first72.money/cash-guidance-text',
  exchangeLocation: 'first72.money/exchange-location',
  rateText: 'first72.money/rate-text',
} as const;

function evidenceOfKind(evidence: readonly EvidenceRef[], kind: EvidenceKind): readonly EvidenceRef[] {
  return evidence.filter((ref) => ref.kind === kind);
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 卡片证据的有效期收敛到本地证据要求（evidence/ref.ts：时敏数据必须显式声明过期时刻）。
 *
 * 为什么必须收敛：P1-04 的卡片警告是按 evidence[].expiresAt 派生的（maxAgeDays 为 null），
 * 未见 expiresAt 的时敏证据在卡片层会被当成 EVERGREEN —— 一条 3 天前的汇率既不产生
 * 陈旧警告、又被判为「可当当前建议」，正是 P3-04 要禁止的形态。因此把本地已声明的
 * 有效期策略显式落到每一条卡片证据上：既不延长（声明更晚也按本地策略截断），
 * 也不缩短（声明更早则保留）。这不是编造观测时间，而是同一份策略在卡片层的投影，
 * 与 checkEvidenceRequirements 的判定口径保持一致。
 */
function cardEvidence(
  refs: readonly EvidenceRef[],
  requirement: EvidenceRequirement,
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
 * 槽位 → 该卡挂载的证据：每个槽位只对它自身的证据负责。
 * 把整包证据挂到每张卡上会让「可当当前建议」被无关证据的陈旧度连带否决
 * （陈旧汇率把现金指引也打成不可呈现），因此按槽位映射，规则是显式的：
 *   - cash-guidance-text ← PAYMENT（现金/刷卡受理类表述由「支付方式可用性」支撑；
 *     P3-01 没把该要求挂到任何 MONEY 卡上，本层按槽位补上，不改共享定义）；
 *   - exchange-location ← LOCATION；rate-text ← RATE；其余（MARK_COMPLETE）不挂证据。
 * 挂到卡上的证据再用 cardEvidence 把有效期收敛到该要求的 maxAgeDays，卡片警告因此与
 * 视图状态同口径（陈旧就是陈旧，不会因未声明 expiresAt 而被当成 EVERGREEN）。
 */
function slotEvidence(input: First72MoneyInput, slotId: string | null): readonly EvidenceRef[] {
  switch (slotId) {
    case FIRST72_MONEY_PAYLOAD_SLOTS.cashGuidanceText:
      return cardEvidence(evidenceOfKind(input.evidence, 'PAYMENT'), FIRST72_MONEY_PAYMENT_REQUIREMENT);
    case FIRST72_MONEY_PAYLOAD_SLOTS.exchangeLocation:
      return cardEvidence(evidenceOfKind(input.evidence, 'LOCATION'), FIRST72_MONEY_EXCHANGE_LOCATION_REQUIREMENT);
    case FIRST72_MONEY_PAYLOAD_SLOTS.rateText:
      return cardEvidence(evidenceOfKind(input.evidence, 'RATE'), FIRST72_MONEY_RATE_REQUIREMENT);
    default:
      return [];
  }
}

function cashGuidanceText(entries: readonly First72MoneyGuideEntry[]): string {
  return entries.map((entry) => entry.value).join('\n');
}

/**
 * 填充 P3-01 冻结的四张 MONEY 模板。每张卡只有一个指定数据源，无组合、无回落：
 *   - first72.money/cash-guidance-text ← 指引条目的 value 按声明顺序以换行连接（→ COPY）；
 *   - first72.money/exchange-location ← exchangeLocations[0]（→ OPEN_MAP 交接）；
 *   - first72.money/rate-text ← 汇率文本，且仅当 RATE 证据 CURRENT（→ COPY）；
 *   - MARK_COMPLETE 是 TEMPLATE 卡，创建即绑定。
 * 数据源缺失（无指引条目 / 无兑换点 / 无汇率或汇率不新鲜）→ 该卡保持 PLACEHOLDER 并显式列出槽位；
 * 证据按槽位随卡携带，能否当「当前建议」由证据新鲜度判定，不由本层假装。
 */
export function assembleFirst72MoneyCards(
  input: First72MoneyInput,
  rate: First72MoneyRateView,
  now: Date,
): ParseResult<readonly First72BoundActionCard[]> {
  const guidanceText = cashGuidanceText(input.guideEntries);
  const selected = input.exchangeLocations[0];
  const rateText = rate.text;

  const cards: First72BoundActionCard[] = [];
  for (const template of FIRST72_STEP_CARD_TEMPLATES.MONEY) {
    let payload: unknown;
    if (template.payloadSource === 'IMPLEMENTATION') {
      switch (template.payloadSlotId) {
        case FIRST72_MONEY_PAYLOAD_SLOTS.cashGuidanceText:
          payload = guidanceText === '' ? undefined : { kind: 'COPY', text: guidanceText };
          break;
        case FIRST72_MONEY_PAYLOAD_SLOTS.exchangeLocation:
          payload = selected === undefined ? undefined : { kind: 'OPEN_MAP', location: selected };
          break;
        case FIRST72_MONEY_PAYLOAD_SLOTS.rateText:
          // 陈旧/时间不明/无出处的汇率数值不进入载荷：不给可复制的过期数字。
          payload = rateText === null ? undefined : { kind: 'COPY', text: rateText };
          break;
        default:
          return parseFail(`${template.id}: 未知的 MONEY 槽位 ${template.payloadSlotId ?? '<null>'}`);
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

export interface First72MoneyResult {
  readonly packId: string;
  readonly stepId: First72StepId;
  /** 既有 MONEY 路由表的当前动作（汇率是否现行由本地证据判定，不看 provider 自报）。 */
  readonly routing: First72MoneyAction;
  /** 支付就绪度评估（只读上下文标记 + 支付方式证据判定）。 */
  readonly readiness: First72MoneyReadinessView;
  /** 汇率新鲜度（fail-closed：非 CURRENT 时数值不出现在结果里）。 */
  readonly rate: First72MoneyRateView;
  /** 相关地点引用（兑换点/ATM，只存 provider+id）。 */
  readonly exchange: First72MoneyExchangeView;
  /** 现金/兑换指引（结构化、语言中性 key，value 是运行时数据）。 */
  readonly guideEntries: readonly First72MoneyGuideEntry[];
  readonly cards: readonly First72BoundActionCard[];
  /** 复用 P3-01 的 MONEY 主张判定（支付执行/凭据字段/就绪度未知/汇率证据逐条拦截）。 */
  readonly claims: First72ClaimReportSet;
}

/**
 * MONEY 步骤总装（纯函数）：输入边界 → 路由 → 就绪度/汇率/地点视图 → 卡片 → 主张。
 * 同一输入 + 同一 now 结果稳定；任何拒绝都带稳定 issue，不抛异常。
 */
export function assembleFirst72MoneyStep(
  input: unknown,
  options: { readonly now: Date },
): ParseResult<First72MoneyResult> {
  const parsed = parseFirst72MoneyInput(input);
  if (!parsed.ok) return parsed;
  const value = parsed.value;

  const routingFacts = first72MoneyRoutingFacts({
    paymentState: value.payment.state,
    availableMethods: value.payment.availableMethods,
    rateEvidence: value.evidence,
    now: options.now,
  });
  const routingOutcome = FIRST72_MONEY_ROUTING_TABLE.evaluate(routingFacts);
  // 表带兜底行，正常恒 matched；matched=false 属于定义错误，显式拒绝而不是猜一个动作。
  if (!routingOutcome.matched) {
    return parseFail(`MONEY 路由表未命中（含兜底）：${routingOutcome.reason}`);
  }

  const rate = resolveFirst72MoneyRate({
    rateQuote: value.rateQuote,
    evidence: value.evidence,
    now: options.now,
  });
  const cards = assembleFirst72MoneyCards(value, rate, options.now);
  if (!cards.ok) return cards;

  const facts: First72MoneyFacts = {
    // 将呈现/落库的全部字段（主张自行扫描敏感键名）。
    submitted: value,
    // 代付请求在解析层已拒绝；此处显式表达「本步从不请求平台执行支付」。
    requestedPaymentExecution: false,
    paymentState: value.payment.state,
    availableMethods: value.payment.availableMethods,
  };
  const claims = evaluateFirst72Claims(FIRST72_MONEY_CLAIMS, { facts, evidence: value.evidence }, options.now);

  return {
    ok: true,
    value: {
      packId: FIRST72_PACK_ID,
      stepId: 'MONEY',
      routing: routingOutcome.action,
      readiness: resolveFirst72MoneyReadiness({
        sim: value.sim,
        payment: value.payment,
        evidence: value.evidence,
        now: options.now,
      }),
      rate,
      exchange: resolveFirst72MoneyExchange({
        exchangeLocations: value.exchangeLocations,
        evidence: value.evidence,
        now: options.now,
      }),
      guideEntries: value.guideEntries,
      cards: cards.value,
      claims,
    },
  };
}
