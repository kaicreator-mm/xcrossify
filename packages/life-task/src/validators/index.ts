/**
 * validators/ — 运行时校验原语（P1-05 / L3 Pattern A）。
 *
 *   schema.ts         运行时 schema 组合子（同源校验器 + 类型来源）
 *   sensitive.ts      隐私红线字段扫描
 *   validator.ts      Constraint + EvidenceRequirement 的组合校验
 *   decision-table.ts 类型化决策表（数据即规则，无 DSL）
 */

export * from './schema.js';
export * from './sensitive.js';
export * from './validator.js';
export * from './decision-table.js';
