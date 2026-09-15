/**
 * 任务仓储的 Prisma 实现（P1-07）—— 生产持久化。
 *
 * 存储边界（铁律 9）的唯一让渡点：
 *   - PrismaClient 由组合根（apps/api 的 P4-01 接线）或测试构造后注入；
 *     本文件只经 @xcrossify/core 的公开桶文件拿到客户端类型与 Prisma 命名空间常量
 *    （DbNull），不深导入 generated 目录、不自己建连接；
 *   - 表结构是 P1-06 的存储投影（prisma/schema.prisma 的 P1-06 节），
 *     领域形状与校验入口全部来自已冻结契约（parseUserContextDto / parseTaskPack /
 *     records.ts 的 parse*Input / EVIDENCE_REF_LIST_SCHEMA），不用 cast 充当校验；
 *
 * P0-03 并发语义（与 core Store 同一立场）：
 *   - 幂等创建：唯一约束（(user_id, id) 复合主键）兜底，冲突后重读胜出方，
 *     内容一致 → 幂等命中（changed=false），内容不同 → DUPLICATE_ID；
 *   - 读改写（步骤转移 / 提醒完结 / 纠错复核 / 协助流转）：条件更新
 *    （where 带当前状态）作为并发闸门，条件不成立重读重判，有界收敛；
 *   - 交互事务（建包含步骤、证据整组替换）整体包在 withTaskWriteRetry 里，
 *     事务内唯一约束冲突会中止整个事务（Postgres 25P02），只能整事务重放
 *    （retryUniqueViolation: true）；
 *   - 读取路径行形状收窄失败 → MalformedTaskRowError（fail-closed，不静默跳过）。
 */

import { Prisma, type PrismaClient } from '@xcrossify/core';
import {
  assertTaskKey,
  assertUserId,
  isUniqueViolation,
  MAX_TASK_CONVERGE_ATTEMPTS,
  MalformedTaskRowError,
  withTaskWriteRetry,
  WriteConflictExhaustedError,
} from './errors.js';
import { parseTaskPack, type TaskPack } from '../pack.js';
import { transitionStepState } from '../state.js';
import { EVIDENCE_REF_LIST_SCHEMA, type EvidenceRef } from '../../evidence/ref.js';
import { LOCATION_REF_SCHEMA, type LocationRef } from '../../context/location-ref.js';
import { SUPPORTED_LANGUAGE_SCHEMA, type SupportedLanguage } from '../../context/language.js';
import { type Schema } from '../../validators/schema.js';
import { parseUserContextDto, toUserContextDto } from '../../context/dto.js';
import type { UserContext } from '../../context/user-context.js';
import {
  CORRECTION_REASON_SCHEMA,
  CORRECTION_STATUS_SCHEMA,
  DOCUMENT_TYPE_SCHEMA,
  HELP_REQUEST_STATUS_SCHEMA,
  newRecordId,
  parseEvidenceRefList,
  parseHelpRequestInput,
  parseReminderInput,
  parseSavedContactInput,
  parseSavedPlaceInput,
  parseTaskCorrectionInput,
  reminderInvariantIssues,
  REMINDER_KIND_SCHEMA,
  REMINDER_STATUS_SCHEMA,
  SAVED_CONTACT_KIND_SCHEMA,
  SAVED_PLACE_KIND_SCHEMA,
  type HelpRequest,
  type HelpRequestStatus,
  type Reminder,
  type ReminderStatus,
  type SavedContact,
  type SavedPlace,
  type TaskCorrection,
} from './records.js';
import {
  canTransitionHelpRequest,
  parseTaskPackInput,
  sameContactContent,
  sameCorrectionContent,
  sameEvidenceContent,
  sameHelpContent,
  samePackContent,
  samePlaceContent,
  sameReminderContent,
  type CorrectionQuery,
  type EvidenceWriteResult,
  type HelpRequestQuery,
  type RecordWriteResult,
  type ReminderQuery,
  type RemoveResult,
  type StatusWriteResult,
  type StepTransitionWriteResult,
  type TaskPackWriteResult,
  type TaskRepository,
  type UserContextWriteResult,
} from './port.js';

// ---------------------------------------------------------------------------
// 行 → 领域对象的运行时收窄（不用 cast 充当校验）
// ---------------------------------------------------------------------------

/** 枚举列收窄：绕过仓储写入的脏值在这里 fail-closed。 */
function enumField<T extends string>(
  schema: Schema<T>,
  raw: string,
  entity: string,
  column: string,
): T {
  const parsed = schema.parse(raw);
  if (!parsed.ok) throw new MalformedTaskRowError(entity, `${column}: ${parsed.issues.join('；')}`);
  return parsed.value;
}

