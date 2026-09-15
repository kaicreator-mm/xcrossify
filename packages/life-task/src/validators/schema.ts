/**
 * 运行时 schema 组合子 — L3 Pattern A（Runtime boundary schema）。
 *
 * 铁律：所有校验都是确定性运行时代码，不用 cast 充当校验。
 *   - 同一个 schema 既是运行时校验器，也是 TypeScript 类型来源（Infer），
 *     杜绝「写一个 interface + 另写一份校验器」这种会漂移的双重定义；
 *   - parse 永不抛异常、不做隐式转型，失败返回带字段路径的稳定 issue 列表；
 *   - 品牌/收窄断言不出现在校验路径上 —— 校验失败必须能给出理由。
 *
 * 与 apps/api/src/http-schema.ts（P0-05）的关系：能力同源，代码各持一份。
 * packages 不得导入 apps（depcruise no-apps-import），而抽公共包要等第三个
 * 真实消费方（AGENTS.md §4「两个真实实现之后才抽抽象」），故此处自持最小实现。
 */

/** 校验结果：成功带解析后的值，失败带稳定的 issue 列表（含字段路径）。 */
export type ParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: readonly string[] };

/** 运行时 schema：唯一事实来源，类型用 Infer<S> 从这里推导。 */
export interface Schema<T> {
  parse(input: unknown): ParseResult<T>;
}

/** 从 schema 推导 TypeScript 类型（Pattern A：不另写重复接口）。 */
export type Infer<S> = S extends Schema<infer T> ? T : never;

export function parseOk<T>(value: T): ParseResult<T> {
  return { ok: true, value };
}

export function parseFail<T>(...issues: readonly string[]): ParseResult<T> {
  return { ok: false, issues };
}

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
      if (typeof input !== 'string') return parseFail('必须是字符串');
      if (input.trim().length < min) {
        return parseFail(min <= 1 ? '不能为空' : `长度至少 ${min} 个字符`);
      }
      if (opts.maxLength !== undefined && input.length > opts.maxLength) {
        return parseFail(`长度最多 ${opts.maxLength} 个字符`);
      }
      return parseOk(input);
    },
  };
}

/** 字符串枚举。值列表即运行时与类型两层的唯一事实来源。 */
export function sEnum<T extends string>(values: readonly [T, ...T[]]): Schema<T> {
  return {
    parse(input) {
      if (typeof input === 'string' && (values as readonly string[]).includes(input)) {
        return parseOk(input as T);
      }
      return parseFail(`必须是 ${values.join(' | ')} 之一`);
    },
  };
}

/** 布尔。只接受真正的 boolean，不接受 'true' / 1 这类松散输入。 */
export function sBoolean(): Schema<boolean> {
  return {
    parse(input) {
      return typeof input === 'boolean' ? parseOk(input) : parseFail('必须是布尔值');
    },
  };
}

export interface IntOptions {
  readonly min?: number;
  readonly max?: number;
}

/** 整数。小数、NaN、Infinity 全部确定性拒绝。 */
export function sInt(opts: IntOptions = {}): Schema<number> {
  const min = opts.min ?? Number.MIN_SAFE_INTEGER;
  const max = opts.max ?? Number.MAX_SAFE_INTEGER;
  return {
    parse(input) {
      if (typeof input !== 'number' || !Number.isInteger(input)) {
        return parseFail('必须是整数');
      }
      if (input < min || input > max) return parseFail(`必须在 ${min} 与 ${max} 之间`);
      return parseOk(input);
    },
  };
}

/** 正则约束的字符串（用于国籍码、电话号码这类格式字段）。 */
export function sPattern(pattern: RegExp, expected: string, opts: StringOptions = {}): Schema<string> {
  const inner = sString(opts);
  return {
    parse(input) {
      const r = inner.parse(input);
      if (!r.ok) return r;
      return pattern.test(r.value) ? r : parseFail(expected);
    },
  };
}

/** 可选字段：键缺失或 undefined 均放行为 undefined。 */
export function sOptional<T>(inner: Schema<T>): Schema<T | undefined> {
  return {
    parse(input) {
      if (input === undefined) return parseOk(undefined);
      return inner.parse(input);
    },
  };
}

/**
 * 可空字段：null 与 undefined 都归一为 null（数据库可空列 / JSON 边界的
 * 常规形态），其余值交给 inner。"无值"必须显式表达，不能靠缺字段蒙混。
 */
export function sNullable<T>(inner: Schema<T>): Schema<T | null> {
  return {
    parse(input) {
      if (input === null || input === undefined) return parseOk(null);
      return inner.parse(input);
    },
  };
}

