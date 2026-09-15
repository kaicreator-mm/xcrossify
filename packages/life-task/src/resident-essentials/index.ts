/**
 * resident-essentials/ — 常住生活必备事项（P5-01 起填充）。
 *
 * P1 只建立目录边界：住房/水电/网络/本地维修等任务包定义属于 Phase 5。
 * 支付自动化与凭据存储在此永久禁止（AGENTS.md §6）。
 *
 * 目录：
 *   housing-bills-definition.ts  P5-01 词表与五类账务事项定义（事项/周期/证据要求/话术模板）
 *   housing-bills.ts             P5-01 装配（输入边界 / 摘要视图 / 待办清单 / 动作卡 / 完成判定）
 */

export * from './housing-bills-definition.js';
export * from './housing-bills.js';
