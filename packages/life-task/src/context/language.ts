/**
 * 用户语言 — 域内只存语言标签，不存任何译文。
 *
 * P4-03 的 zh-CN / en 词典负责静态 UI 文案；用户与业务内容的翻译走
 * YISHU（P2-02 / P3-05）。域内出现译文即违反「语言中性」（P1-04 Do not）。
 */

import { type Infer, sEnum, type Schema } from '../validators/schema.js';

export const SUPPORTED_LANGUAGES = ['zh-CN', 'en'] as const;

export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];

export const SUPPORTED_LANGUAGE_SCHEMA: Schema<SupportedLanguage> = sEnum(SUPPORTED_LANGUAGES);

export function isSupportedLanguage(value: unknown): value is SupportedLanguage {
  return SUPPORTED_LANGUAGE_SCHEMA.parse(value).ok;
}

export type PreferredLanguage = Infer<typeof SUPPORTED_LANGUAGE_SCHEMA>;
