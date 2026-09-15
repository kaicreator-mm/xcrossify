/**
 * 任务仓储契约套件（P1-07）—— MemoryTaskRepository 与 PrismaTaskRepository
 * 必须通过同一套断言（与 core 的 store-contract.test.ts 同一模式）。
 *
 * 覆盖（对应 P1-08 递延的 persistence mapping 用例）：
 *   - 往返：UserContext（经 parseUserContextDto）、TaskPack（经 parseTaskPack）、
 *     证据引用、地点/联系人/提醒/纠错/协助请求，读回一律是运行时校验后的领域对象；
 *   - 非法拒绝：隐私红线键、形状、跨字段不变量、非法状态串 —— 确定性拒绝码，不落库；
 *   - 并发写：并发创建同一包 / 并发转移同一步骤 / 并发完结同一提醒 /
 *     并发复核同一条纠错 —— 唯一结论落地，其余幂等或确定性拒绝（P0-03 语义）。
 *
 * 隔离：套件内所有键都带本次运行的 runTag（用户标识命名空间），
 * 用例之间用递增序号互不共享行；Prisma 侧由 prisma-task-repo.contract.test.ts
 * 按 runTag 清理。
 */

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  HELP_SUMMARY_MAX_LENGTH,
  CORRECTION_NOTE_MAX_LENGTH,
  InvalidTaskKeyError,
  MemoryTaskRepository,
  summarizeTaskPack,
  type TaskRepository,
} from '../src/index.js';

// ---------------------------------------------------------------------------
// 契约套件（两个实现共用）
// ---------------------------------------------------------------------------

/**
 * 跑整套契约断言。makeRepo 每次返回一个仓储实例（内存实现每次全新；
 * Prisma 实现共享同一客户端、靠 runTag 命名空间隔离行）。
 */
