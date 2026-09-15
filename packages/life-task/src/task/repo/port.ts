/**
 * 任务仓储端口（P1-07）—— 任务持久化的唯一调用面。
 *
 * 与既有边界的关系（L3 P1-07：Task persistence follows core storage boundary）：
 *   - 领域形状与校验入口全部复用已冻结契约：parseUserContextDto / parseTaskPack /
 *     records.ts 的各 parse*Input / evidence/ref.ts 的 EVIDENCE_REF_LIST_SCHEMA；
 *     本端口不定义第二套领域类型；
 *   - 内存实现（MemoryTaskRepository）与 Prisma 实现（PrismaTaskRepository，经
 *     '@xcrossify/life-task' 桶导出、客户端由组合根注入）必须通过同一套契约套件
 *     （tests/task-repo.contract.test.ts）；
 *   - 写路径的并发语义与 P0-03 一致：唯一约束兜底幂等创建、条件更新（状态即闸门）
 *     收敛读改写、withTaskWriteRetry 有界重试（见 repo/errors.ts）；
 *   - 端口方法接收 unknown 输入并在入口统一过运行时校验（拒绝返回 INVALID_INPUT，
 *     不抛异常），因此 HTTP 边界（P4-01）不需要第二套校验。
 *
 * 结果词汇（确定性返回码，不抛异常；存储完整性错误仍抛，见 repo/errors.ts 分层）：
 *   INVALID_INPUT    输入不合约（隐私红线命中 / 形状 / 跨字段不变量）
 *   DUPLICATE_ID     幂等键已存在但内容不同（相同内容的重复写入是幂等命中，不是冲突）
 *   NOT_FOUND        引用的行不存在
 *   ALREADY_SETTLED  已落地的终局结论与本次请求不一致（重放同一结论走幂等，不是此码）
 *   ILLEGAL_STATUS   状态迁移不合法（如已关闭的协助请求被要求重开）
 */

import { type ParseResult, parseFail } from '../../validators/schema.js';
import { prohibitedFieldIssues, scanProhibitedFields } from '../../validators/sensitive.js';
import { parseTaskPack, type PackTransitionRejectionCode, type TaskPack } from '../pack.js';
import type { TaskStep } from '../step.js';
import type { EvidenceRef } from '../../evidence/ref.js';
import type { LocationRef } from '../../context/location-ref.js';
import type { UserContext } from '../../context/user-context.js';
import {
  type HelpRequest,
  type HelpRequestStatus,
  type SavedContact,
  type SavedPlace,
  type Reminder,
  type TaskCorrection,
  type TaskCorrectionStatus,
  type ReminderStatus,
} from './records.js';

export const TASK_REPO_REJECTION_CODES = [
  'INVALID_INPUT',
  'DUPLICATE_ID',
  'NOT_FOUND',
  'ALREADY_SETTLED',
  'ILLEGAL_STATUS',
] as const;

export type TaskRepoRejectionCode = (typeof TASK_REPO_REJECTION_CODES)[number];

/** 用户上下文写入：整行替换（最后写入者胜出 —— 上下文没有读改写中间态）。 */
export type UserContextWriteResult =
  | { readonly ok: true; readonly value: UserContext }
  | { readonly ok: false; readonly code: 'INVALID_INPUT'; readonly issues: readonly string[] };

/**
 * 任务包写入。changed=false 表示幂等命中（同一用户下已存在内容完全一致的包，
 * 含步骤与状态），没有写入任何行；内容不同则 DUPLICATE_ID。
 */
export type TaskPackWriteResult =
  | { readonly ok: true; readonly value: TaskPack; readonly changed: boolean }
  | { readonly ok: false; readonly code: 'INVALID_INPUT' | 'DUPLICATE_ID'; readonly issues: readonly string[] };

/**
 * 步骤状态转移。拒绝码复用 P1-03 的冻结词汇（UNKNOWN_STATE / ILLEGAL_TRANSITION /
 * BLOCKING_REASON_* / STEP_NOT_FOUND），存储层不发明新的转移规则。
 * changed=false = 幂等重复（状态与阻塞理由都没变），没有写库。
 */
