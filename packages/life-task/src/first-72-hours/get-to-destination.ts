/**
 * Get to Destination 步骤实现（P3-03，LOW）—— 把 P3-01 冻结的 GET_TO_DESTINATION 定义
 * 接线成「City Location 归一化结果 → 确定性映射 → 结果 schema」的纯函数，
 * 无引擎、无本地翻译、无本地位置主数据（AGENTS.md §5 / L3 P3-03 Do not）。
 *
 * 职责与分工（L3 P3-03：Adapter call → mapper → task validator → ActionCard）：
 *   - Adapter call 在调用方（组合层 / 测试用 @xcrossify/city-location-client 的 fake）完成；
 *     本文件消费其归一化产物 ProviderResult<ResolveOutcome>（P2-01 冻结消费方契约），
 *     以数据形态进入输入边界并重新过运行时 schema —— 不用类型断言代替校验，
 *     也不在 life-task 内横向 import 该包（P1-01 包边界）。
 *   - Mapper（mapCityLocationResolveResult）：把归一化结果映射成 P3-01 冻结的
 *     First72DestinationResolution 词表（EXACT_ONE/AMBIGUOUS/NO_MATCH/STALE/PROVIDER_UNAVAILABLE），
 *     失败码 → 词表的映射是确定性的；MATCH 候选再过一遍消费方本地新鲜度策略
 *     （CLP 契约明确「新鲜度策略本地判定，不由 provider 决定」），
 *     provider 说 CURRENT 但无来源/无观测时刻/状态非 CURRENT 一律降为 STALE。
 *   - 多语言地址展示：只透传 provider 的多语字段（displayName / localName）+ label，
 *     不做任何本地翻译；结构化条目 entryKey 是语言中性 labelKey，value 是运行时数据。
 *   - 证据/新鲜度（本地证据层）：走 evidence/requirement.ts 的既有判定 ——
 *     无证据 → UNGROUNDED、超过 FIRST72_DESTINATION_PLACE_REQUIREMENT.maxAgeDays(30)
 *     → STALE、observedAt=null → UNKNOWN_FRESHNESS，均不得当当前建议（fail-closed）。
 *   - 动作卡：用 buildFirst72ActionCard 的槽位机制填充 P3-01 冻结的四张模板 ——
 *     OPEN_MAP ← 目的地 LocationRef、COPY ← 当地语名称、TRANSLATE ← 地址文本 + 用户语言
 *     （只表达意图，执行归 YISHU）；MARK_COMPLETE 是 TEMPLATE 卡，创建即绑定。
 *   - 歧义处理：多候选 → 确定性 AMBIGUOUS + 稳定编号的消歧选项，绝不自动猜一个
 *     （L3 Failure handling：Ambiguous result auto-selected）；候选 locationId 重复
 *     → 确定性拒绝（完整性存疑）。
 *
 * 失败处理：provider 不可用 / 无匹配 / 陈旧 → 对应解析取值 + 路由动作，三张实现卡
 * 保持 PLACEHOLDER 并显式列出槽位，步骤仍可续做；坐标缺失 → 原样为 null，不编造；
 * 隐私红线字段（如候选里混入证件/凭据字段）在 schema 剥除前整体拒绝。
 */

import { SUPPORTED_LANGUAGE_SCHEMA } from '../context/language.js';
import type { LocationRef } from '../context/location-ref.js';
import { checkEvidenceRequirements } from '../evidence/requirement.js';
import { EVIDENCE_REF_SCHEMA, type EvidenceRef } from '../evidence/ref.js';
import {
  type Infer,
  parseFail,
  parseOk,
  sArray,
  sBoolean,
  sDateLike,
  sEnum,
  sNullable,
  sObject,
  sString,
  type ParseResult,
  type Schema,
} from '../validators/schema.js';
import { prohibitedFieldIssues, scanProhibitedFields } from '../validators/sensitive.js';
import {
  buildFirst72ActionCard,
  FIRST72_STEP_CARD_TEMPLATES,
  type First72BoundActionCard,
} from './action-cards.js';
import {
  FIRST72_DESTINATION_CLAIMS,
  evaluateFirst72Claims,
  type First72ClaimReportSet,
} from './checks.js';
import { FIRST72_DESTINATION_PLACE_REQUIREMENT, isFirst72PlaceholderEvidence } from './evidence.js';
import { FIRST72_PACK_ID, type First72DestinationResolution, type First72StepId } from './ids.js';
import {
  FIRST72_DESTINATION_ROUTING_TABLE,
  first72DestinationRoutingFacts,
  type First72DestinationAction,
} from './routing.js';

