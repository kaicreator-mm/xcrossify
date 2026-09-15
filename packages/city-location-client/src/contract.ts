/**
 * EXT-CLP 消费方子集（TASK_PACK P2-01）。
 *
 * 这里只冻结 xcrossify 真正消费的交互：解析/检索、详情、附近、能力握手。
 *
 * 明确不做（EXT-CLP 属外部系统职责，见 EXTERNAL_SYSTEM_REQUIREMENTS 第 2 节）：
 *   - 不建本地位置主数据 / POI 主库 / 行政区划表；
 *   - 不做地址归一化、别名合并、经纬度推算、类目词表本地化；
 *   - 不复制 CLP 内部领域模型，只保留消费方需要的最小投影。
 * 唯一持久引用的语义键是 provider 的稳定 `locationId`（LocationRef）；
 * `displayName` 等展示文本是「取回当时的快照」，不得当主数据回写。
 *
 * provider 返回的每个字节都先过运行时 schema（src/clp-schema.ts），
 * 绝不用类型断言代替校验。
 */

import type { Coordinates, LocationDetailRequest, NearbyRequest, ResolveLocationRequest } from './requests.js';
import { providerFailure, type ProviderFailure, type ProviderResult } from './errors.js';

// ---------------------------------------------------------------------------
// 位置引用与投影
// ---------------------------------------------------------------------------

/** 持久引用：只有 provider 的稳定 id 是权威，展示名只是快照。 */
export interface LocationRef {
  readonly locationId: string;
  readonly kind: string;
  readonly displayName: string;
  readonly localName: string | null;
}

/** 行政层级中的一环。层级顺序与内容由 provider 决定，本地不重组。 */
export interface LocationAdminRef {
  readonly locationId: string;
  readonly displayName: string;
}

export interface LocationProvenance {
  readonly sourceId: string;
  readonly sourceType: string | null;
  readonly observedAt: Date | null;
  readonly fetchedAt: Date | null;
}

export type LocationFreshnessStatus = 'CURRENT' | 'AGING' | 'STALE' | 'UNKNOWN';

/**
 * provider 未报告新鲜度时是 `{ status: 'UNKNOWN', evaluatedAt: null }` ——
 * 这是「provider 没说」，不是「本地判定为陈旧」；适配器绝不代 provider 生成状态。
 */
export interface LocationFreshness {
  readonly status: LocationFreshnessStatus;
  readonly evaluatedAt: Date | null;
}

/**
 * 消费方候选投影。字段集是 EXT-CLP CLP-01/CLP-02 的最小交集：
 * 单条候选即同时满足「检索结果」与「详情」两侧消费。
 */
export interface LocationCandidate extends LocationRef {
  readonly adminPath: readonly LocationAdminRef[];
  readonly coordinates: Coordinates | null;
  readonly confidence: number | null;
  readonly provenance: readonly LocationProvenance[];
  readonly freshness: LocationFreshness;
}

/**
 * 解析结果。零匹配与多匹配都必须显式，不允许被压成「随便挑一个」。
 * provider 声称唯一但返回多个时仍是 AMBIGUOUS —— 消费方不复述 provider 的判断。
 */
export type ResolveOutcome =
  | { readonly status: 'MATCH'; readonly candidate: LocationCandidate }
  | { readonly status: 'AMBIGUOUS'; readonly candidates: readonly LocationCandidate[] }
  | { readonly status: 'NO_MATCH' };

// ---------------------------------------------------------------------------
// 能力握手（CLP-06）
// ---------------------------------------------------------------------------

export const CAPABILITY_OPERATIONS = ['RESOLVE', 'DETAIL', 'NEARBY'] as const;
export type CapabilityOperation = (typeof CAPABILITY_OPERATIONS)[number];

export type CapabilityStatus = 'OK' | 'DEGRADED' | 'DOWN';

