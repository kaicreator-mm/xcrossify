/**
 * 日更简报模板 — 确定性字符串拼装，无 LLM。
 *
 * 模板里只允许两种东西：固定文案与 {{key}} 槽位占位符。
 * 任何数字进入正文的唯一路径是槽位渲染值，由发布闸门（铁律 4）兜底。
 */

import type { NumericSlot } from '@xcrossify/core';

/** 模板渲染输出：正文 + 本模板用到的槽位键。 */
export interface RenderedTemplate {
  readonly body: string;
  readonly usedKeys: readonly string[];
}

const PLACEHOLDER = /\{\{([a-z0-9_]+)\}\}/g;

/**
 * 渲染模板。slots 里的键必须覆盖模板中的全部数字占位符，缺一个就抛错 ——
 * 宁可组装失败，也不能产出带着裸占位符或缺失数字的正文。
 * textSubs 是「纯文案占位符」替换表（如渠道词 官方/市场）：只允许
 * 中文/英文字母，数字与标点一律拒绝，保证它永远成不了数字的入口。
 * 数字渲染一律用「en-US 千分位、无小数」格式，与闸门测试约定一致。
 */
export function renderTemplate(
  template: string,
  slots: readonly NumericSlot[],
  textSubs: Readonly<Record<string, string>> = {},
): RenderedTemplate {
  const byKey = new Map(slots.map((s) => [s.key, s]));
  const usedKeys: string[] = [];

  const body = template.replace(PLACEHOLDER, (raw, key: string) => {
    const slot = byKey.get(key);
    if (slot) {
      usedKeys.push(key);
      return slot.rendered;
    }
    const text = textSubs[key];
    if (text !== undefined && /^[A-Za-z一-鿿]+$/.test(text)) {
      return text;
    }
    throw new Error(`模板占位符 {{${key}}} 没有对应槽位 —— 数字不得由模板自行产生（铁律 4）。`);
  });

  return { body, usedKeys };
}

/**
 * 汇率行专用渲染：数字走槽位，渠道词（官方/市场）走纯文案替换。
 */
export function renderRateLine(rate: NumericSlot, channelText: string): string {
  return renderTemplate(BRIEF_TEMPLATES.rateLine, [rate], { rate_channel: channelText }).body;
}

/**
 * 价格行专用渲染：label 是调用方给的纯文本展示名，在槽位渲染后拼接。
 */
export function renderPriceLine(label: string, price: NumericSlot): string {
  return `${label}：${renderTemplate(BRIEF_TEMPLATES.priceLine, [price]).body} 缅币`;
}

/** 以 en-US 千分位渲染非负整数金额（8500 → "8,500"）。 */
export function renderAmount(amount: number): string {
  return Math.round(amount).toLocaleString('en-US', { maximumFractionDigits: 0 });
}

/**
 * 行情类正文模板。
 * 每个 {{...}} 对应一个必须命中当前值的槽位；组装器负责先按可用性过滤段落。
 */
export const BRIEF_TEMPLATES = {
  rateLine: '美元汇率：{{rate}} 缅币（{{rate_channel}}）',
  fuelLine: '92 号汽油：{{fuel}} 缅币/升',
  bullionLine: '足金价格：{{bullion}} 缅币/甲',
  priceLine: '{{price}}',
  calmNotice: '今日无重大动态。',
} as const;
