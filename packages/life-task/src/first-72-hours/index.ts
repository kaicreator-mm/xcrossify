/**
 * first-72-hours/ — 「落地头 72 小时」任务包定义（P3-01，HIGH）。
 *
 * 这里只导出「定义与组装」：五步词表、前提推导、证据要求、主张与约束、
 * 初始动作卡、路由决策表、定义巡检与任务包/计划装配。
 * 外部系统接线（运营商指引 / City Location / YISHU / CrawlKit / 证据抓取）
 * 属 P3-02..06，不在本目录实现（AGENTS.md §5）。
 *
 * 无 DSL：全部是静态类型化数据 + 纯函数（AGENTS.md §4 / L3 P3-01 Do not）。
 */

export * from './ids.js';
export * from './prerequisites.js';
export * from './evidence.js';
export * from './checks.js';
export * from './action-cards.js';
export * from './routing.js';
export * from './definition.js';
export * from './pack.js';
export * from './get-connected.js';
export * from './money.js';
export * from './get-to-destination.js';
export * from './communicate.js';
export * from './current-situation.js';
