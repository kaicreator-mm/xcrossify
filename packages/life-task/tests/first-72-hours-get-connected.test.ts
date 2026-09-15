/**
 * P3-02 Get Connected 步骤实现 — 输入/结果契约、指南组装、动作卡槽位填充、
 * 完成判定与隐私红线（L3 Tests first：guide / copy / open / translate / complete；
 * provider 不可用时任务仍可续做）。
 *
 * 关键不变量：
 *   - 指南结构语言中性（entryKey/operatorKey 是 labelKey，状态/阻塞码带 messageKey），
 *     条目 value 是运行时数据（如当地语地址），不是代码内嵌译文；
 *   - 事实性指引必须有出处与观测时间：占位/缺失/过期一律不得作为当前指引（fail-closed）；
 *   - TRANSLATE 只表达意图（执行归 YISHU 交接），卡片带 EXTERNAL_EXECUTION_REQUIRED 警告；
 *   - 完成判定走既有状态转移表：UNKNOWN 的 SIM 就绪度绝不当 READY，无显式确认不伪造 DONE；
 *   - 平台不代理运营商账号开通/登录，凭据类字段拒绝而非剥除。
 */

import { describe, expect, it } from 'vitest';

import {
  assembleGetConnectedGuide,
  assembleGetConnectedStep,
  buildFirst72ActionCard,
  evaluateFirst72Claims,
  FIRST72_CONNECT_CLAIMS,
  FIRST72_CONNECT_GUIDE_REQUIREMENT,
  FIRST72_CONNECT_REGISTRATION_REQUIREMENT,
  FIRST72_CONNECT_ROUTING_TABLE,
  FIRST72_PACK_ID,
  FIRST72_STEP_CARD_TEMPLATES,
  first72ConnectRoutingFacts,
  parseGetConnectedInput,
  placeholderEvidenceRef,
  resolveGetConnectedCompletion,
  type EvidenceRef,
  type GetConnectedInput,
} from '../src/index.js';

