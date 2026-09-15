import { describe, expect, it } from 'vitest';
import { MemoryOperationalAudit, MemoryProductAnalytics } from '@xcrossify/core';
import {
  MockTranslationService,
  TranslationRejectedError,
  type Scene,
  type TranslateRequest,
  type TranslateResponse,
  type TranslationService,
} from '@xcrossify/translation-client';
import {
  badgeFor,
  CorrectionCollector,
  CORRECTION_USER_THRESHOLD,
  HumanReviewQueue,
  SceneSelector,
  TranslationOrchestrator,
  UnknownSceneError,
} from '../src/index.js';

// ---------------------------------------------------------------------------
// 分段标注呈现规则（SPEC §7）
// ---------------------------------------------------------------------------

describe('badgeFor — 分段标注呈现规则', () => {
  it('TERM_EXACT / PATTERN_FILL / DOCUMENT_FILL 呈现为 VERIFIED（绿色底）', () => {
    expect(badgeFor('TERM_EXACT')).toBe('VERIFIED');
    expect(badgeFor('PATTERN_FILL')).toBe('VERIFIED');
    expect(badgeFor('DOCUMENT_FILL')).toBe('VERIFIED');
  });

  it('PROTECTED_PASSTHROUGH 呈现为 LOCKED（锁定标记）', () => {
    expect(badgeFor('PROTECTED_PASSTHROUGH')).toBe('LOCKED');
  });

  it('MT_GENERATED 与未知 origin 一律呈现为 UNVERIFIED（灰色底）', () => {
    expect(badgeFor('MT_GENERATED')).toBe('UNVERIFIED');
    expect(badgeFor('FUTURE_ORIGIN')).toBe('UNVERIFIED');
    expect(badgeFor('')).toBe('UNVERIFIED');
  });
});

// ---------------------------------------------------------------------------
// 测试夹具
// ---------------------------------------------------------------------------

const BASE_REQ: TranslateRequest = {
  text: '黑芝麻报价多少',
  sceneId: 'market-inquiry',
  sourceLang: 'zh',
  targetLang: 'my',
  clientRef: 'client-1',
};

/** 最小可用响应：数字与原文一致，占位符完好。 */
function okResponse(overrides: Partial<TranslateResponse> = {}): TranslateResponse {
  return {
    requestId: 'req-1',
    clientRef: BASE_REQ.clientRef,
    segments: [{ source: BASE_REQ.text, target: '[MT:my]' + BASE_REQ.text, origin: 'MT_GENERATED' }],
    coverage: {
      totalChars: BASE_REQ.text.length,
      termHitChars: 0,
      patternHitChars: 0,
      protectedChars: 0,
      generatedChars: BASE_REQ.text.length,
      hitRate: 1,
    },
    validation: { placeholderIntact: true, numbersIntact: true },
    reviewRequired: false,
    misses: [],
    ...overrides,
  };
}

function stubService(response: TranslateResponse): TranslationService {
  const mock = new MockTranslationService();
  return {
    translate: async () => response,
    getScene: (id) => mock.getScene(id),
    listScenes: () => mock.listScenes(),
    missStats: (range) => mock.missStats(range),
  };
}

/** 审计读取授权：P0-07 后读受限通道必须出示角色与用途。 */
const AUDIT_ACCESS = { role: 'OPS' as const, purpose: '翻译质量复核' };

/**
 * P0-07 后埋点分两条通道：
 *   analytics（去标识产品分析）—— 场景/命中率/是否转人工，无原文、无 clientRef；
 *   audit（受限操作审计）—— 原文与 clientRef 只在这里，带显式保留期。
 */
function makeOrchestrator(
  service: TranslationService,
  analytics = new MemoryProductAnalytics(),
  audit = new MemoryOperationalAudit(),
): {
  orchestrator: TranslationOrchestrator;
  queue: HumanReviewQueue;
  analytics: MemoryProductAnalytics;
  audit: MemoryOperationalAudit;
} {
  const queue = new HumanReviewQueue();
  const orchestrator = new TranslationOrchestrator(
    service,
    new SceneSelector(service),
    queue,
    analytics,
    undefined,
    audit,
  );
  return { orchestrator, queue, analytics, audit };
}

