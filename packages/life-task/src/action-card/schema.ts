/**
 * Action Card 载荷契约 — P1-04。
 *
 * 语言中性动作原语：COPY / TRANSLATE / OPEN_URL / OPEN_MAP / CALL / SAVE /
 * MARK_COMPLETE / NEED_HELP。每个原语只声明「做什么」与「对什么做」，
 * 不含任何面向用户的文案（文案是 labelKey + warning messageKey，UI 词典负责翻译）。
 *
 * 平台自身不执行外部动作的语义边界：
 *   - TRANSLATE 只表达翻译意图，执行在 YISHU（P2-02/P3-05），平台不调模型；
 *   - CALL / OPEN_URL / OPEN_MAP 是交接（handoff），不是代理登录或表单自动化；
 *   - SAVE 只允许保存地点引用与联系人标签 + 号码，不接受任何凭据类字段。
 */

import { LOCATION_REF_SCHEMA, type LocationRef } from '../context/location-ref.js';
import { SUPPORTED_LANGUAGE_SCHEMA } from '../context/language.js';
import { EVIDENCE_REF_LIST_SCHEMA } from '../evidence/ref.js';
import {
  type Infer,
  type ParseResult,
  type Schema,
  parseFail,
  sBoolean,
  sDateLike,
  sEnum,
  sObject,
  sOptional,
  sPattern,
  sString,
} from '../validators/schema.js';

export const ACTION_KINDS = [
  'COPY',
  'TRANSLATE',
  'OPEN_URL',
  'OPEN_MAP',
  'CALL',
  'SAVE',
  'MARK_COMPLETE',
  'NEED_HELP',
] as const;

export type ActionKind = (typeof ACTION_KINDS)[number];

/** 具名 schema 常量（见下方 KIND_SCHEMA 的说明：避免上下文类型放宽字面量）。 */
export const ACTION_KIND_SCHEMA = sEnum(ACTION_KINDS);

/**
 * 安全 URL：只允许 http/https，且不得内嵌凭据。
 * javascript: / data: / file: 等协议一律确定性拒绝（P1-04 Failure handling）。
 */
export function sSafeUrl(): Schema<string> {
  const inner = sString({ maxLength: 2048 });
  return {
    parse(input) {
      const r = inner.parse(input);
      if (!r.ok) return r;
      let url: URL;
      try {
        url = new URL(r.value);
      } catch {
        return parseFail('必须是绝对 URL');
      }
      if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        return parseFail(`不允许的 URL 协议：${url.protocol}（只允许 http/https）`);
      }
      if (url.username !== '' || url.password !== '') {
        return parseFail('URL 不得内嵌凭据（user:password@）');
      }
      return { ok: true, value: r.value };
    },
  };
}

/** 电话号码：可带国家码与空格/括号/连字符，不接受字母（不做隐式清洗）。 */
const PHONE_RE = /^\+?[0-9][0-9 ()\-]{4,25}$/;

/** 位数范围按 E.164 上限收敛：数字位数不足/超长都确定性拒绝。 */
const PHONE_MIN_DIGITS = 6;
const PHONE_MAX_DIGITS = 15;

export function sPhoneNumber(): Schema<string> {
  const inner = sPattern(PHONE_RE, '电话号码只能是数字（可带国家码 + 与空格/连字符）', { maxLength: 32 });
  return {
    parse(input) {
      const parsed = inner.parse(input);
      if (!parsed.ok) return parsed;
      const digits = parsed.value.replace(/[^0-9]/g, '');
      if (digits.length < PHONE_MIN_DIGITS || digits.length > PHONE_MAX_DIGITS) {
        return parseFail(
          `电话号码数字位数必须在 ${PHONE_MIN_DIGITS} 到 ${PHONE_MAX_DIGITS} 之间（当前 ${digits.length}）`,
        );
      }
      return parsed;
    },
  };
}

// ---------------------------------------------------------------------------
// SAVE 目标
// ---------------------------------------------------------------------------

