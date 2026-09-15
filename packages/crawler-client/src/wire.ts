/**
 * CrawlKit 响应的运行时校验（P2-03 / AGENTS §7「每个新的 HTTP 边界都要运行时 schema 校验」）。
 *
 * 选型说明：本仓库依赖树里没有任何 schema 库（lockfile 无 zod/valibot），
 * 且 AGENTS §4 禁止在没有第二个真实实现前抽通用抽象。因此这里按「一个响应形状
 * 一个显式解析函数」手写校验，不引入第二套通用 schema 框架：
 *   - 校验与归一化在同一个函数里完成，返回的即是消费方类型（不会出现
 *     「接口 + 另一份会漂移的校验器」）；
 *   - 不给默认值兜底：该显式给出的字段（如 publishedAt）缺失即校验失败，
 *     而不是被静默补成 null —— 否则「原文未标注日期」与「provider 漏字段」
 *     就再也分不开了；
 *   - 校验失败一律由调用方归一为 CONTRACT_MISMATCH，不做部分接受。
 */

import {
  UNKNOWN_ENCODING,
  normalizeProviderErrorCode,
  type CrawlEvidenceDocument,
  type CrawlItem,
  type CrawlResult,
  type CrawlStatus,
  type CrawlSubmitResponse,
  type CrawlEncoding,
  type CrawlFailureDetail,
  type CrawlKitCapabilities,
  type SourceHealth,
  type SourceHealthStatus,
} from './contract.js';

export type ParseOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: readonly string[] };

const CRAWL_STATUSES: readonly CrawlStatus[] = ['SUCCESS', 'FAILED', 'UNCHANGED'];
const PENDING_STATUSES = ['QUEUED', 'RUNNING'] as const;
const HEALTH_STATUSES: readonly SourceHealthStatus[] = ['OK', 'DEGRADED', 'UNAVAILABLE', 'UNKNOWN'];
const ENCODINGS: readonly CrawlEncoding['detected'][] = ['unicode', 'zawgyi', 'mixed', 'unknown'];

/** 带时区的完整 ISO 时间戳 —— 不带时区的时间在本项目内不可判定，一律拒绝。 */
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
/** 原文标注日期：允许 YYYY-MM-DD 或含时间形式（原样透传，不重写格式）。 */
const ISO_DATE_OR_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim() !== '';
}

/** 可空字符串字段：null 或缺失按 null 归一，其余必须是字符串。 */
function nullableString(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  return typeof v === 'string' ? v : null;
}

function issues(prefix: string, list: readonly string[]): readonly string[] {
  return list.map((m) => `${prefix}${m}`);
}

/**
 * 空的响应体不算解析失败：HTTP 状态本身已表达错误（由错误映射处理）。
 * 非空但不是合法 JSON → 契约不符。
 */
function decodeJson(bodyText: string): { ok: true; body: unknown } | { ok: false; issue: string } {
  if (bodyText.trim() === '') return { ok: true, body: null };
  try {
    return { ok: true, body: JSON.parse(bodyText) as unknown };
  } catch {
    return { ok: false, issue: '响应体不是合法 JSON' };
  }
}

function parseErrorDetail(input: unknown, path: string): CrawlFailureDetail | string {
  if (!isRecord(input)) return `${path} 必须是 JSON 对象`;
  if (!isNonEmptyString(input['code'])) return `${path}.code 必须是非空字符串`;
  if (typeof input['message'] !== 'string') return `${path}.message 必须是字符串`;
  const mapped = normalizeProviderErrorCode(input['code']);
  return {
    code: mapped.code,
    providerCode: input['code'],
    message: input['message'],
  };
}

