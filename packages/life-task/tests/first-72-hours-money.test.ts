/**
 * P3-04 MONEY 步骤实现 — 输入/结果契约、支付就绪度评估、汇率新鲜度四态（fail-closed）、
 * 现金/兑换指引、兑换点引用、动作卡槽位填充与支付安全红线。
 *
 * 关键不变量：
 *   - 就绪度只读透传：UNKNOWN 绝不当 READY，无可用方式即无支付条件；
 *   - 汇率数值只在 RATE 证据 CURRENT 时进入载荷；陈旧/时间不明/无出处一律 STALE/UNKNOWN/UNGROUNDED，
 *     卡片保持 PLACEHOLDER 并携带 STALE / UNKNOWN 警告 messageKey（陈旧数值不进结果文本）；
 *   - 兑换点只存 (provider, id)：适配器原始字段与本地地点主数据（坐标/地址/行政区划）确定性拒绝；
 *   - 平台无支付提交路径：动作词表与 MONEY 卡片都不含支付类原语，requestedPaymentExecution=true 拒绝；
 *   - 凭据类字段（卡号/CVV/OTP/密码）拒绝而非剥除；不安全 URL 拒绝。
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  ACTION_KINDS,
  ACTION_WARNING_MESSAGE_KEYS,
  evaluateFirst72Claims,
  FIRST72_MONEY_CLAIMS,
  FIRST72_MONEY_EXCHANGE_LOCATION_REQUIREMENT,
  FIRST72_MONEY_PAYMENT_REQUIREMENT,
  FIRST72_MONEY_RATE_REQUIREMENT,
  FIRST72_MONEY_ROUTING_TABLE,
  FIRST72_PACK_ID,
  FIRST72_STEP_CARD_TEMPLATES,
  first72CardIsPresentableAsCurrent,
  first72MoneyRoutingFacts,
  placeholderEvidenceRef,
  type EvidenceRef,
  type First72BoundActionCard,
  type First72MoneyFacts,
} from '../src/index.js';
import {
  assembleFirst72MoneyStep,
  FIRST72_MONEY_PAYLOAD_SLOTS,
  FIRST72_MONEY_READINESS_BLOCK_MESSAGE_KEYS,
  FIRST72_MONEY_NOTICE_MESSAGE_KEYS,
  parseFirst72MoneyInput,
  resolveFirst72MoneyExchange,
  resolveFirst72MoneyRate,
  resolveFirst72MoneyReadiness,
  type First72MoneyInput,
} from '../src/first-72-hours/money.js';

const NOW = new Date('2026-09-12T00:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

function at(daysBeforeNow: number): Date {
  return new Date(NOW.getTime() - daysBeforeNow * DAY_MS);
}

function rateEvidence(overrides: Partial<EvidenceRef> = {}): EvidenceRef {
  return {
    evidenceId: 'ev-rate',
    kind: 'RATE',
    sourceRef: 'https://rates.example.com/usd-mmk',
    observedAt: at(0),
    expiresAt: null,
    ...overrides,
  };
}

function paymentEvidence(overrides: Partial<EvidenceRef> = {}): EvidenceRef {
  return {
    evidenceId: 'ev-payment',
    kind: 'PAYMENT',
    sourceRef: 'https://payments.example.com/mm/accepted',
    observedAt: at(1),
    expiresAt: null,
    ...overrides,
  };
}

function locationEvidence(overrides: Partial<EvidenceRef> = {}): EvidenceRef {
  return {
    evidenceId: 'ev-exchange-location',
    kind: 'LOCATION',
    sourceRef: 'https://clp.example.com/atm-0001',
    observedAt: at(1),
    expiresAt: null,
    ...overrides,
  };
}

/** 合法输入基线：现金/兑换指引三条 + 兑换点/ATM 两个 + 新鲜 USD→MMK 汇率。 */
function moneyInput(overrides: Partial<First72MoneyInput> = {}): First72MoneyInput {
  return {
    sim: { state: 'READY' },
    payment: { state: 'READY', availableMethods: ['CASH', 'BANK_CARD'] },
    guideEntries: [
      {
        entryKey: 'first72.money.guide.cash-on-hand',
        kind: 'CASH_ON_HAND',
        value: 'Keep about MMK 50,000 in small notes.',
      },
      {
        entryKey: 'first72.money.guide.atm-withdrawal',
        kind: 'ATM_WITHDRAWAL',
        value: 'ATMs accept foreign cards; fee is MMK 5,000 per withdrawal.',
      },
      {
        entryKey: 'first72.money.guide.exchange-counter',
        kind: 'EXCHANGE_COUNTER',
        value: 'Exchange counters at the airport and Junction Square.',
      },
    ],
    exchangeLocations: [
      { provider: 'city-location', id: 'atm-0001', label: 'ATM, Junction Square' },
      { provider: 'city-location', id: 'exchange-0002', label: 'Exchange counter, Terminal 2' },
    ],
    rateQuote: {
      baseCurrency: 'USD',
      quoteCurrency: 'MMK',
      valueText: '2100',
      sourceUrl: 'https://rates.example.com/usd-mmk',
    },
    evidence: [rateEvidence(), paymentEvidence(), locationEvidence()],
    ...overrides,
  };
}

