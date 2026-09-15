/**
 * xcrossify 侧的源站/证据策略（P2-03 保留部分）。
 *
 * 这里只放「真正属于本项目领域策略」的东西：
 *   - 源站分层 tier 与发布门槛（A 单源 / B、C 两源交叉 / D 永不发布）；
 *   - 源站白名单条目的领域属性（分层、语种、类别）。
 *
 * 明确不放（已移交 EXT-CRAWLKIT，见任务报告缺口清单）：
 *   - 抓取执行与调度（频率、限速、robots、浏览器/HTTP 模式、selector）；
 *   - 抽取规则、编码归一、原始证据捕获、内容哈希、源站技术健康计算；
 *   - 新鲜度标签：唯一事实来源在 @xcrossify/core/freshness，本包不复制一份。
 */

import type { CrawlAcquisitionOptions, SourceHealth } from './contract.js';

export type SourceTier = 'A' | 'B' | 'C' | 'D';

export type SourceCategory =
  | 'GOVERNMENT'
  | 'CENTRAL_BANK'
  | 'CUSTOMS'
  | 'MEDIA'
  | 'ASSOCIATION'
  | 'SOCIAL';

/**
 * 源站白名单条目里的健康快照：CrawlKit 透传字段去掉 sourceId
 * （白名单以 id 为键，快照里再放一份只会有漂移空间）。
 */
export type SourceHealthSnapshot = Omit<SourceHealth, 'sourceId'>;

/**
 * 源站白名单条目（本项目领域策略）。
 *
 * health 是 CrawlKit 技术健康的本地快照（CK-04），仅用于本项目侧的
 * 「连续失败达阈值即告警/停用」判断 —— 它不代表编辑可信度（tier 才是）。
 */
export interface Source {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly tier: SourceTier;
  readonly lang: 'my' | 'en' | 'zh';
  readonly category: SourceCategory;
  /** 采集选项透传（CK-01 options）。本表只声明「要什么」，不声明「怎么抓」。 */
  readonly acquisition?: CrawlAcquisitionOptions;
  readonly enabled: boolean;
  readonly health: SourceHealthSnapshot;
}

// ---------------------------------------------------------------------------
// 分层发布规则 —— 本项目的业务规则，在代码层强制
// ---------------------------------------------------------------------------

/** D 类（社交媒体）只能触发核实，其内容永不进入发布流程。 */
export function canPublishFromTier(tier: SourceTier): boolean {
  return tier !== 'D';
}

/** A 类可单源发布；B/C 需两源交叉印证。 */
export function requiredSourceCount(tier: SourceTier): number {
  switch (tier) {
    case 'A':
      return 1;
    case 'B':
    case 'C':
      return 2;
    case 'D':
      return Number.POSITIVE_INFINITY; // 永不可发布
  }
}

export class TierViolationError extends Error {
  constructor(
    readonly tier: SourceTier,
    readonly have: number,
  ) {
    super(
      `分层发布规则违反：${tier} 类需要 ${requiredSourceCount(tier)} 个独立来源，当前只有 ${have} 个。`,
    );
    this.name = 'TierViolationError';
  }
}

export function assertPublishable(tier: SourceTier, independentSources: number): void {
  if (!canPublishFromTier(tier)) {
    throw new TierViolationError(tier, independentSources);
  }
  if (independentSources < requiredSourceCount(tier)) {
    throw new TierViolationError(tier, independentSources);
  }
}