// ---------------------------------------------------------------------------
// City Location 归一化结果的最小投影（P2-01 冻结消费方契约的数据形态）
// ---------------------------------------------------------------------------

/**
 * EXT-CLP 归一化失败码 —— 与 @xcrossify/city-location-client 的 PROVIDER_FAILURE_CODES
 * （P2-05 冻结九类）一致；新增类别必须先改任务包，不得就地扩展。
 * 归一化信封里的 message/details 等传输与诊断字段在投影边界剥除（P4-02 负责
 * 不把 provider 原始报错透给 Web 层）。
 */
const CLP_FAILURE_CODES = [
  'UNAVAILABLE',
  'TIMEOUT',
  'RATE_LIMITED',
  'INVALID_REQUEST',
  'NOT_FOUND',
  'AMBIGUOUS',
  'STALE_OR_INSUFFICIENT',
  'CONTRACT_MISMATCH',
  'INTEGRITY_FAILURE',
] as const;

export type ClpFailureCode = (typeof CLP_FAILURE_CODES)[number];

const CLP_FAILURE_CODE_SCHEMA = sEnum(CLP_FAILURE_CODES);

/** provider 自报的新鲜度状态（provider 未报告时是 UNKNOWN，不是本地判的陈旧）。 */
const CLP_FRESHNESS_STATUSES = ['CURRENT', 'AGING', 'STALE', 'UNKNOWN'] as const;

export type ClpFreshnessStatus = (typeof CLP_FRESHNESS_STATUSES)[number];

const CLP_FRESHNESS_STATUS_SCHEMA = sEnum(CLP_FRESHNESS_STATUSES);

/** 归一化坐标（范围校验在运行时完成，越界即拒）。 */
const CLP_COORDINATES_SCHEMA = sObject({
  lat: boundedNumber({ min: -90, max: 90 }),
  lng: boundedNumber({ min: -180, max: 180 }),
});

export type ClpCoordinates = Infer<typeof CLP_COORDINATES_SCHEMA>;

/** 有界浮点数（本包 validators 只有 sInt；坐标/置信度需要浮点边界）。 */
function boundedNumber(opts: { readonly min: number; readonly max: number }): Schema<number> {
  return {
    parse(input) {
      if (typeof input !== 'number' || !Number.isFinite(input)) return parseFail('必须是有限数字');
      if (input < opts.min || input > opts.max) {
        return parseFail(`必须在 ${opts.min} 与 ${opts.max} 之间`);
      }
      return parseOk(input);
    },
  };
}

const CLP_PROVENANCE_SCHEMA = sObject({
  sourceId: sString({ maxLength: 256 }),
  observedAt: sNullable(sDateLike()),
});

const CLP_FRESHNESS_SCHEMA = sObject({
  status: CLP_FRESHNESS_STATUS_SCHEMA,
  evaluatedAt: sNullable(sDateLike()),
});

/**
 * 消费方候选投影：字段集是 EXT-CLP 候选里本步骤真正消费的最小交集
 * （adminPath 等展示层级不进本步骤结果；displayName 是请求 locale 下的展示快照，
 * localName 是当地语名称，两者都原样透传，不是本地翻译）。
 */
const CLP_CANDIDATE_SCHEMA = sObject({
  locationId: sString({ maxLength: 128 }),
  kind: sString({ maxLength: 64 }),
  displayName: sString({ maxLength: 512 }),
  localName: sNullable(sString({ maxLength: 512 })),
  coordinates: sNullable(CLP_COORDINATES_SCHEMA),
  confidence: sNullable(boundedNumber({ min: 0, max: 1 })),
  provenance: sArray(CLP_PROVENANCE_SCHEMA, { maxItems: 16 }),
  freshness: CLP_FRESHNESS_SCHEMA,
});

export type ClpCandidate = Infer<typeof CLP_CANDIDATE_SCHEMA>;

