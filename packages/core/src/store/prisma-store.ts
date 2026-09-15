/**
 * Prisma 生产 Store —— Store 接口的 PostgreSQL 实现。
 *
 * 与 MemoryStore 共享 packages/core/tests/store-contract.test.ts 契约套件；
 * 数据库相关的测试用 MM_TEST_DATABASE_URL 环境变量门控（未配置时跳过）。
 *
 * 铁律 9：全仓只有本文件与 memory-store.ts 允许接触存储客户端。
 */

import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, Prisma } from './generated/prisma/client.js';
import type { CaptureId, CardId, SnapshotId, SubjectId } from '../types/branded.js';
import {
  unsafeCardId,
  unsafeObserverId,
  unsafeSnapshotId,
  unsafeSubjectId,
} from '../types/unsafe-brand.js';
import {
  assertValidSupplierChannels,
  requiresEvidence,
  requiresSource,
  type FactCard,
  type FactCardDraft,
  type CardPayload,
  type CardLocation,
  type Evidence,
} from '../types/fact-card.js';
import { canonicalKeyOf, type Subject, type SubjectAttrs, type SubjectDraft } from '../types/subject.js';
import { SelfAnchorError, UnknownAnchorTargetError } from '../anchor/validate.js';
import {
  attachmentsMatch,
  canonicalCardHash,
  sha256,
} from './card-hash.js';
import {
  assertSameBlobContent,
  blobHashOf,
  captureIdFromRow,
  compareCapturesAsc,
  earliestCapture,
  legacyBlobOf,
  legacyCaptureOf,
  newCaptureId,
  snapshotIdFromRow,
  toLegacySnapshot,
  toMetadata,
  type LegacySnapshotRow,
} from './raw-identity.js';
import {
  AlreadySupersededError,
  CardConflictError,
  DuplicateCaptureError,
  FutureObservationError,
  MAX_CLOCK_SKEW_MS,
  MissingEvidenceError,
  MissingSourceError,
  SelfSupersedeError,
  UnknownBlobError,
  UnknownSubjectError,
  WriteConflictExhaustedError,
  projectAsOf,
  type AsOfQuery,
  type BlobInput,
  type CaptureArchive,
  type CaptureInput,
  type ObservationInput,
  type RawBlob,
  type RawCapture,
  type RawSnapshot,
  type SeriesQuery,
  type Store,
  type SubjectLookup,
} from './store.js';
import {
  MAX_CREATE_RACE_ATTEMPTS,
  isForeignKeyViolation,
  isUniqueViolation,
  withWriteRetry,
} from './retry.js';
import {
  canTransitionProcessing,
  IllegalProcessingTransitionError,
  PROCESSING_STATES,
  UnknownProcessingRecordError,
  type ProcessingFailure,
  type ProcessingIntent,
  type ProcessingLedger,
  type ProcessingRecord,
  type ProcessingState,
} from './processing.js';
import {
  assertAuditAccess,
  assertValidAuditBoundary,
  DEFAULT_AUDIT_BOUNDARY,
  expiresAtOf,
  stampOperationalAuditEvent,
  validateOperationalAuditEvent,
  type AuditAccessGrant,
  type AuditBoundary,
  type AuditRecordResult,
  type OperationalAudit,
  type OperationalAuditEvent,
  type StampedOperationalAuditEvent,
} from '../telemetry/audit.js';

export interface PrismaStoreOptions {
  readonly databaseUrl: string;
}

/**
 * 事务内可用的客户端形态。P0-03：supersede 必须「写新卡 + 回填旧卡」在同一
 * 交互事务里完成，因此写入路径都接受这个更窄的客户端，而不是直接抓 this.client。
 */
type Db = Prisma.TransactionClient;

/**
 * fact_cards 行的契约形状。逐字段显式取值：不用 cast 把整行当领域对象用，
 * 以后加列必须在这里落笔才会进入领域对象。
 */
interface FactCardRow {
  id: string;
  subjectId: string;
  type: string;
  provenance: string;
  observedAt: Date;
  recordedAt: Date;
  observerId: string;
  location: unknown;
  payload: unknown;
  evidence: unknown;
  sourceRef: string | null;
  supersededBy: string | null;
  supersededAt: Date | null;
}

/**
 * P0-02 生产存档：raw_blobs（内容身份）+ raw_captures（观测身份）。
 * 读路径对旧 raw_snapshots 透明（迁移只做加法，旧 id 仍可解析），
 * 写路径只落新表：raw_blobs / raw_captures。
 */
export class PrismaArchive implements CaptureArchive {
  constructor(private readonly client: PrismaClient) {}

