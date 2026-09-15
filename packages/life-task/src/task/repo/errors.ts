/**
 * 任务持久化的错误词汇与有界写重试（P1-07）。
 *
 * 三层分工（与既有契约一致）：
 *   1. 调用方输入不合约 → 返回确定性结果码（port.ts 的结果类型 / P1-03 步骤转移码），
 *      不抛异常 —— 与 P1-03「非法转移返回拒绝码」同一立场；
 *   2. 存储完整性（行被绕过仓储改写、引用的行不存在）与容量问题（争用耗尽）
 *      → 抛类型化错误，因为这些不是调用方能改对的东西；
 *   3. 步骤转移这类读改写的并发冲突 → 条件更新 + 有限次重算，耗尽才抛。
 *
 * 写冲突重试直接复用 core 的 P0-03 原语（withWriteRetry / isWriteConflict /
 * isUniqueViolation，经 @xcrossify/core 桶文件导出）：语义只有一份，两个存储域不各自漂移。
 * （此前本文件是 core retry.ts 的语义镜像 —— 当时 core 桶未导出重试原语，
 * 深导入被 depcruise 与包边界测试拦截；core 正式导出后按遗留项记录收敛为一处。）
 */

import {
  MAX_CREATE_RACE_ATTEMPTS,
  MAX_WRITE_ATTEMPTS,
  WRITE_RETRY_BASE_DELAY_MS,
  WriteConflictExhaustedError,
  isUniqueViolation,
  isWriteConflict,
  withWriteRetry,
} from '@xcrossify/core';
import { USER_ID_SCHEMA } from './records.js';

/** 默认最多尝试次数（含首次），与 core 的 MAX_WRITE_ATTEMPTS 同源。 */
export const MAX_TASK_WRITE_ATTEMPTS = MAX_WRITE_ATTEMPTS;

/** 退避基数（毫秒）。第 n 次重试等待 base * 2^(n-1)，封顶在 core 实现内。 */
export const TASK_WRITE_RETRY_BASE_DELAY_MS = WRITE_RETRY_BASE_DELAY_MS;

/** 幂等收敛循环（唯一约束冲突后重读胜出方 / 条件更新重算）的上限，与 core 同源。 */
export const MAX_TASK_CONVERGE_ATTEMPTS = MAX_CREATE_RACE_ATTEMPTS;

export { WriteConflictExhaustedError, isUniqueViolation, isWriteConflict };

/** P0-03 语义的唯一实现（core）；本域只换了一个域内名字。 */
export const withTaskWriteRetry = withWriteRetry;

/**
 * 键不是合法形状（用户标识 / 包 ID / 步骤 ID）。
 * 这是调用方的编码错误（把自由文本当键用），不是可以静默归一的数据。
 */
export class InvalidTaskKeyError extends Error {
  constructor(
    readonly what: string,
    readonly value: unknown,
  ) {
    super(`${what} 不是合法键：${describe(value)} —— 键必须是不含空白与自由文本的稳定标识。`);
    this.name = 'InvalidTaskKeyError';
  }
}

/**
 * 持久化行不合约 —— 数据被绕过仓储改写，或迁移只回填了一半。
 * 读取路径遇到这种行时显式失败：静默跳过会让「查不到」与「数据坏了」看起来一样。
 */
export class MalformedTaskRowError extends Error {
  constructor(
    readonly entity: string,
    readonly detail: string,
  ) {
    super(`${entity} 行非法：${detail} —— 数据可能被绕过仓储写入，或迁移只回填了一半。`);
    this.name = 'MalformedTaskRowError';
  }
}

/** 稳定描述（不依赖 JSON.stringify 的循环行为，不抛异常）。 */
function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (value === undefined) return 'undefined';
  if (value instanceof Date) return `Date(${value.toISOString()})`;
  return typeof value;
}

/** 校验用户标识，返回规范化后的键；不合法抛 InvalidTaskKeyError。 */
export function assertUserId(userId: unknown): string {
  const parsed = USER_ID_SCHEMA.parse(userId);
  if (!parsed.ok) throw new InvalidTaskKeyError('用户标识', userId);
  return parsed.value;
}

/** 校验包/步骤/记录 ID 这类键；不合法抛 InvalidTaskKeyError。 */
export function assertTaskKey(what: string, value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 128) {
    throw new InvalidTaskKeyError(what, value);
  }
  return value;
}