/** 具名 kind schema 常量：避免内联字面量被上下文类型放宽成 string（action-card 同款处理）。 */
const MATCH_STATUS_SCHEMA = sEnum(['MATCH'] as const);
const AMBIGUOUS_STATUS_SCHEMA = sEnum(['AMBIGUOUS'] as const);
const NO_MATCH_STATUS_SCHEMA = sEnum(['NO_MATCH'] as const);

const CLP_MATCH_OUTCOME_SCHEMA = sObject({ status: MATCH_STATUS_SCHEMA, candidate: CLP_CANDIDATE_SCHEMA });
const CLP_AMBIGUOUS_OUTCOME_SCHEMA = sObject({
  status: AMBIGUOUS_STATUS_SCHEMA,
  // CLP 契约：AMBIGUOUS 必须带回候选清单（零候选会被归一化为 NO_MATCH）；空清单是契约违约。
  candidates: sArray(CLP_CANDIDATE_SCHEMA, { minItems: 1, maxItems: 20 }),
});
const CLP_NO_MATCH_OUTCOME_SCHEMA = sObject({ status: NO_MATCH_STATUS_SCHEMA });

export type ClpResolveOutcome =
  | Infer<typeof CLP_MATCH_OUTCOME_SCHEMA>
  | Infer<typeof CLP_AMBIGUOUS_OUTCOME_SCHEMA>
  | Infer<typeof CLP_NO_MATCH_OUTCOME_SCHEMA>;

/** 逐 status 分派的解析结果校验（显式 switch，无断言、无泛型魔法；action-card 同款）。 */
function parseClpResolveOutcome(input: unknown): ParseResult<ClpResolveOutcome> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return parseFail('解析结果必须是 JSON 对象');
  }
  const status = sEnum(['MATCH', 'AMBIGUOUS', 'NO_MATCH'] as const).parse(
    (input as Record<string, unknown>)['status'],
  );
  if (!status.ok) return { ok: false, issues: status.issues.map((issue) => `status: ${issue}`) };
  switch (status.value) {
    case 'MATCH':
      return CLP_MATCH_OUTCOME_SCHEMA.parse(input);
    case 'AMBIGUOUS':
      return CLP_AMBIGUOUS_OUTCOME_SCHEMA.parse(input);
    case 'NO_MATCH':
      return CLP_NO_MATCH_OUTCOME_SCHEMA.parse(input);
  }
}

const CLP_RESOLVE_OUTCOME_SCHEMA: Schema<ClpResolveOutcome> = { parse: parseClpResolveOutcome };

const CLP_RESOLVE_OK_SCHEMA = sBoolean();

const CLP_RESOLVE_SUCCESS_SCHEMA = sObject({ ok: CLP_RESOLVE_OK_SCHEMA, value: CLP_RESOLVE_OUTCOME_SCHEMA });
const CLP_RESOLVE_FAILURE_SCHEMA = sObject({ ok: CLP_RESOLVE_OK_SCHEMA, error: sObject({ code: CLP_FAILURE_CODE_SCHEMA }) });

/**
 * ProviderResult<ResolveOutcome> 的数据形态（P2-01 Pattern B 信封）：
 * ok/value/error 三键成功分支必有 value、失败分支必有 error；correlationId /
 * requestId / retryable / message 等 envelope 细节不进本步骤（投影剥除）。
 */
export type ClpResolveResult = Infer<typeof CLP_RESOLVE_SUCCESS_SCHEMA> | Infer<typeof CLP_RESOLVE_FAILURE_SCHEMA>;

function parseClpResolveResult(input: unknown): ParseResult<ClpResolveResult> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return parseFail('归一化结果必须是 JSON 对象');
  }
  const ok = CLP_RESOLVE_OK_SCHEMA.parse((input as Record<string, unknown>)['ok']);
  if (!ok.ok) return { ok: false, issues: ok.issues.map((issue) => `ok: ${issue}`) };
  return ok.value ? CLP_RESOLVE_SUCCESS_SCHEMA.parse(input) : CLP_RESOLVE_FAILURE_SCHEMA.parse(input);
}

export const CLP_RESOLVE_RESULT_SCHEMA: Schema<ClpResolveResult> = { parse: parseClpResolveResult };

// ---------------------------------------------------------------------------
// 输入契约（GetToDestination input schema）
// ---------------------------------------------------------------------------

/** 目的地引用的 provider 标识：City Location 是唯一权威（平台不自行 canonicalize）。 */
export const GET_TO_DESTINATION_LOCATION_PROVIDER = 'city-location';