function cardBySlot(cards: readonly First72BoundActionCard[], slotId: string): First72BoundActionCard {
  const template = FIRST72_STEP_CARD_TEMPLATES.MONEY.find((item) => item.payloadSlotId === slotId);
  if (template === undefined) throw new Error(`模板缺失：${slotId}`);
  const bound = cards.find((item) => item.templateId === template.id);
  if (bound === undefined) throw new Error(`卡片缺失：${template.id}`);
  return bound;
}

function assembled(input: First72MoneyInput) {
  const result = assembleFirst72MoneyStep(input, { now: NOW });
  if (!result.ok) throw new Error(`装配失败：${result.issues.join('；')}`);
  return result.value;
}

const MONEY_MODULE_SOURCE = readFileSync(
  fileURLToPath(new URL('../src/first-72-hours/money.ts', import.meta.url)),
  'utf8',
);

describe('P3-04 输入契约（First72 money input schema only）', () => {
  it('合法输入通过解析；rateQuote=null 与空兑换点也接受（provider 无数据不是输入错误）', () => {
    expect(parseFirst72MoneyInput(moneyInput()).ok).toBe(true);
    expect(parseFirst72MoneyInput(moneyInput({ rateQuote: null })).ok).toBe(true);
    expect(parseFirst72MoneyInput(moneyInput({ exchangeLocations: [], guideEntries: [] })).ok).toBe(true);
  });

  it.each([null, undefined, 'money', 42, [], {}])('垃圾输入 %s → 拒绝且不抛异常', (input) => {
    const parsed = parseFirst72MoneyInput(input);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.issues.length).toBeGreaterThan(0);
  });

  it('隐私红线字段拒绝而非剥除：密码/卡号/OTP/CVV 藏在条目、地点、汇率或证据里都不行', () => {
    const inEntry = parseFirst72MoneyInput(
      moneyInput({
        guideEntries: [
          {
            entryKey: 'first72.money.guide.cash-on-hand',
            kind: 'CASH_ON_HAND',
            value: 'x',
            password: 'hunter2',
          } as unknown as First72MoneyInput['guideEntries'][number],
        ],
      }),
    );
    expect(inEntry.ok).toBe(false);
    if (!inEntry.ok) expect(inEntry.issues.join('；')).toContain('password');

    const inLocation = parseFirst72MoneyInput(
      moneyInput({
        exchangeLocations: [
          { provider: 'city-location', id: 'atm-0001', cardNumber: '4111111111111111' },
        ] as unknown as First72MoneyInput['exchangeLocations'],
      }),
    );
    expect(inLocation.ok).toBe(false);
    if (!inLocation.ok) expect(inLocation.issues.join('；')).toContain('cardNumber');

    const inRate = parseFirst72MoneyInput(
      moneyInput({
        rateQuote: {
          baseCurrency: 'USD',
          quoteCurrency: 'MMK',
          valueText: '2100',
          otp: '123456',
        } as unknown as First72MoneyInput['rateQuote'],
      }),
    );
    expect(inRate.ok).toBe(false);
    if (!inRate.ok) expect(inRate.issues.join('；')).toContain('otp');

    const inEvidence = parseFirst72MoneyInput(
      moneyInput({
        evidence: [{ ...rateEvidence(), cvv: '123' } as unknown as EvidenceRef],
      }),
    );
    expect(inEvidence.ok).toBe(false);
    if (!inEvidence.ok) expect(inEvidence.issues.join('；')).toContain('cvv');
  });

  it('请求平台提交支付 → 确定性拒绝（P3-04 Do not：平台从不代付）', () => {
    const parsed = parseFirst72MoneyInput(moneyInput({ requestedPaymentExecution: true }));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.issues.join('；')).toContain('支付');
    // 显式 false 与缺省都放行。
    expect(parseFirst72MoneyInput(moneyInput({ requestedPaymentExecution: false })).ok).toBe(true);
  });

  it('地点引用只接受 provider+id：本地主数据（坐标/地址/行政区划）与适配器原始字段都拒绝', () => {
    const coordinates = parseFirst72MoneyInput(
      moneyInput({
        exchangeLocations: [
          { provider: 'city-location', id: 'atm-0001', latitude: 16.8, longitude: 96.1 },
        ] as unknown as First72MoneyInput['exchangeLocations'],
      }),
    );
    expect(coordinates.ok).toBe(false);
    if (!coordinates.ok) expect(coordinates.issues.join('；')).toContain('主数据');

    const addressLine = parseFirst72MoneyInput(
      moneyInput({
        exchangeLocations: [
          { provider: 'city-location', id: 'atm-0001', addressLine: 'No.1 Main Street' },
        ] as unknown as First72MoneyInput['exchangeLocations'],
      }),
    );
    expect(addressLine.ok).toBe(false);
    if (!addressLine.ok) expect(addressLine.issues.join('；')).toContain('主数据');

    const unmappedCandidate = parseFirst72MoneyInput(
      moneyInput({
        exchangeLocations: [
          { provider: 'city-location', id: 'atm-0001', displayName: 'ATM', adminPath: ['Yangon'] },
        ] as unknown as First72MoneyInput['exchangeLocations'],
      }),
    );
    expect(unmappedCandidate.ok).toBe(false);
    if (!unmappedCandidate.ok) expect(unmappedCandidate.issues.join('；')).toContain('适配器');

    // 合法引用照常放行（label 是展示快照，不是主数据）。
    expect(
      parseFirst72MoneyInput(moneyInput({ exchangeLocations: [{ provider: 'city-location', id: 'atm-0001' }] })).ok,
    ).toBe(true);
  });

  it('不安全 URL（javascript:）与词表外的货币代码/数字形态 → 拒绝', () => {
    const unsafeUrl = parseFirst72MoneyInput(
      moneyInput({
        rateQuote: {
          baseCurrency: 'USD',
          quoteCurrency: 'MMK',
          valueText: '2100',
          sourceUrl: 'javascript:alert(1)',
        },
      }),
    );
    expect(unsafeUrl.ok).toBe(false);
    if (!unsafeUrl.ok) expect(unsafeUrl.issues.join('；')).toContain('http');

    const lowercaseCurrency = parseFirst72MoneyInput(
      moneyInput({ rateQuote: { baseCurrency: 'usd', quoteCurrency: 'MMK', valueText: '2100' } }),
    );
    expect(lowercaseCurrency.ok).toBe(false);

    const formattedValue = parseFirst72MoneyInput(
      moneyInput({ rateQuote: { baseCurrency: 'USD', quoteCurrency: 'MMK', valueText: '2,100 MMK' } }),
    );
    expect(formattedValue.ok).toBe(false);
  });

  it('指引条目 key 必须是语言中性 key（自然文案 / 错误前缀 / 大写 → 拒绝）', () => {
    for (const entryKey of ['first72.money.guide.先带现金', 'money.guide.cash', 'FIRST72.MONEY.GUIDE.CASH']) {
      const parsed = parseFirst72MoneyInput(
        moneyInput({ guideEntries: [{ entryKey, kind: 'CASH_ON_HAND', value: 'x' }] }),
      );
      expect(parsed.ok, entryKey).toBe(false);
    }
  });
});

