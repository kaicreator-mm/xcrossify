/**
 * T-106 纠错队列 — 「只写不显示」通道。
 * 铁律 1：CONFIRMED 不自动改数据（判定权在确定性复核流程，不在民意）。
 * 铁律 8 关联：纠错是复核信号，不是填充来源。
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CORRECTION_NOTE_MAX_LENGTH,
  CorrectionAlreadyResolvedError,
  CorrectionNoteTooLongError,
  MemoryCorrectionQueue,
  MemoryStore,
  UnknownCorrectionError,
  observeFresh,
  type CorrectionReport,
} from '../src/index.js';
import { unsafeObserverId, unsafeSnapshotId, unsafeSubjectId } from '../src/types/unsafe-brand.js';

describe('T-106 纠错队列 — 提交与队列语义', () => {
  it('submit 只接受 subjectId / field / note —— 入参无任何身份字段（类型层保证）', async () => {
    const queue = new MemoryCorrectionQueue();
    // 该调用的编译通过本身即断言：签名中没有 userId / IP / 设备标识的位置。
    const report = await queue.submit({
      subjectId: unsafeSubjectId('m-1'),
      field: 'CLOSED',
      note: '这家店上个月已经关门了',
    });
    expect(report.status).toBe('PENDING');
    expect(report.id).toBeTruthy();
    expect(Object.keys(report).sort()).toEqual(
      ['field', 'id', 'note', 'reportedAt', 'status', 'subjectId'].sort(),
    );
  });

  it('note 超长被拒收（全链路统一为拒收，不截断）', async () => {
    const queue = new MemoryCorrectionQueue();
    const tooLong = '长'.repeat(CORRECTION_NOTE_MAX_LENGTH + 1);
    await expect(
      queue.submit({ subjectId: unsafeSubjectId('m-1'), field: 'OTHER', note: tooLong }),
    ).rejects.toThrow(CorrectionNoteTooLongError);
    // 边界值恰好等于上限则接受
    const ok = await queue.submit({
      subjectId: unsafeSubjectId('m-1'),
      field: 'OTHER',
      note: '长'.repeat(CORRECTION_NOTE_MAX_LENGTH),
    });
    expect(ok.note).toHaveLength(CORRECTION_NOTE_MAX_LENGTH);
  });

  it('pending 按提交顺序返回且只含 PENDING', async () => {
    const queue = new MemoryCorrectionQueue();
    const a = await queue.submit({ subjectId: unsafeSubjectId('m-1'), field: 'HOURS', note: 'a' });
    const b = await queue.submit({ subjectId: unsafeSubjectId('m-2'), field: 'PRICE', note: 'b' });
    await queue.resolve(b.id, 'CONFIRMED');
    const c = await queue.submit({ subjectId: unsafeSubjectId('m-1'), field: 'CHANNEL', note: 'c' });

    const list = await queue.pending();
    expect(list.map((r) => r.id)).toEqual([a.id, c.id]);

    const limited = await queue.pending(1);
    expect(limited.map((r) => r.id)).toEqual([a.id]);
  });

  it('resolve 未知 id 抛错', async () => {
    const queue = new MemoryCorrectionQueue();
    await expect(queue.resolve('nope', 'DISMISSED')).rejects.toThrow(UnknownCorrectionError);
  });

  it('heatmap 只统计待处理数，用于复核优先级', async () => {
    const queue = new MemoryCorrectionQueue();
    const m1 = unsafeSubjectId('m-1');
    const m2 = unsafeSubjectId('m-2');
    const r1 = await queue.submit({ subjectId: m1, field: 'HOURS', note: 'a' });
    await queue.submit({ subjectId: m1, field: 'PRICE', note: 'b' });
    await queue.submit({ subjectId: m2, field: 'CLOSED', note: 'c' });
    await queue.resolve(r1.id, 'DISMISSED');

    const heat = await queue.heatmap();
    expect(heat.get(m1)).toBe(1);
    expect(heat.get(m2)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// P0-03 — 并发复核：一份报告只能有一个结论落地
// ---------------------------------------------------------------------------

describe('T-106 纠错队列 — 并发复核（P0-03）', () => {
  it('并发 resolve 不同结论：只有一个落地，失败方显式冲突（不静默覆盖）', async () => {
    const queue = new MemoryCorrectionQueue();
    const report = await queue.submit({
      subjectId: unsafeSubjectId('m-1'),
      field: 'CLOSED',
      note: '这家店已经关门',
    });

    const settled = await Promise.allSettled([
      queue.resolve(report.id, 'CONFIRMED'),
      queue.resolve(report.id, 'DISMISSED'),
    ]);
    const won = settled.filter((r) => r.status === 'fulfilled');
    const lost = settled.filter((r) => r.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect((lost[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      CorrectionAlreadyResolvedError,
    );
    // 唯一结论就是先到那个（MemoryCorrectionQueue.resolve 的读改写之间没有 await，
    // 先调用的那一次必然先落地），没有被后到的结论改写
    expect(won[0]!.value.status).toBe('CONFIRMED');
    // 已出队：PENDING 队列与热力图都不再包含它
    expect((await queue.pending()).map((r) => r.id)).not.toContain(report.id);
    expect((await queue.heatmap()).get(unsafeSubjectId('m-1')) ?? 0).toBe(0);
  });

  it('并发 resolve 同一结论：幂等，全部拿到同一个结论', async () => {
    const queue = new MemoryCorrectionQueue();
    const report = await queue.submit({
      subjectId: unsafeSubjectId('m-1'),
      field: 'HOURS',
      note: '营业时间变了',
    });
    const results = await Promise.all([
      queue.resolve(report.id, 'DISMISSED'),
      queue.resolve(report.id, 'DISMISSED'),
      queue.resolve(report.id, 'DISMISSED'),
    ]);
    expect(results.map((r) => r.status)).toEqual(['DISMISSED', 'DISMISSED', 'DISMISSED']);
  });

  it('已落地结论不得改判：不同结论再次提交抛错，原结论保持不变', async () => {
    const queue = new MemoryCorrectionQueue();
    const report = await queue.submit({
      subjectId: unsafeSubjectId('m-1'),
      field: 'OTHER',
      note: '备注',
    });
    await queue.resolve(report.id, 'CONFIRMED');
    await expect(queue.resolve(report.id, 'DISMISSED')).rejects.toThrow(
      CorrectionAlreadyResolvedError,
    );
    // 相同结论重复提交仍然幂等
    expect((await queue.resolve(report.id, 'CONFIRMED')).status).toBe('CONFIRMED');
  });
});

describe('T-106 纠错队列 — 铁律 1：CONFIRMED 不自动改数据', () => {
  it('确认后原卡片不被修改（队列结构上不持有 Store）', async () => {
    const store = new MemoryStore();
    const subject = await store.ensureSubject({
      kind: 'MERCHANT',
      canonical: 'merchant:test',
      attrs: { kind: 'MERCHANT', township: 'yangon', categories: ['tea'] },
    });
    const card = await store.putCard({
      subjectId: subject.id,
      payload: {
        type: 'SUPPLIER',
        data: {
          name: '测试茶铺',
          channels: [],
          businessStatus: 'ACTIVE',
          licenseSeen: false,
        },
      },
      provenance: observeFresh(),
      observedAt: new Date(),
      observerId: unsafeObserverId('staff-001'),
      evidence: [{ kind: 'PHOTO', snapshotId: unsafeSnapshotId('0'.repeat(64)) }],
    });

    const queue = new MemoryCorrectionQueue();
    const report: CorrectionReport = await queue.submit({
      subjectId: subject.id,
      field: 'CLOSED',
      note: '已经停业',
    });
    await queue.resolve(report.id, 'CONFIRMED');

    const after = await store.getCard(card.id);
    expect(after).toEqual(card); // 卡片逐字段不变
    expect(report.status).toBe('PENDING'); // resolve 不改已返回对象，只改队列状态
    expect((await queue.pending()).map((r) => r.id)).not.toContain(report.id);
  });

  it('CorrectionReport 不出现在 QueryLayer 任何返回类型中（结构隔离）', () => {
    // 架构断言：查询层源码不得依赖纠错模块 ——
    // 一旦 import，「只写不显示」的承诺即破，depcruise 之外再补一道显式闸门。
    const querySrc = readFileSync(new URL('../src/query/query.ts', import.meta.url), 'utf8');
    expect(querySrc).not.toContain('correction');
  });
});
