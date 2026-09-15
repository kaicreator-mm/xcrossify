/**
 * P4-03 双语外壳的 i18n 公共出口。
 * 页面/布局与测试一律经此桶文件按公开导出使用（对齐 depcruise no-core-internals 的同款纪律）。
 */
export { ACTION_KEYS, DESTINATION_RESOLUTION_KEYS, FIRST72_STEP_KEYS, HOME_ENTRY_KEYS, HOME_ENTRY_TO_STEP, PACK_TITLE_KEYS, TASK_STATUS_KEYS } from './action-keys';
export type {
  ActionKey,
  DestinationResolutionKey,
  First72StepKey,
  HomeEntryKey,
  PackTitleKey,
  TaskStatusKey,
} from './action-keys';
export { DEFAULT_LOCALE, isLocale, LOCALES, localePath, resolveLocale } from './config';
export type { Locale } from './config';
export { flattenDictionary, getDictionary } from './dictionary';
export { en } from './dictionaries/en';
export { zhCN } from './dictionaries/zh-CN';
export type { Dictionary } from './types';
