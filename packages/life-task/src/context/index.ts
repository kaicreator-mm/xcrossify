/**
 * context/ — 任务上下文（P1-02）。
 *
 * 最小 UserContext：语言、可选国籍/到达日期、三个位置锚点、SIM 与支付就绪度。
 * 隐私红线字段在运行时被确定性拒绝（validators/sensitive）。
 */

export * from './language.js';
export * from './location-ref.js';
export * from './user-context.js';
export * from './dto.js';