function parseItems(input: unknown, path: string): readonly CrawlItem[] | string {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) return `${path} 必须是数组`;
  const out: CrawlItem[] = [];
  for (const [i, raw] of input.entries()) {
    if (!isRecord(raw)) return `${path}[${i}] 必须是 JSON 对象`;
    if (!isNonEmptyString(raw['title'])) return `${path}[${i}].title 必须是非空字符串`;
    if (!isNonEmptyString(raw['url'])) return `${path}[${i}].url 必须是非空字符串`;
    // publishedAt 必须显式给出（允许 null）：缺失即无法区分「原文未标注」与「provider 漏字段」。
    if (!('publishedAt' in raw)) return `${path}[${i}].publishedAt 字段缺失（CK-02 要求显式给出，无日期时为 null）`;
    const publishedAt = raw['publishedAt'];
    if (publishedAt !== null && (typeof publishedAt !== 'string' || !ISO_DATE_OR_TIMESTAMP.test(publishedAt))) {
      return `${path}[${i}].publishedAt 必须是 null 或 ISO 日期字符串`;
    }
    const excerpt = raw['excerpt'];
    if (excerpt !== undefined && excerpt !== null && typeof excerpt !== 'string') {
      return `${path}[${i}].excerpt 必须是字符串或 null`;
    }
    out.push({
      title: raw['title'],
      url: raw['url'],
      publishedAt: publishedAt === null ? null : (publishedAt as string),
      excerpt: excerpt === undefined || excerpt === null ? null : (excerpt as string),
    });
  }
  return out;
}

function parseDocument(input: unknown, path: string): CrawlEvidenceDocument | null | string {
  if (input === undefined || input === null) return null;
  if (!isRecord(input)) return `${path} 必须是 JSON 对象`;
  if (!('publishedAt' in input)) {
    return `${path}.publishedAt 字段缺失（必须显式给出，未知日期为 null）`;
  }
  const publishedAt = input['publishedAt'];
  if (publishedAt !== null && (typeof publishedAt !== 'string' || !ISO_DATE_OR_TIMESTAMP.test(publishedAt))) {
    return `${path}.publishedAt 必须是 null 或 ISO 日期字符串`;
  }
  const title = input['title'];
  if (title !== undefined && title !== null && typeof title !== 'string') return `${path}.title 必须是字符串或 null`;
  const text = input['text'];
  if (text !== undefined && text !== null && typeof text !== 'string') return `${path}.text 必须是字符串或 null`;
  const canonicalUrl = input['canonicalUrl'];
  if (canonicalUrl !== undefined && canonicalUrl !== null && typeof canonicalUrl !== 'string') {
    return `${path}.canonicalUrl 必须是字符串或 null`;
  }
  return {
    title: nullableString(title),
    text: nullableString(text),
    publishedAt: publishedAt === null ? null : (publishedAt as string),
    canonicalUrl: nullableString(canonicalUrl),
  };
}

function parseEncoding(input: unknown, path: string): CrawlEncoding | string {
  if (input === undefined || input === null) return UNKNOWN_ENCODING;
  if (!isRecord(input)) return `${path} 必须是 JSON 对象`;
  const detected = input['detected'];
  if (typeof detected !== 'string' || !ENCODINGS.includes(detected as CrawlEncoding['detected'])) {
    return `${path}.detected 必须是 ${ENCODINGS.join(' | ')} 之一`;
  }
  const confidence = input['confidence'];
  if (confidence !== undefined && confidence !== null) {
    if (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      return `${path}.confidence 必须是 0..1 之间的数字或 null`;
    }
  }
  return {
    detected: detected as CrawlEncoding['detected'],
    confidence: typeof confidence === 'number' ? confidence : null,
  };
}

// ---------------------------------------------------------------------------
// 各响应形状
// ---------------------------------------------------------------------------

/** CK-01 提交响应。 */
export function parseSubmitResponse(bodyText: string): ParseOutcome<CrawlSubmitResponse> {
  const decoded = decodeJson(bodyText);
  if (!decoded.ok) return { ok: false, issues: [decoded.issue] };
  const body = decoded.body;
  if (!isRecord(body)) return { ok: false, issues: ['提交响应必须是 JSON 对象'] };
  if (!isNonEmptyString(body['jobId'])) return { ok: false, issues: ['jobId 必须是非空字符串'] };
  const status = body['status'];
  if (status !== 'QUEUED' && status !== 'RUNNING' && status !== 'COMPLETED') {
    return { ok: false, issues: ['status 必须是 QUEUED | RUNNING | COMPLETED 之一'] };
  }
  return { ok: true, value: { jobId: body['jobId'], status } };
}

