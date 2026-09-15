/**
 * P0-08 API Integration Test Harness — 经 app.fetch 的全链路集成测试。
 *
 * 覆盖 L3 P0-08「Tests first」清单：core routes 的 success + validation +
 * provider failure + NoRecord，全部经 `app.fetch(new Request(...))` 驱动，
 * 不经端口、不打真实网络。
 *
 * 组合完全可注入：createApp(compose(...))。每个 harness 拿到全新的
 * MemoryStore / Archive / 埋点 / Mock 公共服务 —— 用例间零状态泄漏；
 * 适配器 fake 从同一注入点替换，驱动 provider 失败路径。
 *
 * MM_TEST_DATABASE_URL 已配置时，追加一组走真实 PrismaStore 的用例；
 * 未配置时整套 skip（沿用 packages/core/tests 的既有门控模式）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { observeFresh } from '@xcrossify/core';
import { observerIdOf } from '@xcrossify/field-collect';
import type {
  TranslateRequest,
  TranslateResponse,
  TranslationService,
} from '@xcrossify/translation-client';
import { MockTranslationService } from '@xcrossify/translation-client';
import { compose, createApp, type Composition } from '../src/index.js';

// ---------------------------------------------------------------------------
// harness：可注入组合 + app.fetch 助手
// ---------------------------------------------------------------------------

function harness(overrides: Partial<Composition> = {}): { app: Hono; comp: Composition } {
  const comp: Composition = { ...compose({ NODE_ENV: 'test' }), ...overrides };
  return { app: createApp(comp), comp };
}

const BASE = 'http://api.test';

async function get(app: Hono, path: string): Promise<Response> {
  return app.fetch(new Request(`${BASE}${path}`));
}

async function postJson(app: Hono, path: string, body: unknown): Promise<Response> {
  return app.fetch(
    new Request(`${BASE}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}

// ---------------------------------------------------------------------------
// 种子数据：PRICE 主体 + 一张实地观察卡（走真实 Store/Archive 写入路径）
// ---------------------------------------------------------------------------

async function seedSesamePrice(comp: Composition): Promise<string> {
  const subject = await comp.store.ensureSubject({
    kind: 'PRICE_ITEM',
    canonical: 'price:sesame.black:yangon.bayinnaung:A',
    attrs: {
      kind: 'PRICE_ITEM',
      category: 'sesame.black',
      market: 'yangon.bayinnaung',
      grade: 'A',
    },
  });
  const snap = await comp.archive.put({
    contentType: 'text/html',
    bytes: new TextEncoder().encode('<html>黑芝麻 8500 MMK/viss</html>'),
    origin: 'https://example.test/rates/sesame',
  });
  await comp.store.putCard({
    subjectId: subject.id,
    payload: {
      type: 'PRICE',
      data: { amount: 8500, currency: 'MMK', perAmount: 1, perUnit: 'viss', tradeLevel: 'WHOLESALE' },
    },
    provenance: observeFresh(),
    observedAt: new Date(),
    observerId: observerIdOf('p0-08-integration-observer'),
    // RawSnapshot.id 是 blob hash（内容身份）的兼容投影 —— 即 SnapshotId。
    evidence: [{ kind: 'PHOTO', snapshotId: snap.id }],
  });
  return subject.id;
}

// ---------------------------------------------------------------------------
// 适配器 fake：provider 失败路径的注入点
// ---------------------------------------------------------------------------

/** 篡改受保护段的服务方 —— 自报 validation 完好，铁律 6 重算必须拦截。 */
function tamperedTranslationService(): TranslationService {
  const real = new MockTranslationService();
  return {
    translate: async (req: TranslateRequest): Promise<TranslateResponse> => {
      const res = await real.translate(req);
      return {
        ...res,
        segments: res.segments.map((s) =>
          s.origin === 'PROTECTED_PASSTHROUGH' ? { ...s, target: `${s.target}1` } : s,
        ),
      };
    },
    getScene: (id) => real.getScene(id),
    listScenes: () => real.listScenes(),
    missStats: (range) => real.missStats(range),
  };
}

