/**
 * 运行时形状解析 —— 线上一律是 unknown，解析失败即 CONTRACT_MISMATCH。
 *
 * AGENTS §7：不用 TS 断言做运行时校验。所以这里逐字段读，
 * 缺必需字段或类型不对就是契约不匹配，而不是「读成 undefined 继续跑」。
 *
 * 保守默认（只用于非门禁的描述维度，绝不放大权限）：
 *   - 未知 riskLevel → HIGH（进人工复核，不直接交付）；
 *   - 未知 status → DRAFT（不进入对外界面）；
 *   - 未知 honorificLevel → PEER；
 *   - 未知 domain → DAILY（不改变过滤结果的可见性语义）。
 * riskLevel / status 的默认值只会让系统更保守，不会更激进。
 */

import type { RiskLevel, Scene, SceneDomain, Tone } from './contract.js';
import { normalizeProviderFailure, type ProviderFailureError } from './errors.js';
import {
  readArray,
  readBoolean,
  readNumber,
  readString,
  readStringArray,
  isRecord,
  isWireLang,
  PROTECTED_VALUE_TYPES,
  type YishuCapabilities,
  type YishuLanguagePair,
  type YishuSegment,
  type YishuTranslateResponse,
} from './yishu-contract.js';

export interface ParseContext {
  readonly correlationId: string;
  readonly attempts: number;
  readonly httpStatus?: number;
}

/**
 * 解析后的能力视图：scenes 已经从线上描述符映射成本项目内部 Scene。
 * `scenes === undefined` 表示提供方未公开该能力（≠ 空集合）。
 */
export interface YishuResolvedCapabilities extends Omit<YishuCapabilities, 'scenes'> {
  readonly scenes?: readonly Scene[];
}

function contractMismatch(ctx: ParseContext, detail: string): ProviderFailureError {
  return normalizeProviderFailure({
    correlationId: ctx.correlationId,
    attempts: ctx.attempts,
    providerMessage: detail,
    ...(ctx.httpStatus !== undefined ? { httpStatus: ctx.httpStatus } : {}),
    providerCode: 'CONTRACT_MISMATCH',
  });
}

function requireString(raw: Record<string, unknown>, key: string, ctx: ParseContext): string {
  const value = readString(raw, key);
  if (value === null) throw contractMismatch(ctx, `响应缺少字符串字段 ${key}`);
  return value;
}

function requireBoolean(raw: Record<string, unknown>, key: string, ctx: ParseContext): boolean {
  const value = readBoolean(raw, key);
  if (value === null) throw contractMismatch(ctx, `响应缺少布尔字段 ${key}`);
  return value;
}

function parseTone(value: string, ctx: ParseContext): Tone {
  if (value === 'DIRECT' || value === 'FORMAL' || value === 'POLITE') return value;
  throw contractMismatch(ctx, `未知 tone：${value}`);
}

function parsePair(raw: unknown, ctx: ParseContext): YishuLanguagePair {
  if (!isRecord(raw)) throw contractMismatch(ctx, '语言方向条目不是对象');
  const source = requireString(raw, 'sourceLang', ctx);
  const target = requireString(raw, 'targetLang', ctx);
  if (!isWireLang(source) || !isWireLang(target)) {
    throw contractMismatch(ctx, `未知语言标签：${source} → ${target}`);
  }
  return { sourceLang: source, targetLang: target };
}

function parseScene(raw: unknown, ctx: ParseContext): Scene {
  if (!isRecord(raw)) throw contractMismatch(ctx, '场景条目不是对象');
  const id = requireString(raw, 'id', ctx);
  const riskRaw = readString(raw, 'riskLevel');
  const statusRaw = readString(raw, 'status');
  const domainRaw = readString(raw, 'domain');
  const version = readNumber(raw, 'version');
  if (version === null) throw contractMismatch(ctx, `场景 ${id} 缺少 version`);
  const toneRaw = requireString(raw, 'defaultTone', ctx);

  return {
    id,
    nameZh: readString(raw, 'nameZh') ?? id,
    domain: isSceneDomain(domainRaw) ? domainRaw : 'DAILY',
    termScope: readStringArray(raw, 'termScope') ?? [],
    patternScope: readStringArray(raw, 'patternScope') ?? [],
    defaultTone: parseTone(toneRaw, ctx),
    honorificLevel: parseHonorific(readString(raw, 'honorificLevel')),
    protectedTypes: parseProtectedTypes(readStringArray(raw, 'protectedTypes')),
    riskLevel: parseRisk(riskRaw),
    forbiddenTopics: readStringArray(raw, 'forbiddenTopics') ?? [],
    status: parseStatus(statusRaw),
    version,
  };
}

const SCENE_DOMAINS: readonly SceneDomain[] = [
  'BUSINESS_NEGOTIATION',
  'MARKET_INQUIRY',
  'CONTRACT',
  'LOGISTICS',
  'MEDICAL',
  'ADMIN',
  'DAILY',
  'EMERGENCY',
];

function isSceneDomain(value: string | null): value is SceneDomain {
  return value !== null && (SCENE_DOMAINS as readonly string[]).includes(value);
}

/** 未知风险等级按最高风险处理 —— 宁可转人工，不直接交付。 */
function parseRisk(value: string | null): RiskLevel {
  return value === 'LOW' || value === 'MEDIUM' ? value : 'HIGH';
}