export type StepTransitionWriteResult =
  | { readonly ok: true; readonly step: TaskStep; readonly changed: boolean }
  | { readonly ok: false; readonly code: PackTransitionRejectionCode; readonly reason: string };

/** 证据引用整组写入（同组重复写入内容一致时幂等命中）。NOT_FOUND = 包不存在。 */
export type EvidenceWriteResult =
  | { readonly ok: true; readonly value: readonly EvidenceRef[]; readonly changed: boolean }
  | { readonly ok: false; readonly code: 'INVALID_INPUT' | 'NOT_FOUND'; readonly issues: readonly string[] };

/** 单条记录写入（地点/联系人/提醒/纠错/协助请求）。幂等键命中且内容一致 → changed=false。 */
export type RecordWriteResult<T> =
  | { readonly ok: true; readonly value: T; readonly changed: boolean }
  | { readonly ok: false; readonly code: 'INVALID_INPUT' | 'DUPLICATE_ID'; readonly issues: readonly string[] };

/** 终局状态写入（提醒完结 / 纠错复核 / 协助流转）。 */
export type StatusWriteResult<T> =
  | { readonly ok: true; readonly value: T; readonly changed: boolean }
  | {
      readonly ok: false;
      readonly code: 'INVALID_INPUT' | 'NOT_FOUND' | 'ALREADY_SETTLED' | 'ILLEGAL_STATUS';
      readonly issues: readonly string[];
    };

export interface RemoveResult {
  readonly removed: boolean;
}

export interface ReminderQuery {
  readonly status?: ReminderStatus;
  /** 只看该时刻之前到期的（Due Soon 桶由调用方传 now/月末，仓储不解释时间语义）。 */
  readonly dueBefore?: Date;
}

export interface CorrectionQuery {
  readonly status?: TaskCorrectionStatus;
}

export interface HelpRequestQuery {
  readonly status?: HelpRequestStatus;
}

/**
 * 协助请求状态迁移表（P1-07 补充的持久化语义，前向单行道 + 幂等自迁移）：
 *   OPEN → IN_PROGRESS / CLOSED；IN_PROGRESS → CLOSED；CLOSED 为终态。
 * 与 P1-03 的步骤转移表同一立场：表是唯一事实来源，两个实现共用本表，
 * 首次进入 CLOSED 时落 resolvedAt，重复 CLOSE 走幂等（不覆盖首次时间）。
 */
export const HELP_REQUEST_TRANSITIONS: Readonly<
  Record<HelpRequestStatus, readonly HelpRequestStatus[]>
> = {
  OPEN: ['OPEN', 'IN_PROGRESS', 'CLOSED'],
  IN_PROGRESS: ['IN_PROGRESS', 'CLOSED'],
  CLOSED: ['CLOSED'],
};

export function canTransitionHelpRequest(from: HelpRequestStatus, to: HelpRequestStatus): boolean {
  return HELP_REQUEST_TRANSITIONS[from].includes(to);
}

/**
 * 任务包的边界解析入口：隐私红线键名扫描 → 形状与不变量校验。
 * 顺序不可换（与 parseUserContextDto / records.ts 的 parseWithPrivacyScan 同一立场）：
 * sObject 会剥除未声明键，先校验形状会把 password / otp 这类字段静默吞掉，
 * 上游反而以为存下了。冻结的 parseTaskPack 只做形状与不变量，扫描在这里补齐，
 * 两个仓储实现共用同一入口。
 */
export function parseTaskPackInput(input: unknown): ParseResult<TaskPack> {
  const issues = prohibitedFieldIssues(scanProhibitedFields(input));
  if (issues.length > 0) return parseFail(...issues);
  return parseTaskPack(input);
}

// ---------------------------------------------------------------------------
// 幂等键命中的内容比较 —— 内存实现与 Prisma 实现共用的唯一判定
// （「同键重复写入：内容一致 = 幂等命中，内容不同 = DUPLICATE_ID」）。
// 可选字段统一按 null/undefined 归一后比较，位置只比 LocationRef 三元组。
// ---------------------------------------------------------------------------

