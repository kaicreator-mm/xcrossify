/**
 * 内存实现 — 供测试与本地开发使用。
 * 生产实现（Prisma）必须通过同一套契约测试（见 tests/store-contract.test.ts）。
 */

import { createHash } from 'node:crypto';
import type { CaptureId, CardId, SnapshotId, SubjectId } from '../types/branded.js';
import {
  unsafeCardId,
  unsafeSubjectId,
} from '../types/unsafe-brand.js';
import {
  assertValidSupplierChannels,
  requiresEvidence,
  requiresSource,
  type FactCard,
  type FactCardDraft,
} from '../types/fact-card.js';
import { canonicalKeyOf, type Subject, type SubjectDraft } from '../types/subject.js';
import { SelfAnchorError, UnknownAnchorTargetError } from '../anchor/validate.js';
import {
  attachmentsMatch,
  canonicalCardHash,
} from './card-hash.js';
import {
  assertSameBlobContent,
  blobHashOf,
  compareCapturesAsc,
  earliestCapture,
  newCaptureId,
  toLegacySnapshot,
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
  canTransitionProcessing,
  IllegalProcessingTransitionError,
  isTerminalProcessingState,
  UnknownProcessingRecordError,
  type ProcessingFailure,
  type ProcessingIntent,
  type ProcessingLedger,
  type ProcessingRecord,
  type ProcessingState,
} from './processing.js';

const sha256 = (input: string | Uint8Array): string =>
  createHash('sha256').update(input).digest('hex');

/**
 * P0-02：内容身份（blobs）与观测身份（captures）分表存放。
 * 观测只增不减；blob 内容寻址，重复写入命中同一 blob 且逐字节校验。
 */
export class MemoryArchive implements CaptureArchive {
  private readonly blobs = new Map<string, RawBlob>();
  private readonly captures = new Map<string, RawCapture>();
  private readonly capturesByBlob = new Map<string, RawCapture[]>();

  async putBlob(input: BlobInput): Promise<RawBlob> {
    const hash = blobHashOf(input.bytes);
    const existing = this.blobs.get(hash);
    if (existing) {
      // 同 hash 必须真的是同一份内容 —— 否则是碰撞，不合并。
      assertSameBlobContent(existing, input);
      return existing;
    }
    const blob: RawBlob = Object.freeze({
      hash,
      contentType: input.contentType,
      bytes: input.bytes,
    });
    this.blobs.set(hash, blob);
    return blob;
  }

  async getBlob(hash: SnapshotId): Promise<RawBlob | null> {
    return this.blobs.get(hash) ?? null;
  }

  async hasBlob(hash: SnapshotId): Promise<boolean> {
    return this.blobs.has(hash);
  }

  async putCapture(input: CaptureInput): Promise<RawCapture> {
    const blob = await this.putBlob(input);
    return this.appendCapture(blob.hash, input);
  }

  async recordCapture(blobHash: SnapshotId, input: ObservationInput): Promise<RawCapture> {
    // 内容必须先存在：没有内容的观测是悬空引用，不静默创建空 blob。
    if (!this.blobs.has(blobHash)) throw new UnknownBlobError(blobHash);
    return this.appendCapture(blobHash, input);
  }

  async getCapture(id: CaptureId): Promise<RawCapture | null> {
    return this.captures.get(id) ?? null;
  }

  async capturesOf(blobHash: SnapshotId): Promise<readonly RawCapture[]> {
    return Object.freeze([...(this.capturesByBlob.get(blobHash) ?? [])].sort(compareCapturesAsc));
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
    return toLegacySnapshot(this.mustBlob(capture.blobHash), capture);
  }

  async get(id: CaptureId | SnapshotId): Promise<RawSnapshot | null> {
    const capture = this.captures.get(id);
    if (capture) return toLegacySnapshot(this.mustBlob(capture.blobHash), capture);
    const blob = this.blobs.get(id);
    if (!blob) return null;
    return toLegacySnapshot(
      blob,
      earliestCapture(blob.hash, this.capturesByBlob.get(blob.hash) ?? []),
    );
  }

