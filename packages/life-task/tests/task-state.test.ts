/**
 * P1-03 状态契约 — 表驱动：先列非法转移与拒绝码，再列合法路径与幂等。
 * 违反不变量的用例优先于 happy path（CLAUDE.md §5）。
 */

import { describe, expect, it } from 'vitest';

import {
  applyPackStepTransition,
  applyStepTransition,
  canTransitionStep,
  createTaskStep,
  LEGAL_STEP_TRANSITIONS,
  orderedSteps,
  parseTaskPack,
  parseTaskStepState,
  summarizeTaskPack,
  TASK_STEP_STATES,
  transitionStepState,
  validateTaskPack,
  type TaskPack,
  type TaskStep,
  type TaskStepState,
} from '../src/index.js';

const PACK_ID = 'first-72-hours';

function step(
  id: string,
  order: number,
  state: TaskStepState = 'TODO',
  blockedReason: string | null = null,
): TaskStep {
  return { id, packId: PACK_ID, order, titleKey: `step.${id}`, state, blockedReason };
}

function packOf(steps: readonly TaskStep[]): TaskPack {
  return { id: PACK_ID, version: 1, titleKey: 'pack.first-72-hours', steps: [...steps] };
}

/** 合法转移（含幂等自转移）。 */
const LEGAL_PAIRS: ReadonlyArray<readonly [TaskStepState, TaskStepState]> = [
  ['TODO', 'TODO'],
  ['TODO', 'IN_PROGRESS'],
  ['TODO', 'BLOCKED'],
  ['IN_PROGRESS', 'IN_PROGRESS'],
  ['IN_PROGRESS', 'DONE'],
  ['IN_PROGRESS', 'BLOCKED'],
  ['BLOCKED', 'BLOCKED'],
  ['BLOCKED', 'IN_PROGRESS'],
  ['DONE', 'DONE'],
];

function isLegal(from: TaskStepState, to: TaskStepState): boolean {
  return LEGAL_PAIRS.some(([f, t]) => f === from && t === to);
}

