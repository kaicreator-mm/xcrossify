/**
 * P3-01 First72 TaskPack 定义 — 五步齐备 / 顺序 / 定义巡检 / 初始动作卡 /
 * 证据判定 / MONEY 约束判定 / 路由决策表（L3 Tests first 的场景表）。
 *
 * 只测「定义与组装」：外部系统接线属 P3-02..06，这里用占位证据引用与本地事实。
 * 占位证据 observedAt = null → 新鲜度恒 UNKNOWN（fail-closed），
 * 过期/时间不明的证据永远不能驱动「当前」类动作或路由。
 */

import { describe, expect, it } from 'vitest';

import {
  checkEvidenceRequirements,
  createFirst72TaskPack,
  type EvidenceRef,
  type EvidenceRequirement,
  first72CardIsPresentableAsCurrent,
  first72ConnectRoutingFacts,
  FIRST72_COMMUNICATE_CONTEXT_KEYS,
  FIRST72_COMMUNICATE_SCENARIOS,
  FIRST72_CONNECT_GUIDE_REQUIREMENT,
  FIRST72_CONNECT_ROUTING_TABLE,
  FIRST72_DESTINATION_PLACE_REQUIREMENT,
  FIRST72_DESTINATION_ROUTING_TABLE,
  FIRST72_MONEY_CLAIMS,
  FIRST72_MONEY_EXCHANGE_LOCATION_REQUIREMENT,
  FIRST72_MONEY_RATE_REQUIREMENT,
  FIRST72_MONEY_ROUTING_TABLE,
  FIRST72_PACK_ID,
  FIRST72_PACK_VERSION,
  FIRST72_SITUATION_CLAIMS,
  FIRST72_SITUATION_EVENT_REQUIREMENT,
  FIRST72_SITUATION_ROUTING_TABLE,
  FIRST72_STEP_CARD_TEMPLATES,
  FIRST72_STEP_CLAIM_VIEWS,
  FIRST72_STEP_DEFINITIONS,
  FIRST72_STEP_EVIDENCE_REQUIREMENTS,
  FIRST72_STEP_IDS,
  allFirst72CardTemplates,
  buildFirst72ActionCard,
  evaluateFirst72Claims,
  first72DestinationRoutingFacts,
  first72MoneyRoutingFacts,
  first72SituationRoutingFacts,
  first72StepInitialCards,
  inspectFirst72Definition,
  isFirst72PlaceholderEvidence,
  isSameLocationRef,
  parseFirst72TaskPack,
  placeholderEvidenceRef,
  summarizeTaskPack,
  type First72MoneyFacts,
  type First72SituationFacts,
} from '../src/index.js';

