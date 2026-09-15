/**
 * CrawlKit 消费方契约（EXT-CRAWLKIT 子集）。
 *
 * v0.2.0 起抓取执行的所有权在 CrawlKit：
 *   web/browser 采集、反爬、编码归一、通用抽取、原始证据捕获、内容哈希、
 *   源站技术健康 —— 这些能力一律不在本项目实现（TASK_PACK P2-03 / AGENTS §5）。
 *
 * 本文件只冻结「xcrossify 实际消费的那部分」：
 *   CK-01 提交采集、CK-02 取结果、CK-03 内容同一性、CK-04 源站健康、CK-05 契约/能力；
 *   以及本项目侧的判定（P2-05）：失败归一化为九类、证据可用性、契约版本检查。
 *
 * 消费方类型 = 归一化后的类型：provider 的原始形状不进入本项目业务代码，
 * 唯一的形状入口是 wire.ts 的运行时校验 + 本文件的映射函数。
 */

// ---------------------------------------------------------------------------
// 契约版本 / 能力（CK-05）
// ---------------------------------------------------------------------------

/** 本项目实现并期望的 CrawlKit 契约版本。major 不同即视为契约不兼容。 */
export const CRAWLKIT_CONTRACT_VERSION = '1.0.0';

/** 受支持的契约 major —— 与 provider 自报版本比较的唯一依据。 */
export const CRAWLKIT_SUPPORTED_MAJOR = 1;

/** provider 在每个响应上回带契约版本的可选响应头（CK-05）。 */
export const CONTRACT_VERSION_HEADER = 'x-crawlkit-contract-version';

/** 每次调用都带上、贯穿重试的关联 id 头（P2-05 / EXT 通用要求 §1）。 */
export const CORRELATION_ID_HEADER = 'x-correlation-id';

/** 限流回退时间头（RFC 9110 Retry-After），仅 RATE_LIMITED 时读取。 */
export const RETRY_AFTER_HEADER = 'retry-after';

/** 已知采集模式不在此穷举（模式词表归 CrawlKit 版本化维护），只要求非空声明。 */
export interface CrawlKitCapabilities {
  readonly contractVersion: string;
  readonly acquisitionModes: readonly string[];
  readonly status: 'OK' | 'DEGRADED' | 'UNAVAILABLE' | 'UNKNOWN';
}

