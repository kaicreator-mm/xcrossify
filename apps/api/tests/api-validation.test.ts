/**
 * P0-05 Runtime API Validation — 路由级校验测试（app.fetch，无网络）。
 *
 * 覆盖 L3 P0-05「Tests first」清单：
 *   malformed JSON / invalid enum / invalid date / invalid id /
 *   missing required field / valid request。
 *
 * 校验失败必须返回确定性的 400（VALIDATION_ERROR + 稳定 details）；
 * 业务性失败（未知场景、发布闸门未过）保持既有 400/422 语义不变。
 */
import { describe, expect, it } from 'vitest';

// compose() 在模块加载时读取环境；必须在动态 import 之前固定，
// 保证测试固定走 MemoryStore 且绝不启动监听端口。
process.env['NODE_ENV'] = 'test';
delete process.env['DATABASE_URL'];

const { default: app } = await import('../src/index.js');

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function post(path: string, body: string, headers: Record<string, string> = JSON_HEADERS) {
  return app.request(path, { method: 'POST', headers, body });
}

function postJson(path: string, body: unknown) {
  return post(path, JSON.stringify(body));
}

async function expectValidationFailure(resPromise: Response | Promise<Response>): Promise<void> {
  const res = await resPromise;
  expect(res.status).toBe(400);
  const body = (await res.json()) as { error?: unknown; details?: string[] };
  expect(body.error).toBe('VALIDATION_ERROR');
  expect(Array.isArray(body.details)).toBe(true);
  expect(body.details?.length).toBeGreaterThan(0);
}

const VALID_TRANSLATE = {
  text: '黑芝麻报价',
  sceneId: 'market-inquiry',
  sourceLang: 'zh',
  targetLang: 'my',
  clientRef: 'p0-05-test',
};

const VALID_PUBLISH_DRAFT = {
  channel: 'WEB',
  title: '标题',
  body: '不含数字的内容',
  slots: [],
  citedCards: [],
};

describe('P0-05 边界校验：畸形 JSON / 缺字段 / 错类型', () => {
  it('畸形 JSON 返回确定性 400（VALIDATION_ERROR 形状，非 Hono 默认文本）', async () => {
    const res = await post('/api/translate', '{broken json!!', JSON_HEADERS);
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = (await res.json()) as { error?: unknown; details?: string[] };
    expect(body.error).toBe('VALIDATION_ERROR');
    expect(Array.isArray(body.details)).toBe(true);
    expect(body.details?.length).toBeGreaterThan(0);
  });

  it('POST /api/translate 缺失必填字段 → 400 VALIDATION_ERROR', async () => {
    const { clientRef: _ignored, ...missing } = VALID_TRANSLATE;
    void _ignored;
    await expectValidationFailure(postJson('/api/translate', missing));
  });

  it('POST /api/translate 空 JSON 对象 → 400 且 details 覆盖全部缺失字段', async () => {
    const res = await postJson('/api/translate', {});
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: unknown; details: string[] };
    expect(body.error).toBe('VALIDATION_ERROR');
    expect(body.details.length).toBeGreaterThan(0);
    expect(body.details.some((d) => d.startsWith('text:'))).toBe(true);
    expect(body.details.some((d) => d.startsWith('sceneId:'))).toBe(true);
    expect(body.details.some((d) => d.startsWith('sourceLang:'))).toBe(true);
    expect(body.details.some((d) => d.startsWith('targetLang:'))).toBe(true);
    expect(body.details.some((d) => d.startsWith('clientRef:'))).toBe(true);
  });

  it('POST /api/translate 字段类型错误（text 为数字）→ 400', async () => {
    await expectValidationFailure(
      postJson('/api/translate', { ...VALID_TRANSLATE, text: 123 }),
    );
  });

  it('POST /api/translate 请求体不是对象（JSON 数组）→ 400', async () => {
    await expectValidationFailure(post('/api/translate', '[1,2,3]'));
  });

  it('POST /api/translate 无 Content-Type → 不把缺失字段静默放行，返回 400', async () => {
    await expectValidationFailure(post('/api/translate', JSON.stringify(VALID_TRANSLATE), {}));
  });

  it('POST /api/publish/gate 畸形 JSON → 同一确定性 400 形状', async () => {
    const res = await post('/api/publish/gate', 'not-json-at-all', JSON_HEADERS);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: unknown };
    expect(body.error).toBe('VALIDATION_ERROR');
  });

  it('POST /api/publish/gate 缺失必填字段 → 400', async () => {
    const { title: _ignored, ...missing } = VALID_PUBLISH_DRAFT;
    void _ignored;
    await expectValidationFailure(postJson('/api/publish/gate', missing));
  });

  it('POST /api/publish/gate slots 元素缺字段 → 400 且带路径', async () => {
    await expectValidationFailure(
      postJson('/api/publish/gate', {
        ...VALID_PUBLISH_DRAFT,
        slots: [{ key: 'k1', rendered: '85' }],
      }),
    );
  });
});

