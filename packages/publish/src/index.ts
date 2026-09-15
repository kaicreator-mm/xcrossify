/**
 * 模块 5 — 发布
 *
 * 公众号推文生成、网站内容区、时间序列图表。
 * 所有数字必须来自卡片槽位 —— 使用 @xcrossify/core 的 runPublishGate。
 *
 * 日更降级策略（连续性优先于完整性）：
 *   完整版：有 3 条以上法规/风险卡  -> 正常推送
 *   简版：  只有汇率/油价/金价固定字段 -> 仍推送，标注「今日无重大动态」
 *   绝不为凑内容而生成分析。
 */

export { decideBriefTier, DegradeStrategy } from './degrade.js';
export type { BriefInputs, BriefPlan, BriefSources, BriefTier } from './degrade.js';

export { DailyBriefComposer } from './brief.js';
export type { ComposeInput, ComposeResult, PriceSectionInput } from './brief.js';

export { BRIEF_TEMPLATES, renderAmount, renderPriceLine, renderRateLine, renderTemplate } from './brief-template.js';
export type { RenderedTemplate } from './brief-template.js';

export { PermalinkRouter } from './permalink.js';

export { SeriesChart } from './series-chart.js';
export type { SeriesChartData, SeriesChartPoint } from './series-chart.js';

export { AnchorInjector } from './anchors.js';
export type { Anchor } from './anchors.js';