export const GET_TO_DESTINATION_INPUT_SCHEMA = sObject({
  /** 用户语言：TRANSLATE 卡的 targetLanguage（不支持的语言在输入边界即拒绝）。 */
  preferredLanguage: SUPPORTED_LANGUAGE_SCHEMA,
  /** City Location adapter 的归一化结果信封（ProviderResult<ResolveOutcome> 数据形态）。 */
  resolveResult: CLP_RESOLVE_RESULT_SCHEMA,
  /** 本地已有的证据引用（可寻址地点 / 路线状况）；可为空数组，但不许缺席。 */
  evidence: sArray(EVIDENCE_REF_SCHEMA, { maxItems: 24 }),
});

export type GetToDestinationInput = Infer<typeof GET_TO_DESTINATION_INPUT_SCHEMA>;

/**
 * 证据出处是「URL 或提供方引用」：一旦形态上是绝对 URI，就只允许 http/https
 * （javascript:/data: 等协议一律确定性拒绝）；非 URI 形态的提供方引用不在此判定。
 */
function evidenceSourceRefIssues(evidence: readonly EvidenceRef[]): string[] {
  const issues: string[] = [];
  for (const [index, ref] of evidence.entries()) {
    // 占位证据的 placeholder:// 是内部「待接线」标记而非外部出处，
    // 不在此判定；其 observedAt = null 已让新鲜度 fail-closed 成 UNKNOWN。
    if (isFirst72PlaceholderEvidence(ref)) continue;
    let url: URL;
    try {
      url = new URL(ref.sourceRef);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      issues.push(`evidence[${index}].sourceRef: 不允许的 URL 协议：${url.protocol}（只允许 http/https）`);
    }
  }
  return issues;
}

/**
 * 输入边界（组装前唯一入口）：隐私红线拒绝 → 结构校验 → 证据出处 URL 检查。
 * 顺序不能反：sObject 会剥除未声明键，红线扫描必须先于剥除
 * （provider 产物同样不得夹带证件/凭据字段）。
 */
export function parseGetToDestinationInput(input: unknown): ParseResult<GetToDestinationInput> {
  const hits = scanProhibitedFields(input);
  const issues = prohibitedFieldIssues(hits);
  if (issues.length > 0) return parseFail(...issues);
  const parsed = GET_TO_DESTINATION_INPUT_SCHEMA.parse(input);
  if (!parsed.ok) return parsed;
  const urlIssues = evidenceSourceRefIssues(parsed.value.evidence);
  if (urlIssues.length > 0) return parseFail(...urlIssues);
  return parsed;
}

// ---------------------------------------------------------------------------
// Mapper：归一化结果 → 冻结解析词表（P3-03 负责映射，routing.ts 只认词表取值）
// ---------------------------------------------------------------------------

/** 目的地的候选视图：引用 + 多语展示字段 + 坐标透传（缺失保持 null，不编造）。 */
export interface GetToDestinationCandidateView {
  readonly locationRef: LocationRef;
  readonly displayName: string;
  readonly localName: string | null;
  readonly coordinates: ClpCoordinates | null;
  readonly kind: string;
  readonly confidence: number | null;
  readonly freshnessStatus: ClpFreshnessStatus;
}

export interface GetToDestinationMappedResolve {
  readonly resolution: First72DestinationResolution;
  /** 唯一命中时的候选（含被本地策略降为 STALE 的候选，供复核）；其余情况为 null。 */
  readonly candidate: GetToDestinationCandidateView | null;
  /** AMBIGUOUS 时的候选清单（顺序 = provider 返回顺序，消歧选项按此稳定编号）；其余为空。 */
  readonly candidates: readonly GetToDestinationCandidateView[];
  /** 失败信封的原始归一化失败码；成功信封为 null（含被本地策略降级的 MATCH）。 */
  readonly failureCode: ClpFailureCode | null;
}

function candidateViewOf(candidate: ClpCandidate): GetToDestinationCandidateView {
  return {
    locationRef: {
      provider: GET_TO_DESTINATION_LOCATION_PROVIDER,
      id: candidate.locationId,
      label: candidate.displayName,
    },
    displayName: candidate.displayName,
    localName: candidate.localName,
    coordinates: candidate.coordinates,
    kind: candidate.kind,
    confidence: candidate.confidence,
    freshnessStatus: candidate.freshness.status,
  };
}

