/**
 * UserContext 持久化 DTO —— 存储边界上的稳定形状（L3 P1-02：Typed model + DTO）。
 *
 * 日期一律 ISO 8601 字符串，可空字段显式 null：
 * P1-06/07 的 Prisma 映射与 HTTP 边界共用同一形状，避免两处各自解释 Date。
 * DTO 不是第二套语义 —— 校验仍走 parseUserContext（唯一入口）。
 */

import {
  type Infer,
  type ParseResult,
  parseFail,
  sArray,
  sNullable,
  sObject,
  sOptional,
  sString,
} from '../validators/schema.js';
import { prohibitedFieldIssues, scanProhibitedFields } from '../validators/sensitive.js';
import type { LocationRef } from './location-ref.js';
import { parseUserContext, type UserContext } from './user-context.js';

const LOCATION_REF_DTO_SCHEMA = sObject({
  provider: sString({ maxLength: 64 }),
  id: sString({ maxLength: 256 }),
  label: sOptional(sString({ maxLength: 256 })),
});

export const USER_CONTEXT_DTO_SCHEMA = sObject({
  preferredLanguage: sString({ maxLength: 16 }),
  nationality: sNullable(sString({ maxLength: 2 })),
  arrivalDate: sNullable(sString({ maxLength: 64 })),
  locations: sObject({
    current: sNullable(LOCATION_REF_DTO_SCHEMA),
    home: sNullable(LOCATION_REF_DTO_SCHEMA),
    office: sNullable(LOCATION_REF_DTO_SCHEMA),
  }),
  sim: sObject({
    state: sString({ maxLength: 32 }),
    providerLabel: sOptional(sString({ maxLength: 64 })),
  }),
  payment: sObject({
    state: sString({ maxLength: 32 }),
    availableMethods: sArray(sString({ maxLength: 32 })),
  }),
});

export type UserContextDto = Infer<typeof USER_CONTEXT_DTO_SCHEMA>;

type LocationRefDto = Infer<typeof LOCATION_REF_DTO_SCHEMA>;

function toLocationRefDto(ref: LocationRef | null): LocationRefDto | null {
  if (ref === null) return null;
  return { provider: ref.provider, id: ref.id, label: ref.label };
}

/** 域模型 → DTO（落库 / JSON 出参）。 */
export function toUserContextDto(context: UserContext): UserContextDto {
  return {
    preferredLanguage: context.preferredLanguage,
    nationality: context.nationality,
    arrivalDate: context.arrivalDate === null ? null : context.arrivalDate.toISOString(),
    locations: {
      current: toLocationRefDto(context.locations.current),
      home: toLocationRefDto(context.locations.home),
      office: toLocationRefDto(context.locations.office),
    },
    sim: { state: context.sim.state, providerLabel: context.sim.providerLabel },
    payment: { state: context.payment.state, availableMethods: [...context.payment.availableMethods] },
  };
}

/**
 * DTO → 域模型。顺序不可换：
 *   1. 隐私红线扫描（必须在 DTO 形状校验之前 —— sObject 会剥除未声明键，
 *      先校验形状会把 password / otp 这类字段静默吞掉，上游反而以为存下了）；
 *   2. DTO 形状校验；
 *   3. parseUserContext（域校验，含第二次扫描，纵深防御）。
 * 存储里被外部写入的脏数据也在同一入口被确定性拒绝。
 */
export function parseUserContextDto(input: unknown): ParseResult<UserContext> {
  const issues = prohibitedFieldIssues(scanProhibitedFields(input));
  if (issues.length > 0) return parseFail(...issues);
  const shape = USER_CONTEXT_DTO_SCHEMA.parse(input);
  if (!shape.ok) return shape;
  return parseUserContext(shape.value);
}