  async putBlob(input: BlobInput): Promise<RawBlob> {
    const hash = blobHashOf(input.bytes);
    const existing = await this.client.rawBlob.findUnique({ where: { hash } });
    if (existing) return this.verifyExistingBlob(hash, existing, input);
    try {
      const created = await this.client.rawBlob.create({
        data: {
          hash,
          contentType: input.contentType,
          bytes: Buffer.from(input.bytes),
        },
      });
      return this.toBlob(created);
    } catch (err) {
      // 并发写同一内容撞主键：重读胜出方并做碰撞校验。
      if (isUniqueViolation(err)) {
        const raced = await this.client.rawBlob.findUnique({ where: { hash } });
        if (raced) return this.verifyExistingBlob(hash, raced, input);
      }
      throw err;
    }
  }

  async getBlob(hash: SnapshotId): Promise<RawBlob | null> {
    const row = await this.client.rawBlob.findUnique({ where: { hash } });
    if (row) return this.toBlob(row);
    const legacy = await this.findLegacySnapshot(hash);
    return legacy ? legacyBlobOf(legacy) : null;
  }

  async hasBlob(hash: SnapshotId): Promise<boolean> {
    if ((await this.client.rawBlob.count({ where: { hash } })) > 0) return true;
    return (await this.findLegacySnapshot(hash)) !== null;
  }

  async putCapture(input: CaptureInput): Promise<RawCapture> {
    const blob = await this.putBlob(input);
    return this.appendCapture(blob.hash, input);
  }

  async recordCapture(blobHash: SnapshotId, input: ObservationInput): Promise<RawCapture> {
    // 只接受新表里的内容：迁移未回填的历史内容必须先回填，不能凭空追加观测。
    // 判定交给外键约束（见 appendCapture）—— 先 count 再 insert 之间有窗口，
    // 并发 putBlob 会让那个窗口误判成「内容不存在」。
    return this.appendCapture(blobHash, input);
  }

  async getCapture(id: CaptureId): Promise<RawCapture | null> {
    const row = await this.client.rawCapture.findUnique({ where: { id } });
    if (row) return this.toCapture(row);
    // 旧快照的观测 id 就是旧快照 id：迁移回填完成前后都可解析。
    const legacy = await this.findLegacySnapshot(id);
    return legacy ? legacyCaptureOf(legacy) : null;
  }

  async capturesOf(blobHash: SnapshotId): Promise<readonly RawCapture[]> {
    const rows = await this.client.rawCapture.findMany({ where: { blobHash } });
    const captures: RawCapture[] = rows.map((row) => this.toCapture(row));
    const legacy = await this.findLegacySnapshot(blobHash);
    if (legacy) {
      const legacyCapture = legacyCaptureOf(legacy);
      if (!captures.some((c) => c.id === legacyCapture.id)) captures.push(legacyCapture);
    }
    return Object.freeze(captures.sort(compareCapturesAsc));
  }

  async put(input: {
    contentType: string;
    bytes: Uint8Array;
    origin: string;
    meta?: Record<string, string>;
    capturedAt?: Date;
  }): Promise<RawSnapshot> {
    const capture = await this.putCapture({
      contentType: input.contentType,
      bytes: input.bytes,
      origin: input.origin,
      capturedAt: input.capturedAt ?? new Date(),
      metadata: input.meta ?? {},
    });
    return toLegacySnapshot(await this.getBlobRequired(capture.blobHash), capture);
  }

  async get(id: CaptureId | SnapshotId): Promise<RawSnapshot | null> {
    const capture = await this.client.rawCapture.findUnique({ where: { id } });
    if (capture) {
      const own = this.toCapture(capture);
      return toLegacySnapshot(await this.getBlobRequired(own.blobHash), own);
    }
    // capture 查找未命中后，剩余合法含义只有 blob hash（旧快照 id）。
    const blob = await this.getBlob(unsafeSnapshotId(id));
    if (!blob) return null;
    const captures = await this.capturesOf(blob.hash);
    return toLegacySnapshot(blob, earliestCapture(blob.hash, captures));
  }

  async has(id: CaptureId | SnapshotId): Promise<boolean> {
    if ((await this.client.rawCapture.count({ where: { id } })) > 0) return true;
    return this.hasBlob(unsafeSnapshotId(id));
  }

  /** 观测只增不减：没有 update / delete 路径。 */
  private async appendCapture(blobHash: SnapshotId, input: ObservationInput): Promise<RawCapture> {
    const id = input.id ?? newCaptureId();
    try {
      const created = await this.client.rawCapture.create({
        data: {
          id,
          blobHash,
          origin: input.origin,
          capturedAt: input.capturedAt ?? new Date(),
          metadata: toMetadataInput(input.metadata),
        },
      });
      return this.toCapture(created);
    } catch (err) {
      if (isUniqueViolation(err)) throw new DuplicateCaptureError(id);
      // 内容不存在（含迁移未回填的旧快照）由外键拦住：转成领域错误，
      // 不用「先查再写」那种有窗口的判定。
      if (isForeignKeyViolation(err)) throw new UnknownBlobError(blobHash);
      throw err;
    }
  }