describe('P3-04 支付就绪度评估（只读上下文标记 + 支付方式证据）', () => {
  function readiness(overrides: {
    readonly sim?: First72MoneyInput['sim'];
    readonly payment?: First72MoneyInput['payment'];
    readonly evidence?: readonly EvidenceRef[];
  }) {
    return resolveFirst72MoneyReadiness({
      sim: overrides.sim ?? { state: 'READY' },
      payment: overrides.payment ?? { state: 'READY', availableMethods: ['CASH'] },
      evidence: overrides.evidence ?? [paymentEvidence()],
      now: NOW,
    });
  }

  it('READY + 有可用方式 + 新鲜方式证据 → 具备支付条件（不等于允许平台代付）', () => {
    const view = readiness({ payment: { state: 'READY', availableMethods: ['CASH', 'BANK_CARD'] } });
    expect(view.canPay).toBe(true);
    expect(view.state).toBe('READY');
    expect(view.blockCode).toBeNull();
    expect(view.blockMessageKey).toBeNull();
    expect(view.availableMethods).toEqual(['CASH', 'BANK_CARD']);
    expect(view.methodsState).toBe('CURRENT');
    expect(view.methodsMessageKey).toBe('first72.money.payment.state.current');
    expect(view.methodsPresentable).toBe(true);
    expect(view.notices).toEqual([]);
  });

  it('UNKNOWN / NOT_READY / IN_PROGRESS / BLOCKED 各自给出确定性阻塞码（UNKNOWN 绝不当 READY）', () => {
    const cases: ReadonlyArray<readonly [First72MoneyInput['payment']['state'], string]> = [
      ['UNKNOWN', 'PAYMENT_STATE_UNKNOWN'],
      ['NOT_READY', 'PAYMENT_NOT_READY'],
      ['IN_PROGRESS', 'PAYMENT_IN_PROGRESS'],
      ['BLOCKED', 'PAYMENT_BLOCKED'],
    ];
    for (const [state, code] of cases) {
      const view = readiness({ payment: { state, availableMethods: [] } });
      expect(view.canPay, state).toBe(false);
      expect(view.blockCode, state).toBe(code);
      expect(view.blockMessageKey, state).toBe(
        FIRST72_MONEY_READINESS_BLOCK_MESSAGE_KEYS[code as keyof typeof FIRST72_MONEY_READINESS_BLOCK_MESSAGE_KEYS],
      );
    }
  });

  it('READY 但没有任何可用方式 → NO_AVAILABLE_METHODS（有标记不等于有条件）', () => {
    const view = readiness({ payment: { state: 'READY', availableMethods: [] } });
    expect(view.canPay).toBe(false);
    expect(view.blockCode).toBe('NO_AVAILABLE_METHODS');
    expect(view.blockMessageKey).toBe('first72.money.readiness.block.no_available_methods');
  });

  it('方式可用性由 PAYMENT 证据判定：陈旧 → STALE、观测时刻不明 → UNKNOWN、无证据 → UNGROUNDED', () => {
    const stale = readiness({ evidence: [paymentEvidence({ observedAt: at(31) })] });
    expect(stale.methodsState).toBe('STALE');
    expect(stale.methodsMessageKey).toBe('first72.money.payment.state.stale');
    expect(stale.methodsPresentable).toBe(false);

    const unknown = readiness({ evidence: [paymentEvidence({ observedAt: null })] });
    expect(unknown.methodsState).toBe('UNKNOWN_FRESHNESS');

    const ungrounded = readiness({ evidence: [] });
    expect(ungrounded.methodsState).toBe('UNGROUNDED');
    expect(ungrounded.methodsMessageKey).toBe('first72.money.payment.state.ungrounded');

    const boundary = readiness({ evidence: [paymentEvidence({ observedAt: at(30) })] });
    expect(boundary.methodsState).toBe('CURRENT');
  });

  it('手机钱包方式 + SIM 未就绪 → 只提示去确认（不阻断、不断言）', () => {
    const view = readiness({
      sim: { state: 'NOT_READY' },
      payment: { state: 'READY', availableMethods: ['MOBILE_WALLET'] },
    });
    expect(view.notices).toEqual([
      { code: 'MOBILE_WALLET_NEEDS_SIM', messageKey: FIRST72_MONEY_NOTICE_MESSAGE_KEYS.MOBILE_WALLET_NEEDS_SIM },
    ]);
    expect(view.simState).toBe('NOT_READY');
    expect(FIRST72_MONEY_NOTICE_MESSAGE_KEYS.MOBILE_WALLET_NEEDS_SIM).toBe(
      'first72.money.notice.mobile_wallet_needs_sim',
    );

    const simReady = readiness({
      sim: { state: 'READY' },
      payment: { state: 'READY', availableMethods: ['MOBILE_WALLET'] },
    });
    expect(simReady.notices).toEqual([]);

    const cashOnly = readiness({
      sim: { state: 'NOT_READY' },
      payment: { state: 'READY', availableMethods: ['CASH'] },
    });
    expect(cashOnly.notices).toEqual([]);
  });
});

