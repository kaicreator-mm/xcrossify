/**
 * 包内微型运行时 schema（L3 v0.2.0 Pattern A — Runtime boundary schema）。
 *
 * 依赖树中没有 schema 库（lockfile 无 zod），且 packages 不得导入 apps
 * （depcruise no-apps-import），故在此自带一份与 apps/api/src/http-schema.ts
 * 同源的最小实现。两条硬约束与 api 侧完全一致：
 *   - 同一个 schema 既是运行时校验器，也是 TypeScript 类型来源（Infer），
 *     不写「接口 + 另一份校验器」这种必然漂移的双重定义；
 *   - parse 永不抛异常、不做隐式转型，失败信息带字段路径。
 *
 * 与 api 侧的差异只有一处：sObject 推导出的可选键是真正的可选属性（`?`），
 * 调用方可以写 `{ query, locale }` 而不必显式传 undefined。
 *
 * 本文件是内部工具，不经包桶文件导出（深模块：外部只消费归一化结果）。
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

// ---------------------------------------------------------------------------
// 组合子
// ---------------------------------------------------------------------------

export interface StringOptions {
  /** 最小长度（按 trim 后计，空白串视为空）。默认 1。 */
  readonly minLength?: number;
  /** 最大长度（按原始长度计）。默认不限制。 */
  readonly maxLength?: number;
  /** 附加形态约束（如 id 片段不得含路径分隔符）。 */
  readonly pattern?: RegExp;
  /** pattern 失败时的说明，进 issue 文本。 */
  readonly patternHint?: string;
}

/** 字符串。只校验不改值；trim 后为空的串按空串处理。 */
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
      if (opts.pattern !== undefined && !opts.pattern.test(input)) {
        return { ok: false, issues: [opts.patternHint ?? `形态不合法：${String(opts.pattern)}`] };
      }
      return { ok: true, value: input };
    },
  };
}

export interface NumberOptions {
  readonly min?: number;
  readonly max?: number;
  readonly integer?: boolean;
}

/** 数字。NaN/Infinity 一律拒绝 —— 它们会在下游变成静默的错误值。 */
export function sNumber(opts: NumberOptions = {}): Schema<number> {
  return {
    parse(input) {
      if (typeof input !== 'number' || !Number.isFinite(input)) {
        return { ok: false, issues: ['必须是有限数字'] };
      }
      if (opts.integer === true && !Number.isInteger(input)) {
        return { ok: false, issues: ['必须是整数'] };
      }
      if (opts.min !== undefined && input < opts.min) {
        return { ok: false, issues: [`不得小于 ${opts.min}`] };
      }
      if (opts.max !== undefined && input > opts.max) {
        return { ok: false, issues: [`不得大于 ${opts.max}`] };
      }
      return { ok: true, value: input };
    },
  };
}

export function sBoolean(): Schema<boolean> {
  return {
    parse(input) {
      return typeof input === 'boolean' ? { ok: true, value: input } : { ok: false, issues: ['必须是布尔值'] };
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

/** 任意 JSON 对象（键值不解析，原样保留）。用于 provider 自报的 details。 */
export function sAnyObject(): Schema<Record<string, unknown>> {
  return {
    parse(input) {
      if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        return { ok: false, issues: ['必须是 JSON 对象'] };
      }
      return { ok: true, value: input as Record<string, unknown> };
    },
  };
}

// ---------------------------------------------------------------------------
// 对象：可选键推导为可选属性
// ---------------------------------------------------------------------------

type FieldType<M, K extends keyof M> = M[K] extends Schema<infer T> ? T : never;

type RequiredFields<M> = {
  [K in keyof M as undefined extends FieldType<M, K> ? never : K]: FieldType<M, K>;
};

type OptionalFields<M> = {
  [K in keyof M as undefined extends FieldType<M, K> ? K : never]?: FieldType<M, K>;
};

/** sObject 推导出的对象类型：含 undefined 的字段变成可选属性。 */
export type InferFields<M extends Record<string, Schema<unknown>>> = RequiredFields<M> & OptionalFields<M>;

/** 对象。声明的键按各自 schema 校验；未声明键一律剥除 —— 输出只由 schema 声明构成，
 *  provider 新增未声明字段不会污染消费方类型，也不会被误当成已知语义。 */
export function sObject<M extends Record<string, Schema<unknown>>>(fields: M): Schema<InferFields<M>> {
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
      // 字段已逐个运行时校验通过，这里的断言只是把结果标注成推导类型（编译期标签）。
      return issues.length > 0
        ? { ok: false, issues }
        : { ok: true, value: out as InferFields<M> };
    },
  };
}

// ---------------------------------------------------------------------------
// 时间
// ---------------------------------------------------------------------------

/**
 * ISO 8601 日期/时间字符串 → Date。
 * 非法日历日期（如 2026-02-30）在此拦下，不允许 Invalid Date 或回卷日期流入下游。
 * 注意：V8 对 '2026-02-30' 会静默回卷成 3 月 2 日而非返回 Invalid Date，
 * 所以月/日/时/分/秒范围必须显式校验，不能只靠 new Date 的 NaN 检查。
 */
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2}))?$/;

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 1:
    case 3:
    case 5:
    case 7:
    case 8:
    case 10:
    case 12:
      return 31;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    default: // 2 月
      return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  }
}

export function sIsoDateTime(): Schema<Date> {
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
