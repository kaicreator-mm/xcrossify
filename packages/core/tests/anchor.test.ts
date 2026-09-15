/**
 * T-102 锚点关系 — 双向验证是唯一负担得起的自动质检。
 * 铁律 1：冲突检测是质检报告不是写入闸门 —— 返回冲突，不抛错。
 * 铁律 8：坐标缺失时跳过，不构成冲突。
 * 铁律 10：锚点必须指向已存在的 Subject，禁止游离引用。
 */

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  MemoryStore,
  RELATION_MAX_DISTANCE,
  SelfAnchorError,
  UnknownAnchorTargetError,
  anchorsOf,
  computeAnchorQuality,
  detectAnchorConflicts,
  type AnchorConflict,
  type Coord,
  type Subject,
  type SubjectId,
} from '../src/index.js';
import { unsafeSubjectId } from '../src/types/unsafe-brand.js';

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

async function makeMerchant(
  store: MemoryStore,
  canonical: string,
  anchors?: readonly { refSubjectId: SubjectId; relation: 'NEXT_TO' | 'OPPOSITE'; confidence?: 'HIGH' }[],
): Promise<Subject> {
  return store.ensureSubject({
    kind: 'MERCHANT',
    canonical,
    attrs: {
      kind: 'MERCHANT',
      township: 'yangon',
      categories: ['tea'],
      ...(anchors ? { anchors: anchors.map((a) => ({ relation: 'NEXT_TO' as const, confidence: 'HIGH' as const, ...a })) } : {}),
    },
  });
}

describe('T-102 冲突检测 — detectAnchorConflicts', () => {
  it('NEXT_TO 但实际距离 400 米被捕获', async () => {
    const store = new MemoryStore();
    const a = await makeMerchant(store, 'merchant:a');
    const b = await makeMerchant(store, 'merchant:b', [
      { refSubjectId: a.id, relation: 'NEXT_TO' },
    ]);
    // 纬度差 0.0036 ≈ 400m，远超 NEXT_TO 上限 50m
    const coords = new Map<SubjectId, Coord>([
      [a.id, { lat: 16.8, lng: 96.15 }],
      [b.id, { lat: 16.8036, lng: 96.15 }],
    ]);
    const conflicts = detectAnchorConflicts([a, b], coords);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({
      subjectId: b.id,
      refSubjectId: a.id,
      declaredRelation: 'NEXT_TO',
      expectedMaxMeters: RELATION_MAX_DISTANCE.NEXT_TO,
    });
    expect(conflicts[0]!.actualDistanceMeters).toBeGreaterThan(390);
  });

  it('三家互称邻居时坐标必须成簇，否则报冲突', async () => {
    const store = new MemoryStore();
    const a = await makeMerchant(store, 'merchant:ca');
    const b = await makeMerchant(store, 'merchant:cb', [{ refSubjectId: a.id, relation: 'NEXT_TO' }]);
    const c = await makeMerchant(store, 'merchant:cc', [
      { refSubjectId: a.id, relation: 'NEXT_TO' },
      { refSubjectId: b.id, relation: 'NEXT_TO' },
    ]);
    // a、b 成簇（相距 ~11m），c 在 300m 外 → c 与 a、b 的两条锚点都冲突
    const coords = new Map<SubjectId, Coord>([
      [a.id, { lat: 16.8, lng: 96.15 }],
      [b.id, { lat: 16.8001, lng: 96.15 }],
      [c.id, { lat: 16.8027, lng: 96.15 }],
    ]);
    const conflicts = detectAnchorConflicts([a, b, c], coords);
    expect(conflicts).toHaveLength(2);
    expect(conflicts.map((x) => x.refSubjectId).sort()).toEqual([a.id, b.id].sort());
  });

  it('坐标缺失的 Subject 不产生冲突记录，也不抛错（铁律 8）', async () => {
    const store = new MemoryStore();
    const a = await makeMerchant(store, 'merchant:na');
    const b = await makeMerchant(store, 'merchant:nb', [{ refSubjectId: a.id, relation: 'NEXT_TO' }]);
    // 只有 a 有坐标，b 的 effective 为 null
    const coords = new Map<SubjectId, Coord>([[a.id, { lat: 16.8, lng: 96.15 }]]);
    expect(() => detectAnchorConflicts([a, b], coords)).not.toThrow();
    expect(detectAnchorConflicts([a, b], coords)).toEqual([]);
    // 全部无坐标同样安静返回空
    expect(detectAnchorConflicts([a, b], new Map())).toEqual([]);
  });

  it('非 MERCHANT Subject 无锚点，安静忽略', async () => {
    const store = new MemoryStore();
    const price = await store.ensureSubject({
      kind: 'PRICE_ITEM',
      canonical: 'price:rice:yangon:A',
      attrs: { kind: 'PRICE_ITEM', category: 'rice', market: 'yangon', grade: 'A' },
    });
    expect(anchorsOf(price)).toEqual([]);
    expect(detectAnchorConflicts([price], new Map())).toEqual([]);
  });
});