describe('P3-04 汇率新鲜度（fail-closed：非 CURRENT 时数值绝不交出）', () => {
  const quote = moneyInput().rateQuote;

  it('新鲜汇率 → CURRENT 且可呈现，文本是语言中立的「1 BASE = VALUE QUOTE」', () => {
    const view = resolveFirst72MoneyRate({ rateQuote: quote, evidence: [rateEvidence()], now: NOW });
    expect(view.state).toBe('CURRENT');
    expect(view.messageKey).toBe('first72.money.rate.state.current');
    expect(view.presentable).toBe(true);
    expect(view.text).toBe('1 USD = 2100 MMK');
    expect(view.evidenceId).toBe('ev-rate');
    expect(view.blockingRequirementIds).toEqual([]);
  });

  it('超过 2 天 → STALE；恰好 2 天仍 CURRENT（与 P3-01 证据要求一致）', () => {
    const stale = resolveFirst72MoneyRate({ rateQuote: quote, evidence: [rateEvidence({ observedAt: at(3) })], now: NOW });
    expect(stale.state).toBe('STALE');
    expect(stale.messageKey).toBe('first72.money.rate.state.stale');
    expect(stale.presentable).toBe(false);
    expect(stale.text).toBeNull();

    const boundary = resolveFirst72MoneyRate({
      rateQuote: quote,
      evidence: [rateEvidence({ observedAt: at(2) })],
      now: NOW,
    });
    expect(boundary.state).toBe('CURRENT');
  });

  it('observedAt=null → UNKNOWN_FRESHNESS；无 RATE 证据 → UNGROUNDED 且显式列出缺失要求', () => {
    const unknown = resolveFirst72MoneyRate({
      rateQuote: quote,
      evidence: [rateEvidence({ observedAt: null })],
      now: NOW,
    });
    expect(unknown.state).toBe('UNKNOWN_FRESHNESS');
    expect(unknown.messageKey).toBe('first72.money.rate.state.unknown_freshness');
    expect(unknown.text).toBeNull();

    const ungrounded = resolveFirst72MoneyRate({ rateQuote: quote, evidence: [], now: NOW });
    expect(ungrounded.state).toBe('UNGROUNDED');
    expect(ungrounded.messageKey).toBe('first72.money.rate.state.ungrounded');
    expect(ungrounded.blockingRequirementIds).toEqual([FIRST72_MONEY_RATE_REQUIREMENT.id]);
    expect(ungrounded.text).toBeNull();
  });

  it('占位证据（observedAt=null）与无证据同罪：汇率不得呈现为当前', () => {
    const placeholder = resolveFirst72MoneyRate({
      rateQuote: quote,
      evidence: [placeholderEvidenceRef(FIRST72_MONEY_RATE_REQUIREMENT)],
      now: NOW,
    });
    expect(placeholder.presentable).toBe(false);
    expect(placeholder.text).toBeNull();
  });

  it('证据新鲜但 provider 未取到数值 → 不可呈现（缺数据不是错误，但不许编一个数）', () => {
    const view = resolveFirst72MoneyRate({ rateQuote: null, evidence: [rateEvidence()], now: NOW });
    expect(view.state).toBe('CURRENT');
    expect(view.presentable).toBe(false);
    expect(view.text).toBeNull();
  });
});

