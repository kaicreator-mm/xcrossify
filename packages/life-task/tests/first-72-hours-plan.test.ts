/**
 * P3-01 First72 计划推导与边界 — UserContext 变体驱动的初始状态推导 +
 * 非法输入确定性拒绝（上下文隐私红线 / 词表 / 任务包结构）。
 *
 * 关键不变量：
 *   - 步骤状态恒为 TODO：上下文只能「标记与排序」，绝不伪造进度（DONE/IN_PROGRESS）；
 *   - 前提只影响展示（offered / satisfiedByContext），不阻断、不改变状态；
 *   - 缺信息一律 UNKNOWN（不猜），同一 context + 同一 now 推导结果稳定。
 */

import { describe, expect, it } from 'vitest';

import {
  createFirst72Plan,
  createFirst72TaskPack,
  deriveFirst72Plan,
  FIRST72_PACK_ID,
  FIRST72_STEP_IDS,
  parseFirst72TaskPack,
  parseUserContext,
  type UserContext,
} from '../src/index.js';

const NOW = new Date('2026-09-12T00:00:00.000Z');

function userContext(overrides: Partial<UserContext> = {}): UserContext {
  return {
    preferredLanguage: 'en',
    nationality: null,
    arrivalDate: null,
    locations: { current: null, home: null, office: null },
    sim: { state: 'UNKNOWN' },
    payment: { state: 'UNKNOWN', availableMethods: [] },
    ...overrides,
  };
}

const YANGON = { provider: 'city-location', id: 'clp:yangon-morning-market' };

