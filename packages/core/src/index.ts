export * from './types/branded.js';
export * from './types/subject.js';
export * from './types/fact-card.js';
export * from './types/observer.js'; // T-103 observer 角色注册表
export * from './freshness/policy.js';
export * from './store/store.js';
export * from './store/processing.js'; // P0-01 可持久化处理状态
export * from './store/memory-store.js';
export * from './store/prisma-store.js';
export * from './store/retry.js'; // P0-03 写冲突有界重试原语（P1-07 语义镜像收敛点）
// P1-06/P1-07 任务域持久化：生成客户端经本桶文件唯一出口暴露。
// 构造仍只发生在组合根与测试里；life-task 的 PrismaTaskRepository 只经这里拿到
// 客户端类型与 Prisma 命名空间常量（DbNull），不得深导入 generated 目录
//（depcruise no-core-internals / life-task 包边界测试双向拦截）。
export { PrismaClient, Prisma } from './store/generated/prisma/client.js';
export * from './query/query.js';
export * from './publish/gate.js';
export * from './telemetry/telemetry.js';
export * from './telemetry/aggregate.js'; // T-107 埋点分层（无标识聚合）
export * from './correction/queue.js'; // T-106 纠错队列
export * from './derived/state.js'; // T-100 派生态
export * from './derived/memory-derived-store.js'; // T-100 派生态内存实现
export * from './derived/coordinate.js'; // T-108 代表坐标
export * from './anchor/validate.js'; // T-102 锚点关系
export * from './address/card.js'; // T-105 地址卡
export * from './freshness/label.js'; // T-103 新鲜度文案
export * from './matching/normalize.js'; // T-104 容错匹配（归一化 + 精确匹配）

// 注意：types/unsafe-brand.js 刻意不在此导出。
// unsafe* 构造函数是品牌体系的逃生舱口，仅限 core 内部与测试使用；
// 外部包经本桶文件拿不到它们，深相对导入由 depcruise no-core-internals 拦截。
