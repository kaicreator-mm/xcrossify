/**
 * P3-05 COMMUNICATE 步骤实现 — 输入/结果契约、五场景话术模板、任务域 YISHU 翻译请求组装、
 * 消费侧完整性闸门（逐字节核对受保护值）、场景引用新鲜度四态、动作卡槽位填充与确定性
 * （L3 P3-05 Tests first：Reuse translation integrity suite; add task context fixtures for
 * taxi/hotel/landlord/merchant/repair；Failure handling：Integrity failure / review-required /
 * unsupported pair）。
 *
 * 契约打法：用 @xcrossify/translation-client 的 FakeYishuService（契约 fake 站在 HTTP 边界，
 * 走真实 YishuClient 序列化/解析/错误归一化路径）产出 P2-02 契约的交付物，以数据形态
 * 交给步骤输入边界重新校验并过消费侧完整性闸门 —— 零真实网络，时间一律用常量 NOW。
 * 故障注入（tamperProtectedValues / scriptFault）验证消费方防御：服务方自报「完好」
 * 不算数，独立重算必须拦下（铁律 6）。
 *
 * 关键不变量：
 *   - 五个场景组（taxi/hotel/landlord/merchant/repair-service）只有语言中性话术模板 key，
 *     结果是 entryKey/messageKey + 运行时数据，代码内不出现任何话术文案/译文；
 *   - 翻译意图（目标语言、受保护值）组装成 P2-02 契约请求交 YISHU，平台不自己翻译；
 *   - 未通过完整性闸门的交付物绝不成为可用话术：REJECTED + INTEGRITY_FAILURE 拒绝码，
 *     finalPhrase=null，COPY 卡保持占位，被篡改文本不流入结果任何字段；
 *   - 隐私红线字段拒绝而非剥除（schema 剥除前扫描）；不支持的语言/非语言中性 key 确定性拒绝；
 *   - 新鲜度四态 fail-closed：无证据 → UNGROUNDED、超 30 天 → STALE、observedAt=null →
 *     UNKNOWN_FRESHNESS，均不得当当前建议（要求粒度由 FIRST72_COMMUNICATE_REFERENCE_REQUIREMENT
 *     把关，可选要求缺失不阻断步骤，只否决呈现资格）。
 */

import { FakeYishuService, ProviderFailureError } from '@xcrossify/translation-client';
import { describe, expect, it } from 'vitest';

import {
  FIRST72_COMMUNICATE_REFERENCE_REQUIREMENT,
  FIRST72_COMMUNICATE_ROUTING_TABLE,
  FIRST72_STEP_CARD_TEMPLATES,
  first72CardIsPresentableAsCurrent,
  first72CommunicateRoutingFacts,
  placeholderEvidenceRef,
  type EvidenceRef,
} from '../src/index.js';
import {
  assembleFirst72CommunicateReferenceView,
  assembleFirst72CommunicateStep,
  buildFirst72CommunicateTranslateRequest,
  FIRST72_COMMUNICATE_PAYLOAD_SLOTS,
  FIRST72_COMMUNICATE_SCENARIO_GROUPS,
  FIRST72_COMMUNICATE_SCENARIO_PHRASE_TEMPLATES,
  first72CommunicateScenarioGroup,
  parseFirst72CommunicateInput,
  type First72CommunicateInput,
  type First72CommunicateTranslateRequest,
} from '../src/first-72-hours/communicate.js';

const NOW = new Date('2026-09-12T00:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

/** fake 夹具场景（daily-emergency：MEDIUM → reviewRequired=false）。 */
const SCENE_ID = 'daily-emergency';
/** fake 夹具场景（contract-review：HIGH → reviewRequired=true）。 */
const HIGH_RISK_SCENE_ID = 'contract-review';

const ADDRESS = 'No.204, Bahan Road, Yangon';
const TAXI_KEY = 'first72.communicate.scenario.taxi.take_me_to_this_address';
const TAXI_TEXT = `请送我到这个地址：${ADDRESS}`;

function at(daysBeforeNow: number): Date {
  return new Date(NOW.getTime() - daysBeforeNow * DAY_MS);
}

function referenceEvidence(overrides: Partial<EvidenceRef> = {}): EvidenceRef {
  return {
    evidenceId: 'ev-communicate-reference',
    kind: 'LOCATION',
    sourceRef: 'https://clp.example.invalid/places/clp-place-001',
    observedAt: at(0),
    expiresAt: null,
    ...overrides,
  };
}

function baseInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scenario: 'TAXI',
    preferredLanguage: 'zh-CN',
    counterpartLanguage: 'my',
    yishuSceneId: SCENE_ID,
    phrase: { templateKey: TAXI_KEY, text: TAXI_TEXT },
    protectedValues: [
      { id: 'first72.communicate.protected.destination-address', value: ADDRESS, type: 'ADDRESS' },
    ],
    delivery: null,
    evidence: [referenceEvidence()],
    ...overrides,
  };
}

