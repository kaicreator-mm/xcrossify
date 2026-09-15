/**
 * P3-03 Get to Destination 步骤实现 — 输入/结果契约、City Location 归一化结果映射、
 * 多语言地址透传、证据新鲜度、动作卡槽位填充与歧义处理（L3 Tests first：
 * exact match / ambiguous candidates / no match / stale result / local-language address action）。
 *
 * 契约打法：用 @xcrossify/city-location-client 的 FakeCityLocationService 产出归一化的
 * ProviderResult<ResolveOutcome> 信封，原样交给步骤输入边界重新校验（零真实网络，
 * 不起 HTTP）。时间一律用常量 NOW，无真实时钟（fake 种子显式给固定新鲜度）。
 *
 * 关键不变量：
 *   - 结果结构语言中性（entryKey/messageKey 是 labelKey，多语地名/地址是运行时数据
 *     原样透传 provider 字段，代码内不出现任何译文）；
 *   - 只有 EXACT_ONE 才产出目的地视图；多候选 → 确定性 AMBIGUOUS + 消歧选项，
 *     绝不自动猜一个（L3 Failure handling：Ambiguous result auto-selected）；
 *   - provider 新鲜度不可当当前（含消费方本地策略复核）→ STALE，路由到刷新证据；
 *   - 本地证据层：无证据 → UNGROUNDED、超 30 天 → STALE、observedAt=null →
 *     UNKNOWN_FRESHNESS，均不得当当前建议（fail-closed，要求粒度由
 *     FIRST72_DESTINATION_PLACE_REQUIREMENT.maxAgeDays=30 把关）；
 *   - 坐标缺失不编造；隐私红线字段拒绝而非剥除；绝对 URI 只允许 http/https。
 */

import { FakeCityLocationService, type FakeLocationSeed } from '@xcrossify/city-location-client';
import { describe, expect, it } from 'vitest';

import {
  FIRST72_DESTINATION_PLACE_REQUIREMENT,
  FIRST72_DESTINATION_ROUTING_TABLE,
  FIRST72_STEP_CARD_TEMPLATES,
  first72CardIsPresentableAsCurrent,
  first72DestinationRoutingFacts,
  placeholderEvidenceRef,
  type EvidenceRef,
} from '../src/index.js';
import {
  assembleGetToDestinationEvidenceView,
  assembleGetToDestinationStep,
  GET_TO_DESTINATION_LOCAL_NAME_ENTRY_KEY,
  GET_TO_DESTINATION_PLACE_NAME_ENTRY_KEY,
  mapCityLocationResolveResult,
  parseGetToDestinationInput,
} from '../src/first-72-hours/get-to-destination.js';

