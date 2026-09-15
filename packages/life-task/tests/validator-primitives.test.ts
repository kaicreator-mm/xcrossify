/**
 * P1-05 Validator 原语 — Constraint / Validator / 决策表。
 * 不变量优先：先测「不该抛异常」「不该放过」，再测满足路径。
 */

import { describe, expect, it } from 'vitest';

import {
  checkEvidenceRequirements,
  constraintFailure,
  CONSTRAINT_PASS,
  DecisionTableDefinitionError,
  defineDecisionTable,
  defineValidator,
  evaluateConstraints,
  predicateConstraint,
  type DecisionOutcome,
  type EvidenceRequirement,
  type EvidenceRef,
  type ValidatorInput,
} from '../src/index.js';

const NOW = new Date('2026-09-12T00:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

function at(daysFromNow: number): Date {
  return new Date(NOW.getTime() + daysFromNow * DAY_MS);
}

function evidence(overrides: Partial<EvidenceRef> = {}): EvidenceRef {
  return {
    evidenceId: 'ev-1',
    kind: 'RATE',
    sourceRef: 'https://rate.example.com/mmk',
    observedAt: at(0),
    expiresAt: null,
    ...overrides,
  };
}

const RATE_REQUIREMENT: EvidenceRequirement = {
  id: 'rate-current',
  kind: 'RATE',
  required: true,
  maxAgeDays: 2,
  description: '汇率 2 天内有效',
};

interface MoneyFacts {
  readonly paymentReady: boolean;
  readonly hasCash: boolean;
}

function moneyFacts(overrides: Partial<MoneyFacts> = {}): MoneyFacts {
  return { paymentReady: true, hasCash: true, ...overrides };
}

describe('P1-05 Constraint', () => {
  it('predicateConstraint 通过 → CONSTRAINT_PASS，不通过 → 带理由失败', () => {
    const ready = predicateConstraint<MoneyFacts>({
      id: 'payment-ready',
      description: '支付前提必须就绪',
      predicate: (facts) => facts.paymentReady,
      reason: '支付准备未完成，无法给出付款建议',
    });
    expect(ready.check(moneyFacts())).toEqual(CONSTRAINT_PASS);
    expect(ready.check(moneyFacts({ paymentReady: false }))).toEqual({
      ok: false,
      reason: '支付准备未完成，无法给出付款建议',
    });

    const fromFacts = predicateConstraint<MoneyFacts>({
      id: 'cash-first',
      description: '先提示现金',
      predicate: (facts) => facts.hasCash,
      reason: (facts) => `用户没有现金（hasCash=${String(facts.hasCash)}）`,
    });
    expect(fromFacts.check(moneyFacts({ hasCash: false }))).toEqual({
      ok: false,
      reason: '用户没有现金（hasCash=false）',
    });
  });

  it('evaluateConstraints 收集全部失败（不短路）', () => {
    const failures = evaluateConstraints(
      [
        predicateConstraint<MoneyFacts>({ id: 'a', description: 'a', predicate: () => false, reason: 'A 失败' }),
        predicateConstraint<MoneyFacts>({ id: 'b', description: 'b', predicate: () => true, reason: '不该出现' }),
        predicateConstraint<MoneyFacts>({ id: 'c', description: 'c', predicate: () => false, reason: 'C 失败' }),
      ],
      moneyFacts(),
    );
    expect(failures).toEqual([
      { constraintId: 'a', reason: 'A 失败' },
      { constraintId: 'c', reason: 'C 失败' },
    ]);
  });

  it('约束自身抛错按不满足处理（fail-closed，不向外抛）', () => {
    const exploding = {
      id: 'boom',
      description: '会抛错的约束',
      check: (): never => {
        throw new Error('字段缺失');
      },
    };
    const failures = evaluateConstraints([exploding], moneyFacts());
    expect(failures).toHaveLength(1);
    expect(failures[0]?.constraintId).toBe('boom');
    expect(failures[0]?.reason).toContain('按不满足处理');
    expect(failures[0]?.reason).toContain('字段缺失');
    expect(constraintFailure('x')).toEqual({ ok: false, reason: 'x' });
  });
});

describe('P1-05 Validator', () => {
  const validator = defineValidator<MoneyFacts>({
    id: 'money-step',
    description: 'MONEY 步骤的前置与证据要求',
    constraints: [
      predicateConstraint<MoneyFacts>({
        id: 'payment-ready',
        description: '支付前提就绪',
        predicate: (facts) => facts.paymentReady,
        reason: '支付准备未完成',
      }),
    ],
    evidenceRequirements: [RATE_REQUIREMENT],
  });

  function input(facts: MoneyFacts, refs: readonly EvidenceRef[]): ValidatorInput<MoneyFacts> {
    return { facts, evidence: refs };
  }

  it('约束与证据都满足 → ok', () => {
    const report = validator.validate(input(moneyFacts(), [evidence()]), NOW);
    expect(report).toEqual({ ok: true, failures: [] });
  });

  it('约束失败 → CONSTRAINT_FAILED（带约束 ID 与理由）', () => {
    const report = validator.validate(input(moneyFacts({ paymentReady: false }), [evidence()]), NOW);
    expect(report.ok).toBe(false);
    expect(report.failures).toEqual([
      { code: 'CONSTRAINT_FAILED', refId: 'payment-ready', reason: '支付准备未完成' },
    ]);
  });

  it('必需证据缺失 → EVIDENCE_MISSING；陈旧 → EVIDENCE_STALE', () => {
    const missing = validator.validate(input(moneyFacts(), []), NOW);
    expect(missing.failures.map((failure) => failure.code)).toEqual(['EVIDENCE_MISSING']);
    expect(missing.failures[0]?.refId).toBe('rate-current');

    const stale = validator.validate(input(moneyFacts(), [evidence({ observedAt: at(-30) })]), NOW);
    expect(stale.failures.map((failure) => failure.code)).toEqual(['EVIDENCE_STALE']);

    const unknown = validator.validate(input(moneyFacts(), [evidence({ observedAt: null })]), NOW);
    expect(unknown.failures.map((failure) => failure.code)).toEqual(['EVIDENCE_UNKNOWN_FRESHNESS']);
  });

  it('非必需证据缺失不阻断', () => {
    const optional = defineValidator<MoneyFacts>({
      id: 'optional-evidence',
      description: '可选证据',
      evidenceRequirements: [{ ...RATE_REQUIREMENT, required: false }],
    });
    expect(optional.validate(input(moneyFacts(), []), NOW).ok).toBe(true);
  });

  it('边界脏输入 → INVALID_INPUT，绝不抛异常', () => {
    const garbage = [
      null,
      undefined,
      'x',
      [],
      {},
      { evidence: [] },
      { facts: moneyFacts() },
      { facts: moneyFacts(), evidence: 'x' },
      { facts: moneyFacts(), evidence: [{ evidenceId: 'ev' }] },
      { facts: moneyFacts(), evidence: [{ ...evidence(), kind: 'WEATHER' }] },
    ];
    for (const bad of garbage) {
      const report = validator.validate(bad as unknown as ValidatorInput<MoneyFacts>, NOW);
      expect(report.ok, JSON.stringify(bad)).toBe(false);
      expect(report.failures.length).toBeGreaterThan(0);
      expect(report.failures[0]?.code).toBe('INVALID_INPUT');
    }
  });

  it('证据逐条运行时校验失败时指出下标', () => {
    const report = validator.validate(
      input(moneyFacts(), [evidence(), { evidenceId: 'bad' } as unknown as EvidenceRef]),
      NOW,
    );
    expect(report.failures[0]?.code).toBe('INVALID_INPUT');
    expect(report.failures[0]?.reason).toContain('[1]');
  });

  it('同一输入与同一 now 判定结果稳定', () => {
    const facts = moneyFacts();
    const refs = [evidence({ observedAt: at(-1) })];
    expect(validator.validate(input(facts, refs), NOW)).toEqual(validator.validate(input(facts, refs), NOW));
    expect(checkEvidenceRequirements([RATE_REQUIREMENT], refs, NOW).ok).toBe(true);
  });
});

describe('P1-05 类型化决策表', () => {
  type Condition = 'simState' | 'hasCash' | 'language';
  type Action = 'BUY_SIM' | 'USE_CASH' | 'TRANSLATE_GUIDE' | 'ASK_HUMAN';
  type Outcome = DecisionOutcome<Action>;

  /** 断言辅助：无匹配即视为用例失败（避免在断言里散落 matched 判断）。 */
  function rowId(outcome: Outcome): string {
    if (!outcome.matched) throw new Error(`预期匹配到某行，实际未匹配：${outcome.reason}`);
    return outcome.rowId;
  }

  const table = defineDecisionTable<Condition, Action>({
    id: 'first72-routing',
    conditions: ['simState', 'hasCash', 'language'],
    rows: [
      { id: 'sim-missing', when: { simState: 'NOT_READY' }, action: 'BUY_SIM' },
      { id: 'no-cash', when: { simState: 'READY', hasCash: false }, action: 'USE_CASH' },
      { id: 'zh-help', when: { language: ['zh-CN', 'en'] }, action: 'TRANSLATE_GUIDE' },
      { id: 'fallback', when: {}, action: 'ASK_HUMAN' },
    ],
  });

  it('首个匹配行胜出（顺序即优先级）', () => {
    expect(table.evaluate({ simState: 'NOT_READY', language: 'zh-CN' })).toEqual({
      matched: true,
      rowId: 'sim-missing',
      action: 'BUY_SIM',
    });
    expect(table.evaluate({ simState: 'READY', hasCash: false, language: 'zh-CN' })).toEqual({
      matched: true,
      rowId: 'no-cash',
      action: 'USE_CASH',
    });
  });

  it('取值集合与兜底行都按预期工作', () => {
    expect(rowId(table.evaluate({ simState: 'READY', hasCash: true, language: 'en' }))).toBe('zh-help');
    expect(rowId(table.evaluate({}))).toBe('fallback');
    expect(rowId(table.evaluate({ simState: 'IN_PROGRESS' }))).toBe('fallback');
  });

  it('无匹配且无兜底行时给出未满足条件（确定性理由）', () => {
    const strict = defineDecisionTable<Condition, Action>({
      id: 'strict',
      conditions: ['simState', 'hasCash'],
      rows: [{ id: 'only', when: { simState: 'READY', hasCash: true }, action: 'USE_CASH' }],
    });
    const outcome = strict.evaluate({ simState: 'READY', hasCash: false });
    expect(outcome.matched).toBe(false);
    if (!outcome.matched) {
      expect(outcome.unmetConditions).toEqual(['hasCash']);
      expect(outcome.reason).toContain('hasCash');
    }
  });

  it('定义错误在构造期抛出（重复行 ID / 未声明条件 / 空表）', () => {
    expect(() =>
      defineDecisionTable<Condition, Action>({
        id: 'dup',
        conditions: ['simState'],
        rows: [
          { id: 'x', when: {}, action: 'ASK_HUMAN' },
          { id: 'x', when: {}, action: 'BUY_SIM' },
        ],
      }),
    ).toThrow(DecisionTableDefinitionError);
    expect(() =>
      defineDecisionTable<Condition, Action>({
        id: 'unknown-condition',
        conditions: ['simState'],
        rows: [{ id: 'x', when: { hasCash: true } as unknown as Partial<Record<Condition, boolean>>, action: 'ASK_HUMAN' }],
      }),
    ).toThrow(/未声明条件/);
    expect(() =>
      defineDecisionTable<Condition, Action>({ id: 'empty', conditions: ['simState'], rows: [] }),
    ).toThrow(/至少需要一行/);
  });
});
