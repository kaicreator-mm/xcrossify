/**
 * Housing & Bills 词表与五类事项定义（P5-01，LOW）。
 *
 * 这里只放「名字」与「要求」，不放装配语义（装配在 housing-bills.ts）：
 *   - 五类账务事项（RENT / ELECTRICITY / WATER / INTERNET / LANDLORD_COMMUNICATION）
 *     各带语言中性 titleKey、账单周期语义与证据要求（判定走 evidence/requirement.ts）；
 *   - 动作词表 VIEW / PREPARE / COPY / TRANSLATE / OPEN / COMPLETE 是任务包词汇，
 *     不是新的动作原语：VIEW/PREPARE 映射到结构化视图（摘要 / 待办清单），
 *     COPY/TRANSLATE/OPEN/COMPLETE 一一落到 P1-04 冻结的 8 动作原语；
 *     词表内不存在、也不允许出现任何支付提交类原语（AGENTS.md §6，永久禁止）；
 *   - landlord 通信复用 P3-05 COMMUNICATE 场景模式：语言中性话术模板 key + 受保护值清单
 *     （受保护值与交付物的 schema 复用 first-72-hours/communicate.ts 的 P2-02 数据形态）；
 *   - 证据要求只声明、不抓取：真实 EvidenceRef 由调用方随 provider/收据证据提供；
 *     必需要求都显式声明 maxAgeDays（evidence/ref.ts：P3/P5 时敏数据必须显式声明）。
 *
 * 证据轴的取法（在既有 7 类 EvidenceKind 内选择，不新增词表）：
 *   账期与应付金额同属 provider 账单/收据这一份「价格」证据的两侧 ——
 *   同一份新鲜账单同时满足 BILL_PERIOD 与 AMOUNT_DUE 两条要求；分开声明是为了
 *   让「跨期账单」与「过期金额」在报告里各自显式点名，而不是合成一条含糊的失败。
 */

import type { EvidenceRequirement } from '../evidence/requirement.js';

export const HOUSING_BILLS_PACK_ID = 'housing-bills';

/** 定义版本：定义（事项/证据要求/动作卡）变动时递增。 */
export const HOUSING_BILLS_PACK_VERSION = 1;

export const HOUSING_BILLS_PACK_TITLE_KEY = 'housing.pack.title';

/** 五类账务事项（TASK_PACK P5-01）。 */
export const HOUSING_BILL_ITEM_IDS = [
  'RENT',
  'ELECTRICITY',
  'WATER',
  'INTERNET',
  'LANDLORD_COMMUNICATION',
] as const;

export type HousingBillItemId = (typeof HOUSING_BILL_ITEM_IDS)[number];

/** key 前缀用的事项别名（只允许小写 ASCII 与下划线，语言中性）。 */
export const HOUSING_BILL_ITEM_SLUGS: Readonly<Record<HousingBillItemId, string>> = {
  RENT: 'rent',
  ELECTRICITY: 'electricity',
  WATER: 'water',
  INTERNET: 'internet',
  LANDLORD_COMMUNICATION: 'landlord',
};

/** 语言中性 key 的唯一拼法：housing.<slug>.<path>（P4-03 词典负责出文案）。 */
export function housingBillKey(itemId: HousingBillItemId, path: string): string {
  return `housing.${HOUSING_BILL_ITEM_SLUGS[itemId]}.${path}`;
}

export function housingBillTitleKey(itemId: HousingBillItemId): string {
  return housingBillKey(itemId, 'title');
}

// ---------------------------------------------------------------------------
// 账单周期语义
// ---------------------------------------------------------------------------

/**
 * 账单周期语义（不是调度器，只表达「这笔账多久来一次、金额怎么定」）：
 *   FIXED_MONTHLY  固定月付（租约约定，每账期同额）；
 *   METERED        按用量计量（电表/水表，账期内用量决定金额）；
 *   SUBSCRIPTION   订阅月费（包月资费）；
 *   AS_NEEDED      无固定周期（按需沟通，如房东事务）。
 */
export const HOUSING_BILLING_CYCLES = ['FIXED_MONTHLY', 'METERED', 'SUBSCRIPTION', 'AS_NEEDED'] as const;

export type HousingBillingCycle = (typeof HOUSING_BILLING_CYCLES)[number];

const BILLING_CYCLE_SLUGS: Readonly<Record<HousingBillingCycle, string>> = {
  FIXED_MONTHLY: 'fixed_monthly',
  METERED: 'metered',
  SUBSCRIPTION: 'subscription',
  AS_NEEDED: 'as_needed',
};