function parsedBase(overrides: Record<string, unknown> = {}): First72CommunicateInput {
  const parsed = parseFirst72CommunicateInput(baseInput(overrides));
  if (!parsed.ok) throw new Error(`测试输入非法：${parsed.issues.join('；')}`);
  return parsed.value;
}

function taxiRequest(): First72CommunicateTranslateRequest {
  return buildFirst72CommunicateTranslateRequest(parsedBase());
}

/** 走真实 YishuClient + 契约 fake 传输完成一次翻译，并把结果/归一化失败包成信封（数据形态）。 */
async function deliver(service: FakeYishuService, request: First72CommunicateTranslateRequest): Promise<unknown> {
  try {
    const res = await service.translate(request);
    return { ok: true, value: res };
  } catch (err) {
    if (err instanceof ProviderFailureError) return { ok: false, error: { code: err.failure.kind } };
    throw err;
  }
}

/** 手工构造与 P2-02 TranslateResponse 同形的交付物（用于 fake 不产出的边界形态）。 */
function deliveryEnvelope(
  overrides: {
    readonly segments?: readonly unknown[];
    readonly clientRef?: string;
    readonly validation?: { readonly placeholderIntact: boolean; readonly numbersIntact: boolean };
    readonly reviewRequired?: boolean;
    readonly requestId?: string;
  } = {},
): unknown {
  return {
    ok: true,
    value: {
      requestId: overrides.requestId ?? 'req-manual-1',
      clientRef: overrides.clientRef ?? TAXI_KEY,
      segments:
        overrides.segments ?? [{ source: TAXI_TEXT, target: TAXI_TEXT, origin: 'MT_GENERATED' }],
      validation: overrides.validation ?? { placeholderIntact: true, numbersIntact: true },
      reviewRequired: overrides.reviewRequired ?? false,
    },
  };
}

function requireCard<T>(card: T | undefined): T {
  if (card === undefined) throw new Error('测试期望的卡片缺失');
  return card;
}

describe('P3-05 输入契约（隐私红线先于 schema 剥除、语言/key/交付物门禁）', () => {
  it.each([null, undefined, 'communicate', 42, [], {}])('垃圾输入 %s → 拒绝且不抛异常', (input) => {
    const parsed = parseFirst72CommunicateInput(input);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.issues.length).toBeGreaterThan(0);
  });

  it('隐私红线字段拒绝而非剥除：受保护值条目/交付物分段/证据里藏 passportNumber、otp、api_key 都不行', () => {
    const inProtectedValue = parseFirst72CommunicateInput(
      baseInput({
        protectedValues: [{ id: 'pv1', value: 'X', type: 'PROPER_NOUN', passportNumber: 'X1234567' }],
      }),
    );
    expect(inProtectedValue.ok).toBe(false);
    if (!inProtectedValue.ok) expect(inProtectedValue.issues.join('；')).toContain('passport');

    const inDeliverySegment = parseFirst72CommunicateInput(
      baseInput({
        delivery: {
          ok: true,
          value: {
            requestId: 'r1',
            clientRef: TAXI_KEY,
            segments: [{ source: 'a', target: 'b', origin: 'MT_GENERATED', otp: '123456' }],
            validation: { placeholderIntact: true, numbersIntact: true },
            reviewRequired: false,
          },
        },
      }),
    );
    expect(inDeliverySegment.ok).toBe(false);
    if (!inDeliverySegment.ok) expect(inDeliverySegment.issues.join('；')).toContain('otp');

    const inEvidence = parseFirst72CommunicateInput(
      baseInput({ evidence: [{ ...referenceEvidence(), api_key: 'secret' } as unknown as EvidenceRef] }),
    );
    expect(inEvidence.ok).toBe(false);
    if (!inEvidence.ok) expect(inEvidence.issues.join('；')).toContain('api');
  });

  it('不支持的语言 → 确定性拒绝（用户语言与对方语言都不静默降级）', () => {
    const userLanguage = parseFirst72CommunicateInput(baseInput({ preferredLanguage: 'fr' }));
    expect(userLanguage.ok).toBe(false);
    if (!userLanguage.ok) expect(userLanguage.issues.join('；')).toContain('zh-CN | en');

    const counterpart = parseFirst72CommunicateInput(baseInput({ counterpartLanguage: 'fr' }));
    expect(counterpart.ok).toBe(false);
    if (!counterpart.ok) expect(counterpart.issues.join('；')).toContain('my | en | zh');
  });

  it('非语言中性 key → 拒绝：模板 key 必须是 first72.communicate.scenario.<组>.<话术> 形态', () => {
    const freeText = parseFirst72CommunicateInput(
      baseInput({ phrase: { templateKey: '请送我去机场', text: TAXI_TEXT } }),
    );
    expect(freeText.ok).toBe(false);
    if (!freeText.ok) expect(freeText.issues.join('；')).toContain('语言中性');

    const nonAsciiSlug = parseFirst72CommunicateInput(
      baseInput({ phrase: { templateKey: 'first72.communicate.scenario.taxi.出租车', text: TAXI_TEXT } }),
    );
    expect(nonAsciiSlug.ok).toBe(false);
    if (!nonAsciiSlug.ok) expect(nonAsciiSlug.issues.join('；')).toContain('语言中性');
  });

  it('场景与话术模板不一致 / 未登记的话术 key → 确定性拒绝（场景只认自己组的登记表）', () => {
    const wrongScenario = parseFirst72CommunicateInput(
      baseInput({
        scenario: 'TAXI',
        phrase: {
          templateKey: 'first72.communicate.scenario.hotel.i_have_a_booking',
          text: TAXI_TEXT,
        },
      }),
    );
    expect(wrongScenario.ok).toBe(false);
    if (!wrongScenario.ok) expect(wrongScenario.issues.join('；')).toContain('登记表');

    const unknownPhrase = parseFirst72CommunicateInput(
      baseInput({ phrase: { templateKey: 'first72.communicate.scenario.taxi.sing_a_song', text: TAXI_TEXT } }),
    );
    expect(unknownPhrase.ok).toBe(false);
    if (!unknownPhrase.ok) expect(unknownPhrase.issues.join('；')).toContain('登记表');
  });

  it('交付物信封结构校验：缺 value / 未知失败码 / 受保护值未声明时带交付物 → 确定性拒绝', () => {
    const missingValue = parseFirst72CommunicateInput(baseInput({ delivery: { ok: true } }));
    expect(missingValue.ok).toBe(false);

    const unknownCode = parseFirst72CommunicateInput(
      baseInput({ delivery: { ok: false, error: { code: 'EXPLODED' } } }),
    );
    expect(unknownCode.ok).toBe(false);
    if (!unknownCode.ok) expect(unknownCode.issues.join('；')).toContain('UNAVAILABLE | TIMEOUT');

    const unverifiable = parseFirst72CommunicateInput(
      baseInput({ protectedValues: [], delivery: deliveryEnvelope() }),
    );
    expect(unverifiable.ok).toBe(false);
    if (!unverifiable.ok) expect(unverifiable.issues.join('；')).toContain('不可核对');
  });
});

