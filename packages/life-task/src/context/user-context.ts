/**
 * UserContext — 最小任务上下文，不是用户档案 / CRM（L3 P1-02 Contract）。
 *
 * 只保留完成「落地头 72 小时 / 常住生活」任务真正需要的东西：
 *   preferredLanguage / nationality? / arrivalDate? / current,home,office LocationRef /
 *   SIM readiness / payment readiness。
 *
 * 刻意不包含（L3 Do not：不做投机性人口统计或广告画像字段）：
 *   姓名、性别、生日、职业、收入、家庭成员、设备指纹、账号 ID、任何自由文本备注。
 *   自由文本是敏感数据走私通道 —— 一个 note 字段就能把 OTP 带进存储，
 *   所以本模型不提供任何自由文本字段，业务需要说明时用结构化的枚举/引用。
 *
 * 读取路径上先做隐私红线扫描（拒绝），再做类型校验（剥除未声明字段）；
 * 顺序不能反：剥除会让敏感字段被静默吞掉，上游反而以为存下了。
 */

import {
  type Infer,
  type ParseResult,
  parseFail,
  sArray,
  sDateLike,
  sEnum,
  sNullable,
  sObject,
  sOptional,
  sPattern,
  sString,
} from '../validators/schema.js';
import { prohibitedFieldIssues, scanProhibitedFields } from '../validators/sensitive.js';
import { isSupportedLanguage, SUPPORTED_LANGUAGE_SCHEMA } from './language.js';
import { LOCATION_REF_SCHEMA } from './location-ref.js';

// ---------------------------------------------------------------------------
// 就绪度 — SIM 与支付共用同一词汇
// ---------------------------------------------------------------------------

export const READINESS_STATES = ['UNKNOWN', 'NOT_READY', 'IN_PROGRESS', 'READY', 'BLOCKED'] as const;

export type ReadinessState = (typeof READINESS_STATES)[number];

const READINESS_SCHEMA = sEnum(READINESS_STATES);

/**
 * SIM 就绪度。只记录状态与运营商展示名：
 * 手机号、IMSI、套餐型号码等一律不入本平台（P3-02 的办理走运营商交接）。
 */
export const SIM_READINESS_SCHEMA = sObject({
  state: READINESS_SCHEMA,
  providerLabel: sOptional(sString({ maxLength: 64 })),
});

export type SimReadiness = Infer<typeof SIM_READINESS_SCHEMA>;

/**
 * 支付方式种类 —— 只是「用户手上有什么」的枚举，
 * 绝不含卡号/有效期/CVV/网银凭据（AGENTS.md §6；P3-04 明确禁止支付提交）。
 */
export const PAYMENT_METHOD_KINDS = ['CASH', 'BANK_CARD', 'MOBILE_WALLET', 'BANK_TRANSFER'] as const;

export type PaymentMethodKind = (typeof PAYMENT_METHOD_KINDS)[number];

/** 具名 schema 常量：sObject 的约束会给参数提供上下文类型，内联 sEnum(...)
 *  的字面量推断会退化成 string（apps/api/src/schemas.ts 同款处理）。 */
const PAYMENT_METHOD_SCHEMA = sEnum(PAYMENT_METHOD_KINDS);

export const PAYMENT_READINESS_SCHEMA = sObject({
  state: READINESS_SCHEMA,
  availableMethods: sArray(PAYMENT_METHOD_SCHEMA, { maxItems: PAYMENT_METHOD_KINDS.length }),
});

export type PaymentReadiness = Infer<typeof PAYMENT_READINESS_SCHEMA>;

// ---------------------------------------------------------------------------
// 位置
// ---------------------------------------------------------------------------

/** 三个生活锚点位置，均可为空（尚未定位 / 尚未确定住处）。 */
export const USER_LOCATIONS_SCHEMA = sObject({
  current: sNullable(LOCATION_REF_SCHEMA),
  home: sNullable(LOCATION_REF_SCHEMA),
  office: sNullable(LOCATION_REF_SCHEMA),
});

export type UserLocations = Infer<typeof USER_LOCATIONS_SCHEMA>;

// ---------------------------------------------------------------------------
// UserContext
// ---------------------------------------------------------------------------

/** ISO 3166-1 alpha-2，大写。不做大小写归一（只校验不改值），小写输入显式拒绝。 */
const NATION_CODE_RE = /^[A-Z]{2}$/;

export const USER_CONTEXT_SCHEMA = sObject({
  preferredLanguage: SUPPORTED_LANGUAGE_SCHEMA,
  nationality: sNullable(sPattern(NATION_CODE_RE, '必须是 ISO 3166-1 alpha-2 大写代码（如 MM）', { maxLength: 2 })),
  arrivalDate: sNullable(sDateLike()),
  locations: USER_LOCATIONS_SCHEMA,
  sim: SIM_READINESS_SCHEMA,
  payment: PAYMENT_READINESS_SCHEMA,
});

export type UserContext = Infer<typeof USER_CONTEXT_SCHEMA>;

/**
 * 运行时入口（HTTP / 持久化边界）：隐私红线拒绝 → 类型校验。
 * 确定性：同一输入永远得到同一结果，不抛异常。
 */
export function parseUserContext(input: unknown): ParseResult<UserContext> {
  const hits = scanProhibitedFields(input);
  const issues = prohibitedFieldIssues(hits);
  if (issues.length > 0) return parseFail(...issues);
  return USER_CONTEXT_SCHEMA.parse(input);
}

/** 任务是否已具备「按语言服务」的前提（P4-03 词典 / P3-05 翻译都要用）。 */
export function userContextIsLocalizable(context: UserContext): boolean {
  return isSupportedLanguage(context.preferredLanguage);
}

/** 是否已具备通信前提（SIM 就绪）。BLOCKED / NOT_READY / IN_PROGRESS / UNKNOWN 一律 false。 */
export function userContextIsConnected(context: UserContext): boolean {
  return context.sim.state === 'READY';
}

/** 是否已具备支付前提（有任一可用方式且状态 READY）—— 不等于允许平台代付。 */
export function userContextCanPay(context: UserContext): boolean {
  return context.payment.state === 'READY' && context.payment.availableMethods.length > 0;
}