function sameLocation(a: LocationRef | null, b: LocationRef | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.provider === b.provider &&
    a.id === b.id &&
    (a.label ?? undefined) === (b.label ?? undefined)
  );
}

export function samePackContent(a: TaskPack, b: TaskPack): boolean {
  if (a.id !== b.id || a.version !== b.version || a.titleKey !== b.titleKey) return false;
  if (a.steps.length !== b.steps.length) return false;
  const byOrder = (p: TaskPack): readonly TaskStep[] => [...p.steps].sort((x, y) => x.order - y.order);
  const as = byOrder(a);
  const bs = byOrder(b);
  return as.every((step, i) => {
    const other = bs[i];
    return (
      other !== undefined &&
      step.id === other.id &&
      step.order === other.order &&
      step.titleKey === other.titleKey &&
      step.state === other.state &&
      step.blockedReason === other.blockedReason
    );
  });
}

export function sameEvidenceContent(a: readonly EvidenceRef[], b: readonly EvidenceRef[]): boolean {
  if (a.length !== b.length) return false;
  const byId = (refs: readonly EvidenceRef[]): EvidenceRef[] =>
    [...refs].sort((x, y) => (x.evidenceId < y.evidenceId ? -1 : x.evidenceId > y.evidenceId ? 1 : 0));
  const as = byId(a);
  const bs = byId(b);
  return as.every((ref, i) => {
    const other = bs[i];
    return (
      other !== undefined &&
      ref.evidenceId === other.evidenceId &&
      ref.kind === other.kind &&
      ref.sourceRef === other.sourceRef &&
      (ref.observedAt?.getTime() ?? null) === (other.observedAt?.getTime() ?? null) &&
      (ref.expiresAt?.getTime() ?? null) === (other.expiresAt?.getTime() ?? null) &&
      (ref.labelKey ?? undefined) === (other.labelKey ?? undefined)
    );
  });
}

export function samePlaceContent(a: SavedPlace, b: SavedPlace): boolean {
  return (
    a.kind === b.kind &&
    (a.label ?? null) === (b.label ?? null) &&
    sameLocation(a.location, b.location)
  );
}

export function sameContactContent(a: SavedContact, b: SavedContact): boolean {
  return a.kind === b.kind && a.label === b.label && a.phoneNumber === b.phoneNumber;
}

export function sameReminderContent(a: Reminder, b: Reminder): boolean {
  return (
    a.kind === b.kind &&
    (a.label ?? null) === (b.label ?? null) &&
    a.documentType === b.documentType &&
    a.dueAt.getTime() === b.dueAt.getTime()
  );
}

export function sameCorrectionContent(a: TaskCorrection, b: TaskCorrection): boolean {
  return (
    a.packId === b.packId &&
    (a.stepId ?? null) === (b.stepId ?? null) &&
    a.reason === b.reason &&
    (a.note ?? null) === (b.note ?? null)
  );
}

export function sameHelpContent(a: HelpRequest, b: HelpRequest): boolean {
  return (
    (a.packId ?? null) === (b.packId ?? null) &&
    (a.stepId ?? null) === (b.stepId ?? null) &&
    a.summary === b.summary &&
    (a.preferredLanguage ?? null) === (b.preferredLanguage ?? null) &&
    sameLocation(a.location ?? null, b.location ?? null)
  );
}

/**
 * 任务仓储端口。所有方法对 userId / 各类键先做形状断言（InvalidTaskKeyError，
 * 调用方编码错误），对业务输入做运行时校验（INVALID_INPUT 确定性返回）。
 */
export interface TaskRepository {
  // -- 用户上下文 ------------------------------------------------------------
  getUserContext(userId: string): Promise<UserContext | null>;

  /** 整行替换。输入是 UserContextDto 形状（持久化形状权威 = parseUserContextDto）。 */
  putUserContext(userId: string, input: unknown): Promise<UserContextWriteResult>;

