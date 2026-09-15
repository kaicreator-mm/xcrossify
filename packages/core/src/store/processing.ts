/**
 * P0-01 — 可持久化的处理状态（Durable Processing State）。
 *
 * 解决的问题：采集/处理链路曾在「持久化结果之前」就把工作标记为完成
 * （内存 Set 先行记账），崩溃或入库失败后内容被误判为 UNCHANGED，永远无法安全重试。
 *
 * 本模块冻结处理台账契约：
 *   - 状态机只有六个状态，迁移规则由 PROCESSING_TRANSITIONS 唯一收口
 *     （确定性代码决定状态迁移 —— LLM 输出只是 Propose 层的输入，永不代表状态）；
 *   - 只有 STORED / SKIPPED 是「终态成功」，FAILED_TERMINAL 是「终态失败」；
 *   - RECEIVED / PROCESSING / FAILED_RETRYABLE 都是非终态：
 *     崩溃遗留的 RECEIVED / PROCESSING 记录在下一次认领时被恢复重试，
 *     FAILED_RETRYABLE 显式允许重试 —— 可重试失败永远不得变成 UNCHANGED；
 *   - 幂等键 = sourceId | rawHash（内容寻址：同内容重复到达命中同一记录）。
 *
 * 与 Store/Archive 同级：处理状态必须穿透持久化边界（铁律 9 的配套结构），
 * 内存实现只服务单进程测试/开发，生产实现见 prisma-store.ts。
 */

import type { CardId, SnapshotId } from '../types/branded.js';

// ---------------------------------------------------------------------------
// 状态与迁移表
// ---------------------------------------------------------------------------

export const PROCESSING_STATES = [
  'RECEIVED',
  'PROCESSING',
  'STORED',
  'SKIPPED',
  'FAILED_RETRYABLE',
  'FAILED_TERMINAL',
] as const;

export type ProcessingState = (typeof PROCESSING_STATES)[number];

/** 终态成功：处理结论已持久化，重复到达直接按既有结论应答。 */
export const TERMINAL_SUCCESS_STATES: readonly ProcessingState[] = ['STORED', 'SKIPPED'];

export function isTerminalProcessingState(state: ProcessingState): boolean {
  return state === 'STORED' || state === 'SKIPPED' || state === 'FAILED_TERMINAL';
}

/**
 * 合法迁移表（Pattern C：表驱动，纯函数判定；持久层只调用，不自定义规则）。
 *
 *   (无记录) → RECEIVED            receive：持久化「已收到」意图
 *   RECEIVED → PROCESSING          begin：首次认领
 *   PROCESSING → PROCESSING        begin：崩溃恢复（上次尝试死在 PROCESSING）
 *   FAILED_RETRYABLE → PROCESSING  begin：显式重试
 *   PROCESSING → STORED / SKIPPED  完成：durable 结果已写入 / 确定性跳过
 *   * → FAILED_RETRYABLE           瞬时失败（崩溃/存储/LLM 调用失败），可重试
 *   * → FAILED_TERMINAL            确定性违例（同样的输入重试必然同样失败）
 *   FAILED_RETRYABLE → FAILED_TERMINAL  重试策略升级（人工或后续重试预算）
 *
 * 终态（STORED / SKIPPED / FAILED_TERMINAL）没有出边：结论一旦持久化不可改写，
 * 修正走 supersede / correction 通道，不在台账上原地改判。
 */
export const PROCESSING_TRANSITIONS: Readonly<
  Record<ProcessingState, readonly ProcessingState[]>
> = {
  RECEIVED: ['PROCESSING', 'FAILED_RETRYABLE', 'FAILED_TERMINAL'],
  PROCESSING: ['PROCESSING', 'STORED', 'SKIPPED', 'FAILED_RETRYABLE', 'FAILED_TERMINAL'],
  FAILED_RETRYABLE: ['PROCESSING', 'FAILED_TERMINAL'],
  STORED: [],
  SKIPPED: [],
  FAILED_TERMINAL: [],
};

export function canTransitionProcessing(from: ProcessingState, to: ProcessingState): boolean {
  return PROCESSING_TRANSITIONS[from].includes(to);
}

/** 归一化失败信息：code 供程序化巡检，message 供人读。 */
export interface ProcessingFailure {
  readonly code: string;
  readonly message: string;
}

// ---------------------------------------------------------------------------
// 处理记录
// ---------------------------------------------------------------------------