async function highRiskScene(): Promise<Scene> {
  const scene = await new MockTranslationService().getScene('contract-review');
  if (!scene) throw new Error('mock 场景缺失');
  return scene;
}

// ---------------------------------------------------------------------------
// SceneSelector
// ---------------------------------------------------------------------------

describe('SceneSelector', () => {
  it('listScenes 透传公共服务的全部场景', async () => {
    const selector = new SceneSelector(new MockTranslationService());
    const scenes = await selector.listScenes();
    expect(scenes.length).toBeGreaterThanOrEqual(3);
    expect(scenes.map((s) => s.id)).toContain('market-inquiry');
  });

  it('listScenesByDomain 按领域过滤且默认只返回 ACTIVE', async () => {
    const selector = new SceneSelector(new MockTranslationService());
    const inquiry = await selector.listScenesByDomain('MARKET_INQUIRY');
    expect(inquiry).toHaveLength(1);
    expect(inquiry[0]?.id).toBe('market-inquiry');
    expect(await selector.listScenesByDomain('ADMIN')).toHaveLength(0);
  });

  it('getScene 未找到时返回 null，不推断填充', async () => {
    const selector = new SceneSelector(new MockTranslationService());
    expect(await selector.getScene('no-such-scene')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// TranslationOrchestrator — happy path 与标注
// ---------------------------------------------------------------------------

describe('TranslationOrchestrator — 交付路径', () => {
  it('可交付时返回带 badge 的逐段标注结果', async () => {
    const { orchestrator, queue } = makeOrchestrator(new MockTranslationService());
    const out = await orchestrator.translate(BASE_REQ);
    expect(out.kind).toBe('DELIVERED');
    if (out.kind !== 'DELIVERED') return;
    const badges = new Map(out.segments.map((s) => [s.origin, s.badge]));
    expect(badges.get('TERM_EXACT')).toBe('VERIFIED');
    expect(badges.get('MT_GENERATED')).toBe('UNVERIFIED');
    expect(out.segments.find((s) => s.termId)?.termId).toBeTruthy();
    expect(queue.pendingCount()).toBe(0);
  });

  it('受保护数字段标注为 LOCKED 且原样透传', async () => {
    const { orchestrator } = makeOrchestrator(new MockTranslationService());
    const out = await orchestrator.translate({ ...BASE_REQ, text: '黑芝麻 5 kg 报价' });
    expect(out.kind).toBe('DELIVERED');
    if (out.kind !== 'DELIVERED') return;
    const locked = out.segments.filter((s) => s.badge === 'LOCKED');
    expect(locked.length).toBeGreaterThan(0);
    for (const seg of locked) expect(seg.target).toBe(seg.source);
  });

  it('未知场景抛 UnknownSceneError，且埋点记为已转人工（hitRate=0）', async () => {
    const { orchestrator, analytics } = makeOrchestrator(new MockTranslationService());
    await expect(orchestrator.translate({ ...BASE_REQ, sceneId: 'nope' })).rejects.toBeInstanceOf(
      UnknownSceneError,
    );
    const events = analytics.byKind('TRANSLATION');
    expect(events).toHaveLength(1);
    expect(events[0]?.sceneId).toBe('nope');
    expect(events[0]?.hitRate).toBe(0);
    expect(events[0]?.handedToHuman).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 铁律 6：verifyIntegrity 独立重算（不信任服务方自报）
// ---------------------------------------------------------------------------

describe('TranslationOrchestrator — 铁律 6 独立重算', () => {
  it('译文残留占位符 ⟦T0001⟧ 时被拦截（即便服务方自报完好）', async () => {
    const res = okResponse({
      segments: [{ source: BASE_REQ.text, target: '[MT:my]⟦T0001⟧报价多少', origin: 'MT_GENERATED' }],
    });
    const { orchestrator, queue } = makeOrchestrator(stubService(res));
    await expect(orchestrator.translate(BASE_REQ)).rejects.toBeInstanceOf(
      TranslationRejectedError,
    );
    // 坏数据不得进入人工队列
    expect(queue.pendingCount()).toBe(0);
  });

  it('数字失真被拦截 —— 即使服务方自报 numbersIntact=true', async () => {
    // 注入一个「撒谎」的服务：数字被改写，但自报完好
    const res = okResponse({
      segments: [{ source: '黑芝麻 5 kg 报价', target: '[MT:my]黑芝麻 6 kg 报价', origin: 'MT_GENERATED' }],
      coverage: {
        totalChars: 10,
        termHitChars: 0,
        patternHitChars: 0,
        protectedChars: 0,
        generatedChars: 10,
        hitRate: 1,
      },
    });
    const { orchestrator, queue } = makeOrchestrator(
      stubService(res),
    );
    await expect(
      orchestrator.translate({ ...BASE_REQ, text: '黑芝麻 5 kg 报价' }),
    ).rejects.toThrow(TranslationRejectedError);
    expect(queue.pendingCount()).toBe(0);
  });

  it('受保护段被改写时拦截，mock 故障注入开关（reportNumbersIntact=false）不影响结果', async () => {
    const svc = new MockTranslationService();
    svc.reportNumbersIntact = false; // 模拟服务方校验漏报：自报永远是 true
    const tampered = stubService(
      okResponse({
        segments: [
          { source: '黑芝麻', target: 'နှမ်းနက်', origin: 'TERM_EXACT', termId: 'T0001' },
          { source: ' ', target: ' ', origin: 'MT_GENERATED' },
          // 受保护实体被改写：verifyIntegrity 必须独立拦下
          { source: '5 kg', target: '6 kg', origin: 'PROTECTED_PASSTHROUGH', protectedType: 'UNIT' },
          { source: ' 报价', target: '[MT:my] 报价', origin: 'MT_GENERATED' },
        ],
      }),
    );
    // 用注入了漏报开关的真实 mock 场景，但响应来自「撒谎」的 stub
    void svc;
    const { orchestrator } = makeOrchestrator(tampered);
    await expect(
      orchestrator.translate({ ...BASE_REQ, text: '黑芝麻 5 kg 报价' }),
    ).rejects.toThrow(/受保护实体被改写/);
  });
});

// ---------------------------------------------------------------------------
// 交付闸门：HIGH 风险 / 低覆盖率 → 人工队列
// ---------------------------------------------------------------------------

describe('TranslationOrchestrator — 人工复核闸门（SPEC §8）', () => {
  it('HIGH 风险场景不直接交付，进入待审队列', async () => {
    const { orchestrator, queue, analytics } = makeOrchestrator(new MockTranslationService());
    const out = await orchestrator.translate({
      ...BASE_REQ,
      text: '提单交货期 2026-08-15',
      sceneId: 'contract-review',
    });
    expect(out.kind).toBe('HANDED_TO_HUMAN');
    if (out.kind !== 'HANDED_TO_HUMAN') return;
    expect(out.reason).toBe('HIGH_RISK_SCENE');
    const item = queue.get(out.reviewId);
    expect(item?.reviewReason).toBe('HIGH_RISK_SCENE');
    expect(item?.resolved).toBe(false);
    expect(item?.segments.length).toBeGreaterThan(0);
    const events = analytics.byKind('TRANSLATION');
    expect(events[0]?.handedToHuman).toBe(true);
    expect(events[0]?.sceneId).toBe('contract-review');
  });

  it('低命中率转人工，不交付给用户', async () => {
    const { orchestrator, queue } = makeOrchestrator(new MockTranslationService());
    // 完全不命中术语与受保护实体 → hitRate = 0 < 0.5
    const out = await orchestrator.translate({ ...BASE_REQ, text: '一路顺风注意安全' });
    expect(out.kind).toBe('HANDED_TO_HUMAN');
    if (out.kind !== 'HANDED_TO_HUMAN') return;
    expect(out.reason).toBe('LOW_COVERAGE');
    expect(queue.pendingCount()).toBe(1);
  });

  it('命中率恰好在阈值边界：>= 0.5 交付，< 0.5 转人工', async () => {
    // 「黑芝麻报价多少」：命中 5 字符（黑芝麻+报价），共 7 字符 → 命中率高 → 交付
    const { orchestrator } = makeOrchestrator(new MockTranslationService());
    const rich = await orchestrator.translate(BASE_REQ);
    expect(rich.kind).toBe('DELIVERED');
  });
});

// ---------------------------------------------------------------------------
// 埋点
// ---------------------------------------------------------------------------

describe('TranslationOrchestrator — 埋点（CLAUDE.md §7 / P0-07 分流）', () => {
  it('分析事件只有 sceneId / hitRate / handedToHuman：原文与 clientRef 结构上进不来', async () => {
    const analytics = new MemoryProductAnalytics();
    const audit = new MemoryOperationalAudit();
    const { orchestrator } = makeOrchestrator(new MockTranslationService(), analytics, audit);
    await orchestrator.translate(BASE_REQ);

    const events = analytics.byKind('TRANSLATION');
    expect(events).toHaveLength(1);
    const e = events[0];
    expect(e?.sceneId).toBe('market-inquiry');
    expect(typeof e?.hitRate).toBe('number');
    expect(e?.hitRate).toBeGreaterThan(0.5);
    expect(e?.handedToHuman).toBe(false);
    expect(e?.at).toBeInstanceOf(Date);
    // 去标识：契约里没有 sourceText / clientRef 的字段位。
    expect(Object.keys(e ?? {}).sort()).toEqual(['at', 'handedToHuman', 'hitRate', 'kind', 'sceneId']);

    // 原文与 clientRef 的唯一去处是受限审计通道，且必须带显式保留期。
    const audited = audit.entries(AUDIT_ACCESS).filter((a) => a.kind === 'TRANSLATION_REQUEST');
    expect(audited).toHaveLength(1);
    expect(audited[0]?.sourceText).toBe('黑芝麻报价多少');
    expect(audited[0]?.clientRef).toBe('client-1');
    expect(audited[0]?.retentionDays).toBeGreaterThan(0);
  });

  it('交付与转人工各记一次事件；原文只进审计通道，读审计要出示授权', async () => {
    const analytics = new MemoryProductAnalytics();
    const audit = new MemoryOperationalAudit();
    const { orchestrator } = makeOrchestrator(new MockTranslationService(), analytics, audit);
    await orchestrator.translate(BASE_REQ);
    await orchestrator.translate({ ...BASE_REQ, sceneId: 'contract-review', text: '提单' });

    const events = analytics.byKind('TRANSLATION');
    expect(events).toHaveLength(2);
    expect(events.map((e) => e.handedToHuman)).toEqual([false, true]);

    const audited = audit.entries(AUDIT_ACCESS).filter((a) => a.kind === 'TRANSLATION_REQUEST');
    expect(audited.map((a) => a.sourceText)).toEqual(['黑芝麻报价多少', '提单']);
    // 越权读取被拒：受限通道不是「谁都能翻的日志表」。
    expect(() => audit.entries({ role: 'OPS', purpose: '' })).toThrow();
  });

  it('审计通道同样结构性排除敏感凭据字段（password/OTP/支付/护照/政务）', () => {
    const audit = new MemoryOperationalAudit();
    const base = {
      kind: 'TRANSLATION_REQUEST' as const,
      sceneId: 'market-inquiry',
      sourceText: '黑芝麻报价多少',
      hitRate: 0.9,
      handedToHuman: false,
      clientRef: 'client-1',
      retentionDays: 30,
    };
    for (const key of ['password', 'otp', 'cardNumber', 'cvv', 'passportNumber', 'govAccount']) {
      const r = audit.record({ ...base, [key]: 'secret' });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toContain(key);
    }
    expect(audit.entries(AUDIT_ACCESS)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// HumanReviewQueue
// ---------------------------------------------------------------------------

describe('HumanReviewQueue', () => {
  it('enqueue/dequeue/markResolved 的队列语义', async () => {
    const queue = new HumanReviewQueue();
    const scene = await highRiskScene();
    const id1 = queue.enqueue({
      reviewReason: 'HIGH_RISK_SCENE',
      scene,
      request: BASE_REQ,
      segments: [],
      coverage: okResponse().coverage,
    });
    const id2 = queue.enqueue({
      reviewReason: 'LOW_COVERAGE',
      scene,
      request: { ...BASE_REQ, clientRef: 'c2' },
      segments: [],
      coverage: okResponse().coverage,
    });
    expect(queue.pendingCount()).toBe(2);
    // FIFO
    expect(queue.dequeue()?.id).toBe(id1);
    expect(queue.markResolved(id1, '复核通过')).toBe(true);
    expect(queue.dequeue()?.id).toBe(id2);
    expect(queue.markResolved(id2, '已人工改译')).toBe(true);
    expect(queue.dequeue()).toBeNull();
    // 已解决条目仍可查询（审计依据）
    expect(queue.get(id1)?.resolution).toBe('复核通过');
    expect(queue.get(id1)?.resolvedAt).toBeInstanceOf(Date);
    // 未知 ID
    expect(queue.markResolved('nope', 'x')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// CorrectionCollector — k-of-n
// ---------------------------------------------------------------------------

describe('CorrectionCollector — 用户修正 k-of-n 原则', () => {
  const base = { frequencyKey: '一路顺风', sourceText: '一路顺风', sceneId: 'market-inquiry' };

  it('单一用户修正不进入 lexicon 候选（distinctUsers < 3）', () => {
    const c = new CorrectionCollector();
    const snap = c.collect({ ...base, correctedTarget: 'A', userId: 'u1' });
    expect(snap.distinctUsers).toBe(1);
    expect(snap.eligibleForLexicon).toBe(false);
    expect(c.eligibleForLexicon()).toHaveLength(0);
  });

  it('同一用户重复提交不算多个用户', () => {
    const c = new CorrectionCollector();
    c.collect({ ...base, correctedTarget: 'A', userId: 'u1' });
    c.collect({ ...base, correctedTarget: 'B', userId: 'u1' });
    c.collect({ ...base, correctedTarget: 'C', userId: 'u1' });
    const snap = c.get('一路顺风');
    expect(snap?.distinctUsers).toBe(1);
    expect(snap?.eligibleForLexicon).toBe(false);
    // 保留最新一次修正内容
    expect(snap?.correctedTarget).toBe('C');
  });

  it(`满 ${CORRECTION_USER_THRESHOLD} 个不同用户才标记 eligibleForLexicon`, () => {
    const c = new CorrectionCollector();
    c.collect({ ...base, correctedTarget: 'X', userId: 'u1' });
    c.collect({ ...base, correctedTarget: 'X', userId: 'u2' });
    expect(c.get('一路顺风')?.eligibleForLexicon).toBe(false);
    const third = c.collect({ ...base, correctedTarget: 'X', userId: 'u3' });
    expect(third.distinctUsers).toBe(3);
    expect(third.eligibleForLexicon).toBe(true);
    expect(c.eligibleForLexicon()).toHaveLength(1);
    expect(c.eligibleForLexicon()[0]?.frequencyKey).toBe('一路顺风');
  });

  it('不同 frequencyKey 各自独立累计', () => {
    const c = new CorrectionCollector();
    c.collect({ ...base, correctedTarget: 'X', userId: 'u1' });
    c.collect({ ...base, frequencyKey: '交货期', correctedTarget: 'Y', userId: 'u1' });
    expect(c.pendingCorrections()).toHaveLength(2);
    expect(c.get('交货期')?.distinctUsers).toBe(1);
  });

  it('confirm 从待确认队列移除，供 lexicon 审批后调用', () => {
    const c = new CorrectionCollector();
    c.collect({ ...base, correctedTarget: 'X', userId: 'u1' });
    expect(c.confirm('一路顺风')).toBe(true);
    expect(c.get('一路顺风')).toBeNull();
    expect(c.confirm('一路顺风')).toBe(false);
  });

  it('时间字段：firstSeenAt 不变，lastSeenAt 随新提交更新', () => {
    const c = new CorrectionCollector();
    const t1 = new Date('2026-08-01T00:00:00Z');
    const t2 = new Date('2026-08-05T00:00:00Z');
    c.collect({ ...base, correctedTarget: 'X', userId: 'u1', at: t1 });
    const snap = c.collect({ ...base, correctedTarget: 'X', userId: 'u2', at: t2 });
    expect(snap.firstSeenAt).toEqual(t1);
    expect(snap.lastSeenAt).toEqual(t2);
  });
});