const NOW = new Date('2026-09-12T00:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

function at(daysBeforeNow: number): Date {
  return new Date(NOW.getTime() - daysBeforeNow * DAY_MS);
}

function evidenceRef(overrides: Partial<EvidenceRef> = {}): EvidenceRef {
  return {
    evidenceId: 'ev-1',
    kind: 'LOCATION',
    sourceRef: 'https://clp.example.com/place/1',
    observedAt: at(0),
    expiresAt: null,
    ...overrides,
  };
}

const YANGON = { provider: 'city-location', id: 'clp:yangon-morning-market' };
const MANDALAY = { provider: 'city-location', id: 'clp:mandalay-station' };

describe('P3-01 五步齐备与顺序', () => {
  it('任务包恰好包含五步，顺序与词表一致（1..5 连续）', () => {
    const pack = createFirst72TaskPack();
    expect(pack.id).toBe(FIRST72_PACK_ID);
    expect(pack.id).toBe('first-72-hours');
    expect(pack.version).toBe(FIRST72_PACK_VERSION);
    expect(pack.steps.map((step) => step.id)).toEqual([...FIRST72_STEP_IDS]);
    expect([...FIRST72_STEP_IDS]).toEqual([
      'GET_CONNECTED',
      'GET_TO_DESTINATION',
      'MONEY',
      'COMMUNICATE',
      'CURRENT_SITUATION',
    ]);
    expect(pack.steps.map((step) => step.order)).toEqual([1, 2, 3, 4, 5]);
  });

  it('每步初始 TODO、无阻塞理由、packId/titleKey 语言中性且与词表一致', () => {
    const pack = createFirst72TaskPack();
    const slugs: Record<string, string> = {
      GET_CONNECTED: 'connect',
      GET_TO_DESTINATION: 'destination',
      MONEY: 'money',
      COMMUNICATE: 'communicate',
      CURRENT_SITUATION: 'situation',
    };
    for (const step of pack.steps) {
      expect(step.state).toBe('TODO');
      expect(step.blockedReason).toBeNull();
      expect(step.packId).toBe(FIRST72_PACK_ID);
      expect(step.titleKey).toBe(`first72.${slugs[step.id]}.title`);
      expect(/^first72\.[a-z]+\.title$/.test(step.titleKey)).toBe(true);
    }
    expect(summarizeTaskPack(pack)).toMatchObject({
      total: 5,
      todo: 5,
      done: 0,
      blocked: 0,
      isComplete: false,
      currentStepId: 'GET_CONNECTED',
    });
  });

  it('parseFirst72TaskPack 接受自身定义（JSON 往返一致）', () => {
    const pack = createFirst72TaskPack();
    const parsed = parseFirst72TaskPack(JSON.parse(JSON.stringify(pack)));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value).toEqual(pack);
  });

  it('定义巡检通过：无语言文案混入、无真实 URL、引用一致（inspect = []）', () => {
    expect(inspectFirst72Definition()).toEqual([]);
  });

  it('每步定义视图非空：卡片、主张、前提、证据要求、路由表齐备', () => {
    for (const stepId of FIRST72_STEP_IDS) {
      const definition = FIRST72_STEP_DEFINITIONS[stepId];
      expect(definition.order, stepId).toBe(FIRST72_STEP_IDS.indexOf(stepId) + 1);
      expect(definition.cardTemplates.length, `${stepId} 卡片`).toBeGreaterThan(0);
      expect(definition.claimIds.length, `${stepId} 主张`).toBeGreaterThan(0);
      expect(definition.evidenceRequirements.length, `${stepId} 证据要求`).toBeGreaterThan(0);
      expect(definition.routingTableId, `${stepId} 路由表`).toMatch(/^first72\.[a-z]+\.routing$/);
      expect(FIRST72_STEP_CLAIM_VIEWS[stepId].map((claim) => claim.id)).toEqual(definition.claimIds);
    }
  });

  it('每步都声明证据要求；有事实主张的步骤至少一条必需（COMMUNICATE 是交接，可选项即可）', () => {
    for (const stepId of FIRST72_STEP_IDS) {
      const requirements: readonly EvidenceRequirement[] = FIRST72_STEP_EVIDENCE_REQUIREMENTS[stepId];
      expect(requirements.length, stepId).toBeGreaterThan(0);
      // COMMUNICATE 只做翻译交接（不产生事实主张），其余四步都有必需证据要求。
      if (stepId !== 'COMMUNICATE') {
        expect(requirements.some((requirement) => requirement.required), stepId).toBe(true);
      }
    }
    // GET_TO_DESTINATION：目的地必须可寻址（LOCATION，required）。
    expect(FIRST72_DESTINATION_PLACE_REQUIREMENT).toMatchObject({ kind: 'LOCATION', required: true });
    // CURRENT_SITUATION：状况证据 freshness 受限（SITUATION，required，≤1 天）。
    expect(FIRST72_SITUATION_EVENT_REQUIREMENT).toMatchObject({ kind: 'SITUATION', required: true, maxAgeDays: 1 });
    // MONEY：汇率 freshness 受限（≤2 天，过期不得当 current）。
    expect(FIRST72_MONEY_RATE_REQUIREMENT).toMatchObject({ kind: 'RATE', required: true, maxAgeDays: 2 });
    // GET_CONNECTED：指引必须有出处（CONNECTIVITY）。
    expect(FIRST72_CONNECT_GUIDE_REQUIREMENT).toMatchObject({ kind: 'CONNECTIVITY', required: true });
  });

  it('COMMUNICATE 场景词表齐备且每场景都有翻译上下文 key', () => {
    expect([...FIRST72_COMMUNICATE_SCENARIOS]).toEqual([
      'TAXI',
      'HOTEL',
      'LANDLORD',
      'MERCHANT',
      'REPAIR',
      'SERVICE_COUNTER',
    ]);
    for (const scenario of FIRST72_COMMUNICATE_SCENARIOS) {
      const keys = FIRST72_COMMUNICATE_CONTEXT_KEYS[scenario];
      expect(keys.length, scenario).toBeGreaterThan(0);
      for (const key of keys) expect(key.startsWith('translate.context.')).toBe(true);
    }
  });
});

