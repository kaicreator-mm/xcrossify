/**
 * ReportedDowngrader — 转述内容自动降级（铁律 2 的采集侧强制）。
 *
 * 「老李说下周要涨」不是观察，是转述。LLM 在 Propose 层可能把
 * 这类内容标成 OBSERVED，本组件在确定性校验层把它压回 REPORTED。
 *
 * 判定规则（确定性，无模型参与）：
 *   - 转写文本命中转述词表（「XX说」「听说」「据」…）
 *       -> provenance 强制 deriveProvenance('REPORTED', 'REPORTED')，
 *          永不允许 observeFresh()；
 *   - 命中自述词表（「我看」「标价是」…）且未命中转述词表
 *       -> 允许 observeFresh()；
 *   - 两者都未命中
 *       -> 保守降级为 REPORTED。采集默认立场是怀疑，
 *          「看不清是不是亲眼所见」一律按转述处理。
 *
 * 词表可配置：默认值覆盖常见中文转述/自述表达，调用方可追加。
 */

import { deriveProvenance, observeFresh, type TrustedProvenance } from '@xcrossify/core';

export interface DowngraderConfig {
  /** 转述标记词表。命中任一即强制 REPORTED。 */
  readonly reportedMarkers: readonly string[];
  /** 自述标记词表。命中任一（且未命中转述词表）才允许 OBSERVED。 */
  readonly firstHandMarkers: readonly string[];
}

export const DEFAULT_REPORTED_MARKERS: readonly string[] = [
  '说',
  '听说',
  '据说',
  '据',
  '据称',
  '提到',
  '透露',
  '转述',
  '传闻',
  '听人讲',
  '别人讲',
];

export const DEFAULT_FIRSTHAND_MARKERS: readonly string[] = [
  '我看',
  '我看到',
  '我看了',
  '亲眼',
  '标价是',
  '标价',
  '牌价',
  '挂牌',
  '现场问',
  '亲自问',
  '刚问过',
  '今天问',
];

export interface DowngradeResult {
  /** 最终允许使用的 provenance。 */
  readonly provenance: TrustedProvenance;
  /** 命中的转述词（未命中为空数组）。 */
  readonly hitReported: readonly string[];
  /** 命中的自述词（未命中为空数组）。 */
  readonly hitFirstHand: readonly string[];
  /** true = 两表都未命中，按保守默认降级。 */
  readonly conservativeDefault: boolean;
}

export class ReportedDowngrader {
  private readonly reported: readonly string[];
  private readonly firstHand: readonly string[];

  constructor(config?: Partial<DowngraderConfig>) {
    this.reported = config?.reportedMarkers ?? DEFAULT_REPORTED_MARKERS;
    this.firstHand = config?.firstHandMarkers ?? DEFAULT_FIRSTHAND_MARKERS;
  }

  /** 依据转写文本判定候选卡片允许携带的 provenance。 */
  assess(transcriptZh: string): DowngradeResult {
    const hitReported = this.reported.filter((m) => transcriptZh.includes(m));
    const hitFirstHand = this.firstHand.filter((m) => transcriptZh.includes(m));

    if (hitReported.length > 0) {
      return {
        provenance: deriveProvenance('REPORTED', 'REPORTED'),
        hitReported,
        hitFirstHand,
        conservativeDefault: false,
      };
    }
    if (hitFirstHand.length > 0) {
      return {
        provenance: observeFresh(),
        hitReported,
        hitFirstHand,
        conservativeDefault: false,
      };
    }
    // 两表皆空：宁可错杀。转述词表永远不全，漏标的代价是
    // 把传闻当事实发布（铁律 2 的实际事故形态）。
    return {
      provenance: deriveProvenance('REPORTED', 'REPORTED'),
      hitReported,
      hitFirstHand,
      conservativeDefault: true,
    };
  }
}