describe('P3-01 UserContext 驱动的计划推导', () => {
  it('刚落地（全未知）→ 前提全 UNKNOWN，就绪度不阻断，全部卡片待用户动作', () => {
    const plan = deriveFirst72Plan(userContext(), { now: NOW });

    expect(plan.prerequisites.satisfied).toEqual([]);
    expect(plan.prerequisites.unresolved).toEqual([
      'SIM_READY',
      'PAYMENT_READY',
      'CASH_AVAILABLE',
      'CURRENT_LOCATION_KNOWN',
      'DESTINATION_KNOWN',
      'ARRIVAL_RECORDED',
    ]);

    // 步骤状态不被上下文伪造：全 TODO，续做锚点是第一步。
    expect(plan.steps.map((step) => step.state)).toEqual(['TODO', 'TODO', 'TODO', 'TODO', 'TODO']);
    expect(plan.currentStepId).toBe('GET_CONNECTED');
    expect(plan.isComplete).toBe(false);

    // GET_CONNECTED 无前提 → READY；其余步骤缺信息 → UNKNOWN（不是 NOT_READY）。
    const readiness: Record<string, string> = {};
    for (const step of plan.steps) readiness[step.stepId] = step.readiness;
    expect(readiness).toEqual({
      GET_CONNECTED: 'READY',
      GET_TO_DESTINATION: 'UNKNOWN',
      MONEY: 'UNKNOWN',
      COMMUNICATE: 'UNKNOWN',
      CURRENT_SITUATION: 'UNKNOWN',
    });

    // 上下文里没有任何已满足前提 → 没有「已可跳过」的卡片。
    for (const step of plan.steps) {
      expect(step.satisfiedByContextActionIds).toEqual([]);
      expect(step.offeredActionIds.length).toBeGreaterThan(0);
    }
  });

  it('已连线（SIM 就绪 + 定位 + 现金 + 到达记录）→ 对应卡片被标记为不再需要', () => {
    const plan = deriveFirst72Plan(
      userContext({
        sim: { state: 'READY' },
        payment: { state: 'READY', availableMethods: ['CASH', 'MOBILE_WALLET'] },
        locations: { current: YANGON, home: null, office: null },
        arrivalDate: new Date('2026-09-10T00:00:00.000Z'),
      }),
      { now: NOW },
    );

    expect(plan.prerequisites.satisfied).toEqual([
      'SIM_READY',
      'PAYMENT_READY',
      'CASH_AVAILABLE',
      'CURRENT_LOCATION_KNOWN',
      'ARRIVAL_RECORDED',
    ]);
    expect(plan.prerequisites.unresolved).toEqual(['DESTINATION_KNOWN']);

    const connect = plan.steps.find((step) => step.stepId === 'GET_CONNECTED');
    expect(connect?.satisfiedByContextActionIds).toContain('first72.connect.card.open-operator-page');
    expect(connect?.offeredActionIds).not.toContain('first72.connect.card.open-operator-page');
    expect(connect?.offeredActionIds).toContain('first72.connect.card.mark-complete');

    const money = plan.steps.find((step) => step.stepId === 'MONEY');
    expect(money?.satisfiedByContextActionIds).toContain('first72.money.card.cash-guidance');

    // 就绪度跟随前提聚合：已声明的全 SATISFIED → READY。
    const readiness: Record<string, string> = {};
    for (const step of plan.steps) readiness[step.stepId] = step.readiness;
    expect(readiness).toEqual({
      GET_CONNECTED: 'READY',
      GET_TO_DESTINATION: 'READY',
      MONEY: 'READY',
      COMMUNICATE: 'READY',
      CURRENT_SITUATION: 'READY',
    });
  });

  it('办理中 / 未就绪变体：PARTIAL 不等于 NOT_READY，NOT_READY 不阻断', () => {
    const inProgress = deriveFirst72Plan(userContext({ sim: { state: 'IN_PROGRESS' } }), { now: NOW });
    const communicate = inProgress.steps.find((step) => step.stepId === 'COMMUNICATE');
    const situation = inProgress.steps.find((step) => step.stepId === 'CURRENT_SITUATION');
    expect(inProgress.prerequisites.states.SIM_READY).toBe('PARTIAL');
    expect(communicate?.readiness).toBe('PARTIAL');
    // CURRENT_SITUATION 声明 [SIM_READY=PARTIAL, CURRENT_LOCATION_KNOWN=UNKNOWN] → 取最差 UNKNOWN。
    expect(situation?.readiness).toBe('UNKNOWN');

    // COMMUNICATE 依然开放：前提不作为门禁。
    expect(communicate?.state).toBe('TODO');
    expect(communicate?.offeredActionIds.length).toBeGreaterThan(0);

    const notReady = deriveFirst72Plan(userContext({ sim: { state: 'NOT_READY' } }), { now: NOW });
    expect(notReady.prerequisites.states.SIM_READY).toBe('UNSATISFIED');
    const notReadySituation = notReady.steps.find((step) => step.stepId === 'CURRENT_SITUATION');
    expect(notReadySituation?.readiness).toBe('NOT_READY');
    expect(notReadySituation?.state).toBe('TODO');
  });

  it('支付变体：READY 但零可用方式 → PAYMENT_READY 仅 PARTIAL；无现金 → 现金卡仍开放', () => {
    const plan = deriveFirst72Plan(
      userContext({ payment: { state: 'READY', availableMethods: [] } }),
      { now: NOW },
    );
    expect(plan.prerequisites.states.PAYMENT_READY).toBe('PARTIAL');
    expect(plan.prerequisites.states.CASH_AVAILABLE).toBe('UNSATISFIED');
    const money = plan.steps.find((step) => step.stepId === 'MONEY');
    expect(money?.satisfiedByContextActionIds).not.toContain('first72.money.card.cash-guidance');
    expect(money?.offeredActionIds).toContain('first72.money.card.cash-guidance');
  });

  it('同 context + 同 now → 推导确定（两次一致）；包与独立装配一致', () => {
    const context = parseUserContext(
      userContext({ sim: { state: 'READY' }, locations: { current: YANGON, home: null, office: null } }),
    );
    expect(context.ok).toBe(true);
    if (!context.ok) return;
    const left = deriveFirst72Plan(context.value, { now: NOW });
    const right = deriveFirst72Plan(context.value, { now: NOW });
    expect(left).toEqual(right);
    expect(left.pack).toEqual(createFirst72TaskPack());
    expect(left.pack.id).toBe(FIRST72_PACK_ID);
  });

  it('边界入口 createFirst72Plan：先解析上下文再做同样推导', () => {
    const plan = createFirst72Plan(
      userContext({ sim: { state: 'BLOCKED' } }),
      { now: NOW },
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.value.prerequisites.states.SIM_READY).toBe('UNSATISFIED');
    expect(plan.value.pack).toEqual(createFirst72TaskPack());
  });
});