/** 未知状态按草稿处理 —— 不进入对外界面。 */
function parseStatus(value: string | null): Scene['status'] {
  return value === 'ACTIVE' || value === 'DEPRECATED' ? value : 'DRAFT';
}

function parseHonorific(value: string | null): Scene['honorificLevel'] {
  return value === 'ELDER' || value === 'SUBORDINATE' || value === 'OFFICIAL' ? value : 'PEER';
}

function parseProtectedTypes(values: readonly string[] | null): Scene['protectedTypes'] {
  if (values === null) return [];
  return values.filter((v): v is Scene['protectedTypes'][number] =>
    (PROTECTED_VALUE_TYPES as readonly string[]).includes(v),
  );
}

export function parseCapabilities(raw: unknown, ctx: ParseContext): YishuResolvedCapabilities {
  if (!isRecord(raw)) throw contractMismatch(ctx, '能力发现响应不是对象');

  const contractVersion = requireString(raw, 'contractVersion', ctx);

  const pairsRaw = readArray(raw, 'supportedPairs');
  if (pairsRaw === null) throw contractMismatch(ctx, '能力发现响应缺少 supportedPairs');
  const supportedPairs = pairsRaw.map((p) => parsePair(p, ctx));

  const tonesRaw = readStringArray(raw, 'tones');
  if (tonesRaw === null) throw contractMismatch(ctx, '能力发现响应缺少 tones');
  const tones = tonesRaw.map((t) => parseTone(t, ctx));

  // scenes 缺失表示提供方未公开场景发现能力，但不等于「场景集合为空」。
  const scenesRaw = readArray(raw, 'scenes');
  const scenes = scenesRaw === null ? undefined : scenesRaw.map((s) => parseScene(s, ctx));

  const missStats = readBoolean(raw, 'missStats');
  const providerVersion = readString(raw, 'providerVersion');

  return {
    contractVersion,
    supportedPairs,
    tones,
    ...(scenes !== undefined ? { scenes } : {}),
    ...(missStats !== null ? { missStats } : {}),
    ...(providerVersion !== null ? { providerVersion } : {}),
  };
}

function parseSegment(raw: unknown, ctx: ParseContext): YishuSegment {
  if (!isRecord(raw)) throw contractMismatch(ctx, '分段不是对象');
  const source = requireString(raw, 'source', ctx);
  const target = requireString(raw, 'target', ctx);
  const origin = readString(raw, 'origin');
  const termId = readString(raw, 'termId');
  const patternId = readString(raw, 'patternId');
  const protectedType = readString(raw, 'protectedType');
  return {
    source,
    target,
    ...(origin !== null ? { origin } : {}),
    ...(termId !== null ? { termId } : {}),
    ...(patternId !== null ? { patternId } : {}),
    ...(protectedType !== null ? { protectedType } : {}),
  };
}

export function parseTranslateResponse(raw: unknown, ctx: ParseContext): YishuTranslateResponse {
  if (!isRecord(raw)) throw contractMismatch(ctx, '翻译响应不是对象');

  const requestId = requireString(raw, 'requestId', ctx);
  const clientRef = requireString(raw, 'clientRef', ctx);

  const validationRaw = raw['validation'];
  if (!isRecord(validationRaw)) throw contractMismatch(ctx, '翻译响应缺少 validation');
  const validation = {
    protectedValuesIntact: requireBoolean(validationRaw, 'protectedValuesIntact', ctx),
    numbersIntact: requireBoolean(validationRaw, 'numbersIntact', ctx),
  };

  const text = readString(raw, 'text');
  const segmentsRaw = readArray(raw, 'segments');
  const segments = segmentsRaw === null ? undefined : segmentsRaw.map((s) => parseSegment(s, ctx));

  if (text === null && segments === undefined) {
    throw contractMismatch(ctx, '翻译响应既没有 text 也没有 segments');
  }

  const reviewRequired = readBoolean(raw, 'reviewRequired');
  if (reviewRequired === null) throw contractMismatch(ctx, '翻译响应缺少 reviewRequired');
  const reviewReason = readString(raw, 'reviewReason');
  const providerVersion = readString(raw, 'providerVersion');

  return {
    requestId,
    clientRef,
    ...(text !== null ? { text } : {}),
    ...(segments !== undefined ? { segments } : {}),
    validation,
    reviewRequired,
    ...(reviewReason !== null ? { reviewReason } : {}),
    ...(providerVersion !== null ? { providerVersion } : {}),
  };
}

export interface ParsedErrorBody {
  readonly code?: string;
  readonly message?: string;
  readonly retryable?: boolean;
  readonly retryAfterSeconds?: number;
}

/** 错误体解析：拿不到结构化错误码时返回空对象，由归一化按 HTTP 状态兜底。 */
export function parseErrorBody(raw: unknown): ParsedErrorBody {
  if (!isRecord(raw)) return {};
  const code = readString(raw, 'code');
  const message = readString(raw, 'message');
  const retryable = readBoolean(raw, 'retryable');
  const retryAfterSeconds = readNumber(raw, 'retryAfterSeconds');
  return {
    ...(code !== null ? { code } : {}),
    ...(message !== null ? { message } : {}),
    ...(retryable !== null ? { retryable } : {}),
    ...(retryAfterSeconds !== null && retryAfterSeconds >= 0 ? { retryAfterSeconds } : {}),
  };
}
