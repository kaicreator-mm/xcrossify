/**
 * P4-04 — 任务域 DTO 的 Web 侧消费契约与运行时守卫。
 *
 * Web 只消费 apps/api 任务域端点的 JSON 投影（GET/POST /api/task/packs*、
 * /api/task/context），不直连存储（铁律 7），也不 import packages/life-task
 * （运行时合同仍归该包所有，Web 侧按 P4-03 约定持有同名 key 的文案层副本）。
 *
 * 这里按 L3 Pattern A 的精神做最小运行时形状守卫（不用 TypeScript 断言代替
 * 校验，AGENTS.md §7）：形状不满足一律按「服务不可用」确定性降级渲染，
 * 绝不把未知形状当成任务数据编造进度。步骤状态 / stepId / titleKey /
 * entryKey 等语言中性 key 不在此处枚举校验 —— 未知 key 由展示层原样透传
 * （铁律 6：未知保持未知）。
 */

/** 任务步骤（GET /api/task/packs/:userId 的 packView 步骤投影，已按 order 排序）。 */
export interface TaskStepDto {
  readonly id: string;
  readonly packId: string;
  readonly order: number;
  readonly titleKey: string;
  readonly state: string;
  readonly blockedReason: string | null;
}

/** 任务包视图（packView）。 */
export interface TaskPackDto {
  readonly id: string;
  readonly version: number;
  readonly titleKey: string;
  readonly steps: readonly TaskStepDto[];
}

/** summarizeTaskPack 的读取时现算进度（不落库、不由 Web 推断）。 */
export interface TaskProgressDto {
  readonly total: number;
  readonly todo: number;
  readonly inProgress: number;
  readonly done: number;
  readonly blocked: number;
  readonly isComplete: boolean;
  /** 第一个非 DONE 步骤（续做锚点）；全部完成时为 null。 */
  readonly currentStepId: string | null;
  readonly blockedStepIds: readonly string[];
}

/** GET /api/task/packs/:userId 与 POST /api/task/packs 的公共载荷。 */
export interface TaskPackSummaryDto {
  readonly pack: TaskPackDto;
  readonly progress: TaskProgressDto;
  /** 仅 POST 创建响应携带：false = 幂等重放（同一内容已存在）。 */
  readonly changed?: boolean;
}

/** GET/PUT /api/task/context 的上下文 DTO（Web 只读消费）。 */
export interface UserContextDto {
  readonly preferredLanguage: string;
  readonly nationality: string | null;
  readonly arrivalDate: string | null;
  readonly sim: { readonly state: string; readonly providerLabel?: string };
  readonly payment: { readonly state: string; readonly availableMethods: readonly string[] };
}