const NOW = new Date('2026-09-12T00:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

function at(daysBeforeNow: number): Date {
  return new Date(NOW.getTime() - daysBeforeNow * DAY_MS);
}

function guideEvidence(overrides: Partial<EvidenceRef> = {}): EvidenceRef {
  return {
    evidenceId: 'ev-connect-guide',
    kind: 'CONNECTIVITY',
    sourceRef: 'https://operator.example.com/mm/sim-guide',
    observedAt: at(0),
    expiresAt: null,
    ...overrides,
  };
}

/** 合法输入基线：五个指南条目覆盖 PRD §7.2 的 What you need / 话术 / UI / 地址 / 营业时间。 */
function connectInput(overrides: {
  readonly sim?: GetConnectedInput['sim'];
  readonly preferredLanguage?: GetConnectedInput['preferredLanguage'];
  readonly guideEntries?: GetConnectedInput['guideEntries'];
  readonly providerHandoff?: GetConnectedInput['providerHandoff'];
  readonly evidence?: GetConnectedInput['evidence'];
  readonly requestedAccountAutomation?: boolean;
}): GetConnectedInput {
  return {
    sim: { state: 'NOT_READY' },
    preferredLanguage: 'en',
    guideEntries: [
      { entryKey: 'first72.connect.guide.what-to-bring', kind: 'WHAT_TO_BRING', value: 'Passport with visa page' },
      { entryKey: 'first72.connect.guide.counter-script', kind: 'SCRIPT', value: 'I would like to buy a tourist SIM card.' },
      { entryKey: 'first72.connect.guide.activation-prompt', kind: 'OPERATOR_UI_TEXT', value: 'Please insert the SIM and dial *123#.' },
      { entryKey: 'first72.connect.guide.shop-address', kind: 'SHOP_ADDRESS', value: 'Shop 12, Junction Square, Yangon' },
      { entryKey: 'first72.connect.guide.business-hours', kind: 'BUSINESS_HOURS', value: '09:00-21:00 daily' },
    ],
    providerHandoff: {
      operatorKey: 'first72.connect.provider.example_operator',
      pageUrl: 'https://operator.example.com/tourist-sim',
    },
    evidence: [guideEvidence()],
    ...overrides,
  };
}

describe('P3-02 输入契约（GetConnected input schema only）', () => {
  it('合法输入通过解析，providerHandoff 为 null 也接受（provider 不可用不是输入错误）', () => {
    const parsed = parseGetConnectedInput(connectInput());
    expect(parsed.ok).toBe(true);
    const withoutProvider = parseGetConnectedInput(connectInput({ providerHandoff: null }));
    expect(withoutProvider.ok).toBe(true);
  });

  it.each([null, undefined, 'connect', 42, [], {}])('垃圾输入 %s → 拒绝且不抛异常', (input) => {
    const parsed = parseGetConnectedInput(input);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.issues.length).toBeGreaterThan(0);
  });

  it('隐私红线字段拒绝而非剥除：password / passportNumber 藏在条目、交接或证据里都不行', () => {
    const inEntry = parseGetConnectedInput({
      ...connectInput(),
      guideEntries: [
        { entryKey: 'first72.connect.guide.what-to-bring', kind: 'WHAT_TO_BRING', value: 'x', password: 'hunter2' },
      ],
    });
    expect(inEntry.ok).toBe(false);
    if (!inEntry.ok) expect(inEntry.issues.join('；')).toContain('password');

    const inHandoff = parseGetConnectedInput({
      ...connectInput(),
      providerHandoff: {
        operatorKey: 'first72.connect.provider.example_operator',
        pageUrl: 'https://operator.example.com/tourist-sim',
        passportNumber: 'X1234567',
      },
    });
    expect(inHandoff.ok).toBe(false);
    if (!inHandoff.ok) expect(inHandoff.issues.join('；')).toContain('passport');

    const inEvidence = parseGetConnectedInput({
      ...connectInput(),
      evidence: [{ ...guideEvidence(), otp: '123456' } as unknown as EvidenceRef],
    });
    expect(inEvidence.ok).toBe(false);
    if (!inEvidence.ok) expect(inEvidence.issues.join('；')).toContain('otp');
  });

  it('请求平台代开/代登运营商账号 → 确定性拒绝（P3-02 Do not：无电信账号自动化）', () => {
    const parsed = parseGetConnectedInput(connectInput({ requestedAccountAutomation: true }));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.issues.join('；')).toContain('运营商账号');
    // 显式 false 与缺省都放行。
    expect(parseGetConnectedInput(connectInput({ requestedAccountAutomation: false })).ok).toBe(true);
  });

  it('不支持的目标语言 → 拒绝（不支持的语言不得静默降级）', () => {
    const parsed = parseGetConnectedInput(
      connectInput({ preferredLanguage: 'fr' as unknown as GetConnectedInput['preferredLanguage'] }),
    );
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.issues.join('；')).toContain('zh-CN | en');
  });

  it('指南条目 key / 运营商 key 必须是语言中性 key（自然文案当 key → 拒绝）', () => {
    const badEntryKey = parseGetConnectedInput(
      connectInput({
        guideEntries: [{ entryKey: 'first72.connect.guide.需要带什么', kind: 'WHAT_TO_BRING', value: 'x' }],
      }),
    );
    expect(badEntryKey.ok).toBe(false);

    const badOperatorKey = parseGetConnectedInput(
      connectInput({ providerHandoff: { operatorKey: 'Ooredoo 缅甸', pageUrl: 'https://operator.example.com/x' } }),
    );
    expect(badOperatorKey.ok).toBe(false);
  });

  it('不安全的交接 URL（javascript:）与词表外的 SIM 状态 → 拒绝', () => {
    const badUrl = parseGetConnectedInput(
      connectInput({
        providerHandoff: { operatorKey: 'first72.connect.provider.example_operator', pageUrl: 'javascript:alert(1)' },
      }),
    );
    expect(badUrl.ok).toBe(false);
    if (!badUrl.ok) expect(badUrl.issues.join('；')).toContain('http');

    const badSim = parseGetConnectedInput(
      connectInput({ sim: { state: 'MAYBE' } as unknown as GetConnectedInput['sim'] }),
    );
    expect(badSim.ok).toBe(false);
    if (!badSim.ok) expect(badSim.issues.join('；')).toContain('sim: state:');
  });
});

