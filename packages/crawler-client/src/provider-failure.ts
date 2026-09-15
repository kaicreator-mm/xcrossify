/**
 * 归一化失败的异常收口（P2-05）。
 *
 * 端口一律返回 ProviderResult；调用方需要 throw 语义（例如进入处理台账的
 * 失败记账）时，必须经由本文件的 unwrap —— 不允许把 provider 原始异常
 * 直接抛出去，也不允许用「默认值」把失败吞掉。
 */

import type { ProviderFailure, ProviderResult } from './contract.js';

/** 归一化失败的可抛出形态。code/retryable 供调用方决定记账终态。 */
export class ProviderCallFailure extends Error {
  readonly code: ProviderFailure['code'];
  readonly retryable: boolean;
  readonly correlationId: string;
  readonly failure: ProviderFailure;

  constructor(failure: ProviderFailure) {
    super(`CrawlKit 调用失败 [${failure.code}]：${failure.message}`);
    this.name = 'ProviderCallFailure';
    this.failure = failure;
    this.code = failure.code;
    this.retryable = failure.retryable;
    this.correlationId = failure.correlationId;
  }
}

/** 成功取值，失败抛出 ProviderCallFailure；不提供任何兜底默认值。 */
export function unwrap<T>(result: ProviderResult<T>): T {
  if (result.ok) return result.value;
  throw new ProviderCallFailure(result.error);
}