const NOW = new Date('2026-09-12T00:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

function at(daysBeforeNow: number): Date {
  return new Date(NOW.getTime() - daysBeforeNow * DAY_MS);
}

function placeEvidence(overrides: Partial<EvidenceRef> = {}): EvidenceRef {
  return {
    evidenceId: 'ev-destination-place',
    kind: 'LOCATION',
    sourceRef: 'https://clp.example.invalid/places/clp-place-001',
    observedAt: at(0),
    expiresAt: null,
    ...overrides,
  };
}

/** 金色视图酒店（displayName 是请求 locale 的展示名，localName 是当地语名称）。 */
function goldenViewSeed(): FakeLocationSeed {
  return {
    locationId: 'clp-place-001',
    kind: 'HOTEL',
    displayName: 'Golden View Hotel',
    localName: 'ရွှေမြင်ကွင်း ဟိုတယ်',
    aliases: ['golden view'],
    coordinates: { lat: 16.87, lng: 96.19 },
    confidence: 0.92,
    freshness: { status: 'CURRENT', evaluatedAt: at(0) },
  };
}

function newFake(...seeds: readonly FakeLocationSeed[]): FakeCityLocationService {
  const fake = new FakeCityLocationService();
  for (const seed of seeds.length > 0 ? seeds : [goldenViewSeed()]) {
    fake.addLocation(seed);
  }
  return fake;
}

async function resolveEnvelope(fake: FakeCityLocationService, query: string): Promise<unknown> {
  return fake.resolve({ query, locale: 'en' });
}

function destinationInput(
  resolveResult: unknown,
  overrides: { readonly preferredLanguage?: 'zh-CN' | 'en'; readonly evidence?: EvidenceRef[] } = {},
): unknown {
  return {
    preferredLanguage: 'en',
    resolveResult,
    evidence: [placeEvidence()],
    ...overrides,
  };
}

/** 手工构造与 CLP 归一化候选同形的候选（用于 fake 不产出的边界形态）。 */
function candidateOf(
  overrides: {
    readonly locationId?: string;
    readonly displayName?: string;
    readonly localName?: string | null;
    readonly coordinates?: { lat: number; lng: number } | null;
    readonly provenance?: readonly { readonly sourceId: string; readonly observedAt: Date | null }[];
    readonly freshness?: { readonly status: string; readonly evaluatedAt: Date | null };
  } = {},
): Record<string, unknown> {
  return {
    locationId: 'clp-place-001',
    kind: 'HOTEL',
    displayName: 'Golden View Hotel',
    localName: 'ရွှေမြင်ကွင်း ဟိုတယ်',
    coordinates: { lat: 16.87, lng: 96.19 },
    confidence: 0.92,
    provenance: [{ sourceId: 'fake-seed', observedAt: at(0) }],
    freshness: { status: 'CURRENT', evaluatedAt: at(0) },
    ...overrides,
  };
}

describe('P3-03 输入契约（隐私红线先于 schema 剥除、不安全 URL、信封校验）', () => {
  it.each([null, undefined, 'destination', 42, [], {}])('垃圾输入 %s → 拒绝且不抛异常', (input) => {
    const parsed = parseGetToDestinationInput(input);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.issues.length).toBeGreaterThan(0);
  });

  it('隐私红线字段拒绝而非剥除：候选/信封/证据里藏 passportNumber、api_key 都不行', () => {
    // 红线键藏在候选对象里（schema 未声明该键 —— 若先剥除就会静默通过，必须先扫描拒绝）。
    const inCandidate = parseGetToDestinationInput({
      preferredLanguage: 'en',
      resolveResult: {
        ok: true,
        value: { status: 'MATCH', candidate: { ...candidateOf(), passportNumber: 'X1234567' } },
      },
      evidence: [placeEvidence()],
    });
    expect(inCandidate.ok).toBe(false);
    if (!inCandidate.ok) expect(inCandidate.issues.join('；')).toContain('passport');

    const inEnvelope = parseGetToDestinationInput({
      preferredLanguage: 'en',
      resolveResult: { ok: true, value: { status: 'MATCH', candidate: candidateOf() }, api_key: 'secret' },
      evidence: [placeEvidence()],
    });
    expect(inEnvelope.ok).toBe(false);
    if (!inEnvelope.ok) expect(inEnvelope.issues.join('；')).toContain('api');

    const inEvidence = parseGetToDestinationInput(
      destinationInput({ ok: true, value: { status: 'NO_MATCH' } }, {
        evidence: [{ ...placeEvidence(), otp: '123456' } as unknown as EvidenceRef],
      }),
    );
    expect(inEvidence.ok).toBe(false);
    if (!inEvidence.ok) expect(inEvidence.issues.join('；')).toContain('otp');
  });

  it('证据出处为绝对 URI 时只允许 http/https：javascript: / data: 拒绝；非 URI 提供方引用与 https 放行', () => {
    const javascript = parseGetToDestinationInput(
      destinationInput({ ok: true, value: { status: 'NO_MATCH' } }, {
        evidence: [{ ...placeEvidence(), sourceRef: 'javascript:alert(1)' }],
      }),
    );
    expect(javascript.ok).toBe(false);
    if (!javascript.ok) expect(javascript.issues.join('；')).toContain('http');

    const dataUri = parseGetToDestinationInput(
      destinationInput({ ok: true, value: { status: 'NO_MATCH' } }, {
        evidence: [{ ...placeEvidence(), sourceRef: 'data:text/html;base64,PGI+' }],
      }),
    );
    expect(dataUri.ok).toBe(false);

    const plainRef = parseGetToDestinationInput(
      destinationInput({ ok: true, value: { status: 'NO_MATCH' } }, {
        evidence: [{ ...placeEvidence(), sourceRef: 'fake-seed/clp-place-001' }],
      }),
    );
    expect(plainRef.ok).toBe(true);

    const httpsRef = parseGetToDestinationInput(destinationInput({ ok: true, value: { status: 'NO_MATCH' } }));
    expect(httpsRef.ok).toBe(true);
  });

  it('不支持的目标语言 → 拒绝（不支持的语言不得静默降级）', () => {
    const parsed = parseGetToDestinationInput(
      destinationInput({ ok: true, value: { status: 'NO_MATCH' } }, { preferredLanguage: 'fr' as 'en' }),
    );
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.issues.join('；')).toContain('zh-CN | en');
  });

  it('归一化信封结构校验：缺 value / 未知失败码 / AMBIGUOUS 空候选 / MATCH 缺候选 / 坐标越界 一律确定性拒绝', () => {
    const missingValue = parseGetToDestinationInput(destinationInput({ ok: true }));
    expect(missingValue.ok).toBe(false);

    const unknownCode = parseGetToDestinationInput(destinationInput({ ok: false, error: { code: 'EXPLODED' } }));
    expect(unknownCode.ok).toBe(false);
    if (!unknownCode.ok) expect(unknownCode.issues.join('；')).toContain('UNAVAILABLE | TIMEOUT');

    const emptyAmbiguous = parseGetToDestinationInput(
      destinationInput({ ok: true, value: { status: 'AMBIGUOUS', candidates: [] } }),
    );
    expect(emptyAmbiguous.ok).toBe(false);
    if (!emptyAmbiguous.ok) expect(emptyAmbiguous.issues.join('；')).toContain('至少 1 项');

    const matchWithoutCandidate = parseGetToDestinationInput(
      destinationInput({ ok: true, value: { status: 'MATCH' } }),
    );
    expect(matchWithoutCandidate.ok).toBe(false);

    const coordinateOutOfRange = parseGetToDestinationInput(
      destinationInput({
        ok: true,
        value: { status: 'MATCH', candidate: candidateOf({ coordinates: { lat: 123, lng: 0 } }) },
      }),
    );
    expect(coordinateOutOfRange.ok).toBe(false);
    if (!coordinateOutOfRange.ok) expect(coordinateOutOfRange.issues.join('；')).toContain('-90');
  });
});