export interface SavedPlaceTarget {
  readonly kind: 'PLACE';
  readonly location: LocationRef;
  readonly label?: string;
}

export interface SavedContactTarget {
  readonly kind: 'CONTACT';
  readonly label: string;
  readonly phoneNumber: string;
}

export type SaveTarget = SavedPlaceTarget | SavedContactTarget;

/**
 * 具名 kind schema 常量。
 * sObject 的类型参数约束会给参数提供上下文类型，把内联 sEnum(['COPY']) 的字面量
 * 推断放宽成 string（进而毁掉 ActionPayload 的可辨识联合）；先具名再用标识符传入，
 * 推断保持字面量。apps/api/src/schemas.ts 是同一处理。
 */
const KIND_SCHEMA = {
  COPY: sEnum(['COPY']),
  TRANSLATE: sEnum(['TRANSLATE']),
  OPEN_URL: sEnum(['OPEN_URL']),
  OPEN_MAP: sEnum(['OPEN_MAP']),
  CALL: sEnum(['CALL']),
  SAVE: sEnum(['SAVE']),
  MARK_COMPLETE: sEnum(['MARK_COMPLETE']),
  NEED_HELP: sEnum(['NEED_HELP']),
  PLACE: sEnum(['PLACE']),
  CONTACT: sEnum(['CONTACT']),
};

const SAVE_TARGET_KIND_SCHEMA = sEnum(['PLACE', 'CONTACT']);

const SAVED_PLACE_SCHEMA = sObject({
  kind: KIND_SCHEMA.PLACE,
  location: LOCATION_REF_SCHEMA,
  label: sOptional(sString({ maxLength: 128 })),
});

const SAVED_CONTACT_SCHEMA = sObject({
  kind: KIND_SCHEMA.CONTACT,
  label: sString({ maxLength: 128 }),
  phoneNumber: sPhoneNumber(),
});

export function parseSaveTarget(input: unknown): ParseResult<SaveTarget> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return parseFail('SAVE 目标必须是 JSON 对象');
  }
  const kind = SAVE_TARGET_KIND_SCHEMA.parse((input as Record<string, unknown>)['kind']);
  if (!kind.ok) return { ok: false, issues: kind.issues.map((issue) => `kind: ${issue}`) };
  return kind.value === 'PLACE' ? SAVED_PLACE_SCHEMA.parse(input) : SAVED_CONTACT_SCHEMA.parse(input);
}

// ---------------------------------------------------------------------------
// 载荷（每个 kind 一个 schema，类型由 Infer 推导 —— L3 Pattern A）
// ---------------------------------------------------------------------------

const COPY_SCHEMA = sObject({
  kind: KIND_SCHEMA.COPY,
  /** 要交给用户复制到别处的文本（数据不是 UI 文案）。 */
  text: sString({ maxLength: 4000 }),
});

const TRANSLATE_SCHEMA = sObject({
  kind: KIND_SCHEMA.TRANSLATE,
  sourceText: sString({ maxLength: 4000 }),
  targetLanguage: SUPPORTED_LANGUAGE_SCHEMA,
  sourceLanguage: sOptional(SUPPORTED_LANGUAGE_SCHEMA),
});

const OPEN_URL_SCHEMA = sObject({
  kind: KIND_SCHEMA.OPEN_URL,
  url: sSafeUrl(),
});

const OPEN_MAP_SCHEMA = sObject({
  kind: KIND_SCHEMA.OPEN_MAP,
  location: LOCATION_REF_SCHEMA,
});

const CALL_SCHEMA = sObject({
  kind: KIND_SCHEMA.CALL,
  phoneNumber: sPhoneNumber(),
  label: sOptional(sString({ maxLength: 128 })),
});

const SaveTargetSchema: Schema<SaveTarget> = { parse: parseSaveTarget };

const ActionPayloadSchema: Schema<ActionPayload> = { parse: parseActionPayload };

const SAVE_SCHEMA = sObject({
  kind: KIND_SCHEMA.SAVE,
  target: SaveTargetSchema,
});