/** 上游不可用的服务方。 */
function unavailableTranslationService(): TranslationService {
  const real = new MockTranslationService();
  return {
    translate: () => {
      throw new Error('YISHU upstream unavailable');
    },
    getScene: (id) => real.getScene(id),
    listScenes: () => real.listScenes(),
    missStats: (range) => real.missStats(range),
  };
}

// ---------------------------------------------------------------------------
// 用例
// ---------------------------------------------------------------------------

const VALID_TRANSLATE = {
  text: '黑芝麻报价8500缅币',
  sceneId: 'market-inquiry',
  sourceLang: 'zh',
  targetLang: 'my',
  clientRef: 'p0-08-integration',
};

const VALID_PUBLISH_DRAFT = {
  channel: 'WEB',
  title: '标题',
  body: '不含数字的内容',
  slots: [],
  citedCards: [],
};

describe('P0-08 查询路由：NoRecord 与 HIT 全链路', () => {
  it('空库 GET /current → 200 NO_RECORD（失败路径的一等公民，不推断填充）', async () => {
    const { app } = harness();
    const res = await get(app, '/api/subjects/no-such/current');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { kind: string; reason: string };
    expect(body.kind).toBe('NO_RECORD');
    expect(body.reason).toBe('NO_SUBJECT');
  });

  it('种子后 GET /current → 200 HIT，数字来自卡片槽位', async () => {
    const { app, comp } = harness();
    const subjectId = await seedSesamePrice(comp);
    const res = await get(app, `/api/subjects/${subjectId}/current`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      kind: string;
      card: { payload: { data: { amount: number } } };
      freshness: unknown;
      needsReviewBadge: boolean;
    };
    expect(body.kind).toBe('HIT');
    expect(body.card.payload.data.amount).toBe(8500);
    expect(body.freshness).toBeTruthy();
    expect(typeof body.needsReviewBadge).toBe('boolean');
  });

  it('种子后 GET /series → 200 序列含种子卡', async () => {
    const { app, comp } = harness();
    const subjectId = await seedSesamePrice(comp);
    const res = await get(app, `/api/subjects/${subjectId}/series?from=2026-01-01&to=2026-12-31`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { points: unknown[] };
    expect(body.points).toHaveLength(1);
  });
});

describe('P0-08 翻译编排：成功与业务失败路径', () => {
  it('合法请求 → 200 可交付，且埋点记录 TRANSLATION 事件（跨组件集成）', async () => {
    const { app, comp } = harness();
    const res = await postJson(app, '/api/translate', VALID_TRANSLATE);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { deliverable: boolean; segments: unknown[] };
    expect(body.deliverable).toBe(true);
    expect(body.segments.length).toBeGreaterThan(0);

    const events = comp.analytics.byKind('TRANSLATION');
    expect(events).toHaveLength(1);
    expect(events[0]?.sceneId).toBe('market-inquiry');
    expect(events[0]?.handedToHuman).toBe(false);
  });

  it('未知场景 → 400（业务语义，非校验错误）', async () => {
    const { app } = harness();
    const res = await postJson(app, '/api/translate', { ...VALID_TRANSLATE, sceneId: 'no-such' });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('未知场景');
  });

  it('高风险场景 → 202 deliverable:false 进人工复核（不阻塞、不静默交付）', async () => {
    const { app, comp } = harness();
    const res = await postJson(app, '/api/translate', {
      ...VALID_TRANSLATE,
      text: '合同交货期2026-06-30',
      sceneId: 'contract-review',
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as { deliverable: boolean; reviewQueue: boolean };
    expect(body.deliverable).toBe(false);
    expect(body.reviewQueue).toBe(true);
    expect(comp.analytics.byKind('TRANSLATION')[0]?.handedToHuman).toBe(true);
  });
});

describe('P0-08 provider 失败路径（适配器 fake 注入）', () => {
  it('服务方篡改受保护段 → 502 INTEGRITY_FAILURE（铁律 6 独立重算拦截）', async () => {
    const { app } = harness({ translation: tamperedTranslationService() });
    const res = await postJson(app, '/api/translate', VALID_TRANSLATE);
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe('INTEGRITY_FAILURE');
    expect(body.message.length).toBeGreaterThan(0);
  });

  it('上游不可用 → 确定性 500 INTERNAL_ERROR，不泄漏堆栈', async () => {
    const { app } = harness({ translation: unavailableTranslationService() });
    const res = await postJson(app, '/api/translate', VALID_TRANSLATE);
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string; stack?: string };
    expect(body.error).toBe('INTERNAL_ERROR');
    expect(body.stack).toBeUndefined();
  });
});

describe('P0-08 发布闸门与埋点路由', () => {
  it('合法草稿 → 200 ok:true；未溯源数字 → 422 failures', async () => {
    const { app } = harness();
    const ok = await postJson(app, '/api/publish/gate', VALID_PUBLISH_DRAFT);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { ok: boolean }).ok).toBe(true);

    const bad = await postJson(app, '/api/publish/gate', {
      ...VALID_PUBLISH_DRAFT,
      body: '利润增长8500万元',
    });
    expect(bad.status).toBe(422);
    const body = (await bad.json()) as { ok: boolean; failures: unknown[] };
    expect(body.ok).toBe(false);
    expect(body.failures.length).toBeGreaterThan(0);
  });

  it('GET /api/telemetry/:kind 返回已记录事件', async () => {
    const { app, comp } = harness();
    await comp.analytics.record({ kind: 'QUERY', hit: false, channel: 'API', subjectId: 's1', strongIntent: null });
    const res = await get(app, '/api/telemetry/QUERY');
    expect(res.status).toBe(200);
    expect(((await res.json()) as unknown[]).length).toBe(1);
  });
});

