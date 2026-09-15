import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, Prisma } from '../src/store/generated/prisma/client.js';
import { PrismaStore, QueryLayer, isNoRecord, observeFresh } from '../src/index.js';
import {
  unsafeCardId,
  unsafeObserverId,
  unsafeSnapshotId,
  unsafeSubjectId,
} from '../src/types/unsafe-brand.js';

/**
 * P0-04 加性迁移兼容测试（MM_TEST_DATABASE_URL 门控）。
 *
 * 场景：P0-04 之前写入的取代关系只有 superseded_by，没有取代事件的记录时间
 * （superseded_at 为 NULL）。加性迁移保留了这些旧行，但历史查询必须 fail-closed：
 * 无法证明「当时已被取代」就不能这么声称，否则「今天做的修正」会泄漏进
 * 「昨天的系统认知」。
 *
 * 本文件自己造旧行（不经 core 写入路径），模拟迁移前遗留的数据。
 */
const url = process.env['MM_TEST_DATABASE_URL'];

const suite = url ? describe : describe.skip;

const runTag = `p004-${randomUUID().slice(0, 8)}:`;
const hexId = (seed: string): string => createHash('sha256').update(seed).digest('hex');
const OLD_ID = unsafeCardId(hexId(`${runTag}legacy-old`));
const NEW_ID = unsafeCardId(hexId(`${runTag}legacy-new`));
const SUBJECT_CANONICAL = `${runTag}price:legacy-supersession`;
const OBSERVER = unsafeObserverId('legacy-observer');

const OLD_OBSERVED_AT = new Date('2026-07-01T00:00:00Z');
const NEW_OBSERVED_AT = new Date('2026-07-02T00:00:00Z');

const pricePayload = (amount: number): Prisma.InputJsonValue => ({
  type: 'PRICE',
  data: { amount, currency: 'MMK', perAmount: 1, perUnit: 'viss', tradeLevel: 'WHOLESALE' },
});

suite('P0-04 加性迁移兼容：无取代时间的旧行（MM_TEST_DATABASE_URL 门控）', () => {
  const store = new PrismaStore({ databaseUrl: url! });
  let client: PrismaClient;
  let subjectId: ReturnType<typeof unsafeSubjectId>;

  beforeAll(async () => {
    client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
    const subject = await store.ensureSubject({
      kind: 'PRICE_ITEM',
      canonical: SUBJECT_CANONICAL,
      attrs: {
        kind: 'PRICE_ITEM',
        category: 'sesame.black',
        market: 'yangon.bayinnaung',
        grade: 'A',
      },
    });
    subjectId = subject.id;

    // 迁移前的旧行：取代指针在，取代事件时间缺失（superseded_at 为 NULL）
    await client.factCard.create({
      data: {
        id: OLD_ID,
        subjectId,
        type: 'PRICE',
        provenance: 'OBSERVED',
        observedAt: OLD_OBSERVED_AT,
        observerId: OBSERVER,
        location: Prisma.JsonNull,
        payload: pricePayload(8000),
        evidence: [],
        sourceRef: null,
        supersededBy: NEW_ID,
        supersededAt: null,
      },
    });
    await client.factCard.create({
      data: {
        id: NEW_ID,
        subjectId,
        type: 'PRICE',
        provenance: 'OBSERVED',
        observedAt: NEW_OBSERVED_AT,
        observerId: OBSERVER,
        location: Prisma.JsonNull,
        payload: pricePayload(8200),
        evidence: [],
        sourceRef: null,
        supersededBy: null,
        supersededAt: null,
      },
    });
  });

  afterAll(async () => {
    await client.factCard.deleteMany({ where: { subjectId } });
    await client.subject.deleteMany({ where: { id: subjectId } });
    await store.disconnect();
    await client.$disconnect();
  });

  it('旧行完整可读：加性迁移没有丢字段，取代指针仍在', async () => {
    const old = await store.getCard(OLD_ID);
    expect(old).not.toBeNull();
    expect(old!.supersededBy).toBe(NEW_ID);
    // 取代事件时间未知 —— 迁移只加列，不编造时间
    expect(old!.supersededAt).toBeNull();
    expect(old!.observedAt.toISOString()).toBe(OLD_OBSERVED_AT.toISOString());
  });

  it('当前读语义不变：已被取代的旧卡仍退出当前值', async () => {
    const series = await store.series({ subjectId });
    expect(series.map((c) => c.id)).toEqual([NEW_ID]);
    const newest = await store.newest(subjectId);
    expect(newest?.id).toBe(NEW_ID);
    const q = new QueryLayer(store);
    const r = await q.current(subjectId, { now: new Date('2026-07-03T00:00:00Z') });
    expect(r.kind).toBe('HIT');
    if (r.kind === 'HIT') expect(r.card.id).toBe(NEW_ID);
  });

  it('历史投影 fail-closed：取代时间未知时不得声称「当时已被取代」', async () => {
    const at = await store.asOf({ subjectId, asOf: new Date() });
    const byId = new Map(at.map((card) => [card.id, card]));
    expect(byId.has(OLD_ID)).toBe(true);
    // 不泄漏「这张卡后来被取代了」——两个取代字段在历史投影里都不出现
    expect(byId.get(OLD_ID)!.supersededBy).toBeNull();
    expect(byId.get(OLD_ID)!.supersededAt).toBeNull();
  });

  it('fail-closed 的可观测后果：旧行可能成为历史投影里的最晚记录（语义边界见报告）', async () => {
    // 这一条把「取代时间未知」的后果固定下来，供人类评审：
    // 时间未知 → 不能排除它当时仍然有效 → 历史投影按 observedAt 取最晚的可见卡。
    const q = new QueryLayer(store);
    const asOf = await q.asOf(subjectId, new Date());
    expect(isNoRecord(asOf)).toBe(false);
    if (!isNoRecord(asOf)) expect(asOf.card.id).toBe(NEW_ID); // 本例中新卡 observedAt 更晚
  });

  it('新写入的取代带取代事件时间：superseded_at = 后继卡的 recorded_at', async () => {
    const next = await store.supersede(NEW_ID, {
      subjectId,
      payload: {
        type: 'PRICE',
        data: {
          amount: 8400,
          currency: 'MMK',
          perAmount: 1,
          perUnit: 'viss',
          tradeLevel: 'WHOLESALE',
        },
      },
      provenance: observeFresh(),
      observedAt: new Date('2026-07-03T00:00:00Z'),
      observerId: OBSERVER,
      evidence: [{ kind: 'PHOTO', snapshotId: unsafeSnapshotId('0'.repeat(64)) }],
    });
    const newAfter = await store.getCard(NEW_ID);
    expect(newAfter?.supersededBy).toBe(next.id);
    expect(newAfter?.supersededAt?.toISOString()).toBe(next.recordedAt.toISOString());

    // 取代事件时间与后继卡 recordedAt 同刻：asOf 恰好落在取代时刻即已可见
    const at = await store.asOf({ subjectId, asOf: next.recordedAt });
    const marked = at.find((c) => c.id === NEW_ID);
    expect(marked?.supersededBy).toBe(next.id);
  });
});