describe('P3-02 指南组装（结构化、语言中性、新鲜度 fail-closed）', () => {
  it('新鲜 CONNECTIVITY 证据 → 指南 CURRENT 可呈现，条目逐条 current', () => {
    const input = parseGetConnectedInput(connectInput());
    if (!input.ok) throw new Error('基线输入应合法');
    const guide = assembleGetConnectedGuide({
      guideEntries: input.value.guideEntries,
      evidence: input.value.evidence,
      now: NOW,
    });
    expect(guide.state).toBe('CURRENT');
    expect(guide.presentable).toBe(true);
    expect(guide.messageKey).toBe('first72.connect.guide.state.current');
    expect(guide.blockingRequirementIds).toEqual([]);
    // 基线只有 CONNECTIVITY 指引证据：WHAT_TO_BRING（挂可选登记要求）不 current，其余 current。
    expect(guide.entries.map((entry) => entry.current)).toEqual([false, true, true, true, true]);
    // 条目仍是「引用 + 数据」：entryKey 是语言中性 labelKey，value 是运行时数据。
    const script = guide.entries.find((entry) => entry.kind === 'SCRIPT');
    expect(script?.entryKey).toBe('first72.connect.guide.counter-script');
    expect(script?.value).toContain('tourist SIM');
  });

  it('条目 → 证据要求映射：WHAT_TO_BRING 挂登记要求（可选），其余挂指引要求（必需）', () => {
    const input = parseGetConnectedInput(connectInput());
    if (!input.ok) throw new Error('基线输入应合法');
    const guide = assembleGetConnectedGuide({
      guideEntries: input.value.guideEntries,
      evidence: input.value.evidence,
      now: NOW,
    });
    for (const entry of guide.entries) {
      expect(entry.requirementId).toBe(
        entry.kind === 'WHAT_TO_BRING'
          ? FIRST72_CONNECT_REGISTRATION_REQUIREMENT.id
          : FIRST72_CONNECT_GUIDE_REQUIREMENT.id,
      );
    }
  });

  it('登记证据缺失 → 指南仍 CURRENT，但 WHAT_TO_BRING 条目 current=false（提示而非阻断）', () => {
    const input = parseGetConnectedInput(connectInput());
    if (!input.ok) throw new Error('基线输入应合法');
    const guide = assembleGetConnectedGuide({
      guideEntries: input.value.guideEntries,
      evidence: input.value.evidence,
      now: NOW,
    });
    const whatToBring = guide.entries.find((entry) => entry.kind === 'WHAT_TO_BRING');
    expect(guide.state).toBe('CURRENT');
    expect(whatToBring?.current).toBe(false);
    expect(guide.entries.filter((entry) => entry.kind !== 'WHAT_TO_BRING').every((entry) => entry.current)).toBe(true);
  });

  it('无证据 → UNGROUNDED；过期（>180 天）→ STALE；观测时刻不明 → UNKNOWN_FRESHNESS；都不许当当前指引', () => {
    const base = parseGetConnectedInput(connectInput());
    if (!base.ok) throw new Error('基线输入应合法');
    const entries = base.value.guideEntries;

    const ungrounded = assembleGetConnectedGuide({ guideEntries: entries, evidence: [], now: NOW });
    expect(ungrounded.state).toBe('UNGROUNDED');
    expect(ungrounded.presentable).toBe(false);
    expect(ungrounded.blockingRequirementIds).toEqual([FIRST72_CONNECT_GUIDE_REQUIREMENT.id]);
    expect(ungrounded.entries.every((entry) => !entry.current)).toBe(true);

    const stale = assembleGetConnectedGuide({
      guideEntries: entries,
      evidence: [guideEvidence({ observedAt: at(181) })],
      now: NOW,
    });
    expect(stale.state).toBe('STALE');
    expect(stale.presentable).toBe(false);
    expect(stale.messageKey).toBe('first72.connect.guide.state.stale');

    const unknown = assembleGetConnectedGuide({
      guideEntries: entries,
      evidence: [guideEvidence({ observedAt: null })],
      now: NOW,
    });
    expect(unknown.state).toBe('UNKNOWN_FRESHNESS');
    expect(unknown.presentable).toBe(false);
    expect(unknown.messageKey).toBe('first72.connect.guide.state.unknown_freshness');
  });

  it('新鲜度边界：恰好 180 天仍算 CURRENT（与证据要求 maxAgeDays 一致）', () => {
    const boundary = assembleGetConnectedGuide({
      guideEntries: [],
      evidence: [guideEvidence({ observedAt: at(180) })],
      now: NOW,
    });
    expect(boundary.state).toBe('CURRENT');
  });

  it('占位证据（observedAt=null）与无证据同罪：指南不得呈现为当前', () => {
    const ungrounded = assembleGetConnectedGuide({
      guideEntries: [],
      evidence: [placeholderEvidenceRef(FIRST72_CONNECT_GUIDE_REQUIREMENT)],
      now: NOW,
    });
    expect(ungrounded.presentable).toBe(false);
  });
});

