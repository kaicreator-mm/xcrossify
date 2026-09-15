/**
 * RangeGuard — 价格离群防护。
 *
 * 基于 checkPriceRange。语义刻意保持「三态」而非二元：
 *   - 带内            -> 直接放行
 *   - 超带            -> 不自动拒绝也不自动接受，挂起待人工确认
 *   - 历史为空        -> 放行但必须显式标注 coldStart
 *
 * 首月没有历史就没有离群防护 —— 这个敞口必须在结果里显式，
 * 否则「放行」会被误读成「已校验」。
 */

export interface RangeCheckResult {
  readonly withinBand: boolean;
  readonly historicalMedian: number | null;
  readonly deviationRatio: number | null;
}

/** 价格离群检测。超出带宽则要求人工确认，不自动拒绝也不自动接受。 */
export function checkPriceRange(
  candidate: number,
  history: readonly number[],
  bandRatio = 0.5,
): RangeCheckResult {
  if (history.length === 0) {
    return { withinBand: true, historicalMedian: null, deviationRatio: null };
  }
  const sorted = [...history].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 0
      ? ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
      : (sorted[mid] ?? 0);
  if (median === 0) {
    return { withinBand: true, historicalMedian: median, deviationRatio: null };
  }
  const deviation = Math.abs(candidate - median) / median;
  return { withinBand: deviation <= bandRatio, historicalMedian: median, deviationRatio: deviation };
}

export interface RangeGuardVerdict {
  /** true = 挂起，进入人工确认队列；false = 放行。 */
  readonly needsHumanConfirm: boolean;
  /** 历史为空（首月冷启动）：withinBand 恒 true 但不代表经过校验。 */
  readonly coldStart: boolean;
  readonly historicalMedian: number | null;
  readonly deviationRatio: number | null;
}

export class RangeGuard {
  /**
   * @param bandRatio 带宽（相对中位数的偏离比例），默认 0.5。
   *                  标定值属待决策事项，调整时改 core 层标定而不是各调用方。
   */
  constructor(private readonly bandRatio = 0.5) {}

  /**
   * @param candidate 候选价格（数值部分；单位/币种一致性由调用方保证）。
   * @param history   同 Subject 的历史价格序列（observedAt 升/乱序均可）。
   */
  check(candidate: number, history: readonly number[]): RangeGuardVerdict {
    const coldStart = history.length === 0;
    const r = checkPriceRange(candidate, history, this.bandRatio);
    return {
      needsHumanConfirm: !r.withinBand,
      coldStart,
      historicalMedian: r.historicalMedian,
      deviationRatio: r.deviationRatio,
    };
  }
}