describe('P3-03 解析映射（FakeCityLocationService 打契约：exact / ambiguous / no match / stale）', () => {
  it('唯一命中 → EXACT_ONE + SHOW_ADDRESS_AND_MAP，目的地视图透传 provider 字段', async () => {
    const fake = newFake();
    const envelope = await resolveEnvelope(fake, 'golden view');
    const assembled = assembleGetToDestinationStep(destinationInput(envelope), { now: NOW });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;

    const result = assembled.value;
    expect(result.packId).toBe('first-72-hours');
    expect(result.stepId).toBe('GET_TO_DESTINATION');
    expect(result.resolution).toBe('EXACT_ONE');
    expect(result.resolutionMessageKey).toBe('first72.destination.resolve.exact_one');
    expect(result.routing).toBe('SHOW_ADDRESS_AND_MAP');
    expect(result.resolveFailure).toBeNull();
    expect(result.disambiguation).toBeNull();

    const destination = result.destination;
    expect(destination).not.toBeNull();
    expect(destination?.locationRef).toEqual({
      provider: 'city-location',
      id: 'clp-place-001',
      label: 'Golden View Hotel',
    });
    // 多语字段原样透传 provider 的数据（不是代码内译文）。
    expect(destination?.displayName).toBe('Golden View Hotel');
    expect(destination?.localName).toBe('ရွှေမြင်ကွင်း ဟိုတယ်');
    expect(destination?.coordinates).toEqual({ lat: 16.87, lng: 96.19 });
    expect(destination?.confidence).toBe(0.92);
    const entries = destination?.entries ?? [];
    expect(entries).toEqual([
      { entryKey: GET_TO_DESTINATION_PLACE_NAME_ENTRY_KEY, kind: 'PLACE_NAME', value: 'Golden View Hotel' },
      { entryKey: GET_TO_DESTINATION_LOCAL_NAME_ENTRY_KEY, kind: 'LOCAL_NAME', value: 'ရွှေမြင်ကွင်း ဟိုတယ်' },
    ]);
  });

  it('多候选 → 确定性 AMBIGUOUS + ASK_DISAMBIGUATE，消歧选项按 provider 顺序稳定编号，不自动选中', async () => {
    const fake = newFake(
      goldenViewSeed(),
      {
        locationId: 'clp-place-002',
        kind: 'HOTEL',
        displayName: 'Riverside Hotel',
        localName: null,
        aliases: ['riverside'],
        freshness: { status: 'CURRENT', evaluatedAt: at(0) },
      },
    );
    const envelope = await resolveEnvelope(fake, 'hotel');
    const assembled = assembleGetToDestinationStep(destinationInput(envelope), { now: NOW });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;

    const result = assembled.value;
    expect(result.resolution).toBe('AMBIGUOUS');
    expect(result.routing).toBe('ASK_DISAMBIGUATE');
    expect(result.destination).toBeNull();
    expect(result.disambiguation?.options.map((option) => option.optionKey)).toEqual([
      'first72.destination.resolve.option.1',
      'first72.destination.resolve.option.2',
    ]);
    expect(result.disambiguation?.options.map((option) => option.candidate.locationRef.id)).toEqual([
      'clp-place-001',
      'clp-place-002',
    ]);
    // 单候选主张必须失败：歧义不得被自动消解。
    expect(result.claims.ok).toBe(false);
    expect(result.claims.failingClaimIds).toContain('first72.destination.single-candidate');
    // 没有任何卡拿到猜测的目的地数据（任务仍可续做：MARK_COMPLETE 已绑）。
    expect(result.cards.map((bound) => bound.status)).toEqual(['PLACEHOLDER', 'PLACEHOLDER', 'PLACEHOLDER', 'BOUND']);
    expect(result.cards[0]?.unfilledSlots).toEqual(['first72.destination/place']);
    expect(result.cards[1]?.unfilledSlots).toEqual(['first72.destination/local-address-text']);
    expect(result.cards[2]?.unfilledSlots).toEqual(['first72.destination/address-text']);
  });

  it('零命中 → NO_MATCH + OFFER_MANUAL_SEARCH（显式无匹配，不是错误）', async () => {
    const fake = newFake();
    const envelope = await resolveEnvelope(fake, 'definitely not seeded anywhere xyz');
    const assembled = assembleGetToDestinationStep(destinationInput(envelope), { now: NOW });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    expect(assembled.value.resolution).toBe('NO_MATCH');
    expect(assembled.value.routing).toBe('OFFER_MANUAL_SEARCH');
    expect(assembled.value.destination).toBeNull();
    expect(assembled.value.disambiguation).toBeNull();
    expect(assembled.value.resolveFailure).toBeNull();
  });

  it('provider 判定陈旧/来源不足 → STALE + REFRESH_EVIDENCE，失败码保留且不得当当前目的地', async () => {
    const fake = newFake({ ...goldenViewSeed(), freshness: { status: 'STALE', evaluatedAt: at(40) } });
    const envelope = await resolveEnvelope(fake, 'golden view');
    const assembled = assembleGetToDestinationStep(destinationInput(envelope), { now: NOW });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    expect(assembled.value.resolution).toBe('STALE');
    expect(assembled.value.routing).toBe('REFRESH_EVIDENCE');
    expect(assembled.value.destination).toBeNull();
    expect(assembled.value.resolveFailure).toEqual({
      code: 'STALE_OR_INSUFFICIENT',
      messageKey: 'first72.destination.resolve.stale',
    });
  });

  it('消费方本地新鲜度策略复核：ok 信封里 MATCH 候选无观测时刻/无来源/状态非 CURRENT → 一律 STALE（陈旧事实不得标 current）', () => {
    const cases: readonly (readonly [string, Record<string, unknown>])[] = [
      ['freshness 未报告', candidateOf({ freshness: { status: 'CURRENT', evaluatedAt: null } })],
      ['freshness 状态 AGING', candidateOf({ freshness: { status: 'AGING', evaluatedAt: at(0) } })],
      ['freshness 状态 UNKNOWN', candidateOf({ freshness: { status: 'UNKNOWN', evaluatedAt: at(0) } })],
      ['无来源', candidateOf({ provenance: [] })],
    ];
    for (const [reason, candidate] of cases) {
      const mapped = mapCityLocationResolveResult({ ok: true, value: { status: 'MATCH', candidate } });
      expect(mapped.ok, reason).toBe(true);
      if (mapped.ok) {
        expect(mapped.value.resolution, reason).toBe('STALE');
        expect(mapped.value.candidate === null, reason).toBe(false);
      }
    }
  });

  it('provider 不可用（TIMEOUT 注入）→ PROVIDER_UNAVAILABLE + ASK_HUMAN，步骤仍可续做', async () => {
    const fake = newFake();
    fake.failNext('resolve', 'TIMEOUT');
    const envelope = await resolveEnvelope(fake, 'golden view');
    const assembled = assembleGetToDestinationStep(destinationInput(envelope), { now: NOW });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    const result = assembled.value;
    expect(result.resolution).toBe('PROVIDER_UNAVAILABLE');
    expect(result.routing).toBe('ASK_HUMAN');
    expect(result.resolveFailure?.code).toBe('TIMEOUT');
    expect(result.destination).toBeNull();
    expect(result.cards.map((bound) => bound.status)).toEqual(['PLACEHOLDER', 'PLACEHOLDER', 'PLACEHOLDER', 'BOUND']);
  });

  it('归一化失败码 → 冻结解析词表的确定性映射（NOT_FOUND→NO_MATCH、AMBIGUOUS→AMBIGUOUS、其余→PROVIDER_UNAVAILABLE）', () => {
    const cases: readonly (readonly [string, string])[] = [
      ['NOT_FOUND', 'NO_MATCH'],
      ['STALE_OR_INSUFFICIENT', 'STALE'],
      ['AMBIGUOUS', 'AMBIGUOUS'],
      ['UNAVAILABLE', 'PROVIDER_UNAVAILABLE'],
      ['TIMEOUT', 'PROVIDER_UNAVAILABLE'],
      ['RATE_LIMITED', 'PROVIDER_UNAVAILABLE'],
      ['INVALID_REQUEST', 'PROVIDER_UNAVAILABLE'],
      ['CONTRACT_MISMATCH', 'PROVIDER_UNAVAILABLE'],
      ['INTEGRITY_FAILURE', 'PROVIDER_UNAVAILABLE'],
    ];
    for (const [code, resolution] of cases) {
      const mapped = mapCityLocationResolveResult({ ok: false, error: { code } });
      expect(mapped.ok, code).toBe(true);
      if (mapped.ok) {
        expect(mapped.value.resolution, code).toBe(resolution);
        expect(mapped.value.failureCode, code).toBe(code);
      }
    }
  });

  it('AMBIGUOUS 候选 locationId 重复 → 确定性拒绝（完整性存疑，不猜）', () => {
    const mapped = mapCityLocationResolveResult({
      ok: true,
      value: {
        status: 'AMBIGUOUS',
        candidates: [candidateOf(), candidateOf({ displayName: 'Another One', localName: null })],
      },
    });
    expect(mapped.ok).toBe(false);
    if (!mapped.ok) expect(mapped.issues.join('；')).toContain('clp-place-001');
  });

  it('AMBIGUOUS 错误码（provider 声称歧义但无候选清单）→ AMBIGUOUS，要求澄清而非猜', () => {
    const mapped = mapCityLocationResolveResult({ ok: false, error: { code: 'AMBIGUOUS' } });
    expect(mapped.ok).toBe(true);
    if (mapped.ok) {
      expect(mapped.value.resolution).toBe('AMBIGUOUS');
      expect(mapped.value.candidates).toEqual([]);
    }
  });
});

