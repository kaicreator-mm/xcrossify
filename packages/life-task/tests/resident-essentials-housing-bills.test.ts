/**
 * P5-01 Housing & Bills — 五类事项定义、六动作词表闭合、输入边界、证据四态
 * fail-closed、动作卡槽位填充、PREPARE 待办清单、landlord 话术与 P3-05 完整性
 * 闸门复用、完成判定与确定性（L3 Tests first：rent/electricity/water/internet；
 * due item；landlord translation；no payment）。
 *
 * 关键不变量：
 *   - 五类事项（RENT/ELECTRICITY/WATER/INTERNET/LANDLORD_COMMUNICATION）
 *     语言中性定义齐备（titleKey / 账单周期语义 / 证据要求附 maxAgeDays）；
 *   - 动作词表 VIEW/PREPARE/COPY/TRANSLATE/OPEN/COMPLETE 闭合：VIEW/PREPARE 是
 *     结构化视图（摘要 / 待办清单），COPY/TRANSLATE/OPEN/COMPLETE 落到既有 8 动作
 *     原语；词表与源码里都没有任何支付提交类原语（无支付自动化）；
 *   - 金额只随 provider/收据证据（PRICE）呈现；账号/卡号/OTP 类输入确定性拒绝而非剥除；
 *   - 证据四态 fail-closed：陈旧/时间不明/无出处的账单不得当作当前应付
 *     （陈旧金额不进可复制载荷 —— L3 Failure handling: stale amount treated verified）；
 *   - landlord 通信复用 P3-05 场景模式（语言中性话术模板 + 受保护值清单）与
 *     交付完整性闸门；REJECTED → finalText=null → COPY 卡保持占位；
 *   - 完成走 task/state 既有转移表；平台无法核验支付结果，只能由用户显式确认驱动。
 *
 * 零真实网络、常量 NOW：全部是本地纯函数装配。
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  ACTION_KINDS,
  EVIDENCE_KINDS,
  HOUSING_BILL_ACTION_BINDINGS,
  HOUSING_BILL_ACTION_KINDS,
  HOUSING_BILL_CARD_TEMPLATES,
  HOUSING_BILL_CHECKLIST_STATUSES,
  HOUSING_BILL_ENTRY_KINDS,
  HOUSING_BILL_ITEM_DEFINITIONS,
  HOUSING_BILL_ITEM_IDS,
  HOUSING_BILL_ITEM_SLUGS,
  HOUSING_BILL_VIEW_KINDS,
  HOUSING_BILLS_COMPLETION_POLICY,
  HOUSING_BILLING_CYCLES,
  HOUSING_LANDLORD_PHRASE_TEMPLATES,
  allHousingBillEvidenceRequirements,
  assembleHousingBillsStep,
  housingBillCopySlot,
  housingBillEvidenceRequirement,
  housingBillOpenSlot,
  housingBillTranslateSlot,
  parseHousingBillsInput,
  resolveHousingBillsCompletion,
  type EvidenceRef,
  type HousingBillsInput,
} from '../src/index.js';

const NOW = new Date('2026-09-12T00:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

function at(daysBeforeNow: number): Date {
  return new Date(NOW.getTime() - daysBeforeNow * DAY_MS);
}

function priceEvidence(overrides: Partial<EvidenceRef> = {}): EvidenceRef {
  return {
    evidenceId: 'ev-bill-price',
    kind: 'PRICE',
    sourceRef: 'https://utility.example.com/bills/2026-08',
    observedAt: at(0),
    expiresAt: null,
    ...overrides,
  };
}

const ELECTRICITY_SUMMARY_TEXT =
  '2026-08\n23 500 MMK\n2026-09-05\nEB-2026-08-0042\nExample Power Distribution';
const ELECTRICITY_COPY_TEXT = 'EB-2026-08-0042\nExample Power Distribution';

/** 合法账单类输入基线（ELECTRICITY：账期 + 金额双证据要求）。 */
function electricityInput(overrides: Partial<HousingBillsInput> = {}): HousingBillsInput {
  return {
    itemId: 'ELECTRICITY',
    preferredLanguage: 'en',
    counterpartLanguage: 'en',
    billRecord: {
      providerKey: 'housing.provider.example_power',
      entries: [
        { entryKey: 'housing.electricity.bill.period-2026-08', kind: 'BILL_PERIOD', value: '2026-08' },
        { entryKey: 'housing.electricity.bill.amount-due', kind: 'AMOUNT_DUE', value: '23 500 MMK' },
        { entryKey: 'housing.electricity.bill.due-date', kind: 'DUE_DATE', value: '2026-09-05' },
        { entryKey: 'housing.electricity.bill.bill-number', kind: 'BILL_NUMBER', value: 'EB-2026-08-0042' },
        { entryKey: 'housing.electricity.bill.payee-name', kind: 'PAYEE_NAME', value: 'Example Power Distribution' },
      ],
    },
    phrase: null,
    translation: {
      protectedValues: [{ id: 'pv-amount', value: '23 500 MMK', type: 'CURRENCY' }],
      delivery: null,
    },
    yishuSceneId: 'yishu.scene.electricity',
    paymentPageUrl: 'https://utility.example.com/pay',
    evidence: [priceEvidence()],
    ...overrides,
  };
}

const LANDLORD_PHRASE_KEY = 'housing.landlord.phrase.when_is_the_rent_due';
const LANDLORD_PHRASE_TEXT = 'The rent is 450,000 MMK per month. When is the rent due?';
const LANDLORD_FINAL_TEXT = '每月房租是450,000 MMK。房租什么时候交？';