describe('P3-04 兑换点/ATM 引用（只存 provider+id）', () => {
  it('地点引用按适配器顺序透传，选出第一项；新鲜 LOCATION 证据 → CURRENT', () => {
    const view = resolveFirst72MoneyExchange({
      exchangeLocations: moneyInput().exchangeLocations,
      evidence: [locationEvidence()],
      now: NOW,
    });
    expect(view.locations.map((ref) => [ref.provider, ref.id])).toEqual([
      ['city-location', 'atm-0001'],
      ['city-location', 'exchange-0002'],
    ]);
    expect(view.selected).toEqual({ provider: 'city-location', id: 'atm-0001', label: 'ATM, Junction Square' });
    expect(view.state).toBe('CURRENT');
    expect(view.messageKey).toBe('first72.money.exchange.state.current');
  });

  it('陈旧 LOCATION 证据 → STALE（可选要求：缺失只提示不阻断）', () => {
    const stale = resolveFirst72MoneyExchange({
      exchangeLocations: moneyInput().exchangeLocations,
      evidence: [locationEvidence({ observedAt: at(91) })],
      now: NOW,
    });
    expect(stale.state).toBe('STALE');
    expect(stale.messageKey).toBe('first72.money.exchange.state.stale');

    const none = resolveFirst72MoneyExchange({
      exchangeLocations: moneyInput().exchangeLocations,
      evidence: [],
      now: NOW,
    });
    expect(none.state).toBe('UNGROUNDED');
    expect(none.locations).toHaveLength(2);

    const empty = resolveFirst72MoneyExchange({ exchangeLocations: [], evidence: [], now: NOW });
    expect(empty.selected).toBeNull();
  });
});

