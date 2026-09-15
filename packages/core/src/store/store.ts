/**
 * Store — 全系统唯一的存储入口（铁律 9）。
 *
 * 任何模块不得绕过 core 直接访问数据库。
 * dependency-cruiser 规则 no-direct-db 强制此约束。
 *
 * 写入路径上强制的不变量：
 *   铁律 10  卡片必须绑定已存在的 Subject
 *   铁律 2   provenance 由 deriveProvenance 产生，不可手工提升
 *   铁律 11  原始存档无删除接口；内容身份与观测身份分离（P0-02）
 *   P0-03   并发写不得产生部分写入：唯一约束 + 事务 + 有界重试（见 retry.ts）
 *   P0-04   取代事件自带记录时间，历史投影不泄漏晚于该时点的修正（见 AsOfQuery）
 */

import type { CaptureId, CardId, SnapshotId, SubjectId } from '../types/branded.js';
import type { FactCard, FactCardDraft } from '../types/fact-card.js';
import type { Subject, SubjectDraft } from '../types/subject.js';

// ---------------------------------------------------------------------------
// 原始存档（铁律 11）
//
// P0-02：内容身份与观测身份分离。
//   RawBlob     内容身份：SHA-256(bytes)，同内容全局唯一，与「谁在何时取到」无关；
//   RawCapture  观测身份：一次采集动作（origin / capturedAt / metadata），
//               指向某个 blob —— 相同字节的两次采集是两条 capture，一个 blob。
//
// 拆分前 put() 返回的 RawSnapshot 把两者混在一起（id 既是内容哈希，capturedAt /
// origin 又只保留第一次采集的值），第二次采集的信息被静默丢弃。现在
// RawSnapshot 只是「blob + 某一条 capture」的只读兼容投影，不再承载新语义。
// ---------------------------------------------------------------------------

/** 内容身份：内容寻址的原始字节，无 delete / update。 */
export interface RawBlob {
  readonly hash: SnapshotId; // SHA-256(bytes)
  readonly contentType: string;
  readonly bytes: Uint8Array;
}

/** 观测身份：一次采集动作。相同字节的两次采集是两条 capture。 */
export interface RawCapture {
  readonly id: CaptureId;
  readonly blobHash: SnapshotId; // 指向 RawBlob.hash
  readonly origin: string; // URL 或采集端标识
  readonly capturedAt: Date;
  readonly metadata: Readonly<Record<string, string>>;
}

/**
 * 旧的存档视图 —— RawBlob 与一条 RawCapture 的兼容投影（id = blob hash）。
 * 拆分前的外部消费方（desk-monitor / field-collect）仍按此形状读取：
 * capturedAt / origin / meta 取自「最早的一次采集」，与拆分前的存储值一致。
 * 新代码请直接用 RawBlob / RawCapture。
 */
export interface RawSnapshot {
  readonly id: SnapshotId; // SHA-256(content)
  readonly contentType: string;
  readonly bytes: Uint8Array;
  readonly capturedAt: Date;
  readonly origin: string; // URL 或采集端标识
  readonly meta: Readonly<Record<string, string>>;
}

/** 内容写入参数（只有内容身份，没有观测字段）。 */
export interface BlobInput {
  readonly contentType: string;
  readonly bytes: Uint8Array;
}

/** 观测参数（已有内容追加观测时使用）。 */
export interface ObservationInput {
  readonly origin: string;
  readonly capturedAt?: Date;
  readonly metadata?: Record<string, string>;
  /** 显式指定采集 id（迁移/重放用）；重复 id 抛 DuplicateCaptureError。 */
  readonly id?: CaptureId;
}

/** 采集参数：内容 + 观测。 */
export interface CaptureInput extends BlobInput, ObservationInput {}

/**
 * 观察者设备时钟与服务器时钟之间允许的最大偏差。
 * 超出这个窗口的 observedAt 被视为录入/时钟错误，写入即拒收。
 */
export const MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

/**
 * 注意：该接口刻意不提供 delete。
 * 原始输入永久保留，是「LLM 抽取质量会提升，保留原文才能重抽」的前提。
 *
 * P0-02 后 put/get/has 是兼容投影；内容 / 观测的显式接口见 CaptureArchive。
 */
export interface Archive {
  /**
   * 采集一次内容：blob 内容寻址幂等，capture 每次新增（同字节重复采集不再
   * 静默丢弃 capturedAt/origin）。返回兼容投影 RawSnapshot。
   */
  put(input: {
    contentType: string;
    bytes: Uint8Array;
    origin: string;
    meta?: Record<string, string>;
    capturedAt?: Date;
  }): Promise<RawSnapshot>;

