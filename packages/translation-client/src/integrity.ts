/**
 * 本项目侧的完整性校验 —— 铁律 6。
 *
 * 独立重算，不读取服务方自报的 validation 布尔值：服务方说「完好」不算数。
 *   1. 译文中不得残留未回填的占位符 ⟦Txxxx⟧ / ⟦Pxxxx⟧；
 *   2. PROTECTED_PASSTHROUGH 段的 target 必须与 source 逐字节一致；
 *   3. 随行受保护值（request.protectedValues）必须在译文中逐字节出现；
 *   4. 译文拼接后的数字多重集必须与原文一致（数字保真）。
 *
 * 任何一项失败即抛 TranslationRejectedError（kind = INTEGRITY_FAILURE）：
 * 坏数据不得流入交付或人工队列 —— 复核界面不该看到已被篡改的译文。
 */

import type { ProtectedValue, TranslateRequest, TranslateResponse } from './contract.js';
import type { ProviderFailureKind } from './errors.js';

/** 完整性失败是本项目侧的一等拒绝，同时携带归一化失败类别。 */
export class TranslationRejectedError extends Error {
  /** 与 P2-05 九类枚举对齐的失败类别。 */
  readonly kind: ProviderFailureKind = 'INTEGRITY_FAILURE';

  constructor(readonly reason: string) {
    super(`翻译结果被拒绝：${reason}`);
    this.name = 'TranslationRejectedError';
  }
}

const PLACEHOLDER_LEFTOVER = /⟦[TP]\d{4}⟧/;

function numbersMultiset(text: string): string[] {
  return (text.match(/\d[\d,.]*/g) ?? []).sort();
}

/** 译文全文拼接 —— 各项完整性校验的共同输入。 */
export function targetTextOf(res: TranslateResponse): string {
  return res.segments.map((s) => s.target).join('');
}

function assertProtectedValuesPresent(
  values: readonly ProtectedValue[],
  targetText: string,
): void {
  for (const pv of values) {
    if (pv.value.length === 0) continue;
    if (!targetText.includes(pv.value)) {
      throw new TranslationRejectedError(
        `受保护值被改写或丢失：「${pv.value}」（${pv.type} / ${pv.id}）`,
      );
    }
  }
}

/**
 * 本项目侧独立重算。`req` 中的受保护值随行核对；未提供时不额外推断。
 */
export function verifyIntegrity(req: TranslateRequest, res: TranslateResponse): void {
  const targetText = targetTextOf(res);

  const leftover = targetText.match(PLACEHOLDER_LEFTOVER);
  if (leftover) {
    throw new TranslationRejectedError(`译文残留未回填的占位符：${leftover[0]}`);
  }

  for (const seg of res.segments) {
    if (seg.origin === 'PROTECTED_PASSTHROUGH' && seg.target !== seg.source) {
      throw new TranslationRejectedError(
        `受保护实体被改写：「${seg.source}」→「${seg.target}」（${seg.protectedType ?? '未知类型'}）`,
      );
    }
  }

  const declared = req.protectedValues ?? [];
  if (declared.length > 0) {
    assertProtectedValuesPresent(declared, targetText);
  }

  const srcNums = numbersMultiset(req.text);
  const tgtNums = numbersMultiset(targetText);
  if (srcNums.join('|') !== tgtNums.join('|')) {
    throw new TranslationRejectedError(
      `数字保真重算失败：原文 [${srcNums.join(', ')}] vs 译文 [${tgtNums.join(', ')}]`,
    );
  }
}