  // -- 任务包 ------------------------------------------------------------
  /** 创建任务包实例（含全部步骤，原子写入）。重复写入同一内容幂等命中。 */
  createTaskPack(userId: string, input: unknown): Promise<TaskPackWriteResult>;

  /** 读取单个任务包（步骤按 order 排序；读取经 parseTaskPack 运行时校验）。 */
  getTaskPack(userId: string, packId: string): Promise<TaskPack | null>;

  /** 用户全部任务包（创建时间升序；单查询取全部步骤，不做 N+1）。 */
  listTaskPacks(userId: string): Promise<readonly TaskPack[]>;

  /**
   * 对指定步骤施加状态转移（规则来自 task/state.ts，存储层条件更新收敛并发）。
   * 并发转移同一步骤时后到者重读重判：幂等命中或确定性拒绝码，不覆盖已落地结论。
   */
  transitionTaskStep(
    userId: string,
    packId: string,
    stepId: string,
    nextState: unknown,
    blockedReason?: unknown,
  ): Promise<StepTransitionWriteResult>;

  // -- 任务证据引用 ------------------------------------------------------------
  /** 整组替换某包/步骤的证据引用（stepId null = 包级）。证据本体不在本存储。 */
  putStepEvidence(
    userId: string,
    packId: string,
    stepId: string | null,
    input: unknown,
  ): Promise<EvidenceWriteResult>;

  /** 读取某包/步骤的证据引用（写入顺序稳定返回）。 */
  getStepEvidence(userId: string, packId: string, stepId: string | null): Promise<readonly EvidenceRef[]>;

  // -- 保存的地点 / 联系人 ------------------------------------------------------------
  savePlace(userId: string, input: unknown): Promise<RecordWriteResult<SavedPlace>>;
  listSavedPlaces(userId: string): Promise<readonly SavedPlace[]>;
  removeSavedPlace(userId: string, id: string): Promise<RemoveResult>;

  saveContact(userId: string, input: unknown): Promise<RecordWriteResult<SavedContact>>;
  listSavedContacts(userId: string): Promise<readonly SavedContact[]>;
  removeSavedContact(userId: string, id: string): Promise<RemoveResult>;

  // -- 提醒 ------------------------------------------------------------
  createReminder(userId: string, input: unknown): Promise<RecordWriteResult<Reminder>>;

  /** 按状态 / 到期时点过滤，dueAt 升序。 */
  listReminders(userId: string, query?: ReminderQuery): Promise<readonly Reminder[]>;

  /** OPEN → COMPLETED（落 completedAt）；重复完结幂等；CANCELLED 不可改道完结。 */
  completeReminder(userId: string, id: string): Promise<StatusWriteResult<Reminder>>;

  /** OPEN → CANCELLED；重复取消幂等；COMPLETED 不可改道取消。 */
  cancelReminder(userId: string, id: string): Promise<StatusWriteResult<Reminder>>;

  // -- 纠错（append-only + 一次性复核） ------------------------------------------------------------
  addTaskCorrection(userId: string, input: unknown): Promise<RecordWriteResult<TaskCorrection>>;

  listTaskCorrections(userId: string, query?: CorrectionQuery): Promise<readonly TaskCorrection[]>;

  /** PENDING → CONFIRMED / DISMISSED，结论落地后不可原地改写；重放同一结论幂等。 */
  resolveTaskCorrection(
    userId: string,
    id: string,
    resolution: 'CONFIRMED' | 'DISMISSED',
  ): Promise<StatusWriteResult<TaskCorrection>>;

  // -- 人工协助 ------------------------------------------------------------
  createHelpRequest(userId: string, input: unknown): Promise<RecordWriteResult<HelpRequest>>;

  listHelpRequests(userId: string, query?: HelpRequestQuery): Promise<readonly HelpRequest[]>;

  /** 前向迁移（HELP_REQUEST_TRANSITIONS），CLOSED 终态；重复流转幂等。 */
  transitionHelpRequest(
    userId: string,
    id: string,
    nextStatus: HelpRequestStatus,
  ): Promise<StatusWriteResult<HelpRequest>>;
}