/**
 * CK-02 结果响应。
 *   - status = QUEUED/RUNNING → 归一为 null（「暂无结果」，不是失败）；
 *   - status = SUCCESS/FAILED/UNCHANGED → 完整校验并归一化。
 */
export function parseResultResponse(bodyText: string): ParseOutcome<CrawlResult | null> {
  const decoded = decodeJson(bodyText);
  if (!decoded.ok) return { ok: false, issues: [decoded.issue] };
  const body = decoded.body;
  if (!isRecord(body)) return { ok: false, issues: ['结果响应必须是 JSON 对象'] };
  if (!isNonEmptyString(body['jobId'])) return { ok: false, issues: ['jobId 必须是非空字符串'] };

  const status = body['status'];
  if (typeof status === 'string' && (PENDING_STATUSES as readonly string[]).includes(status)) {
    return { ok: true, value: null };
  }
  if (typeof status !== 'string' || !CRAWL_STATUSES.includes(status as CrawlStatus)) {
    return {
      ok: false,
      issues: [`status 必须是 QUEUED | RUNNING | ${CRAWL_STATUSES.join(' | ')} 之一`],
    };
  }

  const collected: string[] = [];
  if (!isNonEmptyString(body['url'])) collected.push('url 必须是非空字符串');
  const fetchedAt = body['fetchedAt'];
  if (typeof fetchedAt !== 'string' || !ISO_TIMESTAMP.test(fetchedAt)) {
    collected.push('fetchedAt 必须是带时区的 ISO 8601 时间戳');
  }
  if (typeof body['contentType'] !== 'string') collected.push('contentType 必须是字符串');
  if (typeof body['rawHash'] !== 'string') collected.push('rawHash 必须是字符串');
  const rawRef = body['rawRef'];
  if (rawRef !== undefined && rawRef !== null && !isNonEmptyString(rawRef)) {
    collected.push('rawRef 必须是非空字符串或 null');
  }
  const sourceId = body['sourceId'];
  if (sourceId !== undefined && sourceId !== null && typeof sourceId !== 'string') {
    collected.push('sourceId 必须是字符串或 null');
  }
  const clientRef = body['clientRef'];
  if (clientRef !== undefined && clientRef !== null && typeof clientRef !== 'string') {
    collected.push('clientRef 必须是字符串或 null');
  }

  const encoding = parseEncoding(body['encoding'], 'encoding');
  if (typeof encoding === 'string') collected.push(encoding);
  const document = parseDocument(body['document'], 'document');
  if (typeof document === 'string') collected.push(document);
  const items = parseItems(body['items'], 'items');
  if (typeof items === 'string') collected.push(items);

  let detail: CrawlFailureDetail | undefined;
  const rawError = body['error'];
  if (rawError !== undefined && rawError !== null) {
    const parsed = parseErrorDetail(rawError, 'error');
    if (typeof parsed === 'string') collected.push(parsed);
    else detail = parsed;
  }
  // CK-06：不得把 CAPTCHA/登录要求藏在无原因的 FAILED 后面。
  if (status === 'FAILED' && !detail) {
    collected.push('status=FAILED 必须给出结构化 error（CK-06）');
  }

  if (collected.length > 0) return { ok: false, issues: collected };

  return {
    ok: true,
    value: {
      jobId: body['jobId'],
      clientRef: nullableString(clientRef),
      sourceId: nullableString(sourceId),
      url: body['url'] as string,
      status: status as CrawlStatus,
      fetchedAt: new Date(fetchedAt as string),
      contentType: body['contentType'] as string,
      rawRef: isNonEmptyString(rawRef) ? rawRef : null,
      rawHash: body['rawHash'] as string,
      encoding: encoding as CrawlEncoding,
      document: document as CrawlEvidenceDocument | null,
      items: items as readonly CrawlItem[],
      ...(detail === undefined ? {} : { error: detail }),
    },
  };
}