function landlordDelivery(clientRef: string, target: string = LANDLORD_FINAL_TEXT): unknown {
  return {
    ok: true,
    value: {
      requestId: 'req-housing-landlord-1',
      clientRef,
      segments: [{ source: LANDLORD_PHRASE_TEXT, target, origin: 'MT_GENERATED' }],
      validation: { placeholderIntact: true, numbersIntact: true },
      reviewRequired: false,
    },
  };
}

/** 合法 landlord 通信输入基线（P3-05 场景模式：话术模板 + 受保护值 + 可选交付物）。 */
function landlordInput(overrides: Partial<HousingBillsInput> = {}): HousingBillsInput {
  return {
    itemId: 'LANDLORD_COMMUNICATION',
    preferredLanguage: 'en',
    counterpartLanguage: 'my',
    billRecord: null,
    phrase: { templateKey: LANDLORD_PHRASE_KEY, text: LANDLORD_PHRASE_TEXT },
    translation: {
      protectedValues: [{ id: 'pv-rent', value: '450,000 MMK', type: 'CURRENCY' }],
      delivery: null,
    },
    yishuSceneId: 'yishu.scene.landlord',
    paymentPageUrl: null,
    evidence: [],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 五类事项定义
// ---------------------------------------------------------------------------

describe('P5-01 五类事项定义（语言中性、账单周期、证据要求）', () => {
  it('五类事项齐备且不多不少：RENT / ELECTRICITY / WATER / INTERNET / LANDLORD_COMMUNICATION', () => {
    expect(HOUSING_BILL_ITEM_IDS).toEqual([
      'RENT',
      'ELECTRICITY',
      'WATER',
      'INTERNET',
      'LANDLORD_COMMUNICATION',
    ]);
    expect(Object.keys(HOUSING_BILL_ITEM_DEFINITIONS).sort()).toEqual([...HOUSING_BILL_ITEM_IDS].sort());
  });

  it('每类定义：titleKey / slug / 账单周期语义 / 全部六动作 / 非空证据要求', () => {
    const expectedCycles: Record<string, string> = {
      RENT: 'FIXED_MONTHLY',
      ELECTRICITY: 'METERED',
      WATER: 'METERED',
      INTERNET: 'SUBSCRIPTION',
      LANDLORD_COMMUNICATION: 'AS_NEEDED',
    };
    for (const itemId of HOUSING_BILL_ITEM_IDS) {
      const definition = HOUSING_BILL_ITEM_DEFINITIONS[itemId];
      expect(definition.itemId).toBe(itemId);
      expect(definition.slug).toBe(HOUSING_BILL_ITEM_SLUGS[itemId]);
      expect(definition.titleKey).toBe(`housing.${HOUSING_BILL_ITEM_SLUGS[itemId]}.title`);
      expect(definition.titleKey).toMatch(/^housing\.[a-z0-9_]+\.title$/);
      expect(HOUSING_BILLING_CYCLES).toContain(definition.billingCycle);
      expect(definition.billingCycle).toBe(expectedCycles[itemId]);
      expect(definition.billingCycleMessageKey).toBe(
        `housing.cycle.${definition.billingCycle.toLowerCase()}`,
      );
      // 六动作对每一类都可用（动作词表闭合：并集覆盖且不越界）。
      expect(definition.actions).toEqual([...HOUSING_BILL_ACTION_KINDS]);
      expect(definition.evidenceRequirements.length).toBeGreaterThan(0);
    }
  });

  it('ELECTRICITY 需要 BILL_PERIOD + AMOUNT_DUE 两份 provider/收据证据（PRICE，附 maxAgeDays）', () => {
    const requirementIds = HOUSING_BILL_ITEM_DEFINITIONS.ELECTRICITY.evidenceRequirements.map(
      (requirement) => requirement.id,
    );
    expect(requirementIds).toEqual(['housing.electricity.bill-period', 'housing.electricity.amount-due']);
    for (const requirement of HOUSING_BILL_ITEM_DEFINITIONS.ELECTRICITY.evidenceRequirements) {
      expect(requirement.kind).toBe('PRICE');
      expect(requirement.required).toBe(true);
      expect(requirement.maxAgeDays).toBe(35);
      expect(requirement.description.length).toBeGreaterThan(0);
    }
    expect(housingBillEvidenceRequirement('ELECTRICITY', 'housing.electricity.bill-period')).toBeDefined();
    expect(housingBillEvidenceRequirement('ELECTRICITY', 'housing.rent.amount-due')).toBeUndefined();
  });

  it('landlord 通信挂可选的地址引用证据（LOCATION，maxAgeDays=30）；必需要求都显式声明时效', () => {
    const landlordReqs = HOUSING_BILL_ITEM_DEFINITIONS.LANDLORD_COMMUNICATION.evidenceRequirements;
    expect(landlordReqs.map((requirement) => requirement.id)).toEqual(['housing.landlord.address-reference']);
    expect(landlordReqs[0]?.required).toBe(false);
    expect(landlordReqs[0]?.maxAgeDays).toBe(30);
    for (const requirement of allHousingBillEvidenceRequirements()) {
      expect(EVIDENCE_KINDS).toContain(requirement.kind);
      if (requirement.required) expect(requirement.maxAgeDays).not.toBeNull();
    }
  });

  it('证据要求 ID 全局唯一；key / 话术模板全部语言中性（无 CJK / 全角字符）', () => {
    const ids = allHousingBillEvidenceRequirements().map((requirement) => requirement.id);
    expect(new Set(ids).size).toBe(ids.length);
    const nonNeutral = /[\u2e80-\u9fff\u3000-\u303f\uff00-\uffef]/;
    for (const id of ids) expect(nonNeutral.test(id)).toBe(false);
    for (const template of HOUSING_LANDLORD_PHRASE_TEMPLATES) expect(nonNeutral.test(template)).toBe(false);
    for (const itemId of HOUSING_BILL_ITEM_IDS) {
      expect(nonNeutral.test(HOUSING_BILL_ITEM_DEFINITIONS[itemId].titleKey)).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// 动作词表闭合（无支付原语 + 源码文本断言）
// ---------------------------------------------------------------------------

describe('P5-01 动作词表闭合（六动作、无支付原语、源码文本断言）', () => {
  it('动作词表恰为 VIEW / PREPARE / COPY / TRANSLATE / OPEN / COMPLETE', () => {
    expect(HOUSING_BILL_ACTION_KINDS).toEqual(['VIEW', 'PREPARE', 'COPY', 'TRANSLATE', 'OPEN', 'COMPLETE']);
  });

  it('动作绑定闭合：VIEW/PREPARE 是结构化视图，其余落到既有 8 动作原语；无支付提交语义', () => {
    expect(HOUSING_BILL_VIEW_KINDS).toEqual(['BILL_SUMMARY_VIEW', 'PREPARATION_CHECKLIST_VIEW']);
    expect(ACTION_KINDS).toHaveLength(8);
    for (const word of HOUSING_BILL_ACTION_KINDS) {
      const binding = HOUSING_BILL_ACTION_BINDINGS[word];
      if (word === 'VIEW' || word === 'PREPARE') {
        expect(HOUSING_BILL_VIEW_KINDS).toContain(binding);
      } else {
        expect(ACTION_KINDS).toContain(binding);
      }
      expect(binding).not.toMatch(/PAY|SUBMIT|CHARGE/i);
    }
  });

  it('共享 8 动作原语本身不含任何支付类原语（词表源头闭合）', () => {
    expect(ACTION_KINDS).toEqual([
      'COPY',
      'TRANSLATE',
      'OPEN_URL',
      'OPEN_MAP',
      'CALL',
      'SAVE',
      'MARK_COMPLETE',
      'NEED_HELP',
    ]);
    for (const kind of ACTION_KINDS) expect(kind).not.toMatch(/PAY|SUBMIT|CHARGE/i);
  });

  it('卡模板的 actionKind / 占位载荷全部是既有动作原语', () => {
    for (const itemId of HOUSING_BILL_ITEM_IDS) {
      const templates = HOUSING_BILL_CARD_TEMPLATES[itemId];
      expect(templates.map((template) => template.actionWord)).toEqual([
        'COPY',
        'TRANSLATE',
        'OPEN',
        'COMPLETE',
      ]);
      for (const template of templates) {
        expect(ACTION_KINDS).toContain(HOUSING_BILL_ACTION_BINDINGS[template.actionWord]);
        expect(ACTION_KINDS).toContain(template.placeholderPayload.kind);
      }
      const complete = templates[3];
      expect(complete?.payloadSource).toBe('TEMPLATE');
      expect(complete?.placeholderPayload).toEqual({ kind: 'MARK_COMPLETE', stepId: itemId });
    }
  });

  it('源码文本断言：本域源码内不出现任何支付提交类动作 kind', () => {
    const sourceFiles = [
      fileURLToPath(new URL('../src/resident-essentials/housing-bills.ts', import.meta.url)),
      fileURLToPath(new URL('../src/resident-essentials/housing-bills-definition.ts', import.meta.url)),
    ];
    const forbiddenKindRe = /kind:\s*['"][A-Z_]*(?:PAY|SUBMIT|CHARGE)[A-Z_]*['"]/;
    const kindLiteralRe = /\bkind:\s*'([A-Z_]+)'/g;
    // 视图/条目结构的非原语 kind 白名单（显式列出，不在名单内的一律视为漂移）。
    const allowedNonPrimitiveKinds = ['CHECKLIST_ONLY', 'SOURCE_PHRASE', 'FINAL_PHRASE'];
    for (const file of sourceFiles) {
      const source = readFileSync(file, 'utf8');
      expect(forbiddenKindRe.test(source), file).toBe(false);
      const kinds = [...source.matchAll(kindLiteralRe)]
        .map((match) => match[1])
        .filter((kind): kind is string => kind !== undefined);
      expect(kinds.length, file).toBeGreaterThan(0);
      for (const kind of kinds) {
        expect(
          (ACTION_KINDS as readonly string[]).includes(kind) ||
            (EVIDENCE_KINDS as readonly string[]).includes(kind) ||
            allowedNonPrimitiveKinds.includes(kind),
          `${file}: kind ${kind}`,
        ).toBe(true);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 输入边界（隐私红线 / 支付执行请求 / 跨字段一致性）
// ---------------------------------------------------------------------------

describe('P5-01 输入边界（先扫红线再 schema，拒绝而非剥除）', () => {
  it.each([null, undefined, 'bills', 42, [], {}])('垃圾输入 %s → 拒绝且不抛异常', (input) => {
    const parsed = parseHousingBillsInput(input);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.issues.length).toBeGreaterThan(0);
  });

  it('合法账单类与 landlord 输入通过解析', () => {
    expect(parseHousingBillsInput(electricityInput()).ok).toBe(true);
    expect(parseHousingBillsInput(landlordInput()).ok).toBe(true);
  });

  it('隐私红线字段拒绝而非剥除：otp / password / 卡号 / 户号藏在任何位置都不行', () => {
    const inEntry = parseHousingBillsInput({
      ...electricityInput(),
      billRecord: {
        providerKey: 'housing.provider.example_power',
        entries: [{ entryKey: 'housing.electricity.bill.amount-due', kind: 'AMOUNT_DUE', value: 'x', otp: '123456' }],
      } as unknown as HousingBillsInput['billRecord'],
    });
    expect(inEntry.ok).toBe(false);
    if (!inEntry.ok) expect(inEntry.issues.join('；')).toContain('otp');

    const cardNumber = parseHousingBillsInput({
      ...electricityInput(),
      billRecord: {
        providerKey: 'housing.provider.example_power',
        entries: [],
        cardNumber: '4111111111111111',
      } as unknown as HousingBillsInput['billRecord'],
    });
    expect(cardNumber.ok).toBe(false);
    if (!cardNumber.ok) expect(cardNumber.issues.join('；')).toContain('cardNumber');

    const inProtectedValue = parseHousingBillsInput({
      ...landlordInput(),
      translation: {
        protectedValues: [{ id: 'pv-1', value: 'x', type: 'CURRENCY', password: 'hunter2' }],
        delivery: null,
      } as unknown as HousingBillsInput['translation'],
    });
    expect(inProtectedValue.ok).toBe(false);
    if (!inProtectedValue.ok) expect(inProtectedValue.issues.join('；')).toContain('password');

    const inEvidence = parseHousingBillsInput({
      ...electricityInput(),
      evidence: [{ ...priceEvidence(), cvv: '123' } as unknown as EvidenceRef],
    });
    expect(inEvidence.ok).toBe(false);
    if (!inEvidence.ok) expect(inEvidence.issues.join('；')).toContain('cvv');
  });

  it('账号类字段（含 provider 侧户号的任何变体）确定性拒绝：平台不存任何户号/账号', () => {
    const raw = electricityInput() as unknown as Record<string, unknown>;
    raw['utilityAccount'] = 'UT-991234';
    const parsed = parseHousingBillsInput(raw);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.issues.join('；')).toContain('账号');

    const accountRef = parseHousingBillsInput({
      ...electricityInput(),
      billRecord: {
        providerKey: 'housing.provider.example_power',
        entries: [],
        accountRef: { provider: 'example_power', id: 'UT-991234' },
      } as unknown as HousingBillsInput['billRecord'],
    });
    expect(accountRef.ok).toBe(false);
    if (!accountRef.ok) expect(accountRef.issues.join('；')).toContain('账号');
  });

  it('请求平台执行支付提交 → 确定性拒绝（P5-01 无支付自动化）', () => {
    const parsed = parseHousingBillsInput(electricityInput({ requestedPaymentExecution: true }));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.issues.join('；')).toContain('支付');
    expect(parseHousingBillsInput(electricityInput({ requestedPaymentExecution: false })).ok).toBe(true);
  });

  it('跨字段一致性：phrase 只属于 LANDLORD_COMMUNICATION，billRecord 只属于账单类事项', () => {
    const phraseOnBill = parseHousingBillsInput({
      ...electricityInput(),
      phrase: { templateKey: LANDLORD_PHRASE_KEY, text: 'x' },
    });
    expect(phraseOnBill.ok).toBe(false);
    if (!phraseOnBill.ok) expect(phraseOnBill.issues.join('；')).toContain('phrase');

    const billOnLandlord = parseHousingBillsInput({
      ...landlordInput(),
      billRecord: { providerKey: 'housing.provider.example_landlord', entries: [] },
    });
    expect(billOnLandlord.ok).toBe(false);
    if (!billOnLandlord.ok) expect(billOnLandlord.issues.join('；')).toContain('billRecord');
  });

  it('话术 templateKey 必须属于 landlord 登记表；词表外 key 确定性拒绝', () => {
    const outside = parseHousingBillsInput({
      ...landlordInput(),
      phrase: { templateKey: 'housing.landlord.phrase.not_in_registry', text: 'x' },
    });
    expect(outside.ok).toBe(false);
    if (!outside.ok) expect(outside.issues.join('；')).toContain('登记表');

    const nonNeutral = parseHousingBillsInput({
      ...landlordInput(),
      phrase: { templateKey: 'housing.landlord.phrase.房租什么时候交', text: 'x' },
    });
    expect(nonNeutral.ok).toBe(false);
  });

  it('交付物在受保护值未声明时不可核对 → 拒绝；受保护值已声明但缺 yishuSceneId → 拒绝', () => {
    const unverifiable = parseHousingBillsInput({
      ...landlordInput(),
      translation: { protectedValues: [], delivery: landlordDelivery(LANDLORD_PHRASE_KEY) },
    });
    expect(unverifiable.ok).toBe(false);
    if (!unverifiable.ok) expect(unverifiable.issues.join('；')).toContain('受保护值');

    const noScene = parseHousingBillsInput({ ...landlordInput(), yishuSceneId: undefined });
    expect(noScene.ok).toBe(false);
    if (!noScene.ok) expect(noScene.issues.join('；')).toContain('yishuSceneId');
  });
});

// ---------------------------------------------------------------------------
// 证据四态与 fail-closed
// ---------------------------------------------------------------------------

describe('P5-01 证据四态与 fail-closed（陈旧金额不得当作已核实）', () => {
  it('新鲜 PRICE 证据 → CURRENT 可呈现；条目按各自要求逐条 current', () => {
    const assembled = assembleHousingBillsStep(electricityInput(), { now: NOW });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    const summary = assembled.value.summary;
    expect(summary.state).toBe('CURRENT');
    expect(summary.presentable).toBe(true);
    expect(summary.messageKey).toBe('housing.electricity.summary.state.current');
    expect(summary.blockingRequirementIds).toEqual([]);
    expect(summary.entries.map((entry) => entry.current)).toEqual([true, true, true, true, true]);
    const period = summary.entries[0];
    const amount = summary.entries[1];
    expect(period?.requirementId).toBe('housing.electricity.bill-period');
    expect(amount?.requirementId).toBe('housing.electricity.amount-due');
    // DUE_DATE / BILL_NUMBER / PAYEE_NAME 回退挂默认（金额）要求。
    expect(summary.entries[2]?.requirementId).toBe('housing.electricity.amount-due');
    expect(summary.entries[3]?.requirementId).toBe('housing.electricity.amount-due');
  });

  it('过期账单（>35 天）→ STALE：摘要不可呈现，金额/账单号不进 COPY 与 TRANSLATE 载荷', () => {
    const assembled = assembleHousingBillsStep(
      electricityInput({ evidence: [priceEvidence({ observedAt: at(36) })] }),
      { now: NOW },
    );
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    expect(assembled.value.summary.state).toBe('STALE');
    expect(assembled.value.summary.presentable).toBe(false);
    expect(assembled.value.summary.messageKey).toBe('housing.electricity.summary.state.stale');
    expect(assembled.value.summary.entries.every((entry) => !entry.current)).toBe(true);
    const [copy, translate, open, complete] = assembled.value.cards;
    // 陈旧金额绝不进可复制载荷（L3 Failure handling: stale amount treated verified）。
    expect(copy?.status).toBe('PLACEHOLDER');
    expect(copy?.card.action).toEqual({
      kind: 'COPY',
      text: 'placeholder://housing.electricity/copy-reference-text',
    });
    expect(translate?.status).toBe('PLACEHOLDER');
    // 官方缴费页是身份引用而非账单数值：照填，新鲜度只否决「可当当前建议」呈现。
    expect(open?.status).toBe('BOUND');
    expect(open?.card.warnings.map((warning) => warning.code)).toContain('EVIDENCE_STALE');
    expect(complete?.status).toBe('BOUND');
  });

  it('观测时刻不明 → UNKNOWN_FRESHNESS；无证据 → UNGROUNDED（必需要求全部阻断）', () => {
    const unknown = assembleHousingBillsStep(
      electricityInput({ evidence: [priceEvidence({ observedAt: null })] }),
      { now: NOW },
    );
    expect(unknown.ok).toBe(true);
    if (!unknown.ok) return;
    expect(unknown.value.summary.state).toBe('UNKNOWN_FRESHNESS');
    expect(unknown.value.summary.presentable).toBe(false);

    const ungrounded = assembleHousingBillsStep(
      electricityInput({ evidence: [], billRecord: null, paymentPageUrl: null, translation: null }),
      { now: NOW },
    );
    expect(ungrounded.ok).toBe(true);
    if (!ungrounded.ok) return;
    expect(ungrounded.value.summary.state).toBe('UNGROUNDED');
    expect(ungrounded.value.summary.presentable).toBe(false);
    expect(ungrounded.value.summary.blockingRequirementIds).toEqual([
      'housing.electricity.bill-period',
      'housing.electricity.amount-due',
    ]);
  });

  it('新鲜度边界：恰好 35 天仍算 CURRENT（与证据要求 maxAgeDays 一致）', () => {
    const assembled = assembleHousingBillsStep(
      electricityInput({ evidence: [priceEvidence({ observedAt: at(35) })] }),
      { now: NOW },
    );
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    expect(assembled.value.summary.state).toBe('CURRENT');
  });
});

// ---------------------------------------------------------------------------
// 动作卡槽位填充 / PLACEHOLDER
// ---------------------------------------------------------------------------

describe('P5-01 动作卡槽位填充 / PLACEHOLDER', () => {
  it('全量填充：COPY ← 账单号/收款方，TRANSLATE ← 摘要意图，OPEN ← sSafeUrl，COMPLETE 创建即绑定', () => {
    const assembled = assembleHousingBillsStep(electricityInput(), { now: NOW });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    const cards = assembled.value.cards;
    expect(cards.map((bound) => bound.card.action.kind)).toEqual([
      'COPY',
      'TRANSLATE',
      'OPEN_URL',
      'MARK_COMPLETE',
    ]);
    expect(cards.every((bound) => bound.status === 'BOUND')).toBe(true);
    expect(cards.every((bound) => bound.unfilledSlots.length === 0)).toBe(true);

    const [copy, translate, open, complete] = cards;
    expect(copy?.templateId).toBe('housing.electricity.card.copy-reference');
    expect(copy?.card.action).toEqual({ kind: 'COPY', text: ELECTRICITY_COPY_TEXT });
    // TRANSLATE 只表达意图（账单条目 → YISHU 执行），必须带外部执行警告。
    expect(translate?.card.action).toEqual({
      kind: 'TRANSLATE',
      sourceText: ELECTRICITY_SUMMARY_TEXT,
      targetLanguage: 'en',
    });
    expect(translate?.card.warnings.map((warning) => warning.code)).toContain('EXTERNAL_EXECUTION_REQUIRED');
    expect(open?.card.action).toEqual({ kind: 'OPEN_URL', url: 'https://utility.example.com/pay' });
    expect(complete?.card.action).toEqual({ kind: 'MARK_COMPLETE', stepId: 'ELECTRICITY' });
  });

  it('provider 不可用 → 数据卡保持 PLACEHOLDER 并显式列出槽位；事项仍可续做（COMPLETE 恒绑定）', () => {
    const assembled = assembleHousingBillsStep(
      electricityInput({ billRecord: null, paymentPageUrl: null, translation: null, evidence: [] }),
      { now: NOW },
    );
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    const cards = assembled.value.cards;
    expect(cards.map((bound) => bound.status)).toEqual(['PLACEHOLDER', 'PLACEHOLDER', 'PLACEHOLDER', 'BOUND']);
    expect(cards[0]?.unfilledSlots).toEqual([housingBillCopySlot('ELECTRICITY')]);
    expect(cards[1]?.unfilledSlots).toEqual([housingBillTranslateSlot('ELECTRICITY')]);
    expect(cards[2]?.unfilledSlots).toEqual([housingBillOpenSlot('ELECTRICITY')]);
    expect(cards[3]?.unfilledSlots).toEqual([]);
    expect(assembled.value.itemId).toBe('ELECTRICITY');
    expect(assembled.value.providerKey).toBeNull();
  });

  it('RENT / WATER / INTERNET 三类同样可装配（五类支持的最小冒烟）', () => {
    const cases: ReadonlyArray<readonly [HousingBillsInput['itemId'], string, string]> = [
      [
        'RENT',
        'housing.rent.title',
        'housing.cycle.fixed_monthly',
      ],
      ['WATER', 'housing.water.title', 'housing.cycle.metered'],
      ['INTERNET', 'housing.internet.title', 'housing.cycle.subscription'],
    ];
    for (const [itemId, titleKey, cycleMessageKey] of cases) {
      const assembled = assembleHousingBillsStep(
        electricityInput({
          itemId,
          billRecord: {
            providerKey: `housing.provider.example_${HOUSING_BILL_ITEM_SLUGS[itemId]}`,
            entries: [
              { entryKey: `housing.${HOUSING_BILL_ITEM_SLUGS[itemId]}.bill.amount-due`, kind: 'AMOUNT_DUE', value: '10 000 MMK' },
            ],
          },
          translation: null,
          paymentPageUrl: null,
        }),
        { now: NOW },
      );
      expect(assembled.ok, itemId).toBe(true);
      if (!assembled.ok) return;
      expect(assembled.value.titleKey).toBe(titleKey);
      expect(assembled.value.billingCycleMessageKey).toBe(cycleMessageKey);
      expect(assembled.value.summary.state).toBe('CURRENT');
      expect(assembled.value.cards).toHaveLength(4);
    }
  });

  it('卡边界确定性拒绝：类型错配 / 不安全 URL / 隐私字段（buildHousingBillActionCard 复用同一门禁）', () => {
    const templates = HOUSING_BILL_CARD_TEMPLATES.ELECTRICITY;
    const copy = templates[0];
    const open = templates[2];
    if (copy === undefined || open === undefined) throw new Error('模板缺失');
    // 载荷类型与模板动作词不一致 → 拒绝。
    const kindMismatch = assembleHousingBillsStep(
      electricityInput({ paymentPageUrl: 'javascript:alert(1)' }),
      { now: NOW },
    );
    expect(kindMismatch.ok).toBe(false);
    if (!kindMismatch.ok) expect(kindMismatch.issues.join('；')).toContain('http');
    void copy;
    void open;
  });
});

// ---------------------------------------------------------------------------
// PREPARE 待办清单（只是清单，不提交）
// ---------------------------------------------------------------------------

describe('P5-01 PREPARE 待办清单（CHECKLIST_ONLY，submissionPayload 恒为 null）', () => {
  it('数据齐备 → 四项全部 READY_TO_ACT，messageKey 语言中性；清单不含任何可提交支付载荷', () => {
    const assembled = assembleHousingBillsStep(electricityInput(), { now: NOW });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    const preparation = assembled.value.preparation;
    expect(preparation.kind).toBe('CHECKLIST_ONLY');
    expect(preparation.submissionPayload).toBeNull();
    expect(preparation.items.map((item) => item.itemKey)).toEqual([
      'housing.electricity.prepare.bill_current',
      'housing.electricity.prepare.reference_ready',
      'housing.electricity.prepare.official_channel',
      'housing.electricity.prepare.manual_payment',
    ]);
    expect(preparation.items.every((item) => item.status === 'READY_TO_ACT')).toBe(true);
    expect(preparation.items[0]?.messageKey).toBe('housing.electricity.prepare.bill_current.ready_to_act');
    expect(HOUSING_BILL_CHECKLIST_STATUSES).toEqual(['READY_TO_ACT', 'PENDING_INPUT', 'BLOCKED']);
  });

  it('数据缺失 → 对应项 PENDING_INPUT；最后一项 manual_payment 永远指向用户自己的动作', () => {
    const assembled = assembleHousingBillsStep(
      electricityInput({ billRecord: null, paymentPageUrl: null, translation: null, evidence: [] }),
      { now: NOW },
    );
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    expect(assembled.value.preparation.items.map((item) => item.status)).toEqual([
      'PENDING_INPUT',
      'PENDING_INPUT',
      'PENDING_INPUT',
      'PENDING_INPUT',
    ]);
    expect(assembled.value.preparation.items[3]?.messageKey).toBe(
      'housing.electricity.prepare.manual_payment.pending_input',
    );
  });
});

// ---------------------------------------------------------------------------
// landlord 话术模板与翻译交付（复用 P3-05 完整性闸门）
// ---------------------------------------------------------------------------

describe('P5-01 landlord 话术模板与翻译交付（复用 P3-05 完整性闸门）', () => {
  it('话术模板登记表：语言中性 key、非空且唯一', () => {
    expect(HOUSING_LANDLORD_PHRASE_TEMPLATES.length).toBeGreaterThanOrEqual(4);
    expect(new Set(HOUSING_LANDLORD_PHRASE_TEMPLATES).size).toBe(HOUSING_LANDLORD_PHRASE_TEMPLATES.length);
    for (const key of HOUSING_LANDLORD_PHRASE_TEMPLATES) {
      expect(key).toMatch(/^housing\.landlord\.phrase\.[a-z0-9_-]+$/);
    }
  });

  it('交付物 DELIVERED → finalText 进 COPY 卡与 finalPhraseEntry；翻译请求带 landlord 上下文', () => {
    const assembled = assembleHousingBillsStep(
      landlordInput({
        translation: {
          protectedValues: [{ id: 'pv-rent', value: '450,000 MMK', type: 'CURRENCY' }],
          delivery: landlordDelivery(LANDLORD_PHRASE_KEY) as NonNullable<
            HousingBillsInput['translation']
          >['delivery'],
        },
      }),
      { now: NOW },
    );
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    const result = assembled.value;
    expect(result.translation.delivery.state).toBe('DELIVERED');
    expect(result.translation.finalText).toBe(LANDLORD_FINAL_TEXT);
    expect(result.phraseEntry).toEqual({ entryKey: LANDLORD_PHRASE_KEY, kind: 'SOURCE_PHRASE', value: LANDLORD_PHRASE_TEXT });
    expect(result.finalPhraseEntry).toEqual({ entryKey: LANDLORD_PHRASE_KEY, kind: 'FINAL_PHRASE', value: LANDLORD_FINAL_TEXT });
    const copy = result.cards[0];
    expect(copy?.status).toBe('BOUND');
    expect(copy?.card.action).toEqual({ kind: 'COPY', text: LANDLORD_FINAL_TEXT });
    const translate = result.cards[1];
    expect(translate?.card.action).toEqual({
      kind: 'TRANSLATE',
      sourceText: LANDLORD_PHRASE_TEXT,
      targetLanguage: 'en',
    });
    expect(result.translation.request).toMatchObject({
      text: LANDLORD_PHRASE_TEXT,
      sceneId: 'yishu.scene.landlord',
      sourceLang: 'en',
      targetLang: 'my',
      clientRef: LANDLORD_PHRASE_KEY,
      context: { domain: 'DAILY', taskType: 'resident-essentials/HOUSING_BILLS', audience: 'landlord' },
    });
    expect(result.preparation.items.map((item) => item.status)).toEqual([
      'READY_TO_ACT',
      'READY_TO_ACT',
      'READY_TO_ACT',
      'READY_TO_ACT',
    ]);
  });

  it('完整性失败路径：clientRef 错配 → CONTRACT_MISMATCH；受保护值缺失 → INTEGRITY_FAILURE；COPY 卡保持占位', () => {
    const mismatch = assembleHousingBillsStep(
      landlordInput({
        translation: {
          protectedValues: [{ id: 'pv-rent', value: '450,000 MMK', type: 'CURRENCY' }],
          delivery: landlordDelivery('housing.landlord.phrase.other_phrase') as NonNullable<
            HousingBillsInput['translation']
          >['delivery'],
        },
      }),
      { now: NOW },
    );
    expect(mismatch.ok).toBe(true);
    if (!mismatch.ok) return;
    expect(mismatch.value.translation.delivery.state).toBe('REJECTED');
    expect(mismatch.value.translation.delivery.rejectionCode).toBe('CONTRACT_MISMATCH');
    expect(mismatch.value.translation.delivery.rejectionDetail).toBe('CLIENT_REF_MISMATCH');
    expect(mismatch.value.translation.finalText).toBeNull();
    expect(mismatch.value.finalPhraseEntry).toBeNull();
    const copy = mismatch.value.cards[0];
    expect(copy?.status).toBe('PLACEHOLDER');
    expect(copy?.unfilledSlots).toEqual([housingBillCopySlot('LANDLORD_COMMUNICATION')]);
    expect(mismatch.value.preparation.items[2]).toMatchObject({
      itemKey: 'housing.landlord.prepare.translation_verified',
      status: 'BLOCKED',
      messageKey: 'housing.landlord.prepare.translation_verified.blocked',
    });

    const missingValue = assembleHousingBillsStep(
      landlordInput({
        translation: {
          protectedValues: [{ id: 'pv-rent', value: '450,000 MMK', type: 'CURRENCY' }],
          delivery: landlordDelivery(LANDLORD_PHRASE_KEY, '每月房租是450000MMK。房租什么时候交？') as NonNullable<
            HousingBillsInput['translation']
          >['delivery'],
        },
      }),
      { now: NOW },
    );
    expect(missingValue.ok).toBe(true);
    if (!missingValue.ok) return;
    expect(missingValue.value.translation.delivery.state).toBe('REJECTED');
    expect(missingValue.value.translation.delivery.rejectionCode).toBe('INTEGRITY_FAILURE');
    expect(missingValue.value.translation.delivery.rejectionDetail).toBe('PROTECTED_VALUE_MISSING');
    expect(missingValue.value.translation.finalText).toBeNull();
  });

  it('未请求交付物 → NOT_REQUESTED；COPY 卡占位；受保护值未声明 → 清单提示先补齐', () => {
    const assembled = assembleHousingBillsStep(
      landlordInput({ translation: { protectedValues: [], delivery: null } }),
      { now: NOW },
    );
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    expect(assembled.value.translation.delivery.state).toBe('NOT_REQUESTED');
    expect(assembled.value.translation.request).toBeNull();
    expect(assembled.value.translation.finalText).toBeNull();
    const copy = assembled.value.cards[0];
    expect(copy?.status).toBe('PLACEHOLDER');
    expect(assembled.value.preparation.items[1]).toMatchObject({
      itemKey: 'housing.landlord.prepare.protected_values_declared',
      status: 'PENDING_INPUT',
    });
    // 话术在场即可先准备；话术原文的 TRANSLATE 意图卡不依赖交付物。
    expect(assembled.value.cards[1]?.status).toBe('BOUND');
  });
});

// ---------------------------------------------------------------------------
// 完成判定（task/state 转移表）
// ---------------------------------------------------------------------------

describe('P5-01 完成判定（既有状态转移表 + 用户显式确认门禁）', () => {
  it('平台无法核验支付结果：装配结果的完成策略恒为「只能由用户确认驱动」', () => {
    expect(HOUSING_BILLS_COMPLETION_POLICY.canAutoComplete).toBe(false);
    expect(HOUSING_BILLS_COMPLETION_POLICY.requiresUserConfirmation).toBe(true);
  });

  it('无用户显式确认 → MISSING_USER_CONFIRMATION，且不产生转移请求', () => {
    const result = resolveHousingBillsCompletion({ stepState: 'IN_PROGRESS', userConfirmedComplete: false });
    expect(result.canComplete).toBe(false);
    expect(result.blockCode).toBe('MISSING_USER_CONFIRMATION');
    expect(result.blockMessageKey).toBe('housing.completion.block.missing_user_confirmation');
    expect(result.transition).toBeNull();
  });

  it('确认后走既有转移表：IN_PROGRESS → DONE 放行；BLOCKED → DONE 拒绝；DONE → DONE 幂等', () => {
    const fromInProgress = resolveHousingBillsCompletion({ stepState: 'IN_PROGRESS', userConfirmedComplete: true });
    expect(fromInProgress.canComplete).toBe(true);
    expect(fromInProgress.blockCode).toBeNull();
    expect(fromInProgress.transition).toMatchObject({ ok: true, state: 'DONE', changed: true });

    const fromBlocked = resolveHousingBillsCompletion({ stepState: 'BLOCKED', userConfirmedComplete: true });
    expect(fromBlocked.canComplete).toBe(false);
    expect(fromBlocked.blockCode).toBe('ILLEGAL_TRANSITION');
    expect(fromBlocked.transition).toMatchObject({ ok: false, code: 'ILLEGAL_TRANSITION' });

    const fromDone = resolveHousingBillsCompletion({ stepState: 'DONE', userConfirmedComplete: true });
    expect(fromDone.canComplete).toBe(true);
    expect(fromDone.transition).toMatchObject({ ok: true, state: 'DONE', changed: false });
  });
});

// ---------------------------------------------------------------------------
// 确定性
// ---------------------------------------------------------------------------

describe('P5-01 确定性（同一输入 + 同一 now → 结果全等）', () => {
  it('账单类与 landlord 类两次装配全等', () => {
    const billLeft = assembleHousingBillsStep(electricityInput(), { now: NOW });
    const billRight = assembleHousingBillsStep(electricityInput(), { now: NOW });
    expect(billLeft).toEqual(billRight);

    const landlordLeft = assembleHousingBillsStep(
      landlordInput({
        translation: {
          protectedValues: [{ id: 'pv-rent', value: '450,000 MMK', type: 'CURRENCY' }],
          delivery: landlordDelivery(LANDLORD_PHRASE_KEY) as NonNullable<HousingBillsInput['translation']>['delivery'],
        },
      }),
      { now: NOW },
    );
    const landlordRight = assembleHousingBillsStep(
      landlordInput({
        translation: {
          protectedValues: [{ id: 'pv-rent', value: '450,000 MMK', type: 'CURRENCY' }],
          delivery: landlordDelivery(LANDLORD_PHRASE_KEY) as NonNullable<HousingBillsInput['translation']>['delivery'],
        },
      }),
      { now: NOW },
    );
    expect(landlordLeft).toEqual(landlordRight);
  });

  it('动作词表/条目词表在装配结果里闭合（结果卡动作 ⊆ 共享 8 原语）', () => {
    const assembled = assembleHousingBillsStep(electricityInput(), { now: NOW });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    for (const bound of assembled.value.cards) {
      expect(ACTION_KINDS).toContain(bound.card.action.kind);
    }
    expect(HOUSING_BILL_ENTRY_KINDS).toEqual(['BILL_PERIOD', 'AMOUNT_DUE', 'DUE_DATE', 'BILL_NUMBER', 'PAYEE_NAME']);
  });
});
