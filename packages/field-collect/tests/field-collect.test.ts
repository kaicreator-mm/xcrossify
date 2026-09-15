/**
 * 田野采集 — 单元测试。
 *
 * 按 CLAUDE.md §5：优先写「违反不变量应当失败」的用例，
 * 而不只是 happy path。
 */

import { describe, expect, it } from 'vitest';
import {
  MemoryArchive,
  MemoryStore,
  observeFresh,
  type FactCardDraft,
  type SubjectDraft,
} from '@xcrossify/core';
import {
  checkPriceRange,
  FieldCollectPipeline,
  observerIdOf,
  RangeGuard,
  ReportedDowngrader,
  StubTranscriber,
  SubjectResolver,
  VoiceIntake,
  type CardProposer,
  type SubjectHintProvider,
} from '../src/index.js';

const OBSERVER = observerIdOf('staff-001');

const SESAME: SubjectDraft = {
  kind: 'PRICE_ITEM',
  canonical: 'price:sesame.black:yangon.bayinnaung:A',
  attrs: {
    kind: 'PRICE_ITEM',
    category: 'sesame.black',
    market: 'yangon.bayinnaung',
    grade: 'A',
  },
};

// ---------------------------------------------------------------------------
// RangeGuard
// ---------------------------------------------------------------------------

