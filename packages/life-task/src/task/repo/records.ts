/**
 * 任务持久化的记录契约（P1-06 / P1-07）。
 *
 * 与已冻结契约的关系：
 *   - UserContext     沿用 context/dto.ts 的 UserContextDto（日期是 ISO 字符串）；
 *   - TaskPack/TaskStep 沿用 task/pack.ts 的 parseTaskPack（本身没有日期字段）;
 *   - EvidenceRef     沿用 evidence/ref.ts 的 EVIDENCE_REF_SCHEMA（不做第二套证据引用类型）;
 *   - 本文件只新增还没有冻结 DTO 的实体：SavedPlace / SavedContact / Reminder /
 *     TaskCorrection / HelpRequest。它们统一是「输入形状 → 记录形状」两层：
 *     输入来自边界（HTTP 或调用方），记录额外带服务端生成的身份与时间戳。
 *
 * 三条铁律在字段层面的落法：
 *   1. 位置一律 LocationRef（provider + id + label）：本文件里出现位置的字段，
 *      形状只能是 LOCATION_REF_SCHEMA，没有坐标、行政区划或地址主数据字段；
 *   2. 普通业务存储拒绝凭据类数据：自由文本字段（纠错备注、协助摘要）入口先过
 *      隐私红线键名扫描（拒绝而非剥除），再按长度上限拒收；值级扫描属于 P6-04，
 *      本层不假装覆盖；
 *   3. 不存可推导的字段（进度、状态汇总）：TaskPack 的进度由 summarizeTaskPack
 *      现算，落库的状态只有步骤状态与提醒自身的 OPEN/COMPLETED 这类真实状态。
 *
 * 时间一律用 Date（sDateLike 同时接受 Date 与 ISO 8601 字符串，非法日历日期被拒），
 * 落库为 DateTime 列；跨边界（HTTP/JSON）由调用方决定序列化形态。
 */

import {
  type Infer,
  type ParseResult,
  type Schema,
  parseFail,
  sDateLike,
  sEnum,
  sNullable,
  sObject,
  sOptional,
  sString,
} from '../../validators/schema.js';
import { prohibitedFieldIssues, scanProhibitedFields } from '../../validators/sensitive.js';
import { LOCATION_REF_SCHEMA, type LocationRef } from '../../context/location-ref.js';
import { SUPPORTED_LANGUAGE_SCHEMA, type SupportedLanguage } from '../../context/language.js';
import { sPhoneNumber } from '../../action-card/schema.js';
import { EVIDENCE_REF_LIST_SCHEMA, type EvidenceRef } from '../../evidence/ref.js';

/**
 * 用户标识：平台不持有账号体系（身份归外部），这里只是调用方给的稳定键。
 * 形状被刻意收窄成「不含空白与自由文本」—— 否则一个用户标识就能变成
 * 走私备注/证件号的通道（P1-02 对自由文本的同一立场）。
 */
const USER_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export const USER_ID_SCHEMA: Schema<string> = {
  parse(input) {
    if (typeof input !== 'string') return parseFail('用户标识必须是字符串');
    if (!USER_ID_PATTERN.test(input)) {
      return parseFail('用户标识只能是不含空白与自由文本的稳定键（字母、数字与 . _ : -，最长 128）');
    }
    return { ok: true, value: input };
  },
};

const RECORD_ID_SCHEMA = sString({ maxLength: 128, minLength: 1 });

/** 服务端生成的记录身份（随机 UUID）。用 Web Crypto 全局对象，不引入 node: 内置模块。 */
export function newRecordId(): string {
  return globalThis.crypto.randomUUID();
}

/**
 * 边界入口的公共前序：隐私红线键名扫描 → 形状校验。
 * 顺序不可换 —— sObject 会剥除未声明键，先校验形状会把 password / otp
 * 这类字段静默吞掉，上游反而以为存下了（与 parseUserContextDto 同一处理）。
 */
function parseWithPrivacyScan<T>(schema: Schema<T>, input: unknown): ParseResult<T> {
  const issues = prohibitedFieldIssues(scanProhibitedFields(input));
  if (issues.length > 0) return parseFail(...issues);
  return schema.parse(input);
}