describe('P3-04 动作卡槽位填充（COPY / OPEN_MAP / COPY / MARK_COMPLETE）', () => {
  it('槽位常量与 P3-01 冻结模板一致（漂移即失败）', () => {
    const templateSlots = FIRST72_STEP_CARD_TEMPLATES.MONEY.map((template) => template.payloadSlotId)
      .filter((slotId): slotId is string => slotId !== null)
      .sort();
    expect(templateSlots).toEqual(
      [
        FIRST72_MONEY_PAYLOAD_SLOTS.cashGuidanceText,
        FIRST72_MONEY_PAYLOAD_SLOTS.exchangeLocation,
        FIRST72_MONEY_PAYLOAD_SLOTS.rateText,
      ].sort(),
    );
  });

  it('全量填充：四张卡 BOUND，载荷来自各自指定数据源，无未填充槽位', () => {
    const result = assembled(moneyInput());
    const cards = result.cards;
    expect(cards.map((bound) => bound.card.action.kind)).toEqual(['COPY', 'OPEN_MAP', 'COPY', 'MARK_COMPLETE']);
    expect(cards.every((bound) => bound.status === 'BOUND')).toBe(true);
    expect(cards.every((bound) => bound.unfilledSlots.length === 0)).toBe(true);

    // COPY ← 指引条目的 value 按声明顺序连接（运行时数据，不是代码内嵌译文）。
    const cashGuidance = cardBySlot(cards, FIRST72_MONEY_PAYLOAD_SLOTS.cashGuidanceText);
    expect(cashGuidance.card.action).toEqual({
      kind: 'COPY',
      text: [
        'Keep about MMK 50,000 in small notes.',
        'ATMs accept foreign cards; fee is MMK 5,000 per withdrawal.',
        'Exchange counters at the airport and Junction Square.',
      ].join('\n'),
    });

    // OPEN_MAP ← exchangeLocations[0]（外部权威引用，交接而非本地主数据）。
    const exchange = cardBySlot(cards, FIRST72_MONEY_PAYLOAD_SLOTS.exchangeLocation);
    expect(exchange.card.action).toEqual({
      kind: 'OPEN_MAP',
      location: { provider: 'city-location', id: 'atm-0001', label: 'ATM, Junction Square' },
    });

    // COPY ← 新鲜汇率文本。
    const rate = cardBySlot(cards, FIRST72_MONEY_PAYLOAD_SLOTS.rateText);
    expect(rate.card.action).toEqual({ kind: 'COPY', text: '1 USD = 2100 MMK' });
    expect(first72CardIsPresentableAsCurrent(rate, NOW)).toBe(true);

    // MARK_COMPLETE 创建即绑定。
    const markComplete = cards[3];
    expect(markComplete?.card.action).toEqual({ kind: 'MARK_COMPLETE', stepId: 'MONEY' });
  });

  it('provider 无数据 → 对应卡保持 PLACEHOLDER 并显式列出槽位；步骤仍可续做', () => {
    const result = assembled(moneyInput({ guideEntries: [], exchangeLocations: [], rateQuote: null, evidence: [] }));
    const cards = result.cards;
    expect(cards.map((bound) => bound.status)).toEqual(['PLACEHOLDER', 'PLACEHOLDER', 'PLACEHOLDER', 'BOUND']);
    expect(cards[0]?.unfilledSlots).toEqual([FIRST72_MONEY_PAYLOAD_SLOTS.cashGuidanceText]);
    expect(cards[1]?.unfilledSlots).toEqual([FIRST72_MONEY_PAYLOAD_SLOTS.exchangeLocation]);
    expect(cards[2]?.unfilledSlots).toEqual([FIRST72_MONEY_PAYLOAD_SLOTS.rateText]);
    expect(cards[3]?.unfilledSlots).toEqual([]);
    // 步骤仍可续做：结果包含步骤锚点与四张卡，而不是失败。
    expect(result.stepId).toBe('MONEY');
    expect(result.cards).toHaveLength(4);
  });

  it('陈旧汇率 → 数值不进载荷：PLACEHOLDER + STALE 警告 messageKey', () => {
    const result = assembled(
      moneyInput({ evidence: [rateEvidence({ observedAt: at(3) }), paymentEvidence(), locationEvidence()] }),
    );
    expect(result.rate.state).toBe('STALE');
    expect(result.rate.text).toBeNull();

    const rate = cardBySlot(result.cards, FIRST72_MONEY_PAYLOAD_SLOTS.rateText);
    expect(rate.status).toBe('PLACEHOLDER');
    expect(rate.unfilledSlots).toEqual([FIRST72_MONEY_PAYLOAD_SLOTS.rateText]);
    const staleWarning = rate.card.warnings.find((warning) => warning.code === 'EVIDENCE_STALE');
    expect(staleWarning?.messageKey).toBe(ACTION_WARNING_MESSAGE_KEYS.EVIDENCE_STALE);
    expect(staleWarning?.messageKey).toBe('action.warning.evidence_stale');
    expect(first72CardIsPresentableAsCurrent(rate, NOW)).toBe(false);
    // 陈旧数值绝不进入结果（连字符串都不出现）。
    expect(JSON.stringify(result)).not.toContain('2100');
  });

  it('观测时刻不明的汇率 → UNKNOWN 警告；陈旧方式证据只打自己那张卡（不连坐现金指引）', () => {
    const unknownRate = assembled(
      moneyInput({ evidence: [rateEvidence({ observedAt: null }), paymentEvidence(), locationEvidence()] }),
    );
    const unknownRateCard = cardBySlot(unknownRate.cards, FIRST72_MONEY_PAYLOAD_SLOTS.rateText);
    expect(unknownRateCard.card.warnings.map((warning) => warning.code)).toContain('EVIDENCE_UNKNOWN_FRESHNESS');
    expect(unknownRateCard.status).toBe('PLACEHOLDER');

    const stalePayment = assembled(
      moneyInput({ evidence: [rateEvidence(), paymentEvidence({ observedAt: at(31) }), locationEvidence()] }),
    );
    expect(cardBySlot(stalePayment.cards, FIRST72_MONEY_PAYLOAD_SLOTS.cashGuidanceText).card.warnings
      .map((warning) => warning.code)).toContain('EVIDENCE_STALE');
    // 汇率卡不受支付方式证据影响：载荷照常填充。
    expect(cardBySlot(stalePayment.cards, FIRST72_MONEY_PAYLOAD_SLOTS.rateText).status).toBe('BOUND');
  });

  it('陈旧/缺失 LOCATION 证据：兑换点卡照填载荷，但不得当作当前建议', () => {
    const stale = assembled(
      moneyInput({ evidence: [rateEvidence(), paymentEvidence(), locationEvidence({ observedAt: at(91) })] }),
    );
    const staleCard = cardBySlot(stale.cards, FIRST72_MONEY_PAYLOAD_SLOTS.exchangeLocation);
    expect(staleCard.status).toBe('BOUND');
    expect(staleCard.card.warnings.map((warning) => warning.code)).toContain('EVIDENCE_STALE');
    expect(first72CardIsPresentableAsCurrent(staleCard, NOW)).toBe(false);

    const none = assembled(moneyInput({ evidence: [rateEvidence(), paymentEvidence()] }));
    const noneCard = cardBySlot(none.cards, FIRST72_MONEY_PAYLOAD_SLOTS.exchangeLocation);
    expect(noneCard.status).toBe('BOUND');
    expect(noneCard.card.warnings).toEqual([]);
    // 可选要求缺失不阻断载荷，但「证据集合为空 → 新鲜度 UNKNOWN」照样不允许当当前建议（fail-closed）。
    expect(first72CardIsPresentableAsCurrent(noneCard, NOW)).toBe(false);
  });
});

