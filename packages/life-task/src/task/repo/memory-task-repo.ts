/**
 * 任务仓储的内存实现（P1-07）—— 测试与本地开发用。
 *
 * 与 PrismaTaskRepository 必须通过同一套契约套件（tests/task-repo.contract.test.ts）。
 * 并发语义与内存 Store（core memory-store.ts）同一立场：JS 单线程下「读 → 判定 → 写」
 * 之间没有 await，即不存在交错窗口；条件更新语义在这里表现为「写前重查状态」，
 * 结论与 Prisma 实现的条件更新（updateMany where state=…）一一对应。
 *
 * 校验入口与 Prisma 实现完全一致：入口 parse*（拒绝返回 INVALID_INPUT），
 * 行即领域对象（写入时已校验），没有第二套映射。
 */

import { applyPackStepTransition, type TaskPack } from '../pack.js';
import type { EvidenceRef } from '../../evidence/ref.js';
import { parseUserContextDto } from '../../context/dto.js';
import type { UserContext } from '../../context/user-context.js';
import {
  type HelpRequest,
  type HelpRequestStatus,
  HELP_REQUEST_STATUS_SCHEMA,
  type Reminder,
  type ReminderStatus,
  newRecordId,
  parseEvidenceRefList,
  parseHelpRequestInput,
  parseReminderInput,
  parseSavedContactInput,
  parseSavedPlaceInput,
  parseTaskCorrectionInput,
  type SavedContact,
  type SavedPlace,
  type TaskCorrection,
} from './records.js';
import { assertTaskKey, assertUserId } from './errors.js';
import {
  canTransitionHelpRequest,
  parseTaskPackInput,
  type CorrectionQuery,
  type EvidenceWriteResult,
  type HelpRequestQuery,
  type RecordWriteResult,
  type ReminderQuery,
  type RemoveResult,
  sameContactContent,
  sameCorrectionContent,
  sameEvidenceContent,
  sameHelpContent,
  samePackContent,
  samePlaceContent,
  sameReminderContent,
  type StatusWriteResult,
  type StepTransitionWriteResult,
  type TaskPackWriteResult,
  type TaskRepository,
  type UserContextWriteResult,
} from './port.js';

const invalidInput = (issues: readonly string[]) => ({ ok: false as const, code: 'INVALID_INPUT' as const, issues });

/**
 * 行形状的枚举收窄说明：内存行在写入入口已被对应 schema 校验（与 Prisma 实现同一入口），
 * 读取侧不再重复收窄 —— 两个实现的读路径语义由契约套件锁定。
 */
export class MemoryTaskRepository implements TaskRepository {
  private readonly contexts = new Map<string, UserContext>();
  private readonly packs = new Map<string, Map<string, TaskPack>>();
  private readonly evidence = new Map<string, Map<string, EvidenceRef[]>>();
  private readonly places = new Map<string, Map<string, SavedPlace>>();
  private readonly contacts = new Map<string, Map<string, SavedContact>>();
  private readonly reminders = new Map<string, Map<string, Reminder>>();
  private readonly corrections = new Map<string, Map<string, TaskCorrection>>();
  private readonly helpRequests = new Map<string, Map<string, HelpRequest>>();

  private recordsOf<K>(map: Map<string, Map<string, K>>, userId: string): Map<string, K> {
    let byUser = map.get(userId);
    if (!byUser) {
      byUser = new Map<string, K>();
      map.set(userId, byUser);
    }
    return byUser;
  }

  private listRecords<K>(map: Map<string, Map<string, K>>, userId: string): K[] {
    return [...(map.get(userId)?.values() ?? [])];
  }

  private evidenceKey(packId: string, stepId: string | null): string {
    return JSON.stringify([packId, stepId]);
  }

  // -- 用户上下文 -----------------------------------------------------------

  async getUserContext(userId: string): Promise<UserContext | null> {
    assertUserId(userId);
    return this.contexts.get(userId) ?? null;
  }

