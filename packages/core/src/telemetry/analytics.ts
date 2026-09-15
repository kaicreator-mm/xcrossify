/**
 * P0-07 埋点分流（通道一）— 去标识产品分析。
 *
 * 本通道的事件在结构上收不进两类东西：
 *   1. 用户原文（rawText / sourceText / 自由文本 reason / 带查询串的 path）；
 *   2. 稳定客户端身份（clientRef / sessionId / userId / ip / correlationId）。
 *
 * 实现方式是「白名单校验」而非黑名单：每个 kind 只允许契约列出的键，
 * 落库对象由校验器逐字段重建，调用方多给的任何键都被显式拒绝并给出
 * 确定性 reason —— 原文与身份不是「被过滤掉」，而是「根本进不来」。
 *
 * 因此 record 的入参签名刻意是 unknown：边界校验是运行时职责
 * （不以 TypeScript 断言充当运行时校验）；类型层契约体现在事件类型与
 * 读出侧 —— StampedAnalyticsEvent 上没有原文/身份字段的位置。
 *
 * 没有身份字段 ⇒ 事件之间无法被串成个体轨迹；单事件保留精确时间戳不构成
 * trajectory（需要逐日桶聚合的更强保证走 aggregate.ts 的 AggregateTelemetry）。
 *
 * 敏感凭据（password/OTP/支付/护照/政务账号）在本通道没有任何字段位，
 * 全部落入白名单拒绝路径 —— 结构性排除，不靠内容扫描。
 *
 * 原始文本的唯一合法去处是 audit.ts 的受限操作审计通道。
 */

// ---------------------------------------------------------------------------
// 事件契约
// ---------------------------------------------------------------------------

export type QueryChannel = 'ASSISTANT' | 'WEB' | 'API' | 'PUBLISH' | 'SERVICE';

export interface QueryAnalyticsEvent {
  readonly kind: 'QUERY';
  readonly hit: boolean;
  readonly channel: QueryChannel;
  /** 内容维度：查的是哪个 Subject —— 不是「谁在查」。 */
  readonly subjectId: string | null;
  /** 意图信号最强的品类（如长途巴士）单独标记，供线索分级直接消费。 */
  readonly strongIntent: 'BUS' | null;
}

export interface TranslationAnalyticsEvent {
  readonly kind: 'TRANSLATION';
  readonly sceneId: string;
  readonly hitRate: number;
  readonly handedToHuman: boolean;
}

export interface NoRecordAnalyticsEvent {
  readonly kind: 'NO_RECORD';
  readonly subjectId: string | null;
  /** 只能是编码（如 NO_CARDS / MONITOR_NO_DATE），不允许自由文本。 */
  readonly reason: string;
  /** 用户看到「无记录」之后的动作 —— 转线索/离开/换问法，事后由前端补记。 */
  readonly followUp: 'LEAD' | 'LEAVE' | 'REPHRASE' | null;
}

export interface ContentViewAnalyticsEvent {
  readonly kind: 'CONTENT_VIEW';
  /** 纯路径（'/rates/sesame'）。查询串/片段可携带原文与身份，一律拒收。 */
  readonly path: string;
  readonly subjectId: string | null;
}

export type AnalyticsEvent =
  | QueryAnalyticsEvent
  | TranslationAnalyticsEvent
  | NoRecordAnalyticsEvent
  | ContentViewAnalyticsEvent;

export type AnalyticsEventInput =
  | (QueryAnalyticsEvent & { readonly at?: Date })
  | (TranslationAnalyticsEvent & { readonly at?: Date })
  | (NoRecordAnalyticsEvent & { readonly at?: Date })
  | (ContentViewAnalyticsEvent & { readonly at?: Date });

export type StampedAnalyticsEvent = AnalyticsEvent & { readonly at: Date };

// ---------------------------------------------------------------------------
// 校验 —— 白名单制，确定性 reason，不抛错
// ---------------------------------------------------------------------------

export type AnalyticsRecordResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export type AnalyticsValidation =
  | { readonly ok: true; readonly event: AnalyticsEventInput }
  | { readonly ok: false; readonly reason: string };

const REASON_CODE = /^[A-Z0-9_]{1,64}$/;

/** 校验非法值的哨兵 —— 与「合法值 null」区分，避免用断言收窄类型。 */
const INVALID: unique symbol = Symbol('INVALID_ANALYTICS_FIELD');
type Field<T> = T | typeof INVALID;

function fail(reason: string): { readonly ok: false; readonly reason: string } {
  return { ok: false, reason };
}

