/**
 * TaskPack — 一个具体生活任务（P1-03）。
 *
 * P1 只冻结「包 = 有序步骤 + 状态」这一个结构；具体任务（First72、常住生活）
 * 在 P3/P5 里各自定义，不在这里做 DSL 或通用编排引擎。
 *
 * 包级不变量（validateTaskPack 确定性检查，parseTaskPack 会顺带执行）：
 *   - 步骤 ID 唯一；
 *   - 每个步骤的 packId 与包 id 一致；
 *   - order 从 1 起连续、无重复；
 *   - BLOCKED 步骤必须有非空阻塞理由，非 BLOCKED 步骤必须没有理由。
 */

import {
  type Infer,
  type ParseResult,
  sArray,
  sInt,
  sObject,
  sString,
} from '../validators/schema.js';
import {
  applyStepTransition,
  type StepUpdateResult,
  TASK_STEP_SCHEMA,
  type TaskStep,
} from './step.js';
import type { StepTransitionRejectionCode, TaskStepState } from './state.js';

export const TASK_PACK_SCHEMA = sObject({
  id: sString({ maxLength: 128 }),
  /** 任务包定义版本（定义变更时递增，便于回溯用户看到的是哪一版）。 */
  version: sInt({ min: 1, max: 10000 }),
  titleKey: sString({ maxLength: 128 }),
  steps: sArray(TASK_STEP_SCHEMA, { minItems: 1, maxItems: 64 }),
});

export type TaskPack = Infer<typeof TASK_PACK_SCHEMA>;

export const TASK_PACK_ISSUE_CODES = [
  'DUPLICATE_STEP_ID',
  'STEP_PACK_ID_MISMATCH',
  'ORDER_NOT_CONTIGUOUS',
  'STEP_BLOCKED_WITHOUT_REASON',
  'STEP_REASON_WITHOUT_BLOCKED',
] as const;

export type TaskPackIssueCode = (typeof TASK_PACK_ISSUE_CODES)[number];

export interface TaskPackIssue {
  readonly code: TaskPackIssueCode;
  /** 相关步骤 ID（顺序问题也可能指向具体步骤）。 */
  readonly stepId: string | null;
  readonly reason: string;
}

/** 确定性检查任务包的内部一致性，返回全部问题（不短路、不抛异常）。 */
export function validateTaskPack(pack: TaskPack): readonly TaskPackIssue[] {
  const issues: TaskPackIssue[] = [];
  const seenIds = new Set<string>();
  for (const step of pack.steps) {
    if (seenIds.has(step.id)) {
      issues.push({ code: 'DUPLICATE_STEP_ID', stepId: step.id, reason: `步骤 ID 重复：${step.id}` });
    }
    seenIds.add(step.id);
    if (step.packId !== pack.id) {
      issues.push({
        code: 'STEP_PACK_ID_MISMATCH',
        stepId: step.id,
        reason: `步骤 ${step.id} 的 packId=${step.packId} 与包 ${pack.id} 不一致`,
      });
    }
    if (step.state === 'BLOCKED' && (step.blockedReason === null || step.blockedReason.trim().length === 0)) {
      issues.push({
        code: 'STEP_BLOCKED_WITHOUT_REASON',
        stepId: step.id,
        reason: `步骤 ${step.id} 处于 BLOCKED 但没有阻塞理由`,
      });
    }
    if (step.state !== 'BLOCKED' && step.blockedReason !== null) {
      issues.push({
        code: 'STEP_REASON_WITHOUT_BLOCKED',
        stepId: step.id,
        reason: `步骤 ${step.id} 不是 BLOCKED，却带着阻塞理由（理由必须随状态清空）`,
      });
    }
  }
  const orders = [...pack.steps.map((step) => step.order)].sort((a, b) => a - b);
  const contiguous = orders.every((order, index) => order === index + 1);
  if (!contiguous) {
    issues.push({
      code: 'ORDER_NOT_CONTIGUOUS',
      stepId: null,
      reason: `steps.order 必须从 1 起连续且无重复，当前为 [${orders.join(', ')}]`,
    });
  }
  return issues;
}

/** 边界入口：schema 校验 + 包级不变量。 */
export function parseTaskPack(input: unknown): ParseResult<TaskPack> {
  const shape = TASK_PACK_SCHEMA.parse(input);
  if (!shape.ok) return shape;
  const issues = validateTaskPack(shape.value);
  if (issues.length > 0) return { ok: false, issues: issues.map((issue) => issue.reason) };
  return shape;
}

export type PackTransitionRejectionCode = StepTransitionRejectionCode | 'STEP_NOT_FOUND';

export type PackUpdateResult =
  | {
      readonly ok: true;
      readonly pack: TaskPack;
      readonly step: TaskStep;
      readonly changed: boolean;
    }
  | { readonly ok: false; readonly code: PackTransitionRejectionCode; readonly reason: string };

/**
 * 对包内指定步骤施加状态转移（持久化命令的入口）。
 * 只替换目标步骤，其余步骤对象保持原引用 —— 幂等重复返回原包。
 */
export function applyPackStepTransition(
  pack: TaskPack,
  stepId: string,
  nextState: unknown,
  blockedReason: unknown = null,
): PackUpdateResult {
  const index = pack.steps.findIndex((step) => step.id === stepId);
  const current = pack.steps[index];
  if (index < 0 || current === undefined) {
    return { ok: false, code: 'STEP_NOT_FOUND', reason: `任务包 ${pack.id} 中不存在步骤：${stepId}` };
  }
  const updated: StepUpdateResult = applyStepTransition(current, nextState, blockedReason);
  if (!updated.ok) return updated;
  if (!updated.changed) return { ok: true, pack, step: current, changed: false };
  const steps = pack.steps.map((step, i) => (i === index ? updated.step : step));
  return { ok: true, pack: { ...pack, steps }, step: updated.step, changed: true };
}

export interface TaskPackProgress {
  readonly total: number;
  readonly todo: number;
  readonly inProgress: number;
  readonly done: number;
  readonly blocked: number;
  readonly isComplete: boolean;
  /** 第一个非 DONE 的步骤（按 order）；全部完成时为 null。这是「续做」的锚点。 */
  readonly currentStepId: string | null;
  readonly blockedStepIds: readonly string[];
}

/** 进度汇总（P4-04 的续做入口用它，避免各处自行数状态）。 */
export function summarizeTaskPack(pack: TaskPack): TaskPackProgress {
  const ordered = [...pack.steps].sort((a, b) => a.order - b.order);
  const count = (state: TaskStepState): number => ordered.filter((step) => step.state === state).length;
  const blocked = ordered.filter((step) => step.state === 'BLOCKED');
  const firstOpen = ordered.find((step) => step.state !== 'DONE');
  const done = count('DONE');
  return {
    total: ordered.length,
    todo: count('TODO'),
    inProgress: count('IN_PROGRESS'),
    done,
    blocked: blocked.length,
    isComplete: done === ordered.length && ordered.length > 0,
    currentStepId: firstOpen?.id ?? null,
    blockedStepIds: blocked.map((step) => step.id),
  };
}

/** 按 order 排序的步骤视图（持久化读回来不保证顺序，展示路径统一走这里）。 */
export function orderedSteps(pack: TaskPack): readonly TaskStep[] {
  return [...pack.steps].sort((a, b) => a.order - b.order);
}