describe('P3-03 多语言地址展示与动作卡填充（OPEN_MAP / COPY / TRANSLATE / MARK_COMPLETE）', () => {
  it('当地语地址动作：COPY ← localName 原样透传，TRANSLATE ← localName + 用户语言（意图，执行归 YISHU）', async () => {
    const fake = newFake();
    const envelope = await resolveEnvelope(fake, 'golden view');
    const assembled = assembleGetToDestinationStep(destinationInput(envelope), { now: NOW });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;

    const cards = assembled.value.cards;
    expect(cards.map((bound) => bound.card.action.kind)).toEqual(['OPEN_MAP', 'COPY', 'TRANSLATE', 'MARK_COMPLETE']);
    expect(cards.every((bound) => bound.status === 'BOUND')).toBe(true);
    expect(cards.every((bound) => bound.unfilledSlots.length === 0)).toBe(true);

    const openMap = cards[0];
    const copy = cards[1];
    const translate = cards[2];
    if (openMap === undefined || copy === undefined || translate === undefined) throw new Error('卡片缺失');
    // OPEN_MAP ← LocationRef（provider + 稳定 id + provider 展示名 label）。
    expect(openMap.card.action).toEqual({
      kind: 'OPEN_MAP',
      location: { provider: 'city-location', id: 'clp-place-001', label: 'Golden View Hotel' },
    });
    // COPY ← 当地语地址：逐字节等于 provider 的 localName（不本地翻译）。
    expect(copy.card.action).toEqual({ kind: 'COPY', text: 'ရွှေမြင်ကွင်း ဟိုတယ်' });
    // TRANSLATE ← 地址文本 + 用户语言：只表达意图，平台不调模型。
    expect(translate.card.action).toEqual({
      kind: 'TRANSLATE',
      sourceText: 'ရွှေမြင်ကွင်း ဟိုတယ်',
      targetLanguage: 'en',
    });
    expect(translate.card.warnings.map((warning) => warning.code)).toContain('EXTERNAL_EXECUTION_REQUIRED');
    expect(cards[3]?.card.action).toEqual({ kind: 'MARK_COMPLETE', stepId: 'GET_TO_DESTINATION' });
  });

  it('无当地语名称 → COPY 保持 PLACEHOLDER 并列出槽位；TRANSLATE 回退用 displayName；步骤仍可续做', async () => {
    const fake = newFake({ ...goldenViewSeed(), localName: null });
    const envelope = await resolveEnvelope(fake, 'golden view');
    const assembled = assembleGetToDestinationStep(destinationInput(envelope), { now: NOW });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;

    const cards = assembled.value.cards;
    expect(cards.map((bound) => bound.status)).toEqual(['BOUND', 'PLACEHOLDER', 'BOUND', 'BOUND']);
    expect(cards[1]?.unfilledSlots).toEqual(['first72.destination/local-address-text']);
    expect(cards[2]?.card.action).toEqual({
      kind: 'TRANSLATE',
      sourceText: 'Golden View Hotel',
      targetLanguage: 'en',
    });
  });

  it('用户语言 zh-CN → TRANSLATE 的 targetLanguage 跟随输入（不内嵌语言）', async () => {
    const fake = newFake();
    const envelope = await resolveEnvelope(fake, 'golden view');
    const assembled = assembleGetToDestinationStep(destinationInput(envelope, { preferredLanguage: 'zh-CN' }), {
      now: NOW,
    });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    const translate = assembled.value.cards[2];
    expect(translate?.card.action).toMatchObject({ kind: 'TRANSLATE', targetLanguage: 'zh-CN' });
  });

  it('坐标缺失不编造：EXACT_ONE 照常成立，coordinates 为 null，OPEN_MAP 仍用 LocationRef 交接', async () => {
    const fake = newFake({ ...goldenViewSeed(), coordinates: undefined });
    const envelope = await resolveEnvelope(fake, 'golden view');
    const assembled = assembleGetToDestinationStep(destinationInput(envelope), { now: NOW });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    expect(assembled.value.resolution).toBe('EXACT_ONE');
    expect(assembled.value.destination?.coordinates).toBeNull();
    expect(assembled.value.cards[0]?.status).toBe('BOUND');
  });

  it('证据新鲜度：无证据 → UNGROUNDED；>30 天 → STALE；observedAt=null → UNKNOWN_FRESHNESS；均不得当当前建议', async () => {
    const fake = newFake();
    const envelope = await resolveEnvelope(fake, 'golden view');

    const ungrounded = assembleGetToDestinationStep(destinationInput(envelope, { evidence: [] }), { now: NOW });
    expect(ungrounded.ok).toBe(true);
    if (ungrounded.ok) {
      expect(ungrounded.value.evidence.state).toBe('UNGROUNDED');
      expect(ungrounded.value.evidence.messageKey).toBe('first72.destination.evidence.state.ungrounded');
      expect(ungrounded.value.evidence.presentable).toBe(false);
      expect(ungrounded.value.evidence.blockingRequirementIds).toEqual([FIRST72_DESTINATION_PLACE_REQUIREMENT.id]);
      expect(ungrounded.value.cards.every((bound) => !first72CardIsPresentableAsCurrent(bound, NOW))).toBe(true);
      // 要求粒度的可寻址主张必须失败：无证据的目的地不得被说成已核实。
      expect(ungrounded.value.claims.failingClaimIds).toContain('first72.destination.addressable');
    }

    const stale = assembleGetToDestinationStep(
      destinationInput(envelope, { evidence: [placeEvidence({ observedAt: at(31) })] }),
      { now: NOW },
    );
    expect(stale.ok).toBe(true);
    if (stale.ok) {
      expect(stale.value.evidence.state).toBe('STALE');
      expect(stale.value.evidence.presentable).toBe(false);
      expect(stale.value.claims.failingClaimIds).toContain('first72.destination.addressable');
    }

    const unknown = assembleGetToDestinationStep(
      destinationInput(envelope, { evidence: [placeEvidence({ observedAt: null })] }),
      { now: NOW },
    );
    expect(unknown.ok).toBe(true);
    if (unknown.ok) {
      expect(unknown.value.evidence.state).toBe('UNKNOWN_FRESHNESS');
      expect(unknown.value.evidence.messageKey).toBe('first72.destination.evidence.state.unknown_freshness');
      expect(unknown.value.evidence.presentable).toBe(false);
    }

    const placeholder = assembleGetToDestinationStep(
      destinationInput(envelope, { evidence: [placeholderEvidenceRef(FIRST72_DESTINATION_PLACE_REQUIREMENT)] }),
      { now: NOW },
    );
    expect(placeholder.ok).toBe(true);
    if (placeholder.ok) expect(placeholder.value.evidence.presentable).toBe(false);
  });

  it('新鲜度边界：恰好 30 天仍算 CURRENT；新鲜证据 + EXACT_ONE → 全部卡可当当前建议', async () => {
    const fake = newFake();
    const envelope = await resolveEnvelope(fake, 'golden view');
    const boundary = assembleGetToDestinationStep(
      destinationInput(envelope, { evidence: [placeEvidence({ observedAt: at(30) })] }),
      { now: NOW },
    );
    expect(boundary.ok).toBe(true);
    if (!boundary.ok) return;
    expect(boundary.value.evidence.state).toBe('CURRENT');
    expect(boundary.value.evidence.presentable).toBe(true);
    expect(boundary.value.cards.map((bound) => first72CardIsPresentableAsCurrent(bound, NOW))).toEqual([
      true,
      true,
      true,
      true,
    ]);
  });

  it('assembleGetToDestinationEvidenceView 与步骤装配一致（同一判定入口）', async () => {
    const fake = newFake();
    const envelope = await resolveEnvelope(fake, 'golden view');
    const direct = assembleGetToDestinationEvidenceView({
      evidence: [placeEvidence({ observedAt: at(31) })],
      now: NOW,
    });
    expect(direct.state).toBe('STALE');
    const assembled = assembleGetToDestinationStep(
      destinationInput(envelope, { evidence: [placeEvidence({ observedAt: at(31) })] }),
      { now: NOW },
    );
    expect(assembled.ok).toBe(true);
    if (assembled.ok) expect(assembled.value.evidence).toEqual(direct);
  });
});