  /** 命中既有内容：同 hash 必须是同一份字节、同一种解读，否则显式失败。 */
  private verifyExistingBlob(
    hash: SnapshotId,
    row: { contentType: string; bytes: Uint8Array },
    input: BlobInput,
  ): RawBlob {
    assertSameBlobContent(row, input);
    return this.toBlob({ hash, contentType: row.contentType, bytes: row.bytes });
  }

  private async getBlobRequired(hash: SnapshotId): Promise<RawBlob> {
    const blob = await this.getBlob(hash);
    if (!blob) throw new UnknownBlobError(hash);
    return blob;
  }

  private async findLegacySnapshot(id: string): Promise<LegacySnapshotRow | null> {
    const row = await this.client.rawSnapshot.findUnique({ where: { id } });
    if (!row) return null;
    // 逐字段显式取值：不用 cast 把整行当契约用。
    return {
      id: row.id,
      contentType: row.contentType,
      bytes: row.bytes,
      capturedAt: row.capturedAt,
      origin: row.origin,
      meta: row.meta,
    };
  }

  private toBlob(row: { hash: string; contentType: string; bytes: Uint8Array }): RawBlob {
    return {
      hash: snapshotIdFromRow(row.hash, 'raw_blobs.hash'),
      contentType: row.contentType,
      bytes: row.bytes,
    };
  }

  private toCapture(row: {
    id: string;
    blobHash: string;
    origin: string;
    capturedAt: Date;
    metadata: unknown;
  }): RawCapture {
    return {
      id: captureIdFromRow(row.id, 'raw_captures.id'),
      blobHash: snapshotIdFromRow(row.blobHash, 'raw_captures.blob_hash'),
      origin: row.origin,
      capturedAt: row.capturedAt,
      metadata: toMetadata(row.metadata),
    };
  }
}

export class PrismaStore implements Store {
  private readonly client: PrismaClient;
  public readonly archive: PrismaArchive;
  /** P0-01 处理台账：与 Store/Archive 同一持久化边界（同一客户端）。 */
  public readonly processingLedger: PrismaProcessingLedger;
  /** P0-07 受限操作审计：与 Store/Archive 同一持久化边界（同一客户端）。 */
  public readonly audit: PrismaAuditLog;

  constructor(opts: PrismaStoreOptions) {
    const adapter = new PrismaPg({ connectionString: opts.databaseUrl });
    this.client = new PrismaClient({ adapter });
    this.archive = new PrismaArchive(this.client);
    this.processingLedger = new PrismaProcessingLedger(this.client);
    this.audit = new PrismaAuditLog(this.client);
  }

  async disconnect(): Promise<void> {
    await this.client.$disconnect();
  }

  // -- Subject ------------------------------------------------------------

  async findSubject(lookup: SubjectLookup): Promise<Subject | null> {
    const row = await this.client.subject.findUnique({
      where: { kind_canonical: { kind: lookup.kind, canonical: lookup.canonical } },
    });
    return row ? this.toSubject(row) : null;
  }

  async ensureSubject(draft: SubjectDraft, opts?: { verified?: boolean }): Promise<Subject> {
    const canonical = draft.canonical || canonicalKeyOf(draft.attrs);
    const existing = await this.client.subject.findUnique({
      where: { kind_canonical: { kind: draft.kind, canonical } },
    });
    if (existing) return this.toSubject(existing);
    const id = unsafeSubjectId(sha256(`${draft.kind}|${canonical}`));
    // T-102：锚点写入校验 —— refSubjectId 必须已存在，禁止自引用。
    if (draft.attrs.kind === 'MERCHANT') {
      const anchors = draft.attrs.anchors ?? [];
      for (const anchor of anchors) {
        if (anchor.refSubjectId === id) throw new SelfAnchorError(id);
      }
      const refs = [...new Set(anchors.map((a) => a.refSubjectId))];
      if (refs.length > 0) {
        const found = await this.client.subject.findMany({
          where: { id: { in: refs } },
          select: { id: true },
        });
        const foundIds = new Set(found.map((r) => r.id));
        for (const ref of refs) {
          if (!foundIds.has(ref)) throw new UnknownAnchorTargetError(ref);
        }
      }
    }
    // P0-03：find→create 竞态。并发 ensureSubject 会同时走到 create，
    // 唯一约束（id 主键 / kind+canonical）让其中一个撞 P2002 —— 这不是错误，
    // 重读胜出方返回既有对象；胜出方事务回滚（查不到行）时重试创建，有界。
    for (let attempt = 1; ; attempt += 1) {
      try {
        const created = await this.client.subject.create({
          data: {
            id,
            kind: draft.kind,
            canonical,
            aliases: [...(draft.aliases ?? [])],
            attrs: draft.attrs as unknown as Prisma.InputJsonValue,
            verified: opts?.verified ?? false,
            freshnessOverrideDays: draft.freshnessOverrideDays ?? null,
          },
        });
        return this.toSubject(created);
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        const raced = await this.client.subject.findUnique({
          where: { kind_canonical: { kind: draft.kind, canonical } },
        });
        if (raced) return this.toSubject(raced);
        // 胜出方回滚了（查不到行）：再试一次创建；次数有界，耗尽显式失败。
        if (attempt >= MAX_CREATE_RACE_ATTEMPTS) {
          throw new WriteConflictExhaustedError(
            attempt,
            new Error(`并发创建 Subject 始终未收敛：${draft.kind}|${canonical}`),
          );
        }
      }
    }
  }