function isQueryChannel(v: unknown): v is QueryChannel {
  switch (v) {
    case 'ASSISTANT':
    case 'WEB':
    case 'API':
    case 'PUBLISH':
    case 'SERVICE':
      return true;
    default:
      return false;
  }
}

function isStrongIntent(v: unknown): v is 'BUS' | null {
  return v === 'BUS' || v === null;
}

function isFollowUp(v: unknown): v is NoRecordAnalyticsEvent['followUp'] {
  return v === 'LEAD' || v === 'LEAVE' || v === 'REPHRASE' || v === null;
}

function entriesOf(input: unknown): readonly [string, unknown][] | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  return Object.entries(input);
}

/** 白名单外的第一个键名；无越界键返回 null。 */
function firstDisallowedKey(
  entries: readonly [string, unknown][],
  allowed: readonly string[],
): string | null {
  for (const [key] of entries) {
    if (!allowed.includes(key)) return key;
  }
  return null;
}

function boolField(map: ReadonlyMap<string, unknown>, key: string): Field<boolean> {
  const v = map.get(key);
  return typeof v === 'boolean' ? v : INVALID;
}

function stringField(
  map: ReadonlyMap<string, unknown>,
  key: string,
  maxLen: number,
): Field<string> {
  const v = map.get(key);
  if (typeof v !== 'string') return INVALID;
  if (v.length === 0 || v.length > maxLen) return INVALID;
  return v;
}

function nullableIdField(map: ReadonlyMap<string, unknown>, key: string): Field<string | null> {
  const v = map.get(key);
  if (v === null) return null;
  if (typeof v === 'string' && v.length > 0 && v.length <= 256) return v;
  return INVALID;
}

function atField(map: ReadonlyMap<string, unknown>): Field<Date | undefined> {
  const v = map.get('at');
  if (v === undefined) return undefined;
  if (v instanceof Date && Number.isFinite(v.getTime())) return v;
  return INVALID;
}

function withAt<E extends AnalyticsEvent>(
  map: ReadonlyMap<string, unknown>,
  event: E,
): AnalyticsValidation {
  const at = atField(map);
  if (at === INVALID) return fail('ANALYTICS_INVALID_FIELD:at');
  return { ok: true, event: at === undefined ? event : { ...event, at } };
}

function validateQuery(
  entries: readonly [string, unknown][],
  map: ReadonlyMap<string, unknown>,
): AnalyticsValidation {
  const bad = firstDisallowedKey(entries, [
    'kind',
    'hit',
    'channel',
    'subjectId',
    'strongIntent',
    'at',
  ]);
  if (bad) return fail(`ANALYTICS_FORBIDDEN_FIELD:${bad}`);

  const hit = boolField(map, 'hit');
  if (hit === INVALID) return fail('ANALYTICS_INVALID_FIELD:hit');

  const channel = map.get('channel');
  if (!isQueryChannel(channel)) return fail('ANALYTICS_INVALID_FIELD:channel');

  const subjectId = nullableIdField(map, 'subjectId');
  if (subjectId === INVALID) return fail('ANALYTICS_INVALID_FIELD:subjectId');

  const strongIntent = map.get('strongIntent');
  if (!isStrongIntent(strongIntent)) return fail('ANALYTICS_INVALID_FIELD:strongIntent');

  return withAt(map, { kind: 'QUERY', hit, channel, subjectId, strongIntent });
}

function validateTranslation(
  entries: readonly [string, unknown][],
  map: ReadonlyMap<string, unknown>,
): AnalyticsValidation {
  const bad = firstDisallowedKey(entries, ['kind', 'sceneId', 'hitRate', 'handedToHuman', 'at']);
  if (bad) return fail(`ANALYTICS_FORBIDDEN_FIELD:${bad}`);

  const sceneId = stringField(map, 'sceneId', 128);
  if (sceneId === INVALID) return fail('ANALYTICS_INVALID_FIELD:sceneId');

  const hitRate = map.get('hitRate');
  if (typeof hitRate !== 'number' || !Number.isFinite(hitRate) || hitRate < 0 || hitRate > 1) {
    return fail('ANALYTICS_INVALID_FIELD:hitRate');
  }

  const handedToHuman = boolField(map, 'handedToHuman');
  if (handedToHuman === INVALID) return fail('ANALYTICS_INVALID_FIELD:handedToHuman');

  return withAt(map, { kind: 'TRANSLATION', sceneId, hitRate, handedToHuman });
}