describe('P3-04 支付安全（无支付提交路径、凭据拒绝）', () => {
  it('动作词表与 MONEY 卡片都不存在支付类原语（结构上无法提交支付）', () => {
    expect(ACTION_KINDS.filter((kind) => /pay|charge|refund|capture|authorize|transfer|checkout/i.test(kind))).toEqual(
      [],
    );
    const result = assembled(moneyInput());
    expect(result.cards.map((bound) => bound.card.action.kind)).toEqual(['COPY', 'OPEN_MAP', 'COPY', 'MARK_COMPLETE']);
    // 载荷只可能是 P1-04 声明的形态：MONEY 的 COPY 载荷只有 kind+text，OPEN_MAP 只有 kind+location。
    for (const bound of result.cards) {
      const action = bound.card.action;
      if (action.kind === 'COPY') expect(Object.keys(action).sort()).toEqual(['kind', 'text']);
      if (action.kind === 'OPEN_MAP') expect(Object.keys(action).sort()).toEqual(['kind', 'location']);
    }
  });

  it('实现里不存在支付提交/凭据持有的代码路径（源码文本断言）', () => {
    const forbiddenTokens = [
      'paymentCommit',
      'commitPayment',
      'executePayment',
      'submitPayment',
      'capturePayment',
      'authorizePayment',
      'chargeCard',
      'paymentIntent',
      'checkoutSession',
      'cardToken',
      'cardNumber',
      'fetch(',
      'XMLHttpRequest',
    ];
    for (const token of forbiddenTokens) {
      expect(MONEY_MODULE_SOURCE, `出现支付提交/网络访问痕迹：${token}`).not.toContain(token);
    }
    // 只允许相对导入：不直连数据库/网络/其它包（AGENTS.md §5；包边界由 P1-01 测试另守一道）。
    const specifiers = [...MONEY_MODULE_SOURCE.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map(
      (match) => match[1] ?? '',
    );
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) {
      expect(specifier.startsWith('.'), `非相对导入：${specifier}`).toBe(true);
    }
  });

  it('复用 P3-01 主张：代付请求 / 凭据字段 / 就绪度未知 / 陈旧汇率逐条拦截', () => {
    const cleanFacts: First72MoneyFacts = {
      submitted: { availableMethods: ['CASH'] },
      requestedPaymentExecution: false,
      paymentState: 'READY',
      availableMethods: ['CASH'],
    };
    const fresh = [rateEvidence(), paymentEvidence()];

    const execution = evaluateFirst72Claims(
      FIRST72_MONEY_CLAIMS,
      { facts: { ...cleanFacts, requestedPaymentExecution: true }, evidence: fresh },
      NOW,
    );
    expect(execution.ok).toBe(false);
    expect(
      execution.claims.flatMap((claim) => claim.failures).some((failure) => failure.refId === 'first72.money.no-payment-execution'),
    ).toBe(true);

    const credentials = evaluateFirst72Claims(
      FIRST72_MONEY_CLAIMS,
      { facts: { ...cleanFacts, submitted: { cardNumber: '4111 1111 1111 1111', cvv: '123' } }, evidence: fresh },
      NOW,
    );
    expect(credentials.ok).toBe(false);
    expect(
      credentials.claims
        .flatMap((claim) => claim.failures)
        .some((failure) => failure.refId === 'first72.money.no-prohibited-fields'),
    ).toBe(true);
  });
});