export function runTaskRepositoryContractSuite(
  makeRepo: () => Promise<TaskRepository>,
  opts: { runTag: string },
): void {
  let seq = 0;
  const nextId = (): string => `${opts.runTag}s${(seq += 1)}`;
  const userOf = (n: string): string => `${opts.runTag}u${n}`;

  /** 局部 describe 封装（输出按套件分组，两个实现可分辨）。 */
  const suite = (name: string, fn: () => void): void => describe(`${opts.runTag} ${name}`, fn);

  /** DTO 形状的合法用户上下文（持久化形状权威 = parseUserContextDto）。 */
  const contextDto = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    preferredLanguage: 'en',
    nationality: null,
    arrivalDate: '2026-09-01',
    locations: {
      current: null,
      home: { provider: 'city-location', id: `poi-${nextId()}`, label: 'Home address' },
      office: null,
    },
    sim: { state: 'READY', providerLabel: 'Ooredoo' },
    payment: { state: 'READY', availableMethods: ['CASH'] },
    ...overrides,
  });

  /** 合法五步任务包。 */
  const packInput = (
    packId: string,
    overrides: { version?: number; titleKey?: string; steps?: unknown[] } = {},
  ): Record<string, unknown> => ({
    id: packId,
    version: overrides.version ?? 1,
    titleKey: overrides.titleKey ?? 'pack.first72',
    steps:
      overrides.steps ??
      ['s1', 's2', 's3', 's4', 's5'].map((id, i) => ({
        id,
        packId,
        order: i + 1,
        titleKey: `step.${i + 1}`,
        state: 'TODO',
        blockedReason: null,
      })),
  });

  const evidenceInput = (evidenceId: string): Record<string, unknown> => ({
    evidenceId,
    kind: 'LOCATION',
    sourceRef: 'https://example.invalid/source',
    observedAt: '2026-09-01T00:00:00Z',
    expiresAt: null,
    labelKey: 'evidence.location',
  });

  suite('用户上下文', () => {
    it('DTO 往返：写入后读回经 parseUserContextDto 的领域对象', async () => {
      const repo = await makeRepo();
      const userId = userOf(`ctx-${nextId()}`);
      expect(await repo.getUserContext(userId)).toBeNull();

      const put = await repo.putUserContext(userId, contextDto());
      expect(put.ok).toBe(true);

      const got = await repo.getUserContext(userId);
      expect(got).not.toBeNull();
      expect(got?.arrivalDate?.toISOString()).toBe('2026-09-01T00:00:00.000Z');
      expect(got?.preferredLanguage).toBe('en');
      expect(got?.locations.home?.provider).toBe('city-location');
      expect(got?.sim.state).toBe('READY');
      expect(got?.payment.availableMethods).toEqual(['CASH']);

      // 整行替换：第二次写入覆盖（最后写入者胜出），不含第一行的残值。
      const second = await repo.putUserContext(userId, contextDto({
        sim: { state: 'NOT_READY' },
        locations: { current: null, home: null, office: null },
      }));
      expect(second.ok).toBe(true);
      const after = await repo.getUserContext(userId);
      expect(after?.sim.state).toBe('NOT_READY');
      expect(after?.locations.home).toBeNull();
    });

    it('非法输入确定性拒绝且不落库（隐私红线 / 形状 / 域校验）', async () => {
      const repo = await makeRepo();
      const userId = userOf(`ctx-bad-${nextId()}`);

      const smuggled = await repo.putUserContext(userId, contextDto({ password: 'hunter2' }));
      expect(smuggled).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
      expect(rejectionIssues(smuggled).join(';')).toContain('password');
      expect(await repo.getUserContext(userId)).toBeNull();

      const badLanguage = await repo.putUserContext(userId, contextDto({ preferredLanguage: 'fr' }));
      expect(badLanguage).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

      const badDate = await repo.putUserContext(userId, contextDto({ arrivalDate: '2026-02-30' }));
      expect(badDate).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

      const badNation = await repo.putUserContext(userId, contextDto({ nationality: 'mm' }));
      expect(badNation).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

      const badReadiness = await repo.putUserContext(userId, contextDto({ sim: { state: 'WHATEVER' } }));
      expect(badReadiness).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

      // 非法键：InvalidTaskKeyError（调用方编码错误）
      await expect(repo.putUserContext('not a key', contextDto())).rejects.toBeInstanceOf(InvalidTaskKeyError);
    });
  });

  suite('任务包', () => {
    it('创建与读取往返：步骤按 order、BLOCKED 理由随行、进度现算', async () => {
      const repo = await makeRepo();
      const userId = userOf(`pack-${nextId()}`);
      const packId = `p-${nextId()}`;
      const blocked = {
        id: 's5',
        packId,
        order: 5,
        titleKey: 'step.5',
        state: 'BLOCKED',
        blockedReason: 'missing document',
      };
      const input = packInput(packId, { steps: [
        { id: 's1', packId, order: 1, titleKey: 'step.1', state: 'DONE', blockedReason: null },
        { id: 's2', packId, order: 2, titleKey: 'step.2', state: 'IN_PROGRESS', blockedReason: null },
        { id: 's3', packId, order: 3, titleKey: 'step.3', state: 'TODO', blockedReason: null },
        { id: 's4', packId, order: 4, titleKey: 'step.4', state: 'TODO', blockedReason: null },
        blocked,
      ] });

      const created = await repo.createTaskPack(userId, input);
      expect(created).toMatchObject({ ok: true, changed: true });

      const got = await repo.getTaskPack(userId, packId);
      expect(got?.steps.map((s) => s.id)).toEqual(['s1', 's2', 's3', 's4', 's5']);
      expect(got?.steps[4]).toMatchObject({ state: 'BLOCKED', blockedReason: 'missing document' });
      const progress = got ? summarizeTaskPack(got) : null;
      expect(progress).toMatchObject({ total: 5, done: 1, blocked: 1, currentStepId: 's2' });

      const list = await repo.listTaskPacks(userId);
      expect(list.map((p) => p.id)).toEqual([packId]);
    });

    it('非法输入拒绝：重复步骤 ID / 顺序不连续 / 隐私红线键 / 空步骤', async () => {
      const repo = await makeRepo();
      const userId = userOf(`pack-bad-${nextId()}`);
      const packId = `p-${nextId()}`;

      const dup = packInput(packId, { steps: [
        { id: 's1', packId, order: 1, titleKey: 'a', state: 'TODO', blockedReason: null },
        { id: 's1', packId, order: 2, titleKey: 'b', state: 'TODO', blockedReason: null },
      ] });
      expect(await repo.createTaskPack(userId, dup)).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

      const gap = packInput(packId, { steps: [
        { id: 's1', packId, order: 1, titleKey: 'a', state: 'TODO', blockedReason: null },
        { id: 's2', packId, order: 3, titleKey: 'b', state: 'TODO', blockedReason: null },
      ] });
      expect(await repo.createTaskPack(userId, gap)).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

      const smuggled = { ...packInput(packId), password: 'hunter2' };
      expect(await repo.createTaskPack(userId, smuggled)).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

      expect(await repo.createTaskPack(userId, { id: packId, version: 1, titleKey: 'x', steps: [] }))
        .toMatchObject({ ok: false, code: 'INVALID_INPUT' });

      expect(await repo.getTaskPack(userId, packId)).toBeNull();
    });

    it('幂等创建：同内容重复写入 changed=false；同键不同内容 DUPLICATE_ID', async () => {
      const repo = await makeRepo();
      const userId = userOf(`pack-idem-${nextId()}`);
      const packId = `p-${nextId()}`;
      const input = packInput(packId);

      expect(await repo.createTaskPack(userId, input)).toMatchObject({ ok: true, changed: true });
      const replay = await repo.createTaskPack(userId, packInput(packId));
      expect(replay).toMatchObject({ ok: true, changed: false });
      expect((await repo.listTaskPacks(userId)).length).toBe(1);

      const conflict = await repo.createTaskPack(userId, packInput(packId, { version: 2 }));
      expect(conflict).toMatchObject({ ok: false, code: 'DUPLICATE_ID' });
    });

    it('并发创建同一包：唯一结论落地，其余幂等命中', async () => {
      const repo = await makeRepo();
      const userId = userOf(`pack-race-${nextId()}`);
      const packId = `p-${nextId()}`;
      const input = packInput(packId);

      const results = await Promise.all(
        Array.from({ length: 6 }, () => repo.createTaskPack(userId, packInput(packId))),
      );
      expect(oks(results, '并发创建').filter((r) => r.changed).length).toBe(1);
      expect((await repo.listTaskPacks(userId)).length).toBe(1);
    });
  });

  suite('步骤状态转移', () => {
    it('合法路径推进；非法转移与缺失理由给确定性拒绝码', async () => {
      const repo = await makeRepo();
      const userId = userOf(`step-${nextId()}`);
      const packId = `p-${nextId()}`;
      await repo.createTaskPack(userId, packInput(packId));

      const start = await repo.transitionTaskStep(userId, packId, 's1', 'IN_PROGRESS');
      expect(start).toMatchObject({ ok: true, changed: true, step: { state: 'IN_PROGRESS' } });

      const done = await repo.transitionTaskStep(userId, packId, 's1', 'DONE');
      expect(done).toMatchObject({ ok: true, changed: true, step: { state: 'DONE' } });

      // DONE 不可隐式重开（提示走纠错记录）
      const reopen = await repo.transitionTaskStep(userId, packId, 's1', 'TODO');
      expect(reopen).toMatchObject({ ok: false, code: 'ILLEGAL_TRANSITION' });
      expect(reopen.ok === false && /纠错/.test(reopen.reason)).toBe(true);

      // BLOCKED 必须带非空理由
      const noReason = await repo.transitionTaskStep(userId, packId, 's2', 'BLOCKED');
      expect(noReason).toMatchObject({ ok: false, code: 'BLOCKING_REASON_REQUIRED' });

      const blocked = await repo.transitionTaskStep(userId, packId, 's2', 'BLOCKED', 'waiting for SIM');
      expect(blocked).toMatchObject({ ok: true, changed: true, step: { state: 'BLOCKED', blockedReason: 'waiting for SIM' } });

      // 离开 BLOCKED 时理由被清空（不允许残留）
      const unblock = await repo.transitionTaskStep(userId, packId, 's2', 'IN_PROGRESS');
      expect(unblock).toMatchObject({ ok: true, changed: true, step: { state: 'IN_PROGRESS', blockedReason: null } });

      // 幂等重复：changed=false，不产生第二次写
      const repeat = await repo.transitionTaskStep(userId, packId, 's2', 'IN_PROGRESS');
      expect(repeat).toMatchObject({ ok: true, changed: false });

      const unknownState = await repo.transitionTaskStep(userId, packId, 's2', 'NOPE');
      expect(unknownState).toMatchObject({ ok: false, code: 'UNKNOWN_STATE' });

      const unknownStep = await repo.transitionTaskStep(userId, packId, 'nope', 'DONE');
      expect(unknownStep).toMatchObject({ ok: false, code: 'STEP_NOT_FOUND' });
    });

    it('并发转移同一步骤：恰好一次 changed=true，终态一致且合法', async () => {
      const repo = await makeRepo();
      const userId = userOf(`step-race-${nextId()}`);
      const packId = `p-${nextId()}`;
      await repo.createTaskPack(userId, packInput(packId));

      const results = await Promise.all(
        Array.from({ length: 8 }, () => repo.transitionTaskStep(userId, packId, 's3', 'IN_PROGRESS')),
      );
      expect(oks(results, '并发转移').filter((r) => r.changed).length).toBe(1);

      const pack = await repo.getTaskPack(userId, packId);
      expect(pack?.steps.find((s) => s.id === 's3')?.state).toBe('IN_PROGRESS');
    });

    it('并发冲突方向：序列化后的非法转移被确定性拒绝而不是覆盖', async () => {
      const repo = await makeRepo();
      const userId = userOf(`step-conflict-${nextId()}`);
      const packId = `p-${nextId()}`;
      await repo.createTaskPack(userId, packInput(packId));

      // s4 从 TODO 同时发起 DONE 与 BLOCKED：两个方向按某种顺序串行化后，
      // 后到者必须重读重判 —— 要么合法落地，要么确定性拒绝，绝不允许部分写。
      const results = await Promise.all([
        repo.transitionTaskStep(userId, packId, 's4', 'DONE'),
        repo.transitionTaskStep(userId, packId, 's4', 'BLOCKED', 'no internet'),
      ]);
      const pack = await repo.getTaskPack(userId, packId);
      const state = pack?.steps.find((s) => s.id === 's4')?.state;
      expect(['DONE', 'BLOCKED']).toContain(state);
      for (const r of results) {
        if (r.ok) {
          expect(r.step.state === 'DONE' || r.step.state === 'BLOCKED').toBe(true);
        } else {
          expect(['ILLEGAL_TRANSITION', 'BLOCKING_REASON_REQUIRED']).toContain(r.code);
        }
      }
      if (state === 'BLOCKED') {
        expect(pack?.steps.find((s) => s.id === 's4')?.blockedReason).toBe('no internet');
      }
    });
  });

  suite('任务证据引用', () => {
    it('整组替换往返：读写经 EVIDENCE_REF_LIST_SCHEMA，同组重复幂等', async () => {
      const repo = await makeRepo();
      const userId = userOf(`ev-${nextId()}`);
      const packId = `p-${nextId()}`;
      await repo.createTaskPack(userId, packInput(packId));

      const refs = [evidenceInput('card-1'), { ...evidenceInput('card-2'), observedAt: null }];
      const put = await repo.putStepEvidence(userId, packId, 's1', refs);
      expect(put).toMatchObject({ ok: true, changed: true });

      const got = await repo.getStepEvidence(userId, packId, 's1');
      // 批内顺序不是契约：同批行 createdAt 相同，(createdAt, id) 的 id 段是随机 UUID，
      // 两个实现都合法。内容按 evidenceId 排序后比较，字段按 ID 定位断言。
      expect(got.map((r) => r.evidenceId).sort()).toEqual(['card-1', 'card-2']);
      const card1 = got.find((r) => r.evidenceId === 'card-1');
      const card2 = got.find((r) => r.evidenceId === 'card-2');
      expect(card1?.observedAt?.toISOString()).toBe('2026-09-01T00:00:00.000Z');
      expect(card2?.observedAt).toBeNull();
      expect(card1?.labelKey).toBe('evidence.location');

      const replay = await repo.putStepEvidence(userId, packId, 's1',
        [evidenceInput('card-1'), { ...evidenceInput('card-2'), observedAt: null }]);
      expect(replay).toMatchObject({ ok: true, changed: false });

      const replaced = await repo.putStepEvidence(userId, packId, 's1', [evidenceInput('card-3')]);
      expect(replaced).toMatchObject({ ok: true, changed: true });
      expect((await repo.getStepEvidence(userId, packId, 's1')).map((r) => r.evidenceId)).toEqual(['card-3']);

      // 包级与步骤级是两个独立的桶
      expect(await repo.getStepEvidence(userId, packId, null)).toEqual([]);
      await repo.putStepEvidence(userId, packId, null, [evidenceInput('card-pack')]);
      expect((await repo.getStepEvidence(userId, packId, null)).map((r) => r.evidenceId)).toEqual(['card-pack']);
      expect((await repo.getStepEvidence(userId, packId, 's1')).map((r) => r.evidenceId)).toEqual(['card-3']);
    });

    it('非法与缺失：隐私红线键拒绝、超量拒绝、包不存在 NOT_FOUND', async () => {
      const repo = await makeRepo();
      const userId = userOf(`ev-bad-${nextId()}`);
      const packId = `p-${nextId()}`;
      await repo.createTaskPack(userId, packInput(packId));

      const smuggled = await repo.putStepEvidence(userId, packId, 's1', [
        { ...evidenceInput('card-x'), password: 'hunter2' },
      ]);
      expect(smuggled).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
      expect(await repo.getStepEvidence(userId, packId, 's1')).toEqual([]);

      const tooMany = await repo.putStepEvidence(userId, packId, 's1',
        Array.from({ length: 25 }, (_, i) => evidenceInput(`card-${i}`)));
      expect(tooMany).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

      const missing = await repo.putStepEvidence(userId, `p-${nextId()}`, null, [evidenceInput('card-1')]);
      expect(missing).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    });
  });

  suite('保存的地点与联系人', () => {
    it('地点：幂等保存 / 冲突 / 列表 / 删除', async () => {
      const repo = await makeRepo();
      const userId = userOf(`place-${nextId()}`);

      const first = await repo.savePlace(userId, {
        id: `place-${nextId()}`,
        kind: 'HOME',
        location: { provider: 'city-location', id: 'poi-home', label: 'Home' },
        label: 'My flat',
      });
      expectOk(first);
      expect(first.value.location.id).toBe('poi-home');

      const sameId = first.value.id;
      const replay = await repo.savePlace(userId, {
        id: sameId,
        kind: 'HOME',
        location: { provider: 'city-location', id: 'poi-home', label: 'Home' },
        label: 'My flat',
      });
      expect(replay).toMatchObject({ ok: true, changed: false });

      const conflict = await repo.savePlace(userId, {
        id: sameId,
        kind: 'HOME',
        location: { provider: 'city-location', id: 'poi-elsewhere' },
      });
      expect(conflict).toMatchObject({ ok: false, code: 'DUPLICATE_ID' });

      await repo.savePlace(userId, { kind: 'HOTEL', location: { provider: 'city-location', id: 'poi-hotel' } });
      expect((await repo.listSavedPlaces(userId)).length).toBe(2);

      expect(await repo.removeSavedPlace(userId, sameId)).toEqual({ removed: true });
      expect(await repo.removeSavedPlace(userId, sameId)).toEqual({ removed: false });
      expect((await repo.listSavedPlaces(userId)).length).toBe(1);
    });

    it('联系人：号码形状校验拒绝字母；往返与删除', async () => {
      const repo = await makeRepo();
      const userId = userOf(`contact-${nextId()}`);

      const badPhone = await repo.saveContact(userId, {
        kind: 'LANDLORD',
        label: 'Mr. Maung',
        phoneNumber: 'call me maybe',
      });
      expect(badPhone).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

      const saved = await repo.saveContact(userId, {
        id: `contact-${nextId()}`,
        kind: 'LANDLORD',
        label: 'Mr. Maung',
        phoneNumber: '+95 1 234 5678',
      });
      expectOk(saved);

      const list = await repo.listSavedContacts(userId);
      expect(list.map((c) => c.phoneNumber)).toEqual(['+95 1 234 5678']);
      expect(await repo.removeSavedContact(userId, saved.value.id)).toEqual({ removed: true });
    });
  });

  suite('提醒', () => {
    it('创建与查询：证件类别不变量 / dueBefore 过滤 / dueAt 升序', async () => {
      const repo = await makeRepo();
      const userId = userOf(`rem-${nextId()}`);

      const noDoc = await repo.createReminder(userId, {
        kind: 'DOCUMENT_EXPIRY',
        documentType: null,
        dueAt: '2026-10-01',
      });
      expect(noDoc).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

      const strayDoc = await repo.createReminder(userId, {
        kind: 'RENT',
        documentType: 'PASSPORT',
        dueAt: '2026-10-01',
      });
      expect(strayDoc).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

      const visa = await repo.createReminder(userId, {
        kind: 'DOCUMENT_EXPIRY',
        documentType: 'VISA_OR_STAY',
        dueAt: '2026-10-15',
      });
      expectOk(visa);
      expect(visa.value.status).toBe('OPEN');
      expect(visa.value.completedAt).toBeNull();

      await repo.createReminder(userId, { kind: 'RENT', documentType: null, dueAt: '2026-10-01' });
      await repo.createReminder(userId, { kind: 'INTERNET', documentType: null, dueAt: '2026-09-25' });

      const all = await repo.listReminders(userId);
      expect(all.map((r) => r.kind)).toEqual(['INTERNET', 'RENT', 'DOCUMENT_EXPIRY']);

      const dueSoon = await repo.listReminders(userId, { dueBefore: new Date('2026-10-02T00:00:00Z') });
      expect(dueSoon.map((r) => r.kind)).toEqual(['INTERNET', 'RENT']);

      const open = await repo.listReminders(userId, { status: 'OPEN' });
      expect(open.length).toBe(3);
    });

    it('完结语义：幂等重放 / 已定不可改道 / 并发完结只成功一次', async () => {
      const repo = await makeRepo();
      const userId = userOf(`rem-settle-${nextId()}`);

      const a = await repo.createReminder(userId, { kind: 'RENT', documentType: null, dueAt: '2026-10-01' });
      const b = await repo.createReminder(userId, { kind: 'SIM_DATA', documentType: null, dueAt: '2026-10-02' });
      expectOk(a);
      expectOk(b);

      const done = await repo.completeReminder(userId, a.value.id);
      expectOk(done);
      expect(done.value.completedAt).not.toBeNull();

      const replay = await repo.completeReminder(userId, a.value.id);
      expect(replay).toMatchObject({ ok: true, changed: false });

      const flipped = await repo.cancelReminder(userId, a.value.id);
      expect(flipped).toMatchObject({ ok: false, code: 'ALREADY_SETTLED' });

      const cancelled = await repo.cancelReminder(userId, b.value.id);
      expect(cancelled).toMatchObject({ ok: true, changed: true });
      expect(await repo.completeReminder(userId, b.value.id)).toMatchObject({ ok: false, code: 'ALREADY_SETTLED' });

      // 并发完结同一条：条件更新保证唯一结论
      const c = await repo.createReminder(userId, { kind: 'OTHER', documentType: null, dueAt: '2026-10-03' });
      expectOk(c);
      const races = await Promise.all(
        Array.from({ length: 5 }, () => repo.completeReminder(userId, c.value.id)),
      );
      for (const r of races) expect(r.ok).toBe(true);
      expect(races.filter((r) => r.ok && r.changed).length).toBe(1);
      const finalState = await repo.listReminders(userId, { status: 'COMPLETED' });
      expect(finalState.map((r) => r.id)).toContain(c.value.id);
    });
  });

  suite('纠错', () => {
    it('append-only 创建与一次性复核：幂等重放 / 不可改判 / 并发复核唯一结论', async () => {
      const repo = await makeRepo();
      const userId = userOf(`corr-${nextId()}`);
      const packId = `p-${nextId()}`;
      await repo.createTaskPack(userId, packInput(packId));

      const tooLong = await repo.addTaskCorrection(userId, {
        packId,
        stepId: 's1',
        reason: 'STALE',
        note: 'x'.repeat(CORRECTION_NOTE_MAX_LENGTH + 1),
      });
      expect(tooLong).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

      const badReason = await repo.addTaskCorrection(userId, { packId, reason: 'WHY_NOT' });
      expect(badReason).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

      const smuggled = await repo.addTaskCorrection(userId, { packId, reason: 'STALE', passport: 'P1234567' });
      expect(smuggled).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

      const added = await repo.addTaskCorrection(userId, {
        packId,
        stepId: 's1',
        reason: 'STALE',
        note: 'the market moved',
      });
      expectOk(added);
      expect(added.value.status).toBe('PENDING');
      expect(added.value.resolvedAt).toBeNull();

      const confirmed = await repo.resolveTaskCorrection(userId, added.value.id, 'CONFIRMED');
      expectOk(confirmed);
      expect(confirmed.value.resolvedAt).not.toBeNull();

      const replay = await repo.resolveTaskCorrection(userId, added.value.id, 'CONFIRMED');
      expect(replay).toMatchObject({ ok: true, changed: false });
      expect(await repo.resolveTaskCorrection(userId, added.value.id, 'DISMISSED'))
        .toMatchObject({ ok: false, code: 'ALREADY_SETTLED' });

      // 并发互斥复核：恰好一个结论落地，另一个确定性 ALREADY_SETTLED
      const second = await repo.addTaskCorrection(userId, { packId, reason: 'WRONG_PLACE' });
      expectOk(second);
      const races = await Promise.all([
        repo.resolveTaskCorrection(userId, second.value.id, 'CONFIRMED'),
        repo.resolveTaskCorrection(userId, second.value.id, 'DISMISSED'),
      ]);
      const winners = races.filter((r) => r.ok && r.changed);
      expect(winners.length).toBe(1);
      const losers = races.filter((r) => !r.ok);
      expect(losers.length).toBe(1);
      expect(losers[0]).toMatchObject({ ok: false, code: 'ALREADY_SETTLED' });
      // 落库结论 = 胜出方实际写入的那一个。Prisma 实现的两个复核在不同连接上真并发，
      // 谁先拿到条件更新（updateMany where status='PENDING'）由时序决定，双方都合法
      // —— 断言必须跟随胜出方，不能假定 CONFIRMED 必胜。此前硬编码查 CONFIRMED
      // 列表，DISMISSED 胜出时误报（即 P1-06 报告的一次不可复现失败
      // 「纠错 > 并发复核唯一结论」；实现的条件更新本身没有竞态窗口）。
      const winner = winners[0];
      if (!winner?.ok) throw new Error('并发复核必须有唯一胜出结论');
      const stored = await repo.listTaskCorrections(userId, { status: winner.value.status });
      expect(stored.map((c) => c.id)).toContain(second.value.id);
    });
  });

  suite('人工协助', () => {
    it('创建与前向流转：CLOSED 终态 / resolvedAt 只落一次 / 幂等重放', async () => {
      const repo = await makeRepo();
      const userId = userOf(`help-${nextId()}`);
      const packId = `p-${nextId()}`;
      await repo.createTaskPack(userId, packInput(packId));

      const orphanStep = await repo.createHelpRequest(userId, {
        stepId: 's1',
        summary: 'SIM registration failed',
      });
      expect(orphanStep).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

      const smuggled = await repo.createHelpRequest(userId, {
        summary: 'help',
        otp: '123456',
      });
      expect(smuggled).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

      const tooLong = await repo.createHelpRequest(userId, { summary: 'x'.repeat(HELP_SUMMARY_MAX_LENGTH + 1) });
      expect(tooLong).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

      const created = await repo.createHelpRequest(userId, {
        packId,
        stepId: 's1',
        summary: 'SIM registration failed at counter',
        location: { provider: 'city-location', id: 'poi-shop' },
        preferredLanguage: 'en',
      });
      expectOk(created);
      expect(created.value.status).toBe('OPEN');

      const started = await repo.transitionHelpRequest(userId, created.value.id, 'IN_PROGRESS');
      expect(started).toMatchObject({ ok: true, changed: true });
      const repeat = await repo.transitionHelpRequest(userId, created.value.id, 'IN_PROGRESS');
      expect(repeat).toMatchObject({ ok: true, changed: false });

      const closed = await repo.transitionHelpRequest(userId, created.value.id, 'CLOSED');
      expectOk(closed);
      const resolvedAt = closed.value.resolvedAt;
      expect(resolvedAt).not.toBeNull();

      const reopen = await repo.transitionHelpRequest(userId, created.value.id, 'OPEN');
      expect(reopen).toMatchObject({ ok: false, code: 'ILLEGAL_STATUS' });

      const closeAgain = await repo.transitionHelpRequest(userId, created.value.id, 'CLOSED');
      expectOk(closeAgain);
      expect(closeAgain.value.resolvedAt?.getTime()).toBe(resolvedAt?.getTime());

      const openList = await repo.listHelpRequests(userId, { status: 'OPEN' });
      expect(openList.length).toBe(0);
    });

    it('非法状态串拒绝；并发流转唯一结论', async () => {
      const repo = await makeRepo();
      const userId = userOf(`help-race-${nextId()}`);
      const created = await repo.createHelpRequest(userId, { summary: 'landlord dispute' });
      expectOk(created);

      // 边界纵深：类型层挡住的非法字面量，运行时仍必须确定性拒绝
      // （HTTP 边界不经类型检查就能把任意串送进来）。
      const bad = await repo.transitionHelpRequest(userId, created.value.id, 'MAYBE' as never);
      expect(bad).toMatchObject({ ok: false, code: 'INVALID_INPUT' });

      const races = await Promise.all(
        Array.from({ length: 4 }, () => repo.transitionHelpRequest(userId, created.value.id, 'CLOSED')),
      );
      for (const r of races) expect(r.ok).toBe(true);
      expect(races.filter((r) => r.ok && r.changed).length).toBe(1);
      expect((await repo.listHelpRequests(userId, { status: 'CLOSED' })).length).toBe(1);
    });
  });

  suite('键形状', () => {
    it('非法键抛 InvalidTaskKeyError（调用方编码错误）', async () => {
      const repo = await makeRepo();
      await expect(repo.getUserContext('has space')).rejects.toBeInstanceOf(InvalidTaskKeyError);
      await expect(repo.getTaskPack(userOf('key-1'), '')).rejects.toBeInstanceOf(InvalidTaskKeyError);
      await expect(repo.listReminders('BAD KEY')).rejects.toBeInstanceOf(InvalidTaskKeyError);
    });
  });
}

