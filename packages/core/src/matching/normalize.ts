/**
 * T-104 容错匹配 —— 转写变体直接决定首次使用成败。
 *
 * 铁律 7：精确匹配，禁止向量检索。
 * 容错通过归一化与显式别名表（Subject.aliases）实现，不是语义相似度。
 *
 * 本期不做 categoryAliases —— 助手仍是骨架，没有消费方，
 * 为不存在的调用方建数据结构是浪费。
 *
 * 本期不做缅文分词 —— 缅文无空格，normalizeKey 的去空格逻辑对它无意义。
 * 留一个半成品 normalizeBurmese 会让后面的人误以为它能用。
 */

import type { SubjectId } from '../types/branded.js';
import type { Subject } from '../types/subject.js';

/**
 * 归一化：小写、去空格与连字符。
 * 确定性函数，同输入同输出。
 * 适用范围：拉丁转写与中文。缅文原生分词见 TODO(decide)。
 *
 * 刻意不做更深的变体归并（如 gyoke/gyote）—— 那类等价必须由
 * 显式 aliases 表达，猜测式归一会把不该合并的 Subject 合并掉（铁律 7/8）。
 */
export function normalizeKey(raw: string): string {
  return raw.toLowerCase().replace(/[\s-]+/g, '');
}

export interface MatchResult {
  readonly subjectId: SubjectId;
  /** 命中路径可审计：是规范名命中还是别名命中。 */
  readonly matchedVia: 'CANONICAL' | 'ALIAS';
  /** 命中的原词（canonical 或具体别名）。 */
  readonly matchedTerm: string;
}

/**
 * 精确匹配 canonical 与 aliases 的归一化形式。
 * 无命中返回空数组，**禁止近似回退**（铁律 7/8：查不到就是查不到）。
 *
 * 顺序确定性：按输入 subjects 顺序；同一 Subject 内 CANONICAL 优先于 ALIAS。
 */
export function matchSubjects(
  query: string,
  subjects: readonly Subject[],
): readonly MatchResult[] {
  const q = normalizeKey(query);
  if (q === '') return [];
  const out: MatchResult[] = [];
  for (const subject of subjects) {
    if (normalizeKey(subject.canonical) === q) {
      out.push({ subjectId: subject.id, matchedVia: 'CANONICAL', matchedTerm: subject.canonical });
      continue;
    }
    const alias = subject.aliases.find((a) => normalizeKey(a) === q);
    if (alias !== undefined) {
      out.push({ subjectId: subject.id, matchedVia: 'ALIAS', matchedTerm: alias });
    }
  }
  return out;
}
