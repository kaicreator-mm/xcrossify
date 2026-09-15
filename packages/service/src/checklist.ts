/**
 * 必问事项模板 —— 按品类（PRICE_ITEM 的 category）注册。
 *
 * 未注册品类返回通用默认模板并标注 isGeneric=true：
 * 模板是流程辅助不是事实断言，通用兜底不构成铁律 8 的「推断填充」，
 * 但必须显式标注，避免把通用清单当成品类专家经验。
 */

/** 注册表值：该品类的必问清单。 */
export type Checklist = readonly string[];

/** 通用默认模板 —— 任何品类到现场都适用的问题。 */
export const GENERIC_CHECKLIST: Checklist = [
  '当前报价与计价单位（确认与上次记录是否一致）',
  '最小起订量与可供数量',
  '交货期与交货地点',
  '付款方式与结算币种',
  '质量争议处理方式（扣水/扣杂/退货条款）',
  '联系人变化（名片、电话、微信）',
];

export interface ChecklistResult {
  readonly category: string;
  readonly items: readonly string[];
  /** true 表示该品类未注册，返回的是通用默认模板。 */
  readonly isGeneric: boolean;
}

export class ChecklistTemplate {
  private readonly templates = new Map<string, Checklist>();

  constructor(entries?: Readonly<Record<string, Checklist>>) {
    for (const [category, items] of Object.entries(entries ?? {})) {
      this.templates.set(category, items);
    }
  }

  /** 注册品类模板。重复注册覆盖旧值（模板是配置不是事实）。 */
  register(category: string, items: Checklist): void {
    this.templates.set(category, items);
  }

  has(category: string): boolean {
    return this.templates.has(category);
  }

  /** 未注册品类走通用模板并标注 isGeneric —— 调用方应提示「无品类专属清单」。 */
  getTemplate(category: string): ChecklistResult {
    const items = this.templates.get(category);
    if (items) return { category, items, isGeneric: false };
    return { category, items: GENERIC_CHECKLIST, isGeneric: true };
  }
}