export interface CapabilityReport {
  readonly contractVersion: string;
  readonly supportedLocales: readonly string[];
  readonly operations: readonly CapabilityOperation[];
  readonly status: CapabilityStatus;
  /** CLP-03 要求类目词表必须文档化/版本化；NEARBY 可用时不得缺省。 */
  readonly categoryVocabularyVersion: string | null;
}

/** xcrossify 当前实现的消费方契约主版本。provider 主版本不同即握手失败。 */
export const SUPPORTED_CLP_CONTRACT_MAJOR = 1;

/** 解析契约版本主版本号；不可解析返回 null（调用点判 CONTRACT_MISMATCH）。 */
export function contractMajorOf(contractVersion: string): number | null {
  const match = /^(\d+)(?:\.|$)/.exec(contractVersion.trim());
  if (!match?.[1]) return null;
  const major = Number(match[1]);
  return Number.isInteger(major) ? major : null;
}

export interface CapabilityRequirements {
  readonly contractMajor: number;
  readonly operation?: CapabilityOperation;
  readonly locale?: string;
}

/**
 * 握手断言（CLP-06）。任一不满足都返回失败（定值、可操作），不存在「凑合用」分支。
 * 顺序：版本 → 状态 → 类目词表版本（CLP-03）→ 具体能力。
 * 纯函数：真实客户端与测试 fake 共用，握手语义不因实现而异。
 */
export function checkCapabilities(
  report: CapabilityReport,
  requirements: CapabilityRequirements,
  context: { readonly correlationId: string; readonly requestId?: string },
): ProviderFailure | null {
  const base = {
    correlationId: context.correlationId,
    ...(context.requestId === undefined ? {} : { requestId: context.requestId }),
  };
  const major = contractMajorOf(report.contractVersion);
  if (major === null || major !== requirements.contractMajor) {
    return providerFailure({
      ...base,
      code: 'CONTRACT_MISMATCH',
      message:
        `City Location 契约版本不受支持：provider 报 ${report.contractVersion}，` +
        `本消费方实现主版本 ${requirements.contractMajor}。`,
      retryable: false,
      details: { providerContractVersion: report.contractVersion, supportedMajor: requirements.contractMajor },
    });
  }
  if (report.status !== 'OK') {
    return providerFailure({
      ...base,
      code: 'UNAVAILABLE',
      message: `City Location 自报状态 ${report.status}，不作为可用依赖。`,
      retryable: false,
      details: { status: report.status },
    });
  }
  if (report.operations.includes('NEARBY') && report.categoryVocabularyVersion === null) {
    return providerFailure({
      ...base,
      code: 'CONTRACT_MISMATCH',
      message: 'City Location 声明支持 NEARBY 但未提供类目词表版本（CLP-03 要求词表必须版本化）。',
      retryable: false,
      details: { reason: 'CATEGORY_VOCABULARY_NOT_VERSIONED' },
    });
  }
  const missing: string[] = [];
  if (requirements.operation !== undefined && !report.operations.includes(requirements.operation)) {
    missing.push(`operations:${requirements.operation}`);
  }
  if (requirements.locale !== undefined && !report.supportedLocales.includes(requirements.locale)) {
    missing.push(`locales:${requirements.locale}`);
  }
  if (missing.length > 0) {
    return providerFailure({
      ...base,
      code: 'CONTRACT_MISMATCH',
      message: `City Location 契约版本 ${report.contractVersion} 缺少所需能力：${missing.join(', ')}。`,
      retryable: false,
      details: { missing },
    });
  }
  return null;
}

// ---------------------------------------------------------------------------
// 新鲜度策略（本地判定，不由 provider 决定）
// ---------------------------------------------------------------------------

export interface FreshnessPolicy {
  /** 允许被当作「当前」使用的 provider 新鲜度状态。默认只允许 CURRENT。 */
  readonly acceptableStatuses: readonly LocationFreshnessStatus[];
  /** provider 未报告新鲜度时是否拒收。默认 true —— 无新鲜度即不可作为当前值。 */
  readonly rejectWhenMissing: boolean;
}

