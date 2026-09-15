/**
 * 模块 4 — 田野采集
 *
 * 员工用中文口述 -> LLM 抽出候选卡片 -> 确定性校验 -> 入库
 * 产出：PRICE / SUPPLIER / TRANSPORT
 *
 * 关键设计：采集链路全程用中文，绕开缅语 ASR 这个最弱环节。
 * 员工会中文是这个设计成立的前提。
 */

export * from './ids.js';
export * from './voice-intake.js';
export * from './proposer.js';
export * from './range-guard.js';
export * from './subject-resolver.js';
export * from './reported-downgrader.js';
export * from './pipeline.js';
export * from './completeness.js'; // T-202 采集完整度判据