/**
 * 消费方本地新鲜度策略（CLP 契约明确「新鲜度策略本地判定，不由 provider 决定」），
 * 与 @xcrossify/city-location-client 的 assessCandidatePolicy 默认策略同一条规则：
 * 无来源 / 未报告观测时刻 / 状态非 CURRENT 都不能当「当前」事实使用。
 * 返回 null = 可用；否则返回不可用原因（仅用于本层判定，不外传 provider 文本）。
 */
function candidateCurrentBlockReason(candidate: ClpCandidate): string | null {
  if (!candidate.provenance.some((provenance) => provenance.sourceId.trim().length > 0)) {
    return 'PROVENANCE_MISSING';
  }
  if (candidate.freshness.evaluatedAt === null) {
    return 'FRESHNESS_NOT_REPORTED';
  }
  if (candidate.freshness.status !== 'CURRENT') {
    return `FRESHNESS_${candidate.freshness.status}`;
  }
  return null;
}

/** 失败码 → 冻结词表的确定性映射：数据性结论（无匹配/歧义/陈旧）各归其位，其余一律 provider 不可用。 */
function resolutionFromFailureCode(code: ClpFailureCode): First72DestinationResolution {
  if (code === 'STALE_OR_INSUFFICIENT') return 'STALE';
  if (code === 'NOT_FOUND') return 'NO_MATCH';
  if (code === 'AMBIGUOUS') return 'AMBIGUOUS';
  return 'PROVIDER_UNAVAILABLE';
}

/** 同一响应内重复 locationId ⇒ 一致性存疑（与 CLP 契约同一条规则），确定性拒绝。 */
function firstDuplicateLocationId(views: readonly GetToDestinationCandidateView[]): string | null {
  const seen = new Set<string>();
  for (const view of views) {
    if (seen.has(view.locationRef.id)) return view.locationRef.id;
    seen.add(view.locationRef.id);
  }
  return null;
}

/**
 * 把 City Location adapter 的归一化结果信封映射成解析取值（纯函数）：
 *   - 失败信封：STALE_OR_INSUFFICIENT→STALE、NOT_FOUND→NO_MATCH、AMBIGUOUS→AMBIGUOUS、
 *     其余（不可用/限流/请求非法/契约不符/完整性）→ PROVIDER_UNAVAILABLE；
 *   - MATCH：候选再过消费方本地新鲜度策略，不过 → STALE（陈旧事实不得标 current）；
 *   - AMBIGUOUS：保留全部候选（确定性顺序），locationId 重复即拒绝；
 *   - NO_MATCH：显式无匹配，不是错误。
 */
export function mapCityLocationResolveResult(result: unknown): ParseResult<GetToDestinationMappedResolve> {
  const parsed = CLP_RESOLVE_RESULT_SCHEMA.parse(result);
  if (!parsed.ok) return parsed;
  if ('error' in parsed.value) {
    const code = parsed.value.error.code;
    return parseOk({
      resolution: resolutionFromFailureCode(code),
      candidate: null,
      candidates: [],
      failureCode: code,
    });
  }
  const outcome = parsed.value.value;
  switch (outcome.status) {
    case 'MATCH': {
      const view = candidateViewOf(outcome.candidate);
      const blockReason = candidateCurrentBlockReason(outcome.candidate);
      return parseOk({
        resolution: blockReason === null ? 'EXACT_ONE' : 'STALE',
        candidate: view,
        candidates: [],
        failureCode: null,
      });
    }
    case 'AMBIGUOUS': {
      const views = outcome.candidates.map(candidateViewOf);
      const duplicate = firstDuplicateLocationId(views);
      if (duplicate !== null) {
        return parseFail(`resolveResult: 候选 locationId 重复：${duplicate}（一致性存疑，确定性拒绝）`);
      }
      return parseOk({ resolution: 'AMBIGUOUS', candidate: null, candidates: views, failureCode: null });
    }
    case 'NO_MATCH':
      return parseOk({ resolution: 'NO_MATCH', candidate: null, candidates: [], failureCode: null });
  }
}

// ---------------------------------------------------------------------------
// 目的地视图（结构化、语言中性；只有 EXACT_ONE 才产出）
// ---------------------------------------------------------------------------