export const DEFAULT_FRESHNESS_POLICY: FreshnessPolicy = {
  acceptableStatuses: ['CURRENT'],
  rejectWhenMissing: true,
};

export type CandidatePolicyVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

/**
 * 候选能否作为「当前」事实使用。理由串进 STALE_OR_INSUFFICIENT 的 details.reason，
 * 让上层能区分「provider 说它旧」和「provider 根本没给新鲜度」。
 */
export function assessCandidatePolicy(
  candidate: LocationCandidate,
  policy: FreshnessPolicy = DEFAULT_FRESHNESS_POLICY,
): CandidatePolicyVerdict {
  if (candidate.provenance.length === 0 || !candidate.provenance.some((p) => p.sourceId.trim().length > 0)) {
    return { ok: false, reason: 'PROVENANCE_MISSING' };
  }
  if (candidate.freshness.evaluatedAt === null) {
    return policy.rejectWhenMissing ? { ok: false, reason: 'FRESHNESS_NOT_REPORTED' } : { ok: true };
  }
  if (!policy.acceptableStatuses.includes(candidate.freshness.status)) {
    return { ok: false, reason: `FRESHNESS_${candidate.freshness.status}` };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// 解析结果分类（纯函数，client 与 fake 共用同一条规则）
// ---------------------------------------------------------------------------

/**
 * 本地分类规则 —— provider 的 ambiguous 标记只能收紧、不能放宽：
 *   1. provider 标了 ambiguous ⇒ AMBIGUOUS（即使只回了一条）；
 *   2. 候选多于一条 ⇒ AMBIGUOUS（provider 声称唯一也不算数）；
 *   3. 恰好一条 ⇒ MATCH；
 *   4. 零条 ⇒ NO_MATCH（显式无匹配，不是错误）。
 * 注意：即使 provider 标了 ambiguous 却零候选，也不凭空造候选 —— 归 NO_MATCH。
 */
export function resolveOutcome(
  candidates: readonly LocationCandidate[],
  providerFlaggedAmbiguous: boolean,
): ResolveOutcome {
  if (candidates.length === 0) return { status: 'NO_MATCH' };
  if (providerFlaggedAmbiguous || candidates.length > 1) {
    return { status: 'AMBIGUOUS', candidates };
  }
  // length === 1，此处下标的收窄由长度判断保证。
  const only = candidates[0];
  if (only === undefined) return { status: 'NO_MATCH' };
  return { status: 'MATCH', candidate: only };
}

/** 同一响应内重复 locationId ⇒ 一致性存疑，调用点判 INTEGRITY_FAILURE。 */
export function firstDuplicateLocationId(candidates: readonly LocationCandidate[]): string | null {
  const seen = new Set<string>();
  for (const c of candidates) {
    if (seen.has(c.locationId)) return c.locationId;
    seen.add(c.locationId);
  }
  return null;
}

// ---------------------------------------------------------------------------
// 消费方服务接口（真实客户端与测试 fake 共同实现）
// ---------------------------------------------------------------------------

/**
 * 上层的唯一依赖面。真实实现是 HttpCityLocationClient（HTTP + 运行时校验），
 * 测试实现是 FakeCityLocationService（同一套分类/新鲜度规则）。
 *
 * 数据方法在 capability 检查不通过时返回确定性失败，绝不降级返回近似结果。
 */
export interface CityLocationService {
  /** provider 自报能力（诊断用），不做版本断言。 */
  capabilities(): Promise<ProviderResult<CapabilityReport>>;
  /** 显式握手：版本 + 能力检查；组合根可在启动时调用以 fail-fast。 */
  handshake(): Promise<ProviderResult<CapabilityReport>>;
  resolve(request: ResolveLocationRequest): Promise<ProviderResult<ResolveOutcome>>;
  detail(request: LocationDetailRequest): Promise<ProviderResult<LocationCandidate>>;
  nearby(request: NearbyRequest): Promise<ProviderResult<readonly LocationCandidate[]>>;
}
