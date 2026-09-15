/**
 * 模块 7 — 服务履约
 *
 * 行程编排、随行助手、报告生成、线索管理。
 * 这是唯一从第一天就能收钱的模块。
 *
 * 交付杠杆的目标：把妻子从「一个月陪 5 趟」变成「编排 20 趟、只亲自陪最难的 3 趟」。
 * 永久瓶颈：约供应商与关键谈判不可委托。
 *
 * 随行助手硬约束：不允许生成任何未经卡片支撑的数字或承诺。
 * 查不到就回「无记录」—— 会编价格的助手比没有助手更危险。
 */

export * from './lead.js';
export * from './trip-planner.js';
export * from './checklist.js';
export * from './escort.js';
export * from './trip-report.js';
export * from './lead-tracker.js';