describe('P3-05 五场景话术模板与请求组装（语言中性 key，意图交 YISHU）', () => {
  it('模板登记表就是五个场景组，每组 key 都以 first72.communicate.scenario.<组>. 开头', () => {
    expect([...FIRST72_COMMUNICATE_SCENARIO_GROUPS]).toEqual([
      'taxi',
      'hotel',
      'landlord',
      'merchant',
      'repair-service',
    ]);
    for (const group of FIRST72_COMMUNICATE_SCENARIO_GROUPS) {
      const templates = FIRST72_COMMUNICATE_SCENARIO_PHRASE_TEMPLATES[group];
      expect(templates.length).toBeGreaterThan(0);
      for (const key of templates) {
        expect(key.startsWith(`first72.communicate.scenario.${group}.`), key).toBe(true);
      }
    }
  });

  it('六个场景枚举值映射到五个场景组（repair/service 共用 repair-service），请求意图逐字段确定', () => {
    const cases: readonly (readonly ['TAXI' | 'HOTEL' | 'LANDLORD' | 'MERCHANT' | 'REPAIR' | 'SERVICE_COUNTER', string])[] = [
      ['TAXI', 'taxi'],
      ['HOTEL', 'hotel'],
      ['LANDLORD', 'landlord'],
      ['MERCHANT', 'merchant'],
      ['REPAIR', 'repair-service'],
      ['SERVICE_COUNTER', 'repair-service'],
    ];
    for (const [scenario, group] of cases) {
      expect(first72CommunicateScenarioGroup(scenario), scenario).toBe(group);
      const templateKey = FIRST72_COMMUNICATE_SCENARIO_PHRASE_TEMPLATES[group][0];
      if (templateKey === undefined) throw new Error(`场景组 ${group} 缺少话术模板`);

      const assembled = assembleFirst72CommunicateStep(
        baseInput({
          scenario,
          phrase: { templateKey, text: `场景文本：${ADDRESS}` },
          protectedValues: [{ id: 'pv-destination', value: ADDRESS, type: 'ADDRESS' }],
        }),
        { now: NOW },
      );
      expect(assembled.ok, scenario).toBe(true);
      if (!assembled.ok) continue;

      const result = assembled.value;
      expect(result.packId).toBe('first-72-hours');
      expect(result.stepId).toBe('COMMUNICATE');
      expect(result.routing).toBe('REQUEST_TRANSLATION_VIA_YISHU');
      expect(result.scenarioGroup).toBe(group);
      expect(result.scenarioMessageKey).toBe(`first72.communicate.scenario.${group}.label`);

      // 请求意图：P2-02 契约数据形态，目标语言/受保护值交 YISHU 执行，平台不自己翻译。
      const request = result.request;
      expect(request).not.toBeNull();
      expect(request?.text).toBe(`场景文本：${ADDRESS}`);
      expect(request?.sceneId).toBe(SCENE_ID);
      expect(request?.sourceLang).toBe('zh');
      expect(request?.targetLang).toBe('my');
      expect(request?.clientRef).toBe(templateKey);
      expect(request?.context).toEqual({
        domain: 'DAILY',
        taskType: 'first-72-hours/COMMUNICATE',
        audience: group,
      });
      expect(request?.protectedValues).toEqual([{ id: 'pv-destination', value: ADDRESS, type: 'ADDRESS' }]);

      // 结构化语言中性结果：entryKey + 运行时数据，不内嵌话术文案。
      expect(result.phrase).toEqual({ entryKey: templateKey, kind: 'SOURCE_PHRASE', value: `场景文本：${ADDRESS}` });
      expect(result.finalPhrase).toBeNull();
      expect(result.delivery.state).toBe('NOT_REQUESTED');
      expect(result.delivery.messageKey).toBe('first72.communicate.delivery.state.not_requested');
    }
  });

  it('用户语言 en → sourceLang=en（映射来自输入，不内嵌语言）；组装出的请求可被翻译服务原样接受', async () => {
    const assembled = assembleFirst72CommunicateStep(baseInput({ preferredLanguage: 'en' }), { now: NOW });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    expect(assembled.value.request?.sourceLang).toBe('en');

    // 契约 fake 走真实 YishuClient 路径：请求直接可投递，且 clientRef 回带一致。
    const service = new FakeYishuService();
    const response = await service.translate(taxiRequest());
    expect(response.clientRef).toBe(TAXI_KEY);
    expect(service.calls.some((call) => call.path === '/v1/translate')).toBe(true);
  });
});