  async getSubject(id: SubjectId): Promise<Subject | null> {
    const row = await this.client.subject.findUnique({ where: { id } });
    return row ? this.toSubject(row) : null;
  }

  async addAlias(id: SubjectId, alias: string): Promise<Subject> {
    // P0-03：别名是数组上的读改写，直接 update({ aliases: [...current, alias] })
    // 会让并发写互相覆盖（后写者用旧快照盖掉前写者）。
    // 条件更新 + 重读收敛：where 里排除「已含该别名」，Postgres 在并发更新时
    // 会按最新行重新判定条件 —— 同一别名不会写两遍，不同别名不会互相覆盖。
    for (let attempt = 1; ; attempt += 1) {
      const applied = await this.client.subject.updateMany({
        where: { id, NOT: { aliases: { has: alias } } },
        data: { aliases: { push: alias } },
      });
      const current = await this.client.subject.findUnique({ where: { id } });
      if (!current) throw new UnknownSubjectError(id);
      // count=0 且行内已含别名 = 幂等命中（或并发对手刚写入同一别名）。
      if (current.aliases.includes(alias)) return this.toSubject(current);
      if (applied.count === 0 && attempt >= MAX_CREATE_RACE_ATTEMPTS) {
        throw new WriteConflictExhaustedError(
          attempt,
          new Error(`并发追加别名始终未生效：subject=${id} alias=${alias}`),
        );
      }
    }
  }

  // -- FactCard -----------------------------------------------------------

  async putCard(draft: FactCardDraft): Promise<FactCard> {
    return this.putCardOn(this.client, draft);
  }

  async getCard(id: CardId): Promise<FactCard | null> {
    const row = await this.client.factCard.findUnique({ where: { id } });
    return row ? this.toCard(row) : null;
  }

  /**
   * 用新卡取代旧卡。P0-03：写新卡与回填旧卡是**同一个交互事务** ——
   * 不允许出现「新卡已入库、旧卡未标记」的部分取代。
   * 冲突语义：
   *   - 自环（新卡与旧卡同内容）在写任何行之前抛 SelfSupersedeError；
   *   - 旧卡已被别的卡取代 → AlreadySupersededError（覆盖会抹掉胜出方的修正）；
   *   - 旧卡已由同一张后继卡取代 → 幂等重放，返回该后继卡；
   *   - 事务因写冲突/死锁失败、或并发写入同一后继卡撞唯一约束 → 有界重放
   *     （事务内不能就地重读：Postgres 唯一约束冲突会中止整个事务）。
   */
  async supersede(oldId: CardId, draft: FactCardDraft): Promise<FactCard> {
    const nextId = unsafeCardId(canonicalCardHash(draft));
    if (nextId === oldId) throw new SelfSupersedeError(oldId);
    return withWriteRetry(
      () =>
        this.client.$transaction(async (tx) => {
          const old = await tx.factCard.findUnique({ where: { id: oldId } });
          if (!old) throw new Error(`未找到待取代的卡片：${oldId}`);
          if (old.supersededBy !== null && old.supersededBy !== nextId) {
            throw new AlreadySupersededError(oldId, old.supersededBy, nextId);
          }
          // 事务内写入新卡：校验与附件冲突比对都在这里，失败即整体回滚。
          const next = await this.putCardOn(tx, draft, { inTransaction: true });
          // 条件更新 = 并发闸门：只有「仍未被取代」的行能被标记。
          const applied = await tx.factCard.updateMany({
            where: { id: oldId, supersededBy: null },
            // supersededAt 取后继卡的 recorded_at：同一事务、同一时间轴，
            // 避免把客户端时钟与数据库 recorded_at 混在一起比较。
            data: { supersededBy: next.id, supersededAt: next.recordedAt },
          });
          if (applied.count === 1) return next;
          const after = await tx.factCard.findUnique({ where: { id: oldId } });
          if (after?.supersededBy === next.id) return next; // 并发同结论：幂等
          throw new AlreadySupersededError(oldId, after?.supersededBy ?? '(未知)', next.id);
        }),
      { retryUniqueViolation: true },
    );
  }

  async series(q: SeriesQuery): Promise<readonly FactCard[]> {
    const rows = await this.client.factCard.findMany({
      where: {
        subjectId: q.subjectId,
        ...(q.includeSuperseded ? {} : { supersededBy: null }),
        ...(q.from || q.to
          ? { observedAt: { ...(q.from ? { gte: q.from } : {}), ...(q.to ? { lte: q.to } : {}) } }
          : {}),
      },
      orderBy: { observedAt: 'asc' },
    });
    return rows.map((r) => this.toCard(r));
  }