  async putUserContext(userId: string, input: unknown): Promise<UserContextWriteResult> {
    assertUserId(userId);
    const parsed = parseUserContextDto(input);
    if (!parsed.ok) return invalidInput(parsed.issues);
    // 整行替换：上下文没有读改写中间态，最后写入者胜出（与 Prisma upsert 同语义）。
    this.contexts.set(userId, parsed.value);
    return { ok: true, value: parsed.value };
  }

  // -- 任务包 -----------------------------------------------------------

  async createTaskPack(userId: string, input: unknown): Promise<TaskPackWriteResult> {
    assertUserId(userId);
    // 边界入口：隐私红线 → 形状 → 包级不变量（与 Prisma 实现同一入口）。
    const parsed = parseTaskPackInput(input);
    if (!parsed.ok) return invalidInput(parsed.issues);
    const pack = parsed.value;
    const byUser = this.recordsOf(this.packs, userId);
    const existing = byUser.get(pack.id);
    if (existing) {
      return samePackContent(existing, pack)
        ? { ok: true, value: existing, changed: false }
        : { ok: false, code: 'DUPLICATE_ID', issues: [`任务包 ${pack.id} 已存在且内容不同（幂等键冲突）`] };
    }
    byUser.set(pack.id, pack);
    return { ok: true, value: pack, changed: true };
  }

  async getTaskPack(userId: string, packId: string): Promise<TaskPack | null> {
    assertUserId(userId);
    assertTaskKey('任务包 ID', packId);
    return this.packs.get(userId)?.get(packId) ?? null;
  }

  async listTaskPacks(userId: string): Promise<readonly TaskPack[]> {
    assertUserId(userId);
    // Map 插入序 = 创建序（与 Prisma 实现按 created_at 升序同一契约）。
    return this.listRecords(this.packs, userId);
  }

  async transitionTaskStep(
    userId: string,
    packId: string,
    stepId: string,
    nextState: unknown,
    blockedReason?: unknown,
  ): Promise<StepTransitionWriteResult> {
    assertUserId(userId);
    assertTaskKey('任务包 ID', packId);
    assertTaskKey('步骤 ID', stepId);
    const pack = this.packs.get(userId)?.get(packId);
    if (!pack) {
      return { ok: false, code: 'STEP_NOT_FOUND', reason: `任务包 ${packId} 中不存在步骤：${stepId}` };
    }
    // 转移规则唯一来源 = task/state.ts；这里不新增任何规则。
    const result = applyPackStepTransition(pack, stepId, nextState, blockedReason ?? null);
    if (!result.ok) return result;
    if (!result.changed) return { ok: true, step: result.step, changed: false };
    // 写前重查状态的条件更新等价物：整包替换，替换依据是刚读到的快照。
    this.recordsOf(this.packs, userId).set(packId, result.pack);
    return { ok: true, step: result.step, changed: true };
  }

  // -- 任务证据引用 -----------------------------------------------------------

  async putStepEvidence(
    userId: string,
    packId: string,
    stepId: string | null,
    input: unknown,
  ): Promise<EvidenceWriteResult> {
    assertUserId(userId);
    assertTaskKey('任务包 ID', packId);
    if (stepId !== null) assertTaskKey('步骤 ID', stepId);
    // 与 Prisma 实现同一入口：records.ts 的 parseEvidenceRefList（隐私红线 → 形状）。
    const parsed = parseEvidenceRefList(input);
    if (!parsed.ok) return invalidInput(parsed.issues);
    if (!this.packs.get(userId)?.has(packId)) {
      return { ok: false, code: 'NOT_FOUND', issues: [`任务包不存在：${packId}`] };
    }
    const byUser = this.recordsOf(this.evidence, userId);
    const key = this.evidenceKey(packId, stepId);
    const current = byUser.get(key) ?? [];
    if (sameEvidenceContent(current, parsed.value)) {
      return { ok: true, value: current, changed: false };
    }
    byUser.set(key, [...parsed.value]);
    return { ok: true, value: [...parsed.value], changed: true };
  }