  async has(id: CaptureId | SnapshotId): Promise<boolean> {
    return this.captures.has(id) || this.blobs.has(id);
  }

  private appendCapture(blobHash: SnapshotId, input: ObservationInput): RawCapture {
    const id = input.id ?? newCaptureId();
    if (this.captures.has(id)) throw new DuplicateCaptureError(id);
    const capture: RawCapture = Object.freeze({
      id,
      blobHash,
      origin: input.origin,
      capturedAt: input.capturedAt ?? new Date(),
      metadata: Object.freeze({ ...(input.metadata ?? {}) }),
    });
    this.captures.set(id, capture);
    const list = this.capturesByBlob.get(blobHash);
    if (list) list.push(capture);
    else this.capturesByBlob.set(blobHash, [capture]);
    return capture;
  }

  private mustBlob(hash: SnapshotId): RawBlob {
    const blob = this.blobs.get(hash);
    if (!blob) throw new UnknownBlobError(hash);
    return blob;
  }
}

export class MemoryStore implements Store {
  private readonly subjects = new Map<string, Subject>();
  private readonly subjectByKey = new Map<string, SubjectId>();
  private readonly cards = new Map<string, FactCard>();
  private readonly cardsBySubject = new Map<string, CardId[]>();

  // -- Subject --------------------------------------------------------------

  async findSubject(lookup: SubjectLookup): Promise<Subject | null> {
    const id = this.subjectByKey.get(`${lookup.kind}|${lookup.canonical}`);
    return id ? (this.subjects.get(id) ?? null) : null;
  }

  async ensureSubject(draft: SubjectDraft, opts?: { verified?: boolean }): Promise<Subject> {
    const canonical = draft.canonical || canonicalKeyOf(draft.attrs);
    const key = `${draft.kind}|${canonical}`;
    const existingId = this.subjectByKey.get(key);
    if (existingId) {
      const existing = this.subjects.get(existingId);
      if (existing) return existing;
    }
    const id = unsafeSubjectId(sha256(key));
    // T-102：锚点写入校验 —— refSubjectId 必须已存在，禁止自引用。
    if (draft.attrs.kind === 'MERCHANT') {
      for (const anchor of draft.attrs.anchors ?? []) {
        if (anchor.refSubjectId === id) throw new SelfAnchorError(id);
        if (!this.subjects.has(anchor.refSubjectId)) {
          throw new UnknownAnchorTargetError(anchor.refSubjectId);
        }
      }
    }
    const subject: Subject = {
      id,
      kind: draft.kind,
      canonical,
      aliases: Object.freeze([...(draft.aliases ?? [])]),
      attrs: draft.attrs,
      verified: opts?.verified ?? false,
      freshnessOverrideDays: draft.freshnessOverrideDays ?? null,
      createdAt: new Date(),
    };
    this.subjects.set(id, subject);
    this.subjectByKey.set(key, id);
    return subject;
  }

  async getSubject(id: SubjectId): Promise<Subject | null> {
    return this.subjects.get(id) ?? null;
  }

  async addAlias(id: SubjectId, alias: string): Promise<Subject> {
    const current = this.subjects.get(id);
    if (!current) throw new UnknownSubjectError(id);
    if (current.aliases.includes(alias)) return current;
    // 读改写之间没有 await：JS 单线程下不存在交错，并发追加不会丢写。
    const next: Subject = { ...current, aliases: Object.freeze([...current.aliases, alias]) };
    this.subjects.set(id, next);
    return next;
  }

  // -- FactCard -------------------------------------------------------------

  async putCard(draft: FactCardDraft): Promise<FactCard> {
    return this.putCardNow(draft);
  }