  /**
   * 双时态回溯（P0-04）：只返回当时已入库的卡，并按取代事件**自己的记录时间**
   * 投影 —— 晚于 asOf 记录的取代事件不出现在结果里（supersededBy /
   * supersededAt 都为 null），否则「今天做的修正」会泄漏进「昨天的系统认知」。
   */
  async asOf(q: AsOfQuery): Promise<readonly FactCard[]> {
    const rows = await this.client.factCard.findMany({
      where: { subjectId: q.subjectId, recordedAt: { lte: q.asOf } },
      orderBy: { observedAt: 'asc' },
    });
    return rows.map((r) => this.toCard(r, q.asOf));
  }

  async newest(subjectId: SubjectId): Promise<FactCard | null> {
    const row = await this.client.factCard.findFirst({
      where: { subjectId, supersededBy: null },
      orderBy: { observedAt: 'desc' },
    });
    return row ? this.toCard(row) : null;
  }

  // -- 行 → 领域对象 --------------------------------------------------------

  /** 事务内写入实现：supersede 必须复用同一份校验与幂等逻辑。 */
  private async putCardOn(
    db: Db,
    draft: FactCardDraft,
    opts: { inTransaction?: boolean } = {},
  ): Promise<FactCard> {
    const subject = await db.subject.findUnique({ where: { id: draft.subjectId } });
    if (!subject) throw new UnknownSubjectError(draft.subjectId);
    const type = draft.payload.type;
    const evidence = draft.evidence ?? [];
    if (requiresEvidence(type) && evidence.length === 0) throw new MissingEvidenceError(type);
    if (requiresSource(type) && !draft.sourceRef) throw new MissingSourceError(type);
    // T-101：SUPPLIER 卡片渠道校验与 evidence 校验同处 —— 写入侧 channels 必填。
    if (type === 'SUPPLIER') {
      assertValidSupplierChannels(draft.payload.data);
    }
    if (draft.observedAt.getTime() > Date.now() + MAX_CLOCK_SKEW_MS) {
      throw new FutureObservationError(draft.observedAt);
    }

    const id = unsafeCardId(canonicalCardHash(draft));
    // P0-03：find→create 竞态。并发写同一内容会同时走到 create，主键唯一约束
    // 让其中一个撞 P2002 —— 这不是错误：单语句路径就地重读胜出方并做附件比对
    // （幂等返回或 CardConflictError）；胜出方回滚（查不到行）时重试创建，有界。
    for (let attempt = 1; ; attempt += 1) {
      const existing = await db.factCard.findUnique({ where: { id } });
      if (existing) return this.verifyExistingCard(id, existing, draft);
      try {
        const created = await db.factCard.create({
          data: {
            id,
            subjectId: draft.subjectId,
            type,
            provenance: draft.provenance,
            observedAt: draft.observedAt,
            observerId: draft.observerId,
            location:
              draft.location == null ? Prisma.JsonNull : (draft.location as Prisma.InputJsonValue),
            payload: draft.payload as unknown as Prisma.InputJsonValue,
            evidence: [...evidence] as unknown as Prisma.InputJsonValue,
            sourceRef: draft.sourceRef ?? null,
          },
        });
        return this.toCard(created);
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        // 事务内冲突会中止整个事务（Postgres 25P02），本地重读不可行 ——
        // 抛出去交给外层整事务有界重放；单语句路径才就地重读。
        if (opts.inTransaction) throw err;
        // 胜出方回滚了（查不到行）：再试一次创建；次数有界，耗尽显式失败。
        if (attempt >= MAX_CREATE_RACE_ATTEMPTS) {
          throw new WriteConflictExhaustedError(
            attempt,
            new Error(`并发写入同一内容始终未收敛：${id}`),
          );
        }
      }
    }
  }

  /** 幂等命中：内容相同必须附件也相同，否则显式冲突（不静默丢弃）。 */
  private verifyExistingCard(id: CardId, row: FactCardRow, draft: FactCardDraft): FactCard {
    const asCard = this.toCard(row);
    if (!attachmentsMatch(asCard, draft)) throw new CardConflictError(id);
    return asCard;
  }

  private toSubject(row: {
    id: string;
    kind: string;
    canonical: string;
    aliases: string[];
    attrs: unknown;
    verified: boolean;
    freshnessOverrideDays: number | null;
    createdAt: Date;
  }): Subject {
    return {
      id: unsafeSubjectId(row.id),
      kind: row.kind as Subject['kind'],
      canonical: row.canonical,
      aliases: Object.freeze([...row.aliases]),
      attrs: row.attrs as SubjectAttrs,
      verified: row.verified,
      freshnessOverrideDays: row.freshnessOverrideDays,
      createdAt: row.createdAt,
    };
  }