export function housingBillingCycleMessageKey(cycle: HousingBillingCycle): string {
  return `housing.cycle.${BILLING_CYCLE_SLUGS[cycle]}`;
}

// ---------------------------------------------------------------------------
// 动作词表与绑定
// ---------------------------------------------------------------------------

/** 任务包动作词表（TASK_PACK P5-01 Actions）；闭合集，装配不得引入词表外动作。 */
export const HOUSING_BILL_ACTION_KINDS = ['VIEW', 'PREPARE', 'COPY', 'TRANSLATE', 'OPEN', 'COMPLETE'] as const;

export type HousingBillActionKind = (typeof HOUSING_BILL_ACTION_KINDS)[number];

/** VIEW/PREPARE 不是动作原语：它们映射到装配结果里的两个结构化视图。 */
export const HOUSING_BILL_VIEW_KINDS = ['BILL_SUMMARY_VIEW', 'PREPARATION_CHECKLIST_VIEW'] as const;

export type HousingBillViewKind = (typeof HOUSING_BILL_VIEW_KINDS)[number];

/**
 * 动作词 → 呈现载体的确定性绑定：
 *   - VIEW    → 账单摘要视图（条目化，证据新鲜度逐条门禁）；
 *   - PREPARE → 付款准备待办清单（CHECKLIST_ONLY，只是清单，绝不提交支付）；
 *   - COPY / TRANSLATE / OPEN / COMPLETE → P1-04 既有动作原语，无新增、无支付原语。
 */
export const HOUSING_BILL_ACTION_BINDINGS: Readonly<Record<HousingBillActionKind, string>> = {
  VIEW: 'BILL_SUMMARY_VIEW',
  PREPARE: 'PREPARATION_CHECKLIST_VIEW',
  COPY: 'COPY',
  TRANSLATE: 'TRANSLATE',
  OPEN: 'OPEN_URL',
  COMPLETE: 'MARK_COMPLETE',
};

// ---------------------------------------------------------------------------
// 账单条目词汇（provider/收据给出的运行时数据条目）
// ---------------------------------------------------------------------------

/** 账单摘要条目的语义角色（VIEW 的条目来源；COPY 只取账单号/收款方两类）。 */
export const HOUSING_BILL_ENTRY_KINDS = ['BILL_PERIOD', 'AMOUNT_DUE', 'DUE_DATE', 'BILL_NUMBER', 'PAYEE_NAME'] as const;

export type HousingBillEntryKind = (typeof HOUSING_BILL_ENTRY_KINDS)[number];

// ---------------------------------------------------------------------------
// 证据要求（具名常量：卡片与摘要都引用同一批对象，避免两份定义漂移）
// ---------------------------------------------------------------------------

/**
 * maxAgeDays=35 的取法：31 天月度账期 + 4 天出账/送达缓冲 ——
 * 超过一个完整账单周期的账单不得再当作「本期账单/当前应付」（L3 P5-01 Failure
 * handling: stale amount treated verified 必须被拦下）。
 */

/** RENT：本期应付租金（租约/房东账单）。 */
export const HOUSING_RENT_AMOUNT_DUE_REQUIREMENT: EvidenceRequirement = {
  id: 'housing.rent.amount-due',
  kind: 'PRICE',
  required: true,
  maxAgeDays: 35,
  description: '本期应付租金（租约/房东账单）；超过一个账单周期不得当作当前应付',
};

/** ELECTRICITY：账单所属账期（provider 账单/收据）。 */
export const HOUSING_ELECTRICITY_BILL_PERIOD_REQUIREMENT: EvidenceRequirement = {
  id: 'housing.electricity.bill-period',
  kind: 'PRICE',
  required: true,
  maxAgeDays: 35,
  description: '电费账单所属账期（provider 账单/收据）；跨期账单不得当作本期账单',
};

/** ELECTRICITY：应付金额（provider 账单/收据）。 */
export const HOUSING_ELECTRICITY_AMOUNT_DUE_REQUIREMENT: EvidenceRequirement = {
  id: 'housing.electricity.amount-due',
  kind: 'PRICE',
  required: true,
  maxAgeDays: 35,
  description: '电费应付金额（provider 账单/收据）；过期金额不得当作已核实的当前应付',
};

/** WATER：账单所属账期。 */
export const HOUSING_WATER_BILL_PERIOD_REQUIREMENT: EvidenceRequirement = {
  id: 'housing.water.bill-period',
  kind: 'PRICE',
  required: true,
  maxAgeDays: 35,
  description: '水费账单所属账期（provider 账单/收据）；跨期账单不得当作本期账单',
};