describe('T-102 写入校验 — ensureSubject', () => {
  it('指向不存在 Subject 的锚点写入被拒绝（铁律 10）', async () => {
    const store = new MemoryStore();
    await expect(
      makeMerchant(store, 'merchant:orphan', [
        { refSubjectId: unsafeSubjectId('ghost'), relation: 'NEXT_TO' },
      ]),
    ).rejects.toThrow(UnknownAnchorTargetError);
    // 拒收后无残留
    expect(await store.findSubject({ kind: 'MERCHANT', canonical: 'merchant:orphan' })).toBeNull();
  });

  it('自引用被拒绝', async () => {
    const store = new MemoryStore();
    // Subject id 是确定性的（sha256(kind|canonical)），构造自引用锚点
    const canonical = 'merchant:selfref';
    const ownId = unsafeSubjectId(sha256(`MERCHANT|${canonical}`));
    await expect(
      makeMerchant(store, canonical, [{ refSubjectId: ownId, relation: 'NEXT_TO' }]),
    ).rejects.toThrow(SelfAnchorError);
  });

  it('合法锚点写入成功并可被检测函数读取', async () => {
    const store = new MemoryStore();
    const a = await makeMerchant(store, 'merchant:ok-a');
    const b = await makeMerchant(store, 'merchant:ok-b', [{ refSubjectId: a.id, relation: 'NEXT_TO' }]);
    const found = await store.findSubject({ kind: 'MERCHANT', canonical: 'merchant:ok-b' });
    expect(anchorsOf(found!).map((x) => x.refSubjectId)).toEqual([a.id]);
    expect(b.verified).toBe(false);
  });
});

describe('T-102 锚点质量 — computeAnchorQuality', () => {
  async function setup(): Promise<{ a: Subject; b: Subject; c: Subject; conflicts: readonly AnchorConflict[] }> {
    const store = new MemoryStore();
    const a = await makeMerchant(store, 'merchant:qa');
    const b = await makeMerchant(store, 'merchant:qb', [{ refSubjectId: a.id, relation: 'NEXT_TO' }]);
    const c = await makeMerchant(store, 'merchant:qc', [{ refSubjectId: a.id, relation: 'NEXT_TO' }]);
    const coords = new Map<SubjectId, Coord>([
      [a.id, { lat: 16.8, lng: 96.15 }],
      [b.id, { lat: 16.8001, lng: 96.15 }],
      [c.id, { lat: 16.8036, lng: 96.15 }], // 与 a 相距 ~400m → 冲突
    ]);
    return { a, b, c, conflicts: detectAnchorConflicts([a, b, c], coords) };
  }

  it('被引用多且无冲突 → 分数高', async () => {
    const { a, b, c, conflicts } = await setup();
    const q = computeAnchorQuality(b.id, [a, b, c], conflicts);
    expect(q.citedBy).toBe(0); // b 引用别人，自己未被引用
    const qa = computeAnchorQuality(a.id, [a, b, c], conflicts);
    expect(qa.citedBy).toBe(2);
    expect(qa.conflictCount).toBe(1); // a-c 冲突（双方都计入）
    expect(qa.score).toBe(1);
  });

  it('冲突双方都降权', async () => {
    const { a, b, c, conflicts } = await setup();
    const qc = computeAnchorQuality(c.id, [a, b, c], conflicts);
    expect(qc.conflictCount).toBe(1);
  });

  it('零引用返回 score 0，不抛错', async () => {
    const { a, b, c } = await setup();
    const q = computeAnchorQuality(unsafeSubjectId('nobody-cites-me'), [a, b, c], []);
    expect(q).toEqual({ citedBy: 0, conflictCount: 0, score: 0 });
  });

  it('冲突数超过引用数时分数不为负', async () => {
    const { a, b, c } = await setup();
    const manyConflicts: AnchorConflict[] = [
      { subjectId: a.id, refSubjectId: b.id, declaredRelation: 'NEXT_TO', actualDistanceMeters: 400, expectedMaxMeters: 50 },
      { subjectId: c.id, refSubjectId: a.id, declaredRelation: 'NEXT_TO', actualDistanceMeters: 400, expectedMaxMeters: 50 },
      { subjectId: b.id, refSubjectId: a.id, declaredRelation: 'NEXT_TO', actualDistanceMeters: 400, expectedMaxMeters: 50 },
    ];
    const qa = computeAnchorQuality(a.id, [a, b, c], manyConflicts);
    expect(qa.score).toBe(0);
  });
});
