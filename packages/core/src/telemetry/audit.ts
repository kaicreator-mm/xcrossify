/**
 * P0-07 埋点分流（通道二）— 受限操作审计。
 *
 * 这里是原始文本与关联 ID 的唯一合法去处：翻译原文（质量复核/争议追溯）、
 * 监测跳过的 URL 与细节（排障）。与产品分析通道的交换条件是两条显式边界，
 * 它们写在契约里，不是部署细节：
 *
 *   1. 保留边界 —— 每条事件自带 retentionDays（缺失即拒收），且不得超过
 *      sink 的 boundary.maxRetentionDays；purgeExpired 按事件自身保留期清除。
 *   2. 访问边界 —— 读取必须出示 AuditAccessGrant（角色 + 用途），角色不在
 *      boundary.accessRoles 内或用途为空，抛 AuditAccessDenied。
 *
 * 敏感凭据（password/OTP/支付/护照/政务账号）在本通道同样没有字段位：
 * 白名单校验把契约之外的键一律拒绝 —— 与产品分析通道同一套结构性排除。
 *
 * 注意：clientRef 只允许存在于本通道。把它复用为产品分析侧的身份
 * （correlation id as analytics identity）会被 analytics 白名单直接拒收。
 *
 * 持久化：生产实现是 store/prisma-store.ts 的 PrismaAuditLog（表
 * operational_audit_events），与产品分析侧（telemetry_events）物理分表 ——
 * 原文与关联 ID 既进不了分析表，也进不了分析通道的白名单。
 * 内存/空实现与持久化实现共用本文件的校验、访问与保留边界（同一契约）。
 */

// ---------------------------------------------------------------------------
// 边界契约
// ---------------------------------------------------------------------------

/** 审计读取角色。取值集合本身待隐私评审确认（human gate）。 */
export type AuditAccessRole = 'OPS' | 'PRIVACY_OFFICER';

/** sink 级边界：保留上限 + 允许读取的角色集合。 */
export interface AuditBoundary {
  readonly maxRetentionDays: number;
  readonly accessRoles: readonly AuditAccessRole[];
}

/**
 * 默认边界 —— 值是占位决策，需人类评审（human privacy gate）：
 * 90 天上限、OPS 与 PRIVACY_OFFICER 两个角色。
 */
export const DEFAULT_AUDIT_BOUNDARY: AuditBoundary = {
  maxRetentionDays: 90,
  accessRoles: ['OPS', 'PRIVACY_OFFICER'],
};

/** 一次审计读取授权：角色必须在边界内，用途必须非空。 */
export interface AuditAccessGrant {
  readonly role: AuditAccessRole;
  readonly purpose: string;
}

export class AuditAccessDenied extends Error {
  constructor(readonly grant: AuditAccessGrant) {
    super(`审计读取越权：role=${grant.role} purpose=${grant.purpose || '(空)'}`);
    this.name = 'AuditAccessDenied';
  }
}