describe('P3-02 动作卡槽位填充（TRANSLATE / COPY / OPEN_URL / MARK_COMPLETE）', () => {
  it('全量填充：四张卡全部 BOUND，载荷来自各自指定数据源，无未填充槽位', () => {
    const parsed = parseGetConnectedInput(connectInput());
    if (!parsed.ok) throw new Error('基线输入应合法');
    const assembled = assembleGetConnectedStep(parsed.value, { now: NOW });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;

    const cards = assembled.value.cards;
    expect(cards.map((bound) => bound.card.action.kind)).toEqual(['COPY', 'OPEN_URL', 'TRANSLATE', 'MARK_COMPLETE']);
    expect(cards.every((bound) => bound.status === 'BOUND')).toBe(true);
    expect(cards.every((bound) => bound.unfilledSlots.length === 0)).toBe(true);

    const copy = cards[0];
    const open = cards[1];
    const translate = cards[2];
    if (copy === undefined || open === undefined || translate === undefined) throw new Error('卡片缺失');
    // COPY ← SCRIPT 条目（办卡话术）。
    expect(copy.card.action).toEqual({
      kind: 'COPY',
      text: 'I would like to buy a tourist SIM card.',
    });
    // OPEN_URL ← providerHandoff.pageUrl（外部运营商信息引用，交接而非代理）。
    expect(open.card.action).toEqual({ kind: 'OPEN_URL', url: 'https://operator.example.com/tourist-sim' });
    // TRANSLATE ← OPERATOR_UI_TEXT 条目 + 用户语言（意图；执行归 YISHU）。
    expect(translate.card.action).toEqual({
      kind: 'TRANSLATE',
      sourceText: 'Please insert the SIM and dial *123#.',
      targetLanguage: 'en',
    });
    // TRANSLATE 卡必须带外部执行警告：平台不调模型。
    expect(translate.card.warnings.map((warning) => warning.code)).toContain('EXTERNAL_EXECUTION_REQUIRED');
    // MARK_COMPLETE 创建即绑定。
    expect(cards[3]?.card.action).toEqual({ kind: 'MARK_COMPLETE', stepId: 'GET_CONNECTED' });
  });

  it('部分数据缺失 → 对应卡保持 PLACEHOLDER 并显式列出槽位；步骤仍可续做（provider 不可用不阻断）', () => {
    const parsed = parseGetConnectedInput(
      connectInput({ guideEntries: [], providerHandoff: null, evidence: [] }),
    );
    if (!parsed.ok) throw new Error('输入应合法');
    const assembled = assembleGetConnectedStep(parsed.value, { now: NOW });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;

    const cards = assembled.value.cards;
    expect(cards.map((bound) => bound.status)).toEqual(['PLACEHOLDER', 'PLACEHOLDER', 'PLACEHOLDER', 'BOUND']);
    expect(cards[0]?.unfilledSlots).toEqual(['first72.connect/sim-guide-text']);
    expect(cards[1]?.unfilledSlots).toEqual(['first72.connect/operator-page']);
    expect(cards[2]?.unfilledSlots).toEqual(['first72.connect/ui-text']);
    expect(cards[3]?.unfilledSlots).toEqual([]);
  });

  it('非法填充在卡片边界确定性拒绝（类型错配 / 不安全 URL / 不支持语言 / 隐私字段）', () => {
    const templates = FIRST72_STEP_CARD_TEMPLATES.GET_CONNECTED;
    const copy = templates[0];
    const open = templates.find((template) => template.actionKind === 'OPEN_URL');
    const translate = templates.find((template) => template.actionKind === 'TRANSLATE');
    if (copy === undefined || open === undefined || translate === undefined) throw new Error('模板缺失');

    const kindMismatch = buildFirst72ActionCard(copy, {
      taskPackId: FIRST72_PACK_ID,
      now: NOW,
      payload: { kind: 'OPEN_URL', url: 'https://placeholder.invalid/x' },
      evidence: [guideEvidence()],
    });
    expect(kindMismatch.ok).toBe(false);
    if (!kindMismatch.ok) expect(kindMismatch.issues.join('；')).toContain('COPY');

    const unsafeUrl = buildFirst72ActionCard(open, {
      taskPackId: FIRST72_PACK_ID,
      now: NOW,
      payload: { kind: 'OPEN_URL', url: 'javascript:alert(1)' },
      evidence: [guideEvidence()],
    });
    expect(unsafeUrl.ok).toBe(false);
    if (!unsafeUrl.ok) expect(unsafeUrl.issues.join('；')).toContain('http');

    const unsupportedLanguage = buildFirst72ActionCard(translate, {
      taskPackId: FIRST72_PACK_ID,
      now: NOW,
      payload: { kind: 'TRANSLATE', sourceText: 'x', targetLanguage: 'fr' },
    });
    expect(unsupportedLanguage.ok).toBe(false);
    if (!unsupportedLanguage.ok) expect(unsupportedLanguage.issues.join('；')).toContain('zh-CN | en');

    const privacy = buildFirst72ActionCard(copy, {
      taskPackId: FIRST72_PACK_ID,
      now: NOW,
      payload: { kind: 'COPY', text: 'x', password: 'hunter2' },
      evidence: [guideEvidence()],
    });
    expect(privacy.ok).toBe(false);
    if (!privacy.ok) expect(privacy.issues.join('；')).toContain('password');
  });
});