/** POST .../steps/:stepId/assemble 的任务域投影载荷。 */
export interface StepAssembleDto {
  readonly packId: string;
  readonly stepId: string;
  readonly step: Record<string, unknown>;
  /** 装配体按步骤各异；展示层经 readDestinationAssembly 等窄读取器消费。 */
  readonly assembly: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// 基础类型判定（内部）
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function nullableString(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

// ---------------------------------------------------------------------------
// 形状守卫（运行时唯一校验点；失败 → 调用方确定性降级）
// ---------------------------------------------------------------------------

export function isTaskStepDto(value: unknown): value is TaskStepDto {
  if (!isRecord(value)) return false;
  return (
    asString(value['id']) !== null &&
    asString(value['packId']) !== null &&
    asNumber(value['order']) !== null &&
    asString(value['titleKey']) !== null &&
    asString(value['state']) !== null &&
    nullableString(value['blockedReason'])
  );
}

export function isTaskPackDto(value: unknown): value is TaskPackDto {
  if (!isRecord(value)) return false;
  return (
    asString(value['id']) !== null &&
    asNumber(value['version']) !== null &&
    asString(value['titleKey']) !== null &&
    Array.isArray(value['steps']) &&
    value['steps'].every((step) => isTaskStepDto(step))
  );
}

export function isTaskProgressDto(value: unknown): value is TaskProgressDto {
  if (!isRecord(value)) return false;
  return (
    asNumber(value['total']) !== null &&
    asNumber(value['todo']) !== null &&
    asNumber(value['inProgress']) !== null &&
    asNumber(value['done']) !== null &&
    asNumber(value['blocked']) !== null &&
    typeof value['isComplete'] === 'boolean' &&
    nullableString(value['currentStepId']) &&
    isStringArray(value['blockedStepIds'])
  );
}

export function isTaskPackSummaryDto(value: unknown): value is TaskPackSummaryDto {
  if (!isRecord(value)) return false;
  return isTaskPackDto(value['pack']) && isTaskProgressDto(value['progress']);
}

export function isUserContextDto(value: unknown): value is UserContextDto {
  if (!isRecord(value)) return false;
  const sim = value['sim'];
  const payment = value['payment'];
  if (!isRecord(sim) || asString(sim['state']) === null) return false;
  if (!isRecord(payment) || asString(payment['state']) === null) return false;
  if (sim['providerLabel'] !== undefined && asString(sim['providerLabel']) === null) return false;
  if (!isStringArray(payment['availableMethods'])) return false;
  const locations = value['locations'];
  if (!isRecord(locations)) return false;
  const locationOk = (loc: unknown): boolean => {
    if (loc === null) return true;
    return isRecord(loc) && asString(loc['provider']) !== null && asString(loc['id']) !== null;
  };
  return (
    asString(value['preferredLanguage']) !== null &&
    nullableString(value['nationality']) &&
    nullableString(value['arrivalDate']) &&
    locationOk(locations['current']) &&
    locationOk(locations['home']) &&
    locationOk(locations['office'])
  );
}

export function isContextEnvelopeDto(value: unknown): value is { readonly context: UserContextDto } {
  return isRecord(value) && isUserContextDto(value['context']);
}

export function isStepAssembleDto(value: unknown): value is StepAssembleDto {
  if (!isRecord(value)) return false;
  return (
    asString(value['packId']) !== null &&
    asString(value['stepId']) !== null &&
    isRecord(value['step']) &&
    isRecord(value['assembly'])
  );
}

// ---------------------------------------------------------------------------
// 目的地装配的窄读取器（GET_TO_DESTINATION 装配体的最小展示投影）
// ---------------------------------------------------------------------------

/** 语言中性展示条目（entryKey/kind + 运行时值）。 */
export interface DisplayEntryDto {
  readonly entryKey: string;
  readonly kind: string;
  readonly value: string;
}

/** 目的地歧义候选（displayName/localName 为 CLP 归一化展示名，运行时数据）。 */
export interface DisambiguationOptionDto {
  readonly optionKey: string;
  readonly displayName: string;
  readonly localName: string | null;
}

export interface DestinationAssemblyView {
  /** 语言中性解析结果 key；缺失为 null（展示层跳过）。 */
  readonly resolution: string | null;
  readonly entries: readonly DisplayEntryDto[];
  readonly options: readonly DisambiguationOptionDto[];
}

function readDisplayEntries(value: unknown): readonly DisplayEntryDto[] {
  if (!Array.isArray(value)) return [];
  const entries: DisplayEntryDto[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const entryKey = asString(item['entryKey']);
    const kind = asString(item['kind']);
    const entryValue = asString(item['value']);
    if (entryKey !== null && kind !== null && entryValue !== null) {
      entries.push({ entryKey, kind, value: entryValue });
    }
  }
  return entries;
}

function readDisambiguationOptions(value: unknown): readonly DisambiguationOptionDto[] {
  if (!Array.isArray(value)) return [];
  const options: DisambiguationOptionDto[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const optionKey = asString(item['optionKey']);
    const displayName = asString(item['displayName']);
    if (optionKey === null || displayName === null) continue;
    const localName = item['localName'];
    options.push({
      optionKey,
      displayName,
      localName: typeof localName === 'string' ? localName : null,
    });
  }
  return options;
}

/** 从装配体读取目的地展示视图；任何字段形状不符都按缺失处理（不编造）。 */
export function readDestinationAssembly(assembly: unknown): DestinationAssemblyView {
  const record = isRecord(assembly) ? assembly : {};
  const destination = isRecord(record['destination']) ? record['destination'] : null;
  return {
    resolution: asString(record['resolution']),
    entries: destination === null ? [] : readDisplayEntries(destination['entries']),
    options: isRecord(record['disambiguation'])
      ? readDisambiguationOptions(record['disambiguation']['options'])
      : [],
  };
}