  /**
   * 行 → FactCard。
   *
   * knownUpTo 给定即历史投影（asOf）：交给 projectAsOf 统一收敛 —— 晚于该时点
   * 记录的取代事件、以及时间未知的取代事件（加性迁移前的旧行），其
   * supersededBy / supersededAt 都被隐藏。不传即当前投影：原样反映当前状态。
   */
  private toCard(row: FactCardRow, knownUpTo?: Date): FactCard {
    const card: FactCard = {
      id: unsafeCardId(row.id),
      subjectId: unsafeSubjectId(row.subjectId),
      payload: row.payload as CardPayload,
      provenance: row.provenance as FactCard['provenance'],
      observedAt: row.observedAt,
      recordedAt: row.recordedAt,
      observerId: unsafeObserverId(row.observerId),
      location: (row.location as CardLocation | null) ?? null,
      evidence: Object.freeze([...(row.evidence as Evidence[])]),
      sourceRef: row.sourceRef ? unsafeSnapshotId(row.sourceRef) : null,
      supersededBy: row.supersededBy ? unsafeCardId(row.supersededBy) : null,
      supersededAt: row.supersededAt,
    };
    return knownUpTo === undefined ? card : projectAsOf(card, knownUpTo);
  }
}

// ---------------------------------------------------------------------------
// P0-01 处理台账 —— Prisma 生产实现
// ---------------------------------------------------------------------------

/** 行内 state 字符串 → ProcessingState：运行时校验，绕过 core 写入的脏数据直接报错。 */
function toProcessingState(raw: string): ProcessingState {
  for (const s of PROCESSING_STATES) if (s === raw) return s;
  throw new Error(`处理台账读到未知状态：${raw} —— 数据可能被绕过 core 改写。`);
}

/** failure JSON → ProcessingFailure：逐字段运行时收窄，不用 cast 当校验。 */
function toProcessingFailure(raw: unknown): ProcessingFailure | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!('code' in raw) || !('message' in raw)) return null;
  const { code, message } = raw;
  if (typeof code !== 'string' || typeof message !== 'string') return null;
  return { code, message };
}

/**
 * ProcessingFailure → Prisma JSON 写入值：显式逐字段构造。
 * ProcessingFailure 是 interface，没有 index signature，类型层不能直接当
 * InputJsonObject 用；这里不 cast 绕过，而是把要落库的键逐个写出来 ——
 * 以后 ProcessingFailure 加字段，必须同时在这里落笔才会被写入。
 */
function toFailureJson(failure: ProcessingFailure): Prisma.InputJsonObject {
  return {
    code: failure.code,
    message: failure.message,
  };
}

/**
 * metadata → Prisma JSON 写入值：显式逐键拷贝。
 * 不 cast 绕过类型：以后 metadata 允许非字符串值，必须在这里落笔才会被写入。
 */
function toMetadataInput(metadata: Record<string, string> | undefined): Prisma.InputJsonObject {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadata ?? {})) out[key] = value;
  return out;
}

export class PrismaProcessingLedger implements ProcessingLedger {
  constructor(private readonly client: PrismaClient) {}

  async receive(intent: ProcessingIntent): Promise<ProcessingRecord> {
    const existing = await this.client.processingRecord.findUnique({
      where: { key: intent.key },
    });
    // 幂等：已有记录（含终态结论）一律不改写。
    if (existing) return this.toRecord(existing);
    try {
      const created = await this.client.processingRecord.create({
        data: {
          key: intent.key,
          sourceId: intent.sourceId,
          rawHash: intent.rawHash,
          state: 'RECEIVED',
          attempts: 0,
        },
      });
      return this.toRecord(created);
    } catch (err) {
      // 并发 receive 撞唯一键：重读胜出方的记录（系统性并发强化属 P0-03）。
      if (isUniqueViolation(err)) return this.getRequired(intent.key);
      throw err;
    }
  }

  async begin(
    key: string,
    parts: { snapshotId: SnapshotId },
  ): Promise<ProcessingRecord | null> {
    // 原子认领：where 即闸门，只有非终态记录能被翻到 PROCESSING；
    // 崩溃遗留的 PROCESSING 同样命中（恢复，attempts 递增）。
    const res = await this.client.processingRecord.updateMany({
      where: { key, state: { in: ['RECEIVED', 'PROCESSING', 'FAILED_RETRYABLE'] } },
      data: { state: 'PROCESSING', attempts: { increment: 1 }, snapshotId: parts.snapshotId },
    });
    if (res.count === 0) {
      const current = await this.get(key);
      if (!current) throw new UnknownProcessingRecordError(key);
      return null; // 终态：调用方按既有结论应答
    }
    return this.getRequired(key);
  }

  async completeStored(key: string, cardId: CardId): Promise<ProcessingRecord> {
    return this.transition(key, 'STORED', { cardId, failure: Prisma.JsonNull });
  }