describe('P3-05 消费侧完整性闸门（FakeYishuService 打契约：零真实网络、受保护值逐字节核对）', () => {
  it('正常交付 → DELIVERED + 最终话术逐字节 = 交付分段拼接，COPY 卡填充为同一字节串', async () => {
    const service = new FakeYishuService();
    const delivery = await deliver(service, taxiRequest());
    const assembled = assembleFirst72CommunicateStep(
      baseInput({ counterpartText: '司机说了什么', delivery }),
      { now: NOW },
    );
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;

    const result = assembled.value;
    expect(result.delivery.state).toBe('DELIVERED');
    expect(result.delivery.messageKey).toBe('first72.communicate.delivery.state.delivered');
    expect(result.delivery.rejectionCode).toBeNull();
    expect(result.delivery.requestId).not.toBeNull();

    // 最终话术 = 分段 target 逐字节拼接（运行时数据，不是代码内译文），受保护地址逐字节在场。
    const finalPhrase = result.finalPhrase;
    expect(finalPhrase).not.toBeNull();
    expect(finalPhrase?.entryKey).toBe(TAXI_KEY);
    expect(finalPhrase?.kind).toBe('FINAL_PHRASE');
    expect(finalPhrase?.value).toContain(ADDRESS);
    const copy = requireCard(result.cards[1]);
    expect(copy.card.action).toEqual({ kind: 'COPY', text: finalPhrase?.value });
    expect(copy.status).toBe('BOUND');

    expect(result.claims.ok).toBe(true);
    expect(result.claims.failingClaimIds).toEqual([]);
    expect(result.cards.map((bound) => bound.status)).toEqual(['BOUND', 'BOUND', 'PLACEHOLDER', 'BOUND']);
  });

  it('服务方篡改受保护实体（自报仍完好）→ 消费侧重算拦下：REJECTED/INTEGRITY_FAILURE，坏文本不流入结果', async () => {
    const service = new FakeYishuService();
    service.tamperProtectedValues = true;
    const delivery = await deliver(service, taxiRequest());
    const assembled = assembleFirst72CommunicateStep(baseInput({ delivery }), { now: NOW });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;

    const result = assembled.value;
    expect(result.delivery.state).toBe('REJECTED');
    expect(result.delivery.rejectionCode).toBe('INTEGRITY_FAILURE');
    expect(result.delivery.rejectionDetail).toBe('PROTECTED_PASSTHROUGH_REWRITTEN');
    expect(result.delivery.rejectionMessageKey).toBe('first72.communicate.delivery.rejected.integrity_failure');
    expect(result.delivery.requestId).toBeNull();
    expect(result.finalPhrase).toBeNull();

    const copy = requireCard(result.cards[1]);
    expect(copy.status).toBe('PLACEHOLDER');
    expect(copy.unfilledSlots).toEqual(['first72.communicate/protected-values-text']);

    // 被篡改的译文（保护段被改写）绝不流入结果任何字段。
    expect(JSON.stringify(result)).not.toContain('Yangon1');
    // 步骤仍可续做：MARK_COMPLETE 即绑，路由不变。
    expect(requireCard(result.cards[3]).card.action).toEqual({ kind: 'MARK_COMPLETE', stepId: 'COMMUNICATE' });
    expect(result.routing).toBe('REQUEST_TRANSLATION_VIA_YISHU');
  });

  it('独立重算逐条对应 verifyIntegrity：残留占位符 / 受保护值丢失 / 数字保真失败 各归其位', () => {
    const leftover = assembleFirst72CommunicateStep(
      baseInput({
        delivery: deliveryEnvelope({
          segments: [{ source: TAXI_TEXT, target: `⟦T0001⟧${ADDRESS}`, origin: 'MT_GENERATED' }],
        }),
      }),
      { now: NOW },
    );
    expect(leftover.ok).toBe(true);
    if (leftover.ok) {
      expect(leftover.value.delivery.state).toBe('REJECTED');
      expect(leftover.value.delivery.rejectionDetail).toBe('PLACEHOLDER_LEFTOVER');
    }

    const missingValue = assembleFirst72CommunicateStep(
      baseInput({
        delivery: deliveryEnvelope({
          segments: [{ source: TAXI_TEXT, target: '[MT:my]请送我到别的地方', origin: 'MT_GENERATED' }],
        }),
      }),
      { now: NOW },
    );
    expect(missingValue.ok).toBe(true);
    if (missingValue.ok) {
      expect(missingValue.value.delivery.rejectionCode).toBe('INTEGRITY_FAILURE');
      expect(missingValue.value.delivery.rejectionDetail).toBe('PROTECTED_VALUE_MISSING');
    }

    const numberFidelity = assembleFirst72CommunicateStep(
      baseInput({
        delivery: deliveryEnvelope({
          // 受保护地址逐字节在场，但译文多出一个数字：数字多重集与原文不一致。
          segments: [
            { source: TAXI_TEXT, target: `[MT:my]${TAXI_TEXT} Room 2`, origin: 'MT_GENERATED' },
          ],
        }),
      }),
      { now: NOW },
    );
    expect(numberFidelity.ok).toBe(true);
    if (numberFidelity.ok) {
      expect(numberFidelity.value.delivery.rejectionCode).toBe('INTEGRITY_FAILURE');
      expect(numberFidelity.value.delivery.rejectionDetail).toBe('NUMBER_FIDELITY_FAILED');
    }
  });

  it('提供方自报 validation=false（重算本可过）→ 同样 INTEGRITY_FAILURE：不把安全性外包出去', () => {
    const selfReportFailed = assembleFirst72CommunicateStep(
      baseInput({
        delivery: deliveryEnvelope({ validation: { placeholderIntact: false, numbersIntact: true } }),
      }),
      { now: NOW },
    );
    expect(selfReportFailed.ok).toBe(true);
    if (selfReportFailed.ok) {
      expect(selfReportFailed.value.delivery.state).toBe('REJECTED');
      expect(selfReportFailed.value.delivery.rejectionCode).toBe('INTEGRITY_FAILURE');
      expect(selfReportFailed.value.delivery.rejectionDetail).toBe('SELF_REPORT_FAILED');
      expect(selfReportFailed.value.finalPhrase).toBeNull();
    }
  });

  it('clientRef 回带不一致 → REJECTED/CONTRACT_MISMATCH（响应不是这次请求的答案，绝不错配交付）', () => {
    const mismatched = assembleFirst72CommunicateStep(
      baseInput({ delivery: deliveryEnvelope({ clientRef: 'someone-elses-request' }) }),
      { now: NOW },
    );
    expect(mismatched.ok).toBe(true);
    if (mismatched.ok) {
      expect(mismatched.value.delivery.state).toBe('REJECTED');
      expect(mismatched.value.delivery.rejectionCode).toBe('CONTRACT_MISMATCH');
      expect(mismatched.value.delivery.rejectionDetail).toBe('CLIENT_REF_MISMATCH');
      expect(mismatched.value.delivery.rejectionMessageKey).toBe(
        'first72.communicate.delivery.rejected.contract_mismatch',
      );
      expect(mismatched.value.finalPhrase).toBeNull();
    }
  });

  it('高危场景 reviewRequired=true → HANDED_TO_HUMAN（转人工，不静默交付），步骤仍可续做', async () => {
    const service = new FakeYishuService();
    const request = buildFirst72CommunicateTranslateRequest(parsedBase({ yishuSceneId: HIGH_RISK_SCENE_ID }));
    const delivery = await deliver(service, request);
    const assembled = assembleFirst72CommunicateStep(
      baseInput({ yishuSceneId: HIGH_RISK_SCENE_ID, delivery }),
      { now: NOW },
    );
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;

    const result = assembled.value;
    expect(result.delivery.state).toBe('HANDED_TO_HUMAN');
    expect(result.delivery.messageKey).toBe('first72.communicate.delivery.state.handed_to_human');
    expect(result.delivery.requestId).toBeNull();
    expect(result.finalPhrase).toBeNull();
    expect(requireCard(result.cards[1]).status).toBe('PLACEHOLDER');
    expect(result.claims.ok).toBe(true);
  });

  it('提供方失败（UNAVAILABLE 重试耗尽 / INTEGRITY_FAILURE 码）→ PROVIDER_FAILED 九类归一化码，步骤仍可续做', async () => {
    const unavailable = new FakeYishuService();
    unavailable.scriptFault({ status: 503, code: 'UNAVAILABLE', times: 5 });
    const failed = assembleFirst72CommunicateStep(
      baseInput({ delivery: await deliver(unavailable, taxiRequest()) }),
      { now: NOW },
    );
    expect(failed.ok).toBe(true);
    if (failed.ok) {
      expect(failed.value.delivery.state).toBe('PROVIDER_FAILED');
      expect(failed.value.delivery.failureCode).toBe('UNAVAILABLE');
      expect(failed.value.delivery.failureMessageKey).toBe('first72.communicate.delivery.failure.unavailable');
      expect(failed.value.finalPhrase).toBeNull();
      expect(requireCard(failed.value.cards[1]).status).toBe('PLACEHOLDER');
      expect(requireCard(failed.value.cards[3]).card.action).toEqual({ kind: 'MARK_COMPLETE', stepId: 'COMMUNICATE' });
    }

    // 提供方自报 INTEGRITY_FAILURE 错误码：与消费侧重算拒绝（REJECTED）是两个不同出口。
    const providerIntegrity = new FakeYishuService();
    providerIntegrity.scriptFault({ status: 400, code: 'INTEGRITY_FAILURE' });
    const providerReported = assembleFirst72CommunicateStep(
      baseInput({ delivery: await deliver(providerIntegrity, taxiRequest()) }),
      { now: NOW },
    );
    expect(providerReported.ok).toBe(true);
    if (providerReported.ok) {
      expect(providerReported.value.delivery.state).toBe('PROVIDER_FAILED');
      expect(providerReported.value.delivery.failureCode).toBe('INTEGRITY_FAILURE');
      expect(providerReported.value.delivery.rejectionCode).toBeNull();
    }
  });

  it('不支持的语言对（zh-CN 用户 → zh 对方）→ 提供方拒绝且不静默降级：PROVIDER_FAILED/CONTRACT_MISMATCH', async () => {
    const service = new FakeYishuService();
    const request = buildFirst72CommunicateTranslateRequest(parsedBase({ counterpartLanguage: 'zh' }));
    const delivery = await deliver(service, request);
    const assembled = assembleFirst72CommunicateStep(baseInput({ counterpartLanguage: 'zh', delivery }), {
      now: NOW,
    });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    expect(assembled.value.delivery.state).toBe('PROVIDER_FAILED');
    // YISHU 的 UNSUPPORTED_LANGUAGE_PAIR 被适配器归一化：提供方私有码不外泄。
    expect(assembled.value.delivery.failureCode).toBe('CONTRACT_MISMATCH');
  });
});

