/**
 * 调用方请求的运行时 schema（L3 Pattern A）。
 *
 * 请求类型由 schema 推导（Infer），不另写平行 interface —— 否则
 * 「调用方传了什么」与「我们校验了什么」必然漂移。
 * 语义型约束（near 至少要有一个定位字段、categories 不得为空）schema 表达不了，
 * 由同文件的 parse* 函数在 schema 通过后再判一次，失败一律 INVALID_REQUEST。
 *
 * 这里只做 xcrossify 自己输入的结构/形态校验；位置语义（哪个 township、
 * 哪个 POI）属于 City Location Platform，本地不解析、不归一化。
 */

import {
  sArray,
  sEnum,
  sNumber,
  sObject,
  sOptional,
  sString,
  type Infer,
  type ParseResult,
} from './schema.js';

// ---------------------------------------------------------------------------
// 词表
// ---------------------------------------------------------------------------

/** EXT-CLP 语言集。provider 实际支持哪些由 capability handshake 决定。 */
export const SUPPORTED_LOCALES = ['zh-CN', 'en', 'my'] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];
export const LocaleSchema = sEnum(SUPPORTED_LOCALES);

/** 归一化后的坐标。范围校验在运行时完成，越界即拒。 */
export const CoordinatesSchema = sObject({
  lat: sNumber({ min: -90, max: 90 }),
  lng: sNumber({ min: -180, max: 180 }),
});
export type Coordinates = Infer<typeof CoordinatesSchema>;

/**
 * 定位锚点。CLP-01/CLP-03 允许按 locationId 或按坐标。
 * locationId 进 URL 路径（detail），故形态上不得含路径/查询分隔符 ——
 * 这是消费方的注入防护，不是对 provider id 格式的断言。
 */
export const ID_SEGMENT_PATTERN = /^[^\s/?#\\]+$/;
export const LocationIdSchema = sString({
  maxLength: 128,
  pattern: ID_SEGMENT_PATTERN,
  patternHint: '不得包含空白或路径分隔符 / ? # \\',
});

export const NearSchema = sObject({
  locationId: sOptional(LocationIdSchema),
  lat: sOptional(sNumber({ min: -90, max: 90 })),
  lng: sOptional(sNumber({ min: -180, max: 180 })),
});

// ---------------------------------------------------------------------------
// 请求
// ---------------------------------------------------------------------------

export const ResolveRequestSchema = sObject({
  query: sString({ maxLength: 512 }),
  locale: LocaleSchema,
  near: sOptional(NearSchema),
  adminHint: sOptional(sString({ maxLength: 128 })),
  limit: sOptional(sNumber({ min: 1, integer: true })),
});
export type ResolveLocationRequest = Infer<typeof ResolveRequestSchema>;

export const NearbyRequestSchema = sObject({
  center: NearSchema,
  categories: sArray(sString({ maxLength: 128 })),
  radiusMeters: sOptional(sNumber({ min: 1 })),
  locale: LocaleSchema,
  limit: sOptional(sNumber({ min: 1, integer: true })),
});
export type NearbyRequest = Infer<typeof NearbyRequestSchema>;

export const LocationDetailRequestSchema = sObject({
  locationId: LocationIdSchema,
  locale: LocaleSchema,
});
export type LocationDetailRequest = Infer<typeof LocationDetailRequestSchema>;

// ---------------------------------------------------------------------------
// schema 之上的语义约束
// ---------------------------------------------------------------------------

type NearInput = Infer<typeof NearSchema>;

/** 锚点必须可定位：给了 locationId，或给了成对的 lat/lng；不许「只给一半」。 */
function refineCenter(label: string, near: NearInput): string[] {
  const issues: string[] = [];
  const hasId = near.locationId !== undefined;
  const hasLat = near.lat !== undefined;
  const hasLng = near.lng !== undefined;
  if (!hasId && !hasLat && !hasLng) {
    issues.push(`${label}: 必须提供 locationId 或 lat/lng`);
  }
  if (hasLat !== hasLng) {
    issues.push(`${label}: lat 与 lng 必须成对出现`);
  }
  return issues;
}

export function parseResolveRequest(input: unknown): ParseResult<ResolveLocationRequest> {
  const parsed = ResolveRequestSchema.parse(input);
  if (!parsed.ok) return parsed;
  const issues = parsed.value.near === undefined ? [] : refineCenter('near', parsed.value.near);
  return issues.length > 0 ? { ok: false, issues } : parsed;
}

export function parseNearbyRequest(input: unknown): ParseResult<NearbyRequest> {
  const parsed = NearbyRequestSchema.parse(input);
  if (!parsed.ok) return parsed;
  const issues = refineCenter('center', parsed.value.center);
  if (parsed.value.categories.length === 0) {
    issues.push('categories: 至少要有一个类目');
  }
  return issues.length > 0 ? { ok: false, issues } : parsed;
}

export function parseLocationDetailRequest(input: unknown): ParseResult<LocationDetailRequest> {
  return LocationDetailRequestSchema.parse(input);
}
