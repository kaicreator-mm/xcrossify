/**
 * YISHU 消费方契约 —— 冻结 EXT-YISHU 中本项目实际消费的最小子集。
 *
 * 这是 xcrossify 侧的 consumer-owned contract（L2 A4）：
 *   - 只声明本项目真正调用的端点与字段，不复制 YISHU 内部模型；
 *   - 契约版本号随字段语义变更递增，消费方启动/首次调用时做版本与能力检查；
 *   - 线上形状（pascal/camel、语言标签、错误码）在这里被翻译成本项目的语义，
 *     YISHU 的 wire 形状不进入 packages/translate、packages/lexicon、apps/api。
 *
 * 权威需求：docs/v0.2.0/EXTERNAL_SYSTEM_REQUIREMENTS.md §3（YS-01 … YS-06）。
 * YISHU 拥有翻译执行、语言处理、模型路由与翻译质量机制；
 * xcrossify 只拥有任务场景、受保护值、任务侧校验与呈现。
 */

import type { Lang, ProtectedType, ProtectedValueType, Tone } from './contract.js';

/** 消费方契约版本。字段语义变更时必须递增。 */
export const YISHU_CONTRACT_VERSION = '2026-09-01' as const;

/** EXT-YISHU 的语言标签。注意 zh 在本项目内部记作 'zh'，线上一律 'zh-CN'。 */
export type YishuLang = 'zh-CN' | 'en' | 'my';

/** 能力发现端点返回的翻译方向。 */
export interface YishuLanguagePair {
  readonly sourceLang: YishuLang;
  readonly targetLang: YishuLang;
}

/** YS-02：受保护值随请求下发，YISHU 用等价占位符协议保护。 */
export interface YishuProtectedValue {
  readonly id: string;
  readonly value: string;
  readonly type: ProtectedType;
}

export interface YishuTranslateContext {
  readonly domain?: string;
  readonly taskType?: string;
  readonly audience?: string;
}

/** YS-02：上下文翻译请求。 */
export interface YishuTranslateRequest {
  readonly text: string;
  readonly sourceLang: YishuLang;
  readonly targetLang: YishuLang;

  readonly sceneId?: string;
  readonly tone?: Tone;

  readonly context?: YishuTranslateContext;

  readonly protectedValues?: readonly YishuProtectedValue[];

  /** 本项目侧请求 ID。成功路径的关联键（失败路径用 correlationId）。 */
  readonly clientRef: string;
}

/** YS-03：完整性元数据。注意字段名与本项目内部命名不同，映射见 client.ts。 */
export interface YishuValidation {
  readonly protectedValuesIntact: boolean;
  readonly numbersIntact: boolean;
}

export interface YishuSegment {
  readonly source: string;
  readonly target: string;
  /** 提供方的分段来源标签；本项目只做保守映射，不据此提升可信度。 */
  readonly origin?: string;
  /**
   * 可选溯源扩展：分段来自哪条术语/句式、保护了哪类值。
   * EXT-YISHU YS-03 的最小字段只有 source/target/origin；
   * xcrossify 的逐段可信度标注（VERIFIED / LOCKED）需要这两项才能显示来源，
   * 因此这里声明为可选扩展 —— 缺失时消费方不做推断（见 client.ts）。
   */
  readonly termId?: string;
  readonly patternId?: string;
  readonly protectedType?: string;
}

/** YS-03：翻译响应。text 与 segments 至少有一个。 */
export interface YishuTranslateResponse {
  readonly requestId: string;
  readonly clientRef: string;

  readonly text?: string;
  readonly segments?: readonly YishuSegment[];

  readonly validation: YishuValidation;

  readonly reviewRequired: boolean;
  readonly reviewReason?: string;

  readonly providerVersion?: string;
}

/** YS-04：场景/能力发现。 */
export interface YishuCapabilities {
  readonly contractVersion: string;
  readonly supportedPairs: readonly YishuLanguagePair[];
  readonly tones: readonly Tone[];
  /** 缺失表示提供方未公开场景发现能力 —— 消费方不得据此推断场景为空集。 */
  readonly scenes?: readonly YishuSceneDescriptor[];
  /** 是否支持未命中聚合查询。缺失即视为不支持。 */
  readonly missStats?: boolean;
  readonly providerVersion?: string;
}