  async getStepEvidence(userId: string, packId: string, stepId: string | null): Promise<readonly EvidenceRef[]> {
    assertUserId(userId);
    assertTaskKey('任务包 ID', packId);
    if (stepId !== null) assertTaskKey('步骤 ID', stepId);
    return [...(this.evidence.get(userId)?.get(this.evidenceKey(packId, stepId)) ?? [])];
  }

  // -- 保存的地点 / 联系人 -----------------------------------------------------------

  async savePlace(userId: string, input: unknown): Promise<RecordWriteResult<SavedPlace>> {
    assertUserId(userId);
    const parsed = parseSavedPlaceInput(input);
    if (!parsed.ok) return invalidInput(parsed.issues);
    const id = parsed.value.id ?? newRecordId();
    const byUser = this.recordsOf(this.places, userId);
    const existing = byUser.get(id);
    const candidate: SavedPlace = {
      id,
      kind: parsed.value.kind,
      location: parsed.value.location,
      label: parsed.value.label ?? null,
      createdAt: existing?.createdAt ?? new Date(),
      updatedAt: new Date(),
    };
    if (existing) {
      return samePlaceContent(existing, candidate)
        ? { ok: true, value: existing, changed: false }
        : { ok: false, code: 'DUPLICATE_ID', issues: [`保存地点 ${id} 已存在且内容不同（幂等键冲突）`] };
    }
    byUser.set(id, candidate);
    return { ok: true, value: candidate, changed: true };
  }

  async listSavedPlaces(userId: string): Promise<readonly SavedPlace[]> {
    assertUserId(userId);
    return this.listRecords(this.places, userId);
  }

  async removeSavedPlace(userId: string, id: string): Promise<RemoveResult> {
    assertUserId(userId);
    assertTaskKey('记录 ID', id);
    return { removed: this.places.get(userId)?.delete(id) ?? false };
  }

  async saveContact(userId: string, input: unknown): Promise<RecordWriteResult<SavedContact>> {
    assertUserId(userId);
    const parsed = parseSavedContactInput(input);
    if (!parsed.ok) return invalidInput(parsed.issues);
    const id = parsed.value.id ?? newRecordId();
    const byUser = this.recordsOf(this.contacts, userId);
    const existing = byUser.get(id);
    const candidate: SavedContact = {
      id,
      kind: parsed.value.kind,
      label: parsed.value.label,
      phoneNumber: parsed.value.phoneNumber,
      createdAt: existing?.createdAt ?? new Date(),
      updatedAt: new Date(),
    };
    if (existing) {
      return sameContactContent(existing, candidate)
        ? { ok: true, value: existing, changed: false }
        : { ok: false, code: 'DUPLICATE_ID', issues: [`保存联系人 ${id} 已存在且内容不同（幂等键冲突）`] };
    }
    byUser.set(id, candidate);
    return { ok: true, value: candidate, changed: true };
  }

  async listSavedContacts(userId: string): Promise<readonly SavedContact[]> {
    assertUserId(userId);
    return this.listRecords(this.contacts, userId);
  }

  async removeSavedContact(userId: string, id: string): Promise<RemoveResult> {
    assertUserId(userId);
    assertTaskKey('记录 ID', id);
    return { removed: this.contacts.get(userId)?.delete(id) ?? false };
  }

  // -- 提醒 -----------------------------------------------------------