export interface ArrayOptions {
  readonly minItems?: number;
  readonly maxItems?: number;
}

/** 数组，元素逐项校验，issue 带下标路径。 */
export function sArray<T>(item: Schema<T>, opts: ArrayOptions = {}): Schema<T[]> {
  return {
    parse(input) {
      if (!Array.isArray(input)) return parseFail('必须是数组');
      const min = opts.minItems ?? 0;
      if (input.length < min) return parseFail(`至少 ${min} 项`);
      if (opts.maxItems !== undefined && input.length > opts.maxItems) {
        return parseFail(`最多 ${opts.maxItems} 项`);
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
      return issues.length > 0 ? parseFail(...issues) : parseOk(out);
    },
  };
}

/**
 * 对象字段的类型收口：
 * sOptional 推导出的是 `字段: T | undefined`（必填但可为 undefined），
 * 这会让「省略该键」的合法字面量无法通过编译。这里用键重映射把它变成
 * 真正的可选字段 `字段?: T`，让调用方按直觉省略（DB 可空列仍用 sNullable
 * 推导为必填的 `T | null`：显式表达「无值」）。
 */
export type InferObject<M extends Record<string, Schema<unknown>>> = {
  [K in keyof M as undefined extends Infer<M[K]> ? never : K]: Infer<M[K]>;
} & {
  [K in keyof M as undefined extends Infer<M[K]> ? K : never]?: Exclude<Infer<M[K]>, undefined>;
};

/** 对象。声明的键全部必填（可/可空项用 sOptional / sNullable）；未声明键一律
 *  剥除，输出对象只由 schema 声明的字段构成（防止未审查字段顺带落库）。 */
export function sObject<M extends Record<string, Schema<unknown>>>(fields: M): Schema<InferObject<M>> {
  type Out = InferObject<M>;
  return {
    parse(input) {
      if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        return parseFail('必须是 JSON 对象');
      }
      const record = input as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      const issues: string[] = [];
      for (const key of Object.keys(fields)) {
        const field = fields[key];
        if (field === undefined) continue;
        const r = field.parse(record[key]);
        if (r.ok) {
          out[key] = r.value;
        } else {
          for (const msg of r.issues) issues.push(`${key}: ${msg}`);
        }
      }
      return issues.length > 0 ? parseFail(...issues) : parseOk(out as Out);
    },
  };
}

/** 任意 JSON 值（用于 facts bag 这类开放结构；值本身不参与语义）。 */
export function sUnknown(): Schema<unknown> {
  return { parse: (input) => parseOk(input) };
}

// ---------------------------------------------------------------------------
// 日期
// ---------------------------------------------------------------------------

/**
 * ISO 8601 日期/时间字符串 或 Date → Date。
 * 非法日历日期（如 2026-02-30）在此拦下：V8 对这类串会静默回卷成 3 月 2 日，
 * 只靠 new Date 的 NaN 检查拦不住，必须显式校验月/日/时/分/秒范围。
 */
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2}))?$/;

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 1: case 3: case 5: case 7: case 8: case 10: case 12:
      return 31;
    case 4: case 6: case 9: case 11:
      return 30;
    default:
      return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  }
}

function parseIsoDate(input: string): ParseResult<Date> {
  if (!ISO_DATE_RE.test(input)) {
    return parseFail('必须是 ISO 8601 日期（YYYY-MM-DD 或含时间与时区）');
  }
  const num = (start: number, end: number): number => Number(input.slice(start, end));
  const year = num(0, 4);
  const month = num(5, 7);
  const day = num(8, 10);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    return parseFail('不是有效的日历日期');
  }
  if (input.length > 10) {
    const hour = num(11, 13);
    const minute = num(14, 16);
    const second = num(17, 19);
    if (hour > 24 || minute > 59 || second > 59 || (hour === 24 && (minute !== 0 || second !== 0))) {
      return parseFail('不是有效的日历日期');
    }
  }
  const d = new Date(input);
  if (Number.isNaN(d.getTime())) return parseFail('不是有效的日历日期');
  return parseOk(d);
}

export function sDateLike(): Schema<Date> {
  return {
    parse(input) {
      if (input instanceof Date) {
        return Number.isNaN(input.getTime()) ? parseFail('不是有效的日期') : parseOk(input);
      }
      if (typeof input === 'string') return parseIsoDate(input);
      return parseFail('必须是 Date 或 ISO 8601 日期字符串');
    },
  };
}

export function sIsoDateString(): Schema<string> {
  const inner = sDateLike();
  return {
    parse(input) {
      const r = inner.parse(input);
      if (!r.ok) return r;
      return parseOk(r.value.toISOString());
    },
  };
}
