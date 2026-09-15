/**
 * T-103 新鲜度文案 —— 把内部新鲜度过滤器变成对外主张。
 *
 * 竞品的商户信息陈旧率很高，但不会告诉你数据何时核过。
 * 诚实的模糊优于虚假的精确：不显示「实时」，显示「最后核实：X 月」。
 *
 * 分档边界（天）：≤30 / 31–90 / 91–180 / >180 —— 与 freshness/policy.ts 的
 * 过期判定是两回事：policy 决定「能不能用」，这里决定「怎么如实描述」。
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export function ageLabelOf(observedAt: Date, now: Date): string {
  const days = Math.floor((now.getTime() - observedAt.getTime()) / DAY_MS);
  if (days < 0) return '未来日期';
  if (days <= 30) return '本月核实';
  if (days <= 90) return `${Math.floor(days / 30)} 个月前核实`;
  if (days <= 180) return '超过 3 个月未核实';
  return '超过半年未核实，建议致电确认';
}