function validateNoRecord(
  entries: readonly [string, unknown][],
  map: ReadonlyMap<string, unknown>,
): AnalyticsValidation {
  const bad = firstDisallowedKey(entries, ['kind', 'subjectId', 'reason', 'followUp', 'at']);
  if (bad) return fail(`ANALYTICS_FORBIDDEN_FIELD:${bad}`);

  const subjectId = nullableIdField(map, 'subjectId');
  if (subjectId === INVALID) return fail('ANALYTICS_INVALID_FIELD:subjectId');

  const reason = map.get('reason');
  if (typeof reason !== 'string' || !REASON_CODE.test(reason)) {
    // 自由文本 reason 是原文偷渡的常见路径 —— 只收编码。
    return fail('ANALYTICS_INVALID_FIELD:reason');
  }

  const followUp = map.get('followUp');
  if (!isFollowUp(followUp)) return fail('ANALYTICS_INVALID_FIELD:followUp');

  return withAt(map, { kind: 'NO_RECORD', subjectId, reason, followUp });
}

function validateContentView(
  entries: readonly [string, unknown][],
  map: ReadonlyMap<string, unknown>,
): AnalyticsValidation {
  const bad = firstDisallowedKey(entries, ['kind', 'path', 'subjectId', 'at']);
  if (bad) return fail(`ANALYTICS_FORBIDDEN_FIELD:${bad}`);

  const path = map.get('path');
  if (
    typeof path !== 'string' ||
    !path.startsWith('/') ||
    path.length > 512 ||
    path.includes('?') ||
    path.includes('#')
  ) {
    return fail('ANALYTICS_INVALID_FIELD:path');
  }

  const subjectId = nullableIdField(map, 'subjectId');
  if (subjectId === INVALID) return fail('ANALYTICS_INVALID_FIELD:subjectId');

  return withAt(map, { kind: 'CONTENT_VIEW', path, subjectId });
}

/**
 * 运行时边界校验。白名单制：契约之外的任何键（rawText/sourceText/clientRef/
 * sessionId/password/…）一律 ANALYTICS_FORBIDDEN_FIELD；落库对象逐字段重建。
 */
export function validateAnalyticsEvent(input: unknown): AnalyticsValidation {
  const entries = entriesOf(input);
  if (!entries) return fail('ANALYTICS_NOT_AN_OBJECT');
  const map: ReadonlyMap<string, unknown> = new Map(entries);

  switch (map.get('kind')) {
    case 'QUERY':
      return validateQuery(entries, map);
    case 'TRANSLATION':
      return validateTranslation(entries, map);
    case 'NO_RECORD':
      return validateNoRecord(entries, map);
    case 'CONTENT_VIEW':
      return validateContentView(entries, map);
    default:
      return fail(`ANALYTICS_UNKNOWN_KIND:${String(map.get('kind'))}`);
  }
}

// ---------------------------------------------------------------------------
// 接口与实现
// ---------------------------------------------------------------------------

export interface ProductAnalytics {
  /**
   * 记录一条去标识分析事件。拒收不抛错（埋点不得阻塞业务链路），
   * 以结构化失败返回确定性 reason —— 违规事件绝不落库。
   */
  record(event: unknown): AnalyticsRecordResult;
}

/** 默认空实现：未注入时埋点静默丢弃；校验照常执行，契约反馈一致。 */
export class NullProductAnalytics implements ProductAnalytics {
  record(event: unknown): AnalyticsRecordResult {
    const result = validateAnalyticsEvent(event);
    return result.ok ? { ok: true } : result;
  }
}

/** 内存实现：测试与本地开发用。生产落库由组合根注入。 */
export class MemoryProductAnalytics implements ProductAnalytics {
  private readonly events: StampedAnalyticsEvent[] = [];

  record(event: unknown): AnalyticsRecordResult {
    const result = validateAnalyticsEvent(event);
    if (!result.ok) return result;
    const { at, ...rest } = result.event;
    this.events.push({ ...rest, at: at ?? new Date() });
    return { ok: true };
  }

  all(): readonly StampedAnalyticsEvent[] {
    return this.events;
  }

  byKind<K extends StampedAnalyticsEvent['kind']>(
    kind: K,
  ): readonly Extract<StampedAnalyticsEvent, { kind: K }>[] {
    const guard = (e: StampedAnalyticsEvent): e is Extract<StampedAnalyticsEvent, { kind: K }> =>
      e.kind === kind;
    return this.events.filter(guard);
  }
}