/** 提取 "1.2.3" 的 major；无法解析返回 null（不猜）。 */
export function contractMajor(version: string): number | null {
  const head = version.split('.')[0];
  if (head === undefined || head === '') return null;
  const n = Number(head);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/**
 * 能力检查（P2-03「版本/能力检查」）。
 * 返回 null 表示兼容；返回失败即调用方不得继续使用该 provider。
 * 版本不兼容不是「降级可用」——不编造兜底，直接拒绝。
 */
export function checkCapabilities(
  caps: CrawlKitCapabilities,
  correlationId: string,
): ProviderFailure | null {
  const major = contractMajor(caps.contractVersion);
  if (major === null || major !== CRAWLKIT_SUPPORTED_MAJOR) {
    return failure({
      code: 'CONTRACT_MISMATCH',
      message:
        `CrawlKit 契约版本不受支持：provider=${caps.contractVersion}，` +
        `本项目支持 major ${CRAWLKIT_SUPPORTED_MAJOR}（消费方契约 ${CRAWLKIT_CONTRACT_VERSION}）。`,
      correlationId,
    });
  }
  if (caps.acquisitionModes.length === 0) {
    return failure({
      code: 'CONTRACT_MISMATCH',
      message: 'CrawlKit 未声明任何采集模式（CK-05），无法确认能力可用。',
      correlationId,
    });
  }
  if (caps.status === 'UNAVAILABLE') {
    return failure({
      code: 'UNAVAILABLE',
      message: 'CrawlKit 自报 status=UNAVAILABLE。',
      correlationId,
    });
  }
  return null;
}

// ---------------------------------------------------------------------------
// 请求（CK-01）
// ---------------------------------------------------------------------------

/**
 * 通用采集选项 —— 透传给 CrawlKit 的 acquisition options（CK-01）。
 * 本表只声明「要什么」，不声明「怎么抓」：selector/robots/限速/浏览器策略
 * 属于 CrawlKit 的执行细节，本项目不持有（见 EXT-CRAWLKIT 缺口清单）。
 */
export interface CrawlAcquisitionOptions {
  readonly detailFollow?: boolean;
  readonly maxItems?: number;
}

export interface CrawlSubmitRequest {
  /** 已登记源站 id；无登记源站时可不带（CrawlKit 侧 sourceId 可选）。 */
  readonly sourceId?: string;
  readonly url: string;
  /**
   * 请求关联 id。缺省由客户端生成。
   * 重试复用同一个 clientRef —— CrawlKit 必须按 clientRef 幂等去重，
   * 否则一次提交在网络抖动后会变成两个 job（EXT-CRAWLKIT CK-01 要求）。
   */
  readonly clientRef?: string;
  readonly options?: CrawlAcquisitionOptions;
}

export type CrawlJobStatus = 'QUEUED' | 'RUNNING' | 'COMPLETED';

export interface CrawlSubmitResponse {
  readonly jobId: string;
  readonly status: CrawlJobStatus;
}

// ---------------------------------------------------------------------------
// 结果（CK-02 / CK-03）
// ---------------------------------------------------------------------------

export type CrawlStatus = 'SUCCESS' | 'FAILED' | 'UNCHANGED';

/** 编码检测结果（CK-02）。本项目只用于存档留痕，不做编码分支处理。 */
export interface CrawlEncoding {
  readonly detected: 'unicode' | 'zawgyi' | 'mixed' | 'unknown';
  /** provider 未给置信度时为 null（不推断）。 */
  readonly confidence: number | null;
}

/** provider 未做抽取/无文档时的归一值。 */
export const UNKNOWN_ENCODING: CrawlEncoding = { detected: 'unknown', confidence: null };

export interface CrawlItem {
  readonly title: string;
  readonly url: string;
  /** 原文明确标注的日期。无法确定必须为 null —— 禁止推断（CK-02 关键语义）。 */
  readonly publishedAt: string | null;
  readonly excerpt: string | null;
}

/** CK-02 document：CrawlKit 抽取出的正文。缺失即 null，绝不由 title/items 拼凑。 */
export interface CrawlEvidenceDocument {
  readonly title: string | null;
  readonly text: string | null;
  /** 必须显式给出（允许 null）：字段缺失即契约不符，不能与「原文未标注」混同。 */
  readonly publishedAt: string | null;
  readonly canonicalUrl: string | null;
}

/**
 * 结果内嵌的失败详情：归一化类别 + provider 原始码。
 * provider 原始码只用于诊断留痕，禁止作为业务分支依据。
 */
export interface CrawlFailureDetail {
  readonly code: ProviderFailureCode;
  readonly providerCode: string | null;
  readonly message: string;
}

export interface CrawlResult {
  readonly jobId: string;
  readonly clientRef: string | null;
  readonly sourceId: string | null;
  readonly url: string;
  readonly status: CrawlStatus;
  readonly fetchedAt: Date;
  readonly contentType: string;
  /**
   * 原始证据的可寻址引用（CK-02 rawRef）。原始字节归 CrawlKit 保管，
   * 本项目存档只留引用与哈希 —— 不复制通用抓取证据。
   */
  readonly rawRef: string | null;
  /** 内容哈希（CK-03）：同一内容跨抓取同一哈希；处理台账幂等键的输入。 */
  readonly rawHash: string;
  readonly encoding: CrawlEncoding;
  readonly document: CrawlEvidenceDocument | null;
  readonly items: readonly CrawlItem[];
  /** status=FAILED 时的结构化原因（CK-06）；FAILED 而无原因即契约不符。 */
  readonly error?: CrawlFailureDetail;
}

// ---------------------------------------------------------------------------
// 源站健康（CK-04）—— 技术健康，不是编辑可信度
// ---------------------------------------------------------------------------

export type SourceHealthStatus = 'OK' | 'DEGRADED' | 'UNAVAILABLE' | 'UNKNOWN';

export interface SourceHealth {
  readonly sourceId: string;
  /** CK-04 的 current status。provider 未给即 UNKNOWN（不推断）。 */
  readonly status: SourceHealthStatus;
  readonly successRate: number;
  readonly consecutiveFail: number;
  readonly lastSuccessAt: Date | null;
  readonly lastError?: string;
}

// ---------------------------------------------------------------------------
// 消费方端口
// ---------------------------------------------------------------------------

/**
 * 适配器统一返回形状（L3 Pattern B）：
 * 成功带归一化后的值与关联 id，失败带归一化失败 —— 没有第三种形态，
 * 也没有「失败但返回一个大致能用的值」这种编造兜底。
 */
export type ProviderResult<T> =
  | {
      readonly ok: true;
      readonly value: T;
      readonly correlationId: string;
      readonly providerRequestId?: string;
    }
  | { readonly ok: false; readonly error: ProviderFailure };

/**
 * 抓取消费方端口。真实实现 CrawlKitClient、测试实现 MockCrawlerService
 * 共用同一套归一化/校验代码路径（Mock 走 fixtures 传输层）。
 *
 * 三个方法一律返回 ProviderResult：适配器只抛出归一化失败，绝不泄漏
 * provider 原始异常（L3 Pattern B）。
 */
export interface CrawlerService {
  submit(input: CrawlSubmitRequest): Promise<ProviderResult<CrawlSubmitResponse>>;
  /** 尚未产生结果（QUEUED/RUNNING）时 value 为 null —— 「暂无结果」不是失败。 */
  result(jobId: string): Promise<ProviderResult<CrawlResult | null>>;
  health(): Promise<ProviderResult<readonly SourceHealth[]>>;
  /** 版本/能力发现（CK-05）。组合根启动时应调用一次。 */
  capabilities(): Promise<ProviderResult<CrawlKitCapabilities>>;
}

/** 消费方可用的正文：CK-02 document.text；未抽取到即空串（不用 items 拼凑）。 */
export function documentTextOf(result: CrawlResult): string {
  return result.document?.text ?? '';
}

// ---------------------------------------------------------------------------
// 失败归一化（P2-05 九类）
// ---------------------------------------------------------------------------

/** 归一化后的失败类别。provider 特有异常一律收敛到这九类。 */
export const PROVIDER_FAILURE_CODES = [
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

export type ProviderFailureCode = (typeof PROVIDER_FAILURE_CODES)[number];

/** 可安全重试的类别。仅这三类属于「瞬时、幂等可重试」。 */
export const RETRYABLE_FAILURE_CODES: readonly ProviderFailureCode[] = [
  'UNAVAILABLE',
  'TIMEOUT',
  'RATE_LIMITED',
];

export interface ProviderFailure {
  readonly code: ProviderFailureCode;
  /** 面向排障的消息。不含 provider 堆栈，不编造影响范围。 */
  readonly message: string;
  readonly retryable: boolean;
  /** provider 自报错误码（CK-06），仅诊断留痕。 */
  readonly providerCode?: string;
  /** provider 自报 requestId（EXT 通用要求 §1）。 */
  readonly providerRequestId?: string;
  /** 本次调用的关联 id —— 重试期间保持不变。 */
  readonly correlationId: string;
  /** 仅 RATE_LIMITED 时由 Retry-After 解析。 */
  readonly retryAfterMs?: number;
  readonly httpStatus?: number;
  readonly details?: Readonly<Record<string, unknown>>;
}

export function failure(input: {
  code: ProviderFailureCode;
  message: string;
  correlationId: string;
  providerCode?: string | undefined;
  providerRequestId?: string | undefined;
  retryAfterMs?: number | undefined;
  httpStatus?: number | undefined;
  details?: Readonly<Record<string, unknown>> | undefined;
}): ProviderFailure {
  return {
    code: input.code,
    message: input.message,
    retryable: RETRYABLE_FAILURE_CODES.includes(input.code),
    correlationId: input.correlationId,
    ...(input.providerCode === undefined ? {} : { providerCode: input.providerCode }),
    ...(input.providerRequestId === undefined
      ? {}
      : { providerRequestId: input.providerRequestId }),
    ...(input.retryAfterMs === undefined ? {} : { retryAfterMs: input.retryAfterMs }),
    ...(input.httpStatus === undefined ? {} : { httpStatus: input.httpStatus }),
    ...(input.details === undefined ? {} : { details: input.details }),
  };
}

export function isRetryableFailure(f: ProviderFailure): boolean {
  return f.retryable;
}

// ---------------------------------------------------------------------------
// CK-06 → 九类映射表
// ---------------------------------------------------------------------------

export const CRAWLKIT_ERROR_CODES = [
  'INVALID_REQUEST',
  'ROBOTS_OR_POLICY_BLOCKED',
  'AUTH_REQUIRED',
  'CAPTCHA_OR_HUMAN_REQUIRED',
  'EXTRACTION_FAILED',
  'TIMEOUT',
  'RATE_LIMITED',
  'UNAVAILABLE',
  'CONTRACT_VERSION_UNSUPPORTED',
] as const;

export type CrawlKitErrorCode = (typeof CRAWLKIT_ERROR_CODES)[number];

interface ErrorMapping {
  readonly code: ProviderFailureCode;
  readonly retryable: boolean;
}

/**
 * CK-06 错误码 → 九类归一化。
 *
 * 判定要点（不可重试的语义拒绝全部收敛到 INVALID_REQUEST，providerCode 保留）：
 *   - ROBOTS_OR_POLICY_BLOCKED：站点策略拒绝，重试必然同样失败；
 *   - AUTH_REQUIRED / CAPTCHA_OR_HUMAN_REQUIRED：本项目不实现登录代理与验证码处理
 *     （AGENTS §6），因此是语义拒绝，不是瞬时故障 —— 绝不重试、绝不绕行；
 *   - EXTRACTION_FAILED：拿到了页面但没有可用证据 → 证据不足；
 *   - CONTRACT_VERSION_UNSUPPORTED：契约不符；
 *   - TIMEOUT / RATE_LIMITED / UNAVAILABLE：瞬时，可重试。
 */
export const CRAWLKIT_ERROR_MAP: Readonly<Record<CrawlKitErrorCode, ErrorMapping>> = {
  INVALID_REQUEST: { code: 'INVALID_REQUEST', retryable: false },
  ROBOTS_OR_POLICY_BLOCKED: { code: 'INVALID_REQUEST', retryable: false },
  AUTH_REQUIRED: { code: 'INVALID_REQUEST', retryable: false },
  CAPTCHA_OR_HUMAN_REQUIRED: { code: 'INVALID_REQUEST', retryable: false },
  EXTRACTION_FAILED: { code: 'STALE_OR_INSUFFICIENT', retryable: false },
  TIMEOUT: { code: 'TIMEOUT', retryable: true },
  RATE_LIMITED: { code: 'RATE_LIMITED', retryable: true },
  UNAVAILABLE: { code: 'UNAVAILABLE', retryable: true },
  CONTRACT_VERSION_UNSUPPORTED: { code: 'CONTRACT_MISMATCH', retryable: false },
};

function isKnownErrorCode(code: string): code is CrawlKitErrorCode {
  return (CRAWLKIT_ERROR_CODES as readonly string[]).includes(code);
}

export function isCrawlKitErrorCode(code: unknown): code is CrawlKitErrorCode {
  return typeof code === 'string' && isKnownErrorCode(code);
}

/**
 * provider 自报错误码归一化。
 * 未知码 → CONTRACT_MISMATCH（provider 契约漂移），providerCode 原样保留：
 * 不把没见过的码猜成可重试的瞬时故障。
 */
export function normalizeProviderErrorCode(providerCode: string | null): ErrorMapping {
  if (providerCode !== null && isKnownErrorCode(providerCode)) {
    return CRAWLKIT_ERROR_MAP[providerCode];
  }
  return { code: 'CONTRACT_MISMATCH', retryable: false };
}

// ---------------------------------------------------------------------------
// 证据可用性（本项目侧判定，不看 provider 自报的乐观结果）
// ---------------------------------------------------------------------------

/**
 * SUCCESS/UNCHANGED 结果的证据完整性检查（P2-03 failure handling：raw evidence missing）。
 * 返回 null 表示可用；返回字符串即不可用原因。
 *
 * 规则：
 *   - 必须给出内容哈希（CK-03）；没有哈希就无法与处理台账对齐，无法判重；
 *   - 必须有可寻址的原始证据：rawRef 或 document 至少其一（CK-02）——
 *     两者都没有时，本项目拿不到任何可复核内容，只能按完整性失败处理；
 *   - 抓取成功但 content type 缺失同样是契约不符。
 * 不通过时不返回任何「部分结果」：宁可没有结果，也不给出不可复核的证据。
 */
export function evidenceUnusableReason(result: {
  status: CrawlStatus;
  rawHash: string;
  rawRef: string | null;
  document: CrawlEvidenceDocument | null;
  contentType: string;
}): string | null {
  if (result.status === 'FAILED') return null;
  if (result.rawHash.trim() === '') {
    return '抓取结果缺少内容哈希（CK-03），无法与处理台账对齐或判重。';
  }
  if (result.contentType.trim() === '') {
    return '抓取结果缺少 content type（CK-02）。';
  }
  if (result.rawRef === null && result.document === null) {
    return '抓取结果既无 rawRef 也无 document（CK-02），原始证据不可寻址、不可复核。';
  }
  return null;
}
