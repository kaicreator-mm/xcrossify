/**
 * Constraint — 原子前置条件（P1-05 的 Harness 最小原语之一）。
 *
 * 静态类型化组合：Constraint<TFacts> 只依赖它要判断的 facts 形状，
 * 没有表达式字符串、没有 DSL、没有注册表/插件。
 * 失败必须返回理由（返回式失败），不允许用抛异常表达「不满足」——
 * evaluateConstraints 只把调用方自己抛出的 bug 兜成不满足。
 */

export type ConstraintOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export const CONSTRAINT_PASS: ConstraintOutcome = { ok: true };

export function constraintFailure(reason: string): ConstraintOutcome {
  return { ok: false, reason };
}

export interface Constraint<TFacts> {
  readonly id: string;
  readonly description: string;
  readonly check: (facts: TFacts) => ConstraintOutcome;
}

export interface ConstraintSpec<TFacts> {
  readonly id: string;
  readonly description: string;
  readonly check: (facts: TFacts) => ConstraintOutcome;
}

/**
 * 由布尔谓词构造 Constraint。
 * reason 可以是常量，也可以由 facts 计算（理由必须能对上具体输入）。
 */
export function predicateConstraint<TFacts>(spec: {
  readonly id: string;
  readonly description: string;
  readonly predicate: (facts: TFacts) => boolean;
  readonly reason: string | ((facts: TFacts) => string);
}): Constraint<TFacts> {
  return {
    id: spec.id,
    description: spec.description,
    check: (facts) => {
      if (spec.predicate(facts)) return CONSTRAINT_PASS;
      const reason = typeof spec.reason === 'function' ? spec.reason(facts) : spec.reason;
      return constraintFailure(reason);
    },
  };
}

export interface ConstraintFailure {
  readonly constraintId: string;
  readonly reason: string;
}

/**
 * 顺序求值，收集全部失败（不短路）—— 一次把问题说完，UI 才能一次列全。
 * 约束自身抛错按「不满足」处理（fail-closed），并带上原始错误信息便于定位。
 */
export function evaluateConstraints<TFacts>(
  constraints: readonly Constraint<TFacts>[],
  facts: TFacts,
): readonly ConstraintFailure[] {
  const failures: ConstraintFailure[] = [];
  for (const constraint of constraints) {
    let outcome: ConstraintOutcome;
    try {
      outcome = constraint.check(facts);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push({ constraintId: constraint.id, reason: `约束执行抛错（按不满足处理）：${message}` });
      continue;
    }
    if (!outcome.ok) failures.push({ constraintId: constraint.id, reason: outcome.reason });
  }
  return failures;
}