describe('P3-02 完成判定（既有状态转移表 + SIM 就绪度门禁，fail-closed）', () => {
  it('UNKNOWN 不得当作 READY：即使显式确认，也拒绝完成且不产生转移请求', () => {
    const result = resolveGetConnectedCompletion({
      stepState: 'IN_PROGRESS',
      simState: 'UNKNOWN',
      userConfirmedComplete: true,
    });
    expect(result.canComplete).toBe(false);
    expect(result.blockCode).toBe('SIM_STATE_UNKNOWN');
    expect(result.transition).toBeNull();
  });

  it('NOT_READY / IN_PROGRESS / BLOCKED 的 SIM 各自给出确定性阻塞码', () => {
    expect(
      resolveGetConnectedCompletion({ stepState: 'TODO', simState: 'NOT_READY', userConfirmedComplete: true })
        .blockCode,
    ).toBe('SIM_NOT_READY');
    expect(
      resolveGetConnectedCompletion({ stepState: 'TODO', simState: 'IN_PROGRESS', userConfirmedComplete: true })
        .blockCode,
    ).toBe('SIM_IN_PROGRESS');
    expect(
      resolveGetConnectedCompletion({ stepState: 'TODO', simState: 'BLOCKED', userConfirmedComplete: true })
        .blockCode,
    ).toBe('SIM_BLOCKED');
  });

  it('SIM READY 但无用户显式确认 → MISSING_USER_CONFIRMATION（上下文不得伪造 DONE）', () => {
    const result = resolveGetConnectedCompletion({
      stepState: 'IN_PROGRESS',
      simState: 'READY',
      userConfirmedComplete: false,
    });
    expect(result.canComplete).toBe(false);
    expect(result.blockCode).toBe('MISSING_USER_CONFIRMATION');
    expect(result.transition).toBeNull();
  });

  it('SIM READY + 显式确认 → 走既有转移表置 DONE；BLOCKED → DONE 被转移表拒绝（ILLEGAL_TRANSITION）', () => {
    const fromInProgress = resolveGetConnectedCompletion({
      stepState: 'IN_PROGRESS',
      simState: 'READY',
      userConfirmedComplete: true,
    });
    expect(fromInProgress.canComplete).toBe(true);
    expect(fromInProgress.blockCode).toBeNull();
    expect(fromInProgress.transition).toMatchObject({ ok: true, state: 'DONE', changed: true });

    const fromBlocked = resolveGetConnectedCompletion({
      stepState: 'BLOCKED',
      simState: 'READY',
      userConfirmedComplete: true,
    });
    expect(fromBlocked.canComplete).toBe(false);
    expect(fromBlocked.blockCode).toBe('ILLEGAL_TRANSITION');
    expect(fromBlocked.transition).toMatchObject({ ok: false, code: 'ILLEGAL_TRANSITION' });

    const fromDone = resolveGetConnectedCompletion({
      stepState: 'DONE',
      simState: 'READY',
      userConfirmedComplete: true,
    });
    expect(fromDone.canComplete).toBe(true);
    expect(fromDone.transition).toMatchObject({ ok: true, state: 'DONE', changed: false });
  });

  it('完成阻塞码都带语言中性 messageKey（UNKNOWN 的提示不夹带译文）', () => {
    const result = resolveGetConnectedCompletion({
      stepState: 'TODO',
      simState: 'UNKNOWN',
      userConfirmedComplete: false,
    });
    expect(result.blockMessageKey).toBe('first72.connect.completion.block.sim_state_unknown');
  });
});