describe('P3-04 步骤总装（路由接线 + 视图 + 主张）', () => {
  it('路由走既有 MONEY 决策表：未知先确认、阻塞找人、有现金用现金、汇率新鲜才谈兑换', () => {
    expect(assembled(moneyInput({ payment: { state: 'UNKNOWN', availableMethods: [] } })).routing).toBe(
      'CONFIRM_PAYMENT_READINESS',
    );
    expect(assembled(moneyInput({ payment: { state: 'BLOCKED', availableMethods: [] } })).routing).toBe('ASK_HUMAN');
    expect(assembled(moneyInput()).routing).toBe('USE_CASH_GUIDANCE');
    expect(
      assembled(
        moneyInput({ payment: { state: 'READY', availableMethods: ['BANK_CARD'] } }),
      ).routing,
    ).toBe('SHOW_EXCHANGE_GUIDANCE');
    expect(
      assembled(
        moneyInput({ payment: { state: 'READY', availableMethods: ['BANK_CARD'] }, evidence: [] }),
      ).routing,
    ).toBe('SHOW_PAYMENT_METHODS');
  });

  it('陈旧/缺失汇率绝不到达 SHOW_EXCHANGE_GUIDANCE（fail-closed）', () => {
    const stale = assembled(
      moneyInput({
        payment: { state: 'READY', availableMethods: ['BANK_CARD'] },
        evidence: [rateEvidence({ observedAt: at(3) }), paymentEvidence()],
      }),
    );
    expect(stale.routing).toBe('SHOW_PAYMENT_METHODS');
    expect(stale.rate.state).toBe('STALE');

    const facts = first72MoneyRoutingFacts({
      paymentState: 'READY',
      availableMethods: ['BANK_CARD'],
      rateEvidence: [rateEvidence({ observedAt: at(3) })],
      now: NOW,
    });
    expect(facts['hasCurrentRate']).toBe(false);
    expect(FIRST72_MONEY_ROUTING_TABLE.evaluate(facts).action).toBe('SHOW_PAYMENT_METHODS');
  });

  it('总装结果包含就绪度/汇率/地点/指引四块视图，指引条目保持语言中性 key', () => {
    const result = assembled(moneyInput());
    expect(result.packId).toBe(FIRST72_PACK_ID);
    expect(result.stepId).toBe('MONEY');
    expect(result.readiness.canPay).toBe(true);
    expect(result.readiness.blockCode).toBeNull();
    expect(result.rate.presentable).toBe(true);
    expect(result.exchange.selected).toEqual({
      provider: 'city-location',
      id: 'atm-0001',
      label: 'ATM, Junction Square',
    });
    expect(result.guideEntries.map((entry) => entry.entryKey)).toEqual([
      'first72.money.guide.cash-on-hand',
      'first72.money.guide.atm-withdrawal',
      'first72.money.guide.exchange-counter',
    ]);
    expect(result.guideEntries.every((entry) => /^first72\.money\.guide\.[a-z0-9_-]+$/.test(entry.entryKey))).toBe(true);
    // 地点与汇率引用都在结果里带出处（人工复核用）。
    expect(result.rate.sourceUrl).toBe('https://rates.example.com/usd-mmk');
    expect(FIRST72_MONEY_EXCHANGE_LOCATION_REQUIREMENT.required).toBe(false);
  });

  it('干净输入 + 新鲜证据 → 全部主张通过', () => {
    const result = assembled(moneyInput());
    expect(result.claims.ok).toBe(true);
    expect(result.claims.failingClaimIds).toEqual([]);
  });

  it('就绪度未知 / 陈旧汇率 → 对应主张失败（呈现方据此不得说出该主张）', () => {
    const unknownPayment = assembled(moneyInput({ payment: { state: 'UNKNOWN', availableMethods: [] } }));
    expect(unknownPayment.claims.ok).toBe(false);
    expect(unknownPayment.claims.failingClaimIds).toContain('first72.money.readiness-known');

    const staleRate = assembled(moneyInput({ evidence: [rateEvidence({ observedAt: at(3) }), paymentEvidence()] }));
    expect(staleRate.claims.ok).toBe(false);
    expect(staleRate.claims.failingClaimIds).toContain('first72.money.rate-current');
  });

  it('同一输入 + 同一 now → 结果确定（两次装配全等）', () => {
    const input = moneyInput();
    expect(assembleFirst72MoneyStep(input, { now: NOW })).toEqual(assembleFirst72MoneyStep(input, { now: NOW }));
  });

  it('支付方式证据缺失 → payment-methods-current 主张失败，但步骤仍可续做', () => {
    const result = assembled(moneyInput({ evidence: [rateEvidence()] }));
    expect(result.claims.failingClaimIds).toContain('first72.money.payment-methods-current');
    expect(result.cards).toHaveLength(4);
    expect(result.readiness.methodsState).toBe('UNGROUNDED');
    expect(FIRST72_MONEY_PAYMENT_REQUIREMENT.kind).toBe('PAYMENT');
  });
});
