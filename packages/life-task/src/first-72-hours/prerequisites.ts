/**
 * First72 前提推导 —— UserContext → 各步的就绪前提与步骤就绪度（P3-01，HIGH）。
 *
 * 语义（确定性、fail-closed）：
 *   - 前提是「已知 / 部分已知 / 未知」的三段分类，缺信息判 UNKNOWN 而不是猜；
 *   - 前提本身不是门禁：不改变步骤状态、不阻断任务包，只影响哪张动作卡还需要用户动手；
 *   - 推导只读 UserContext（本地已校验的上下文），不调用任何外部系统。
 *
 * 与 context/user-context.ts 的分工：那里提供 userContextIsConnected / userContextCanPay
 * 这类布尔便捷判断；这里把它们收敛成四态，避免「未知」被当成「否」而误标动作。
 */

import type { UserContext } from '../context/user-context.js';
import {
  FIRST72_PREREQUISITE_IDS,
  FIRST72_STEP_IDS,
  type First72PrerequisiteId,
  type First72PrerequisiteState,
  type First72StepId,
  type First72StepReadiness,
} from './ids.js';

export interface First72PrerequisiteReport {
  readonly asOf: Date;
  readonly states: Readonly<Record<First72PrerequisiteId, First72PrerequisiteState>>;
  readonly satisfied: readonly First72PrerequisiteId[];
  /** 未满足或未知的前提（按词表顺序，供 UI 提示"还差什么"）。 */
  readonly unresolved: readonly First72PrerequisiteId[];
}

/** UserContext 的 ReadinessState → 前提四态。 */
function readinessToPrerequisite(state: UserContext['sim']['state']): First72PrerequisiteState {
  switch (state) {
    case 'READY':
      return 'SATISFIED';
    case 'IN_PROGRESS':
      return 'PARTIAL';
    case 'NOT_READY':
    case 'BLOCKED':
      return 'UNSATISFIED';
    case 'UNKNOWN':
      return 'UNKNOWN';
  }
}

/**
 * 由 UserContext 推导全部前提。纯函数，同一 context + 同一 asOf 结果稳定。
 * asOf 只是「推导时刻」的记录（当前规则不依赖它），保留字段以便后续加入时间窗口
 * （如「到达已超过 72 小时」）时不必改调用方签名。
 */
export function deriveFirst72Prerequisites(context: UserContext, asOf: Date): First72PrerequisiteReport {
  const simState = readinessToPrerequisite(context.sim.state);
  const paymentState = readinessToPrerequisite(context.payment.state);
  const hasCash = context.payment.availableMethods.includes('CASH');

  const paymentReady: First72PrerequisiteState =
    paymentState === 'SATISFIED' && context.payment.availableMethods.length === 0 ? 'PARTIAL' : paymentState;

  const cashAvailable: First72PrerequisiteState =
    paymentState === 'UNKNOWN' ? 'UNKNOWN' : !hasCash ? 'UNSATISFIED' : paymentState === 'SATISFIED' ? 'SATISFIED' : 'PARTIAL';

  const states: Record<First72PrerequisiteId, First72PrerequisiteState> = {
    SIM_READY: simState,
    PAYMENT_READY: paymentReady,
    CASH_AVAILABLE: cashAvailable,
    // 没有记录位置 ≠ 用户不在某处：只能判「未知」，不能判「没有」。
    CURRENT_LOCATION_KNOWN: context.locations.current === null ? 'UNKNOWN' : 'SATISFIED',
    DESTINATION_KNOWN: context.locations.home === null && context.locations.office === null ? 'UNKNOWN' : 'SATISFIED',
    ARRIVAL_RECORDED: context.arrivalDate === null ? 'UNKNOWN' : 'SATISFIED',
  };

  return {
    asOf,
    states,
    satisfied: FIRST72_PREREQUISITE_IDS.filter((id) => states[id] === 'SATISFIED'),
    unresolved: FIRST72_PREREQUISITE_IDS.filter((id) => states[id] !== 'SATISFIED'),
  };
}

export function first72PrerequisiteState(
  report: First72PrerequisiteReport,
  id: First72PrerequisiteId,
): First72PrerequisiteState {
  return report.states[id];
}

export function first72PrerequisiteIsSatisfied(
  report: First72PrerequisiteReport,
  id: First72PrerequisiteId,
): boolean {
  return report.states[id] === 'SATISFIED';
}

/**
 * 步骤就绪度聚合。取最差：
 *   无声明前提                     → READY（进得去，第一步就是这样）
 *   任一 UNSATISFIED               → NOT_READY
 *   否则任一 UNKNOWN               → UNKNOWN
 *   否则任一 PARTIAL               → PARTIAL
 *   其余                           → READY
 * 就绪度只用于展示与排序；任何就绪度下步骤都可被打开与推进。
 */
export function first72StepReadiness(states: readonly First72PrerequisiteState[]): First72StepReadiness {
  if (states.length === 0) return 'READY';
  if (states.includes('UNSATISFIED')) return 'NOT_READY';
  if (states.includes('UNKNOWN')) return 'UNKNOWN';
  if (states.includes('PARTIAL')) return 'PARTIAL';
  return 'READY';
}

/** 每个步骤声明的前提（唯一事实来源；GET_CONNECTED 不声明前提，它是入口步骤）。 */
export const FIRST72_STEP_PREREQUISITES: Readonly<Record<First72StepId, readonly First72PrerequisiteId[]>> = {
  GET_CONNECTED: [],
  GET_TO_DESTINATION: ['CURRENT_LOCATION_KNOWN'],
  MONEY: ['CURRENT_LOCATION_KNOWN'],
  COMMUNICATE: ['SIM_READY'],
  CURRENT_SITUATION: ['SIM_READY', 'CURRENT_LOCATION_KNOWN'],
};

/** 前提词表完整性自检（缺项即失败；供测试与定义巡检使用）。 */
export function first72DeclaredPrerequisiteIds(): readonly First72PrerequisiteId[] {
  const declared = new Set<First72PrerequisiteId>();
  for (const stepId of FIRST72_STEP_IDS) {
    for (const id of FIRST72_STEP_PREREQUISITES[stepId]) declared.add(id);
  }
  return FIRST72_PREREQUISITE_IDS.filter((id) => declared.has(id));
}
