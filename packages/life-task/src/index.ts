/**
 * @xcrossify/life-task — v0.2.0 唯一新增产品包（P1-01）。
 *
 * 职责：把「外国人在中国/缅甸落地到常住」的生活任务变成
 * 语言中性的任务包、步骤状态、动作原语与本地确定性校验。
 *
 * 明确不做（AGENTS.md §4 铁律，L3 Do not）：
 *   - 不做通用 Workflow / Rules / Evaluation / Replay 引擎；
 *     P1-05 的 Constraint / EvidenceRequirement / Validator / 决策表只是
 *     静态类型化组合（纯函数 + 数据），没有 DSL、表达式语言或插件系统；
 *   - 不做地名主数据（LocationRef 只是外部权威 ID 的引用）；
 *   - 不做翻译执行、爬取、LLM 调用（分别归 YISHU / CrawlKit / AI Runtime）；
 *     域内的 proposal（LLM 输出）只能作为待校验输入，判定永远在本地；
 *   - 不直连数据库：持久化经 core 的 Store 边界（P1-06/P1-07 落地）。
 *
 * 目录：
 *   context/              最小 UserContext（P1-02）
 *   task/                 任务包 / 步骤状态契约（P1-03）
 *   action-card/          语言中性动作原语与任务卡（P1-04）
 *   constraints/          原子约束（P1-05）
 *   evidence/             证据引用、新鲜度、证据要求（P1-04/P1-05）
 *   validators/           运行时 schema、隐私红线、Validator、决策表（P1-05）
 *   first-72-hours/       P3 的具体任务定义
 *   resident-essentials/  P5 的具体任务定义
 *   scenarios/            P7 的场景夹具
 */

export * from './validators/index.js';
export * from './constraints/index.js';
export * from './context/index.js';
export * from './evidence/index.js';
export * from './task/index.js';
export * from './action-card/index.js';
export * from './first-72-hours/index.js';
export * from './resident-essentials/index.js';
export * from './scenarios/index.js';