/**
 * 断言成功并收窄到成功分支（拒绝时把完整结果抛出来，方便定位是哪个实现偏了）。
 */
function expectOk<T extends { ok: boolean }>(
  r: T,
  label = '',
): asserts r is Extract<T, { ok: true }> {
  expect(r.ok, `${label} ${JSON.stringify(r)}`).toBe(true);
  if (!r.ok) throw new Error(`期望成功的结果${label}`);
}

/**
 * 断言一组结果全部成功并收窄到成功分支（asserts 函数不能用在 map 里，
 * 并发用例用本辅助先收窄再过滤 changed）。
 */
function oks<T extends { ok: boolean }>(rs: readonly T[], label = ''): Extract<T, { ok: true }>[] {
  return rs.map((r) => {
    expectOk(r, label);
    return r;
  }) as Extract<T, { ok: true }>[];
}

/** 辅助断言：从拒绝结果里取 issue 文本列表。 */
function rejectionIssues(r: { ok: boolean; issues?: readonly string[] }): readonly string[] {
  return r.ok ? [] : (r.issues ?? []);
}

// 内存实现即刻跑一遍共享契约套件（Prisma 侧见 prisma-task-repo.contract.test.ts）
describe('MemoryTaskRepository 契约（共享套件）', () => {
  runTaskRepositoryContractSuite(
    async () => new MemoryTaskRepository(),
    { runTag: `mem-${randomUUID().slice(0, 8)}` },
  );
});