  /**
   * 同步写入体：supersede 需要「校验 → 写新卡 → 回填旧卡」之间没有 await，
   * 否则并发修正会在 yield 点交错出「新卡已入库、旧卡标记被别人抢先」的
   * 部分取代。Prisma 实现用交互事务保证同一件事（P0-03）。
   */
  private putCardNow(draft: FactCardDraft): FactCard {
    if (!this.subjects.has(draft.subjectId)) {
      throw new UnknownSubjectError(draft.subjectId);
    }
    const type = draft.payload.type;
    const evidence = draft.evidence ?? [];
    if (requiresEvidence(type) && evidence.length === 0) {
      throw new MissingEvidenceError(type);
    }
    if (requiresSource(type) && !draft.sourceRef) {
      throw new MissingSourceError(type);
    }
    // T-101：SUPPLIER 卡片渠道校验与 evidence 校验同处 —— 写入侧 channels 必填。
    if (type === 'SUPPLIER') {
      assertValidSupplierChannels(draft.payload.data);
    }
    if (draft.observedAt.getTime() > Date.now() + MAX_CLOCK_SKEW_MS) {
      throw new FutureObservationError(draft.observedAt);
    }

    const id = unsafeCardId(canonicalCardHash(draft));
    const existing = this.cards.get(id);
    if (existing) {
      if (!attachmentsMatch(existing, draft)) throw new CardConflictError(id);
      return existing;
    }

    const card: FactCard = {
      id,
      subjectId: draft.subjectId,
      payload: draft.payload,
      provenance: draft.provenance,
      observedAt: draft.observedAt,
      recordedAt: new Date(),
      observerId: draft.observerId,
      location: draft.location ?? null,
      evidence: Object.freeze([...evidence]),
      sourceRef: draft.sourceRef ?? null,
      supersededBy: null,
      supersededAt: null,
    };
    this.cards.set(id, card);
    const list = this.cardsBySubject.get(draft.subjectId) ?? [];
    list.push(id);
    this.cardsBySubject.set(draft.subjectId, list);
    return card;
  }

  async getCard(id: CardId): Promise<FactCard | null> {
    return this.cards.get(id) ?? null;
  }

  /**
   * 用新卡取代旧卡（P0-03 原子性）：整段同步执行，不存在「新卡已入库、
   * 旧卡未标记」的中间态。冲突语义与 Prisma 实现一致：
   * 自环在写任何卡之前拒绝；旧卡已被别的卡取代抛 AlreadySupersededError；
   * 重放同一次取代幂等返回后继卡。
   */
  async supersede(oldId: CardId, draft: FactCardDraft): Promise<FactCard> {
    const old = this.cards.get(oldId);
    if (!old) throw new Error(`未找到待取代的卡片：${oldId}`);
    const nextId = unsafeCardId(canonicalCardHash(draft));
    if (nextId === oldId) throw new SelfSupersedeError(oldId);
    if (old.supersededBy !== null && old.supersededBy !== nextId) {
      throw new AlreadySupersededError(oldId, old.supersededBy, nextId);
    }
    // 写新卡 → 回填旧卡之间没有 await：JS 单线程下不会被并发写插进来，
    // 所以不存在「旧卡被别人抢先标记」的窗口，这里的标记就是最终结论。
    const next = this.putCardNow(draft);
    const current = this.cards.get(oldId);
    if (current !== undefined && current.supersededBy === null) {
      // supersededAt 与后继卡的 recordedAt 同刻：两条时间轴不混用。
      this.cards.set(oldId, {
        ...current,
        supersededBy: next.id,
        supersededAt: next.recordedAt,
      });
    }
    return next;
  }

  private cardsOf(subjectId: SubjectId): FactCard[] {
    const ids = this.cardsBySubject.get(subjectId) ?? [];
    const out: FactCard[] = [];
    for (const id of ids) {
      const c = this.cards.get(id);
      if (c) out.push(c);
    }
    return out;
  }

  async series(q: SeriesQuery): Promise<readonly FactCard[]> {
    return this.cardsOf(q.subjectId)
      .filter((c) => (q.includeSuperseded ? true : c.supersededBy === null))
      .filter((c) => (q.from ? c.observedAt >= q.from : true))
      .filter((c) => (q.to ? c.observedAt <= q.to : true))
      .sort((a, b) => a.observedAt.getTime() - b.observedAt.getTime());
  }