/** 边界合法性：非法边界直接拒绝构造 sink（不猜默认值）。 */
export function assertValidAuditBoundary(boundary: AuditBoundary): void {
  if (!Number.isInteger(boundary.maxRetentionDays) || boundary.maxRetentionDays <= 0) {
    throw new Error(`审计边界非法：maxRetentionDays=${boundary.maxRetentionDays}`);
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 保留边界执行点：过期时间 = 事件时间 + 事件自带的保留天数。
 * 内存与持久化实现共用同一个式子 —— 落库的 expires_at 与内存判定的过期
 * 时刻必须一致，否则「同一条事件在两个实现里保留期不同」。
 */
export function expiresAtOf(event: StampedOperationalAuditEvent): Date {
  return new Date(event.at.getTime() + event.retentionDays * DAY_MS);
}

/**
 * 访问边界执行点：唯一的读取闸门，内存/空/持久化实现共用。
 * 角色不在 boundary.accessRoles 内、或用途声明为空 → AuditAccessDenied。
 */
export function assertAuditAccess(boundary: AuditBoundary, access: AuditAccessGrant): void {
  if (
    !boundary.accessRoles.includes(access.role) ||
    typeof access.purpose !== 'string' ||
    access.purpose.trim() === ''
  ) {
    throw new AuditAccessDenied(access);
  }
}

// ---------------------------------------------------------------------------
// 事件契约
// ---------------------------------------------------------------------------

/**
 * 翻译请求审计：原文与 clientRef 只存在于本通道。
 * 用途：交付质量复核、争议追溯、转人工后的处理依据。
 */
export interface TranslationRequestAuditEvent {
  readonly kind: 'TRANSLATION_REQUEST';
  readonly sceneId: string;
  /** 用户原文 —— 受限字段，只允许出现在本通道。 */
  readonly sourceText: string;
  readonly hitRate: number;
  readonly handedToHuman: boolean;
  /** 请求关联 ID —— 受限字段，禁止复用为产品分析身份。 */
  readonly clientRef: string;
  /** 每条事件显式声明保留天数；不得超过 sink 边界上限。 */
  readonly retentionDays: number;
}

/**
 * 桌面监测跳过审计：内容到达但无法产出卡片时的源站/URL/细节。
 * 用途：抽取规则排障。漏斗计数本身走产品分析通道的 NO_RECORD(reason=MONITOR_*)。
 */
export interface MonitorSkipAuditEvent {
  readonly kind: 'MONITOR_SKIP';
  readonly sourceId: string;
  readonly url: string;
  /** 只能是编码（MONITOR_TIER_NOT_ALLOWED 等），不允许自由文本。 */
  readonly reason: string;
  /** 排障细节（抽取错误消息等）—— 受限字段。 */
  readonly detail: string;
  readonly retentionDays: number;
}

export type OperationalAuditEvent = TranslationRequestAuditEvent | MonitorSkipAuditEvent;

export type OperationalAuditEventInput =
  | (TranslationRequestAuditEvent & { readonly at?: Date })
  | (MonitorSkipAuditEvent & { readonly at?: Date });

export type StampedOperationalAuditEvent = OperationalAuditEvent & { readonly at: Date };

// ---------------------------------------------------------------------------
// 校验 —— 白名单制 + 保留边界，确定性 reason，不抛错
// ---------------------------------------------------------------------------

export type AuditRecordResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export type AuditValidation =
  | { readonly ok: true; readonly event: OperationalAuditEventInput }
  | { readonly ok: false; readonly reason: string };

const REASON_CODE = /^[A-Z0-9_]{1,64}$/;
const INVALID: unique symbol = Symbol('INVALID_AUDIT_FIELD');
type Field<T> = T | typeof INVALID;

function fail(reason: string): { readonly ok: false; readonly reason: string } {
  return { ok: false, reason };
}

function entriesOf(input: unknown): readonly [string, unknown][] | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  return Object.entries(input);
}

function firstDisallowedKey(
  entries: readonly [string, unknown][],
  allowed: readonly string[],
): string | null {
  for (const [key] of entries) {
    if (!allowed.includes(key)) return key;
  }
  return null;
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

/** 允许空串的文本字段（如排障 detail 可以为空）。 */
function textField(
  map: ReadonlyMap<string, unknown>,
  key: string,
  maxLen: number,
): Field<string> {
  const v = map.get(key);
  if (typeof v !== 'string') return INVALID;
  if (v.length > maxLen) return INVALID;
  return v;
}

function hitRateField(map: ReadonlyMap<string, unknown>): Field<number> {
  const v = map.get('hitRate');
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) return INVALID;
  return v;
}

function boolField(map: ReadonlyMap<string, unknown>, key: string): Field<boolean> {
  const v = map.get(key);
  return typeof v === 'boolean' ? v : INVALID;
}

function atField(map: ReadonlyMap<string, unknown>): Field<Date | undefined> {
  const v = map.get('at');
  if (v === undefined) return undefined;
  if (v instanceof Date && Number.isFinite(v.getTime())) return v;
  return INVALID;
}

/**
 * 保留期校验：缺失 / 非正整数 / 超过边界上限分别给出确定性 reason。
 * 「retention missing」是确定失败，不是默认可选项。
 */
function retentionDaysField(
  map: ReadonlyMap<string, unknown>,
  boundary: AuditBoundary,
): number | { readonly ok: false; readonly reason: string } {
  if (!map.has('retentionDays')) return fail('AUDIT_RETENTION_MISSING:retentionDays');
  const v = map.get('retentionDays');
  if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) {
    return fail('AUDIT_INVALID_FIELD:retentionDays');
  }
  if (v > boundary.maxRetentionDays) {
    return fail(`AUDIT_RETENTION_EXCEEDS_MAX:maxRetentionDays=${boundary.maxRetentionDays}`);
  }
  return v;
}

