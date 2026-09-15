/**
 * task/ — 任务包与步骤状态契约（P1-03）+ 任务持久化仓储（P1-06/P1-07）。
 *
 * 仓储词汇经本桶导出：port（端口与结果码）、records（记录契约）、errors（键断言
 * 与写重试）、memory 实现；Prisma 实现一并导出（与 core 导出 PrismaStore 同一先例
 * —— 客户端实例仍由组合根/测试构造注入，本包不建连接）。
 */

export * from './state.js';
export * from './step.js';
export * from './pack.js';
export * from './repo/port.js';
export * from './repo/records.js';
export * from './repo/errors.js';
export * from './repo/memory-task-repo.js';
export * from './repo/prisma-task-repo.js';