const MARK_COMPLETE_SCHEMA = sObject({
  kind: KIND_SCHEMA.MARK_COMPLETE,
  stepId: sString({ maxLength: 128 }),
});

const NEED_HELP_SCHEMA = sObject({
  kind: KIND_SCHEMA.NEED_HELP,
  /** 用户用自己的话说的问题（人工协助用，P6-02 会做敏感字段拒绝）。 */
  summary: sString({ maxLength: 1000 }),
  location: sOptional(LOCATION_REF_SCHEMA),
});

export const ACTION_PAYLOAD_SCHEMAS = {
  COPY: COPY_SCHEMA,
  TRANSLATE: TRANSLATE_SCHEMA,
  OPEN_URL: OPEN_URL_SCHEMA,
  OPEN_MAP: OPEN_MAP_SCHEMA,
  CALL: CALL_SCHEMA,
  SAVE: SAVE_SCHEMA,
  MARK_COMPLETE: MARK_COMPLETE_SCHEMA,
  NEED_HELP: NEED_HELP_SCHEMA,
} as const satisfies Record<ActionKind, { parse(input: unknown): ParseResult<unknown> }>;

export type ActionPayload = {
  [K in keyof typeof ACTION_PAYLOAD_SCHEMAS]: Infer<(typeof ACTION_PAYLOAD_SCHEMAS)[K]>;
}[keyof typeof ACTION_PAYLOAD_SCHEMAS];

/** 逐 kind 分派的载荷校验（显式 switch，无断言、无泛型魔法）。 */
export function parseActionPayload(input: unknown): ParseResult<ActionPayload> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return parseFail('动作载荷必须是 JSON 对象');
  }
  const kind = ACTION_KIND_SCHEMA.parse((input as Record<string, unknown>)['kind']);
  if (!kind.ok) return { ok: false, issues: kind.issues.map((issue) => `kind: ${issue}`) };
  switch (kind.value) {
    case 'COPY':
      return COPY_SCHEMA.parse(input);
    case 'TRANSLATE':
      return TRANSLATE_SCHEMA.parse(input);
    case 'OPEN_URL':
      return OPEN_URL_SCHEMA.parse(input);
    case 'OPEN_MAP':
      return OPEN_MAP_SCHEMA.parse(input);
    case 'CALL':
      return CALL_SCHEMA.parse(input);
    case 'SAVE':
      return SAVE_SCHEMA.parse(input);
    case 'MARK_COMPLETE':
      return MARK_COMPLETE_SCHEMA.parse(input);
    case 'NEED_HELP':
      return NEED_HELP_SCHEMA.parse(input);
  }
}

// ---------------------------------------------------------------------------
// 任务卡（草稿 = 落库形状；warnings 由 card.ts 在创建时派生）
// ---------------------------------------------------------------------------

export const ACTION_CARD_DRAFT_SCHEMA = sObject({
  id: sString({ maxLength: 128 }),
  taskPackId: sString({ maxLength: 128 }),
  stepId: sString({ maxLength: 128 }),
  /** 语言中性 UI key（如 'action.copy.address'）。 */
  labelKey: sString({ maxLength: 128 }),
  action: ActionPayloadSchema,
  evidence: EVIDENCE_REF_LIST_SCHEMA,
  /** true = 该卡必须带证据才允许当作「当前建议」呈现。 */
  requiresEvidence: sBoolean(),
  createdAt: sDateLike(),
});

export type ActionCardDraft = Infer<typeof ACTION_CARD_DRAFT_SCHEMA>;

/** 卡片是否依赖外部系统执行（平台只做交接，不代执行）。 */
export function requiresExternalExecution(kind: ActionKind): boolean {
  return kind === 'TRANSLATE';
}

/** 载荷里是否含明文 http URL（应提示不安全）。 */
export function hasInsecureUrl(payload: ActionPayload): boolean {
  return payload.kind === 'OPEN_URL' && payload.url.startsWith('http:');
}
