/**
 * 模块 3 — 术语与场景管理
 *
 * 重要边界：术语主库在公共翻译服务。
 * 本模块只存审批工作流与推送审计日志（append-only），不存术语本体。
 * 任何「当前译法」查询一律走公共服务 —— 避免双主库。
 */

export * from './draft.js';
export * from './approval-queue.js';
export * from './push-audit-log.js';
export * from './reflow.js';
export * from './miss-ingestor.js';
export * from './scene-editor.js';
