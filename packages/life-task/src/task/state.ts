/**
 * TaskStep 状态契约 — P1-03（HIGH，人类评审门槛）。
 *
 * 状态与转移矩阵在这里冻结：
 *
 *            TODO   IN_PROGRESS   DONE   BLOCKED
 *   TODO     幂等       合法        ×      合法
 *   IN_PROG   ×         幂等       合法    合法
 *   DONE      ×         ×          幂等     ×
 *   BLOCKED   ×         合法        ×      幂等（更新阻塞理由）
 *
 * 关键语义：
 *   - DONE 不得隐式重开：重开要走纠错记录（P6-01），不是状态回退；
 *   - BLOCKED 必须带非空阻塞理由；离开 BLOCKED 时理由被清空（不允许残留）；
 *   - 重复置为同一状态是幂等的（changed=false），BLOCKED→BLOCKED 仅当理由文本
 *     变化时 changed=true；
 *   - 任何非法转移返回确定性拒绝码，不抛异常、不改状态。
 *
 * 预置状态机只服务四个状态，不引入通用 workflow / state-machine 依赖（L3 Do not）。
 */

import { type ParseResult, parseFail, sEnum } from '../validators/schema.js';

export const TASK_STEP_STATES = ['TODO', 'IN_PROGRESS', 'DONE', 'BLOCKED'] as const;

export type TaskStepState = (typeof TASK_STEP_STATES)[number];

export const TASK_STEP_STATE_SCHEMA = sEnum(TASK_STEP_STATES);

/** 合法转移表（含幂等自转移）。表是唯一事实来源，转移函数不得另写规则。 */
export const LEGAL_STEP_TRANSITIONS: Readonly<Record<TaskStepState, readonly TaskStepState[]>> = {
  TODO: ['TODO', 'IN_PROGRESS', 'BLOCKED'],
  IN_PROGRESS: ['IN_PROGRESS', 'DONE', 'BLOCKED'],
  BLOCKED: ['BLOCKED', 'IN_PROGRESS'],
  DONE: ['DONE'],
};

export const STEP_TRANSITION_REJECTION_CODES = [
  'UNKNOWN_STATE',
  'ILLEGAL_TRANSITION',
  'BLOCKING_REASON_REQUIRED',
  'BLOCKING_REASON_NOT_ALLOWED',
  'INVALID_BLOCKING_REASON',
] as const;

export type StepTransitionRejectionCode = (typeof STEP_TRANSITION_REJECTION_CODES)[number];

export interface StepTransitionRequest {
  /** 当前状态（运行时校验，允许 unknown 以便持久化/HTTP 边界直接调用）。 */
  readonly from: unknown;
  /** 目标状态（运行时校验）。 */
  readonly to: unknown;
  /** 目标为 BLOCKED 时必须给出的阻塞理由。 */
  readonly blockedReason?: unknown;
  /** 当前已记录的阻塞理由（用于幂等判定：理由是否真的变了）。 */
  readonly currentBlockedReason?: unknown;
}

export type StepTransitionResult =
  | {
      readonly ok: true;
      readonly state: TaskStepState;
      readonly blockedReason: string | null;
      /** false = 幂等重复（状态与理由都没变），调用方可跳过写库。 */
      readonly changed: boolean;
    }
  | { readonly ok: false; readonly code: StepTransitionRejectionCode; readonly reason: string };

/** 阻塞理由归一化：undefined/null → null；字符串 trim；空串视为未提供。 */
function normalizeReason(value: unknown): { ok: true; value: string | null } | { ok: false; reason: string } {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, reason: '阻塞理由必须是字符串' };
  const trimmed = value.trim();
  return { ok: true, value: trimmed.length === 0 ? null : trimmed };
}

function reject(code: StepTransitionRejectionCode, reason: string): StepTransitionResult {
  return { ok: false, code, reason };
}

const DONE_REOPEN_HINT =
  'DONE 不可回退（隐式重开会让已完成步骤的结论失去可追溯性）；需要修正请走纠错记录（P6-01）。';

/** 纯转移函数：唯一的规则实现。 */
export function transitionStepState(request: StepTransitionRequest): StepTransitionResult {
  const from = TASK_STEP_STATE_SCHEMA.parse(request.from);
  if (!from.ok) {
    return reject('UNKNOWN_STATE', `当前状态不是合法状态（${TASK_STEP_STATES.join(' | ')}）：${describe(request.from)}`);
  }
  const to = TASK_STEP_STATE_SCHEMA.parse(request.to);
  if (!to.ok) {
    return reject('UNKNOWN_STATE', `目标状态不是合法状态（${TASK_STEP_STATES.join(' | ')}）：${describe(request.to)}`);
  }
  const nextReason = normalizeReason(request.blockedReason);
  if (!nextReason.ok) return reject('INVALID_BLOCKING_REASON', nextReason.reason);
  const currentReason = normalizeReason(request.currentBlockedReason);
  if (!currentReason.ok) return reject('INVALID_BLOCKING_REASON', currentReason.reason);

  if (to.value === 'BLOCKED' && nextReason.value === null) {
    return reject('BLOCKING_REASON_REQUIRED', '进入 BLOCKED 必须给出非空阻塞理由');
  }
  if (to.value !== 'BLOCKED' && nextReason.value !== null) {
    return reject(
      'BLOCKING_REASON_NOT_ALLOWED',
      `阻塞理由只能随 BLOCKED 状态携带；目标状态为 ${to.value} 时必须为空`,
    );
  }

  if (from.value === to.value) {
    // 幂等自转移：只允许表内自转移（四状态都允许），理由变化仅对 BLOCKED 有意义。
    const changed =
      to.value === 'BLOCKED' ? nextReason.value !== currentReason.value : false;
    return { ok: true, state: to.value, blockedReason: to.value === 'BLOCKED' ? nextReason.value : null, changed };
  }

  if (!LEGAL_STEP_TRANSITIONS[from.value].includes(to.value)) {
    const hint = from.value === 'DONE' ? DONE_REOPEN_HINT : '请先按合法路径推进（TODO → IN_PROGRESS → DONE，可随时 BLOCKED）。';
    return reject('ILLEGAL_TRANSITION', `非法状态转移：${from.value} → ${to.value}。${hint}`);
  }

  return { ok: true, state: to.value, blockedReason: to.value === 'BLOCKED' ? nextReason.value : null, changed: true };
}

/** 供断言/日志使用的稳定描述（不抛异常、不依赖 JSON.stringify 的循环行为）。 */
export function describeState(value: unknown): string {
  return describe(value);
}

function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === null) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return 'array';
  if (value instanceof Date) return `Date(${value.toISOString()})`;
  return typeof value;
}

/** 该转移是否合法（供 UI 灰置按钮；判定与 transitionStepState 同一张表）。 */
export function canTransitionStep(from: TaskStepState, to: TaskStepState): boolean {
  return LEGAL_STEP_TRANSITIONS[from].includes(to);
}

/** 运行时解析一个状态字符串（持久化/HTTP 边界用）。 */
export function parseTaskStepState(input: unknown): ParseResult<TaskStepState> {
  const parsed = TASK_STEP_STATE_SCHEMA.parse(input);
  return parsed.ok
    ? parsed
    : parseFail(`不是合法状态（${TASK_STEP_STATES.join(' | ')}）：${describe(input)}`);
}
