/**
 * P4-01 Task/Context API — 注入式集成测试（经 app.fetch 全链路，无网络、无端口）。
 *
 * 覆盖（协调者指令「Tests first」清单）：
 *   - context 读写主路径 + 隐私红线确定性拒绝（不经 DB：拒绝后读回仍 NOT_FOUND）；
 *   - task packs 创建（context + 五步 First72 装配）与当前包 + 步骤状态 + 进度汇总；
 *   - 步骤状态转移：合法推进、幂等重放、拒绝码透传
 *     （UNKNOWN_STATE / ILLEGAL_TRANSITION / BLOCKING_REASON_REQUIRED / STEP_NOT_FOUND）；
 *   - 证据引用整组替换、纠错（append-only + 一次性复核）、协助请求；
 *   - saved places / contacts、reminders（repo port 已支持的能力一并暴露）；
 *   - schema 校验拒绝形状（400 VALIDATION_ERROR）与仓储拒绝码 → HTTP 状态映射
 *     （INVALID_INPUT→400 / NOT_FOUND→404 / DUPLICATE_ID→409 / ALREADY_SETTLED→409）；
 *   - 组合根注入位：test 模式默认 MemoryTaskRepository，测试可注入替身，
 *     配置 DATABASE_URL 时接线 PrismaTaskRepository（生产禁 mock 约定不变）。
 *
 * 语言中性：任务包/步骤只透传 titleKey 等语言中性 key，响应中不得出现内嵌译文。
 */
import { afterAll, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import {
  FIRST72_PACK_ID,
  FIRST72_STEP_IDS,
  MemoryTaskRepository,
  PrismaTaskRepository,
  type TaskRepository,
} from '@xcrossify/life-task';
import { compose, createApp, type Composition } from '../src/index.js';

// ---------------------------------------------------------------------------
// harness：可注入组合 + app.fetch 助手（P0-08 同款模式，用例间零状态泄漏）
// ---------------------------------------------------------------------------

function harness(overrides: Partial<Composition> = {}): { app: Hono; comp: Composition } {
  const comp: Composition = { ...compose({ NODE_ENV: 'test' }), ...overrides };
  return { app: createApp(comp), comp };
}

const BASE = 'http://api.test';

async function get(app: Hono, path: string): Promise<Response> {
  return app.fetch(new Request(`${BASE}${path}`));
}

function jsonRequest(method: string, path: string, body?: string): Request {
  return new Request(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body,
  });
}

async function sendJson(app: Hono, method: string, path: string, body: unknown): Promise<Response> {
  return app.fetch(jsonRequest(method, path, JSON.stringify(body)));
}

const postJson = (app: Hono, path: string, body: unknown) => sendJson(app, 'POST', path, body);
const putJson = (app: Hono, path: string, body: unknown) => sendJson(app, 'PUT', path, body);

async function rawJson(app: Hono, method: string, path: string, raw: string): Promise<Response> {
  return app.fetch(jsonRequest(method, path, raw));
}

/** 仓储确定性拒绝响应断言：error 码 + issues 数组。 */
async function expectRepoRejection(
  resPromise: Response | Promise<Response>,
  code: string,
  status: number,
): Promise<{ error: string; issues: string[] }> {
  const res = await resPromise;
  expect(res.status).toBe(status);
  const body = (await res.json()) as { error: string; issues: string[] };
  expect(body.error).toBe(code);
  expect(Array.isArray(body.issues)).toBe(true);
  expect(body.issues.length).toBeGreaterThan(0);
  return body;
}

/** 转移确定性拒绝响应断言：error 码 + reason（与 port 的 StepTransition 结果同构）。 */
async function expectTransitionRejection(
  resPromise: Response | Promise<Response>,
  code: string,
  status: number,
): Promise<{ error: string; reason: string }> {
  const res = await resPromise;
  expect(res.status).toBe(status);
  const body = (await res.json()) as { error: string; reason: string };
  expect(body.error).toBe(code);
  expect(typeof body.reason).toBe('string');
  expect(body.reason.length).toBeGreaterThan(0);
  return body;
}

async function expectValidationError(resPromise: Response | Promise<Response>): Promise<void> {
  const res = await resPromise;
  expect(res.status).toBe(400);
  const body = (await res.json()) as { error?: unknown; details?: unknown[] };
  expect(body.error).toBe('VALIDATION_ERROR');
  expect(Array.isArray(body.details)).toBe(true);
  expect(body.details?.length).toBeGreaterThan(0);
}

// ---------------------------------------------------------------------------
// 种子：UserContext DTO（USER_CONTEXT_DTO_SCHEMA 形状）+ 建包助手
// ---------------------------------------------------------------------------

const USER = 'p4-01-user';

const VALID_CONTEXT = {
  preferredLanguage: 'zh-CN',
  nationality: 'MM',
  arrivalDate: '2026-09-01T08:00:00Z',
  locations: {
    current: { provider: 'city-location', id: 'poi:yangon:1' },
    home: null,
    office: null,
  },
  sim: { state: 'READY' },
  payment: { state: 'READY', availableMethods: ['CASH', 'BANK_CARD'] },
};

async function seedPack(app: Hono, userId: string = USER): Promise<void> {
  const res = await postJson(app, '/api/task/packs', { userId, context: VALID_CONTEXT });
  expect([200, 201]).toContain(res.status);
}