  /** 接受 capture id，或（兼容）blob hash —— 后者投影最早的一次采集。 */
  get(id: CaptureId | SnapshotId): Promise<RawSnapshot | null>;

  has(id: CaptureId | SnapshotId): Promise<boolean>;
}

/**
 * P0-02 拆分后的存档端口：内容身份与观测身份各有显式入口。
 * MemoryArchive / PrismaArchive 都实现本接口（契约套件见 tests/store-contract.test.ts）；
 * 除这两个实现外没有别的实现者 —— 只用 put/get/has 的旧消费方无需改动。
 */
export interface CaptureArchive extends Archive {
  /** 写入内容（幂等）：同 hash 不同字节抛 BlobCollisionError，同字节不同 contentType 抛 BlobContentTypeConflictError。 */
  putBlob(input: BlobInput): Promise<RawBlob>;

  getBlob(hash: SnapshotId): Promise<RawBlob | null>;

  hasBlob(hash: SnapshotId): Promise<boolean>;

  /** 采集：内容入 blob（幂等），观测永远新增一条 capture。 */
  putCapture(input: CaptureInput): Promise<RawCapture>;

  /** 为已存在的内容追加一条观测；内容不在库中抛 UnknownBlobError（迁移回填未完成）。 */
  recordCapture(blobHash: SnapshotId, input: ObservationInput): Promise<RawCapture>;

  getCapture(id: CaptureId): Promise<RawCapture | null>;

  /** 某内容的所有观测，按 capturedAt（同刻按 id）升序 —— 只增不减，无删除。 */
  capturesOf(blobHash: SnapshotId): Promise<readonly RawCapture[]>;
}

// ---------------------------------------------------------------------------
// 查询参数
// ---------------------------------------------------------------------------

export interface SeriesQuery {
  readonly subjectId: SubjectId;
  readonly from?: Date;
  readonly to?: Date;
  readonly includeSuperseded?: boolean;
}

/**
 * 双时态回溯查询。
 *
 * P0-04 投影语义（两个实现必须一致）：
 *   - 只返回 recordedAt <= asOf 的卡（当时已入库的）；
 *   - 取代事件自带记录时间 supersededAt，晚于 asOf 记录的取代事件在该投影里
 *     不存在 —— 这些行的 supersededBy / supersededAt 都为 null。
 *     否则「今天做的修正」会泄漏进「昨天的系统认知」，历史不可复现。
 *   - 取代事件时间未知（加性迁移前的旧行 supersededAt 为 null）时一律
 *     fail-closed：不据此声称「当时已被取代」。
 */
export interface AsOfQuery {
  readonly subjectId: SubjectId;
  /** 系统在这一刻知道什么 —— 按 recordedAt 过滤。 */
  readonly asOf: Date;
}

export interface SubjectLookup {
  readonly kind: Subject['kind'];
  readonly canonical: string;
}

/**
 * 历史投影（P0-04）：把「卡片当前状态」收敛为「asOf 那一刻系统已知的样子」。
 *
 * 这是双时态语义的唯一收口 —— 两个 Store 实现共用，避免各自实现出不同语义：
 *   - 取代事件晚于 asOf（当时还没发生）：隐藏 supersededBy 与 supersededAt，
 *     历史查询不得看到「后来被取代」这一未来信息；
 *   - 取代事件时间未知（加性迁移前的旧行 supersededAt 为 null）：fail-closed，
 *     同样隐藏 —— 无法证明「当时已被取代」就不能这么声称；
 *   - 取代事件不晚于 asOf：原样返回。
 */
export function projectAsOf(card: FactCard, asOf: Date): FactCard {
  if (card.supersededBy === null && card.supersededAt === null) return card;
  if (card.supersededAt !== null && card.supersededAt.getTime() <= asOf.getTime()) return card;
  return { ...card, supersededBy: null, supersededAt: null };
}

// ---------------------------------------------------------------------------
// 原始存档错误（P0-02）
// ---------------------------------------------------------------------------

/**
 * 同一内容哈希下出现了不同字节 —— SHA-256 碰撞或存储被绕过 core 改写。
 * 内容寻址的整个身份体系建立在这个前提上，因此必须显式拒收而不是覆盖。
 */