/** 展示条目的语义角色（对应 PRD §7.3 的 place 名称与当地语地址交接）。 */
export const GET_TO_DESTINATION_DISPLAY_ENTRY_KINDS = ['PLACE_NAME', 'LOCAL_NAME'] as const;

export type GetToDestinationDisplayEntryKind = (typeof GET_TO_DESTINATION_DISPLAY_ENTRY_KINDS)[number];

/** 条目 key 的唯一形态：first72.destination.display.<slug>（语言中性，P4-03 词典出文案）。 */
export const GET_TO_DESTINATION_PLACE_NAME_ENTRY_KEY = 'first72.destination.display.place_name';
export const GET_TO_DESTINATION_LOCAL_NAME_ENTRY_KEY = 'first72.destination.display.local_name';

export interface GetToDestinationDisplayEntry {
  readonly entryKey: string;
  readonly kind: GetToDestinationDisplayEntryKind;
  /** 运行时数据：provider 的多语展示文本原样透传（不是代码内译文）。 */
  readonly value: string;
}

export interface GetToDestinationView {
  readonly locationRef: LocationRef;
  readonly displayName: string;
  readonly localName: string | null;
  readonly coordinates: ClpCoordinates | null;
  readonly kind: string;
  readonly confidence: number | null;
  readonly entries: readonly GetToDestinationDisplayEntry[];
}

function destinationViewOf(candidate: GetToDestinationCandidateView): GetToDestinationView {
  return {
    locationRef: candidate.locationRef,
    displayName: candidate.displayName,
    localName: candidate.localName,
    coordinates: candidate.coordinates,
    kind: candidate.kind,
    confidence: candidate.confidence,
    entries: [
      { entryKey: GET_TO_DESTINATION_PLACE_NAME_ENTRY_KEY, kind: 'PLACE_NAME', value: candidate.displayName },
      ...(candidate.localName === null
        ? []
        : [{ entryKey: GET_TO_DESTINATION_LOCAL_NAME_ENTRY_KEY, kind: 'LOCAL_NAME' as const, value: candidate.localName }]),
    ],
  };
}

// ---------------------------------------------------------------------------
// 证据/新鲜度（本地证据层，走既有 requirement 判定，fail-closed）
// ---------------------------------------------------------------------------

/** 证据整体状态：与证据要求的判定码一一对应（不发明新词汇）。 */
export const GET_TO_DESTINATION_EVIDENCE_STATES = ['CURRENT', 'STALE', 'UNKNOWN_FRESHNESS', 'UNGROUNDED'] as const;

export type GetToDestinationEvidenceState = (typeof GET_TO_DESTINATION_EVIDENCE_STATES)[number];

/** 状态 → 语言中性 messageKey（P4-03 词典负责文案）。 */
export const GET_TO_DESTINATION_EVIDENCE_STATE_MESSAGE_KEYS: Readonly<
  Record<GetToDestinationEvidenceState, string>
> = {
  CURRENT: 'first72.destination.evidence.state.current',
  STALE: 'first72.destination.evidence.state.stale',
  UNKNOWN_FRESHNESS: 'first72.destination.evidence.state.unknown_freshness',
  UNGROUNDED: 'first72.destination.evidence.state.ungrounded',
};

export interface GetToDestinationEvidenceView {
  readonly state: GetToDestinationEvidenceState;
  readonly messageKey: string;
  /** state === CURRENT 才允许把目的地作为当前建议呈现（陈旧/时间不明/无出处一律不行）。 */
  readonly presentable: boolean;
  /** 未满足的必需证据要求（供 UI 提示“缺什么”）。 */
  readonly blockingRequirementIds: readonly string[];
}

/**
 * 组装证据视图：目的地必须持有当前可用的可寻址地点证据
 * （FIRST72_DESTINATION_PLACE_REQUIREMENT：LOCATION、required、maxAgeDays=30）。
 * 路线状况要求是可选叠加（P3-06），缺失不阻断，但未满足会显式出现在提示里。
 */