describe('P3-01 初始动作卡', () => {
  it('每步恰好一张 MARK_COMPLETE 卡：创建即 BOUND、stepId 一致、无未填充槽位', () => {
    for (const stepId of FIRST72_STEP_IDS) {
      const built = first72StepInitialCards(stepId, { taskPackId: FIRST72_PACK_ID, now: NOW });
      expect(built.ok, stepId).toBe(true);
      if (!built.ok) continue;
      const markCards = built.value.filter((bound) => bound.card.action.kind === 'MARK_COMPLETE');
      expect(markCards, stepId).toHaveLength(1);
      const mark = markCards[0];
      if (mark === undefined) continue;
      expect(mark.card.action).toEqual({ kind: 'MARK_COMPLETE', stepId });
      expect(mark.status).toBe('BOUND');
      expect(mark.unfilledSlots).toEqual([]);
      expect(mark.card.stepId).toBe(stepId);
    }
  });

  it('其余初始卡都是 PLACEHOLDER，且显式列出未填充槽位（payload + evidence）', () => {
    for (const stepId of FIRST72_STEP_IDS) {
      const built = first72StepInitialCards(stepId, { taskPackId: FIRST72_PACK_ID, now: NOW });
      if (!built.ok) throw new Error(`步骤 ${stepId} 初始卡装配失败`);
      for (const bound of built.value) {
        const template = FIRST72_STEP_CARD_TEMPLATES[stepId].find((candidate) => candidate.id === bound.templateId);
        expect(template, bound.templateId).toBeDefined();
        if (template === undefined || template.payloadSource === 'TEMPLATE') continue;
        expect(bound.status, bound.templateId).toBe('PLACEHOLDER');
        expect(bound.unfilledSlots).toContain(template.payloadSlotId);
        for (const requirementId of template.evidenceRequirementIds) {
          expect(bound.unfilledSlots).toContain(`evidence:${requirementId}`);
        }
      }
    }
  });

  it('占位载荷不含真实内容：URL 只用 .invalid 保留域，文本只占 placeholder:// 前缀', () => {
    const cards = allFirst72CardTemplates();
    expect(cards.length).toBeGreaterThanOrEqual(FIRST72_STEP_IDS.length * 2);
    for (const card of cards) {
      expect(/^first72\.[a-z]+\.(card|action)\.[a-z0-9_]+$/.test(card.labelKey), card.id).toBe(true);
      const payload = JSON.stringify(card.placeholderPayload);
      for (const match of payload.matchAll(/https?:\/\/[^"']+/g)) {
        expect(match[0], card.id).toContain('.invalid');
      }
      if (card.payloadSource === 'IMPLEMENTATION') {
        // 占位标识二选一：placeholder:// 文本槽位，或 .invalid 保留域 URL/地点槽位。
        expect(payload, card.id).toMatch(/placeholder:\/\/|\.invalid/);
      }
    }
  });

  it('占位证据引用 observedAt=null：占位证据永远不会被当作已验证事实', () => {
    const placeholder = placeholderEvidenceRef(FIRST72_CONNECT_GUIDE_REQUIREMENT);
    expect(isFirst72PlaceholderEvidence(placeholder)).toBe(true);
    expect(placeholder.observedAt).toBeNull();
    const report = checkEvidenceRequirements([FIRST72_CONNECT_GUIDE_REQUIREMENT], [placeholder], NOW);
    expect(report.ok).toBe(false);
    expect(report.blockingRequirementIds).toEqual([FIRST72_CONNECT_GUIDE_REQUIREMENT.id]);
    expect(report.items[0]?.code).toBe('UNKNOWN_FRESHNESS');
  });

  it('填充载荷与新鲜证据后卡片变为 BOUND，并可作为当前建议呈现', () => {
    const template = FIRST72_STEP_CARD_TEMPLATES.GET_CONNECTED[0];
    if (template === undefined) throw new Error('缺少 GET_CONNECTED 初始卡模板');
    const built = buildFirst72ActionCard(template, {
      taskPackId: FIRST72_PACK_ID,
      now: NOW,
      payload: { kind: 'COPY', text: 'Bring your passport to the operator shop.' },
      evidence: [
        evidenceRef({ kind: 'CONNECTIVITY', evidenceId: 'ev-operator', sourceRef: 'https://operator.example.com/mm' }),
      ],
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.value.status).toBe('BOUND');
    expect(built.value.unfilledSlots).toEqual([]);
    expect(first72CardIsPresentableAsCurrent(built.value, NOW)).toBe(true);
    // 占位卡（无填充）永远不能当当前建议。
    const placeholder = first72StepInitialCards('GET_CONNECTED', { taskPackId: FIRST72_PACK_ID, now: NOW });
    if (!placeholder.ok) throw new Error('占位卡装配失败');
    for (const bound of placeholder.value) {
      expect(first72CardIsPresentableAsCurrent(bound, NOW)).toBe(false);
    }
  });
});

describe('P3-01 非法装配确定性拒绝', () => {
  const copyTemplate = FIRST72_STEP_CARD_TEMPLATES.GET_CONNECTED[0];
  const urlTemplate = FIRST72_STEP_CARD_TEMPLATES.GET_CONNECTED.find((card) => card.actionKind === 'OPEN_URL');
  const markTemplate = FIRST72_STEP_CARD_TEMPLATES.GET_CONNECTED.find(
    (card) => card.actionKind === 'MARK_COMPLETE',
  );

  it('载荷原语类型与模板声明不一致 → 拒绝', () => {
    if (copyTemplate === undefined) throw new Error('缺少 COPY 模板');
    const built = buildFirst72ActionCard(copyTemplate, {
      taskPackId: FIRST72_PACK_ID,
      now: NOW,
      payload: { kind: 'OPEN_URL', url: 'https://placeholder.invalid/x' },
    });
    expect(built.ok).toBe(false);
    if (!built.ok) expect(built.issues.join('；')).toContain('COPY');
  });

  it('不安全 URL（javascript:）→ 拒绝', () => {
    if (urlTemplate === undefined) throw new Error('缺少 OPEN_URL 模板');
    const built = buildFirst72ActionCard(urlTemplate, {
      taskPackId: FIRST72_PACK_ID,
      now: NOW,
      payload: { kind: 'OPEN_URL', url: 'javascript:alert(1)' },
    });
    expect(built.ok).toBe(false);
    if (!built.ok) expect(built.issues.join('；')).toContain('http');
  });

  it('载荷夹带隐私红线字段（password）→ 拒绝而非剥除', () => {
    if (copyTemplate === undefined) throw new Error('缺少 COPY 模板');
    const built = buildFirst72ActionCard(copyTemplate, {
      taskPackId: FIRST72_PACK_ID,
      now: NOW,
      payload: { kind: 'COPY', text: 'x', password: 'hunter2' },
    });
    expect(built.ok).toBe(false);
    if (!built.ok) expect(built.issues.join('；')).toContain('password');
  });

  it('证据引用夹带隐私红线字段（passportNumber）→ 拒绝', () => {
    if (copyTemplate === undefined) throw new Error('缺少 COPY 模板');
    const dirtyEvidence = {
      ...evidenceRef({ kind: 'CONNECTIVITY' }),
      passportNumber: 'X1234567',
    } as unknown as EvidenceRef;
    const built = buildFirst72ActionCard(copyTemplate, {
      taskPackId: FIRST72_PACK_ID,
      now: NOW,
      payload: { kind: 'COPY', text: 'x' },
      evidence: [dirtyEvidence],
    });
    expect(built.ok).toBe(false);
    if (!built.ok) expect(built.issues.join('；')).toContain('passport');
  });

  it('MARK_COMPLETE 载荷指向其他步骤 → 拒绝', () => {
    if (markTemplate === undefined) throw new Error('缺少 MARK_COMPLETE 模板');
    const built = buildFirst72ActionCard(markTemplate, {
      taskPackId: FIRST72_PACK_ID,
      now: NOW,
      payload: { kind: 'MARK_COMPLETE', stepId: 'MONEY' },
    });
    expect(built.ok).toBe(false);
    if (!built.ok) expect(built.issues.join('；')).toContain('MONEY');
  });
});

describe('P3-01 证据判定（checkEvidenceRequirements 组装）', () => {
  const destinationRequirements = FIRST72_STEP_EVIDENCE_REQUIREMENTS.GET_TO_DESTINATION;
  const situationRequirements = FIRST72_STEP_EVIDENCE_REQUIREMENTS.CURRENT_SITUATION;

  it('GET_TO_DESTINATION：缺 LOCATION 证据 → MISSING 阻断（可选 SITUATION 缺失不阻断）', () => {
    const report = checkEvidenceRequirements(destinationRequirements, [], NOW);
    expect(report.ok).toBe(false);
    expect(report.blockingRequirementIds).toEqual([FIRST72_DESTINATION_PLACE_REQUIREMENT.id]);
    const place = report.items.find((item) => item.requirementId === FIRST72_DESTINATION_PLACE_REQUIREMENT.id);
    expect(place?.code).toBe('MISSING');
    expect(place?.evidenceId).toBeNull();
  });

  it('GET_TO_DESTINATION：新鲜可寻址地点证据 → 满足；31 天 → STALE；恰 30 天 → 边界 FRESH', () => {
    const fresh = checkEvidenceRequirements(destinationRequirements, [evidenceRef({ observedAt: at(10) })], NOW);
    expect(fresh.ok).toBe(true);
    expect(fresh.items.find((item) => item.requirementId === FIRST72_DESTINATION_PLACE_REQUIREMENT.id)?.code).toBe(
      'SATISFIED',
    );

    const stale = checkEvidenceRequirements(
      destinationRequirements,
      [evidenceRef({ evidenceId: 'ev-old', observedAt: at(31) })],
      NOW,
    );
    expect(stale.ok).toBe(false);
    expect(stale.items.find((item) => item.requirementId === FIRST72_DESTINATION_PLACE_REQUIREMENT.id)?.code).toBe(
      'STALE',
    );

    const boundary = checkEvidenceRequirements(destinationRequirements, [evidenceRef({ observedAt: at(30) })], NOW);
    expect(boundary.ok).toBe(true);
  });

  it('CURRENT_SITUATION：观测时刻不明或超过 1 天 → 不得作为当前状况（fail-closed）', () => {
    const stale = checkEvidenceRequirements(
      situationRequirements,
      [
        evidenceRef({ kind: 'SITUATION', evidenceId: 'ev-news', sourceRef: 'https://news.example.com/1', observedAt: at(2) }),
        evidenceRef({ evidenceId: 'ev-area', observedAt: at(0) }),
      ],
      NOW,
    );
    expect(stale.ok).toBe(false);
    expect(stale.items.find((item) => item.requirementId === FIRST72_SITUATION_EVENT_REQUIREMENT.id)?.code).toBe('STALE');

    const unknown = checkEvidenceRequirements(
      situationRequirements,
      [
        evidenceRef({ kind: 'SITUATION', evidenceId: 'ev-news', sourceRef: 'https://news.example.com/1', observedAt: null }),
        evidenceRef({ evidenceId: 'ev-area', observedAt: at(0) }),
      ],
      NOW,
    );
    expect(unknown.ok).toBe(false);
    expect(unknown.items.find((item) => item.requirementId === FIRST72_SITUATION_EVENT_REQUIREMENT.id)?.code).toBe(
      'UNKNOWN_FRESHNESS',
    );

    const ok = checkEvidenceRequirements(
      situationRequirements,
      [
        evidenceRef({ kind: 'SITUATION', evidenceId: 'ev-news', sourceRef: 'https://news.example.com/1', observedAt: at(0) }),
        evidenceRef({ evidenceId: 'ev-area', observedAt: at(0) }),
      ],
      NOW,
    );
    expect(ok.ok).toBe(true);
  });
});

describe('P3-01 MONEY 主张约束（支付凭据与支付执行拒绝）', () => {
  const cleanFacts: First72MoneyFacts = {
    submitted: { availableMethods: ['CASH'] },
    requestedPaymentExecution: false,
    paymentState: 'READY',
    availableMethods: ['CASH'],
  };
  const freshEvidence = [
    evidenceRef({ kind: 'RATE', evidenceId: 'ev-rate', sourceRef: 'https://rate.example.com/mmk', observedAt: at(0) }),
    evidenceRef({ kind: 'PAYMENT', evidenceId: 'ev-pay', sourceRef: 'https://pay.example.com/mm', observedAt: at(1) }),
  ];

  it('干净事实 + 新鲜汇率/支付证据 → 全部主张通过', () => {
    const report = evaluateFirst72Claims(FIRST72_MONEY_CLAIMS, { facts: cleanFacts, evidence: freshEvidence }, NOW);
    expect(report.ok).toBe(true);
    expect(report.failingClaimIds).toEqual([]);
  });

  it('DKE XC01: 可选换汇地点证据缺失只报告不阻断无关主张', () => {
    const report = checkEvidenceRequirements([FIRST72_MONEY_EXCHANGE_LOCATION_REQUIREMENT], [], NOW);
    expect(report.ok).toBe(true);
    expect(report.blockingRequirementIds).toEqual([]);
    expect(report.unsatisfiedRequirementIds).toEqual([FIRST72_MONEY_EXCHANGE_LOCATION_REQUIREMENT.id]);
    expect(report.items[0]).toMatchObject({ required: false, code: 'MISSING' });
  });

  it('DKE XC01: 缺汇率仅使其主张失败，其他独立主张仍各自通过', () => {
    // PAYMENT evidence stays fresh; optional or missing RATE must not make
    // unrelated payment-readiness / credential-safety claims fail.
    const report = evaluateFirst72Claims(
      FIRST72_MONEY_CLAIMS,
      {
        facts: cleanFacts,
        evidence: [
          evidenceRef({
            kind: 'PAYMENT',
            evidenceId: 'ev-pay-only',
            sourceRef: 'https://pay.example.com/mm',
            observedAt: at(1),
          }),
        ],
      },
      NOW,
    );
    expect(report.ok).toBe(false);
    expect(report.failingClaimIds).toEqual(['first72.money.rate-current']);
    expect(report.claims.map((claim) => claim.claimId)).toEqual(FIRST72_MONEY_CLAIMS.map((claim) => claim.id));
    const failed = report.claims.find((claim) => claim.claimId === 'first72.money.rate-current');
    expect(failed?.failures.some((failure) => failure.code === 'EVIDENCE_MISSING')).toBe(true);
    for (const claim of report.claims.filter((claim) => claim.claimId !== 'first72.money.rate-current')) {
      expect(claim.ok, claim.claimId).toBe(true);
      expect(claim.failures, claim.claimId).toEqual([]);
    }
  });

  it('凭据类字段与支付执行请求逐表拒绝（不短路，一次列全）', () => {
    const cases: ReadonlyArray<readonly [string, First72MoneyFacts, string]> = [
      ['卡号字段', { ...cleanFacts, submitted: { cardNumber: '4111 1111 1111 1111' } }, 'first72.money.no-prohibited-fields'],
      ['OTP 字段', { ...cleanFacts, submitted: { otp: '123456' } }, 'first72.money.no-prohibited-fields'],
      ['请求代付', { ...cleanFacts, requestedPaymentExecution: true }, 'first72.money.no-payment-execution'],
      ['就绪度未知', { ...cleanFacts, paymentState: 'UNKNOWN' }, 'first72.money.readiness-known.require-known'],
    ];
    for (const [label, facts, constraintId] of cases) {
      const report = evaluateFirst72Claims(FIRST72_MONEY_CLAIMS, { facts, evidence: freshEvidence }, NOW);
      expect(report.ok, label).toBe(false);
      const failure = report.claims.flatMap((claim) => claim.failures).find((item) => item.refId === constraintId);
      expect(failure, label).toBeDefined();
      expect(failure?.code, label).toBe('CONSTRAINT_FAILED');
    }
  });

  it('汇率证据缺失或过期 → 汇率主张不得通过（EVIDENCE_MISSING / EVIDENCE_STALE）', () => {
    const missing = evaluateFirst72Claims(FIRST72_MONEY_CLAIMS, { facts: cleanFacts, evidence: [] }, NOW);
    const missingFailure = missing.claims
      .flatMap((claim) => claim.failures)
      .find((failure) => failure.refId === 'first72.money.rate-evidence');
    expect(missingFailure?.code).toBe('EVIDENCE_MISSING');

    const stale = evaluateFirst72Claims(
      FIRST72_MONEY_CLAIMS,
      {
        facts: cleanFacts,
        evidence: [
          evidenceRef({ kind: 'RATE', evidenceId: 'ev-rate-old', sourceRef: 'https://rate.example.com/mmk', observedAt: at(3) }),
          evidenceRef({ kind: 'PAYMENT', evidenceId: 'ev-pay', sourceRef: 'https://pay.example.com/mm', observedAt: at(1) }),
        ],
      },
      NOW,
    );
    expect(stale.ok).toBe(false);
    const staleFailure = stale.claims
      .flatMap((claim) => claim.failures)
      .find((failure) => failure.refId === 'first72.money.rate-evidence');
    expect(staleFailure?.code).toBe('EVIDENCE_STALE');
  });

  it('枚举外支付方式 → 确定性拒绝（运行时守卫，即使类型上不可表达）', () => {
    const facts = { ...cleanFacts, availableMethods: ['CRYPTO'] } as unknown as First72MoneyFacts;
    const report = evaluateFirst72Claims(FIRST72_MONEY_CLAIMS, { facts, evidence: freshEvidence }, NOW);
    expect(report.ok).toBe(false);
    const failure = report.claims
      .flatMap((claim) => claim.failures)
      .find((item) => item.refId === 'first72.money.payment-methods-current.methods-are-enumerated');
    expect(failure).toBeDefined();
  });
});

describe('P3-01 CURRENT_SITUATION 主张约束（范围匹配）', () => {
  const freshEvidence = [
    evidenceRef({ kind: 'SITUATION', evidenceId: 'ev-news', sourceRef: 'https://news.example.com/1', observedAt: at(0) }),
    evidenceRef({ evidenceId: 'ev-area', observedAt: at(0) }),
  ];

  function situationFacts(overrides: Partial<First72SituationFacts> = {}): First72SituationFacts {
    return {
      evidenceAreaRefs: [YANGON],
      taskLocationRefs: [YANGON],
      ...overrides,
    };
  }

  it('范围与任务位置有交集 → 通过；无关状况 → scope-match 失败', () => {
    const ok = evaluateFirst72Claims(
      FIRST72_SITUATION_CLAIMS,
      { facts: situationFacts(), evidence: freshEvidence },
      NOW,
    );
    expect(ok.ok).toBe(true);

    const mismatch = evaluateFirst72Claims(
      FIRST72_SITUATION_CLAIMS,
      { facts: situationFacts({ evidenceAreaRefs: [MANDALAY] }), evidence: freshEvidence },
      NOW,
    );
    expect(mismatch.ok).toBe(false);
    const failure = mismatch.claims
      .flatMap((claim) => claim.failures)
      .find((item) => item.refId === 'first72.situation.scope-match.intersect');
    expect(failure?.code).toBe('CONSTRAINT_FAILED');
  });

  it('影响范围为空 → fail-closed 拒绝（不得把无范围状况当本任务状况）', () => {
    const report = evaluateFirst72Claims(
      FIRST72_SITUATION_CLAIMS,
      { facts: situationFacts({ evidenceAreaRefs: [] }), evidence: freshEvidence },
      NOW,
    );
    expect(report.ok).toBe(false);
  });
});

describe('P3-01 路由决策表（类型化数据，无规则引擎）', () => {
  it('MONEY：过期/缺失汇率到不了 SHOW_EXCHANGE_GUIDANCE；现金优先；未知先确认', () => {
    const staleRate = first72MoneyRoutingFacts({
      paymentState: 'READY',
      availableMethods: [],
      rateEvidence: [
        evidenceRef({ kind: 'RATE', evidenceId: 'ev-rate-old', sourceRef: 'https://rate.example.com/mmk', observedAt: at(3) }),
      ],
      now: NOW,
    });
    expect(staleRate['hasCurrentRate']).toBe(false);
    expect(FIRST72_MONEY_ROUTING_TABLE.evaluate(staleRate).action).toBe('SHOW_PAYMENT_METHODS');

    const freshRate = first72MoneyRoutingFacts({
      paymentState: 'READY',
      availableMethods: [],
      rateEvidence: [
        evidenceRef({ kind: 'RATE', evidenceId: 'ev-rate', sourceRef: 'https://rate.example.com/mmk', observedAt: at(0) }),
      ],
      now: NOW,
    });
    expect(FIRST72_MONEY_ROUTING_TABLE.evaluate(freshRate).action).toBe('SHOW_EXCHANGE_GUIDANCE');

    expect(
      FIRST72_MONEY_ROUTING_TABLE.evaluate(
        first72MoneyRoutingFacts({ paymentState: 'READY', availableMethods: ['CASH'], rateEvidence: [], now: NOW }),
      ).action,
    ).toBe('USE_CASH_GUIDANCE');
    expect(
      FIRST72_MONEY_ROUTING_TABLE.evaluate(
        first72MoneyRoutingFacts({ paymentState: 'UNKNOWN', availableMethods: [], rateEvidence: [], now: NOW }),
      ).action,
    ).toBe('CONFIRM_PAYMENT_READINESS');
    expect(
      FIRST72_MONEY_ROUTING_TABLE.evaluate(
        first72MoneyRoutingFacts({ paymentState: 'BLOCKED', availableMethods: [], rateEvidence: [], now: NOW }),
      ).action,
    ).toBe('ASK_HUMAN');
  });

  it('GET_CONNECTED：指引未接地（占位证据）→ 人工，即使 SIM 已就绪', () => {
    const notGrounded = first72ConnectRoutingFacts({
      simState: 'READY',
      guideEvidence: [placeholderEvidenceRef(FIRST72_CONNECT_GUIDE_REQUIREMENT)],
      now: NOW,
    });
    expect(notGrounded['guideEvidenceCurrent']).toBe(false);
    expect(FIRST72_CONNECT_ROUTING_TABLE.evaluate(notGrounded).action).toBe('ASK_HUMAN');

    expect(
      FIRST72_CONNECT_ROUTING_TABLE.evaluate(
        first72ConnectRoutingFacts({
          simState: 'NOT_READY',
          guideEvidence: [evidenceRef({ kind: 'CONNECTIVITY', sourceRef: 'https://operator.example.com/mm' })],
          now: NOW,
        }),
      ).action,
    ).toBe('GUIDE_SIM_OPTIONS');
    expect(
      FIRST72_CONNECT_ROUTING_TABLE.evaluate(
        first72ConnectRoutingFacts({
          simState: 'READY',
          guideEvidence: [evidenceRef({ kind: 'CONNECTIVITY', sourceRef: 'https://operator.example.com/mm' })],
          now: NOW,
        }),
      ).action,
    ).toBe('CHECK_MOBILE_DATA');
  });

  it('GET_TO_DESTINATION：解析结果逐值路由；非法值落兜底（不猜结果）', () => {
    expect(FIRST72_DESTINATION_ROUTING_TABLE.evaluate(first72DestinationRoutingFacts({ resolution: 'EXACT_ONE' })).action).toBe(
      'SHOW_ADDRESS_AND_MAP',
    );
    expect(FIRST72_DESTINATION_ROUTING_TABLE.evaluate(first72DestinationRoutingFacts({ resolution: 'AMBIGUOUS' })).action).toBe(
      'ASK_DISAMBIGUATE',
    );
    expect(FIRST72_DESTINATION_ROUTING_TABLE.evaluate(first72DestinationRoutingFacts({ resolution: 'NO_MATCH' })).action).toBe(
      'OFFER_MANUAL_SEARCH',
    );
    expect(FIRST72_DESTINATION_ROUTING_TABLE.evaluate(first72DestinationRoutingFacts({ resolution: 'STALE' })).action).toBe(
      'REFRESH_EVIDENCE',
    );
    expect(
      FIRST72_DESTINATION_ROUTING_TABLE.evaluate(first72DestinationRoutingFacts({ resolution: 'PROVIDER_UNAVAILABLE' }))
        .action,
    ).toBe('ASK_HUMAN');
    const garbage = first72DestinationRoutingFacts({ resolution: 'SURE_THING' });
    expect(garbage).toEqual({});
    expect(FIRST72_DESTINATION_ROUTING_TABLE.evaluate(garbage).action).toBe('ASK_HUMAN');
  });

  it('CURRENT_SITUATION：证据不新鲜或范围不匹配 → 只记录不动作；全条件满足才浮现', () => {
    const freshEvent = [evidenceRef({ kind: 'SITUATION', sourceRef: 'https://news.example.com/1', observedAt: at(0) })];
    const staleEvent = [evidenceRef({ kind: 'SITUATION', sourceRef: 'https://news.example.com/1', observedAt: at(2) })];

    const surface = first72SituationRoutingFacts({
      eventEvidence: freshEvent,
      evidenceAreaRefs: [YANGON],
      taskLocationRefs: [YANGON, MANDALAY],
      affectsPlannedTask: true,
      now: NOW,
    });
    expect(FIRST72_SITUATION_ROUTING_TABLE.evaluate(surface).action).toBe('SURFACE_IN_AFFECTED_STEP');

    expect(
      FIRST72_SITUATION_ROUTING_TABLE.evaluate(
        first72SituationRoutingFacts({
          eventEvidence: staleEvent,
          evidenceAreaRefs: [YANGON],
          taskLocationRefs: [YANGON],
          affectsPlannedTask: true,
          now: NOW,
        }),
      ).action,
    ).toBe('RECORD_ONLY_NO_ACTION');

    expect(
      FIRST72_SITUATION_ROUTING_TABLE.evaluate(
        first72SituationRoutingFacts({
          eventEvidence: freshEvent,
          evidenceAreaRefs: [MANDALAY],
          taskLocationRefs: [YANGON],
          affectsPlannedTask: true,
          now: NOW,
        }),
      ).action,
    ).toBe('RECORD_ONLY_NO_ACTION');
  });

  it('LocationRef 同一性只认 (provider, id)，label 不参与匹配', () => {
    expect(isSameLocationRef(YANGON, { ...YANGON, label: '仰光早市' })).toBe(true);
    expect(isSameLocationRef(YANGON, MANDALAY)).toBe(false);
  });
});
