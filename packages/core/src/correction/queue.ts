/**
 * 纠错队列（T-106）— 「只写不显示」的用户纠错通道。
 *
 * 不做 UGC 的代价是失去用户纠错兜底：一个死链等于记录完全无效。
 * 解法：无公开面、无作者身份、无审核义务的写入通道 ——
 * 不引入已规避的内容风险，但保住数据新鲜度的关键输入。
 *
 * 三条结构性保证（不靠约定，靠类型与依赖方向）：
 *   1. submit 入参不含任何身份字段 —— 类型层杜绝 userId / IP / 设备标识；
 *   2. CorrectionReport 不得出现在面向用户的返回体中 ——
 *      QueryLayer 不依赖本模块，无任何读取路径通向对外接口；
 *   3. CONFIRMED 不自动改数据 —— 本模块不持有 Store 引用，
 *      结构上不可能修改卡片。确认只提升该 Subject 的复核优先级
 *      （heatmap 即优先级信号）。让用户投票直接改数据等于把 UGC
 *      从后门请回来（铁律 1：判定必须是确定性代码，而非民意）。
 */

import { randomUUID } from 'node:crypto';
import type { SubjectId } from '../types/branded.js';

export type CorrectionField = 'CHANNEL' | 'ADDRESS' | 'HOURS' | 'PRICE' | 'CLOSED' | 'OTHER';

export type CorrectionStatus = 'PENDING' | 'CONFIRMED' | 'DISMISSED';

/** 自由文本长度上限。超长直接拒收（与截断二选一，全链路统一为拒收）。 */
export const CORRECTION_NOTE_MAX_LENGTH = 200;

export interface CorrectionReport {
  readonly id: string;
  readonly subjectId: SubjectId;
  readonly field: CorrectionField;
  /** 自由文本，长度上限 200。永不公开展示。 */
  readonly note: string;
  readonly reportedAt: Date;
  readonly status: CorrectionStatus;
}

export class CorrectionNoteTooLongError extends Error {
  constructor(readonly length: number) {
    super(
      `纠错备注长度 ${length} 超出上限 ${CORRECTION_NOTE_MAX_LENGTH}。` +
        `请精简后重新提交 —— 不截断，避免静默丢失用户输入。`,
    );
    this.name = 'CorrectionNoteTooLongError';
  }
}

export class UnknownCorrectionError extends Error {
  constructor(readonly correctionId: string) {
    super(`未找到纠错报告：${correctionId}。`);
    this.name = 'UnknownCorrectionError';
  }
}

/**
 * 同一份报告已被给出**不同**结论 —— 并发复核下这是丢写：
 * 后到的 resolve 会静默覆盖先到的结论。改为显式冲突。
 * 结论相同的重复 resolve 是幂等的，不抛此错。
 */
export class CorrectionAlreadyResolvedError extends Error {
  constructor(
    readonly correctionId: string,
    readonly existing: Exclude<CorrectionStatus, 'PENDING'>,
    readonly attempted: Exclude<CorrectionStatus, 'PENDING'>,
  ) {
    super(
      `纠错报告 ${correctionId} 已给出结论「${existing}」，不能再改成「${attempted}」。` +
        `复核结论一经落地不可原地改写 —— 需要改判请提交新的纠错报告。`,
    );
    this.name = 'CorrectionAlreadyResolvedError';
  }
}

export interface CorrectionQueue {
  /** 入参不含任何身份字段 —— 类型层保证。 */
  submit(input: {
    subjectId: SubjectId;
    field: CorrectionField;
    note: string;
  }): Promise<CorrectionReport>;

  /** 待处理报告，按提交时间先进先出。仅供内部复核界面消费。 */
  pending(limit?: number): Promise<readonly CorrectionReport[]>;

  /**
   * 复核结论。CONFIRMED 不触发任何数据修改 ——
   * 只改变该报告状态，Subject 的复核优先级经 heatmap 浮现。
   *
   * P0-03 并发语义：报告只能有一次结论落地。相同结论重复提交幂等返回；
   * 不同结论抛 CorrectionAlreadyResolvedError，不静默覆盖先到的结论。
   */
  resolve(id: string, status: 'CONFIRMED' | 'DISMISSED'): Promise<CorrectionReport>;

  /** 同一 Subject 的待处理报告数，用于排复核优先级。 */
  heatmap(): Promise<ReadonlyMap<SubjectId, number>>;
}

/**
 * 内存实现：单进程内生效。持久化是组合根的职责，接口保持稳定。
 * 刻意不注入 Store —— 「CONFIRMED 不改数据」由依赖方向保证，而非纪律。
 */
export class MemoryCorrectionQueue implements CorrectionQueue {
  private readonly reports = new Map<string, CorrectionReport>();
  /** 提交顺序台账：pending 按 FIFO 出队。 */
  private readonly order: string[] = [];

  async submit(input: {
    subjectId: SubjectId;
    field: CorrectionField;
    note: string;
  }): Promise<CorrectionReport> {
    if (input.note.length > CORRECTION_NOTE_MAX_LENGTH) {
      throw new CorrectionNoteTooLongError(input.note.length);
    }
    const report: CorrectionReport = {
      id: randomUUID(),
      subjectId: input.subjectId,
      field: input.field,
      note: input.note,
      reportedAt: new Date(),
      status: 'PENDING',
    };
    this.reports.set(report.id, report);
    this.order.push(report.id);
    return report;
  }

  async pending(limit?: number): Promise<readonly CorrectionReport[]> {
    const out: CorrectionReport[] = [];
    for (const id of this.order) {
      if (limit !== undefined && out.length >= limit) break;
      const r = this.reports.get(id);
      if (r && r.status === 'PENDING') out.push(r);
    }
    return out;
  }

  async resolve(id: string, status: 'CONFIRMED' | 'DISMISSED'): Promise<CorrectionReport> {
    const current = this.reports.get(id);
    if (!current) throw new UnknownCorrectionError(id);
    if (current.status === status) return current; // 重复提交同一结论：幂等
    // 结论已落地：不改写。读到旧值再写回 = 覆盖先到的结论（丢写）。
    if (current.status !== 'PENDING') {
      throw new CorrectionAlreadyResolvedError(id, current.status, status);
    }
    // 读改写之间没有 await：JS 单线程下不存在交错，并发 resolve 不可能双写。
    const next: CorrectionReport = { ...current, status };
    this.reports.set(id, next);
    return next;
  }

  async heatmap(): Promise<ReadonlyMap<SubjectId, number>> {
    const counts = new Map<SubjectId, number>();
    for (const r of this.reports.values()) {
      if (r.status !== 'PENDING') continue;
      counts.set(r.subjectId, (counts.get(r.subjectId) ?? 0) + 1);
    }
    return counts;
  }
}