// ---------------------------------------------------------------------------
// 用户上下文：GET/PUT /api/task/context
// ---------------------------------------------------------------------------

describe('P4-01 context：读写主路径与红线拒绝', () => {
  it('无上下文 GET → 404 NOT_FOUND（查不到不推断填充）', async () => {
    const { app } = harness();
    const res = await get(app, `/api/task/context?userId=${USER}`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string; issues: string[] };
    expect(body.error).toBe('NOT_FOUND');
  });

  it('PUT 合法 DTO → 200；GET 回读同一形状（日期为 ISO 字符串）', async () => {
    const { app } = harness();
    const put = await putJson(app, `/api/task/context?userId=${USER}`, VALID_CONTEXT);
    expect(put.status).toBe(200);
    const putBody = (await put.json()) as { context: Record<string, unknown> };
    expect(putBody.context.preferredLanguage).toBe('zh-CN');
    expect(putBody.context.arrivalDate).toBe('2026-09-01T08:00:00.000Z');

    const got = await get(app, `/api/task/context?userId=${USER}`);
    expect(got.status).toBe(200);
    const gotBody = (await got.json()) as { context: Record<string, unknown> };
    expect(gotBody.context).toEqual(putBody.context);
  });

  it('PUT 带 password 字段 → 400 INVALID_INPUT（拒绝而非剥除），不经 DB：回读仍 404', async () => {
    const { app } = harness();
    const body = await expectRepoRejection(
      putJson(app, `/api/task/context?userId=${USER}`, { ...VALID_CONTEXT, password: 'hunter2' }),
      'INVALID_INPUT',
      400,
    );
    expect(body.issues[0]).toContain('password');

    const got = await get(app, `/api/task/context?userId=${USER}`);
    expect(got.status).toBe(404);
  });

  it('PUT 嵌套红线（locations.current.passportNumber）→ 400 且 issue 带字段路径', async () => {
    const { app } = harness();
    const body = await expectRepoRejection(
      putJson(app, `/api/task/context?userId=${USER}`, {
        ...VALID_CONTEXT,
        locations: {
          current: { provider: 'city-location', id: 'poi:1', passportNumber: 'E1234567' },
          home: null,
          office: null,
        },
      }),
      'INVALID_INPUT',
      400,
    );
    expect(body.issues[0]).toContain('locations.current.passportNumber');
  });

  it('中文红线键（卡号）同样确定性拒绝', async () => {
    const { app } = harness();
    await expectRepoRejection(
      putJson(app, `/api/task/context?userId=${USER}`, { ...VALID_CONTEXT, 卡号: '6222 0000 0000 0000' }),
      'INVALID_INPUT',
      400,
    );
  });

  it('红线扫描先于形状校验：命中红线时返回 INVALID_INPUT 而非 VALIDATION_ERROR', async () => {
    const { app } = harness();
    const res = await putJson(app, `/api/task/context?userId=${USER}`, { password: 'x' });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('INVALID_INPUT');
  });

  it('PUT 域校验拒绝（preferredLanguage 非支持语言）→ 400 INVALID_INPUT', async () => {
    const { app } = harness();
    await expectRepoRejection(
      putJson(app, `/api/task/context?userId=${USER}`, { ...VALID_CONTEXT, preferredLanguage: 'fr' }),
      'INVALID_INPUT',
      400,
    );
  });

  it('PUT 畸形 JSON → 确定性 400 VALIDATION_ERROR 形状（onError 归一）', async () => {
    const { app } = harness();
    await expectValidationError(rawJson(app, 'PUT', `/api/task/context?userId=${USER}`, '{broken'));
  });

  it('GET/PUT 缺 userId → 400 VALIDATION_ERROR', async () => {
    const { app } = harness();
    await expectValidationError(get(app, '/api/task/context'));
    await expectValidationError(putJson(app, '/api/task/context', VALID_CONTEXT));
  });

  it('userId 不含空白约束：带空格的 userId → 400 VALIDATION_ERROR', async () => {
    const { app } = harness();
    await expectValidationError(get(app, `/api/task/context?userId=${encodeURIComponent('bad user')}`));
  });
});

// ---------------------------------------------------------------------------
// 任务包：POST /api/task/packs + GET /api/task/packs/:userId
// ---------------------------------------------------------------------------