describe('P3-03 步骤总装（路由接线 + 主张复用 + 确定性）', () => {
  it('路由走既有 GET_TO_DESTINATION 决策表：五种解析取值 → 对应动作，词表外落兜底', () => {
    const cases: readonly (readonly [string, string])[] = [
      ['EXACT_ONE', 'SHOW_ADDRESS_AND_MAP'],
      ['AMBIGUOUS', 'ASK_DISAMBIGUATE'],
      ['NO_MATCH', 'OFFER_MANUAL_SEARCH'],
      ['STALE', 'REFRESH_EVIDENCE'],
      ['PROVIDER_UNAVAILABLE', 'ASK_HUMAN'],
    ];
    for (const [resolution, action] of cases) {
      const facts = first72DestinationRoutingFacts({ resolution });
      expect(FIRST72_DESTINATION_ROUTING_TABLE.evaluate(facts).action, resolution).toBe(action);
    }
    const fallback = first72DestinationRoutingFacts({ resolution: 'SOMEHOW_MATCHED' });
    expect(fallback['resolution']).toBeUndefined();
    expect(FIRST72_DESTINATION_ROUTING_TABLE.evaluate(fallback).action).toBe('ASK_HUMAN');
  });

  it('干净输入（EXACT_ONE + 新鲜证据）→ 全部主张通过，卡模板按既有 payloadSlotId 填充', async () => {
    const fake = newFake();
    const envelope = await resolveEnvelope(fake, 'golden view');
    const assembled = assembleGetToDestinationStep(destinationInput(envelope), { now: NOW });
    expect(assembled.ok).toBe(true);
    if (!assembled.ok) return;
    expect(assembled.value.claims.ok).toBe(true);
    expect(assembled.value.claims.failingClaimIds).toEqual([]);
    expect(assembled.value.cards.map((bound) => bound.templateId)).toEqual(
      FIRST72_STEP_CARD_TEMPLATES.GET_TO_DESTINATION.map((template) => template.id),
    );
    const slots = FIRST72_STEP_CARD_TEMPLATES.GET_TO_DESTINATION.map((template) => template.payloadSlotId);
    expect(slots).toEqual([
      'first72.destination/place',
      'first72.destination/local-address-text',
      'first72.destination/address-text',
      null,
    ]);
    expect(assembled.value.cards[0]?.card.action).toMatchObject({ kind: 'OPEN_MAP' });
    expect(assembled.value.cards[1]?.card.action).toMatchObject({ kind: 'COPY' });
    expect(assembled.value.cards[2]?.card.action).toMatchObject({ kind: 'TRANSLATE' });
  });

  it('同一解析结果 + 同一 now → 两次装配全等（correlationId 等传输层字段被剥除）', async () => {
    const fake = newFake();
    const left = assembleGetToDestinationStep(destinationInput(await resolveEnvelope(fake, 'golden view')), {
      now: NOW,
    });
    const right = assembleGetToDestinationStep(destinationInput(await resolveEnvelope(fake, 'golden view')), {
      now: NOW,
    });
    expect(left).toEqual(right);
  });
});