describe('P3-05 场景引用新鲜度（四态 fail-closed；可选要求缺失不阻断，只否决呈现资格）', () => {
  it('无证据 → UNGROUNDED；超 30 天 → STALE；observedAt=null → UNKNOWN_FRESHNESS；均不得当当前建议', () => {
    const ungrounded = assembleFirst72CommunicateStep(baseInput({ evidence: [] }), { now: NOW });
    expect(ungrounded.ok).toBe(true);
    if (ungrounded.ok) {
      expect(ungrounded.value.reference.state).toBe('UNGROUNDED');
      expect(ungrounded.value.reference.messageKey).toBe('first72.communicate.reference.state.ungrounded');
      expect(ungrounded.value.reference.presentable).toBe(false);
      // 可选要求：缺失不阻断步骤，但也不给「当前」资格。
      expect(ungrounded.value.reference.blockingRequirementIds).toEqual([]);
      expect(ungrounded.value.routing).toBe('REQUEST_TRANSLATION_VIA_YISHU');
    }

    const stale = assembleFirst72CommunicateStep(
      baseInput({ evidence: [referenceEvidence({ observedAt: at(31) })] }),
      { now: NOW },
    );
    expect(stale.ok).toBe(true);
    if (stale.ok) {
      expect(stale.value.reference.state).toBe('STALE');
      expect(stale.value.reference.messageKey).toBe('first72.communicate.reference.state.stale');
      expect(stale.value.reference.presentable).toBe(false);
    }

    const unknown = assembleFirst72CommunicateStep(
      baseInput({ evidence: [referenceEvidence({ observedAt: null })] }),
      { now: NOW },
    );
    expect(unknown.ok).toBe(true);
    if (unknown.ok) {
      expect(unknown.value.reference.state).toBe('UNKNOWN_FRESHNESS');
      expect(unknown.value.reference.presentable).toBe(false);
    }

    const placeholder = assembleFirst72CommunicateStep(
      baseInput({ evidence: [placeholderEvidenceRef(FIRST72_COMMUNICATE_REFERENCE_REQUIREMENT)] }),
      { now: NOW },
    );
    expect(placeholder.ok).toBe(true);
    if (placeholder.ok) expect(placeholder.value.reference.presentable).toBe(false);
  });

  it('恰好 30 天仍算 CURRENT；新鲜证据 + 放行交付 → 已填充卡可当当前建议', async () => {
    const service = new FakeYishuService();
    const delivery = await deliver(service, taxiRequest());
    const boundary = assembleFirst72CommunicateStep(
      baseInput({
        counterpartText: '司机说了什么',
        evidence: [referenceEvidence({ observedAt: at(30) })],
        delivery,
      }),
      { now: NOW },
    );
    expect(boundary.ok).toBe(true);
    if (!boundary.ok) return;
    expect(boundary.value.reference.state).toBe('CURRENT');
    expect(boundary.value.reference.presentable).toBe(true);
    // 挂了新鲜引用证据的 COPY 卡（最终话术）可当当前建议；
    // 意图/交接/求助/完成卡按槽位不挂证据（money.ts 同款）→ 新鲜度 UNKNOWN → 不作当前断言。
    const presentable = boundary.value.cards.map((bound) => first72CardIsPresentableAsCurrent(bound, NOW));
    expect(presentable).toEqual([false, true, false, false]);
    expect(first72CardIsPresentableAsCurrent(requireCard(boundary.value.cards[1]), NOW)).toBe(true);
  });

  it('卡片证据有效期收敛到引用要求 maxAgeDays=30（未声明 expiresAt 的时敏证据不当 EVERGREEN）', async () => {
    const service = new FakeYishuService();
    const delivery = await deliver(service, taxiRequest());
    const assembled = assembleFirst72CommunicateStep(
      baseInput({ evidence: [referenceEvidence({ observedAt: at(100) })], delivery }),
      { now: NOW },
    );
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    expect(assembled.value.reference.state).toBe('STALE');
    const copy = requireCard(assembled.value.cards[1]);
    const cardEvidence = copy.card.evidence[0];
    expect(cardEvidence?.expiresAt?.getTime()).toBe(at(70).getTime());
    expect(first72CardIsPresentableAsCurrent(copy, NOW)).toBe(false);
  });

  it('assembleFirst72CommunicateReferenceView 与步骤装配一致（同一判定入口）', () => {
    const direct = assembleFirst72CommunicateReferenceView({
      evidence: [referenceEvidence({ observedAt: at(31) })],
      now: NOW,
    });
    expect(direct.state).toBe('STALE');
    const assembled = assembleFirst72CommunicateStep(
      baseInput({ evidence: [referenceEvidence({ observedAt: at(31) })] }),
      { now: NOW },
    );
    expect(assembled.ok).toBe(true);
    if (assembled.ok) expect(assembled.value.reference).toEqual(direct);
  });
});