// ---------------------------------------------------------------------------
// SavedPlace — 只保存外部地点引用（PRD §12.1）
// ---------------------------------------------------------------------------

/** HOME / OFFICE / HOTEL / REGULAR PLACE（PRD §12.1 的四类锚点）。 */
export const SAVED_PLACE_KINDS = ['HOME', 'OFFICE', 'HOTEL', 'REGULAR_PLACE'] as const;

export type SavedPlaceKind = (typeof SAVED_PLACE_KINDS)[number];

export const SAVED_PLACE_KIND_SCHEMA = sEnum(SAVED_PLACE_KINDS);

const SAVED_PLACE_INPUT_SCHEMA = sObject({
  /** 省略时由服务端生成；跨重试重放同一意图时传入以保持幂等。 */
  id: sOptional(RECORD_ID_SCHEMA),
  kind: SAVED_PLACE_KIND_SCHEMA,
  /** 只有 LocationRef —— 平台不复制 City Location 主数据。 */
  location: LOCATION_REF_SCHEMA,
  label: sOptional(sString({ maxLength: 128 })),
});

export type SavedPlaceInput = Infer<typeof SAVED_PLACE_INPUT_SCHEMA>;

export interface SavedPlace {
  readonly id: string;
  readonly kind: SavedPlaceKind;
  readonly location: LocationRef;
  readonly label: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export function parseSavedPlaceInput(input: unknown): ParseResult<SavedPlaceInput> {
  return parseWithPrivacyScan(SAVED_PLACE_INPUT_SCHEMA, input);
}

// ---------------------------------------------------------------------------
// SavedContact — 用户明确保存的联系人（PRD §12.2）
// ---------------------------------------------------------------------------

/** LANDLORD / HELPER / REPAIR_PROVIDER / SERVICE_CONTACT 覆盖 PRD §12.2 的四类。 */
export const SAVED_CONTACT_KINDS = ['LANDLORD', 'HELPER', 'REPAIR_PROVIDER', 'SERVICE_CONTACT', 'OTHER'] as const;

export type SavedContactKind = (typeof SAVED_CONTACT_KINDS)[number];

export const SAVED_CONTACT_KIND_SCHEMA = sEnum(SAVED_CONTACT_KINDS);

const SAVED_CONTACT_INPUT_SCHEMA = sObject({
  id: sOptional(RECORD_ID_SCHEMA),
  kind: SAVED_CONTACT_KIND_SCHEMA,
  /** 用户自己给的称呼（数据不是 UI 文案）。 */
  label: sString({ maxLength: 128 }),
  /** 复用 P1-04 的号码校验：只接受数字形态，不做隐式清洗。 */
  phoneNumber: sPhoneNumber(),
});

export type SavedContactInput = Infer<typeof SAVED_CONTACT_INPUT_SCHEMA>;

export interface SavedContact {
  readonly id: string;
  readonly kind: SavedContactKind;
  readonly label: string;
  readonly phoneNumber: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export function parseSavedContactInput(input: unknown): ParseResult<SavedContactInput> {
  return parseWithPrivacyScan(SAVED_CONTACT_INPUT_SCHEMA, input);
}

// ---------------------------------------------------------------------------
// Reminder — 账单 / 连接 / 证件到期（PRD §13、§28）
// ---------------------------------------------------------------------------

export const REMINDER_KINDS = ['RENT', 'INTERNET', 'SIM_DATA', 'DOCUMENT_EXPIRY', 'OTHER'] as const;

export type ReminderKind = (typeof REMINDER_KINDS)[number];

export const REMINDER_KIND_SCHEMA = sEnum(REMINDER_KINDS);

/**
 * 证件类别 —— 只存类别，不存证件号、扫描件或签发机构凭据（PRD §28）。
 * 值是封闭枚举，避免自由文本从这里进来。
 */
export const DOCUMENT_TYPES = ['PASSPORT', 'VISA_OR_STAY', 'OTHER'] as const;

export type DocumentType = (typeof DOCUMENT_TYPES)[number];

export const DOCUMENT_TYPE_SCHEMA = sEnum(DOCUMENT_TYPES);

export const REMINDER_STATUSES = ['OPEN', 'COMPLETED', 'CANCELLED'] as const;

export type ReminderStatus = (typeof REMINDER_STATUSES)[number];

export const REMINDER_STATUS_SCHEMA = sEnum(REMINDER_STATUSES);

const REMINDER_INPUT_SCHEMA = sObject({
  id: sOptional(RECORD_ID_SCHEMA),
  kind: REMINDER_KIND_SCHEMA,
  /** 用户自己的说明（可选）。是用户数据，不是 UI 文案。 */
  label: sOptional(sString({ maxLength: 128 })),
  documentType: sNullable(DOCUMENT_TYPE_SCHEMA),
  dueAt: sDateLike(),
});

export type ReminderInput = Infer<typeof REMINDER_INPUT_SCHEMA>;

export interface Reminder {
  readonly id: string;
  readonly kind: ReminderKind;
  readonly label: string | null;
  /** 仅 DOCUMENT_EXPIRY 非空（见 reminderInvariantIssues）。 */
  readonly documentType: DocumentType | null;
  readonly dueAt: Date;
  readonly status: ReminderStatus;
  readonly completedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/**
 * 提醒的跨字段不变量（确定性检查，返回全部问题，不抛异常）：
 *   - DOCUMENT_EXPIRY 必须给出证件类别，其余类别必须为空 ——
 *     与 P1-03 的阻塞理由同一立场：字段的「有值」必须由状态解释，
 *     不允许留一个语义不明的残值；
 *   - dueAt 的日历合法性由 sDateLike 在形状层拦下（输入与行两个方向共用）。
 */
export function reminderInvariantIssues(input: {
  readonly kind: ReminderKind;
  readonly documentType: DocumentType | null;
}): readonly string[] {
  const issues: string[] = [];
  if (input.kind === 'DOCUMENT_EXPIRY' && input.documentType === null) {
    issues.push('DOCUMENT_EXPIRY 提醒必须给出证件类别（documentType）');
  }
  if (input.kind !== 'DOCUMENT_EXPIRY' && input.documentType !== null) {
    issues.push(`证件类别只能随 DOCUMENT_EXPIRY 携带；当前类别为 ${input.kind}`);
  }
  return issues;
}

/** 边界入口：隐私红线 → 形状 → 跨字段不变量。 */
export function parseReminderInput(input: unknown): ParseResult<ReminderInput> {
  const shape = parseWithPrivacyScan(REMINDER_INPUT_SCHEMA, input);
  if (!shape.ok) return shape;
  const issues = reminderInvariantIssues({
    kind: shape.value.kind,
    documentType: shape.value.documentType,
  });
  return issues.length > 0 ? parseFail(...issues) : shape;
}

// ---------------------------------------------------------------------------
// TaskCorrection — 用户纠错（PRD §22）
// ---------------------------------------------------------------------------

/** PRD §22 的 reason 枚举。 */
export const CORRECTION_REASONS = [
  'STALE',
  'WRONG_PLACE',
  'TRANSLATION',
  'NOT_APPLICABLE',
  'INCOMPLETE',
  'OTHER',
] as const;

export type CorrectionReason = (typeof CORRECTION_REASONS)[number];

export const CORRECTION_REASON_SCHEMA = sEnum(CORRECTION_REASONS);

/** 复核状态与 core 的纠错队列（T-106）同一词汇：结论落地后不可原地改写。 */
export const CORRECTION_STATUSES = ['PENDING', 'CONFIRMED', 'DISMISSED'] as const;

export type TaskCorrectionStatus = (typeof CORRECTION_STATUSES)[number];

export const CORRECTION_STATUS_SCHEMA = sEnum(CORRECTION_STATUSES);

/** 备注长度上限与 core T-106 的 CORRECTION_NOTE_MAX_LENGTH 一致：超长拒收，不截断。 */
export const CORRECTION_NOTE_MAX_LENGTH = 200;

const CORRECTION_INPUT_SCHEMA = sObject({
  id: sOptional(RECORD_ID_SCHEMA),
  /** 纠错针对的任务包（= PRD §22 的 taskRunId）。 */
  packId: RECORD_ID_SCHEMA,
  stepId: sOptional(RECORD_ID_SCHEMA),
  reason: CORRECTION_REASON_SCHEMA,
  /** 自由文本备注：永不公开展示（沿 core T-106 的立场），入口过隐私扫描 + 长度上限。 */
  note: sOptional(sString({ maxLength: CORRECTION_NOTE_MAX_LENGTH })),
});

export type TaskCorrectionInput = Infer<typeof CORRECTION_INPUT_SCHEMA>;

export interface TaskCorrection {
  readonly id: string;
  readonly packId: string;
  readonly stepId: string | null;
  readonly reason: CorrectionReason;
  readonly note: string | null;
  readonly status: TaskCorrectionStatus;
  readonly createdAt: Date;
  readonly resolvedAt: Date | null;
}

export function parseTaskCorrectionInput(input: unknown): ParseResult<TaskCorrectionInput> {
  return parseWithPrivacyScan(CORRECTION_INPUT_SCHEMA, input);
}

// ---------------------------------------------------------------------------
// HelpRequest — 人工协助交接（PRD §23）
// ---------------------------------------------------------------------------

export const HELP_REQUEST_STATUSES = ['OPEN', 'IN_PROGRESS', 'CLOSED'] as const;

export type HelpRequestStatus = (typeof HELP_REQUEST_STATUSES)[number];

export const HELP_REQUEST_STATUS_SCHEMA = sEnum(HELP_REQUEST_STATUSES);

/** 摘要长度上限与 P1-04 的 NEED_HELP 载荷（summary，1000）一致，同一入口语义。 */
export const HELP_SUMMARY_MAX_LENGTH = 1000;

const HELP_REQUEST_INPUT_SCHEMA = sObject({
  id: sOptional(RECORD_ID_SCHEMA),
  /** 关联的任务包/步骤可选 —— 用户在任务之外也可以直接求助。 */
  packId: sOptional(RECORD_ID_SCHEMA),
  stepId: sOptional(RECORD_ID_SCHEMA),
  /** 用户用自己的话说的问题。 */
  summary: sString({ maxLength: HELP_SUMMARY_MAX_LENGTH }),
  location: sNullable(LOCATION_REF_SCHEMA),
  preferredLanguage: sOptional(SUPPORTED_LANGUAGE_SCHEMA),
});

export type HelpRequestInput = Infer<typeof HELP_REQUEST_INPUT_SCHEMA>;

export interface HelpRequest {
  readonly id: string;
  readonly packId: string | null;
  readonly stepId: string | null;
  readonly summary: string;
  readonly location: LocationRef | null;
  readonly preferredLanguage: SupportedLanguage | null;
  readonly status: HelpRequestStatus;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly resolvedAt: Date | null;
}

/**
 * 边界入口：隐私红线 → 形状 → 跨字段不变量。
 * stepId 必须依附 packId（没有包的步骤引用无法回指任何东西）。
 */
export function parseHelpRequestInput(input: unknown): ParseResult<HelpRequestInput> {
  const shape = parseWithPrivacyScan(HELP_REQUEST_INPUT_SCHEMA, input);
  if (!shape.ok) return shape;
  if (shape.value.stepId !== undefined && shape.value.packId === undefined) {
    return parseFail('给出 stepId 时必须同时给出 packId');
  }
  return shape;
}

// ---------------------------------------------------------------------------
// TaskEvidenceRef — 证据引用的持久化形状（P1-04 的 EvidenceRef，不复制证据内容）
// ---------------------------------------------------------------------------

/**
 * 写入一批证据引用：复用冻结的 EVIDENCE_REF_LIST_SCHEMA（上限 24 条）。
 * 只存「指向证据的引用 + 观测/过期时刻」，证据本体仍在 core 的存档与卡片里。
 */
export function parseEvidenceRefList(input: unknown): ParseResult<readonly EvidenceRef[]> {
  return parseWithPrivacyScan(EVIDENCE_REF_LIST_SCHEMA, input);
}