  async completeSkipped(key: string, reason: string): Promise<ProcessingRecord> {
    return this.transition(key, 'SKIPPED', { skipReason: reason, failure: Prisma.JsonNull });
  }

  async failRetryable(key: string, failure: ProcessingFailure): Promise<ProcessingRecord> {
    return this.transition(key, 'FAILED_RETRYABLE', { failure: toFailureJson(failure) });
  }

  async failTerminal(key: string, failure: ProcessingFailure): Promise<ProcessingRecord> {
    return this.transition(key, 'FAILED_TERMINAL', { failure: toFailureJson(failure) });
  }

  async get(key: string): Promise<ProcessingRecord | null> {
    const row = await this.client.processingRecord.findUnique({ where: { key } });
    return row ? this.toRecord(row) : null;
  }

  /**
   * 迁移规则的唯一闸门：与内存实现共用 PROCESSING_TRANSITIONS，禁止各自发明。
   *
   * P0-03：读状态 → 校验迁移 → 写，是读改写。并发结论（如 completeStored 与
   * failTerminal 同时到达）会让后写者静默覆盖先落地的终态。这里用条件更新把
   * 「状态没变」作为写入前提：条件不成立就重读并重新判定迁移合法性 ——
   * 逃出终态的那一次会得到 IllegalProcessingTransitionError，而不是覆盖结论。
   */
  private async transition(
    key: string,
    to: ProcessingState,
    patch: {
      cardId?: CardId;
      skipReason?: string;
      /**
       * 已构造好的 JSON 写入值：失败详情必须经 toFailureJson 显式构造，
       * 清空用 Prisma.JsonNull —— patch 类型不接受裸 ProcessingFailure。
       */
      failure?: Prisma.InputJsonObject | typeof Prisma.JsonNull;
    },
  ): Promise<ProcessingRecord> {
    for (let attempt = 1; ; attempt += 1) {
      const current = await this.get(key);
      if (!current) throw new UnknownProcessingRecordError(key);
      if (!canTransitionProcessing(current.state, to)) {
        throw new IllegalProcessingTransitionError(key, current.state, to);
      }
      const applied = await this.client.processingRecord.updateMany({
        // state 即并发闸门：只有「读到的那个状态」还能被迁移
        where: { key, state: current.state },
        data: {
          state: to,
          ...(patch.cardId !== undefined ? { cardId: patch.cardId } : {}),
          ...(patch.skipReason !== undefined ? { skipReason: patch.skipReason } : {}),
          ...(patch.failure !== undefined ? { failure: patch.failure } : {}),
        },
      });
      if (applied.count === 1) return this.getRequired(key);
      // 状态被并发改动了：重读后再判一次。次数有界，耗尽显式失败。
      if (attempt >= MAX_CREATE_RACE_ATTEMPTS) {
        throw new WriteConflictExhaustedError(
          attempt,
          new Error(`处理台账状态始终被并发改写：${key} -> ${to}`),
        );
      }
    }
  }

  private async getRequired(key: string): Promise<ProcessingRecord> {
    const record = await this.get(key);
    if (!record) throw new UnknownProcessingRecordError(key);
    return record;
  }