describe('P3-05 动作卡槽位填充（P3-01 冻结 payloadSlotId）', () => {
  it('卡模板与槽位 ID 与 P3-01 定义一致：TRANSLATE / COPY / NEED_HELP / MARK_COMPLETE', () => {
    const templates = FIRST72_STEP_CARD_TEMPLATES.COMMUNICATE;
    expect(templates.map((template) => template.payloadSlotId)).toEqual([
      FIRST72_COMMUNICATE_PAYLOAD_SLOTS.counterpartText,
      FIRST72_COMMUNICATE_PAYLOAD_SLOTS.protectedValuesText,
      FIRST72_COMMUNICATE_PAYLOAD_SLOTS.helpSummary,
      null,
    ]);
    expect(templates.map((template) => template.actionKind)).toEqual([
      'TRANSLATE',
      'COPY',
      'NEED_HELP',
      'MARK_COMPLETE',
    ]);
  });

  it('有对方话语 → TRANSLATE 意图卡（sourceText + 用户语言，执行归 YISHU）；证据按槽位挂载', async () => {
    const service = new FakeYishuService();
    const delivery = await deliver(service, taxiRequest());
    const assembled = assembleFirst72CommunicateStep(
      baseInput({ counterpartText: '司机说了什么', delivery }),
      { now: NOW },
    );
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;

    const translate = requireCard(assembled.value.cards[0]);
    expect(translate.card.action).toEqual({
      kind: 'TRANSLATE',
      sourceText: '司机说了什么',
      targetLanguage: 'zh-CN',
    });
    expect(translate.status).toBe('BOUND');
    expect(translate.card.warnings.map((warning) => warning.code)).toContain('EXTERNAL_EXECUTION_REQUIRED');
    // 翻译意图是交接不是本地事实主张：意图卡不挂证据。
    expect(translate.card.evidence).toEqual([]);
    expect(requireCard(assembled.value.cards[1]).card.evidence.length).toBe(1);
  });

  it('无对方话语 / 未交付 → 对应卡保持 PLACEHOLDER 并显式列出槽位；NEED_HELP 恒占位（系统不代写用户的话）', () => {
    const assembled = assembleFirst72CommunicateStep(baseInput(), { now: NOW });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;

    const cards = assembled.value.cards;
    expect(cards.map((bound) => bound.status)).toEqual(['PLACEHOLDER', 'PLACEHOLDER', 'PLACEHOLDER', 'BOUND']);
    expect(requireCard(cards[0]).unfilledSlots).toEqual([FIRST72_COMMUNICATE_PAYLOAD_SLOTS.counterpartText]);
    expect(requireCard(cards[1]).unfilledSlots).toEqual([FIRST72_COMMUNICATE_PAYLOAD_SLOTS.protectedValuesText]);
    expect(requireCard(cards[2]).unfilledSlots).toEqual([FIRST72_COMMUNICATE_PAYLOAD_SLOTS.helpSummary]);
    expect(requireCard(cards[3]).unfilledSlots).toEqual([]);
    expect(requireCard(cards[3]).card.action).toEqual({ kind: 'MARK_COMPLETE', stepId: 'COMMUNICATE' });
  });
});