function withAt<E extends OperationalAuditEvent>(
  map: ReadonlyMap<string, unknown>,
  event: E,
): AuditValidation {
  const at = atField(map);
  if (at === INVALID) return fail('AUDIT_INVALID_FIELD:at');
  return { ok: true, event: at === undefined ? event : { ...event, at } };
}

function validateTranslationRequest(
  entries: readonly [string, unknown][],
  map: ReadonlyMap<string, unknown>,
  boundary: AuditBoundary,
): AuditValidation {
  const bad = firstDisallowedKey(entries, [
    'kind',
    'sceneId',
    'sourceText',
    'hitRate',
    'handedToHuman',
    'clientRef',
    'retentionDays',
    'at',
  ]);
  if (bad) return fail(`AUDIT_FORBIDDEN_FIELD:${bad}`);

  const sceneId = stringField(map, 'sceneId', 128);
  if (sceneId === INVALID) return fail('AUDIT_INVALID_FIELD:sceneId');

  const sourceText = stringField(map, 'sourceText', 4000);
  if (sourceText === INVALID) return fail('AUDIT_INVALID_FIELD:sourceText');

  const hitRate = hitRateField(map);
  if (hitRate === INVALID) return fail('AUDIT_INVALID_FIELD:hitRate');

  const handedToHuman = boolField(map, 'handedToHuman');
  if (handedToHuman === INVALID) return fail('AUDIT_INVALID_FIELD:handedToHuman');

  const clientRef = stringField(map, 'clientRef', 128);
  if (clientRef === INVALID) return fail('AUDIT_INVALID_FIELD:clientRef');

  const retentionDays = retentionDaysField(map, boundary);
  if (typeof retentionDays !== 'number') return retentionDays;

  return withAt(map, {
    kind: 'TRANSLATION_REQUEST',
    sceneId,
    sourceText,
    hitRate,
    handedToHuman,
    clientRef,
    retentionDays,
  });
}

function validateMonitorSkip(
  entries: readonly [string, unknown][],
  map: ReadonlyMap<string, unknown>,
  boundary: AuditBoundary,
): AuditValidation {
  const bad = firstDisallowedKey(entries, [
    'kind',
    'sourceId',
    'url',
    'reason',
    'detail',
    'retentionDays',
    'at',
  ]);
  if (bad) return fail(`AUDIT_FORBIDDEN_FIELD:${bad}`);

  const sourceId = stringField(map, 'sourceId', 128);
  if (sourceId === INVALID) return fail('AUDIT_INVALID_FIELD:sourceId');

  const url = stringField(map, 'url', 1024);
  if (url === INVALID) return fail('AUDIT_INVALID_FIELD:url');

  const reason = map.get('reason');
  if (typeof reason !== 'string' || !REASON_CODE.test(reason)) {
    return fail('AUDIT_INVALID_FIELD:reason');
  }

  const detail = textField(map, 'detail', 1000);
  if (detail === INVALID) return fail('AUDIT_INVALID_FIELD:detail');

  const retentionDays = retentionDaysField(map, boundary);
  if (typeof retentionDays !== 'number') return retentionDays;

  return withAt(map, { kind: 'MONITOR_SKIP', sourceId, url, reason, detail, retentionDays });
}

/** 运行时边界校验：白名单键 + 字段形状 + 保留边界，全部通过才允许落库。 */
export function validateOperationalAuditEvent(
  input: unknown,
  boundary: AuditBoundary,
): AuditValidation {
  const entries = entriesOf(input);
  if (!entries) return fail('AUDIT_NOT_AN_OBJECT');
  const map: ReadonlyMap<string, unknown> = new Map(entries);

  switch (map.get('kind')) {
    case 'TRANSLATION_REQUEST':
      return validateTranslationRequest(entries, map, boundary);
    case 'MONITOR_SKIP':
      return validateMonitorSkip(entries, map, boundary);
    default:
      return fail(`AUDIT_UNKNOWN_KIND:${String(map.get('kind'))}`);
  }
}