  /**
   * 双时态回溯（P0-04）：只返回当时已入库的卡，并按取代事件自己的记录时间投影。
   * 晚于 asOf 记录的取代事件在该投影里不存在（supersededBy / supersededAt 均为
   * null）；取代事件时间未知（supersededAt 为 null 的旧行）同样 fail-closed。
   */
  async asOf(q: AsOfQuery): Promise<readonly FactCard[]> {
    return this.cardsOf(q.subjectId)
      .filter((c) => c.recordedAt <= q.asOf)
      .map((c) => projectAsOf(c, q.asOf))
      .sort((a, b) => a.observedAt.getTime() - b.observedAt.getTime());
  }

  async newest(subjectId: SubjectId): Promise<FactCard | null> {
    const list = this.cardsOf(subjectId)
      .filter((c) => c.supersededBy === null)
      .sort((a, b) => b.observedAt.getTime() - a.observedAt.getTime());
    return list[0] ?? null;
  }
}

// ---------------------------------------------------------------------------
// P0-01 处理台账 —— 内存实现（单进程测试/开发；生产用 PrismaProcessingLedger）
// ---------------------------------------------------------------------------

export class MemoryProcessingLedger implements ProcessingLedger {
  private readonly records = new Map<string, ProcessingRecord>();

  async receive(intent: ProcessingIntent): Promise<ProcessingRecord> {
    const existing = this.records.get(intent.key);
    // 幂等：已有记录（含终态结论）一律不改写。
    if (existing) return existing;
    const now = new Date();
    const record: ProcessingRecord = {
      key: intent.key,
      sourceId: intent.sourceId,
      rawHash: intent.rawHash,
      state: 'RECEIVED',
      attempts: 0,
      snapshotId: null,
      cardId: null,
      skipReason: null,
      failure: null,
      createdAt: now,
      updatedAt: now,
    };
    this.records.set(intent.key, record);
    return record;
  }

  async begin(
    key: string,
    parts: { snapshotId: SnapshotId },
  ): Promise<ProcessingRecord | null> {
    const current = this.mustGet(key);
    // 终态不可认领：调用方按既有结论应答。
    if (isTerminalProcessingState(current.state)) return null;
    return this.transition(key, 'PROCESSING', {
      attempts: current.attempts + 1,
      snapshotId: parts.snapshotId,
    });
  }

  async completeStored(key: string, cardId: CardId): Promise<ProcessingRecord> {
    return this.transition(key, 'STORED', { cardId, failure: null });
  }

  async completeSkipped(key: string, reason: string): Promise<ProcessingRecord> {
    return this.transition(key, 'SKIPPED', { skipReason: reason, failure: null });
  }

  async failRetryable(key: string, failure: ProcessingFailure): Promise<ProcessingRecord> {
    return this.transition(key, 'FAILED_RETRYABLE', { failure });
  }

  async failTerminal(key: string, failure: ProcessingFailure): Promise<ProcessingRecord> {
    return this.transition(key, 'FAILED_TERMINAL', { failure });
  }

  async get(key: string): Promise<ProcessingRecord | null> {
    return this.records.get(key) ?? null;
  }

  /** 迁移规则的唯一闸门：与 Prisma 实现共用同一张表，禁止各自实现。 */
  private transition(
    key: string,
    to: ProcessingState,
    patch: Partial<
      Pick<ProcessingRecord, 'attempts' | 'snapshotId' | 'cardId' | 'skipReason' | 'failure'>
    >,
  ): ProcessingRecord {
    const current = this.mustGet(key);
    if (!canTransitionProcessing(current.state, to)) {
      throw new IllegalProcessingTransitionError(key, current.state, to);
    }
    const next: ProcessingRecord = { ...current, ...patch, state: to, updatedAt: new Date() };
    this.records.set(key, next);
    return next;
  }

  private mustGet(key: string): ProcessingRecord {
    const current = this.records.get(key);
    if (!current) throw new UnknownProcessingRecordError(key);
    return current;
  }
}
