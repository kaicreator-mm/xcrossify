import { describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import {
  deriveProvenance,
  isNoRecord,
  observeFresh,
  QueryLayer,
  UnknownSubjectError,
  MissingEvidenceError,
  MissingSourceError,
  FutureObservationError,
  CardConflictError,
  SelfSupersedeError,
  AlreadySupersededError,
  MissingChannelsError,
  MultiplePrimaryChannelError,
  UnknownAnchorTargetError,
  SelfAnchorError,
  BlobContentTypeConflictError,
  DuplicateCaptureError,
  UnknownBlobError,
  type CaptureArchive,
  type FactCardDraft,
  type MerchantChannel,
  type Store,
  type SubjectDraft,
} from '../src/index.js';
import {
  unsafeCaptureId,
  unsafeCardId,
  unsafeObserverId,
  unsafeSnapshotId,
  unsafeSubjectId,
} from '../src/types/unsafe-brand.js';
import { canonicalCardHash } from '../src/store/card-hash.js';

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export interface StoreContractSuiteOptions {
  /**
   * fixture 命名空间（P0-03 测试隔离）。
   *
   * 契约套件在真库上跑时，同一数据库会被反复运行、且用例之间共享状态：
   * 固定 canonical / 固定 card id 会让上一个用例的行泄漏进下一个用例的断言
   * （典型症状：「asOf 此刻系统一无所知」却查到了别的用例写的卡）。
   * 默认每次调用给一段随机前缀；真库侧传入带运行标记的前缀，便于跑完清理。
   */
  readonly namespace?: () => string;
  /**
   * 原始存档 fixture 的内容标记：内容寻址的字节里带运行时标记，
   * 真库侧才能按标记清掉本次运行写进 raw_blobs / raw_captures 的行。
   */
  readonly contentTag?: () => string;
}

/**
 * Store 契约测试套件 —— 内存实现与生产实现（Prisma）都必须通过同一套断言。
 * 生产实现落地时：new PrismaStore(...) 传入本套件即可复用全部用例。
 */
export function runStoreContractSuite(
  makeStore: () => { store: Store; archive: CaptureArchive },
  opts: StoreContractSuiteOptions = {},
): void {
  const OBSERVER = unsafeObserverId('contract-observer');
  const ns = opts.namespace ?? (() => `${randomUUID().slice(0, 8)}:`);
  const contentTag = opts.contentTag ?? (() => randomUUID().slice(0, 8));

  /** 每次运行内容都不同 —— 同一数据库被反复跑测试时不会互相干扰。 */
  const uniqueBytes = (tag: string): Uint8Array =>
    new TextEncoder().encode(`P0-02 ${contentTag()} ${tag} ${randomUUID()}`);

  /** 每个用例取到全新的 canonical：真库上的用例之间不共享行。 */
  function priceSubject(): SubjectDraft {
    return {
      kind: 'PRICE_ITEM',
      canonical: `${ns()}price:sesame.black:yangon.bayinnaung:A`,
      attrs: {
        kind: 'PRICE_ITEM',
        category: 'sesame.black',
        market: 'yangon.bayinnaung',
        grade: 'A',
      },
    };
  }

  function priceDraft(
    subjectId: ReturnType<typeof unsafeSubjectId>,
    observedAt: Date,
    amount: number,
  ): FactCardDraft {
    return {
      subjectId,
      payload: {
        type: 'PRICE',
        data: { amount, currency: 'MMK', perAmount: 1, perUnit: 'viss', tradeLevel: 'WHOLESALE' },
      },
      provenance: observeFresh(),
      observedAt,
      observerId: OBSERVER,
      evidence: [{ kind: 'PHOTO', snapshotId: unsafeSnapshotId('0'.repeat(64)) }],
    };
  }

  describe('Store 契约 — Subject', () => {
    it('ensureSubject 幂等：同 canonical 重复创建返回同一 id', async () => {
      const { store } = makeStore();
      const draft = priceSubject();
      const a = await store.ensureSubject(draft);
      const b = await store.ensureSubject(draft);
      expect(a.id).toBe(b.id);
    });

    it('findSubject 按 kind+canonical 命中', async () => {
      const { store } = makeStore();
      const s = await store.ensureSubject(priceSubject());
      const found = await store.findSubject({
        kind: 'PRICE_ITEM',
        canonical: s.canonical,
      });
      expect(found?.id).toBe(s.id);
    });

    it('addAlias 只增不减且幂等', async () => {
      const { store } = makeStore();
      const s = await store.ensureSubject(priceSubject());
      await store.addAlias(s.id, '黑芝麻');
      const again = await store.addAlias(s.id, '黑芝麻');
      expect(again.aliases.filter((x) => x === '黑芝麻')).toHaveLength(1);
    });
  });

  describe('Store 契约 — 写入校验', () => {
    it('未知 Subject 的 putCard 拒绝（铁律 10）', async () => {
      const { store } = makeStore();
      await expect(
        store.putCard(priceDraft(unsafeSubjectId('ghost'), new Date(), 8500)),
      ).rejects.toThrow(UnknownSubjectError);
    });

    it('PRICE 缺 evidence 拒绝', async () => {
      const { store } = makeStore();
      const s = await store.ensureSubject(priceSubject());
      await expect(
        store.putCard({ ...priceDraft(s.id, new Date(), 8500), evidence: [] }),
      ).rejects.toThrow(MissingEvidenceError);
    });

    it('REGULATION 缺 sourceRef 拒绝', async () => {
      const { store } = makeStore();
      const s = await store.ensureSubject({
        kind: 'REGULATION_DOC',
        canonical: `${ns()}reg:customs:x`,
        attrs: { kind: 'REGULATION_DOC', issuer: 'customs', topic: 'x' },
      });
      await expect(
        store.putCard({
          subjectId: s.id,
          payload: {
            type: 'REGULATION',
            data: { title: 't', summaryZh: 's', issuedAt: null, effectiveAt: null, figures: [] },
          },
          provenance: deriveProvenance('REPORTED', 'REPORTED'),
          observedAt: new Date(),
          observerId: OBSERVER,
        }),
      ).rejects.toThrow(MissingSourceError);
    });

    it('observedAt 超出时钟容忍窗口拒收', async () => {
      const { store } = makeStore();
      const s = await store.ensureSubject(priceSubject());
      const farFuture = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
      await expect(store.putCard(priceDraft(s.id, farFuture, 8500))).rejects.toThrow(
        FutureObservationError,
      );
    });

    it('同内容不同附件的幂等写入抛 CardConflictError', async () => {
      const { store } = makeStore();
      const s = await store.ensureSubject(priceSubject());
      const observed = new Date('2026-08-01T00:00:00Z');
      await store.putCard(priceDraft(s.id, observed, 8000));
      const extra: FactCardDraft = {
        ...priceDraft(s.id, observed, 8000),
        evidence: [
          { kind: 'PHOTO', snapshotId: unsafeSnapshotId('0'.repeat(64)) },
          { kind: 'PHOTO', snapshotId: unsafeSnapshotId('1'.repeat(64)) },
        ],
      };
      await expect(store.putCard(extra)).rejects.toThrow(CardConflictError);
    });

    it('supersede 自环抛 SelfSupersedeError', async () => {
      const { store } = makeStore();
      const s = await store.ensureSubject(priceSubject());
      const observed = new Date('2026-08-01T00:00:00Z');
      const card = await store.putCard(priceDraft(s.id, observed, 8000));
      await expect(store.supersede(card.id, priceDraft(s.id, observed, 8000))).rejects.toThrow(
        SelfSupersedeError,
      );
    });

    // -- T-101 SUPPLIER 渠道校验 ------------------------------------------------

    function supplierDraftWith(
      subjectId: ReturnType<typeof unsafeSubjectId>,
      channels: readonly MerchantChannel[],
    ): FactCardDraft {
      return {
        subjectId,
        payload: {
          type: 'SUPPLIER',
          data: { name: '契约商户', channels, businessStatus: 'ACTIVE', licenseSeen: false },
        },
        provenance: observeFresh(),
        observedAt: new Date('2026-08-01T00:00:00Z'),
        observerId: OBSERVER,
        evidence: [{ kind: 'PHOTO', snapshotId: unsafeSnapshotId('0'.repeat(64)) }],
      };
    }

    async function merchantSubject(store: Store, canonical: string) {
      return store.ensureSubject({
        kind: 'MERCHANT',
        canonical: `${ns()}${canonical}`,
        attrs: { kind: 'MERCHANT', township: 'yangon', categories: ['tea'] },
      });
    }

    it('T-101：SUPPLIER 缺 channels 字段拒收（可为空数组，字段不可缺省）', async () => {
      const { store } = makeStore();
      const s = await merchantSubject(store, 'merchant:contract:nochannels');
      const draft = supplierDraftWith(s.id, []);
      const broken = {
        ...draft,
        payload: { type: 'SUPPLIER' as const, data: { name: 'x', businessStatus: 'ACTIVE' as const, licenseSeen: false } },
      };
      await expect(store.putCard(broken as FactCardDraft)).rejects.toThrow(MissingChannelsError);
    });

    it('T-101：SUPPLIER 两个主渠道拒收；单个主渠道通过', async () => {
      const { store } = makeStore();
      const s = await merchantSubject(store, 'merchant:contract:primary');
      const two: readonly MerchantChannel[] = [
        { type: 'TIKTOK', handle: '@a', isPrimary: true, responsiveness: 'WITHIN_HOUR' },
        { type: 'VIBER', handle: '+95-9-1', isPrimary: true, responsiveness: 'SLOW' },
      ];
      await expect(store.putCard(supplierDraftWith(s.id, two))).rejects.toThrow(
        MultiplePrimaryChannelError,
      );
      const ok = await store.putCard(supplierDraftWith(s.id, [two[0]!]));
      expect(ok.payload.type).toBe('SUPPLIER');
    });

    // -- T-102 锚点写入校验 ----------------------------------------------------

    it('T-102：锚点指向不存在的 Subject 拒收（铁律 10）', async () => {
      const { store } = makeStore();
      await expect(
        store.ensureSubject({
          kind: 'MERCHANT',
          canonical: `${ns()}merchant:contract:orphan`,
          attrs: {
            kind: 'MERCHANT',
            township: 'yangon',
            categories: ['tea'],
            anchors: [{ refSubjectId: unsafeSubjectId('ghost'), relation: 'NEXT_TO', confidence: 'HIGH' }],
          },
        }),
      ).rejects.toThrow(UnknownAnchorTargetError);
    });

    it('T-102：锚点自引用拒收', async () => {
      const { store } = makeStore();
      const canonical = `${ns()}merchant:contract:selfref`;
      // 两个 Store 实现的 Subject id 均为确定性的 sha256(kind|canonical)
      const ownId = unsafeSubjectId(createHash('sha256').update(`MERCHANT|${canonical}`).digest('hex'));
      await expect(
        store.ensureSubject({
          kind: 'MERCHANT',
          canonical,
          attrs: {
            kind: 'MERCHANT',
            township: 'yangon',
            categories: ['tea'],
            anchors: [{ refSubjectId: ownId, relation: 'NEXT_TO', confidence: 'HIGH' }],
          },
        }),
      ).rejects.toThrow(SelfAnchorError);
    });

    it('T-102：指向已存在 Subject 的锚点写入成功', async () => {
      const { store } = makeStore();
      const target = await merchantSubject(store, 'merchant:contract:anchor-target');
      const s = await store.ensureSubject({
        kind: 'MERCHANT',
        canonical: `${ns()}merchant:contract:anchor-src`,
        attrs: {
          kind: 'MERCHANT',
          township: 'yangon',
          categories: ['tea'],
          anchors: [{ refSubjectId: target.id, relation: 'OPPOSITE', confidence: 'MEDIUM' }],
        },
      });
      if (s.attrs.kind !== 'MERCHANT') throw new Error('unreachable');
      expect(s.attrs.anchors?.map((a) => a.refSubjectId)).toEqual([target.id]);
    });
  });

  describe('Store 契约 — 查询', () => {
    it('series 默认排除已取代卡，includeSuperseded 时保留', async () => {
      const { store } = makeStore();
      const s = await store.ensureSubject(priceSubject());
      const old = await store.putCard(priceDraft(s.id, new Date('2026-08-01T00:00:00Z'), 8000));
      await store.supersede(old.id, priceDraft(s.id, new Date('2026-08-02T00:00:00Z'), 8200));

      const withoutOld = await store.series({ subjectId: s.id });
      expect(withoutOld.map((c) => c.id)).not.toContain(old.id);
      const withOld = await store.series({ subjectId: s.id, includeSuperseded: true });
      expect(withOld.map((c) => c.id)).toContain(old.id);
    });

    it('asOf 按 recordedAt 过滤', async () => {
      const { store } = makeStore();
      const s = await store.ensureSubject(priceSubject());
      const card = await store.putCard(priceDraft(s.id, new Date('2026-08-01T00:00:00Z'), 8000));
      // 分界取卡片自己的 recordedAt：早 1ms 一无所知，到点即已知。
      // 不把客户端时钟与数据库时钟混在一起比较（真库上是两个时间源）。
      const justBefore = new Date(card.recordedAt.getTime() - 1);
      expect(await store.asOf({ subjectId: s.id, asOf: justBefore })).toHaveLength(0);
      const atRecordedAt = await store.asOf({ subjectId: s.id, asOf: card.recordedAt });
      expect(atRecordedAt.map((c) => c.id)).toEqual([card.id]);
    });

    it('QueryLayer.current 在无卡时返回 NO_RECORD 而非抛错（铁律 8）', async () => {
      const { store } = makeStore();
      const q = new QueryLayer(store);
      const r = await q.current(unsafeSubjectId('nope'));
      expect(isNoRecord(r)).toBe(true);
    });
  });

  describe('Store 契约 — Archive（铁律 11）', () => {
    it('内容寻址幂等，且无 delete 接口', async () => {
      const { archive } = makeStore();
      const bytes = uniqueBytes('archive-idempotent');
      const a = await archive.put({ contentType: 'text/html', bytes, origin: 'https://x.mm' });
      const b = await archive.put({ contentType: 'text/html', bytes, origin: 'https://x.mm' });
      expect(a.id).toBe(b.id);
      expect((archive as unknown as Record<string, unknown>)['delete']).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // P0-02 — 内容身份（RawBlob）与观测身份（RawCapture）分离
  // -------------------------------------------------------------------------
  describe('Store 契约 — RawBlob / RawCapture 拆分（P0-02）', () => {
    it('相同字节采集两次产生两条 capture，共享同一个 blob', async () => {
      const { archive } = makeStore();
      const bytes = uniqueBytes('two-captures');
      const firstAt = new Date('2026-08-01T00:00:00Z');
      const secondAt = new Date('2026-08-02T00:00:00Z');

      const c1 = await archive.putCapture({
        contentType: 'text/html',
        bytes,
        origin: 'https://a.mm/x',
        capturedAt: firstAt,
      });
      const c2 = await archive.putCapture({
        contentType: 'text/html',
        bytes,
        origin: 'https://b.mm/x',
        capturedAt: secondAt,
      });

      // 内容身份相同，观测身份不同
      expect(c1.blobHash).toBe(c2.blobHash);
      expect(c1.id).not.toBe(c2.id);

      // 两次观测都留存，各自的 origin / capturedAt 不被覆盖
      const captures = await archive.capturesOf(c1.blobHash);
      const ours = captures.filter((c) => c.id === c1.id || c.id === c2.id);
      expect(ours).toHaveLength(2);
      const stored1 = ours.find((c) => c.id === c1.id);
      const stored2 = ours.find((c) => c.id === c2.id);
      expect(stored1?.origin).toBe('https://a.mm/x');
      expect(stored1?.capturedAt.toISOString()).toBe(firstAt.toISOString());
      expect(stored2?.origin).toBe('https://b.mm/x');
      expect(stored2?.capturedAt.toISOString()).toBe(secondAt.toISOString());

      // 一个 blob 被两条观测共享，字节只有一份
      const blob = await archive.getBlob(c1.blobHash);
      expect(blob?.hash).toBe(c1.blobHash);
      expect(blob?.contentType).toBe('text/html');
      expect(new TextDecoder().decode(blob?.bytes)).toBe(new TextDecoder().decode(bytes));
    });

    it('blob 内容寻址幂等；不同字节是不同内容身份', async () => {
      const { archive } = makeStore();
      const bytes = uniqueBytes('blob-idempotent');
      const a = await archive.putBlob({ contentType: 'text/plain', bytes });
      const b = await archive.putBlob({ contentType: 'text/plain', bytes });
      expect(a.hash).toBe(b.hash);
      expect(await archive.hasBlob(a.hash)).toBe(true);

      const other = await archive.putBlob({
        contentType: 'text/plain',
        bytes: uniqueBytes('blob-idempotent-other'),
      });
      expect(other.hash).not.toBe(a.hash);
    });

    it('同字节不同 contentType 拒收（同一内容不能有两种解读）', async () => {
      const { archive } = makeStore();
      const bytes = uniqueBytes('content-type-conflict');
      await archive.putBlob({ contentType: 'text/html', bytes });
      await expect(archive.putBlob({ contentType: 'application/json', bytes })).rejects.toThrow(
        BlobContentTypeConflictError,
      );
    });

    it('为不存在的内容追加观测拒收（迁移回填未完成不得悬空引用）', async () => {
      const { archive } = makeStore();
      await expect(
        archive.recordCapture(unsafeSnapshotId(randomUUID()), { origin: 'https://ghost.mm' }),
      ).rejects.toThrow(UnknownBlobError);
    });

    it('为已存在内容追加观测：内容不重写，观测新增一条', async () => {
      const { archive } = makeStore();
      const bytes = uniqueBytes('record-capture');
      const c1 = await archive.putCapture({
        contentType: 'text/html',
        bytes,
        origin: 'https://a.mm/x',
      });
      const c2 = await archive.recordCapture(c1.blobHash, {
        origin: 'https://a.mm/x#recheck',
        capturedAt: new Date('2026-08-09T00:00:00Z'),
        metadata: { lane: 'recheck' },
      });
      expect(c2.blobHash).toBe(c1.blobHash);
      expect(c2.id).not.toBe(c1.id);
      expect(c2.origin).toBe('https://a.mm/x#recheck');
      expect(c2.metadata).toEqual({ lane: 'recheck' });
      // 首次观测保持原样
      const storedFirst = await archive.getCapture(c1.id);
      expect(storedFirst?.origin).toBe('https://a.mm/x');
      expect(storedFirst?.capturedAt.toISOString()).toBe(c1.capturedAt.toISOString());
    });

    it('采集 id 不可重复使用', async () => {
      const { archive } = makeStore();
      const bytes = uniqueBytes('duplicate-capture-id');
      const c1 = await archive.putCapture({
        contentType: 'text/html',
        bytes,
        origin: 'https://a.mm/x',
      });
      await expect(
        archive.putCapture({
          contentType: 'text/html',
          bytes,
          origin: 'https://b.mm/x',
          id: c1.id,
        }),
      ).rejects.toThrow(DuplicateCaptureError);
    });

    it('观测只增不减：既有观测不被改写，接口无 delete / update', async () => {
      const { archive } = makeStore();
      const bytes = uniqueBytes('append-only');
      const firstAt = new Date('2026-08-01T00:00:00Z');
      const first = await archive.putCapture({
        contentType: 'text/html',
        bytes,
        origin: 'https://1.mm/x',
        capturedAt: firstAt,
      });
      await archive.putCapture({
        contentType: 'text/html',
        bytes,
        origin: 'https://2.mm/x',
        capturedAt: new Date('2026-08-02T00:00:00Z'),
      });
      await archive.putCapture({
        contentType: 'text/html',
        bytes,
        origin: 'https://3.mm/x',
        capturedAt: new Date('2026-08-03T00:00:00Z'),
      });

      const stored = await archive.getCapture(first.id);
      expect(stored?.origin).toBe('https://1.mm/x');
      expect(stored?.capturedAt.toISOString()).toBe(firstAt.toISOString());

      const surface = archive as unknown as Record<string, unknown>;
      for (const forbidden of ['delete', 'deleteBlob', 'deleteCapture', 'updateCapture']) {
        expect(surface[forbidden]).toBeUndefined();
      }
    });

    it('兼容视图：get(blobHash) 与 get(captureId) 都可取回，capturedAt 取最早一次采集', async () => {
      const { archive } = makeStore();
      const bytes = uniqueBytes('compat-view');
      const firstAt = new Date('2026-08-01T00:00:00Z');
      const c1 = await archive.putCapture({
        contentType: 'text/html',
        bytes,
        origin: 'https://first.mm/x',
        capturedAt: firstAt,
        metadata: { lane: 'crawl' },
      });
      await archive.putCapture({
        contentType: 'text/html',
        bytes,
        origin: 'https://second.mm/x',
        capturedAt: new Date('2026-08-05T00:00:00Z'),
      });

      const byBlob = await archive.get(c1.blobHash);
      expect(byBlob?.id).toBe(c1.blobHash);
      expect(byBlob?.origin).toBe('https://first.mm/x');
      expect(byBlob?.capturedAt.toISOString()).toBe(firstAt.toISOString());
      expect(byBlob?.meta).toEqual({ lane: 'crawl' });
      expect(new TextDecoder().decode(byBlob?.bytes)).toBe(new TextDecoder().decode(bytes));

      const byCapture = await archive.get(c1.id);
      expect(byCapture?.id).toBe(c1.blobHash);
      expect(byCapture?.origin).toBe('https://first.mm/x');

      expect(await archive.has(c1.id)).toBe(true);
      expect(await archive.has(c1.blobHash)).toBe(true);
      expect(await archive.get(unsafeSnapshotId(randomUUID()))).toBeNull();
      expect(await archive.get(unsafeCaptureId(randomUUID()))).toBeNull();
      expect(await archive.has(unsafeCaptureId(randomUUID()))).toBe(false);
    });

    it('兼容 put 路径同样保留第二次采集（不再静默丢弃 origin/capturedAt）', async () => {
      const { archive } = makeStore();
      const bytes = uniqueBytes('legacy-put-twice');
      const a = await archive.put({
        contentType: 'text/html',
        bytes,
        origin: 'https://a.mm/x',
        capturedAt: new Date('2026-08-01T00:00:00Z'),
      });
      const b = await archive.put({
        contentType: 'text/html',
        bytes,
        origin: 'https://b.mm/x',
        capturedAt: new Date('2026-08-02T00:00:00Z'),
      });

      expect(a.id).toBe(b.id); // 内容身份仍幂等
      expect(a.origin).toBe('https://a.mm/x');
      expect(b.origin).toBe('https://b.mm/x'); // 第二次采集的观测不再丢失

      const captures = await archive.capturesOf(a.id);
      expect(captures.filter((c) => c.origin === 'https://a.mm/x')).toHaveLength(1);
      expect(captures.filter((c) => c.origin === 'https://b.mm/x')).toHaveLength(1);
    });
  });

  // -------------------------------------------------------------------------
  // P0-03 — 并发冲突写：唯一约束 + 事务 + 有界重试
  //
  // 每个用例都用 Promise.all 并发发起**互相冲突**的写，断言「一个逻辑结果、
  // 无部分写入」。真库上这些分支会真的撞主键/条件更新，不是纸面推演。
  // -------------------------------------------------------------------------
  describe('Store 契约 — 并发冲突写（P0-03）', () => {
    it('并发 ensureSubject 同一 canonical：只落一行，全部返回同一 id', async () => {
      const { store } = makeStore();
      const draft = priceSubject();
      const results = await Promise.all(
        Array.from({ length: 5 }, () => store.ensureSubject(draft)),
      );
      const ids = new Set(results.map((s) => s.id));
      expect(ids.size).toBe(1);
      // 库里确实只有这一个 Subject（findSubject 是唯一键查询）
      const found = await store.findSubject({ kind: 'PRICE_ITEM', canonical: draft.canonical });
      expect(found?.id).toBe(results[0]!.id);
      // 二次并发 ensure 仍然幂等（走的是已有行分支）
      const again = await Promise.all(Array.from({ length: 3 }, () => store.ensureSubject(draft)));
      expect(new Set(again.map((s) => s.id))).toEqual(ids);
    });

    it('并发 putCard 同一内容：只落一张卡，全部返回同一 id', async () => {
      const { store } = makeStore();
      const s = await store.ensureSubject(priceSubject());
      const draft = priceDraft(s.id, new Date('2026-08-01T00:00:00Z'), 8000);
      const cards = await Promise.all(Array.from({ length: 5 }, () => store.putCard(draft)));
      expect(new Set(cards.map((c) => c.id)).size).toBe(1);
      const stored = await store.getCard(cards[0]!.id);
      expect(stored?.id).toBe(cards[0]!.id);
      expect(await store.series({ subjectId: s.id })).toHaveLength(1);
    });

    it('并发 putCard 同内容不同附件：一张卡落地，其余显式冲突（不静默丢弃）', async () => {
      const { store } = makeStore();
      const s = await store.ensureSubject(priceSubject());
      const observed = new Date('2026-08-01T00:00:00Z');
      const plain = priceDraft(s.id, observed, 8000);
      // 三个变体的卡 id 相同（卡 id 只看内容），附件各不相同 ——
      // 同一 id 只能有一张落地，另外两个必须显式冲突而不是被静默当成幂等。
      const withPhoto = (tag: string): FactCardDraft => ({
        ...plain,
        evidence: [
          ...(plain.evidence ?? []),
          { kind: 'PHOTO', snapshotId: unsafeSnapshotId(tag.repeat(64)) },
        ],
      });
      const variants = [plain, withPhoto('7'), withPhoto('8')];

      const settled = await Promise.allSettled(variants.map((d) => store.putCard(d)));
      const ok = settled.filter((r) => r.status === 'fulfilled');
      const failed = settled.filter((r) => r.status === 'rejected');
      expect(ok).toHaveLength(1);
      expect(failed).toHaveLength(2);
      for (const f of failed) {
        expect((f as PromiseRejectedResult).reason).toBeInstanceOf(CardConflictError);
      }
      expect(await store.series({ subjectId: s.id })).toHaveLength(1);
    });

    it('并发 addAlias：不同别名不丢写，同一别名只留一份', async () => {
      const { store } = makeStore();
      const s = await store.ensureSubject(priceSubject());
      await Promise.all([
        store.addAlias(s.id, '别名A'),
        store.addAlias(s.id, '别名B'),
        store.addAlias(s.id, '别名C'),
        store.addAlias(s.id, '别名A'),
        store.addAlias(s.id, '别名A'),
      ]);
      const after = await store.getSubject(s.id);
      expect(after).not.toBeNull();
      for (const alias of ['别名A', '别名B', '别名C']) {
        expect(after!.aliases.filter((x) => x === alias)).toHaveLength(1);
      }
    });

    it('并发 supersede 同一旧卡（不同修正）：只有一个结论落地，无部分取代', async () => {
      const { store } = makeStore();
      const s = await store.ensureSubject(priceSubject());
      const old = await store.putCard(priceDraft(s.id, new Date('2026-08-01T00:00:00Z'), 8000));
      const attempts = [
        priceDraft(s.id, new Date('2026-08-02T00:00:00Z'), 8100),
        priceDraft(s.id, new Date('2026-08-03T00:00:00Z'), 8200),
      ];

      const settled = await Promise.allSettled(attempts.map((d) => store.supersede(old.id, d)));
      const won = settled.filter((r) => r.status === 'fulfilled');
      const lost = settled.filter((r) => r.status === 'rejected');
      expect(won).toHaveLength(1);
      expect(lost).toHaveLength(1);
      expect((lost[0] as PromiseRejectedResult).reason).toBeInstanceOf(AlreadySupersededError);

      const winner = won[0]!.value;
      const oldAfter = await store.getCard(old.id);
      // 无部分取代：旧卡的标记与后继卡同时落地，且只有唯一后继
      expect(oldAfter?.supersededBy).toBe(winner.id);
      expect(oldAfter?.supersededAt?.toISOString()).toBe(winner.recordedAt.toISOString());

      // 败方没有留下悬空的新卡（真库上整个事务回滚，内存实现根本不写）
      const lostIndex = settled.findIndex((r) => r.status === 'rejected');
      const loserId = unsafeCardId(canonicalCardHash(attempts[lostIndex]!));
      expect(await store.getCard(loserId)).toBeNull();

      // 当前值只剩胜出者；且不存在指向不存在的后继的卡
      const current = await store.series({ subjectId: s.id });
      expect(current.map((c) => c.id)).toEqual([winner.id]);
      const all = await store.series({ subjectId: s.id, includeSuperseded: true });
      expect(all).toHaveLength(2);
      for (const card of all) {
        if (card.supersededBy !== null) {
          expect(await store.getCard(card.supersededBy)).not.toBeNull();
        }
      }
    });

    it('并发 supersede 同一次修正（重放）：幂等，全部收敛到同一张新卡', async () => {
      const { store } = makeStore();
      const s = await store.ensureSubject(priceSubject());
      const old = await store.putCard(priceDraft(s.id, new Date('2026-08-01T00:00:00Z'), 8000));
      const correction = priceDraft(s.id, new Date('2026-08-02T00:00:00Z'), 8100);
      const expectedId = unsafeCardId(canonicalCardHash(correction));

      const results = await Promise.all([
        store.supersede(old.id, correction),
        store.supersede(old.id, correction),
        store.supersede(old.id, correction),
      ]);
      expect(new Set(results.map((c) => c.id))).toEqual(new Set([expectedId]));
      const oldAfter = await store.getCard(old.id);
      expect(oldAfter?.supersededBy).toBe(expectedId);
      expect(oldAfter?.supersededAt?.toISOString()).toBe(results[0]!.recordedAt.toISOString());
      // 重放没有重复写入：新旧两张，仅此而已
      expect(await store.series({ subjectId: s.id, includeSuperseded: true })).toHaveLength(2);
    });
  });

  // -------------------------------------------------------------------------
  // P0-04 — 历史取代语义：晚记录的修正不得泄漏进更早的 asOf
  // -------------------------------------------------------------------------
  describe('Store 契约 — 双时态取代投影（P0-04）', () => {
    it('asOf(取代之前) 看不到未来取代元数据；asOf(取代之后) 看得到', async () => {
      const { store } = makeStore();
      const s = await store.ensureSubject(priceSubject());
      const old = await store.putCard(priceDraft(s.id, new Date('2026-08-01T00:00:00Z'), 8000));
      await sleep(5);
      const next = await store.supersede(
        old.id,
        priceDraft(s.id, new Date('2026-08-02T00:00:00Z'), 8200),
      );
      // 取代事件的记录时间就是后继卡的 recordedAt（同一事务）
      expect(next.recordedAt.getTime()).toBeGreaterThan(old.recordedAt.getTime());
      const cutoff = new Date(
        Math.floor((old.recordedAt.getTime() + next.recordedAt.getTime()) / 2),
      );

      // 历史投影：那时还没发生取代 —— 两个取代字段都不许出现（否则等于泄漏未来）
      const past = await store.asOf({ subjectId: s.id, asOf: cutoff });
      expect(past.map((c) => c.id)).toEqual([old.id]);
      expect(past[0]!.supersededBy).toBeNull();
      expect(past[0]!.supersededAt).toBeNull();

      // 取代之后的历史投影：取代元数据可见，新旧两张都在
      const later = await store.asOf({ subjectId: s.id, asOf: new Date() });
      const oldLater = later.find((c) => c.id === old.id);
      expect(oldLater?.supersededBy).toBe(next.id);
      expect(oldLater?.supersededAt?.toISOString()).toBe(next.recordedAt.toISOString());
    });

    it('current 见最新有效结果；被取代的旧卡退出当前值', async () => {
      const { store } = makeStore();
      const q = new QueryLayer(store);
      const s = await store.ensureSubject(priceSubject());
      const old = await store.putCard(priceDraft(s.id, new Date('2026-08-01T00:00:00Z'), 8000));
      await sleep(5);
      const next = await store.supersede(
        old.id,
        priceDraft(s.id, new Date('2026-08-01T06:00:00Z'), 8200),
      );
      const r = await q.current(s.id, { now: new Date('2026-08-02T00:00:00Z') });
      expect(r.kind).toBe('HIT');
      if (r.kind === 'HIT') expect(r.card.id).toBe(next.id);
    });

    it('QueryLayer.asOf：取代之前返回旧卡，取代之后返回新卡', async () => {
      const { store } = makeStore();
      const q = new QueryLayer(store);
      const s = await store.ensureSubject(priceSubject());
      const old = await store.putCard(priceDraft(s.id, new Date('2026-08-01T00:00:00Z'), 8000));
      await sleep(5);
      const next = await store.supersede(
        old.id,
        priceDraft(s.id, new Date('2026-08-01T06:00:00Z'), 8200),
      );
      const cutoff = new Date(
        Math.floor((old.recordedAt.getTime() + next.recordedAt.getTime()) / 2),
      );

      const past = await q.asOf(s.id, cutoff);
      expect(isNoRecord(past)).toBe(false);
      if (!isNoRecord(past)) {
        expect(past.card.id).toBe(old.id);
        expect(past.card.supersededBy).toBeNull();
      }

      const after = await q.asOf(s.id, new Date());
      expect(isNoRecord(after)).toBe(false);
      if (!isNoRecord(after)) expect(after.card.id).toBe(next.id);
    });

    it('链式取代：asOf(中间点) 只看到当时已知的那一步', async () => {
      const { store } = makeStore();
      const s = await store.ensureSubject(priceSubject());
      const a = await store.putCard(priceDraft(s.id, new Date('2026-08-01T00:00:00Z'), 8000));
      await sleep(5);
      const b = await store.supersede(a.id, priceDraft(s.id, new Date('2026-08-01T06:00:00Z'), 8200));
      await sleep(5);
      const c = await store.supersede(b.id, priceDraft(s.id, new Date('2026-08-01T12:00:00Z'), 8400));

      const betweenAbAndBc = new Date(
        Math.floor((b.recordedAt.getTime() + c.recordedAt.getTime()) / 2),
      );
      const atMid = await store.asOf({ subjectId: s.id, asOf: betweenAbAndBc });
      const byId = new Map(atMid.map((card) => [card.id, card]));
      expect([...byId.keys()].sort()).toEqual([a.id, b.id].sort());
      // 那时已知：A 已被 B 取代；B 还没有被后一张卡取代
      expect(byId.get(a.id)?.supersededBy).toBe(b.id);
      expect(byId.get(b.id)?.supersededBy).toBeNull();
      expect(byId.get(b.id)?.supersededAt).toBeNull();
      // C 那时还不存在
      expect(byId.has(c.id)).toBe(false);

      const now = await store.asOf({ subjectId: s.id, asOf: new Date() });
      const nowById = new Map(now.map((card) => [card.id, card]));
      expect(nowById.get(b.id)?.supersededBy).toBe(c.id);
    });
  });
}

// 以内存实现为基准跑一遍，锁定契约本身是可满足的
import { MemoryArchive, MemoryStore } from '../src/index.js';

runStoreContractSuite(() => ({ store: new MemoryStore(), archive: new MemoryArchive() }));
