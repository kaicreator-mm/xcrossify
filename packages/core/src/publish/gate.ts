/**
 * 发布闸门 — 铁律 4 的执行点。
 *
 * 对外发布的所有数字必须来自卡片槽位，禁止模型生成数字。
 *
 * 实现方式：内容以「模板 + 槽位」形式提交，槽位值只能由 FactCard 填充。
 * 渲染后再做一次扫描：若正文出现未登记的数字，拒绝发布。
 * 这样即便上游生成器出错，也过不了这一关。
 */

import type { CardId } from '../types/branded.js';
import type { FactCard } from '../types/fact-card.js';

export interface NumericSlot {
  readonly key: string;
  readonly rendered: string; // 最终出现在正文中的字符串
  readonly cardId: CardId; // 来源卡片，必填
  readonly fieldPath: string; // 卡片内字段路径，如 'payload.data.amount'
}

export interface PublishDraft {
  readonly channel: 'WECHAT_MP' | 'WEB';
  readonly title: string;
  readonly body: string; // 已完成槽位替换的正文
  readonly slots: readonly NumericSlot[];
  readonly citedCards: readonly CardId[];
}

export type GateFailure =
  | { readonly code: 'UNSOURCED_NUMBER'; readonly value: string; readonly context: string }
  | { readonly code: 'SLOT_NOT_IN_BODY'; readonly key: string }
  | { readonly code: 'SLOT_CARD_NOT_CITED'; readonly key: string; readonly cardId: CardId }
  | { readonly code: 'EMPTY_CITATION' };

export type GateResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly failures: readonly GateFailure[] };

/**
 * 剥掉合法的日期表达式；「看起来是日期但月日不合法」的表达式原样保留，
 * 其中较长的数字段（年份、带分隔符的复合段）会被残余扫描按未溯源数字拦截。
 *
 * 中文日期按「年月日 → 月日 → 年 → 年月」的顺序处理 —— 若先剥年份，
 * 2026年13月45日 会让「13月45日」以非法月日的身份被拆碎豁免。
 *
 * 已接受的误报下限：非法表达式里 1-2 位的月/日残片落入序号豁免区间。
 * 把「13」「45」一律当未溯源数字会产生大量正常日期误报，两害相权取其轻。
 */
function stripValidDatesOnly(text: string): string {
  let out = text;
  // 哨兵：合法日期先整体换成不含数字的占位符，后续任何规则都不得再碰它。
  // 否则「2026年13月」这类非法串会被拆步骤剥掉年份、留下残片豁免。
  const SENTINEL = '';
  const blank = (m: string) => SENTINEL.repeat(m.length);
  // ISO / 斜杠：校验月 01-12、日 01-31
  out = out.replace(/\d{4}-(\d{2})-(\d{2})/g, (m, mm: string, dd: string) =>
    +mm >= 1 && +mm <= 12 && +dd >= 1 && +dd <= 31 ? blank(m) : m,
  );
  out = out.replace(/\d{4}\/(\d{1,2})\/(\d{1,2})/g, (m, mm: string, dd: string) =>
    +mm >= 1 && +mm <= 12 && +dd >= 1 && +dd <= 31 ? blank(m) : m,
  );
  // 中文：完整年月日 → 月日 → 年月 → 年，一律哨兵化
  out = out.replace(
    /(\d{4})\s?年\s?(\d{1,2})\s?月\s?(\d{1,2})\s?日/g,
    (m, yy: string, mm: string, dd: string) =>
      +mm >= 1 && +mm <= 12 && +dd >= 1 && +dd <= 31 ? blank(m) : m,
  );
  out = out.replace(/(\d{1,2})\s?月\s?(\d{1,2})\s?日/g, (m, mm: string, dd: string) =>
    +mm >= 1 && +mm <= 12 && +dd >= 1 && +dd <= 31 ? blank(m) : m,
  );
  // 年月与单独年份共用一条规则：年份是否豁免取决于其后的月份是否合法，
  // 非法月份时整串保留，让年份按未溯源数字被残余扫描拦截。
  out = out.replace(/(\d{4})\s?年(?:\s?(\d{1,2})\s?月)?/g, (m, yy: string, mm: string | undefined) => {
    if (mm === undefined) return blank(m); // 单独年份
    return +mm >= 1 && +mm <= 12 ? blank(m) : m; // 年月：月合法才豁免
  });
  return out.split(SENTINEL).join(' ');
}

/** 1-2 位裸数字视为序号/日期残片，放行。 */
const BARE_ORDINAL = /^\d{1,2}$/;

/** 残余正文中的数字 token：支持千分位逗号、小数与尾部百分号。 */
const NUMBER_TOKEN = /\d{1,3}(?:,\d{3})+(?:\.\d+)?%?|\d+(?:\.\d+)?%?/g;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 槽位渲染值在正文中的出现位置。子串命中不算 ——
 * 槽位 '85' 命中正文 '8500' 是铁律 4 的已知绕过路径（未溯源的长数字
 * 借已登记槽位的短值洗白），必须以非数字字符为边界。
 * 边界集不含 '.'：句点是正文标点，「8500.」必须能命中槽位 '8500'。
 */
function slotOccurrences(body: string, rendered: string): number[] {
  const re = new RegExp(`(?<![\\d,])${escapeRegExp(rendered)}(?![\\d,])`, 'g');
  const out: number[] = [];
  for (const m of body.matchAll(re)) {
    out.push(m.index ?? 0);
  }
  return out;
}

export function runPublishGate(draft: PublishDraft): GateResult {
  const failures: GateFailure[] = [];

  if (draft.citedCards.length === 0 && draft.slots.length > 0) {
    failures.push({ code: 'EMPTY_CITATION' });
  }

  const cited = new Set<string>(draft.citedCards);
  for (const slot of draft.slots) {
    const found = slotOccurrences(draft.body, slot.rendered);
    if (found.length === 0) {
      failures.push({ code: 'SLOT_NOT_IN_BODY', key: slot.key });
    }
    if (!cited.has(slot.cardId)) {
      failures.push({ code: 'SLOT_CARD_NOT_CITED', key: slot.key, cardId: slot.cardId });
    }
  }

  // 先挖掉合法日期表达式，再挖掉已登记槽位；剩余部分不应再出现数字。
  // 槽位按 rendered 长度降序挖除：短值先挖会把长值挖碎（'85' 把 '8500'
  // 挖成 ' 00'），让残余扫描对碎片放行。
  let residual = stripValidDatesOnly(draft.body);
  const sortedSlots = [...draft.slots].sort((a, b) => b.rendered.length - a.rendered.length);
  for (const slot of sortedSlots) {
    const re = new RegExp(`(?<![\\d,])${escapeRegExp(slot.rendered)}(?![\\d,])`, 'g');
    residual = residual.replace(re, ' ');
  }

  for (const match of residual.matchAll(NUMBER_TOKEN)) {
    const token = match[0];
    if (BARE_ORDINAL.test(token)) continue;
    const at = match.index ?? 0;
    failures.push({
      code: 'UNSOURCED_NUMBER',
      value: token,
      context: residual.slice(Math.max(0, at - 20), at + token.length + 20),
    });
  }

  return failures.length === 0 ? { ok: true } : { ok: false, failures };
}

/** 从卡片提取槽位值的辅助函数，保证 rendered 与 cardId 成对出现。 */
export function slotFrom(
  card: FactCard,
  key: string,
  fieldPath: string,
  rendered: string,
): NumericSlot {
  return { key, rendered, cardId: card.id, fieldPath };
}
