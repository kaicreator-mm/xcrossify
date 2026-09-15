import type { Locale } from './config';
import { en } from './dictionaries/en';
import { zhCN } from './dictionaries/zh-CN';
import type { Dictionary } from './types';

const DICTIONARIES: Readonly<Record<Locale, Dictionary>> = {
  'zh-CN': zhCN,
  en,
};

/**
 * 静态 UI 字典读取（服务端组件同步使用）。
 * locale 必须先经 isLocale 校验；静态 UI 本地化不经任何翻译服务（L3 Pattern G）。
 */
export function getDictionary(locale: Locale): Dictionary {
  return DICTIONARIES[locale];
}

/** 深度拍平字典为「点分 key → 文案」，供完整性测试对比两语言的 key 集合。 */
export function flattenDictionary(dict: Dictionary): Record<string, string> {
  const flat: Record<string, string> = {};
  collect(dict, '', flat);
  return flat;
}

function collect(node: unknown, prefix: string, out: Record<string, string>): void {
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') {
      out[path] = value;
    } else {
      collect(value, path, out);
    }
  }
}