/** 可空枚举列收窄。 */
function nullableEnumField<T extends string>(
  schema: Schema<T>,
  raw: string | null,
  entity: string,
  column: string,
): T | null {
  return raw === null ? null : enumField(schema, raw, entity, column);
}

/** JSON 列 → LocationRef：形状不对即认为该行被绕过仓储写入。 */
function locationRefOfJson(raw: unknown, entity: string, column: string): LocationRef | null {
  if (raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new MalformedTaskRowError(entity, `${column} 不是 JSON 对象`);
  }
  const parsed = LOCATION_REF_SCHEMA.parse(raw);
  if (!parsed.ok) throw new MalformedTaskRowError(entity, `${column}: ${parsed.issues.join('；')}`);
  return parsed.value;
}

/** 非空 JSON 列 → LocationRef：NULL 行值在这里是脏数据，不是合法引用。 */
function requiredLocationRefOfJson(raw: unknown, entity: string, column: string): LocationRef {
  const ref = locationRefOfJson(raw, entity, column);
  if (ref === null) throw new MalformedTaskRowError(entity, `${column} 为空（该列不可空）`);
  return ref;
}

/** LocationRef → JSON 写入值：显式逐键构造（不加键、不丢键）。 */
function locationJsonOf(ref: LocationRef): Prisma.InputJsonObject {
  return ref.label === undefined
    ? { provider: ref.provider, id: ref.id }
    : { provider: ref.provider, id: ref.id, label: ref.label };
}

/** 可空 JSON 列写入值：空引用必须显式落 NULL（DbNull），不能留残值。 */
function nullableLocationJsonInput(ref: LocationRef | null): Prisma.InputJsonObject | typeof Prisma.DbNull {
  return ref === null ? Prisma.DbNull : locationJsonOf(ref);
}

function userContextFromRow(row: {
  preferredLanguage: string;
  nationality: string | null;
  arrivalDate: Date | null;
  currentLocation: unknown;
  homeLocation: unknown;
  officeLocation: unknown;
  simState: string;
  simProviderLabel: string | null;
  paymentState: string;
  paymentMethods: string[];
}): UserContext {
  const shape = {
    preferredLanguage: row.preferredLanguage,
    nationality: row.nationality,
    arrivalDate: row.arrivalDate === null ? null : row.arrivalDate.toISOString(),
    locations: {
      current: locationRefOfJson(row.currentLocation, 'user_contexts', 'current_location'),
      home: locationRefOfJson(row.homeLocation, 'user_contexts', 'home_location'),
      office: locationRefOfJson(row.officeLocation, 'user_contexts', 'office_location'),
    },
    sim: { state: row.simState, providerLabel: row.simProviderLabel ?? undefined },
    payment: { state: row.paymentState, availableMethods: [...row.paymentMethods] },
  };
  // 持久化形状权威：读取与写入走同一个 parseUserContextDto。
  const parsed = parseUserContextDto(shape);
  if (!parsed.ok) throw new MalformedTaskRowError('user_contexts', parsed.issues.join('；'));
  return parsed.value;
}

/** task_packs + task_steps 行 → TaskPack（order 升序；读取经 parseTaskPack）。 */
function packFromRows(
  packRow: { id: string; version: number; titleKey: string },
  stepRows: readonly {
    id: string;
    packId: string;
    order: number;
    titleKey: string;
    state: string;
    blockedReason: string | null;
  }[],
): TaskPack {
  const steps = [...stepRows]
    .sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((row) => ({
      id: row.id,
      packId: row.packId,
      order: row.order,
      titleKey: row.titleKey,
      state: row.state,
      blockedReason: row.blockedReason,
    }));
  const parsed = parseTaskPack({
    id: packRow.id,
    version: packRow.version,
    titleKey: packRow.titleKey,
    steps,
  });
  if (!parsed.ok) throw new MalformedTaskRowError('task_packs/task_steps', parsed.issues.join('；'));
  return parsed.value;
}