// ---------------------------------------------------------------------------
// 接口与实现
// ---------------------------------------------------------------------------

/**
 * 给校验通过的事件补上事件时间（未给则取当前时刻）。
 * 内存与持久化实现共用：读取侧回填的 at 必须是写入时确定的那个值。
 */
export function stampOperationalAuditEvent(
  input: OperationalAuditEventInput,
  now: Date = new Date(),
): StampedOperationalAuditEvent {
  const { at, ...rest } = input;
  return { ...rest, at: at ?? now };
}

export interface OperationalAudit {
  /** 本 sink 的保留/访问边界 —— 契约的一部分，显式可查。 */
  readonly boundary: AuditBoundary;
  /**
   * 记录一条受限审计事件。拒收不抛错，以结构化失败返回确定性 reason。
   *
   * 返回类型是「同步结果或 Promise」：内存实现同步返回（校验反馈即结果），
   * 持久化实现必须落库，只能异步。异步实现约定**永不 reject** ——
   * 埋点不得阻塞业务链路，也不得给未 await 的调用点制造未处理拒绝。
   */
  record(event: unknown): AuditRecordResult | Promise<AuditRecordResult>;
  /**
   * 唯一的读取路径，强制出示 AuditAccessGrant（角色 + 用途）。
   * 越权在读任何一行之前抛 AuditAccessDenied —— 越权者拿不到「空结果」这种
   * 模糊反馈，也就分不清「没有数据」与「没权限」。
   */
  entries(
    access: AuditAccessGrant,
  ): readonly StampedOperationalAuditEvent[] | Promise<readonly StampedOperationalAuditEvent[]>;
  /** 保留边界执行：清除已过期条目，返回清除条数。 */
  purgeExpired(now?: Date): number | Promise<number>;
}

/** 默认空实现：未注入时审计事件静默丢弃；校验照常执行，契约反馈一致。 */
export class NullOperationalAudit implements OperationalAudit {
  constructor(readonly boundary: AuditBoundary = DEFAULT_AUDIT_BOUNDARY) {
    assertValidAuditBoundary(boundary);
  }

  record(event: unknown): AuditRecordResult {
    const result = validateOperationalAuditEvent(event, this.boundary);
    return result.ok ? { ok: true } : result;
  }

  /** 没有持久化就没有可读行；但读取闸门照常执行 —— 授权检查不属于落库细节。 */
  entries(access: AuditAccessGrant): readonly StampedOperationalAuditEvent[] {
    assertAuditAccess(this.boundary, access);
    return [];
  }

  purgeExpired(_now: Date = new Date()): number {
    return 0;
  }
}

/** 内存实现：测试与本地开发用。生产落库由组合根注入。 */
export class MemoryOperationalAudit implements OperationalAudit {
  private readonly events: StampedOperationalAuditEvent[] = [];

  constructor(readonly boundary: AuditBoundary = DEFAULT_AUDIT_BOUNDARY) {
    assertValidAuditBoundary(boundary);
  }

  record(event: unknown): AuditRecordResult {
    const result = validateOperationalAuditEvent(event, this.boundary);
    if (!result.ok) return result;
    this.events.push(stampOperationalAuditEvent(result.event));
    return { ok: true };
  }

  /**
   * 读取入口 —— 唯一的读取路径，强制出示授权：
   * 角色不在 boundary.accessRoles 内、或用途声明为空，抛 AuditAccessDenied。
   */
  entries(access: AuditAccessGrant): readonly StampedOperationalAuditEvent[] {
    assertAuditAccess(this.boundary, access);
    return [...this.events];
  }

  /** 保留边界执行：清除「at + retentionDays」已过期的条目，返回清除条数。 */
  purgeExpired(now: Date = new Date()): number {
    const keep = this.events.filter((e) => expiresAtOf(e).getTime() > now.getTime());
    const removed = this.events.length - keep.length;
    this.events.length = 0;
    this.events.push(...keep);
    return removed;
  }
}
