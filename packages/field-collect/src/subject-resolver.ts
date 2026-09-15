/**
 * SubjectResolver — 品类/商户 -> 既有 Subject（铁律 10）。
 *
 * 命名漂移是这个系统要解决的结构性问题：同一商户每次录入
 * 名字不同，三年数据就串不成序列。所以所有卡片必须挂在
 * canonical Subject 上，采集侧的职责是：
 *
 *   1. 先按 canonical 键精确查找（findSubject —— 铁律 7：精确匹配，
 *      禁止向量检索/模糊匹配）；
 *   2. 找不到才 ensureSubject 新建，并强制 verified=false，
 *      由人工归并队列确认后再转正；
 *   3. 返回 isNew 标记，供归并队列消费。
 *
 * 本模块绝不输出「猜出来的」Subject —— 查不到就是新建未核验，
 * 不存在第三种路径。
 */

import type { Store, Subject, SubjectDraft } from '@xcrossify/core';

export interface SubjectResolution {
  readonly subject: Subject;
  /** true = 本次新建（未核验，需人工归并）；false = 命中既有。 */
  readonly isNew: boolean;
}

export class SubjectResolver {
  constructor(private readonly store: Store) {}

  /**
   * 按规范键解析 Subject。canonical 为空串时先由 attrs 推导规范键
   * （canonicalKeyOf 在 store 内部保证幂等）。
   */
  async resolve(draft: SubjectDraft): Promise<SubjectResolution> {
    const existing = await this.store.findSubject({
      kind: draft.kind,
      canonical: draft.canonical,
    });
    if (existing) {
      return { subject: existing, isNew: false };
    }
    // 新建一律 verified=false —— 转正只能经人工归并队列，
    // 采集链路自己永远没有「核验」权限。
    const subject = await this.store.ensureSubject(draft, { verified: false });
    return { subject, isNew: true };
  }
}