function savedPlaceFromRow(row: {
  id: string;
  kind: string;
  location: unknown;
  label: string | null;
  createdAt: Date;
  updatedAt: Date;
}): SavedPlace {
  return {
    id: row.id,
    kind: enumField(SAVED_PLACE_KIND_SCHEMA, row.kind, 'saved_places', 'kind'),
    location: requiredLocationRefOfJson(row.location, 'saved_places', 'location'),
    label: row.label,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function savedContactFromRow(row: {
  id: string;
  kind: string;
  label: string;
  phoneNumber: string;
  createdAt: Date;
  updatedAt: Date;
}): SavedContact {
  return {
    id: row.id,
    kind: enumField(SAVED_CONTACT_KIND_SCHEMA, row.kind, 'saved_contacts', 'kind'),
    label: row.label,
    phoneNumber: row.phoneNumber,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function reminderFromRow(row: {
  id: string;
  kind: string;
  label: string | null;
  documentType: string | null;
  dueAt: Date;
  status: string;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): Reminder {
  const kind = enumField(REMINDER_KIND_SCHEMA, row.kind, 'reminders', 'kind');
  const status = enumField(REMINDER_STATUS_SCHEMA, row.status, 'reminders', 'status');
  const documentType = nullableEnumField(DOCUMENT_TYPE_SCHEMA, row.documentType, 'reminders', 'document_type');
  // 跨字段不变量与写入入口同一份（documentType 只随 DOCUMENT_EXPIRY 携带）。
  const issues = reminderInvariantIssues({ kind, documentType });
  if (issues.length > 0) throw new MalformedTaskRowError('reminders', issues.join('；'));
  return {
    id: row.id,
    kind,
    label: row.label,
    documentType,
    dueAt: row.dueAt,
    status,
    completedAt: row.completedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function correctionFromRow(row: {
  id: string;
  packId: string;
  stepId: string | null;
  reason: string;
  note: string | null;
  status: string;
  createdAt: Date;
  resolvedAt: Date | null;
}): TaskCorrection {
  return {
    id: row.id,
    packId: row.packId,
    stepId: row.stepId,
    reason: enumField(CORRECTION_REASON_SCHEMA, row.reason, 'task_corrections', 'reason'),
    note: row.note,
    status: enumField(CORRECTION_STATUS_SCHEMA, row.status, 'task_corrections', 'status'),
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
  };
}

function helpRequestFromRow(row: {
  id: string;
  packId: string | null;
  stepId: string | null;
  summary: string;
  location: unknown;
  preferredLanguage: string | null;
  status: string;
  createdAt: Date;
  updatedAt: Date;
  resolvedAt: Date | null;
}): HelpRequest {
  return {
    id: row.id,
    packId: row.packId,
    stepId: row.stepId,
    summary: row.summary,
    location: locationRefOfJson(row.location, 'help_requests', 'location'),
    preferredLanguage:
      row.preferredLanguage === null
        ? null
        : enumField(SUPPORTED_LANGUAGE_SCHEMA, row.preferredLanguage, 'help_requests', 'preferred_language'),
    status: enumField(HELP_REQUEST_STATUS_SCHEMA, row.status, 'help_requests', 'status'),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    resolvedAt: row.resolvedAt,
  };
}

/** task_evidence_refs 行组 → EvidenceRef[]（写入顺序按 createdAt,id 稳定）。 */
function evidenceFromRows(
  rows: readonly {
    evidenceId: string;
    kind: string;
    sourceRef: string;
    observedAt: Date | null;
    expiresAt: Date | null;
    labelKey: string | null;
  }[],
): readonly EvidenceRef[] {
  const parsed = EVIDENCE_REF_LIST_SCHEMA.parse(
    rows.map((row) => ({
      evidenceId: row.evidenceId,
      kind: row.kind,
      sourceRef: row.sourceRef,
      observedAt: row.observedAt,
      expiresAt: row.expiresAt,
      labelKey: row.labelKey ?? undefined,
    })),
  );
  if (!parsed.ok) throw new MalformedTaskRowError('task_evidence_refs', parsed.issues.join('；'));
  return parsed.value;
}

const invalidInput = (issues: readonly string[]) =>
  ({ ok: false as const, code: 'INVALID_INPUT' as const, issues });

/**
 * 任务仓储 —— Prisma 生产实现（表见 prisma/schema.prisma P1-06 节）。
 */
export class PrismaTaskRepository implements TaskRepository {
  constructor(private readonly client: PrismaClient) {}

  // -- 用户上下文 -----------------------------------------------------------

  async getUserContext(userId: string): Promise<UserContext | null> {
    assertUserId(userId);
    const row = await this.client.userContext.findUnique({ where: { userId } });
    return row ? userContextFromRow(row) : null;
  }

  async putUserContext(userId: string, input: unknown): Promise<UserContextWriteResult> {
    assertUserId(userId);
    const parsed = parseUserContextDto(input);
    if (!parsed.ok) return invalidInput(parsed.issues);
    const context = parsed.value;
    const dto = toUserContextDto(context);
    const data = {
      preferredLanguage: dto.preferredLanguage,
      nationality: dto.nationality,
      arrivalDate: dto.arrivalDate === null ? null : new Date(dto.arrivalDate),
      currentLocation: nullableLocationJsonInput(dto.locations.current),
      homeLocation: nullableLocationJsonInput(dto.locations.home),
      officeLocation: nullableLocationJsonInput(dto.locations.office),
      simState: dto.sim.state,
      simProviderLabel: dto.sim.providerLabel ?? null,
      paymentState: dto.payment.state,
      paymentMethods: [...dto.payment.availableMethods],
    };
    // 整行替换（最后写入者胜出）：没有读改写中间态，upsert 由主键兜底，
    // 事务写冲突仍有界重放。
    await withTaskWriteRetry(() =>
      this.client.userContext.upsert({ where: { userId }, create: { userId, ...data }, update: data }),
    );
    return { ok: true, value: context };
  }

  // -- 任务包 -----------------------------------------------------------

  async createTaskPack(userId: string, input: unknown): Promise<TaskPackWriteResult> {
    assertUserId(userId);
    // 边界入口：隐私红线 → 形状 → 包级不变量（与内存实现同一入口）。
    // 行读取（packFromRows）仍走 parseTaskPack：行内没有未审查的输入键位。
    const parsed = parseTaskPackInput(input);
    if (!parsed.ok) return invalidInput(parsed.issues);
    const pack = parsed.value;
    // 包行 + 步骤行是一个原子单位（部分建包比失败更糟），整体可重放：
    // 并发撞 (user_id, id) 主键会中止事务，由 retryUniqueViolation 整事务重放，
    // 重放后走上方幂等分支。
    return withTaskWriteRetry(
      () =>
        this.client.$transaction(async (tx) => {
          const existingPack = await tx.taskPack.findUnique({
            where: { userId_id: { userId, id: pack.id } },
          });
          if (existingPack) {
            const stepRows = await tx.taskStep.findMany({
              where: { userId, packId: pack.id },
              orderBy: [{ order: 'asc' }, { id: 'asc' }],
            });
            const existing = packFromRows(existingPack, stepRows);
            return samePackContent(existing, pack)
              ? { ok: true, value: existing, changed: false }
              : {
                  ok: false,
                  code: 'DUPLICATE_ID',
                  issues: [`任务包 ${pack.id} 已存在且内容不同（幂等键冲突）`],
                };
          }
          await tx.taskPack.create({
            data: { userId, id: pack.id, version: pack.version, titleKey: pack.titleKey },
          });
          await tx.taskStep.createMany({
            data: pack.steps.map((step) => ({
              userId,
              packId: pack.id,
              id: step.id,
              order: step.order,
              titleKey: step.titleKey,
              state: step.state,
              blockedReason: step.blockedReason,
            })),
          });
          return { ok: true, value: pack, changed: true };
        }),
      { retryUniqueViolation: true },
    );
  }

  async getTaskPack(userId: string, packId: string): Promise<TaskPack | null> {
    assertUserId(userId);
    assertTaskKey('任务包 ID', packId);
    const packRow = await this.client.taskPack.findUnique({
      where: { userId_id: { userId, id: packId } },
    });
    if (!packRow) return null;
    const stepRows = await this.client.taskStep.findMany({
      where: { userId, packId },
      orderBy: [{ order: 'asc' }, { id: 'asc' }],
    });
    return packFromRows(packRow, stepRows);
  }

  async listTaskPacks(userId: string): Promise<readonly TaskPack[]> {
    assertUserId(userId);
    // 两条查询取全量（包 + 该用户全部步骤），不做每包一查的 N+1。
    const packRows = await this.client.taskPack.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    if (packRows.length === 0) return [];
    const stepRows = await this.client.taskStep.findMany({
      where: { userId },
      orderBy: [{ order: 'asc' }, { id: 'asc' }],
    });
    const stepsByPack = new Map<string, typeof stepRows>();
    for (const step of stepRows) {
      const list = stepsByPack.get(step.packId);
      if (list) list.push(step);
      else stepsByPack.set(step.packId, [step]);
    }
    return packRows.map((packRow) => packFromRows(packRow, stepsByPack.get(packRow.id) ?? []));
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
    return withTaskWriteRetry(async () => {
      // 条件更新收敛循环：state 即并发闸门 —— 只有「读到的那个状态」还能被迁移；
      // 条件不成立说明并发对手已改写，重读重判（幂等命中或确定性拒绝码）。
      for (let attempt = 1; ; attempt += 1) {
        const row = await this.client.taskStep.findUnique({
          where: { userId_packId_id: { userId, packId, id: stepId } },
        });
        if (!row) {
          return {
            ok: false,
            code: 'STEP_NOT_FOUND',
            reason: `任务包 ${packId} 中不存在步骤：${stepId}`,
          };
        }
        // 转移规则唯一来源 = task/state.ts（UNKNOWN_STATE / ILLEGAL_TRANSITION /
        // BLOCKING_REASON_* 全部沿用冻结词汇；行内脏状态串在这里得到 UNKNOWN_STATE，
        // 与「非法输入」同一确定性出口）。
        const decision = transitionStepState({
          from: row.state,
          to: nextState,
          blockedReason: blockedReason ?? null,
          currentBlockedReason: row.blockedReason,
        });
        if (!decision.ok) return decision;
        const nextStep = {
          id: row.id,
          packId: row.packId,
          order: row.order,
          titleKey: row.titleKey,
          state: decision.state,
          blockedReason: decision.blockedReason,
        };
        if (!decision.changed) return { ok: true, step: nextStep, changed: false };
        const applied = await this.client.taskStep.updateMany({
          where: { userId, packId, id: stepId, state: row.state },
          data: { state: decision.state, blockedReason: decision.blockedReason },
        });
        if (applied.count === 1) return { ok: true, step: nextStep, changed: true };
        if (attempt >= MAX_TASK_CONVERGE_ATTEMPTS) {
          throw new WriteConflictExhaustedError(
            attempt,
            new Error(`步骤状态始终被并发改写：${userId}/${packId}/${stepId} -> ${String(nextState)}`),
          );
        }
      }
    });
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
    // 与内存实现同一入口：records.ts 的 parseEvidenceRefList（隐私红线 → 形状）。
    const parsed = parseEvidenceRefList(input);
    if (!parsed.ok) return invalidInput(parsed.issues);
    if ((await this.client.taskPack.count({ where: { userId, id: packId } })) === 0) {
      return { ok: false, code: 'NOT_FOUND', issues: [`任务包不存在：${packId}`] };
    }
    const currentRows = await this.client.taskEvidenceRef.findMany({
      where: { userId, packId, stepId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const current = evidenceFromRows(currentRows);
    if (sameEvidenceContent(current, parsed.value)) {
      return { ok: true, value: current, changed: false };
    }
    // 整组替换是原子单位：先删后建在同一事务里，整体可重放。
    await withTaskWriteRetry(
      () =>
        this.client.$transaction(async (tx) => {
          await tx.taskEvidenceRef.deleteMany({ where: { userId, packId, stepId } });
          await tx.taskEvidenceRef.createMany({
            data: parsed.value.map((ref) => ({
              userId,
              id: newRecordId(),
              packId,
              stepId,
              evidenceId: ref.evidenceId,
              kind: ref.kind,
              sourceRef: ref.sourceRef,
              observedAt: ref.observedAt,
              expiresAt: ref.expiresAt,
              labelKey: ref.labelKey ?? null,
            })),
          });
        }),
      { retryUniqueViolation: true },
    );
    return { ok: true, value: [...parsed.value], changed: true };
  }

  async getStepEvidence(userId: string, packId: string, stepId: string | null): Promise<readonly EvidenceRef[]> {
    assertUserId(userId);
    assertTaskKey('任务包 ID', packId);
    if (stepId !== null) assertTaskKey('步骤 ID', stepId);
    const rows = await this.client.taskEvidenceRef.findMany({
      where: { userId, packId, stepId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return evidenceFromRows(rows);
  }

  // -- 保存的地点 / 联系人 -----------------------------------------------------------

  async savePlace(userId: string, input: unknown): Promise<RecordWriteResult<SavedPlace>> {
    assertUserId(userId);
    const parsed = parseSavedPlaceInput(input);
    if (!parsed.ok) return invalidInput(parsed.issues);
    const id = parsed.value.id ?? newRecordId();
    try {
      const created = await this.client.savedPlace.create({
        data: {
          userId,
          id,
          kind: parsed.value.kind,
          location: locationJsonOf(parsed.value.location),
          label: parsed.value.label ?? null,
        },
      });
      return { ok: true, value: savedPlaceFromRow(created), changed: true };
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // 并发撞幂等键：重读胜出方 —— 内容一致是幂等命中，内容不同是确定性冲突。
      const raced = await this.client.savedPlace.findUnique({ where: { userId_id: { userId, id } } });
      if (!raced) throw err; // 胜出方回滚：按原冲突上抛，调用方可整操作重试
      const existing = savedPlaceFromRow(raced);
      return samePlaceContent(existing, {
        ...existing,
        kind: parsed.value.kind,
        location: parsed.value.location,
        label: parsed.value.label ?? null,
      })
        ? { ok: true, value: existing, changed: false }
        : { ok: false, code: 'DUPLICATE_ID', issues: [`保存地点 ${id} 已存在且内容不同（幂等键冲突）`] };
    }
  }

  async listSavedPlaces(userId: string): Promise<readonly SavedPlace[]> {
    assertUserId(userId);
    const rows = await this.client.savedPlace.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map((row) => savedPlaceFromRow(row));
  }

  async removeSavedPlace(userId: string, id: string): Promise<RemoveResult> {
    assertUserId(userId);
    assertTaskKey('记录 ID', id);
    const removed = await this.client.savedPlace.deleteMany({ where: { userId, id } });
    return { removed: removed.count === 1 };
  }

  async saveContact(userId: string, input: unknown): Promise<RecordWriteResult<SavedContact>> {
    assertUserId(userId);
    const parsed = parseSavedContactInput(input);
    if (!parsed.ok) return invalidInput(parsed.issues);
    const id = parsed.value.id ?? newRecordId();
    try {
      const created = await this.client.savedContact.create({
        data: {
          userId,
          id,
          kind: parsed.value.kind,
          label: parsed.value.label,
          phoneNumber: parsed.value.phoneNumber,
        },
      });
      return { ok: true, value: savedContactFromRow(created), changed: true };
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      const raced = await this.client.savedContact.findUnique({ where: { userId_id: { userId, id } } });
      if (!raced) throw err;
      const existing = savedContactFromRow(raced);
      return sameContactContent(existing, {
        ...existing,
        kind: parsed.value.kind,
        label: parsed.value.label,
        phoneNumber: parsed.value.phoneNumber,
      })
        ? { ok: true, value: existing, changed: false }
        : { ok: false, code: 'DUPLICATE_ID', issues: [`保存联系人 ${id} 已存在且内容不同（幂等键冲突）`] };
    }
  }

  async listSavedContacts(userId: string): Promise<readonly SavedContact[]> {
    assertUserId(userId);
    const rows = await this.client.savedContact.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map((row) => savedContactFromRow(row));
  }

  async removeSavedContact(userId: string, id: string): Promise<RemoveResult> {
    assertUserId(userId);
    assertTaskKey('记录 ID', id);
    const removed = await this.client.savedContact.deleteMany({ where: { userId, id } });
    return { removed: removed.count === 1 };
  }

  // -- 提醒 -----------------------------------------------------------

  async createReminder(userId: string, input: unknown): Promise<RecordWriteResult<Reminder>> {
    assertUserId(userId);
    const parsed = parseReminderInput(input);
    if (!parsed.ok) return invalidInput(parsed.issues);
    const id = parsed.value.id ?? newRecordId();
    try {
      const created = await this.client.reminder.create({
        data: {
          userId,
          id,
          kind: parsed.value.kind,
          label: parsed.value.label ?? null,
          documentType: parsed.value.documentType,
          dueAt: parsed.value.dueAt,
          status: 'OPEN',
          completedAt: null,
        },
      });
      return { ok: true, value: reminderFromRow(created), changed: true };
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      const raced = await this.client.reminder.findUnique({ where: { userId_id: { userId, id } } });
      if (!raced) throw err;
      const existing = reminderFromRow(raced);
      return sameReminderContent(existing, {
        ...existing,
        kind: parsed.value.kind,
        label: parsed.value.label ?? null,
        documentType: parsed.value.documentType,
        dueAt: parsed.value.dueAt,
      })
        ? { ok: true, value: existing, changed: false }
        : { ok: false, code: 'DUPLICATE_ID', issues: [`提醒 ${id} 已存在且内容不同（幂等键冲突）`] };
    }
  }

  async listReminders(userId: string, query?: ReminderQuery): Promise<readonly Reminder[]> {
    assertUserId(userId);
    const rows = await this.client.reminder.findMany({
      where: {
        userId,
        ...(query?.status ? { status: query.status } : {}),
        ...(query?.dueBefore ? { dueAt: { lte: query.dueBefore } } : {}),
      },
      orderBy: [{ dueAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map((row) => reminderFromRow(row));
  }

  async completeReminder(userId: string, id: string): Promise<StatusWriteResult<Reminder>> {
    return this.settleReminder(userId, id, 'COMPLETED');
  }

  async cancelReminder(userId: string, id: string): Promise<StatusWriteResult<Reminder>> {
    return this.settleReminder(userId, id, 'CANCELLED');
  }

  /** OPEN → 终态：条件更新（status: 'OPEN' 即闸门），重放同一结论幂等。 */
  private async settleReminder(
    userId: string,
    id: string,
    to: Extract<ReminderStatus, 'COMPLETED' | 'CANCELLED'>,
  ): Promise<StatusWriteResult<Reminder>> {
    assertUserId(userId);
    assertTaskKey('记录 ID', id);
    return withTaskWriteRetry(async () => {
      for (let attempt = 1; ; attempt += 1) {
        const row = await this.client.reminder.findUnique({ where: { userId_id: { userId, id } } });
        if (!row) return { ok: false, code: 'NOT_FOUND', issues: [`提醒不存在：${id}`] };
        if (row.status === to) return { ok: true, value: reminderFromRow(row), changed: false };
        if (row.status !== 'OPEN') {
          const current = reminderFromRow(row);
          return {
            ok: false,
            code: 'ALREADY_SETTLED',
            issues: [`提醒 ${id} 已是 ${current.status}，不能改道 ${to}`],
          };
        }
        const applied = await this.client.reminder.updateMany({
          where: { userId, id, status: 'OPEN' },
          data: { status: to, ...(to === 'COMPLETED' ? { completedAt: new Date() } : {}) },
        });
        if (applied.count === 1) {
          const fresh = await this.client.reminder.findUnique({ where: { userId_id: { userId, id } } });
          if (fresh) return { ok: true, value: reminderFromRow(fresh), changed: true };
        }
        if (attempt >= MAX_TASK_CONVERGE_ATTEMPTS) {
          throw new WriteConflictExhaustedError(
            attempt,
            new Error(`提醒状态始终被并发改写：${userId}/${id} -> ${to}`),
          );
        }
      }
    });
  }

  // -- 纠错 -----------------------------------------------------------

  async addTaskCorrection(userId: string, input: unknown): Promise<RecordWriteResult<TaskCorrection>> {
    assertUserId(userId);
    const parsed = parseTaskCorrectionInput(input);
    if (!parsed.ok) return invalidInput(parsed.issues);
    const id = parsed.value.id ?? newRecordId();
    try {
      const created = await this.client.taskCorrection.create({
        data: {
          userId,
          id,
          packId: parsed.value.packId,
          stepId: parsed.value.stepId ?? null,
          reason: parsed.value.reason,
          note: parsed.value.note ?? null,
          status: 'PENDING',
          resolvedAt: null,
        },
      });
      return { ok: true, value: correctionFromRow(created), changed: true };
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      const raced = await this.client.taskCorrection.findUnique({ where: { userId_id: { userId, id } } });
      if (!raced) throw err;
      const existing = correctionFromRow(raced);
      return sameCorrectionContent(existing, {
        ...existing,
        packId: parsed.value.packId,
        stepId: parsed.value.stepId ?? null,
        reason: parsed.value.reason,
        note: parsed.value.note ?? null,
      })
        ? { ok: true, value: existing, changed: false }
        : { ok: false, code: 'DUPLICATE_ID', issues: [`纠错记录 ${id} 已存在且内容不同（幂等键冲突）`] };
    }
  }

  async listTaskCorrections(userId: string, query?: CorrectionQuery): Promise<readonly TaskCorrection[]> {
    assertUserId(userId);
    const rows = await this.client.taskCorrection.findMany({
      where: { userId, ...(query?.status ? { status: query.status } : {}) },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map((row) => correctionFromRow(row));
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
    return withTaskWriteRetry(async () => {
      for (let attempt = 1; ; attempt += 1) {
        const row = await this.client.taskCorrection.findUnique({ where: { userId_id: { userId, id } } });
        if (!row) return { ok: false, code: 'NOT_FOUND', issues: [`纠错记录不存在：${id}`] };
        if (row.status === resolution) {
          return { ok: true, value: correctionFromRow(row), changed: false };
        }
        if (row.status !== 'PENDING') {
          const current = correctionFromRow(row);
          return {
            ok: false,
            code: 'ALREADY_SETTLED',
            issues: [`纠错记录 ${id} 已按 ${current.status} 复核，不可改判`],
          };
        }
        const applied = await this.client.taskCorrection.updateMany({
          where: { userId, id, status: 'PENDING' },
          data: { status: resolution, resolvedAt: new Date() },
        });
        if (applied.count === 1) {
          const fresh = await this.client.taskCorrection.findUnique({ where: { userId_id: { userId, id } } });
          if (fresh) return { ok: true, value: correctionFromRow(fresh), changed: true };
        }
        if (attempt >= MAX_TASK_CONVERGE_ATTEMPTS) {
          throw new WriteConflictExhaustedError(
            attempt,
            new Error(`纠错结论始终被并发改写：${userId}/${id} -> ${resolution}`),
          );
        }
      }
    });
  }

  // -- 人工协助 -----------------------------------------------------------

  async createHelpRequest(userId: string, input: unknown): Promise<RecordWriteResult<HelpRequest>> {
    assertUserId(userId);
    const parsed = parseHelpRequestInput(input);
    if (!parsed.ok) return invalidInput(parsed.issues);
    const id = parsed.value.id ?? newRecordId();
    try {
      const created = await this.client.helpRequest.create({
        data: {
          userId,
          id,
          packId: parsed.value.packId ?? null,
          stepId: parsed.value.stepId ?? null,
          summary: parsed.value.summary,
          // 建行一次成型：可空 JSON 缺省即 NULL。
          location: parsed.value.location === null ? undefined : locationJsonOf(parsed.value.location),
          preferredLanguage: parsed.value.preferredLanguage ?? null,
          status: 'OPEN',
          resolvedAt: null,
        },
      });
      return { ok: true, value: helpRequestFromRow(created), changed: true };
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      const raced = await this.client.helpRequest.findUnique({ where: { userId_id: { userId, id } } });
      if (!raced) throw err;
      const existing = helpRequestFromRow(raced);
      return sameHelpContent(existing, {
        ...existing,
        packId: parsed.value.packId ?? null,
        stepId: parsed.value.stepId ?? null,
        summary: parsed.value.summary,
        location: parsed.value.location,
        preferredLanguage: parsed.value.preferredLanguage ?? null,
      })
        ? { ok: true, value: existing, changed: false }
        : { ok: false, code: 'DUPLICATE_ID', issues: [`协助请求 ${id} 已存在且内容不同（幂等键冲突）`] };
    }
  }

  async listHelpRequests(userId: string, query?: HelpRequestQuery): Promise<readonly HelpRequest[]> {
    assertUserId(userId);
    const rows = await this.client.helpRequest.findMany({
      where: { userId, ...(query?.status ? { status: query.status } : {}) },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map((row) => helpRequestFromRow(row));
  }

  async transitionHelpRequest(
    userId: string,
    id: string,
    nextStatus: HelpRequestStatus,
  ): Promise<StatusWriteResult<HelpRequest>> {
    assertUserId(userId);
    assertTaskKey('记录 ID', id);
    const shape = HELP_REQUEST_STATUS_SCHEMA.parse(nextStatus);
    if (!shape.ok) return { ok: false, code: 'INVALID_INPUT', issues: shape.issues };
    const target = shape.value;
    return withTaskWriteRetry(async () => {
      for (let attempt = 1; ; attempt += 1) {
        const row = await this.client.helpRequest.findUnique({ where: { userId_id: { userId, id } } });
        if (!row) return { ok: false, code: 'NOT_FOUND', issues: [`协助请求不存在：${id}`] };
        // 行内状态先经 schema 收窄（脏值 fail-closed），再判迁移合法性。
        const currentStatus = enumField(HELP_REQUEST_STATUS_SCHEMA, row.status, 'help_requests', 'status');
        if (!canTransitionHelpRequest(currentStatus, target)) {
          return {
            ok: false,
            code: 'ILLEGAL_STATUS',
            issues: [`协助请求状态迁移不合法：${currentStatus} → ${target}（CLOSED 为终态）`],
          };
        }
        if (currentStatus === target) {
          return { ok: true, value: helpRequestFromRow(row), changed: false };
        }
        const applied = await this.client.helpRequest.updateMany({
          where: { userId, id, status: row.status },
          data: {
            status: target,
            ...(target === 'CLOSED' && row.resolvedAt === null ? { resolvedAt: new Date() } : {}),
          },
        });
        if (applied.count === 1) {
          const fresh = await this.client.helpRequest.findUnique({ where: { userId_id: { userId, id } } });
          if (fresh) return { ok: true, value: helpRequestFromRow(fresh), changed: true };
        }
        if (attempt >= MAX_TASK_CONVERGE_ATTEMPTS) {
          throw new WriteConflictExhaustedError(
            attempt,
            new Error(`协助请求状态始终被并发改写：${userId}/${id} -> ${target}`),
          );
        }
      }
    });
  }
}