describe('P0-05 边界校验：非法枚举', () => {
  it('POST /api/translate sourceLang 非法枚举 → 400', async () => {
    await expectValidationFailure(
      postJson('/api/translate', { ...VALID_TRANSLATE, sourceLang: 'fr' }),
    );
  });

  it('GET /api/telemetry/:kind 未知埋点类型 → 400', async () => {
    await expectValidationFailure(app.request('/api/telemetry/NOT_A_KIND'));
  });
});

describe('P0-05 边界校验：非法日期', () => {
  it.each([
    ['非日期字符串', 'not-a-date'],
    ['超出日历范围', '2026-13-45'],
    ['格式错误', '01/02/2026'],
  ])('GET /api/subjects/:id/series?from=%s → 400', async (_label, bad) => {
    await expectValidationFailure(app.request(`/api/subjects/s1/series?from=${encodeURIComponent(bad)}`));
  });

  it('to 同样被校验 → 400', async () => {
    await expectValidationFailure(app.request('/api/subjects/s1/series?to=2026-02-30'));
  });
});

describe('P0-05 边界校验：非法 id', () => {
  it('GET /api/subjects/:id/current 空白 id → 400', async () => {
    await expectValidationFailure(app.request('/api/subjects/%20%20/current'));
  });

  it('POST /api/translate 空 sceneId → 400', async () => {
    await expectValidationFailure(
      postJson('/api/translate', { ...VALID_TRANSLATE, sceneId: '' }),
    );
  });
});

describe('P0-05 合法请求不受影响（回归）', () => {
  it('GET /api/subjects/:id/current 合法 id → 200（无主体时 NO_RECORD）', async () => {
    const res = await app.request('/api/subjects/s1/current');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { kind?: string };
    expect(body.kind).toBe('NO_RECORD');
  });

  it('GET /api/subjects/:id/series 合法日期区间 → 200', async () => {
    const res = await app.request(
      '/api/subjects/s1/series?from=2026-01-01&to=2026-06-30',
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { kind?: string };
    expect(body.kind).toBe('NO_RECORD');
  });

  it('POST /api/translate 合法请求 → 200 且可交付', async () => {
    const res = await postJson('/api/translate', VALID_TRANSLATE);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { deliverable?: boolean };
    expect(body.deliverable).toBe(true);
  });

  it('POST /api/translate 未知场景 → 400（业务语义保持）', async () => {
    const res = await postJson('/api/translate', {
      ...VALID_TRANSLATE,
      sceneId: 'no-such-scene',
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string };
    expect(body.error).toContain('未知场景');
  });

  it('POST /api/publish/gate 合法草稿 → 200 ok:true', async () => {
    const res = await postJson('/api/publish/gate', VALID_PUBLISH_DRAFT);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok?: boolean };
    expect(body.ok).toBe(true);
  });

  it('POST /api/publish/gate 正文含未溯源数字 → 422（闸门业务逻辑保持）', async () => {
    const res = await postJson('/api/publish/gate', {
      ...VALID_PUBLISH_DRAFT,
      body: '利润增长8500万元',
    });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { ok?: boolean; failures?: unknown[] };
    expect(body.ok).toBe(false);
    expect(body.failures?.length).toBeGreaterThan(0);
  });

  it('GET /api/telemetry/QUERY 合法枚举 → 200 数组', async () => {
    const res = await app.request('/api/telemetry/QUERY');
    expect(res.status).toBe(200);
    expect(Array.isArray(await res.json())).toBe(true);
  });
});