export class BlobCollisionError extends Error {
  constructor(readonly hash: string) {
    super(
      `内容哈希 ${hash} 下已存在不同字节 —— 哈希碰撞或存档被绕过 core 改写。` +
        `内容寻址不允许同一 hash 有两种内容，写入被拒绝。`,
    );
    this.name = 'BlobCollisionError';
  }
}

/**
 * 同字节但 contentType 不同 —— 内容身份只认字节，一次内容不能同时是两种类型。
 * 静默保留先到的声明会让后一次采集的类型信息无声消失；正确做法是修正来源。
 */
export class BlobContentTypeConflictError extends Error {
  constructor(
    readonly hash: string,
    readonly existing: string,
    readonly incoming: string,
  ) {
    super(
      `内容 ${hash} 已以 contentType「${existing}」入库，本次声明为「${incoming}」—— ` +
        `同一份字节不能有两种解读。请修正来源的 contentType，不要让它承担两种含义。`,
    );
    this.name = 'BlobContentTypeConflictError';
  }
}

/** 为不存在的内容追加观测 —— 该内容既不在 blob 表里，也不是本库的旧快照。 */
export class UnknownBlobError extends Error {
  constructor(readonly hash: string) {
    super(
      `内容 ${hash} 不在存档中，无法追加观测。` +
        `先 putBlob/putCapture 写入内容；历史 raw_snapshots 需先迁移回填（见 raw-identity.ts）。`,
    );
    this.name = 'UnknownBlobError';
  }
}

/** 采集 id 已被占用 —— 采集 id 是观测身份，重放必须显式确认而不是静默丢观测。 */
export class DuplicateCaptureError extends Error {
  constructor(readonly captureId: string) {
    super(`采集 id ${captureId} 已存在 —— 观测身份不可重复使用。`);
    this.name = 'DuplicateCaptureError';
  }
}

/**
 * 内容存在但没有任何观测记录 —— 数据被绕过 core 写入或迁移只回填了一半。
 * 兼容投影需要一条观测才能给出 capturedAt/origin，这里不编造观测，直接报错。
 */
export class OrphanBlobError extends Error {
  constructor(readonly hash: string) {
    super(
      `内容 ${hash} 存在但没有任何采集记录 —— 兼容视图无法确定 capturedAt/origin。` +
        `数据可能被绕过 core 写入，或迁移只回填了 blob 未回填 capture。`,
    );
    this.name = 'OrphanBlobError';
  }
}

/** 行内数据不是存档契约期望的形状 —— 数据被绕过 core 改写或迁移只回填了一半。 */
export class MalformedArchiveRowError extends Error {
  constructor(readonly detail: string) {
    super(`原始存档行非法：${detail} —— 数据可能被绕过 core 改写。`);
    this.name = 'MalformedArchiveRowError';
  }
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export class UnknownSubjectError extends Error {
  constructor(readonly subjectId: string) {
    super(`铁律 10 违反：卡片引用了不存在的 Subject（${subjectId}）。`);
    this.name = 'UnknownSubjectError';
  }
}

export class MissingEvidenceError extends Error {
  constructor(readonly cardType: string) {
    super(`${cardType} 类型必须携带 evidence。`);
    this.name = 'MissingEvidenceError';
  }
}

export class MissingSourceError extends Error {
  constructor(readonly cardType: string) {
    super(`${cardType} 类型必须携带 sourceRef（指向 RawSnapshot）。`);
    this.name = 'MissingSourceError';
  }
}

/** observedAt 晚于服务器时间超过容忍窗口 —— 时钟漂移或录入错误。 */
export class FutureObservationError extends Error {
  constructor(readonly observedAt: Date) {
    super(
      `observedAt（${observedAt.toISOString()}）晚于当前时间且超出时钟偏差容忍窗口。` +
        `「尚未发生」的观察不得入库 —— 否则它会被新鲜期判定当作当前值发布（铁律 3）。`,
    );
    this.name = 'FutureObservationError';
  }
}

/** 内容哈希相同但证据/出处/位置不同 —— 幂等返回会静默丢弃这些信息。 */
export class CardConflictError extends Error {
  constructor(readonly cardId: string) {
    super(
      `相同内容的卡片（${cardId}）已存在，但本次写入携带了不同的 evidence / sourceRef / location。` +
        `补充或修正这些信息必须显式走 supersede，不允许幂等写入静默丢弃（铁律 11 的支撑结构）。`,
    );
    this.name = 'CardConflictError';
  }
}

/** supersede 的新卡与旧卡完全相同 —— 回填会形成指向自身的 supersededBy 环。 */
export class SelfSupersedeError extends Error {
  constructor(readonly cardId: string) {
    super(
      `supersede 的新卡与旧卡（${cardId}）内容完全相同。` +
        `这不会产生任何修正，只会把旧卡标记为「被自己取代」并使其从当前值中消失。`,
    );
    this.name = 'SelfSupersedeError';
  }
}

/**
 * 旧卡已被另一张卡取代 —— 并发修正撞在同一张旧卡上，必须显式失败而不是
 * 覆盖胜出方的取代指针（静默覆盖会让胜出的修正从当前值里消失）。
 * 重放同一次修正（后继卡相同）走幂等路径，不抛此错。
 */
export class AlreadySupersededError extends Error {
  constructor(
    readonly oldId: string,
    readonly existingBy: string,
    readonly attemptedBy: string,
  ) {
    super(
      `卡片 ${oldId} 已由 ${existingBy} 取代，不能再被 ${attemptedBy} 取代。` +
        `并发修正只允许一个结论落地；另一条修正需要基于当前值重新提交。`,
    );
    this.name = 'AlreadySupersededError';
  }
}

/**
 * 写冲突重试耗尽 —— 序列化失败/死锁在有限次重试后仍未成功。
 * 只对可重试的写冲突计数；校验类错误立即抛出，不进入重试。
 */
export class WriteConflictExhaustedError extends Error {
  constructor(
    readonly attempts: number,
    readonly conflict: unknown,
  ) {
    super(
      `写冲突重试 ${attempts} 次仍失败，已放弃。` +
        `这表示争用异常高或存在长事务；调用方可稍后重试同一幂等操作。`,
    );
    this.name = 'WriteConflictExhaustedError';
  }
}

export interface Store {
  // -- Subject --------------------------------------------------------------
  /** 按规范键解析；不存在则返回 null。 */
  findSubject(lookup: SubjectLookup): Promise<Subject | null>;