/** WATER：应付金额。 */
export const HOUSING_WATER_AMOUNT_DUE_REQUIREMENT: EvidenceRequirement = {
  id: 'housing.water.amount-due',
  kind: 'PRICE',
  required: true,
  maxAgeDays: 35,
  description: '水费应付金额（provider 账单/收据）；过期金额不得当作已核实的当前应付',
};

/** INTERNET：本期应付网费（ISP 账单）。 */
export const HOUSING_INTERNET_AMOUNT_DUE_REQUIREMENT: EvidenceRequirement = {
  id: 'housing.internet.amount-due',
  kind: 'PRICE',
  required: true,
  maxAgeDays: 35,
  description: '本月网费应付金额（ISP 账单）；过期金额不得当作已核实的当前应付',
};

/** LANDLORD_COMMUNICATION：租房地址引用（可选；地址类沟通的呈现资格，不阻断沟通本身）。 */
export const HOUSING_LANDLORD_ADDRESS_REFERENCE_REQUIREMENT: EvidenceRequirement = {
  id: 'housing.landlord.address-reference',
  kind: 'LOCATION',
  required: false,
  maxAgeDays: 30,
  description: '租房地址引用（可选；陈旧/时间不明/无出处不得当作当前地址引用）',
};

// ---------------------------------------------------------------------------
// 事项定义（唯一装配入口消费的只读视图）
// ---------------------------------------------------------------------------

export interface HousingBillItemDefinition {
  readonly itemId: HousingBillItemId;
  readonly slug: string;
  /** 语言中性标题 key（P4-03 词典负责文案）。 */
  readonly titleKey: string;
  /** 账单周期语义（见 HOUSING_BILLING_CYCLES）。 */
  readonly billingCycle: HousingBillingCycle;
  readonly billingCycleMessageKey: string;
  /** 该事项声明的证据要求（顺序即展示优先级）。 */
  readonly evidenceRequirements: readonly EvidenceRequirement[];
  /** 该事项可用的动作词（⊆ HOUSING_BILL_ACTION_KINDS；五类并集覆盖全部六词）。 */
  readonly actions: readonly HousingBillActionKind[];
  /** 汇总条目默认挂的证据要求 ID（金额/账单号/收款方/到期日）。 */
  readonly defaultEntryRequirementId: string;
  /** 账期条目挂的证据要求 ID（无独立账期要求的事项为 null，回退默认）。 */
  readonly billPeriodRequirementId: string | null;
}

function defineItem(definition: HousingBillItemDefinition): HousingBillItemDefinition {
  return definition;
}