export function assembleGetToDestinationEvidenceView(input: {
  readonly evidence: readonly EvidenceRef[];
  readonly now: Date;
}): GetToDestinationEvidenceView {
  const report = checkEvidenceRequirements([FIRST72_DESTINATION_PLACE_REQUIREMENT], input.evidence, input.now);
  const placeItem = report.items.find((item) => item.requirementId === FIRST72_DESTINATION_PLACE_REQUIREMENT.id);
  const state: GetToDestinationEvidenceState =
    placeItem === undefined || placeItem.code === 'SATISFIED'
      ? 'CURRENT'
      : placeItem.code === 'STALE'
        ? 'STALE'
        : placeItem.code === 'UNKNOWN_FRESHNESS'
          ? 'UNKNOWN_FRESHNESS'
          : 'UNGROUNDED';
  return {
    state,
    messageKey: GET_TO_DESTINATION_EVIDENCE_STATE_MESSAGE_KEYS[state],
    presentable: state === 'CURRENT',
    blockingRequirementIds: report.blockingRequirementIds,
  };
}

// ---------------------------------------------------------------------------
// 动作卡槽位填充（buildFirst72ActionCard 机制）
// ---------------------------------------------------------------------------

/**
 * 填充 P3-01 冻结的四张 GET_TO_DESTINATION 模板。每张卡只有一个指定数据源，无组合、无回落：
 *   - first72.destination/place ← 目的地 LocationRef（→ OPEN_MAP 交接）；
 *   - first72.destination/local-address-text ← localName（当地语地址 → COPY）；
 *   - first72.destination/address-text ← 地址文本 + 用户语言（→ TRANSLATE 意图）；
 *   - MARK_COMPLETE 是 TEMPLATE 卡，创建即绑定。
 * 只有 EXACT_ONE 才有目的地数据：其余解析取值下三张卡全部保持 PLACEHOLDER
 * （显式列出槽位），步骤仍可续做；localName 缺失只影响 COPY 卡。
 */
export function assembleGetToDestinationCards(
  input: GetToDestinationInput,
  destination: GetToDestinationView | null,
  now: Date,
): ParseResult<readonly First72BoundActionCard[]> {
  const cards: First72BoundActionCard[] = [];
  for (const template of FIRST72_STEP_CARD_TEMPLATES.GET_TO_DESTINATION) {
    let payload: unknown;
    if (template.payloadSource === 'IMPLEMENTATION') {
      switch (template.payloadSlotId) {
        case 'first72.destination/place':
          payload = destination === null ? undefined : { kind: 'OPEN_MAP', location: destination.locationRef };
          break;
        case 'first72.destination/local-address-text': {
          const localName = destination?.localName;
          payload =
            localName === undefined || localName === null
              ? undefined
              : { kind: 'COPY', text: localName };
          break;
        }
        case 'first72.destination/address-text':
          payload =
            destination === null
              ? undefined
              : {
                  kind: 'TRANSLATE',
                  sourceText: destination.localName ?? destination.displayName,
                  targetLanguage: input.preferredLanguage,
                };
          break;
        default:
          return parseFail(`${template.id}: 未知的 GET_TO_DESTINATION 槽位 ${template.payloadSlotId ?? '<null>'}`);
      }
    }
    const built = buildFirst72ActionCard(template, {
      taskPackId: FIRST72_PACK_ID,
      now,
      ...(payload === undefined ? {} : { payload }),
      evidence: input.evidence,
    });
    if (!built.ok) return built;
    cards.push(built.value);
  }
  return { ok: true, value: cards };
}

// ---------------------------------------------------------------------------
// 结果契约与步骤总装
// ---------------------------------------------------------------------------

/** 解析取值 → 语言中性 messageKey（P4-03 词典负责文案）。 */
export const GET_TO_DESTINATION_RESOLUTION_MESSAGE_KEYS: Readonly<Record<First72DestinationResolution, string>> = {
  EXACT_ONE: 'first72.destination.resolve.exact_one',
  AMBIGUOUS: 'first72.destination.resolve.ambiguous',
  NO_MATCH: 'first72.destination.resolve.no_match',
  STALE: 'first72.destination.resolve.stale',
  PROVIDER_UNAVAILABLE: 'first72.destination.resolve.provider_unavailable',
};

/** provider 失败的归一化视图：只保留失败码 + messageKey，不透传 provider 原始报错文本。 */
export interface GetToDestinationResolveFailure {
  readonly code: ClpFailureCode;
  readonly messageKey: string;
}

/** 消歧选项：稳定编号（optionKey 按候选顺序 1 起连续），候选数据原样透传给用户挑选。 */
export interface GetToDestinationDisambiguationOption {
  readonly optionKey: string;
  readonly candidate: GetToDestinationCandidateView;
}