  private toRecord(row: {
    key: string;
    sourceId: string;
    rawHash: string;
    state: string;
    attempts: number;
    snapshotId: string | null;
    cardId: string | null;
    skipReason: string | null;
    failure: unknown;
    createdAt: Date;
    updatedAt: Date;
  }): ProcessingRecord {
    return {
      key: row.key,
      sourceId: row.sourceId,
      rawHash: row.rawHash,
      state: toProcessingState(row.state),
      attempts: row.attempts,
      snapshotId: row.snapshotId ? unsafeSnapshotId(row.snapshotId) : null,
      cardId: row.cardId ? unsafeCardId(row.cardId) : null,
      skipReason: row.skipReason,
      failure: toProcessingFailure(row.failure),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}

// ---------------------------------------------------------------------------
// P0-07 受限操作审计 —— Prisma 生产实现
// ---------------------------------------------------------------------------

/** operational_audit_events 行的契约形状（逐字段显式取值，不用 cast 当领域对象）。 */
interface AuditEventRow {
  id: string;
  kind: string;
  eventAt: Date;
  retentionDays: number;
  payload: unknown;
}

/** payload JSON 写入值：显式逐字段构造。受限内容只允许经这里进入本通道。 */
function toAuditPayload(event: OperationalAuditEvent): Prisma.InputJsonObject {
  switch (event.kind) {
    case 'TRANSLATION_REQUEST':
      return {
        sceneId: event.sceneId,
        sourceText: event.sourceText,
        hitRate: event.hitRate,
        handedToHuman: event.handedToHuman,
        clientRef: event.clientRef,
      };
    case 'MONITOR_SKIP':
      return {
        sourceId: event.sourceId,
        url: event.url,
        reason: event.reason,
        detail: event.detail,
      };
  }
}

/** 读回一行 payload：不是对象即认为该行被绕过 core 改写，不猜。 */
function payloadFieldsOf(payload: unknown, id: string): Record<string, unknown> {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error(`操作审计行 payload 不是对象：id=${id} —— 数据可能被绕过 core 改写。`);
  }
  return payload as Record<string, unknown>;
}

/**
 * 行 → 受限审计事件。
 *
 * 形状校验仍走同一个白名单校验器（读取侧不复刻一套字段规则），但上限用
 * **行自带的保留期**：日后再收紧边界，不得让既有合法行读不出来（收紧不追溯，
 * 见 operational_audit_events 的表注释）。校验不过即抛 —— 被绕过 core 写进来的
 * 行（例如手插一个 password 字段）在读取侧 fail-closed，绝不冒充合法审计事件。
 */
function toAuditEvent(row: AuditEventRow, boundary: AuditBoundary): StampedOperationalAuditEvent {
  const fields = payloadFieldsOf(row.payload, row.id);
  const validated = validateOperationalAuditEvent(
    { ...fields, kind: row.kind, retentionDays: row.retentionDays, at: row.eventAt },
    { maxRetentionDays: row.retentionDays, accessRoles: boundary.accessRoles },
  );
  if (!validated.ok) {
    throw new Error(
      `操作审计行不满足事件契约：id=${row.id} reason=${validated.reason} —— 数据可能被绕过 core 改写。`,
    );
  }
  return stampOperationalAuditEvent(validated.event, row.eventAt);
}

/**
 * P0-07 受限操作审计的持久化实现（表 operational_audit_events）。
 *
 * 与产品分析物理分表：原文与关联 ID 只允许落在本表（analytics 侧连字段位都没有）。
 * 写入前过同一套白名单校验，落库对象由校验器逐字段重建 —— 调用方多给的键
 * （password/OTP/…）在 SQL 之前就被拒，既不会落库、也不会留下半条脏行。
 *
 * 边界元数据显式成列：retention_days（每条事件自带，缺失即拒收）、
 * expires_at（= event_at + retention_days，purgeExpired 的唯一依据）、
 * access_roles（写入时的读取角色快照，仅供事后审计「当时允许谁能读」）。
 * 读取授权仍以 sink **当前**边界为准（收紧后不回放旧行）—— 见 assertAuditAccess。
 *
 * purgeExpired 需要运维/调度触发（本仓库暂无调度器，属遗留项）；不调用它
 * 就等于保留期只是声明而非执行 —— 这是 P0-07 待人类隐私评审的开放点之一。
 */
export class PrismaAuditLog implements OperationalAudit {
  constructor(
    private readonly client: PrismaClient,
    readonly boundary: AuditBoundary = DEFAULT_AUDIT_BOUNDARY,
  ) {
    assertValidAuditBoundary(boundary);
  }

  /**
   * 记录一条受限审计事件。校验通过才落库；被拒事件不产生任何行。
   *
   * 本方法**永不 reject**：落库失败以确定性 reason 回报 —— 调用点不 await
   * 也不会制造未处理拒绝，业务链路不因审计写入失败而中断。
   * 已知缺口（遗留项）：现有调用点忽略返回值，落库失败没有告警出口 ——
   * 「审计写失败但业务照常」目前只体现为一条被丢弃的 reason，运维可见性待补。
   */
  async record(event: unknown): Promise<AuditRecordResult> {
    const result = validateOperationalAuditEvent(event, this.boundary);
    if (!result.ok) return result;
    const stamped = stampOperationalAuditEvent(result.event);
    try {
      await this.client.operationalAuditEvent.create({
        data: {
          kind: stamped.kind,
          eventAt: stamped.at,
          retentionDays: stamped.retentionDays,
          expiresAt: expiresAtOf(stamped),
          accessRoles: [...this.boundary.accessRoles],
          payload: toAuditPayload(stamped),
        },
      });
      return { ok: true };
    } catch (err) {
      // 只回报错误类型名（确定性、无消息内容泄漏），不抛错。
      const name = err instanceof Error ? err.name : 'UNKNOWN';
      return { ok: false, reason: `AUDIT_SINK_ERROR:${name}` };
    }
  }

  /** 唯一的读取路径：越权在读任何一行之前抛 AuditAccessDenied（连查询都不发）。 */
  async entries(access: AuditAccessGrant): Promise<readonly StampedOperationalAuditEvent[]> {
    assertAuditAccess(this.boundary, access);
    const rows = await this.client.operationalAuditEvent.findMany({
      orderBy: [{ recordedAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map((row) => toAuditEvent(row, this.boundary));
  }

  /** 保留边界执行：删除 expires_at 已到期的行，返回删除条数。 */
  async purgeExpired(now: Date = new Date()): Promise<number> {
    const removed = await this.client.operationalAuditEvent.deleteMany({
      where: { expiresAt: { lte: now } },
    });
    return removed.count;
  }
}
