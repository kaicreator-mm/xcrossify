/**
 * 线索来源与意图强度 —— 服务转出口的契约（DESIGN.md §4.2）。
 *
 * 独立成文件供 lead-tracker 与模块入口同时引用，避免循环依赖。
 */

export type LeadSource =
  | 'BUS_QUERY'
  | 'TRANSLATION_OVERFLOW'
  | 'ASSISTANT_NO_RECORD'
  | 'RATE_HISTORY'
  | 'PRICE_QUERY';

/** 意图信号强度。决定跟进优先级。 */
export function leadStrength(s: LeadSource): 'STRONG' | 'MEDIUM' | 'WEAK' {
  switch (s) {
    case 'BUS_QUERY':
    case 'TRANSLATION_OVERFLOW':
    case 'ASSISTANT_NO_RECORD':
      return 'STRONG';
    case 'RATE_HISTORY':
    case 'PRICE_QUERY':
      return 'MEDIUM';
  }
}