describe('P3-05 路由、主张与确定性', () => {
  it('路由走既有 COMMUNICATE 决策表：就绪 → 请求 YISHU；受保护值缺失 → 先补齐；词表外落兜底人工', () => {
    const ready = FIRST72_COMMUNICATE_ROUTING_TABLE.evaluate(
      first72CommunicateRoutingFacts({ scenario: 'TAXI', targetLanguage: 'zh-CN', protectedValues: [ADDRESS] }),
    );
    expect(ready.action).toBe('REQUEST_TRANSLATION_VIA_YISHU');

    const needValues = FIRST72_COMMUNICATE_ROUTING_TABLE.evaluate(
      first72CommunicateRoutingFacts({ scenario: 'TAXI', targetLanguage: 'zh-CN', protectedValues: [] }),
    );
    expect(needValues.action).toBe('ASK_FOR_PROTECTED_VALUES');

    const fallback = first72CommunicateRoutingFacts({ scenario: 'SOMEHOW', targetLanguage: 'fr', protectedValues: [] });
    expect(FIRST72_COMMUNICATE_ROUTING_TABLE.evaluate(fallback).action).toBe('ASK_HUMAN');
  });

  it('受保护值缺失 → ASK_FOR_PROTECTED_VALUES + 不组装请求 + 受保护值主张失败，步骤仍可续做', () => {
    const assembled = assembleFirst72CommunicateStep(baseInput({ protectedValues: [] }), { now: NOW });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;

    const result = assembled.value;
    expect(result.routing).toBe('ASK_FOR_PROTECTED_VALUES');
    expect(result.request).toBeNull();
    expect(result.delivery.state).toBe('NOT_REQUESTED');
    expect(result.claims.ok).toBe(false);
    expect(result.claims.failingClaimIds).toContain('first72.communicate.protected-values-declared');
    expect(result.cards.map((bound) => bound.status)).toEqual(['PLACEHOLDER', 'PLACEHOLDER', 'PLACEHOLDER', 'BOUND']);
  });

  it('同一输入 + 同一 now → 两次装配全等（fresh fake 各投递一次，requestId 等传输层差异被剥除）', async () => {
    const input = { counterpartText: '司机说了什么' };
    const left = assembleFirst72CommunicateStep(
      baseInput({ ...input, delivery: await deliver(new FakeYishuService(), taxiRequest()) }),
      { now: NOW },
    );
    const right = assembleFirst72CommunicateStep(
      baseInput({ ...input, delivery: await deliver(new FakeYishuService(), taxiRequest()) }),
      { now: NOW },
    );
    expect(left).toEqual(right);

    const manualLeft = assembleFirst72CommunicateStep(baseInput({ delivery: deliveryEnvelope() }), { now: NOW });
    const manualRight = assembleFirst72CommunicateStep(baseInput({ delivery: deliveryEnvelope() }), { now: NOW });
    expect(manualLeft).toEqual(manualRight);
  });
});