describe('RangeGuard — 价格离群防护', () => {
  it('超带价格触发 needsHumanConfirm，附历史分位与偏离比', () => {
    const guard = new RangeGuard();
    // 历史中位数 100，候选 200，偏离 1.0 > 0.5 带宽
    const v = guard.check(200, [90, 100, 110]);
    expect(v.needsHumanConfirm).toBe(true);
    expect(v.coldStart).toBe(false);
    expect(v.historicalMedian).toBe(100);
    expect(v.deviationRatio).toBeCloseTo(1.0, 10);
  });

  it('带内价格直接放行', () => {
    const guard = new RangeGuard();
    const v = guard.check(120, [90, 100, 110]);
    expect(v.needsHumanConfirm).toBe(false);
    expect(v.historicalMedian).toBe(100);
  });

  it('历史为空时放行但必须显式标注 coldStart（首月无防护敞口）', () => {
    const guard = new RangeGuard();
    const v = guard.check(99999, []);
    expect(v.needsHumanConfirm).toBe(false);
    expect(v.coldStart).toBe(true);
    expect(v.historicalMedian).toBeNull();
    expect(v.deviationRatio).toBeNull();
  });

  it('checkPriceRange 原语义保持：空历史 withinBand=true', () => {
    const r = checkPriceRange(50, []);
    expect(r.withinBand).toBe(true);
    expect(r.historicalMedian).toBeNull();
  });

  it('自定义带宽生效', () => {
    const tight = new RangeGuard(0.1);
    expect(tight.check(120, [100]).needsHumanConfirm).toBe(true);
    const loose = new RangeGuard(0.5);
    expect(loose.check(120, [100]).needsHumanConfirm).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// ReportedDowngrader — 铁律 2 的采集侧强制
// ---------------------------------------------------------------------------

describe('ReportedDowngrader — 转述自动降级', () => {
  const d = new ReportedDowngrader();

  it('「XX说」触发 REPORTED 降级，永不允许 observeFresh()', () => {
    const r = d.assess('黑芝麻老李说下周要涨到 3500');
    expect(r.provenance).toBe('REPORTED');
    expect(r.hitReported.length).toBeGreaterThan(0);
  });

  it('「听说」「据」同样触发降级', () => {
    expect(d.assess('听说曼德勒那边封关了').provenance).toBe('REPORTED');
    expect(d.assess('据协会通知下周调价').provenance).toBe('REPORTED');
  });

  it('自述词（「我看」「标价是」）允许 OBSERVED', () => {
    const r = d.assess('我看了今天的牌子，标价是 3200 一缅斤');
    expect(r.provenance).toBe('OBSERVED');
    expect(r.hitFirstHand.length).toBeGreaterThan(0);
  });

  it('自述与转述同时出现时转述优先（保守）', () => {
    const r = d.assess('我看了牌子，但老李说那是昨天的价');
    expect(r.provenance).toBe('REPORTED');
  });

  it('两表皆空时按保守默认降级为 REPORTED', () => {
    const r = d.assess('黑芝麻 3200');
    expect(r.provenance).toBe('REPORTED');
    expect(r.conservativeDefault).toBe(true);
  });

  it('词表可配置追加', () => {
    const custom = new ReportedDowngrader({ reportedMarkers: ['放话'] });
    expect(custom.assess('庄家放话要收货').provenance).toBe('REPORTED');
  });
});

// ---------------------------------------------------------------------------
// VoiceIntake — 铁律 11：原始语音永久保留
// ---------------------------------------------------------------------------

describe('VoiceIntake — 存档优先于转写', () => {
  it('录音字节存档后返回 SnapshotId，转写文本随附', async () => {
    const archive = new MemoryArchive();
    const intake = new VoiceIntake(archive, new StubTranscriber('标价是 3200'));
    const r = await intake.ingest({
      bytes: new TextEncoder().encode('fake-audio-bytes'),
      contentType: 'audio/opus',
      origin: 'device:staff-001',
    });
    expect(r.snapshotId).toBeTruthy();
    expect(r.transcriptZh).toBe('标价是 3200');
    // 存档可被回溯 —— 铁律 11 的实际含义
    expect(await archive.has(r.snapshotId)).toBe(true);
    const snap = await archive.get(r.snapshotId);
    expect(snap?.contentType).toBe('audio/opus');
    expect(snap?.origin).toBe('device:staff-001');
  });

  it('空录音拒绝继续（无档可存）', async () => {
    const intake = new VoiceIntake(new MemoryArchive(), new StubTranscriber('x'));
    await expect(
      intake.ingest({ bytes: new Uint8Array(0), contentType: 'audio/opus', origin: 'd' }),
    ).rejects.toThrow('录音字节为空');
  });
});

// ---------------------------------------------------------------------------
// SubjectResolver — 铁律 10 + 未核验标记
// ---------------------------------------------------------------------------

describe('SubjectResolver — 命名归位', () => {
  it('命中既有 Subject 时 isNew=false 且保持原核验状态', async () => {
    const store = new MemoryStore();
    await store.ensureSubject(SESAME, { verified: true });
    const r = await new SubjectResolver(store).resolve(SESAME);
    expect(r.isNew).toBe(false);
    expect(r.subject.verified).toBe(true);
  });

  it('找不到则新建并强制 verified=false（采集侧无核验权限）', async () => {
    const store = new MemoryStore();
    const r = await new SubjectResolver(store).resolve(SESAME);
    expect(r.isNew).toBe(true);
    expect(r.subject.verified).toBe(false);
    // 幂等：第二次解析命中同一个 Subject
    const again = await new SubjectResolver(store).resolve(SESAME);
    expect(again.isNew).toBe(false);
    expect(again.subject.id).toBe(r.subject.id);
  });
});

// ---------------------------------------------------------------------------
// FieldCollectPipeline — 全链路编排
// ---------------------------------------------------------------------------

function fixedProposer(drafts: readonly FactCardDraft[]): CardProposer {
  return { propose: async () => drafts };
}

/** 把所有草稿都归到同一个芝麻价格 Subject 的 hint provider。 */
const sesameHints: SubjectHintProvider = { subjectDraftFor: () => SESAME };

function priceDraft(amount: number, subjectId: FactCardDraft['subjectId']): FactCardDraft {
  return {
    subjectId,
    payload: {
      type: 'PRICE',
      data: {
        amount,
        currency: 'MMK',
        perAmount: 1,
        perUnit: 'viss',
        tradeLevel: 'WHOLESALE',
      },
    },
    // Propose 层只能给品牌值；最终值由管线按转写文本覆盖。
    provenance: observeFresh(),
    observedAt: new Date('2026-08-09T06:00:00Z'),
    observerId: OBSERVER,
  };
}

function makePipeline(opts: {
  transcript: string;
  drafts: readonly FactCardDraft[];
  store?: MemoryStore;
}) {
  const store = opts.store ?? new MemoryStore();
  const archive = new MemoryArchive();
  const pipeline = new FieldCollectPipeline({
    store,
    archive,
    transcriber: new StubTranscriber(opts.transcript),
    proposer: fixedProposer(opts.drafts),
    subjectHints: sesameHints,
  });
  return { store, archive, pipeline };
}

const AUDIO = {
  bytes: new TextEncoder().encode('audio'),
  contentType: 'audio/opus',
  origin: 'device:staff-001',
};

describe('FieldCollectPipeline — 端到端', () => {
  it('自述转写 + 带内价格 -> STORED，evidence 挂语音存档', async () => {
    const store = new MemoryStore();
    // 既有 Subject（已核验）+ 历史价格，让 RangeGuard 有带宽可依
    const subject = await store.ensureSubject(SESAME, { verified: true });
    await store.putCard({
      ...priceDraft(3000, subject.id),
      evidence: [{ kind: 'PHOTO', snapshotId: 'ab'.repeat(32) as never }],
    });

    const draft = priceDraft(3200, subject.id);
    const { pipeline } = makePipeline({
      transcript: '我看了今天的牌子，标价是 3200',
      drafts: [draft],
      store,
    });
    const report = await pipeline.run(AUDIO);

    expect(report.provenanceGate.provenance).toBe('OBSERVED');
    expect(report.outcomes).toHaveLength(1);
    const outcome = report.outcomes[0];
    expect(outcome?.status).toBe('STORED');
    expect(outcome?.card.provenance).toBe('OBSERVED');
    // 语音存档 ID 必须在 evidence 里（铁律 11 落到卡片上）
    expect(
      outcome?.card.evidence.some(
        (e) => e.kind === 'AUDIO' && e.snapshotId === report.intake.snapshotId,
      ),
    ).toBe(true);
    expect(report.newSubjects).toHaveLength(0);
  });

  it('转述转写 -> 卡片强制 REPORTED，即使草稿写了 observeFresh()', async () => {
    const store = new MemoryStore();
    const subject = await store.ensureSubject(SESAME, { verified: true });
    const draft = priceDraft(3500, subject.id); // LLM 标了 OBSERVED
    const { pipeline } = makePipeline({
      transcript: '老李说下周要涨到 3500',
      drafts: [draft],
      store,
    });
    const report = await pipeline.run(AUDIO);
    const outcome = report.outcomes[0];
    expect(report.provenanceGate.provenance).toBe('REPORTED');
    expect(outcome?.card.provenance).toBe('REPORTED');
  });

  it('超带价格 -> PENDING_HUMAN_CONFIRM，卡片仍入库不丢事实', async () => {
    const store = new MemoryStore();
    const subject = await store.ensureSubject(SESAME, { verified: true });
    await store.putCard({
      ...priceDraft(3000, subject.id),
      evidence: [{ kind: 'PHOTO', snapshotId: 'ab'.repeat(32) as never }],
    });
    // 价格翻倍，偏离 100% 远超 0.5 带宽
    const { pipeline } = makePipeline({
      transcript: '标价是 6000',
      drafts: [priceDraft(6000, subject.id)],
      store,
    });
    const report = await pipeline.run(AUDIO);
    const outcome = report.outcomes[0];
    expect(outcome?.status).toBe('PENDING_HUMAN_CONFIRM');
    if (outcome?.status === 'PENDING_HUMAN_CONFIRM') {
      expect(outcome.range.historicalMedian).toBe(3000);
      expect(outcome.range.deviationRatio).toBeGreaterThan(0.5);
    }
  });

  it('新 Subject 出现在 newSubjects 供人工归并队列消费', async () => {
    const store = new MemoryStore(); // 空库：Subject 不存在
    const draft = priceDraft(3200, 'placeholder' as never);
    const { pipeline } = makePipeline({
      transcript: '标价是 3200',
      drafts: [draft],
      store,
    });
    const report = await pipeline.run(AUDIO);
    expect(report.newSubjects).toHaveLength(1);
    expect(report.newSubjects[0]?.verified).toBe(false);
    const outcome = report.outcomes[0];
    expect(outcome?.subjectIsNew).toBe(true);
    // 首月无历史：coldStart 必须显式
    expect(outcome?.range?.coldStart).toBe(true);
  });

  it('零候选卡时记编码化 NO_RECORD 埋点；转写原文不进分析通道', async () => {
    const { MemoryProductAnalytics } = await import('@xcrossify/core');
    const analytics = new MemoryProductAnalytics();
    const store = new MemoryStore();
    const pipeline = new FieldCollectPipeline({
      store,
      archive: new MemoryArchive(),
      transcriber: new StubTranscriber('（无法辨认的噪音）'),
      proposer: fixedProposer([]),
      subjectHints: sesameHints,
      analytics,
    });
    const report = await pipeline.run(AUDIO);
    const noRecords = analytics.byKind('NO_RECORD');
    expect(noRecords).toHaveLength(1);
    expect(noRecords[0]?.reason).toBe('FIELD_COLLECT_NO_CARDS_PROPOSED');
    expect(noRecords[0]?.subjectId).toBeNull();
    // P0-07 去标识：转写原文（用户语音内容）不是分析通道的字段 ——
    // 它只随本次报告返回，未命中原文的长期去处是 MissLog / 受限审计。
    expect(noRecords[0]).not.toHaveProperty('rawText');
    expect(JSON.stringify(noRecords)).not.toContain('无法辨认的噪音');
    // 转写结果仍如实返回给调用方（存档 + 报告），只是不落无标识埋点。
    expect(report.intake.transcriptZh).toBe('（无法辨认的噪音）');
  });
});