  /**
   * 幂等：同一 canonical 重复创建返回既有对象。
   * P0-03：并发调用只落一行（唯一约束 + 冲突后重读），不因 find→create 竞态报错。
   */
  ensureSubject(draft: SubjectDraft, opts?: { verified?: boolean }): Promise<Subject>;

  getSubject(id: SubjectId): Promise<Subject | null>;

  /**
   * 追加别名。别名只增不减，用于归并历史命名。
   * P0-03：读改写以「条件更新 + 重读」落地，并发追加不同别名不丢写，
   * 同一别名并发追加只留一份。
   */
  addAlias(id: SubjectId, alias: string): Promise<Subject>;

  // -- FactCard -------------------------------------------------------------
  /**
   * 写入卡片。会校验：
   *   - subjectId 存在（铁律 10）
   *   - 必需的 evidence / sourceRef
   * 卡片不可变，无 update 接口。
   * P0-03：内容身份（卡 id）由唯一约束兜底，并发写同一内容返回同一张卡，
   * 附件不同则抛 CardConflictError（不静默丢弃）。
   */
  putCard(draft: FactCardDraft): Promise<FactCard>;

  getCard(id: CardId): Promise<FactCard | null>;

  /**
   * 用新卡取代旧卡：写入新卡并回填旧卡的 supersededBy / supersededAt。
   * 两步是**一个原子单位** —— 不允许出现「新卡已入库、旧卡未标记」的部分取代。
   * P0-03 并发语义：
   *   - 同一旧卡的并发取代只允许一个结论落地，失败方抛 AlreadySupersededError；
   *   - 重放同一次取代（后继卡相同）幂等返回该后继卡；
   *   - 新卡与旧卡内容相同抛 SelfSupersedeError（不写任何行）。
   */
  supersede(oldId: CardId, draft: FactCardDraft): Promise<FactCard>;

  /** 时间序列。不做新鲜度过滤 —— 历史永远完整。 */
  series(q: SeriesQuery): Promise<readonly FactCard[]>;

  /**
   * 双时态回溯：在 asOf 那一刻系统知道什么。
   * 取代事件按自己的记录时间（supersededAt）参与投影，见 AsOfQuery。
   */
  asOf(q: AsOfQuery): Promise<readonly FactCard[]>;

  /** 按 observedAt 取最新（未做新鲜度判定，判定在 query 层）。 */
  newest(subjectId: SubjectId): Promise<FactCard | null>;
}
