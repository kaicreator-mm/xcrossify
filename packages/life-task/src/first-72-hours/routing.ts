/**
 * First72 路由决策表（P3-01，HIGH）—— 类型化数据 + 静态组合，没有规则引擎。
 *
 * 每张表只回答一个问题：「现在该把用户指向哪张动作卡 / 哪个交接」。
 * 表的条件值全部由本文件的 `first72*RoutingFacts` 从**本地事实与本地证据**算出，
 * 实现方不得把 provider/LLM 自报的「已核实 / 最新」塞进条件（P1-05 铁律）。
 *
 * 与各步实现的分工：
 *   - 本文件冻结「路由词汇与优先级」；
 *   - P3-02..06 负责把外部结果映射成条件取值，并产出真正的动作卡载荷；
 *   - CURRENT_SITUATION 的严重度/可行动性（severity / actionability）词汇由 P3-06
 *     冻结，本文件只决定「是否进入本步的展示路径」。
 */

import { SUPPORTED_LANGUAGE_SCHEMA } from '../context/language.js';
import type { ReadinessState, PaymentMethodKind } from '../context/user-context.js';
import type { LocationRef } from '../context/location-ref.js';
import { checkEvidenceRequirements } from '../evidence/requirement.js';
import type { EvidenceRef } from '../evidence/ref.js';
import { defineDecisionTable, type ConditionValue, type DecisionTable } from '../validators/decision-table.js';
import {
  isFirst72CommunicateScenario,
  isFirst72DestinationResolution,
  isSameLocationRef,
} from './ids.js';
import {
  FIRST72_CONNECT_GUIDE_REQUIREMENT,
  FIRST72_MONEY_RATE_REQUIREMENT,
  FIRST72_SITUATION_EVENT_REQUIREMENT,
} from './evidence.js';

// ---------------------------------------------------------------------------
// GET_CONNECTED
// ---------------------------------------------------------------------------

export type First72ConnectCondition = 'simState' | 'guideEvidenceCurrent';

export type First72ConnectAction =
  | 'SHOW_GROUNDED_SIM_GUIDE'
  | 'CHECK_MOBILE_DATA'
  | 'RESUME_SIM_SETUP'
  | 'GUIDE_SIM_OPTIONS'
  | 'ASK_HUMAN';

/**
 * 优先级：指引未接地 → 阻塞态的 SIM → 已就绪（只需验证数据）→ 办理中 → 未办理 → 兜底人工。
 * 「指引未接地先于一切」是有意的：没有出处的指引不该因为 SIM 已就绪而被展示。
 */
export const FIRST72_CONNECT_ROUTING_TABLE: DecisionTable<First72ConnectCondition, First72ConnectAction> =
  defineDecisionTable<First72ConnectCondition, First72ConnectAction>({
    id: 'first72.connect.routing',
    conditions: ['simState', 'guideEvidenceCurrent'],
    rows: [
      { id: 'guide-not-grounded', when: { guideEvidenceCurrent: false }, action: 'ASK_HUMAN' },
      { id: 'sim-blocked', when: { simState: 'BLOCKED' }, action: 'ASK_HUMAN' },
      { id: 'sim-ready', when: { simState: 'READY' }, action: 'CHECK_MOBILE_DATA' },
      { id: 'sim-in-progress', when: { simState: 'IN_PROGRESS' }, action: 'RESUME_SIM_SETUP' },
      { id: 'sim-not-ready', when: { simState: 'NOT_READY' }, action: 'GUIDE_SIM_OPTIONS' },
      { id: 'guide-grounded', when: { guideEvidenceCurrent: true }, action: 'SHOW_GROUNDED_SIM_GUIDE' },
      { id: 'fallback', when: {}, action: 'ASK_HUMAN' },
    ],
  });

export function first72ConnectRoutingFacts(input: {
  readonly simState: ReadinessState;
  readonly guideEvidence: readonly EvidenceRef[];
  readonly now: Date;
}): Readonly<Partial<Record<First72ConnectCondition, ConditionValue>>> {
  return {
    simState: input.simState,
    guideEvidenceCurrent: checkEvidenceRequirements([FIRST72_CONNECT_GUIDE_REQUIREMENT], input.guideEvidence, input.now)
      .ok,
  };
}

// ---------------------------------------------------------------------------
// GET_TO_DESTINATION
// ---------------------------------------------------------------------------

export type First72DestinationCondition = 'resolution';