  async createReminder(userId: string, input: unknown): Promise<RecordWriteResult<Reminder>> {
    assertUserId(userId);
    const parsed = parseReminderInput(input);
    if (!parsed.ok) return invalidInput(parsed.issues);
    const id = parsed.value.id ?? newRecordId();
    const byUser = this.recordsOf(this.reminders, userId);
    const existing = byUser.get(id);
    const candidate: Reminder = {
      id,
      kind: parsed.value.kind,
      label: parsed.value.label ?? null,
      documentType: parsed.value.documentType,
      dueAt: parsed.value.dueAt,
      status: 'OPEN',
      completedAt: null,
      createdAt: existing?.createdAt ?? new Date(),
      updatedAt: new Date(),
    };
    if (existing) {
      return sameReminderContent(existing, candidate)
        ? { ok: true, value: existing, changed: false }
        : { ok: false, code: 'DUPLICATE_ID', issues: [`提醒 ${id} 已存在且内容不同（幂等键冲突）`] };
    }
    byUser.set(id, candidate);
    return { ok: true, value: candidate, changed: true };
  }

  async listReminders(userId: string, query?: ReminderQuery): Promise<readonly Reminder[]> {
    assertUserId(userId);
    return this.listRecords(this.reminders, userId)
      .filter((r) => (query?.status ? r.status === query.status : true))
      .filter((r) => (query?.dueBefore ? r.dueAt.getTime() <= query.dueBefore.getTime() : true))
      .sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  async completeReminder(userId: string, id: string): Promise<StatusWriteResult<Reminder>> {
    return this.settleReminder(userId, id, 'COMPLETED');
  }

  async cancelReminder(userId: string, id: string): Promise<StatusWriteResult<Reminder>> {
    return this.settleReminder(userId, id, 'CANCELLED');
  }

  /** 条件更新等价物：只有仍处 OPEN 的行能被完结；重放同一结论幂等。 */
  private settleReminder(userId: string, id: string, to: Extract<ReminderStatus, 'COMPLETED' | 'CANCELLED'>): StatusWriteResult<Reminder> {
    assertUserId(userId);
    assertTaskKey('记录 ID', id);
    const current = this.reminders.get(userId)?.get(id);
    if (!current) return { ok: false, code: 'NOT_FOUND', issues: [`提醒不存在：${id}`] };
    if (current.status === to) return { ok: true, value: current, changed: false };
    if (current.status !== 'OPEN') {
      return { ok: false, code: 'ALREADY_SETTLED', issues: [`提醒 ${id} 已是 ${current.status}，不能改道 ${to}`] };
    }
    const next: Reminder = { ...current, status: to, completedAt: to === 'COMPLETED' ? new Date() : null, updatedAt: new Date() };
    this.recordsOf(this.reminders, userId).set(id, next);
    return { ok: true, value: next, changed: true };
  }

  // -- 纠错 -----------------------------------------------------------

  async addTaskCorrection(userId: string, input: unknown): Promise<RecordWriteResult<TaskCorrection>> {
    assertUserId(userId);
    const parsed = parseTaskCorrectionInput(input);
    if (!parsed.ok) return invalidInput(parsed.issues);
    const id = parsed.value.id ?? newRecordId();
    const byUser = this.recordsOf(this.corrections, userId);
    const existing = byUser.get(id);
    const candidate: TaskCorrection = {
      id,
      packId: parsed.value.packId,
      stepId: parsed.value.stepId ?? null,
      reason: parsed.value.reason,
      note: parsed.value.note ?? null,
      status: 'PENDING',
      createdAt: existing?.createdAt ?? new Date(),
      resolvedAt: null,
    };
    if (existing) {
      return sameCorrectionContent(existing, candidate)
        ? { ok: true, value: existing, changed: false }
        : { ok: false, code: 'DUPLICATE_ID', issues: [`纠错记录 ${id} 已存在且内容不同（幂等键冲突）`] };
    }
    byUser.set(id, candidate);
    return { ok: true, value: candidate, changed: true };
  }

  async listTaskCorrections(userId: string, query?: CorrectionQuery): Promise<readonly TaskCorrection[]> {
    assertUserId(userId);
    return this.listRecords(this.corrections, userId).filter((c) =>
      query?.status ? c.status === query.status : true,
    );
  }

  async resolveTaskCorrection(
    userId: string,
    id: string,
    resolution: 'CONFIRMED' | 'DISMISSED',
  ): Promise<StatusWriteResult<TaskCorrection>> {
    assertUserId(userId);
    assertTaskKey('记录 ID', id);
    if (resolution !== 'CONFIRMED' && resolution !== 'DISMISSED') {
      return { ok: false, code: 'INVALID_INPUT', issues: ['复核结论只能是 CONFIRMED | DISMISSED'] };
    }
    const current = this.corrections.get(userId)?.get(id);
    if (!current) return { ok: false, code: 'NOT_FOUND', issues: [`纠错记录不存在：${id}`] };
    if (current.status === resolution) return { ok: true, value: current, changed: false };
    if (current.status !== 'PENDING') {
      return { ok: false, code: 'ALREADY_SETTLED', issues: [`纠错记录 ${id} 已按 ${current.status} 复核，不可改判`] };
    }
    const next: TaskCorrection = { ...current, status: resolution, resolvedAt: new Date() };
    this.recordsOf(this.corrections, userId).set(id, next);
    return { ok: true, value: next, changed: true };
  }

  // -- 人工协助 -----------------------------------------------------------

  async createHelpRequest(userId: string, input: unknown): Promise<RecordWriteResult<HelpRequest>> {
    assertUserId(userId);
    const parsed = parseHelpRequestInput(input);
    if (!parsed.ok) return invalidInput(parsed.issues);
    const id = parsed.value.id ?? newRecordId();
    const byUser = this.recordsOf(this.helpRequests, userId);
    const existing = byUser.get(id);
    const candidate: HelpRequest = {
      id,
      packId: parsed.value.packId ?? null,
      stepId: parsed.value.stepId ?? null,
      summary: parsed.value.summary,
      location: parsed.value.location ?? null,
      preferredLanguage: parsed.value.preferredLanguage ?? null,
      status: 'OPEN',
      createdAt: existing?.createdAt ?? new Date(),
      updatedAt: new Date(),
      resolvedAt: null,
    };
    if (existing) {
      return sameHelpContent(existing, candidate)
        ? { ok: true, value: existing, changed: false }
        : { ok: false, code: 'DUPLICATE_ID', issues: [`协助请求 ${id} 已存在且内容不同（幂等键冲突）`] };
    }
    byUser.set(id, candidate);
    return { ok: true, value: candidate, changed: true };
  }

  async listHelpRequests(userId: string, query?: HelpRequestQuery): Promise<readonly HelpRequest[]> {
    assertUserId(userId);
    return this.listRecords(this.helpRequests, userId).filter((h) =>
      query?.status ? h.status === query.status : true,
    );
  }

  async transitionHelpRequest(
    userId: string,
    id: string,
    nextStatus: HelpRequestStatus,
  ): Promise<StatusWriteResult<HelpRequest>> {
    assertUserId(userId);
    assertTaskKey('记录 ID', id);
    // nextStatus 形状由 HELP_REQUEST_STATUS_SCHEMA 收窄（非法字符串 → INVALID_INPUT）。
    const shape = HELP_REQUEST_STATUS_SCHEMA.parse(nextStatus);
    if (!shape.ok) return { ok: false, code: 'INVALID_INPUT', issues: shape.issues };
    const target = shape.value;
    const current = this.helpRequests.get(userId)?.get(id);
    if (!current) return { ok: false, code: 'NOT_FOUND', issues: [`协助请求不存在：${id}`] };
    if (!canTransitionHelpRequest(current.status, target)) {
      return {
        ok: false,
        code: 'ILLEGAL_STATUS',
        issues: [`协助请求状态迁移不合法：${current.status} → ${target}（CLOSED 为终态）`],
      };
    }
    if (current.status === target) return { ok: true, value: current, changed: false };
    const next: HelpRequest = {
      ...current,
      status: target,
      updatedAt: new Date(),
      resolvedAt: target === 'CLOSED' ? (current.resolvedAt ?? new Date()) : current.resolvedAt,
    };
    this.recordsOf(this.helpRequests, userId).set(id, next);
    return { ok: true, value: next, changed: true };
  }
}
