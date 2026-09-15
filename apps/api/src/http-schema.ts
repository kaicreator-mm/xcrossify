/**
 * 微型运行时 schema 工具 — L3 v0.2.0 Pattern A（Runtime boundary schema）。
 *
 * 选型说明：L3 允许「Hono validator / Standard Schema + Zod（或任一选定
 * Standard Schema 库）」；当前依赖树中没有任何 schema 库（lockfile 无 zod），
 * 且任务硬性约束禁止新增依赖，故按约束以最小手写实现补齐同一能力：
 *   - 同一个 schema 既是运行时校验器，也是 TypeScript 类型来源（Infer）；
 *   - 不写「接口 + 另一份校验器」这种会漂移的双重定义；
 *   - parse 永远返回 ParseResult，不抛异常、不做隐式转型；
 *   - 校验失败信息带字段路径，保证 HTTP 边界 400 响应确定性。
 *
 * 品牌类型（SubjectId/CardId）由 sBranded 包装：运行时校验仍由内层
 * string schema 完成，类型标注只是编译期标签，不是用断言代替校验。
 */

/** 校验结果：成功带解析后的值，失败带稳定的 issue 列表（含字段路径）。 */
export type ParseResult<T> = { readonly ok: true; readonly value: T } | {
  readonly ok: false;
  readonly issues: readonly string[];
};

/** 运行时 schema：唯一事实来源，类型用 Infer<S> 从这里推导。 */
export interface Schema<T> {
  parse(input: unknown): ParseResult<T>;
}

/** 从 schema 推导 TypeScript 类型（Pattern A：不另写重复接口）。 */
export type Infer<S> = S extends Schema<infer T> ? T : never;

// ---------------------------------------------------------------------------
// 组合子
// ---------------------------------------------------------------------------

export interface StringOptions {
  /** 最小长度（按 trim 后计，空白串视为空）。默认 1。 */
  readonly minLength?: number;
  /** 最大长度（按原始长度计）。默认不限制。 */
  readonly maxLength?: number;
}

/** 字符串。只校验不改值；空白串按空串处理。 */
export function sString(opts: StringOptions = {}): Schema<string> {
  const min = opts.minLength ?? 1;
  return {
    parse(input) {
      if (typeof input !== 'string') {
        return { ok: false, issues: ['必须是字符串'] };
      }
      if (input.trim().length < min) {
        return { ok: false, issues: [min <= 1 ? '不能为空' : `长度至少 ${min} 个字符`] };
      }
      if (opts.maxLength !== undefined && input.length > opts.maxLength) {
        return { ok: false, issues: [`长度最多 ${opts.maxLength} 个字符`] };
      }
      return { ok: true, value: input };
    },
  };
}

/** 字符串枚举。值列表即运行时与类型两层的唯一事实来源。 */
export function sEnum<T extends string>(values: readonly [T, ...T[]]): Schema<T> {
  return {
    parse(input) {
      if (typeof input === 'string' && (values as readonly string[]).includes(input)) {
        // 运行时已用 includes 验证 input ∈ values，断言只是把收窄结果交给泛型 T。
        return { ok: true, value: input as T };
      }
      return { ok: false, issues: [`必须是 ${values.join(' | ')} 之一`] };
    },
  };
}

/** 可选字段：键缺失或 undefined 均放行为 undefined。 */
export function sOptional<T>(inner: Schema<T>): Schema<T | undefined> {
  return {
    parse(input) {
      if (input === undefined) return { ok: true, value: undefined };
      return inner.parse(input);
    },
  };
}

/** ISO 8601 日期/时间字符串 → Date。非法日历日期（如 2026-02-30）在此拦下，
 *  不允许 Invalid Date 或回卷日期流入下游（L3 P0-05 Failure handling）。
 *  注意：V8 对 '2026-02-30' 这类串会静默回卷成 3 月 2 日而非返回 Invalid Date，
 *  所以月/日/时/分/秒范围必须在此显式校验，不能只靠 new Date 的 NaN 检查。 */
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2}))?$/;

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 1: case 3: case 5: case 7: case 8: case 10: case 12:
      return 31;
    case 4: case 6: case 9: case 11:
      return 30;
    default: // 2 月
      return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  }
}