describe('P3-02 步骤总装（路由接线 + 主张复用）', () => {
  it('路由走既有 GET_CONNECTED 决策表：新鲜指引 + 各 SIM 状态 → 对应动作', () => {
    const cases: ReadonlyArray<readonly [GetConnectedInput['sim'], string]> = [
      [{ state: 'NOT_READY' }, 'GUIDE_SIM_OPTIONS'],
      [{ state: 'IN_PROGRESS' }, 'RESUME_SIM_SETUP'],
      [{ state: 'READY' }, 'CHECK_MOBILE_DATA'],
      [{ state: 'BLOCKED' }, 'ASK_HUMAN'],
    ];
    for (const [sim, action] of cases) {
      const parsed = parseGetConnectedInput(connectInput({ sim }));
      if (!parsed.ok) throw new Error('输入应合法');
      const assembled = assembleGetConnectedStep(parsed.value, { now: NOW });
      if (!assembled.ok) throw new Error(`装配失败：${assembled.issues.join('；')}`);
      expect(assembled.value.routing, sim.state).toBe(action);
    }
  });

  it('指引未接地（无证据/过期）→ ASK_HUMAN，即使 SIM 已就绪；步骤仍完整可续做', () => {
    const noEvidence = assembleGetConnectedStep(
      connectInput({ sim: { state: 'READY' }, evidence: [] }),
      { now: NOW },
    );
    expect(noEvidence.ok).toBe(true);
    if (!noEvidence.ok) return;
    expect(noEvidence.value.routing).toBe('ASK_HUMAN');
    expect(noEvidence.value.guide.presentable).toBe(false);
    expect(noEvidence.value.completion.readyToComplete).toBe(true);
    // 可续做：结果包含步骤锚点与四张卡，而不是失败。
    expect(noEvidence.value.stepId).toBe('GET_CONNECTED');
    expect(noEvidence.value.cards).toHaveLength(4);
  });

  it('过期指引 → ASK_HUMAN（陈旧指南不得当当前建议）', () => {
    const stale = assembleGetConnectedStep(
      connectInput({ evidence: [guideEvidence({ observedAt: at(181) })] }),
      { now: NOW },
    );
    expect(stale.ok).toBe(true);
    if (!stale.ok) return;
    expect(stale.value.routing).toBe('ASK_HUMAN');
    expect(stale.value.guide.state).toBe('STALE');
  });

  it('复用 P3-01 主张：SIM 未知 → sim-state-known 失败；账号自动化与凭据字段由主张拦截', () => {
    const unknownSim = assembleGetConnectedStep(connectInput({ sim: { state: 'UNKNOWN' } }), { now: NOW });
    expect(unknownSim.ok).toBe(true);
    if (!unknownSim.ok) return;
    expect(unknownSim.value.claims.ok).toBe(false);
    expect(unknownSim.value.claims.failingClaimIds).toContain('first72.connect.sim-state-known');
    expect(unknownSim.value.completion.readyToComplete).toBe(false);
    expect(unknownSim.value.completion.blockCode).toBe('SIM_STATE_UNKNOWN');

    const automation = evaluateFirst72Claims(
      FIRST72_CONNECT_CLAIMS,
      { facts: { simState: 'READY', requestedAccountAutomation: true, submitted: {} }, evidence: [guideEvidence()] },
      NOW,
    );
    expect(automation.ok).toBe(false);
    const automationFailure = automation.claims
      .flatMap((claim) => claim.failures)
      .find((failure) => failure.refId === 'first72.connect.no-account-automation.no-execution');
    expect(automationFailure).toBeDefined();

    const credentials = evaluateFirst72Claims(
      FIRST72_CONNECT_CLAIMS,
      {
        facts: { simState: 'READY', requestedAccountAutomation: false, submitted: { accountPassword: 'x' } },
        evidence: [guideEvidence()],
      },
      NOW,
    );
    expect(credentials.ok).toBe(false);
  });

  it('干净输入 + 新鲜证据：全部主张通过，完成上下文 readyToComplete', () => {
    const assembled = assembleGetConnectedStep(connectInput({ sim: { state: 'READY' } }), { now: NOW });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    expect(assembled.value.claims.ok).toBe(true);
    expect(assembled.value.completion).toMatchObject({
      simState: 'READY',
      readyToComplete: true,
      blockCode: null,
      blockMessageKey: null,
    });
    expect(assembled.value.providerHandoff).toEqual({
      operatorKey: 'first72.connect.provider.example_operator',
      pageUrl: 'https://operator.example.com/tourist-sim',
    });
  });

  it('同一输入 + 同一 now → 结果确定（两次装配全等）', () => {
    const input = connectInput();
    const left = assembleGetConnectedStep(input, { now: NOW });
    const right = assembleGetConnectedStep(input, { now: NOW });
    expect(left).toEqual(right);
  });

  it('路由 facts 由本地证据判定（接线既有 first72ConnectRoutingFacts）', () => {
    const facts = first72ConnectRoutingFacts({
      simState: 'NOT_READY',
      guideEvidence: [guideEvidence({ observedAt: at(181) })],
      now: NOW,
    });
    expect(facts['guideEvidenceCurrent']).toBe(false);
    expect(FIRST72_CONNECT_ROUTING_TABLE.evaluate(facts).action).toBe('ASK_HUMAN');
  });
});
