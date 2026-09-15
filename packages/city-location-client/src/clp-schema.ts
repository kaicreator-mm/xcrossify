/**
 * provider 响应的运行时 schema 与映射（L3 Pattern A / P2-01）。
 *
 * 这是外部字节进入 xcrossify 的唯一闸门：schema 失败即 CONTRACT_MISMATCH，
 * 不做「看起来像就收」的容错。未声明的 provider 新增字段由 sObject 剥除 ——
 * 兼容 provider 加字段，但不会让未声明字段带出本包边界。
 *
 * 本文件只覆盖 EXT-CLP 消费方子集用到的四个响应：
 * capabilities / resolve / detail / nearby。
 */

import {
  CAPABILITY_OPERATIONS,
  type CapabilityOperation,
  type CapabilityReport,
  type CapabilityStatus,
  type LocationCandidate,
  type LocationFreshness,
  type LocationProvenance,
} from './contract.js';
import {
  sAnyObject,
  sArray,
  sBoolean,
  sEnum,
  sIsoDateTime,
  sNumber,
  sObject,
  sOptional,
  sString,
  type Infer,
} from './schema.js';

// ---------------------------------------------------------------------------
// 线格式 schema
// ---------------------------------------------------------------------------

const CoordinatesWire = sObject({
  lat: sNumber({ min: -90, max: 90 }),
  lng: sNumber({ min: -180, max: 180 }),
});

const AdminRefWire = sObject({
  locationId: sString(),
  displayName: sString(),
});

/** CLP-05：来源必须自报 sourceId；其余时间字段 provider 可缺省（缺省即「未报告」）。 */
const ProvenanceWire = sObject({
  sourceId: sString(),
  sourceType: sOptional(sString()),
  observedAt: sOptional(sIsoDateTime()),
  fetchedAt: sOptional(sIsoDateTime()),
});

/** CLP-05：给了 freshness 就必须给 status 与 evaluatedAt，不接受半截状态。 */
const FreshnessWire = sObject({
  status: sEnum(['CURRENT', 'AGING', 'STALE', 'UNKNOWN'] as const),
  evaluatedAt: sIsoDateTime(),
});

/**
 * CLP-01/CLP-02 最小候选结构。
 * provenance 必填（可为空数组 —— 空数组由新鲜度策略判 STALE_OR_INSUFFICIENT，
 * 不走 schema 失败，好让失败原因可区分）。
 */
const CandidateWire = sObject({
  locationId: sString(),
  kind: sString(),
  displayName: sString(),
  localName: sOptional(sString()),
  adminPath: sOptional(sArray(AdminRefWire)),
  coordinates: sOptional(CoordinatesWire),
  confidence: sOptional(sNumber({ min: 0, max: 1 })),
  provenance: sArray(ProvenanceWire),
  freshness: sOptional(FreshnessWire),
});

export const ResolveResponseSchema = sObject({
  requestId: sOptional(sString()),
  /** provider 回显的 query，用于一致性核对（可缺省，缺省则不核对）。 */
  query: sOptional(sString()),
  /** provider 的歧义提示。只能收紧不可放宽（见 resolveOutcome）。 */
  ambiguous: sOptional(sBoolean()),
  candidates: sArray(CandidateWire),
});

export const DetailResponseSchema = sObject({
  requestId: sOptional(sString()),
  location: CandidateWire,
});

export const NearbyResponseSchema = sObject({
  requestId: sOptional(sString()),
  results: sArray(CandidateWire),
});

/**
 * CLP-06 能力清单。supportedLocales 用自由字符串：provider 多报语言不是契约破裂，
 * 我们只检查自己需要的那几种（缺了才是 CONTRACT_MISMATCH）。
 */
export const CapabilitiesSchema = sObject({
  contractVersion: sString({ maxLength: 64 }),
  supportedLocales: sArray(sString({ maxLength: 16 })),
  operations: sArray(sEnum(CAPABILITY_OPERATIONS)),
  status: sEnum(['OK', 'DEGRADED', 'DOWN'] as const),
  categoryVocabularyVersion: sOptional(sString({ maxLength: 64 })),
});

const ErrorBodyWire = sObject({
  code: sString(),
  message: sString(),
  retryable: sOptional(sBoolean()),
  requestId: sOptional(sString()),
  details: sOptional(sAnyObject()),
});

/** 通用错误信封（EXTERNAL_SYSTEM_REQUIREMENTS 第 1 节）。 */
export const ErrorEnvelopeSchema = sObject({
  requestId: sOptional(sString()),
  error: ErrorBodyWire,
});

/** 只探 requestId，用于把 provider 标识带进结果/失败（不做语义判断）。 */
const RequestIdProbeSchema = sObject({ requestId: sOptional(sString()) });

export type RawCandidate = Infer<typeof CandidateWire>;
export type RawErrorEnvelope = Infer<typeof ErrorEnvelopeSchema>;
export type RawCapabilities = Infer<typeof CapabilitiesSchema>;

// ---------------------------------------------------------------------------
// 映射：线格式 → 消费方投影
// ---------------------------------------------------------------------------

export function toProvenance(raw: Infer<typeof ProvenanceWire>): LocationProvenance {
  return {
    sourceId: raw.sourceId,
    sourceType: raw.sourceType ?? null,
    observedAt: raw.observedAt ?? null,
    fetchedAt: raw.fetchedAt ?? null,
  };
}

/** 缺省 freshness ⇒ UNKNOWN + evaluatedAt=null（据实呈现 provider 的沉默）。 */
export function toFreshness(raw: Infer<typeof FreshnessWire> | undefined): LocationFreshness {
  if (raw === undefined) return { status: 'UNKNOWN', evaluatedAt: null };
  return { status: raw.status, evaluatedAt: raw.evaluatedAt };
}

export function toCandidate(raw: RawCandidate): LocationCandidate {
  return {
    locationId: raw.locationId,
    kind: raw.kind,
    displayName: raw.displayName,
    localName: raw.localName ?? null,
    adminPath: (raw.adminPath ?? []).map((a) => ({ locationId: a.locationId, displayName: a.displayName })),
    coordinates: raw.coordinates === undefined ? null : { lat: raw.coordinates.lat, lng: raw.coordinates.lng },
    confidence: raw.confidence ?? null,
    provenance: raw.provenance.map(toProvenance),
    freshness: toFreshness(raw.freshness),
  };
}

export function toCapabilityReport(raw: RawCapabilities): CapabilityReport {
  const operations: readonly CapabilityOperation[] = raw.operations;
  const status: CapabilityStatus = raw.status;
  return {
    contractVersion: raw.contractVersion,
    supportedLocales: raw.supportedLocales,
    operations,
    status,
    categoryVocabularyVersion: raw.categoryVocabularyVersion ?? null,
  };
}

/** 从任意已解析 JSON 体里取 provider 的 requestId（没有则 null）。 */
export function probeRequestId(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const probe = RequestIdProbeSchema.parse(body);
  if (!probe.ok) return null;
  return probe.value.requestId ?? null;
}

/** 错误信封的 provider 原文（供 details 记录，不参与控制流）。 */
export function describeErrorEnvelope(envelope: RawErrorEnvelope): {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean | undefined;
  readonly requestId: string | undefined;
  readonly details: Readonly<Record<string, unknown>> | undefined;
} {
  const nested = envelope.error;
  return {
    code: nested.code,
    message: nested.message,
    retryable: nested.retryable,
    requestId: nested.requestId ?? envelope.requestId,
    details: nested.details,
  };
}