/** 场景主数据归 YISHU；本项目只读，不落副本（避免双主库）。 */
export interface YishuSceneDescriptor {
  readonly id: string;
  readonly nameZh: string;
  readonly domain: string;
  readonly defaultTone: Tone;
  readonly honorificLevel: string;
  readonly riskLevel: string;
  readonly status: string;
  readonly version: number;
  readonly termScope?: readonly string[];
  readonly patternScope?: readonly string[];
  readonly protectedTypes?: readonly ProtectedType[];
  readonly forbiddenTopics?: readonly string[];
}

/** YS-06：提供方错误码。 */
export const YISHU_ERROR_CODES = [
  'UNSUPPORTED_LANGUAGE_PAIR',
  'UNKNOWN_SCENE',
  'INVALID_REQUEST',
  'INTEGRITY_FAILURE',
  'REVIEW_REQUIRED',
  'RATE_LIMITED',
  'UNAVAILABLE',
  'CONTRACT_VERSION_UNSUPPORTED',
  'AMBIGUOUS',
  'TIMEOUT',
  'NOT_FOUND',
] as const;

export type YishuErrorCode = (typeof YISHU_ERROR_CODES)[number];

/** 提供方错误码白名单判断。未知码不猜测语义，按 CONTRACT_MISMATCH 处理。 */
export function isYishuErrorCode(value: string): value is YishuErrorCode {
  return (YISHU_ERROR_CODES as readonly string[]).includes(value);
}

export interface YishuErrorBody {
  readonly code: YishuErrorCode;
  readonly message?: string;
  readonly correlationId?: string;
  readonly retryable?: boolean;
}

// ---------------------------------------------------------------------------
// 语言标签映射 —— 单点，未知标签一律失败而不是静默回退
// ---------------------------------------------------------------------------

const TO_WIRE_LANG: Record<Lang, YishuLang> = { zh: 'zh-CN', my: 'my', en: 'en' };

const FROM_WIRE_LANG: Record<YishuLang, Lang> = { 'zh-CN': 'zh', my: 'my', en: 'en' };

export function toWireLang(lang: Lang): YishuLang {
  return TO_WIRE_LANG[lang];
}

/** 线上语言标签的类型收窄（不做断言：未知标签由调用方判空处理）。 */
export function isWireLang(lang: string): lang is YishuLang {
  return lang in FROM_WIRE_LANG;
}

export function fromWireLang(lang: string): Lang | null {
  return isWireLang(lang) ? FROM_WIRE_LANG[lang] : null;
}

/** YS-02 允许的受保护值类型集合（含 ADDRESS，比内部 ProtectedType 多一项）。 */
export function isProtectedValueType(value: string): value is ProtectedValueType {
  return PROTECTED_VALUE_TYPES.includes(value as ProtectedValueType);
}

export const PROTECTED_VALUE_TYPES: readonly ProtectedValueType[] = [
  'NUMBER',
  'UNIT',
  'CURRENCY',
  'DATE',
  'PERCENTAGE',
  'STANDARD_CODE',
  'PROPER_NOUN',
  'CONTACT',
  'ADDRESS',
];

// ---------------------------------------------------------------------------
// 运行时形状解析 —— 不用 TS 断言做运行时校验（AGENTS §7）
// ---------------------------------------------------------------------------

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readString(source: Record<string, unknown>, key: string): string | null {
  const value = source[key];
  return typeof value === 'string' ? value : null;
}

export function readBoolean(source: Record<string, unknown>, key: string): boolean | null {
  const value = source[key];
  return typeof value === 'boolean' ? value : null;
}

export function readNumber(source: Record<string, unknown>, key: string): number | null {
  const value = source[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function readArray(source: Record<string, unknown>, key: string): readonly unknown[] | null {
  const value = source[key];
  return Array.isArray(value) ? value : null;
}

export function readStringArray(
  source: Record<string, unknown>,
  key: string,
): readonly string[] | null {
  const value = source[key];
  if (!Array.isArray(value)) return null;
  return value.every((item): item is string => typeof item === 'string') ? value : null;
}