export function sIsoDate(): Schema<Date> {
  return {
    parse(input) {
      if (typeof input !== 'string' || !ISO_DATE_RE.test(input)) {
        return { ok: false, issues: ['必须是 ISO 8601 日期（YYYY-MM-DD 或含时间与时区）'] };
      }
      const num = (start: number, end: number): number => Number(input.slice(start, end));
      const year = num(0, 4);
      const month = num(5, 7);
      const day = num(8, 10);
      if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
        return { ok: false, issues: ['不是有效的日历日期'] };
      }
      if (input.length > 10) {
        const hour = num(11, 13);
        const minute = num(14, 16);
        const second = num(17, 19);
        if (hour > 24 || minute > 59 || second > 59 || (hour === 24 && (minute !== 0 || second !== 0))) {
          return { ok: false, issues: ['不是有效的日历日期'] };
        }
      }
      const d = new Date(input);
      if (Number.isNaN(d.getTime())) {
        return { ok: false, issues: ['不是有效的日历日期'] };
      }
      return { ok: true, value: d };
    },
  };
}

/** 数组，元素逐项校验，issue 带下标路径。 */
export function sArray<T>(item: Schema<T>): Schema<T[]> {
  return {
    parse(input) {
      if (!Array.isArray(input)) {
        return { ok: false, issues: ['必须是数组'] };
      }
      const out: T[] = [];
      const issues: string[] = [];
      input.forEach((el, i) => {
        const r = item.parse(el);
        if (r.ok) {
          out.push(r.value);
        } else {
          for (const msg of r.issues) issues.push(`[${i}] ${msg}`);
        }
      });
      return issues.length > 0 ? { ok: false, issues } : { ok: true, value: out };
    },
  };
}

/** 对象。声明的键全部必填（可选项用 sOptional）；未声明键一律剥除，
 *  输出对象只由 schema 声明的字段构成。issue 前缀字段路径。 */
export function sObject<M extends Record<string, Schema<unknown>>>(
  fields: M,
): Schema<{ [K in keyof M]: Infer<M[K]> }> {
  return {
    parse(input) {
      if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        return { ok: false, issues: ['必须是 JSON 对象'] };
      }
      const record = input as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      const issues: string[] = [];
      for (const key of Object.keys(fields)) {
        const r = fields[key]?.parse(record[key]);
        if (r && r.ok) {
          out[key] = r.value;
        } else if (r) {
          for (const msg of r.issues) issues.push(`${key}: ${msg}`);
        }
      }
      return issues.length > 0
        ? { ok: false, issues }
        : { ok: true, value: out as { [K in keyof M]: Infer<M[K]> } };
    },
  };
}

/** 给已验证的字符串 schema 贴品牌类型标签（SubjectId/CardId 等）。
 *  运行时校验完全委托 inner；这里的断言只是编译期标注的收口点。 */
export function sBranded<T extends string>(inner: Schema<string>): Schema<T> {
  return {
    parse(input) {
      const r = inner.parse(input);
      return r.ok ? { ok: true, value: r.value as T } : r;
    },
  };
}

/** 原样透传（P4-01 任务域）：不做内容校验、不剥除任何字段。
 *  任务域的存储性输入（UserContext DTO / 证据引用 / 各记录输入 / 转移状态）的
 *  校验权威在仓储入口 —— 那里先做隐私红线键名扫描（拒绝而非剥除）再验形状
 *  （@xcrossify/life-task port.ts：HTTP 边界不需要第二套校验）。HTTP 边界若用
 *  sObject 先行剥除未声明键，password/otp 会被静默吞掉，上游以为存下了。
 *  仅拒绝「字段缺失」：缺失是 envelope 形状错误（VALIDATION_ERROR），
 *  内容错误由仓储返回确定性拒绝码（INVALID_INPUT 等）。 */
export function sRaw(): Schema<unknown> {
  return {
    parse(input) {
      if (input === undefined) return { ok: false, issues: ['不能为空'] };
      return { ok: true, value: input };
    },
  };
}
