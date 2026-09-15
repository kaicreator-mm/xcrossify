/**
 * P4-03 — locale 注册表与 locale 感知路由助手。
 *
 * 支持且仅支持 zh-CN 与 en（PRD §9.2 UserContext.preferredLanguage 的取值集）。
 * 匹配是精确的：不做大小写折叠、不做前缀/区域回退猜测 —— 未支持的 locale
 * 由路由层 notFound() 处理（确定性 404，铁律 6：未知保持未知）。
 */
export const LOCALES = ['zh-CN', 'en'] as const;

export type Locale = (typeof LOCALES)[number];

export const DEFAULT_LOCALE: Locale = 'zh-CN';

const LOCALE_SET: ReadonlySet<string> = new Set<string>(LOCALES);

/** 运行时 locale 校验（[lang] 路由段 / 任意字符串入口）。 */
export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && LOCALE_SET.has(value);
}

/** 宽松解析：未支持时返回 undefined，由调用方决定回退或 404。 */
export function resolveLocale(value: string): Locale | undefined {
  return isLocale(value) ? value : undefined;
}

/** 构造 locale 前缀路径：localePath('en', '/task') → '/en/task'；localePath('en') → '/en'。 */
export function localePath(locale: Locale, path = ''): string {
  const suffix = path === '' || path === '/' ? '' : path.startsWith('/') ? path : `/${path}`;
  return `/${locale}${suffix}`;
}