describe('P4-01 task packs：五步 First72 装配与当前包视图', () => {
  it('POST 合法 context → 201；包 = 五步全 TODO，order 1..5 连续，titleKey 语言中性', async () => {
    const { app } = harness();
    const res = await postJson(app, '/api/task/packs', { userId: USER, context: VALID_CONTEXT });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      changed: boolean;
      pack: { id: string; version: number; titleKey: string; steps: Array<{ id: string; order: number; state: string; blockedReason: string | null; titleKey: string; packId: string }> };
      progress: { total: number; todo: number; done: number; isComplete: boolean; currentStepId: string | null; blockedStepIds: string[] };
    };
    expect(body.changed).toBe(true);
    expect(body.pack.id).toBe(FIRST72_PACK_ID);
    expect(body.pack.titleKey).toBe('first72.pack.title');
    expect(body.pack.steps.map((s) => s.id)).toEqual([...FIRST72_STEP_IDS]);
    expect(body.pack.steps.map((s) => s.order)).toEqual([1, 2, 3, 4, 5]);
    expect(body.pack.steps.every((s) => s.state === 'TODO' && s.blockedReason === null)).toBe(true);
    expect(body.pack.steps.every((s) => s.packId === FIRST72_PACK_ID)).toBe(true);
    // 语言中性：titleKey 是 key，不是任何语言的译文
    expect(body.pack.steps.map((s) => s.titleKey)).toEqual([
      'first72.connect.title',
      'first72.destination.title',
      'first72.money.title',
      'first72.communicate.title',
      'first72.situation.title',
    ]);
    expect(body.progress).toMatchObject({
      total: 5,
      todo: 5,
      inProgress: 0,
      done: 0,
      blocked: 0,
      isComplete: false,
      currentStepId: 'GET_CONNECTED',
      blockedStepIds: [],
    });
  });

  it('POST 同一内容重放 → 200 changed:false（幂等命中，不重复落库）', async () => {
    const { app } = harness();
    await seedPack(app);
    const res = await postJson(app, '/api/task/packs', { userId: USER, context: VALID_CONTEXT });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { changed: boolean };
    expect(body.changed).toBe(false);
  });

  it('POST context 带红线字段 → 400 INVALID_INPUT，不经 DB', async () => {
    const { app } = harness();
    await expectRepoRejection(
      postJson(app, '/api/task/packs', {
        userId: USER,
        context: { ...VALID_CONTEXT, payment: { state: 'READY', availableMethods: ['CASH'] }, otp: '123456' },
      }),
      'INVALID_INPUT',
      400,
    );
    const got = await get(app, `/api/task/packs/${USER}`);
    expect(got.status).toBe(404);
  });

  it('POST 缺 context / userId 非法 → 400 VALIDATION_ERROR', async () => {
    const { app } = harness();
    await expectValidationError(postJson(app, '/api/task/packs', { userId: USER }));
    await expectValidationError(postJson(app, '/api/task/packs', { userId: 'bad user!', context: VALID_CONTEXT }));
  });

  it('GET /api/task/packs/:userId 无包 → 404 NOT_FOUND', async () => {
    const { app } = harness();
    const res = await get(app, `/api/task/packs/${USER}`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('NOT_FOUND');
  });

  it('GET /api/task/packs/:userId → 200 当前包 + 步骤状态 + 进度汇总', async () => {
    const { app } = harness();
    await seedPack(app);
    const res = await get(app, `/api/task/packs/${USER}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      pack: { id: string; steps: Array<{ id: string; state: string }> };
      progress: { total: number; currentStepId: string | null };
    };
    expect(body.pack.id).toBe(FIRST72_PACK_ID);
    expect(body.pack.steps).toHaveLength(5);
    expect(body.progress.total).toBe(5);
    expect(body.progress.currentStepId).toBe('GET_CONNECTED');
  });

  it('组合注入位可替换：stub 仓储返回 DUPLICATE_ID → 409（映射确定性）', async () => {
    const duplicateRepo = {
      createTaskPack: async () => ({
        ok: false as const,
        code: 'DUPLICATE_ID' as const,
        issues: ['任务包 first-72-hours 已存在且内容不同（幂等键冲突）'],
      }),
    } as unknown as TaskRepository;
    const { app } = harness({ tasks: duplicateRepo });
    const res = await postJson(app, '/api/task/packs', { userId: USER, context: VALID_CONTEXT });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; issues: string[] };
    expect(body.error).toBe('DUPLICATE_ID');
    expect(body.issues[0]).toContain('first-72-hours');
  });
});

// ---------------------------------------------------------------------------
// 步骤状态转移：POST /api/task/packs/:userId/steps/:stepId/transition
// ---------------------------------------------------------------------------

describe('P4-01 步骤状态转移：转移表 + 拒绝码透传', () => {
  const transition = (
    app: Hono,
    stepId: string,
    body: Record<string, unknown>,
    userId: string = USER,
  ): Promise<Response> => postJson(app, `/api/task/packs/${userId}/steps/${stepId}/transition`, body);

  it('TODO → IN_PROGRESS → DONE 合法推进；重复转移幂等（changed=false）', async () => {
    const { app } = harness();
    await seedPack(app);

    const start = await transition(app, 'GET_CONNECTED', { packId: FIRST72_PACK_ID, state: 'IN_PROGRESS' });
    expect(start.status).toBe(200);
    const startBody = (await start.json()) as { changed: boolean; step: { state: string; blockedReason: string | null } };
    expect(startBody.changed).toBe(true);
    expect(startBody.step.state).toBe('IN_PROGRESS');
    expect(startBody.step.blockedReason).toBeNull();

    const replay = await transition(app, 'GET_CONNECTED', { packId: FIRST72_PACK_ID, state: 'IN_PROGRESS' });
    expect(replay.status).toBe(200);
    expect(((await replay.json()) as { changed: boolean }).changed).toBe(false);

    const done = await transition(app, 'GET_CONNECTED', { packId: FIRST72_PACK_ID, state: 'DONE' });
    expect(done.status).toBe(200);
    expect(((await done.json()) as { step: { state: string } }).step.state).toBe('DONE');
  });

  it('TODO → DONE → 409 ILLEGAL_TRANSITION（拒绝码透传，状态不变）', async () => {
    const { app } = harness();
    await seedPack(app);
    const body = await expectTransitionRejection(
      transition(app, 'GET_CONNECTED', { packId: FIRST72_PACK_ID, state: 'DONE' }),
      'ILLEGAL_TRANSITION',
      409,
    );
    expect(body.reason).toContain('TODO');

    const got = await get(app, `/api/task/packs/${USER}`);
    const pack = (await got.json()) as { pack: { steps: Array<{ id: string; state: string }> } };
    expect(pack.pack.steps.find((s) => s.id === 'GET_CONNECTED')?.state).toBe('TODO');
  });

  it('DONE 为终态：DONE → IN_PROGRESS → 409 ILLEGAL_TRANSITION（重开走纠错，不走回退）', async () => {
    const { app } = harness();
    await seedPack(app);
    await transition(app, 'GET_CONNECTED', { packId: FIRST72_PACK_ID, state: 'IN_PROGRESS' });
    await transition(app, 'GET_CONNECTED', { packId: FIRST72_PACK_ID, state: 'DONE' });
    await expectTransitionRejection(
      transition(app, 'GET_CONNECTED', { packId: FIRST72_PACK_ID, state: 'IN_PROGRESS' }),
      'ILLEGAL_TRANSITION',
      409,
    );
  });

  it('→ BLOCKED 无理由 → 400 BLOCKING_REASON_REQUIRED；带理由 → 200；理由只随 BLOCKED 携带', async () => {
    const { app } = harness();
    await seedPack(app);
    await expectTransitionRejection(
      transition(app, 'GET_CONNECTED', { packId: FIRST72_PACK_ID, state: 'BLOCKED' }),
      'BLOCKING_REASON_REQUIRED',
      400,
    );

    const blocked = await transition(app, 'GET_CONNECTED', {
      packId: FIRST72_PACK_ID,
      state: 'BLOCKED',
      blockedReason: '营业厅未开门',
    });
    expect(blocked.status).toBe(200);
    const blockedBody = (await blocked.json()) as { step: { state: string; blockedReason: string | null } };
    expect(blockedBody.step.state).toBe('BLOCKED');
    expect(blockedBody.step.blockedReason).toBe('营业厅未开门');

    // 非 BLOCKED 目标不允许携带理由
    await expectTransitionRejection(
      transition(app, 'GET_CONNECTED', { packId: FIRST72_PACK_ID, state: 'IN_PROGRESS', blockedReason: 'x' }),
      'BLOCKING_REASON_NOT_ALLOWED',
      400,
    );

    // BLOCKED→BLOCKED：理由不变幂等，理由变化 changed=true；离开 BLOCKED 理由清空
    const same = await transition(app, 'GET_CONNECTED', {
      packId: FIRST72_PACK_ID,
      state: 'BLOCKED',
      blockedReason: '营业厅未开门',
    });
    expect(((await same.json()) as { changed: boolean }).changed).toBe(false);
    const changedReason = await transition(app, 'GET_CONNECTED', {
      packId: FIRST72_PACK_ID,
      state: 'BLOCKED',
      blockedReason: '等短信验证码……不对，等运营商上班',
    });
    expect(((await changedReason.json()) as { changed: boolean }).changed).toBe(true);
    const resumed = await transition(app, 'GET_CONNECTED', { packId: FIRST72_PACK_ID, state: 'IN_PROGRESS' });
    const resumedBody = (await resumed.json()) as { step: { state: string; blockedReason: string | null } };
    expect(resumedBody.step.state).toBe('IN_PROGRESS');
    expect(resumedBody.step.blockedReason).toBeNull();
  });

  it('未知状态字符串 → 400 UNKNOWN_STATE（HTTP 边界原样透传给转移表判定）', async () => {
    const { app } = harness();
    await seedPack(app);
    await expectTransitionRejection(
      transition(app, 'GET_CONNECTED', { packId: FIRST72_PACK_ID, state: 'PAUSED' }),
      'UNKNOWN_STATE',
      400,
    );
  });

  it('步骤/任务包不存在 → 404 STEP_NOT_FOUND', async () => {
    const { app } = harness();
    await seedPack(app);
    await expectTransitionRejection(
      transition(app, 'NO_SUCH_STEP', { packId: FIRST72_PACK_ID, state: 'DONE' }),
      'STEP_NOT_FOUND',
      404,
    );
    await expectTransitionRejection(
      transition(app, 'GET_CONNECTED', { packId: 'no-such-pack', state: 'DONE' }),
      'STEP_NOT_FOUND',
      404,
    );
  });

  it('转移后进度汇总同步更新（currentStepId 推进、done/blocked 计数）', async () => {
    const { app } = harness();
    await seedPack(app);
    await transition(app, 'GET_CONNECTED', { packId: FIRST72_PACK_ID, state: 'IN_PROGRESS' });
    await transition(app, 'GET_CONNECTED', { packId: FIRST72_PACK_ID, state: 'DONE' });
    await transition(app, 'MONEY', { packId: FIRST72_PACK_ID, state: 'BLOCKED', blockedReason: '没有现金' });

    const res = await get(app, `/api/task/packs/${USER}`);
    const body = (await res.json()) as {
      progress: { done: number; blocked: number; inProgress: number; currentStepId: string | null; blockedStepIds: string[] };
    };
    expect(body.progress.done).toBe(1);
    expect(body.progress.blocked).toBe(1);
    expect(body.progress.blockedStepIds).toEqual(['MONEY']);
    expect(body.progress.currentStepId).toBe('GET_TO_DESTINATION');
  });

  it('转移缺 state / packId → 400 VALIDATION_ERROR（边界形状，非仓储码）', async () => {
    const { app } = harness();
    await seedPack(app);
    await expectValidationError(transition(app, 'GET_CONNECTED', { packId: FIRST72_PACK_ID }));
    await expectValidationError(transition(app, 'GET_CONNECTED', { state: 'DONE' }));
  });
});

// ---------------------------------------------------------------------------
// 证据引用：PUT/GET /api/task/packs/:userId/steps/:stepId/evidence
// ---------------------------------------------------------------------------

describe('P4-01 证据引用：整组替换', () => {
  const ref = (evidenceId: string) => ({
    evidenceId,
    kind: 'PRICE',
    sourceRef: `https://example.test/evidence/${evidenceId}`,
    observedAt: '2026-09-01T00:00:00Z',
    expiresAt: null,
  });

  it('PUT 整组写入 → 200 changed:true；GET 回读一致；同内容重放 changed:false', async () => {
    const { app, comp } = harness();
    await seedPack(app);
    const put = await putJson(app, `/api/task/packs/${USER}/steps/MONEY/evidence`, {
      packId: FIRST72_PACK_ID,
      evidence: [ref('card-1'), ref('card-2')],
    });
    expect(put.status).toBe(200);
    expect(((await put.json()) as { changed: boolean }).changed).toBe(true);

    const got = await get(app, `/api/task/packs/${USER}/steps/MONEY/evidence?packId=${FIRST72_PACK_ID}`);
    expect(got.status).toBe(200);
    const list = (await got.json()) as { evidence: Array<{ evidenceId: string }> };
    expect(list.evidence.map((e) => e.evidenceId).sort()).toEqual(['card-1', 'card-2']);

    const replay = await putJson(app, `/api/task/packs/${USER}/steps/MONEY/evidence`, {
      packId: FIRST72_PACK_ID,
      evidence: [ref('card-1'), ref('card-2')],
    });
    expect(((await replay.json()) as { changed: boolean }).changed).toBe(false);

    const stored = await comp.tasks.getStepEvidence(USER, FIRST72_PACK_ID, 'MONEY');
    expect(stored).toHaveLength(2);
  });

  it('PUT 不同内容 → 整组替换（旧组不残留）', async () => {
    const { app } = harness();
    await seedPack(app);
    await putJson(app, `/api/task/packs/${USER}/steps/MONEY/evidence`, {
      packId: FIRST72_PACK_ID,
      evidence: [ref('card-1')],
    });
    const replace = await putJson(app, `/api/task/packs/${USER}/steps/MONEY/evidence`, {
      packId: FIRST72_PACK_ID,
      evidence: [ref('card-9'), ref('card-8'), ref('card-7')],
    });
    expect(((await replace.json()) as { changed: boolean }).changed).toBe(true);
    const got = await get(app, `/api/task/packs/${USER}/steps/MONEY/evidence?packId=${FIRST72_PACK_ID}`);
    const list = (await got.json()) as { evidence: Array<{ evidenceId: string }> };
    expect(list.evidence.map((e) => e.evidenceId).sort()).toEqual(['card-7', 'card-8', 'card-9']);
  });

  it('PUT 证据引用带红线字段（accessKey）→ 400 INVALID_INPUT；包不存在 → 404 NOT_FOUND', async () => {
    const { app } = harness();
    await seedPack(app);
    await expectRepoRejection(
      putJson(app, `/api/task/packs/${USER}/steps/MONEY/evidence`, {
        packId: FIRST72_PACK_ID,
        evidence: [{ ...ref('card-1'), accessKey: 'AK123' }],
      }),
      'INVALID_INPUT',
      400,
    );
    await expectRepoRejection(
      putJson(app, '/api/task/packs/p4-01-empty/steps/MONEY/evidence', {
        packId: FIRST72_PACK_ID,
        evidence: [ref('card-1')],
      }),
      'NOT_FOUND',
      404,
    );
  });

  it('GET 无证据 → 200 空数组（未写入与空组同形）', async () => {
    const { app } = harness();
    await seedPack(app);
    const got = await get(app, `/api/task/packs/${USER}/steps/MONEY/evidence?packId=${FIRST72_PACK_ID}`);
    expect(got.status).toBe(200);
    expect(((await got.json()) as { evidence: unknown[] }).evidence).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 纠错：POST/GET /api/task/packs/:userId/corrections + resolve
// ---------------------------------------------------------------------------

describe('P4-01 纠错：append-only 记录与一次性复核', () => {
  const add = (app: Hono, body: Record<string, unknown>, userId: string = USER): Promise<Response> =>
    postJson(app, `/api/task/packs/${userId}/corrections`, body);

  it('POST → 201 PENDING；GET 列表与状态过滤', async () => {
    const { app } = harness();
    await seedPack(app);
    const created = await add(app, { packId: FIRST72_PACK_ID, stepId: 'MONEY', reason: 'STALE', note: '价格是上个月的' });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      changed: boolean;
      correction: { status: string; resolvedAt: string | null; packId: string; stepId: string | null; note: string | null };
    };
    expect(createdBody.changed).toBe(true);
    expect(createdBody.correction.status).toBe('PENDING');
    expect(createdBody.correction.resolvedAt).toBeNull();

    const list = await get(app, `/api/task/packs/${USER}/corrections`);
    expect(((await list.json()) as { corrections: unknown[] }).corrections).toHaveLength(1);

    const pending = await get(app, `/api/task/packs/${USER}/corrections?status=PENDING`);
    expect(((await pending.json()) as { corrections: unknown[] }).corrections).toHaveLength(1);
    const confirmed = await get(app, `/api/task/packs/${USER}/corrections?status=CONFIRMED`);
    expect(((await confirmed.json()) as { corrections: unknown[] }).corrections).toHaveLength(0);
  });

  it('resolve CONFIRMED → 200；重放同一结论幂等；改判 → 409 ALREADY_SETTLED', async () => {
    const { app } = harness();
    await seedPack(app);
    const created = await add(app, { packId: FIRST72_PACK_ID, reason: 'WRONG_PLACE' });
    const id = ((await created.json()) as { correction: { id: string } }).correction.id;
    const resolve = (resolution: string): Promise<Response> =>
      postJson(app, `/api/task/packs/${USER}/corrections/${id}/resolve`, { resolution });

    const first = await resolve('CONFIRMED');
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { changed: boolean; correction: { status: string; resolvedAt: string | null } };
    expect(firstBody.changed).toBe(true);
    expect(firstBody.correction.status).toBe('CONFIRMED');
    expect(firstBody.correction.resolvedAt).not.toBeNull();

    const replay = await resolve('CONFIRMED');
    expect(replay.status).toBe(200);
    expect(((await replay.json()) as { changed: boolean }).changed).toBe(false);

    await expectRepoRejection(resolve('DISMISSED'), 'ALREADY_SETTLED', 409);
  });

  it('resolve 不存在的记录 → 404 NOT_FOUND', async () => {
    const { app } = harness();
    const res = await postJson(app, `/api/task/packs/${USER}/corrections/no-such-id/resolve`, {
      resolution: 'CONFIRMED',
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toBe('NOT_FOUND');
  });

  it('红线字段与超长备注确定性拒绝（拒绝而非截断）', async () => {
    const { app } = harness();
    await expectRepoRejection(
      add(app, { packId: FIRST72_PACK_ID, reason: 'OTHER', password: 'x' }),
      'INVALID_INPUT',
      400,
    );
    await expectRepoRejection(
      add(app, { packId: FIRST72_PACK_ID, reason: 'OTHER', note: 'x'.repeat(201) }),
      'INVALID_INPUT',
      400,
    );
    await expectRepoRejection(add(app, { packId: FIRST72_PACK_ID, reason: 'NOT_A_REASON' }), 'INVALID_INPUT', 400);
  });
});

// ---------------------------------------------------------------------------
// 人工协助：POST/GET /api/task/help-requests
// ---------------------------------------------------------------------------

describe('P4-01 协助请求：创建与列表', () => {
  it('POST → 201 OPEN；GET 列表与状态过滤；关联包/步骤与位置可选', async () => {
    const { app } = harness();
    const created = await postJson(app, '/api/task/help-requests', {
      userId: USER,
      packId: FIRST72_PACK_ID,
      stepId: 'MONEY',
      summary: '办银行卡需要什么材料',
      location: { provider: 'city-location', id: 'poi:bank:1' },
      preferredLanguage: 'zh-CN',
    });
    expect(created.status).toBe(201);
    const body = (await created.json()) as {
      changed: boolean;
      helpRequest: { status: string; packId: string | null; stepId: string | null; summary: string; resolvedAt: string | null };
    };
    expect(body.changed).toBe(true);
    expect(body.helpRequest.status).toBe('OPEN');
    expect(body.helpRequest.packId).toBe(FIRST72_PACK_ID);
    expect(body.helpRequest.stepId).toBe('MONEY');
    expect(body.helpRequest.resolvedAt).toBeNull();

    const list = await get(app, `/api/task/help-requests/${USER}`);
    expect(((await list.json()) as { helpRequests: unknown[] }).helpRequests).toHaveLength(1);
    const open = await get(app, `/api/task/help-requests/${USER}?status=OPEN`);
    expect(((await open.json()) as { helpRequests: unknown[] }).helpRequests).toHaveLength(1);
    const closed = await get(app, `/api/task/help-requests/${USER}?status=CLOSED`);
    expect(((await closed.json()) as { helpRequests: unknown[] }).helpRequests).toHaveLength(0);
  });

  it('stepId 必须依附 packId → 400 INVALID_INPUT（跨字段不变量）', async () => {
    const { app } = harness();
    await expectRepoRejection(
      postJson(app, '/api/task/help-requests', { userId: USER, stepId: 'MONEY', summary: 'help' }),
      'INVALID_INPUT',
      400,
    );
  });

  it('红线字段 → 400 INVALID_INPUT；缺 summary → 400 VALIDATION_ERROR', async () => {
    const { app } = harness();
    await expectRepoRejection(
      postJson(app, '/api/task/help-requests', { userId: USER, summary: 's', accessToken: 't' }),
      'INVALID_INPUT',
      400,
    );
    await expectValidationError(postJson(app, '/api/task/help-requests', { userId: USER }));
  });
});

// ---------------------------------------------------------------------------
// 保存地点 / 联系人（repo port 已支持的能力一并暴露）
// ---------------------------------------------------------------------------

describe('P4-01 saved places：保存/列表/删除与幂等键', () => {
  const place = (id?: string) => ({
    ...(id === undefined ? {} : { id }),
    kind: 'HOME',
    location: { provider: 'city-location', id: 'poi:home:1' },
    label: '我的住处',
  });

  it('POST → 201（服务端生成 id）；GET 列表；显式 id 同内容重放幂等、不同内容 409', async () => {
    const { app } = harness();
    const created = await postJson(app, `/api/task/places/${USER}`, place());
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { changed: boolean; place: { id: string; kind: string } };
    expect(createdBody.changed).toBe(true);
    expect(createdBody.place.kind).toBe('HOME');

    const replayed = await postJson(app, `/api/task/places/${USER}`, place(createdBody.place.id));
    expect(replayed.status).toBe(200);
    expect(((await replayed.json()) as { changed: boolean }).changed).toBe(false);

    await expectRepoRejection(
      postJson(app, `/api/task/places/${USER}`, { ...place(createdBody.place.id), label: '另一个家' }),
      'DUPLICATE_ID',
      409,
    );

    const list = await get(app, `/api/task/places/${USER}`);
    expect(((await list.json()) as { places: unknown[] }).places).toHaveLength(1);
  });

  it('DELETE → removed:true；再删 removed:false；红线 → 400', async () => {
    const { app } = harness();
    const created = await postJson(app, `/api/task/places/${USER}`, place());
    const id = ((await created.json()) as { place: { id: string } }).place.id;

    const del = await app.fetch(new Request(`${BASE}/api/task/places/${USER}/${id}`, { method: 'DELETE' }));
    expect(del.status).toBe(200);
    expect(((await del.json()) as { removed: boolean }).removed).toBe(true);

    const delAgain = await app.fetch(new Request(`${BASE}/api/task/places/${USER}/${id}`, { method: 'DELETE' }));
    expect(delAgain.status).toBe(200);
    expect(((await delAgain.json()) as { removed: boolean }).removed).toBe(false);

    await expectRepoRejection(
      postJson(app, `/api/task/places/${USER}`, { ...place(), passportScan: 'scan.jpg' }),
      'INVALID_INPUT',
      400,
    );
  });
});

describe('P4-01 saved contacts：保存/列表/删除', () => {
  const contact = { kind: 'LANDLORD', label: '房东', phoneNumber: '13800138000' };

  it('POST → 201；GET 列表；DELETE；红线（accessToken）→ 400', async () => {
    const { app } = harness();
    const created = await postJson(app, `/api/task/contacts/${USER}`, contact);
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      changed: boolean;
      contact: { id: string; phoneNumber: string };
    };
    expect(createdBody.changed).toBe(true);
    expect(createdBody.contact.phoneNumber).toBe('13800138000');

    const list = await get(app, `/api/task/contacts/${USER}`);
    expect(((await list.json()) as { contacts: unknown[] }).contacts).toHaveLength(1);

    const del = await app.fetch(new Request(`${BASE}/api/task/contacts/${USER}/${createdBody.contact.id}`, { method: 'DELETE' }));
    expect(del.status).toBe(200);
    expect(((await del.json()) as { removed: boolean }).removed).toBe(true);

    await expectRepoRejection(
      postJson(app, `/api/task/contacts/${USER}`, { ...contact, accessToken: 't' }),
      'INVALID_INPUT',
      400,
    );
  });
});

// ---------------------------------------------------------------------------
// 提醒：创建/列表/完结/取消
// ---------------------------------------------------------------------------

describe('P4-01 reminders：创建/列表/完结/取消', () => {
  const expiryReminder = {
    kind: 'DOCUMENT_EXPIRY',
    documentType: 'PASSPORT',
    label: '护照有效期',
    dueAt: '2027-01-01T00:00:00Z',
  };

  it('POST → 201 OPEN；GET 列表按 dueAt 升序，支持 status 与 dueBefore 过滤', async () => {
    const { app } = harness();
    await postJson(app, `/api/task/reminders/${USER}`, expiryReminder);
    await postJson(app, `/api/task/reminders/${USER}`, {
      kind: 'RENT',
      documentType: null,
      label: '房租',
      dueAt: '2026-10-01T00:00:00Z',
    });

    const list = await get(app, `/api/task/reminders/${USER}`);
    const body = (await list.json()) as { reminders: Array<{ kind: string; status: string }> };
    expect(body.reminders.map((r) => r.kind)).toEqual(['RENT', 'DOCUMENT_EXPIRY']);
    expect(body.reminders.every((r) => r.status === 'OPEN')).toBe(true);

    const openOnly = await get(app, `/api/task/reminders/${USER}?status=OPEN`);
    expect(((await openOnly.json()) as { reminders: unknown[] }).reminders).toHaveLength(2);
    const completedOnly = await get(app, `/api/task/reminders/${USER}?status=COMPLETED`);
    expect(((await completedOnly.json()) as { reminders: unknown[] }).reminders).toHaveLength(0);

    const dueSoon = await get(app, `/api/task/reminders/${USER}?dueBefore=2026-12-31`);
    expect(((await dueSoon.json()) as { reminders: Array<{ kind: string }> }).reminders.map((r) => r.kind)).toEqual([
      'RENT',
    ]);
  });

  it('跨字段不变量：DOCUMENT_EXPIRY 必须带证件类别，其余类别禁止携带 → 400 INVALID_INPUT', async () => {
    const { app } = harness();
    await expectRepoRejection(
      postJson(app, `/api/task/reminders/${USER}`, { kind: 'DOCUMENT_EXPIRY', dueAt: '2027-01-01T00:00:00Z' }),
      'INVALID_INPUT',
      400,
    );
    await expectRepoRejection(
      postJson(app, `/api/task/reminders/${USER}`, {
        kind: 'RENT',
        documentType: 'PASSPORT',
        dueAt: '2027-01-01T00:00:00Z',
      }),
      'INVALID_INPUT',
      400,
    );
  });

  it('complete → COMPLETED（幂等重放）；complete 后 cancel → 409 ALREADY_SETTLED', async () => {
    const { app } = harness();
    const created = await postJson(app, `/api/task/reminders/${USER}`, expiryReminder);
    const id = ((await created.json()) as { reminder: { id: string } }).reminder.id;
    const complete = (): Promise<Response> =>
      postJson(app, `/api/task/reminders/${USER}/${id}/complete`, {});
    const cancel = (): Promise<Response> =>
      postJson(app, `/api/task/reminders/${USER}/${id}/cancel`, {});

    const first = await complete();
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { changed: boolean; reminder: { status: string; completedAt: string | null } };
    expect(firstBody.changed).toBe(true);
    expect(firstBody.reminder.status).toBe('COMPLETED');
    expect(firstBody.reminder.completedAt).not.toBeNull();

    const replay = await complete();
    expect(replay.status).toBe(200);
    expect(((await replay.json()) as { changed: boolean }).changed).toBe(false);

    await expectRepoRejection(cancel(), 'ALREADY_SETTLED', 409);
  });

  it('cancel → CANCELLED；complete 已取消的 → 409 ALREADY_SETTLED；不存在的 id → 404', async () => {
    const { app } = harness();
    const created = await postJson(app, `/api/task/reminders/${USER}`, expiryReminder);
    const id = ((await created.json()) as { reminder: { id: string } }).reminder.id;
    await postJson(app, `/api/task/reminders/${USER}/${id}/cancel`, {});
    await expectRepoRejection(
      postJson(app, `/api/task/reminders/${USER}/${id}/complete`, {}),
      'ALREADY_SETTLED',
      409,
    );
    await expectRepoRejection(
      postJson(app, `/api/task/reminders/${USER}/no-such-id/cancel`, {}),
      'NOT_FOUND',
      404,
    );
  });

  it('红线字段 → 400 INVALID_INPUT；非法日历日期由仓储入口拒绝 → 400 INVALID_INPUT', async () => {
    const { app } = harness();
    await expectRepoRejection(
      postJson(app, `/api/task/reminders/${USER}`, { ...expiryReminder, governmentLogin: 'x' }),
      'INVALID_INPUT',
      400,
    );
    // body 原样透传给仓储入口：sDateLike 在形状层拦下回卷日期（2026-02-30），拒绝码 INVALID_INPUT。
    await expectRepoRejection(
      postJson(app, `/api/task/reminders/${USER}`, { kind: 'RENT', documentType: null, dueAt: '2026-02-30' }),
      'INVALID_INPUT',
      400,
    );
  });
});

// ---------------------------------------------------------------------------
// 组合根注入位：memory 默认 / 测试注入 / DATABASE_URL 接线 Prisma
// ---------------------------------------------------------------------------

describe('P4-01 组合根：任务仓储注入位', () => {
  it('test 模式缺省注入 MemoryTaskRepository（真实端口实现，不是 mock 壳）', async () => {
    const { comp } = harness();
    expect(comp.tasks).toBeInstanceOf(MemoryTaskRepository);
    await comp.close();
  });

  it('配置 DATABASE_URL → 接线 PrismaTaskRepository（test 门控路径，与 core 同一判定）', async () => {
    const comp = compose({ NODE_ENV: 'test', DATABASE_URL: 'postgresql://user:pass@localhost:5432/mm_test' });
    expect(comp.tasks).toBeInstanceOf(PrismaTaskRepository);
    await comp.close();
  });

  it('生产组合 → PrismaTaskRepository（绝不回退内存/mock）', async () => {
    const comp = compose({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/mm',
      CRAWLER_SERVICE_URL: 'https://crawlkit.example.internal',
      TRANSLATION_SERVICE_URL: 'https://yishu.example.internal',
      CITY_LOCATION_SERVICE_URL: 'https://clp.example.internal',
    });
    expect(comp.tasks).toBeInstanceOf(PrismaTaskRepository);
    expect(comp.tasks).not.toBeInstanceOf(MemoryTaskRepository);
    await comp.close();
  });
});