/**
 * 一条「源站 × 内容」的处理台账。
 * key 是幂等键：同 (sourceId, rawHash) 的重试/重复到达命中同一记录，
 * 因此重复重试不会产生第二条 durable 结果。
 */
export interface ProcessingRecord {
  readonly key: string;
  readonly sourceId: string;
  readonly rawHash: string;
  readonly state: ProcessingState;
  /** 认领次数（含崩溃恢复）。首次处理为 1。 */
  readonly attempts: number;
  /** 原文存档快照（begin 时回填 —— 存档先于处理，铁律 11）。 */
  readonly snapshotId: SnapshotId | null;
  /** STORED 时回填：durable 结果卡片。 */
  readonly cardId: CardId | null;
  /** SKIPPED 时回填：确定性跳过原因。 */
  readonly skipReason: string | null;
  /** FAILED_* 时回填：最近一次失败。 */
  readonly failure: ProcessingFailure | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** 幂等键的唯一生成处 —— 调用方不得自行拼接，防止键格式漂移。 */
export function processingKeyOf(sourceId: string, rawHash: string): string {
  return `${sourceId}|${rawHash}`;
}

// ---------------------------------------------------------------------------
// 错误
// ---------------------------------------------------------------------------

/** 非法状态迁移 —— 持久层实现与调用方共用的同一道闸门。 */
export class IllegalProcessingTransitionError extends Error {
  constructor(
    readonly key: string,
    readonly from: ProcessingState,
    readonly to: ProcessingState,
  ) {
    super(
      `处理台账非法迁移：${key} ${from} -> ${to}。` +
        `合法出边：${PROCESSING_TRANSITIONS[from].join('/') || '（终态，无出边）'}。`,
    );
    this.name = 'IllegalProcessingTransitionError';
  }
}

/** 对不存在的记录执行 begin/complete/fail —— 必须先 receive。 */
export class UnknownProcessingRecordError extends Error {
  constructor(readonly key: string) {
    super(`处理台账不存在记录：${key}。认领/完成/记败之前必须先 receive。`);
    this.name = 'UnknownProcessingRecordError';
  }
}

// ---------------------------------------------------------------------------
// ProcessingLedger —— 处理状态的持久化端口
// ---------------------------------------------------------------------------

export interface ProcessingIntent {
  /** processingKeyOf(sourceId, rawHash)。 */
  readonly key: string;
  readonly sourceId: string;
  readonly rawHash: string;
}

/**
 * 处理台账。所有方法都是幂等/可重入的，调用方（管线）按
 * 「持久化意图 → 干活 → 持久化结果」的顺序使用，不在远程调用期间持有事务。
 *
 * 并发模型：同一 key 同时只允许一个活跃尝试；单进程管线按 await 串行即可满足。
 * 跨进程的原子认领强化（ fencing / 序列化冲突重试）属 P0-03 范围。
 */
export interface ProcessingLedger {
  /**
   * 持久化「已收到」意图。幂等：记录已存在时不做任何变更
   * （不改写状态、不清空结论、不增加 attempts），直接返回既有记录。
   */
  receive(intent: ProcessingIntent): Promise<ProcessingRecord>;

  /**
   * 认领处理权并回填快照：RECEIVED / FAILED_RETRYABLE → PROCESSING，
   * 崩溃遗留的 PROCESSING → PROCESSING（恢复，attempts + 1）。
   * 终态记录不可认领，返回 null —— 调用方按既有结论应答，不得重复处理。
   */
  begin(key: string, parts: { readonly snapshotId: SnapshotId }): Promise<ProcessingRecord | null>;

  /** durable 卡片已写入 —— 只有这一步之后工作才算完成。 */
  completeStored(key: string, cardId: CardId): Promise<ProcessingRecord>;

  /** 确定性跳过（层级不足/无可抽内容/缺必填字段/无日期）—— 终态成功。 */
  completeSkipped(key: string, reason: string): Promise<ProcessingRecord>;

  /** 瞬时失败：崩溃/存储/LLM 调用失败等，重试可能成功。 */
  failRetryable(key: string, failure: ProcessingFailure): Promise<ProcessingRecord>;

  /** 确定性违例：同样输入重试必然同样失败，禁止再消耗资源。 */
  failTerminal(key: string, failure: ProcessingFailure): Promise<ProcessingRecord>;

  get(key: string): Promise<ProcessingRecord | null>;
}