export type First72DestinationAction =
  | 'SHOW_ADDRESS_AND_MAP'
  | 'ASK_DISAMBIGUATE'
  | 'OFFER_MANUAL_SEARCH'
  | 'REFRESH_EVIDENCE'
  | 'ASK_HUMAN';

/** 解析结果 → 下一步动作（P3-03 负责把适配器结果映射成这些取值）。 */
export const FIRST72_DESTINATION_ROUTING_TABLE: DecisionTable<
  First72DestinationCondition,
  First72DestinationAction
> = defineDecisionTable<First72DestinationCondition, First72DestinationAction>({
  id: 'first72.destination.routing',
  conditions: ['resolution'],
  rows: [
    { id: 'exact-one', when: { resolution: 'EXACT_ONE' }, action: 'SHOW_ADDRESS_AND_MAP' },
    { id: 'ambiguous', when: { resolution: 'AMBIGUOUS' }, action: 'ASK_DISAMBIGUATE' },
    { id: 'no-match', when: { resolution: 'NO_MATCH' }, action: 'OFFER_MANUAL_SEARCH' },
    { id: 'stale', when: { resolution: 'STALE' }, action: 'REFRESH_EVIDENCE' },
    { id: 'provider-unavailable', when: { resolution: 'PROVIDER_UNAVAILABLE' }, action: 'ASK_HUMAN' },
    { id: 'fallback', when: {}, action: 'ASK_HUMAN' },
  ],
});

/** 非枚举取值一律不带条件键 → 落到兜底行（ASK_HUMAN），不猜一个结果。 */
export function first72DestinationRoutingFacts(input: {
  readonly resolution: unknown;
}): Readonly<Partial<Record<First72DestinationCondition, ConditionValue>>> {
  return isFirst72DestinationResolution(input.resolution) ? { resolution: input.resolution } : {};
}

// ---------------------------------------------------------------------------
// MONEY
// ---------------------------------------------------------------------------

export type First72MoneyCondition = 'paymentState' | 'hasCash' | 'hasCurrentRate';

export type First72MoneyAction =
  | 'CONFIRM_PAYMENT_READINESS'
  | 'USE_CASH_GUIDANCE'
  | 'SHOW_EXCHANGE_GUIDANCE'
  | 'SHOW_PAYMENT_METHODS'
  | 'ASK_HUMAN';

/**
 * 优先级：就绪度未知（先确认）→ 阻塞（人工）→ 有现金（现金优先，最不依赖外部条件）
 * → 有当前汇率证据 → 已就绪（展示支付方式）→ 兜底人工。
 * 汇率行的条件来自本地证据判定，因此「过期汇率」不可能走到 SHOW_EXCHANGE_GUIDANCE。
 */
export const FIRST72_MONEY_ROUTING_TABLE: DecisionTable<First72MoneyCondition, First72MoneyAction> =
  defineDecisionTable<First72MoneyCondition, First72MoneyAction>({
    id: 'first72.money.routing',
    conditions: ['paymentState', 'hasCash', 'hasCurrentRate'],
    rows: [
      { id: 'readiness-unknown', when: { paymentState: 'UNKNOWN' }, action: 'CONFIRM_PAYMENT_READINESS' },
      { id: 'readiness-blocked', when: { paymentState: 'BLOCKED' }, action: 'ASK_HUMAN' },
      { id: 'cash-available', when: { hasCash: true }, action: 'USE_CASH_GUIDANCE' },
      { id: 'rate-current', when: { hasCurrentRate: true }, action: 'SHOW_EXCHANGE_GUIDANCE' },
      { id: 'methods-ready', when: { paymentState: 'READY' }, action: 'SHOW_PAYMENT_METHODS' },
      { id: 'fallback', when: {}, action: 'ASK_HUMAN' },
    ],
  });

export function first72MoneyRoutingFacts(input: {
  readonly paymentState: ReadinessState;
  readonly availableMethods: readonly PaymentMethodKind[];
  readonly rateEvidence: readonly EvidenceRef[];
  readonly now: Date;
}): Readonly<Partial<Record<First72MoneyCondition, ConditionValue>>> {
  return {
    paymentState: input.paymentState,
    hasCash: input.availableMethods.includes('CASH'),
    hasCurrentRate: checkEvidenceRequirements([FIRST72_MONEY_RATE_REQUIREMENT], input.rateEvidence, input.now).ok,
  };
}

// ---------------------------------------------------------------------------
// COMMUNICATE
// ---------------------------------------------------------------------------

export type First72CommunicateCondition = 'scenarioDeclared' | 'targetLanguageSupported' | 'protectedValuesPresent';

