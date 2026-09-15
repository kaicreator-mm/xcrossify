/**
 * P4-03 — 语言中性任务/动作 key（文案层契约，L3 Pattern G）。
 *
 * 领域/任务数据只携带这里的语言中性 key；zh-CN 与 en 字典
 * （app/i18n/dictionaries/*）提供静态 UI 文案。用户与领域内容的翻译
 * 属于 YISHU 的职责边界，静态 UI 本地化绝不调用翻译服务。
 *
 * 概念对齐 PRD §11 ActionCard 动作原语。ActionCard 的运行时合同由
 * packages/life-task（P1-04，尚未发布）持有：Web 侧在 P4-05 接线前
 * 不 import 该包，仅在文案层保持同名字集，后续以该合同为单一事实源。
 */

/** ActionCard 动作 key（PRD §11）。 */
export const ACTION_KEYS = [
  'COPY',
  'TRANSLATE',
  'OPEN_URL',
  'OPEN_MAP',
  'CALL',
  'SAVE',
  'MARK_COMPLETE',
  'NEED_HELP',
] as const;

export type ActionKey = (typeof ACTION_KEYS)[number];

/** TaskPack / TaskStep 状态 key（PRD §10）。 */
export const TASK_STATUS_KEYS = ['TODO', 'IN_PROGRESS', 'DONE', 'BLOCKED'] as const;

export type TaskStatusKey = (typeof TASK_STATUS_KEYS)[number];

/**
 * First72 五步 key（PRD §7 Task Pack A）—— 与 packages/life-task 的
 * FIRST72_STEP_IDS 保持同名同序的文案层副本（P4-03 约定：Web 在 P4-05 接线前
 * 不 import 该包，运行时合同以 @xcrossify/life-task 为单一事实源）。
 * P4-04 首页进度/Resume 锚点按 stepId 消费任务域 DTO。
 */
export const FIRST72_STEP_KEYS = [
  'GET_CONNECTED',
  'GET_TO_DESTINATION',
  'MONEY',
  'COMMUNICATE',
  'CURRENT_SITUATION',
] as const;

export type First72StepKey = (typeof FIRST72_STEP_KEYS)[number];

/**
 * 任务包标题 key —— 与 @xcrossify/life-task 的 FIRST72_PACK_TITLE_KEY 同名副本。
 * 字典按 titleKey 查文案；未知 titleKey 由调用方原样透传（不编造文案）。
 */
export const PACK_TITLE_KEYS = ['first72.pack.title'] as const;

export type PackTitleKey = (typeof PACK_TITLE_KEYS)[number];

/**
 * 首页常见任务入口 key（PRD §24.1 固定入口中与 First72 五步对应的子集；
 * 住房/维修等 P5 入口尚无步骤可锚定，随 P5 任务补齐）。
 */
export const HOME_ENTRY_KEYS = [
  'NEW_ARRIVAL',
  'GO_SOMEWHERE',
  'TRANSLATE_COMMUNICATE',
  'MONEY',
  'IMPORTANT_UPDATES',
] as const;

export type HomeEntryKey = (typeof HOME_ENTRY_KEYS)[number];

/** 常见任务入口 → First72 步骤锚点（语言中性映射；入口文案在字典）。 */
export const HOME_ENTRY_TO_STEP: Readonly<Record<HomeEntryKey, First72StepKey>> = {
  NEW_ARRIVAL: 'GET_CONNECTED',
  GO_SOMEWHERE: 'GET_TO_DESTINATION',
  TRANSLATE_COMMUNICATE: 'COMMUNICATE',
  MONEY: 'MONEY',
  IMPORTANT_UPDATES: 'CURRENT_SITUATION',
};

/**
 * 目的地解析结果 key —— 与 @xcrossify/life-task 的 FIRST72_DESTINATION_RESOLUTIONS
 * 同名副本（P3-03/P4-02 的任务域取值，经 assemble DTO 透传到 Web）。
 */
export const DESTINATION_RESOLUTION_KEYS = [
  'EXACT_ONE',
  'AMBIGUOUS',
  'NO_MATCH',
  'STALE',
  'PROVIDER_UNAVAILABLE',
] as const;

export type DestinationResolutionKey = (typeof DESTINATION_RESOLUTION_KEYS)[number];
