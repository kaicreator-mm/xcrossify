/**
 * @xcrossify/crawler-client —— CrawlKit 消费方适配器（P2-03）。
 *
 * 分层：
 *   contract.ts      消费方契约（EXT-CRAWLKIT 子集）+ 九类失败归一化 + 证据可用性判定
 *   wire.ts          响应运行时校验（无 schema 库，逐形状显式校验）
 *   transport.ts     传输层端口
 *   http-transport.ts 真实 HTTP 传输（AbortSignal 超时）
 *   client.ts        客户端：关联 id / 有界重试 / 版本检查 / 失败限流器
 *   policy.ts        xcrossify 领域策略：源站分层与发布门槛、源站白名单条目
 *   mock.ts          fixtures 传输层 + 契约测试 fake
 *
 * 不在这里的（已移交 EXT-CRAWLKIT）：抓取执行与调度、反爬、编码归一、
 * 通用抽取、原始证据捕获、内容哈希、源站技术健康计算。
 */

export * from './contract.js';
export * from './policy.js';
export * from './provider-failure.js';
export * from './transport.js';
export * from './http-transport.js';
export * from './client.js';
export * from './mock.js';
export * from './wire.js';