describe('P0-08 用例间状态隔离', () => {
  it('两个 harness 互不共享 store / 埋点 / Mock 状态', async () => {
    const a = harness();
    const b = harness();
    await postJson(a.app, '/api/translate', VALID_TRANSLATE);

    const bEvents = await get(b.app, '/api/telemetry/TRANSLATION');
    expect(((await bEvents.json()) as unknown[]).length).toBe(0);

    const bCurrent = await get(b.app, '/api/subjects/no-such/current');
    expect(((await bCurrent.json()) as { kind: string }).kind).toBe('NO_RECORD');
  });
});

// ---------------------------------------------------------------------------
// 真实 PrismaStore 路径 —— MM_TEST_DATABASE_URL 门控（沿用既有 skip 模式）
// ---------------------------------------------------------------------------

const dbUrl: string | undefined = process.env['MM_TEST_DATABASE_URL'];
const dbSuite = dbUrl ? describe : describe.skip;

dbSuite('P0-08 API 集成 — PrismaStore（MM_TEST_DATABASE_URL 门控）', () => {
  if (!dbUrl) return;
  let comp: Composition;
  let app: Hono;

  beforeAll(() => {
    comp = compose({ NODE_ENV: 'test', DATABASE_URL: dbUrl });
    app = createApp(comp);
  });

  afterAll(() => comp.close());

  it('组合走 DATABASE_URL 分支：空查询 → 200 NO_RECORD', async () => {
    const res = await get(app, `/api/subjects/db-gated-${Date.now()}/current`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { kind: string };
    expect(body.kind).toBe('NO_RECORD');
  });

  it('DB 支撑不改变边界契约：非法日期仍 400 VALIDATION_ERROR', async () => {
    const res = await get(app, '/api/subjects/x/series?from=2026-02-30');
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('VALIDATION_ERROR');
  });
});