/** CK-04 源站健康。 */
export function parseHealthResponse(bodyText: string): ParseOutcome<readonly SourceHealth[]> {
  const decoded = decodeJson(bodyText);
  if (!decoded.ok) return { ok: false, issues: [decoded.issue] };
  const body = decoded.body;
  const rows = Array.isArray(body) ? body : isRecord(body) ? body['sources'] : null;
  if (!Array.isArray(rows)) return { ok: false, issues: ['健康响应必须是数组（或 { sources: [...] }）'] };

  const out: SourceHealth[] = [];
  const collected: string[] = [];
  rows.forEach((raw, i) => {
    const where = `[${i}]`;
    if (!isRecord(raw)) {
      collected.push(issues(where, ['必须是 JSON 对象']).join(''));
      return;
    }
    const rowIssues: string[] = [];
    if (!isNonEmptyString(raw['sourceId'])) rowIssues.push('sourceId 必须是非空字符串');
    const successRate = raw['successRate'];
    if (typeof successRate !== 'number' || !Number.isFinite(successRate) || successRate < 0 || successRate > 1) {
      rowIssues.push('successRate 必须是 0..1 之间的数字');
    }
    const consecutiveFail = raw['consecutiveFail'];
    if (typeof consecutiveFail !== 'number' || !Number.isInteger(consecutiveFail) || consecutiveFail < 0) {
      rowIssues.push('consecutiveFail 必须是非负整数');
    }
    const status = raw['status'];
    if (status !== undefined && status !== null && !HEALTH_STATUSES.includes(status as SourceHealthStatus)) {
      rowIssues.push(`status 必须是 ${HEALTH_STATUSES.join(' | ')} 之一`);
    }
    const lastSuccessAt = raw['lastSuccessAt'];
    if (lastSuccessAt !== undefined && lastSuccessAt !== null) {
      if (typeof lastSuccessAt !== 'string' || !ISO_TIMESTAMP.test(lastSuccessAt)) {
        rowIssues.push('lastSuccessAt 必须是 null 或带时区的 ISO 8601 时间戳');
      }
    }
    const lastError = raw['lastError'];
    if (lastError !== undefined && lastError !== null && typeof lastError !== 'string') {
      rowIssues.push('lastError 必须是字符串或 null');
    }
    if (rowIssues.length > 0) {
      for (const m of issues(where, rowIssues)) collected.push(m);
      return;
    }
    out.push({
      sourceId: raw['sourceId'] as string,
      status:
        status === undefined || status === null ? 'UNKNOWN' : (status as SourceHealthStatus),
      successRate: successRate as number,
      consecutiveFail: consecutiveFail as number,
      lastSuccessAt: typeof lastSuccessAt === 'string' ? new Date(lastSuccessAt) : null,
      ...(typeof lastError === 'string' ? { lastError } : {}),
    });
  });

  return collected.length > 0 ? { ok: false, issues: collected } : { ok: true, value: out };
}

/** CK-05 契约/能力。 */
export function parseCapabilitiesResponse(bodyText: string): ParseOutcome<CrawlKitCapabilities> {
  const decoded = decodeJson(bodyText);
  if (!decoded.ok) return { ok: false, issues: [decoded.issue] };
  const body = decoded.body;
  if (!isRecord(body)) return { ok: false, issues: ['能力响应必须是 JSON 对象'] };
  const collected: string[] = [];
  if (!isNonEmptyString(body['contractVersion'])) {
    collected.push('contractVersion 必须是非空字符串');
  }
  const modes = body['acquisitionModes'];
  if (!Array.isArray(modes) || !modes.every((m) => isNonEmptyString(m))) {
    collected.push('acquisitionModes 必须是非空字符串数组');
  }
  const status = body['status'];
  if (status !== undefined && status !== null && typeof status !== 'string') {
    collected.push('status 必须是字符串');
  }
  if (collected.length > 0) return { ok: false, issues: collected };
  return {
    ok: true,
    value: {
      contractVersion: body['contractVersion'] as string,
      acquisitionModes: modes as readonly string[],
      status: isNonEmptyString(status) && HEALTH_STATUSES.includes(status as SourceHealthStatus)
        ? (status as SourceHealthStatus)
        : 'UNKNOWN',
    },
  };
}