describe('P1-03 状态转移表', () => {
  it('合法转移全部成功，且不含未声明的转移', () => {
    for (const [from, to] of LEGAL_PAIRS) {
      const result = transitionStepState({
        from,
        to,
        blockedReason: to === 'BLOCKED' ? '等待翻译回执' : null,
        currentBlockedReason: from === 'BLOCKED' ? '等待翻译回执' : null,
      });
      expect(result.ok, `${from} → ${to} 应合法`).toBe(true);
      if (result.ok) {
        expect(result.state).toBe(to);
        expect(result.blockedReason).toBe(to === 'BLOCKED' ? '等待翻译回执' : null);
      }
    }
    expect(LEGAL_STEP_TRANSITIONS.DONE).toEqual(['DONE']);
    expect(LEGAL_STEP_TRANSITIONS.BLOCKED).toEqual(['BLOCKED', 'IN_PROGRESS']);
  });

  it('非法转移（16 组合减去合法对）确定性拒绝为 ILLEGAL_TRANSITION', () => {
    let illegal = 0;
    for (const from of TASK_STEP_STATES) {
      for (const to of TASK_STEP_STATES) {
        if (isLegal(from, to)) continue;
        illegal += 1;
        const result = transitionStepState({
          from,
          to,
          blockedReason: to === 'BLOCKED' ? '理由' : null,
          currentBlockedReason: from === 'BLOCKED' ? '理由' : null,
        });
        expect(result.ok, `${from} → ${to} 应非法`).toBe(false);
        if (!result.ok) expect(result.code).toBe('ILLEGAL_TRANSITION');
      }
    }
    expect(illegal).toBe(TASK_STEP_STATES.length ** 2 - LEGAL_PAIRS.length);
  });

  it('DONE 不可隐式重开：拒绝理由指向纠错记录', () => {
    const result = transitionStepState({ from: 'DONE', to: 'IN_PROGRESS' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('ILLEGAL_TRANSITION');
      expect(result.reason).toContain('DONE → IN_PROGRESS');
      expect(result.reason).toContain('纠错记录');
    }
  });

  it('canTransitionStep 与转移函数同表', () => {
    for (const from of TASK_STEP_STATES) {
      for (const to of TASK_STEP_STATES) {
        expect(canTransitionStep(from, to)).toBe(isLegal(from, to));
      }
    }
  });
});

describe('P1-03 阻塞理由', () => {
  it('进入 BLOCKED 必须有非空理由（缺失/空白串都拒绝）', () => {
    for (const blockedReason of [undefined, null, '', '   ']) {
      const result = transitionStepState({ from: 'IN_PROGRESS', to: 'BLOCKED', blockedReason });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe('BLOCKING_REASON_REQUIRED');
        expect(result.reason).toContain('BLOCKED');
      }
    }
  });

  it('非 BLOCKED 目标状态不得携带阻塞理由', () => {
    const result = transitionStepState({ from: 'BLOCKED', to: 'IN_PROGRESS', blockedReason: '还有问题' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('BLOCKING_REASON_NOT_ALLOWED');
  });

  it('离开 BLOCKED 时理由被清空', () => {
    const result = transitionStepState({
      from: 'BLOCKED',
      to: 'IN_PROGRESS',
      currentBlockedReason: '等待 SIM 卡',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.state).toBe('IN_PROGRESS');
      expect(result.blockedReason).toBeNull();
      expect(result.changed).toBe(true);
    }
  });

  it('非字符串理由被确定性拒绝', () => {
    const result = transitionStepState({ from: 'TODO', to: 'BLOCKED', blockedReason: 42 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('INVALID_BLOCKING_REASON');
  });

  it('理由首尾空白被裁剪（trim 后非空即合法）', () => {
    const result = transitionStepState({ from: 'TODO', to: 'BLOCKED', blockedReason: '  等房东回电  ' });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.blockedReason).toBe('等房东回电');
  });
});

describe('P1-03 幂等', () => {
  it('同状态重复置位是幂等的（changed=false）', () => {
    for (const state of TASK_STEP_STATES) {
      const result = transitionStepState({
        from: state,
        to: state,
        blockedReason: state === 'BLOCKED' ? '同样的理由' : null,
        currentBlockedReason: state === 'BLOCKED' ? '同样的理由' : null,
      });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.changed, `${state} 自转移应幂等`).toBe(false);
    }
  });

  it('BLOCKED→BLOCKED 仅当理由文本变化时 changed=true', () => {
    const same = transitionStepState({
      from: 'BLOCKED',
      to: 'BLOCKED',
      blockedReason: '理由A',
      currentBlockedReason: '理由A',
    });
    const changed = transitionStepState({
      from: 'BLOCKED',
      to: 'BLOCKED',
      blockedReason: '理由B',
      currentBlockedReason: '理由A',
    });
    expect(same.ok && same.changed).toBe(false);
    expect(changed.ok && changed.changed).toBe(true);
  });

  it('步骤对象上的幂等重复返回原引用（调用方可跳过写库）', () => {
    const current = step('MONEY', 3, 'IN_PROGRESS');
    const repeated = applyStepTransition(current, 'IN_PROGRESS');
    expect(repeated.ok).toBe(true);
    if (repeated.ok) {
      expect(repeated.changed).toBe(false);
      expect(repeated.step).toBe(current);
    }
  });
});

describe('P1-03 运行时入口（持久化/HTTP 边界）', () => {
  it('未知状态字符串被拒绝且不抛异常', () => {
    for (const bad of ['PENDING', 'todo', 'DONE ', 42, null, undefined, {}, []]) {
      const result = transitionStepState({ from: 'TODO', to: bad });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe('UNKNOWN_STATE');
    }
    const fromBad = transitionStepState({ from: 'PENDING', to: 'DONE' });
    expect(fromBad.ok).toBe(false);
    if (!fromBad.ok) expect(fromBad.code).toBe('UNKNOWN_STATE');
  });

  it('parseTaskStepState 给出确定性 issue', () => {
    expect(parseTaskStepState('IN_PROGRESS')).toEqual({ ok: true, value: 'IN_PROGRESS' });
    const parsed = parseTaskStepState('PENDING');
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.issues[0]).toContain('不是合法状态');
  });

  it('同一请求重复调用结果逐字段一致', () => {
    const request = { from: 'TODO', to: 'BLOCKED', blockedReason: '等号源' } as const;
    expect(transitionStepState(request)).toEqual(transitionStepState(request));
  });
});

describe('P1-03 步骤与任务包', () => {
  it('createTaskStep 以 TODO 起手并对输入做运行时校验', () => {
    const created = createTaskStep({ id: 'MONEY', packId: PACK_ID, order: 3, titleKey: 'step.money' });
    expect(created.ok).toBe(true);
    if (created.ok) {
      expect(created.value.state).toBe('TODO');
      expect(created.value.blockedReason).toBeNull();
    }
    expect(createTaskStep({ id: '', packId: PACK_ID, order: 3, titleKey: 'k' }).ok).toBe(false);
    expect(createTaskStep({ id: 'MONEY', packId: PACK_ID, order: 0, titleKey: 'k' }).ok).toBe(false);
  });

  it('applyStepTransition 只改目标步骤，其余字段保持', () => {
    const current = step('MONEY', 3);
    const result = applyStepTransition(current, 'IN_PROGRESS');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.changed).toBe(true);
      expect(result.step).toEqual({ ...current, state: 'IN_PROGRESS' });
      expect(result.step).not.toBe(current);
    }
  });

  it('任务包转移：命中步骤、未知步骤拒绝、其余步骤保持原引用', () => {
    const pack = packOf([step('A', 1, 'DONE'), step('B', 2), step('C', 3)]);
    const moved = applyPackStepTransition(pack, 'B', 'BLOCKED', '房东未回电');
    expect(moved.ok).toBe(true);
    if (moved.ok) {
      expect(moved.changed).toBe(true);
      expect(moved.pack.steps[1]?.state).toBe('BLOCKED');
      expect(moved.pack.steps[1]?.blockedReason).toBe('房东未回电');
      expect(moved.pack.steps[0]).toBe(pack.steps[0]);
      expect(moved.pack.steps[2]).toBe(pack.steps[2]);
      expect(validateTaskPack(moved.pack)).toEqual([]);
    }

    const missing = applyPackStepTransition(pack, 'Z', 'DONE');
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('STEP_NOT_FOUND');

    const illegal = applyPackStepTransition(pack, 'C', 'DONE');
    expect(illegal.ok).toBe(false);
    if (!illegal.ok) expect(illegal.code).toBe('ILLEGAL_TRANSITION');

    const idempotent = applyPackStepTransition(pack, 'B', 'TODO');
    expect(idempotent.ok).toBe(true);
    if (idempotent.ok) {
      expect(idempotent.changed).toBe(false);
      expect(idempotent.pack).toBe(pack);
    }
  });

  it('validateTaskPack 报出全部包级不变量问题', () => {
    const bad = packOf([
      step('A', 1, 'BLOCKED', null),
      step('A', 3, 'TODO', '不该有的理由'),
      { ...step('B', 5), packId: 'other-pack' },
    ]);
    const codes = validateTaskPack(bad).map((issue) => issue.code);
    expect(codes).toContain('DUPLICATE_STEP_ID');
    expect(codes).toContain('STEP_BLOCKED_WITHOUT_REASON');
    expect(codes).toContain('STEP_REASON_WITHOUT_BLOCKED');
    expect(codes).toContain('ORDER_NOT_CONTIGUOUS');
    expect(codes).toContain('STEP_PACK_ID_MISMATCH');
  });

  it('parseTaskPack：合法包通过，非法状态/顺序被拒绝', () => {
    const good = packOf([step('A', 1, 'DONE'), step('B', 2, 'IN_PROGRESS')]);
    expect(parseTaskPack(good).ok).toBe(true);

    const badState = packOf([{ ...step('A', 1), state: 'PENDING' as unknown as TaskStepState }]);
    const stateResult = parseTaskPack(badState);
    expect(stateResult.ok).toBe(false);

    const badOrder = packOf([step('A', 2)]);
    const orderResult = parseTaskPack(badOrder);
    expect(orderResult.ok).toBe(false);
    if (!orderResult.ok) expect(orderResult.issues.join()).toContain('连续');

    expect(parseTaskPack({ id: 'x', version: 1, titleKey: 'k', steps: [] }).ok).toBe(false);
    expect(parseTaskPack(null).ok).toBe(false);
  });

  it('summarizeTaskPack 给出续做锚点与完成判定', () => {
    const pack = packOf([
      step('A', 1, 'DONE'),
      step('B', 2, 'IN_PROGRESS'),
      step('C', 3, 'BLOCKED', '缺证件'),
      step('D', 4),
    ]);
    const progress = summarizeTaskPack(pack);
    expect(progress).toMatchObject({
      total: 4,
      todo: 1,
      inProgress: 1,
      done: 1,
      blocked: 1,
      isComplete: false,
      currentStepId: 'B',
      blockedStepIds: ['C'],
    });

    const allDone = packOf([step('A', 1, 'DONE'), step('B', 2, 'DONE')]);
    expect(summarizeTaskPack(allDone).isComplete).toBe(true);
    expect(summarizeTaskPack(allDone).currentStepId).toBeNull();
    expect(orderedSteps(allDone).map((item) => item.id)).toEqual(['A', 'B']);
  });
});