export type First72CommunicateAction =
  | 'REQUEST_TRANSLATION_VIA_YISHU'
  | 'ASK_FOR_PROTECTED_VALUES'
  | 'ASK_HUMAN';

/** 语言对/场景不受支持 → 人工；受保护值缺失 → 先补齐（否则完整性无法核对）。 */
export const FIRST72_COMMUNICATE_ROUTING_TABLE: DecisionTable<
  First72CommunicateCondition,
  First72CommunicateAction
> = defineDecisionTable<First72CommunicateCondition, First72CommunicateAction>({
  id: 'first72.communicate.routing',
  conditions: ['scenarioDeclared', 'targetLanguageSupported', 'protectedValuesPresent'],
  rows: [
    { id: 'pair-unsupported', when: { targetLanguageSupported: false }, action: 'ASK_HUMAN' },
    { id: 'scenario-unknown', when: { scenarioDeclared: false }, action: 'ASK_HUMAN' },
    { id: 'protected-values-missing', when: { protectedValuesPresent: false }, action: 'ASK_FOR_PROTECTED_VALUES' },
    {
      id: 'ready',
      when: { scenarioDeclared: true, targetLanguageSupported: true, protectedValuesPresent: true },
      action: 'REQUEST_TRANSLATION_VIA_YISHU',
    },
    { id: 'fallback', when: {}, action: 'ASK_HUMAN' },
  ],
});

export function first72CommunicateRoutingFacts(input: {
  readonly scenario: unknown;
  readonly targetLanguage: unknown;
  readonly protectedValues: readonly string[];
}): Readonly<Partial<Record<First72CommunicateCondition, ConditionValue>>> {
  return {
    scenarioDeclared: isFirst72CommunicateScenario(input.scenario),
    targetLanguageSupported: SUPPORTED_LANGUAGE_SCHEMA.parse(input.targetLanguage).ok,
    protectedValuesPresent:
      input.protectedValues.length > 0 && input.protectedValues.every((value) => value.trim().length > 0),
  };
}

// ---------------------------------------------------------------------------
// CURRENT_SITUATION
// ---------------------------------------------------------------------------

export type First72SituationCondition = 'evidenceCurrent' | 'locationMatches' | 'affectsPlannedTask';

export type First72SituationAction = 'SURFACE_IN_AFFECTED_STEP' | 'RECORD_ONLY_NO_ACTION';

/**
 * 顺序：证据不新鲜/时间不明 → 范围不匹配 → 不影响计划中的任务 → 才允许浮现。
 * 任何一条不满足都只「记录不动作」：不得让过期或无关的新闻变成当前指令。
 */
export const FIRST72_SITUATION_ROUTING_TABLE: DecisionTable<First72SituationCondition, First72SituationAction> =
  defineDecisionTable<First72SituationCondition, First72SituationAction>({
    id: 'first72.situation.routing',
    conditions: ['evidenceCurrent', 'locationMatches', 'affectsPlannedTask'],
    rows: [
      { id: 'evidence-not-current', when: { evidenceCurrent: false }, action: 'RECORD_ONLY_NO_ACTION' },
      { id: 'location-mismatch', when: { locationMatches: false }, action: 'RECORD_ONLY_NO_ACTION' },
      { id: 'no-task-impact', when: { affectsPlannedTask: false }, action: 'RECORD_ONLY_NO_ACTION' },
      {
        id: 'surface',
        when: { evidenceCurrent: true, locationMatches: true, affectsPlannedTask: true },
        action: 'SURFACE_IN_AFFECTED_STEP',
      },
      { id: 'fallback', when: {}, action: 'RECORD_ONLY_NO_ACTION' },
    ],
  });

export function first72SituationRoutingFacts(input: {
  readonly eventEvidence: readonly EvidenceRef[];
  readonly evidenceAreaRefs: readonly LocationRef[];
  readonly taskLocationRefs: readonly LocationRef[];
  /** 「是否影响用户计划中的任务」由 P3-06 的确定性映射给出；本层只透传。 */
  readonly affectsPlannedTask: boolean;
  readonly now: Date;
}): Readonly<Partial<Record<First72SituationCondition, ConditionValue>>> {
  return {
    evidenceCurrent: checkEvidenceRequirements([FIRST72_SITUATION_EVENT_REQUIREMENT], input.eventEvidence, input.now).ok,
    locationMatches: input.evidenceAreaRefs.some((area) =>
      input.taskLocationRefs.some((task) => isSameLocationRef(area, task)),
    ),
    affectsPlannedTask: input.affectsPlannedTask,
  };
}
