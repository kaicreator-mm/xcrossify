/**
 * 类型化决策表 — P1-05 的「简单类型化决策表」。
 *
 * 刻意只做静态类型化组合：
 *   - 条件名是字符串字面量联合（TCondition），facts 的键受类型约束；
 *   - 行是数据（when/action），没有表达式字符串、没有条件求值器、没有插件；
 *   - 顺序即优先级，首个匹配行胜出（确定性，不依赖对象键顺序）。
 * 这不是规则引擎：没有 DSL、没有运行时加载、没有动态规则源。
 */

export type ConditionValue = string | number | boolean;

export interface DecisionRow<TCondition extends string, TAction extends string> {
  readonly id: string;
  /**
   * 该行要求的条件。键必须是已声明的 TCondition；
   * 值可以是单值或「取值集合内任一」；未列出的条件视为通配（不参与匹配）。
   * 空对象 = 兜底行（总是匹配）。
   */
  readonly when: Readonly<Partial<Record<TCondition, ConditionValue | readonly ConditionValue[]>>>;
  readonly action: TAction;
}

export type DecisionOutcome<TAction extends string> =
  | { readonly matched: true; readonly rowId: string; readonly action: TAction }
  | { readonly matched: false; readonly reason: string; readonly unmetConditions: readonly string[] };

export interface DecisionTable<TCondition extends string, TAction extends string> {
  readonly id: string;
  readonly conditions: readonly TCondition[];
  readonly rows: readonly DecisionRow<TCondition, TAction>[];
  evaluate(facts: Readonly<Partial<Record<TCondition, ConditionValue>>>): DecisionOutcome<TAction>;
}

export class DecisionTableDefinitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DecisionTableDefinitionError';
  }
}

function valuesOf(expected: ConditionValue | readonly ConditionValue[]): readonly ConditionValue[] {
  return Array.isArray(expected) ? expected : [expected as ConditionValue];
}

function matches(actual: ConditionValue | undefined, expected: ConditionValue | readonly ConditionValue[]): boolean {
  if (actual === undefined) return false;
  return valuesOf(expected).includes(actual);
}

/**
 * 构造决策表。定义错误（重复行 ID、未声明条件、空表）在构造期抛出 ——
 * 这是编程错误不是输入错误，必须在启动/测试时立刻暴露。
 */
export function defineDecisionTable<TCondition extends string, TAction extends string>(spec: {
  readonly id: string;
  readonly conditions: readonly TCondition[];
  readonly rows: readonly DecisionRow<TCondition, TAction>[];
}): DecisionTable<TCondition, TAction> {
  if (spec.rows.length === 0) {
    throw new DecisionTableDefinitionError(`决策表 ${spec.id} 至少需要一行`);
  }
  const seen = new Set<string>();
  for (const row of spec.rows) {
    if (seen.has(row.id)) {
      throw new DecisionTableDefinitionError(`决策表 ${spec.id} 存在重复行 ID：${row.id}`);
    }
    seen.add(row.id);
    for (const key of Object.keys(row.when)) {
      if (!spec.conditions.includes(key as TCondition)) {
        throw new DecisionTableDefinitionError(
          `决策表 ${spec.id} 的行 ${row.id} 使用了未声明条件：${key}`,
        );
      }
    }
  }

  return {
    id: spec.id,
    conditions: spec.conditions,
    rows: spec.rows,
    evaluate(facts) {
      const unmet = new Set<TCondition>();
      for (const row of spec.rows) {
        let rowMatched = true;
        for (const condition of spec.conditions) {
          const expected = row.when[condition];
          if (expected === undefined) continue;
          if (!matches(facts[condition], expected)) {
            rowMatched = false;
            unmet.add(condition);
          }
        }
        if (rowMatched) return { matched: true, rowId: row.id, action: row.action };
      }
      const unmetConditions = spec.conditions.filter((condition) => unmet.has(condition));
      return {
        matched: false,
        reason:
          unmetConditions.length === 0
            ? `决策表 ${spec.id} 无匹配行`
            : `决策表 ${spec.id} 无匹配行（未满足条件：${unmetConditions.join(', ')}）`,
        unmetConditions,
      };
    },
  };
}
