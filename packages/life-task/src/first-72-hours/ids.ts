/**
 * First72 词表 —— 步骤、顺序、前提、场景与语言中性 key（P3-01，HIGH）。
 *
 * 这里只放「名字」，不放语义实现：
 *   - 五步的顺序是唯一事实来源，order 由下标推出（步骤顺序即优先级）；
 *   - titleKey / labelKey 一律由 slug 拼出，域内不出现任何面向用户的文案
 *     （L3 P3-01 Failure handling：语言字符串混入语义即失败）；
 *   - 步骤输入/输出 schema 不在本文件预先发明 —— 那是 P3-02..06 各自的契约。
 *
 * 明确不做（AGENTS.md §4 / L3 Do not）：不做通用 workflow 定义语言或编排引擎；
 * 五步就是「静态数据 + 纯函数」的显式组合。
 */

import type { LocationRef } from '../context/location-ref.js';

export const FIRST72_PACK_ID = 'first-72-hours';

/** 定义版本：定义（步骤/证据要求/动作卡）变动时递增，便于回溯用户看到的是哪一版。 */
export const FIRST72_PACK_VERSION = 1;

export const FIRST72_PACK_TITLE_KEY = 'first72.pack.title';

/**
 * 五步的规范顺序（PRD §7 Task Pack A）。
 * 顺序即优先级：GET_CONNECTED 是一切的前置（没有可用网络，后续提示都无法送达）。
 */
export const FIRST72_STEP_IDS = [
  'GET_CONNECTED',
  'GET_TO_DESTINATION',
  'MONEY',
  'COMMUNICATE',
  'CURRENT_SITUATION',
] as const;

export type First72StepId = (typeof FIRST72_STEP_IDS)[number];

/** key 前缀用的步骤别名（只允许小写 ASCII 与下划线，语言中性）。 */
export const FIRST72_STEP_SLUGS: Readonly<Record<First72StepId, string>> = {
  GET_CONNECTED: 'connect',
  GET_TO_DESTINATION: 'destination',
  MONEY: 'money',
  COMMUNICATE: 'communicate',
  CURRENT_SITUATION: 'situation',
};

/** 展示顺序：1 起连续，由 FIRST72_STEP_IDS 的下标推出（不另存一份表）。 */
export function first72StepOrder(stepId: First72StepId): number {
  return FIRST72_STEP_IDS.indexOf(stepId) + 1;
}

export function first72StepSlug(stepId: First72StepId): string {
  return FIRST72_STEP_SLUGS[stepId];
}

export function first72StepTitleKey(stepId: First72StepId): string {
  return `first72.${first72StepSlug(stepId)}.title`;
}

/** 语言中性 key 的唯一拼法：first72.<slug>.<path>（P4-03 词典负责出文案）。 */
export function first72Key(stepId: First72StepId, path: string): string {
  return `first72.${first72StepSlug(stepId)}.${path}`;
}

// ---------------------------------------------------------------------------
// 前提（prerequisite）
// ---------------------------------------------------------------------------

/**
 * 由 UserContext 推导的就绪前提。
 * 前提只用于「标记与提示」（哪些动作已经不需要做、这一步是否已经具备条件），
 * 绝不改变步骤状态、绝不阻断任务包（L3 P3-01 Failure handling：
 * 「隐藏的可选步骤阻断整个包」是必须避免的失败模式）。
 */
export const FIRST72_PREREQUISITE_IDS = [
  'SIM_READY',
  'PAYMENT_READY',
  'CASH_AVAILABLE',
  'CURRENT_LOCATION_KNOWN',
  'DESTINATION_KNOWN',
  'ARRIVAL_RECORDED',
] as const;

export type First72PrerequisiteId = (typeof FIRST72_PREREQUISITE_IDS)[number];

/** 前提判定结果：四态，缺信息一律 UNKNOWN（不假装满足，也不假装不满足）。 */
export const FIRST72_PREREQUISITE_STATES = ['SATISFIED', 'PARTIAL', 'UNSATISFIED', 'UNKNOWN'] as const;

export type First72PrerequisiteState = (typeof FIRST72_PREREQUISITE_STATES)[number];

/** 步骤就绪度（展示/排序用，不是门禁）：由该步声明的前提状态聚合而来。 */
export const FIRST72_STEP_READINESS = ['READY', 'PARTIAL', 'UNKNOWN', 'NOT_READY'] as const;

export type First72StepReadiness = (typeof FIRST72_STEP_READINESS)[number];

// ---------------------------------------------------------------------------
// 步骤词汇
// ---------------------------------------------------------------------------

/**
 * 目的地解析结果 —— City Location 适配器（P2-01）归一化后的取值（P3-03 负责映射）。
 * 平台不重新 canonicalize 地点，只对「解析到了什么」做确定性路由。
 */
export const FIRST72_DESTINATION_RESOLUTIONS = [
  'EXACT_ONE',
  'AMBIGUOUS',
  'NO_MATCH',
  'STALE',
  'PROVIDER_UNAVAILABLE',
] as const;

export type First72DestinationResolution = (typeof FIRST72_DESTINATION_RESOLUTIONS)[number];

export function isFirst72DestinationResolution(value: unknown): value is First72DestinationResolution {
  return typeof value === 'string' && (FIRST72_DESTINATION_RESOLUTIONS as readonly string[]).includes(value);
}

/**
 * COMMUNICATE 的场景集合（PRD §7.5）。每个场景对应一组语言中性的上下文 key，
 * 由 P3-05 交给 YISHU 作为翻译上下文（受保护值另行声明）。
 */
export const FIRST72_COMMUNICATE_SCENARIOS = [
  'TAXI',
  'HOTEL',
  'LANDLORD',
  'MERCHANT',
  'REPAIR',
  'SERVICE_COUNTER',
] as const;

export type First72CommunicateScenario = (typeof FIRST72_COMMUNICATE_SCENARIOS)[number];

export function isFirst72CommunicateScenario(value: unknown): value is First72CommunicateScenario {
  return typeof value === 'string' && (FIRST72_COMMUNICATE_SCENARIOS as readonly string[]).includes(value);
}

/** 场景 → 必需的翻译上下文 key（语言中性；用户可见文案在 P4-03 词典）。 */
export const FIRST72_COMMUNICATE_CONTEXT_KEYS: Readonly<
  Record<First72CommunicateScenario, readonly string[]>
> = {
  TAXI: ['translate.context.pickup', 'translate.context.destination', 'translate.context.fare'],
  HOTEL: ['translate.context.booking', 'translate.context.address', 'translate.context.room_issue'],
  LANDLORD: ['translate.context.address', 'translate.context.rent', 'translate.context.deposit'],
  MERCHANT: ['translate.context.item', 'translate.context.price', 'translate.context.payment_method'],
  REPAIR: ['translate.context.address', 'translate.context.issue', 'translate.context.appointment'],
  SERVICE_COUNTER: ['translate.context.service', 'translate.context.document', 'translate.context.queue'],
};

/**
 * LocationRef 的同一性判定：只认 (provider, id)，不比较 label。
 * label 是「用户语言下的展示文本」，非权威、不作为匹配依据（context/location-ref.ts）。
 */
export function isSameLocationRef(left: LocationRef, right: LocationRef): boolean {
  return left.provider === right.provider && left.id === right.id;
}