describe('P3-01 非法输入确定性拒绝（上下文边界）', () => {
  const garbage: ReadonlyArray<readonly [string, unknown]> = [
    ['null', null],
    ['undefined', undefined],
    ['字符串', 'plan'],
    ['数字', 42],
    ['数组', []],
    ['空对象', {}],
  ];

  it.each(garbage)('%s → 拒绝且不抛异常', (_label, input) => {
    const result = createFirst72Plan(input, { now: NOW });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.length).toBeGreaterThan(0);
  });

  it('隐私红线字段（password / apiKey 嵌套）→ 拒绝而非剥除', () => {
    const topLevel = createFirst72Plan(
      { ...userContext({ sim: { state: 'READY' } }), password: 'hunter2' },
      { now: NOW },
    );
    expect(topLevel.ok).toBe(false);
    if (!topLevel.ok) expect(topLevel.issues.join('；')).toContain('password');

    const nested = createFirst72Plan(
      { ...userContext(), sim: { state: 'READY', credential: { apiKey: 'sk-123' } } },
      { now: NOW },
    );
    expect(nested.ok).toBe(false);
    if (!nested.ok) expect(nested.issues.join('；')).toContain('apiKey');
  });

  it('词表外的上下文取值 → 拒绝（语言 / 国籍码 / 就绪度 / 支付方式 / 日期）', () => {
    const cases: ReadonlyArray<readonly [string, unknown, string]> = [
      // sEnum 的 issue 列出合法值（不回显输入），故按合法值清单断言。
      ['不支持的语言', userContext({ preferredLanguage: 'fr' as unknown as UserContext['preferredLanguage'] }), 'zh-CN | en'],
      ['小写国籍码', userContext({ nationality: 'mm' }), 'ISO 3166-1'],
      ['未知 SIM 状态', userContext({ sim: { state: 'MAYBE' } as unknown as UserContext['sim'] }), 'sim: state:'],
      [
        '枚举外支付方式',
        userContext({ payment: { state: 'READY', availableMethods: ['CRYPTO'] } as unknown as UserContext['payment'] }),
        'payment: availableMethods',
      ],
      ['非法日期', userContext({ arrivalDate: '2026-13-40' as unknown as UserContext['arrivalDate'] }), '日历'],
    ];
    for (const [label, input, expected] of cases) {
      const result = createFirst72Plan(input, { now: NOW });
      expect(result.ok, label).toBe(false);
      if (!result.ok) expect(result.issues.join('；'), label).toContain(expected);
    }
  });
});

describe('P3-01 非法输入确定性拒绝（任务包边界）', () => {
  it('包 ID 不是 First72 → 拒绝', () => {
    const pack = createFirst72TaskPack();
    const result = parseFirst72TaskPack({ ...pack, id: 'resident-essentials' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.join('；')).toContain('first-72-hours');
  });

  it('步骤缺失（只带四步）→ 结构层 order 校验拒绝', () => {
    const pack = createFirst72TaskPack();
    const fourSteps = pack.steps.filter((step) => step.id !== 'MONEY');
    const result = parseFirst72TaskPack({ ...pack, steps: fourSteps });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.join('；')).toContain('order');
  });

  it('外来步骤顶替（order 完整但步骤 ID 不是词表五步）→ 五步校验拒绝', () => {
    const pack = createFirst72TaskPack();
    const foreign = { ...pack.steps[2], id: 'SOME_OTHER_STEP' };
    const result = parseFirst72TaskPack({
      ...pack,
      steps: [pack.steps[0], pack.steps[1], foreign, pack.steps[3], pack.steps[4]].filter(
        (step) => step !== undefined,
      ),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.join('；')).toContain('五步');
  });

  it('步骤 order 值断裂 → 拒绝（order 随步骤走，数组位置无关）', () => {
    const pack = createFirst72TaskPack();
    const broken = pack.steps.map((step, index) => (index === 0 ? { ...step, order: 9 } : step));
    const result = parseFirst72TaskPack({ ...pack, steps: broken });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.join('；')).toContain('order');
  });

  it('数组乱序但 order 值齐全 → 接受（展示顺序由 orderedSteps 决定）', () => {
    const pack = createFirst72TaskPack();
    const reordered = [pack.steps[1], pack.steps[0], ...pack.steps.slice(2)].filter(
      (step) => step !== undefined,
    );
    const result = parseFirst72TaskPack({ ...pack, steps: reordered });
    expect(result.ok).toBe(true);
  });

  it('BLOCKED 无阻塞理由 → 拒绝', () => {
    const pack = createFirst72TaskPack();
    const blocked = pack.steps.map((step, index) =>
      index === 0 ? { ...step, state: 'BLOCKED' as const, blockedReason: null } : step,
    );
    const result = parseFirst72TaskPack({ ...pack, steps: blocked });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.issues.join('；')).toContain('阻塞理由');
  });

  it('垃圾输入 → 拒绝不抛异常', () => {
    for (const input of [null, undefined, 'x', 42, [], {}]) {
      const result = parseFirst72TaskPack(input);
      expect(result.ok).toBe(false);
    }
  });
});
