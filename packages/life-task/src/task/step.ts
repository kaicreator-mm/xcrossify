/**
 * TaskStep — 任务包里的一个步骤及其运行时校验（P1-03）。
 *
 * 标题只存语言中性 key（titleKey），不存任何语言文案：
 * 域内出现译文即违反 P1-04 的语言中性约定，UI 词典（P4-03）负责翻译。
 */

import {
  type Infer,
  type ParseResult,
  sInt,
  sNullable,
  sObject,
  sString,
} from '../validators/schema.js';
import {
  type StepTransitionRejectionCode,
  type TaskStepState,
  TASK_STEP_STATE_SCHEMA,
  transitionStepState,
} from './state.js';

export const TASK_STEP_SCHEMA = sObject({
  id: sString({ maxLength: 128 }),
  /** 所属任务包 ID（校验时须与包里 id 一致）。 */
  packId: sString({ maxLength: 128 }),
  /** 展示顺序，1 起连续（validateTaskPack 强制）。 */
  order: sInt({ min: 1, max: 999 }),
  titleKey: sString({ maxLength: 128 }),
  state: TASK_STEP_STATE_SCHEMA,
  /** 仅 BLOCKED 非空；其余状态必须为 null。 */
  blockedReason: sNullable(sString({ maxLength: 500 })),
});

export type TaskStep = Infer<typeof TASK_STEP_SCHEMA>;

/** 新建步骤（初始 TODO，无阻塞理由）。输入来自边界，故整体运行时校验。 */
export function createTaskStep(input: unknown): ParseResult<TaskStep> {
  const shape = sObject({
    id: sString({ maxLength: 128 }),
    packId: sString({ maxLength: 128 }),
    order: sInt({ min: 1, max: 999 }),
    titleKey: sString({ maxLength: 128 }),
  }).parse(input);
  if (!shape.ok) return shape;
  return { ok: true, value: { ...shape.value, state: 'TODO', blockedReason: null } };
}

export type StepUpdateResult =
  | { readonly ok: true; readonly step: TaskStep; readonly changed: boolean }
  | { readonly ok: false; readonly code: StepTransitionRejectionCode; readonly reason: string };

/**
 * 对单个步骤施加状态转移：规则全部来自 transitionStepState（本函数不新增规则）。
 * 幂等重复（changed=false）时原对象原样返回，调用方可跳过写库。
 */
export function applyStepTransition(
  step: TaskStep,
  nextState: unknown,
  blockedReason: unknown = null,
): StepUpdateResult {
  const result = transitionStepState({
    from: step.state,
    to: nextState,
    blockedReason,
    currentBlockedReason: step.blockedReason,
  });
  if (!result.ok) return result;
  if (!result.changed) return { ok: true, step, changed: false };
  return {
    ok: true,
    step: { ...step, state: result.state, blockedReason: result.blockedReason },
    changed: true,
  };
}

/** 步骤是否处于终态（DONE）。 */
export function isStepTerminal(step: TaskStep): boolean {
  return step.state === 'DONE';
}

/** 仅供展示：当前状态是否可继续推进。 */
export function stepCanAdvance(state: TaskStepState): boolean {
  return state === 'TODO' || state === 'IN_PROGRESS' || state === 'BLOCKED';
}