export const HOUSING_BILL_ITEM_DEFINITIONS: Readonly<Record<HousingBillItemId, HousingBillItemDefinition>> = {
  RENT: defineItem({
    itemId: 'RENT',
    slug: HOUSING_BILL_ITEM_SLUGS.RENT,
    titleKey: housingBillTitleKey('RENT'),
    billingCycle: 'FIXED_MONTHLY',
    billingCycleMessageKey: housingBillingCycleMessageKey('FIXED_MONTHLY'),
    evidenceRequirements: [HOUSING_RENT_AMOUNT_DUE_REQUIREMENT],
    actions: HOUSING_BILL_ACTION_KINDS,
    defaultEntryRequirementId: HOUSING_RENT_AMOUNT_DUE_REQUIREMENT.id,
    billPeriodRequirementId: null,
  }),
  ELECTRICITY: defineItem({
    itemId: 'ELECTRICITY',
    slug: HOUSING_BILL_ITEM_SLUGS.ELECTRICITY,
    titleKey: housingBillTitleKey('ELECTRICITY'),
    billingCycle: 'METERED',
    billingCycleMessageKey: housingBillingCycleMessageKey('METERED'),
    evidenceRequirements: [HOUSING_ELECTRICITY_BILL_PERIOD_REQUIREMENT, HOUSING_ELECTRICITY_AMOUNT_DUE_REQUIREMENT],
    actions: HOUSING_BILL_ACTION_KINDS,
    defaultEntryRequirementId: HOUSING_ELECTRICITY_AMOUNT_DUE_REQUIREMENT.id,
    billPeriodRequirementId: HOUSING_ELECTRICITY_BILL_PERIOD_REQUIREMENT.id,
  }),
  WATER: defineItem({
    itemId: 'WATER',
    slug: HOUSING_BILL_ITEM_SLUGS.WATER,
    titleKey: housingBillTitleKey('WATER'),
    billingCycle: 'METERED',
    billingCycleMessageKey: housingBillingCycleMessageKey('METERED'),
    evidenceRequirements: [HOUSING_WATER_BILL_PERIOD_REQUIREMENT, HOUSING_WATER_AMOUNT_DUE_REQUIREMENT],
    actions: HOUSING_BILL_ACTION_KINDS,
    defaultEntryRequirementId: HOUSING_WATER_AMOUNT_DUE_REQUIREMENT.id,
    billPeriodRequirementId: HOUSING_WATER_BILL_PERIOD_REQUIREMENT.id,
  }),
  INTERNET: defineItem({
    itemId: 'INTERNET',
    slug: HOUSING_BILL_ITEM_SLUGS.INTERNET,
    titleKey: housingBillTitleKey('INTERNET'),
    billingCycle: 'SUBSCRIPTION',
    billingCycleMessageKey: housingBillingCycleMessageKey('SUBSCRIPTION'),
    evidenceRequirements: [HOUSING_INTERNET_AMOUNT_DUE_REQUIREMENT],
    actions: HOUSING_BILL_ACTION_KINDS,
    defaultEntryRequirementId: HOUSING_INTERNET_AMOUNT_DUE_REQUIREMENT.id,
    billPeriodRequirementId: null,
  }),
  LANDLORD_COMMUNICATION: defineItem({
    itemId: 'LANDLORD_COMMUNICATION',
    slug: HOUSING_BILL_ITEM_SLUGS.LANDLORD_COMMUNICATION,
    titleKey: housingBillTitleKey('LANDLORD_COMMUNICATION'),
    billingCycle: 'AS_NEEDED',
    billingCycleMessageKey: housingBillingCycleMessageKey('AS_NEEDED'),
    evidenceRequirements: [HOUSING_LANDLORD_ADDRESS_REFERENCE_REQUIREMENT],
    actions: HOUSING_BILL_ACTION_KINDS,
    defaultEntryRequirementId: HOUSING_LANDLORD_ADDRESS_REFERENCE_REQUIREMENT.id,
    billPeriodRequirementId: null,
  }),
};

export function housingBillItemDefinition(itemId: HousingBillItemId): HousingBillItemDefinition {
  return HOUSING_BILL_ITEM_DEFINITIONS[itemId];
}

export function housingBillEvidenceRequirement(
  itemId: HousingBillItemId,
  requirementId: string,
): EvidenceRequirement | undefined {
  return HOUSING_BILL_ITEM_DEFINITIONS[itemId].evidenceRequirements.find(
    (requirement) => requirement.id === requirementId,
  );
}

/** 全部事项的证据要求（用于全局唯一性检查）。 */
export function allHousingBillEvidenceRequirements(): readonly EvidenceRequirement[] {
  return HOUSING_BILL_ITEM_IDS.flatMap((itemId) => HOUSING_BILL_ITEM_DEFINITIONS[itemId].evidenceRequirements);
}

// ---------------------------------------------------------------------------
// landlord 话术模板（P3-05 COMMUNICATE 场景模式：只有 key，文本由调用方词典渲染）
// ---------------------------------------------------------------------------

/**
 * landlord 通信的语言中性话术模板 key（housing.landlord.phrase.<话术>）。
 * 话术在用户语言下的文本由调用方词典渲染后随输入传入（phrase.text 是运行时数据）；
 * 受保护值（金额/日期/地址）另行声明，翻译后由 P3-05 完整性闸门逐字节核对。
 */
export const HOUSING_LANDLORD_PHRASE_TEMPLATES = [
  'housing.landlord.phrase.when_is_the_rent_due',
  'housing.landlord.phrase.i_have_paid_the_rent_please_confirm',
  'housing.landlord.phrase.please_send_this_months_utilities_bill',
  'housing.landlord.phrase.the_bill_amount_looks_wrong_please_check',
  'housing.landlord.phrase.something_in_the_room_needs_repair',
] as const;

export type HousingLandlordPhraseTemplate = (typeof HOUSING_LANDLORD_PHRASE_TEMPLATES)[number];

/** 话术模板 key 必须属于登记表（场景与 key 不一致是确定性拒绝）。 */
export function isHousingLandlordPhraseTemplate(key: string): key is HousingLandlordPhraseTemplate {
  return (HOUSING_LANDLORD_PHRASE_TEMPLATES as readonly string[]).includes(key);
}