export interface GetToDestinationDisambiguation {
  readonly options: readonly GetToDestinationDisambiguationOption[];
}

export interface GetToDestinationResult {
  readonly packId: string;
  readonly stepId: First72StepId;
  /** City Location 归一化结果映射后的解析取值（P3-01 冻结词表）。 */
  readonly resolution: First72DestinationResolution;
  readonly resolutionMessageKey: string;
  /** 既有 GET_TO_DESTINATION 路由表的当前动作。 */
  readonly routing: First72DestinationAction;
  /** 目的地视图（多语字段 + LocationRef）；仅 EXACT_ONE，其余一律 null（不自动猜）。 */
  readonly destination: GetToDestinationView | null;
  /** AMBIGUOUS 且带候选清单时非空：要求用户澄清，不自动选中。 */
  readonly disambiguation: GetToDestinationDisambiguation | null;
  /** 本地证据层的新鲜度判定（无证据 → UNGROUNDED、超龄 → STALE、时间不明 → UNKNOWN_FRESHNESS）。 */
  readonly evidence: GetToDestinationEvidenceView;
  readonly cards: readonly First72BoundActionCard[];
  /** 失败信封的归一化视图；成功信封（含本地策略降级）为 null。 */
  readonly resolveFailure: GetToDestinationResolveFailure | null;
  /** 复用 P3-01 的 GET_TO_DESTINATION 主张判定（可寻址/单候选/隐私字段逐条拦截）。 */
  readonly claims: First72ClaimReportSet;
}

/**
 * Get to Destination 步骤总装（纯函数）：
 * 输入边界 → 归一化结果映射 → 路由 → 目的地/消歧 → 卡片 → 主张 → 证据。
 * 同一输入 + 同一 now 结果稳定；任何拒绝都带稳定 issue，不抛异常。
 */
export function assembleGetToDestinationStep(
  input: unknown,
  options: { readonly now: Date },
): ParseResult<GetToDestinationResult> {
  const parsed = parseGetToDestinationInput(input);
  if (!parsed.ok) return parsed;
  const value = parsed.value;

  const mapped = mapCityLocationResolveResult(value.resolveResult);
  if (!mapped.ok) return mapped;
  const resolution = mapped.value.resolution;

  const routingOutcome = FIRST72_DESTINATION_ROUTING_TABLE.evaluate(first72DestinationRoutingFacts({ resolution }));
  // 表带兜底行，正常恒 matched；matched=false 属于定义错误，显式拒绝而不是猜一个动作。
  if (!routingOutcome.matched) {
    return parseFail(`GET_TO_DESTINATION 路由表未命中（含兜底）：${routingOutcome.reason}`);
  }

  const destination =
    resolution === 'EXACT_ONE' && mapped.value.candidate !== null
      ? destinationViewOf(mapped.value.candidate)
      : null;
  const disambiguation: GetToDestinationDisambiguation | null =
    resolution === 'AMBIGUOUS' && mapped.value.candidates.length > 0
      ? {
          options: mapped.value.candidates.map((candidate, index) => ({
            optionKey: `first72.destination.resolve.option.${index + 1}`,
            candidate,
          })),
        }
      : null;

  const cards = assembleGetToDestinationCards(value, destination, options.now);
  if (!cards.ok) return cards;

  const claims = evaluateFirst72Claims(
    FIRST72_DESTINATION_CLAIMS,
    {
      facts: {
        resolution,
        submitted: { destination, disambiguation },
      },
      evidence: value.evidence,
    },
    options.now,
  );

  return parseOk({
    packId: FIRST72_PACK_ID,
    stepId: 'GET_TO_DESTINATION',
    resolution,
    resolutionMessageKey: GET_TO_DESTINATION_RESOLUTION_MESSAGE_KEYS[resolution],
    routing: routingOutcome.action,
    destination,
    disambiguation,
    evidence: assembleGetToDestinationEvidenceView({ evidence: value.evidence, now: options.now }),
    cards: cards.value,
    resolveFailure:
      mapped.value.failureCode === null
        ? null
        : { code: mapped.value.failureCode, messageKey: GET_TO_DESTINATION_RESOLUTION_MESSAGE_KEYS[resolution] },
    claims,
  });
}
