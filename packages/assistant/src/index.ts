/**
 * 模块 8 — 助手（NL2Query）
 *
 * 不是 RAG。自然语言问题 -> 结构化查询 -> 精确查表。
 * LLM 只负责意图解析；检索与返回全部确定性。
 *
 * 向量检索在此场景是错的：「7月15日价格」与「8月5日价格」在向量空间几乎重合，
 * 但对用户来说一条有用一条有害。时效性无法通过语义相似度表达。
 *
 * 三类查询：latest / series / asOf
 *
 * 铁律 1  LLM 只在 Propose 层（IntentClassifier 接口），执行路径全是确定性代码
 * 铁律 3  是否可作当前值由 QueryLayer 内部经 isUsableAsCurrent 判定，本模块不比日期
 * 铁律 7  Subject 匹配只精确匹配 canonical / aliases，禁模糊猜测
 * 铁律 8  查不到一律返回 NoRecord，由 NoRecordResponder 生成诚实回复
 */

import {
  isNoRecord,
  NullProductAnalytics,
  QueryLayer,
  dayBucketOf,
  type FreshnessConfig,
  type MissLog,
  type NoRecord,
  type ProductAnalytics,
  type Store,
  type Subject,
  type SubjectId,
  type SubjectKind,
} from '@xcrossify/core';

// ---------------------------------------------------------------------------
// 查询意图 —— 意图解析层（LLM 或规则分类器）的唯一产物
// ---------------------------------------------------------------------------

/**
 * SERIES 的区间有两种合法形态，二选一：
 *   - { days }      相对区间「最近 N 天」，由 QueryExecutor 以 now 为锚展开
 *   - { from, to }  显式区间，覆盖 DESIGN.md 2.2 的 series(subject, from, to)；
 *                   to 可省略表示「至今」
 */
export type SeriesRange =
  | { readonly days: number }
  | { readonly from: string; readonly to?: string };

export type QueryIntent =
  | { readonly kind: 'LATEST'; readonly subjectHint: string }
  | { readonly kind: 'SERIES'; readonly subjectHint: string; readonly range: SeriesRange }
  | { readonly kind: 'AS_OF'; readonly subjectHint: string; readonly at: string }
  | { readonly kind: 'OUT_OF_SCOPE'; readonly reason: string };

/** 必须直接拒绝、不进入查询流程的问题类型。 */
export const REFUSAL_TOPICS = [
  'SAFETY_ASSESSMENT',
  'INVESTMENT_ADVICE',
  'LEGAL_OPINION',
  'SUPPLIER_TRUSTWORTHINESS',
] as const;

export type RefusalTopic = (typeof REFUSAL_TOPICS)[number];

// ---------------------------------------------------------------------------
// 日期解析（纯函数）—— 一个日期只有一种解析结果
// ---------------------------------------------------------------------------

const DATE_ISO = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;
const DATE_CN = /^(\d{4})年(\d{1,2})月(\d{1,2})日$/;
const DATE_MD_CN = /^(\d{1,2})月(\d{1,2})日$/;
/** 完整日期：YYYY-MM-DD / YYYY/MM/DD / YYYY.MM.DD / YYYY年M月D日（可带 ISO 时间后缀） */
const DATE_ANYWHERE = /(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})(?:日|[T ]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?/;
/** 月日（无年份）：M月D日 */
const DATE_MD_ANYWHERE = /(\d{1,2})月(\d{1,2})日/;

/**
 * 解析日期文本。「3月5日」补 now 所在年份；若该日历日在今年尚未到达，
 * 说明用户指的是去年同一天（2 月问「12月1日」）。
 * 带时分秒的 ISO 文本按精确时间解析（AS_OF 双时态查询用「此刻」作锚点时需要）；
 * 纯日期一律落在本地日历日零点。
 * 解析失败返回 null —— 调用方拒绝执行，禁止自行猜测日期。
 */
export function parseDateText(text: string, now: Date): Date | null {
  const trimmed = text.trim();

  // 显式带时区后缀的 ISO（…Z / …+08:00）：交给 Date 解析，反序列化场景走这条路。
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(trimmed)) {
    const zoned = new Date(trimmed);
    return Number.isNaN(zoned.getTime()) ? null : zoned;
  }

  const iso = DATE_ISO.exec(trimmed);
  if (iso) {
    const year = Number(iso[1]);
    const month = Number(iso[2]);
    const day = Number(iso[3]);
    const hour = iso[4] === undefined ? 0 : Number(iso[4]);
    const minute = iso[5] === undefined ? 0 : Number(iso[5]);
    const second = iso[6] === undefined ? 0 : Number(iso[6]);
    return buildLocal(now, year, month, day, hour, minute, second, false);
  }

  const cn = DATE_CN.exec(trimmed);
  if (cn) {
    return buildLocal(now, Number(cn[1]), Number(cn[2]), Number(cn[3]), 0, 0, 0, false);
  }

  const md = DATE_MD_CN.exec(trimmed);
  if (md) {
    return buildLocal(now, now.getFullYear(), Number(md[1]), Number(md[2]), 0, 0, 0, true);
  }

  return null;
}

/**
 * 构造本地时间并做「年月日反推」校验：非法日期（2月30日、25:00）会被
 * Date 静默顺延，顺延后的时刻与原意不同，必须拒绝而不是带着错时间去查库。
 * rollBackYear 对应「无年份的 M月D日 落在未来则解释为去年」规则。
 */
function buildLocal(
  now: Date,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  rollBackYear: boolean,
): Date | null {
  const candidate = new Date(year, month - 1, day, hour, minute, second);
  if (
    candidate.getFullYear() !== year ||
    candidate.getMonth() !== month - 1 ||
    candidate.getDate() !== day ||
    candidate.getHours() !== hour ||
    candidate.getMinutes() !== minute ||
    candidate.getSeconds() !== second
  ) {
    return null;
  }
  if (rollBackYear && candidate.getTime() > now.getTime()) {
    return new Date(year - 1, month - 1, day, hour, minute, second);
  }
  return candidate;
}

/**
 * 在整句问句中提取第一个可解析的日期（优先带年份的完整日期）。
 * 提取不到返回 null —— 回溯查询没有日期就是无法执行。
 */
export function extractDate(text: string, now: Date): Date | null {
  const full = DATE_ANYWHERE.exec(text);
  if (full) {
    // 中文分隔符归一成连字符；「日」只在无时间部分时出现，直接剥掉。
    const normalized = full[0].replace(/[年月/.]/g, '-').replace(/日/g, '');
    return parseDateText(normalized, now);
  }
  const md = DATE_MD_ANYWHERE.exec(text);
  if (md) {
    return parseDateText(md[0], now);
  }
  return null;
}

// ---------------------------------------------------------------------------
// IntentClassifier —— 铁律 1 的边界：这是本模块唯一允许 LLM 出现的地方
// ---------------------------------------------------------------------------

/**
 * 意图分类器。LLM 实现由调用方注入（本模块不含真实 LLM 调用）。
 * 分类器的产出只有 QueryIntent —— 后续 Subject 匹配、查询执行、
 * 回复生成全部是确定性代码，LLM 触碰不到数字与检索。
 *
 * ctx.now 供规则实现解析相对时间（「最近7天」「12月1日」）；LLM 实现可忽略。
 */
export interface IntentClassifier {
  classify(rawText: string, ctx?: ClassifyContext): Promise<QueryIntent>;
}

/** 分类上下文：规则分类器用它解析相对时间；LLM 实现可忽略。 */
export interface ClassifyContext {
  readonly now?: Date;
}

const REFUSAL_PATTERNS: ReadonlyArray<{
  readonly topic: RefusalTopic;
  readonly pattern: RegExp;
}> = [
  // 「去 X 安全吗」属安全评估，必须由官方渠道回答，本平台不得推断（铁律 8）。
  { topic: 'SAFETY_ASSESSMENT', pattern: /安全|风险大|危险|打仗|动乱|治安/ },
  { topic: 'INVESTMENT_ADVICE', pattern: /值得投资|投资建议|买哪[家个只]|会不会涨|走势预测|值得买吗/ },
  { topic: 'LEGAL_OPINION', pattern: /违法|合法吗|官司|律师|起诉|法律责任/ },
  { topic: 'SUPPLIER_TRUSTWORTHINESS', pattern: /靠谱|可靠吗|可信|骗子|信誉/ },
];

/**
 * 规则兜底分类器 —— 关键词与日期正则，完全确定性。
 * 供开发期与「未接入 LLM」场景使用；它不是语义理解的替代品，
 * 遇到规则覆盖不了的问法返回 OUT_OF_SCOPE，由上层走人工或澄清流程，
 * 而不是硬猜一个意图（猜错意图 = 把错数据当答案，比拒答更糟）。
 */
export class RuleBasedIntentClassifier implements IntentClassifier {
  constructor(private readonly now: () => Date = () => new Date()) {}

  classify(rawText: string, ctx: ClassifyContext = {}): Promise<QueryIntent> {
    const text = rawText.trim();
    const now = ctx.now ?? this.now();

    const refusal = REFUSAL_PATTERNS.find((r) => r.pattern.test(text));
    if (refusal) {
      return Promise.resolve({
        kind: 'OUT_OF_SCOPE',
        reason: `命中拒答主题 ${refusal.topic}`,
      });
    }

    // AS_OF：「当时/那时/那天/回溯」等回溯语 + 明确日期。
    const asOfMarker = /当时|那时|那天|那会|回溯/.test(text);
    if (asOfMarker) {
      const at = extractDate(text, now);
      if (at) {
        return Promise.resolve({ kind: 'AS_OF', subjectHint: text, at: formatDateTimeLocal(at) });
      }
      return Promise.resolve({
        kind: 'OUT_OF_SCOPE',
        reason: '识别为回溯查询，但未能解析出明确日期',
      });
    }

    // SERIES：「X月（到|至|-）Y月」区间，或「最近 N 天 / 近一个月」。
    const span = /(\d{1,2})月\s*(?:到|至|—|–|-)\s*(\d{1,2})月/.exec(text);
    if (span) {
      const fromMonth = Number(span[1]);
      const toMonth = Number(span[2]);
      // 跨年规则与 parseDateText 一致：月份晚于当前月视为去年。
      const fromYear = fromMonth > now.getMonth() + 1 ? now.getFullYear() - 1 : now.getFullYear();
      const toYear = toMonth > now.getMonth() + 1 ? now.getFullYear() - 1 : now.getFullYear();
      const from = new Date(fromYear, fromMonth - 1, 1);
      const to = endOfMonth(toYear, toMonth);
      if (from.getTime() > to.getTime()) {
        return Promise.resolve({
          kind: 'OUT_OF_SCOPE',
          reason: '区间起点晚于终点，无法执行',
        });
      }
      return Promise.resolve({
        kind: 'SERIES',
        subjectHint: text,
        range: { from: formatDateLocal(from), to: formatDateLocal(to) },
      });
    }

    const recentDays =
      /最近\s*(\d{1,3})\s*天/.exec(text) ??
      /近\s*(\d{1,3})\s*天/.exec(text) ??
      /过去\s*(\d{1,3})\s*天/.exec(text);
    if (recentDays) {
      return Promise.resolve({
        kind: 'SERIES',
        subjectHint: text,
        range: { days: Number(recentDays[1]) },
      });
    }
    if (/近一个月|最近一个月|近期|这周|本周/.test(text)) {
      const days = /这周|本周/.test(text) ? 7 : 30;
      return Promise.resolve({ kind: 'SERIES', subjectHint: text, range: { days } });
    }
    if (/走势|趋势|历史|变化/.test(text)) {
      // 只说「走势」而未给区间时的默认窗口：与 PRICE 新鲜期同长，
      // 保证序列里至少覆盖当前可用的数据段。
      return Promise.resolve({ kind: 'SERIES', subjectHint: text, range: { days: 30 } });
    }

    // AS_OF 无回溯语但带明确日期的询价：「8月5日是多少」「7月15日价格」。
    if (/多少|价格|价|汇率|票价/.test(text)) {
      const at = extractDate(text, now);
      if (at) {
        return Promise.resolve({ kind: 'AS_OF', subjectHint: text, at: formatDateTimeLocal(at) });
      }
    }

    // LATEST：默认形态。「今天/现在/最新/多少/价格」或未命中上述任何模式的
    // 简短问句，都按「问当前值」处理 —— 这是助手场景的最高频意图。
    return Promise.resolve({ kind: 'LATEST', subjectHint: text });
  }
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** 本地日历日格式化为 YYYY-MM-DD（AS_OF / SERIES 区间载荷所用格式）。 */
function formatDateLocal(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 本地日期时间格式化为 YYYY-MM-DDTHH:mm:ss（AS_OF 需要保留用户给出的时刻精度）。 */
function formatDateTimeLocal(d: Date): string {
  return `${formatDateLocal(d)}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 某月最后一个日历日的零点。 */
function endOfMonth(year: number, month: number): Date {
  return new Date(year, month, 0);
}

// ---------------------------------------------------------------------------
// SubjectMatcher —— 铁律 7/8：只精确匹配，查不到就是 null
// ---------------------------------------------------------------------------

/**
 * subjectHint 与 Subject 之间的展示词典（双向均精确匹配）。
 * displayName 是面向用户的称呼（如「黑芝麻」）；缺省时回退 canonical。
 * 词典是人工维护的确定性数据，不是模型生成的同义词表。
 */
export interface SubjectLexiconEntry {
  readonly kind: SubjectKind;
  readonly canonical: string;
  readonly aliases: readonly string[];
  readonly displayName?: string;
}

/** 去掉问句语法成分的残留：助词、标点、空白。词典词一概不剥。 */
const QUESTION_NOISE = /[呢吗吧啊呀嘛的？?！!。，,、~～\s]/g;

/**
 * 把问句原文规整为可精确匹配的键：去噪声字符后小写化。
 * 不做分词、不做同义改写 —— 词典里没有的词就是匹配不到（铁律 7）。
 */
export function normalizeHint(raw: string): string {
  return raw.replace(QUESTION_NOISE, '').toLowerCase();
}

export interface SubjectMatch {
  readonly subject: Subject;
  /** 实际命中的词（canonical 或某个 alias），供埋点与调试。 */
  readonly matchedOn: string;
  /** 面向用户的展示名：词典 displayName，缺省回退 canonical，禁止编造。 */
  readonly displayName: string;
}

/**
 * Subject 精确匹配器。
 *
 * 查库一律走 Store.findSubject（kind + canonical 精确键）；别名匹配靠
 * 调用方注入的展示词典（canonical + 人工维护的别名），先剥问句噪声再比对。
 * 两边都查不到返回 null —— 不得模糊猜测，不得向量检索（铁律 7/8）。
 */
export class SubjectMatcher {
  constructor(
    private readonly store: Store,
    private readonly lexicon: readonly SubjectLexiconEntry[] = [],
  ) {}

  /** 词典全量扫描取最长命中：「黑芝麻」必须赢过「芝麻」，否则匹配到错误品类。 */
  async match(subjectHint: string): Promise<SubjectMatch | null> {
    const norm = normalizeHint(subjectHint);
    if (norm.length === 0) return null;

    let best: { readonly entry: SubjectLexiconEntry; readonly word: string } | null = null;
    for (const entry of this.lexicon) {
      const words = [entry.canonical, ...entry.aliases];
      for (const word of words) {
        const w = word.trim().toLowerCase();
        if (w.length === 0) continue;
        if (norm === w || norm.includes(w)) {
          if (!best || w.length > best.word.length) best = { entry, word };
        }
      }
    }
    if (!best) return null;

    const subject = await this.store.findSubject({
      kind: best.entry.kind,
      canonical: best.entry.canonical,
    });
    if (!subject) return null;
    return {
      subject,
      matchedOn: best.word,
      displayName: best.entry.displayName ?? subject.canonical,
    };
  }
}

// ---------------------------------------------------------------------------
// RefusalGuard —— 拒答不进查询流程，文案固定
// ---------------------------------------------------------------------------

export interface Refusal {
  readonly topic: RefusalTopic;
  readonly text: string;
}

const REFUSAL_TEXTS: Record<RefusalTopic, string> = {
  SAFETY_ASSESSMENT:
    '安全评估超出本平台数据范围。请参考中国驻缅甸大使馆发布的安全提醒，或咨询专业安保机构。',
  INVESTMENT_ADVICE:
    '本平台只提供有出处的行情与事实数据，不提供投资建议。重大商业决策请咨询持牌专业机构。',
  LEGAL_OPINION: '法律问题请咨询执业律师。本平台可提供法规原文与修订记录的查询服务。',
  SUPPLIER_TRUSTWORTHINESS:
    '我们不评估具体商家的可信度。可为您查询该商户的登记信息、历史报价记录与实地采集资料。',
};

/** 拒答判定：命中 REFUSAL_TOPICS 的问题直接拒绝，绝不进入查询流程。 */
export function refusalFor(topic: RefusalTopic): Refusal {
  return { topic, text: REFUSAL_TEXTS[topic] };
}

/**
 * 意图未落在三类查询之内时的固定回应 —— 不是拒答主题，但也没有
 * 可执行的结构。回复里说明能力边界，绝不硬猜着去查库。
 */
export function outOfScopeText(reason: string): string {
  return `这个问题超出了我目前能回答的范围（${reason}）。我可以查询品类价格、汇率、金价、油价、长途巴士与法规记录，并支持按时间回溯。`;
}

// ---------------------------------------------------------------------------
// NoRecordResponder —— 铁律 8：诚实回复 + 转实地核实线索
// ---------------------------------------------------------------------------

const NO_RECORD_REASON_TEXT: Record<NoRecord['reason'], string> = {
  NO_SUBJECT: '尚未建立该对象的档案',
  NO_CARDS: '该对象下还没有任何采集记录',
  ALL_STALE: '已有记录全部超出新鲜期，不能再当作当前值',
};

/** 实地核实服务入口（模块 7 服务履约）的统一提示，所有 NO_RECORD 回复都携带。 */
export const FIELD_VERIFY_OFFER =
  '如需要，我们可以安排实地核实（付费服务），由当地员工现场采集后答复您。';

export function noRecordText(subjectLabel: string, result: NoRecord): string {
  const reason = NO_RECORD_REASON_TEXT[result.reason];
  const lastKnown = result.lastKnownObservedAt
    ? `最近一次采集于 ${formatDateLocal(result.lastKnownObservedAt)}。`
    : '目前还没有任何采集记录。';
  return `暂无「${subjectLabel}」的记录（${reason}）。${lastKnown}${FIELD_VERIFY_OFFER}`;
}

// ---------------------------------------------------------------------------
// 回复视图 —— 对外呈现的确定结构；数字只来自卡片槽位（铁律 4 同源约束）
// ---------------------------------------------------------------------------

export interface SeriesPointView {
  readonly observedAt: Date;
  readonly payload: unknown;
  readonly freshness: string;
}

export interface AssistantAnswer {
  readonly kind: 'ANSWER';
  readonly intentKind: 'LATEST' | 'SERIES' | 'AS_OF';
  readonly subjectId: SubjectId;
  readonly subjectLabel: string;
  readonly text: string;
  /** 序列视图：历史永远完整返回，freshness 逐点标注由展示层渲染。 */
  readonly points: readonly SeriesPointView[];
  /** 展示层必须据此加「待复核」标记（LATEST 命中且已超期时为 true）。 */
  readonly needsReviewBadge: boolean;
}

export interface AssistantNoRecord {
  readonly kind: 'NO_RECORD';
  readonly subjectId: SubjectId | null;
  readonly text: string;
}

export interface AssistantRefusal {
  readonly kind: 'REFUSAL';
  readonly topic: RefusalTopic | null;
  readonly text: string;
}

export type AssistantReply = AssistantAnswer | AssistantNoRecord | AssistantRefusal;

/**
 * 命中回复：payload 原样透传（含全部数字），文案只说「多少条、何时采集」。
 * 数字的文字化是展示层的职责，且只能取自卡片本身 —— 本模块不生成数字。
 */
function answerText(intentKind: AssistantAnswer['intentKind'], label: string, latest: Date): string {
  switch (intentKind) {
    case 'LATEST':
      return `以下是「${label}」的最新记录（采集于 ${formatDateLocal(latest)}）。`;
    case 'SERIES':
      return `以下是「${label}」在所选区间的采集记录（截至 ${formatDateLocal(latest)}）。`;
    case 'AS_OF':
      return `以下是系统在那一刻已知的「${label}」记录（采集于 ${formatDateLocal(latest)}）。`;
  }
}

// ---------------------------------------------------------------------------
// QueryExecutor —— QueryIntent -> QueryLayer 的唯一翻译点
// ---------------------------------------------------------------------------

export interface QueryExecutorOptions {
  readonly now?: Date;
  readonly config?: FreshnessConfig;
  /** 面向用户的展示名（来自词典 displayName）；缺省用 canonical。 */
  readonly displayName?: string;
}

/**
 * OUT_OF_SCOPE 不进入查询流程：execute 只接受三类可执行意图，
 * 调用方（Assistant.ask）在此之前已被 RefusalGuard 拦截。
 */
type ExecutableIntent = Extract<QueryIntent, { kind: 'LATEST' | 'SERIES' | 'AS_OF' }>;

export class QueryExecutor {
  private readonly query: QueryLayer;

  constructor(
    store: Store,
    config?: FreshnessConfig,
    analytics: ProductAnalytics = new NullProductAnalytics(),
  ) {
    // 埋点必须与外层 Assistant 共用同一个 ProductAnalytics：QueryLayer 内部
    // 也会记 NO_RECORD（reason 来自查询层判定），丢了这层就少了信号。
    this.query = new QueryLayer(store, config, analytics);
  }

  execute(
    intent: ExecutableIntent,
    subject: Subject,
    opts: QueryExecutorOptions = {},
  ): Promise<AssistantReply> {
    const label = opts.displayName ?? subject.canonical;
    const now = opts.now ?? new Date();
    const queryOpts = { now, ...(opts.config ? { config: opts.config } : {}) };

    switch (intent.kind) {
      case 'LATEST':
        return this.query.current(subject.id, queryOpts).then((r) => {
          if (isNoRecord(r)) return this.noRecord(subject, label, r);
          return {
            kind: 'ANSWER',
            intentKind: 'LATEST',
            subjectId: subject.id,
            subjectLabel: label,
            text: answerText('LATEST', label, r.card.observedAt),
            points: [
              {
                observedAt: r.card.observedAt,
                payload: r.card.payload.data,
                freshness: r.freshness,
              },
            ],
            needsReviewBadge: r.needsReviewBadge,
          };
        });

      case 'SERIES': {
        const range = this.resolveRange(intent.range, now);
        if (!range) {
          return Promise.resolve({
            kind: 'REFUSAL',
            topic: null,
            text: '无法解析时间区间，请换一种说法（如「3月到5月」「最近30天」）。',
          });
        }
        return this.query.series(subject.id, range, queryOpts).then((r) => {
          if (isNoRecord(r)) return this.noRecord(subject, label, r);
          const latest = r.points[r.points.length - 1];
          return {
            kind: 'ANSWER',
            intentKind: 'SERIES',
            subjectId: subject.id,
            subjectLabel: label,
            text: answerText('SERIES', label, latest ? latest.card.observedAt : now),
            points: r.points.map((p) => ({
              observedAt: p.card.observedAt,
              payload: p.card.payload.data,
              freshness: p.freshness,
            })),
            needsReviewBadge: false,
          };
        });
      }

      case 'AS_OF': {
        const at = parseDateText(intent.at, now);
        if (!at) {
          return Promise.resolve({
            kind: 'REFUSAL',
            topic: null,
            text: '无法解析日期，请用「2026-07-15」或「7月15日」这样的明确日期。',
          });
        }
        return this.query.asOf(subject.id, at).then((r) => {
          if (isNoRecord(r)) return this.noRecord(subject, label, r);
          return {
            kind: 'ANSWER',
            intentKind: 'AS_OF',
            subjectId: subject.id,
            subjectLabel: label,
            text: answerText('AS_OF', label, r.card.observedAt),
            points: [
              {
                observedAt: r.card.observedAt,
                payload: r.card.payload.data,
                freshness: 'HISTORICAL',
              },
            ],
            needsReviewBadge: false,
          };
        });
      }
    }
  }

  /**
   * SERIES 区间展开：{ days } 以 now 为锚回看；{ from, to } 经同一日期
   * 解析器校验。这里只负责「变成 from/to」，新鲜度判定全在 QueryLayer。
   */
  private resolveRange(
    range: SeriesRange,
    now: Date,
  ): { from?: Date; to?: Date } | null {
    if ('days' in range) {
      if (!Number.isFinite(range.days) || range.days <= 0) return null;
      return { from: new Date(now.getTime() - range.days * 24 * 60 * 60 * 1000), to: now };
    }
    const from = parseDateText(range.from, now);
    if (!from) return null;
    const to = range.to === undefined ? now : parseDateText(range.to, now);
    if (!to) return null;
    if (from.getTime() > to.getTime()) return null;
    return { from, to };
  }

  private noRecord(subject: Subject, label: string, r: NoRecord): AssistantNoRecord {
    return {
      kind: 'NO_RECORD',
      subjectId: subject.id,
      text: noRecordText(label, r),
    };
  }
}

// ---------------------------------------------------------------------------
// Assistant —— 组合入口：分类 -> 拒答守卫 -> Subject 匹配 -> 执行 -> 埋点
// ---------------------------------------------------------------------------

export interface AskOptions {
  readonly now?: Date;
}

export class Assistant {
  private readonly matcher: SubjectMatcher;
  private readonly executor: QueryExecutor;

  constructor(
    store: Store,
    private readonly classifier: IntentClassifier,
    options: {
      readonly analytics?: ProductAnalytics;
      /**
       * 未命中原文的去处（T-107 日粒度、无身份）。P0-07 后原文不得进入
       * 产品分析事件；未注入 MissLog 时原文只活在当次回复里，不落埋点。
       */
      readonly missLog?: MissLog;
      readonly lexicon?: readonly SubjectLexiconEntry[];
      readonly freshness?: FreshnessConfig;
    } = {},
  ) {
    const analytics = options.analytics ?? new NullProductAnalytics();
    this.analytics = analytics;
    this.missLog = options.missLog ?? null;
    this.matcher = new SubjectMatcher(store, options.lexicon ?? []);
    this.executor = new QueryExecutor(store, options.freshness, analytics);
  }

  private readonly analytics: ProductAnalytics;
  private readonly missLog: MissLog | null;

  async ask(rawText: string, opts: AskOptions = {}): Promise<AssistantReply> {
    const intent = await this.classifier.classify(rawText, {
      ...(opts.now ? { now: opts.now } : {}),
    });

    // 拒答守卫：OUT_OF_SCOPE 不进入查询流程，也不记 QUERY ——
    // 它不是一次数据查询，记进去会污染未命中需求信号。
    if (intent.kind === 'OUT_OF_SCOPE') {
      const topic = REFUSAL_TOPICS.find((t) => intent.reason.includes(t));
      if (topic) {
        const refusal = refusalFor(topic);
        return { kind: 'REFUSAL', topic, text: refusal.text };
      }
      return { kind: 'REFUSAL', topic: null, text: outOfScopeText(intent.reason) };
    }

    const match = await this.matcher.match(intent.subjectHint);

    if (!match) {
      // Subject 未命中同样是 QUERY 事件（hit=false，subjectId=null）：
      // 用户问了什么、我们缺什么档案，是最有价值的需求信号。
      // P0-07：原文不进分析事件，原文进 MissLog（日粒度、无身份）。
      this.recordQuery(null, false, null);
      await this.recordMiss(rawText, opts);
      // 展示 label 直接用用户原文 —— 查不到时禁止编造规范名。
      const noRecord: NoRecord = {
        kind: 'NO_RECORD',
        reason: 'NO_SUBJECT',
        subjectId: null,
        lastKnownObservedAt: null,
      };
      return { kind: 'NO_RECORD', subjectId: null, text: noRecordText(rawText, noRecord) };
    }

    const reply = await this.executor.execute(intent, match.subject, {
      displayName: match.displayName,
      ...(opts.now ? { now: opts.now } : {}),
    });

    const strongIntent = match.subject.kind === 'BUS_ROUTE' ? ('BUS' as const) : null;
    this.recordQuery(
      match.subject.id,
      reply.kind === 'ANSWER',
      strongIntent,
    );

    // NO_RECORD 事件：P0-07 后只记编码化 reason，原文进 MissLog（日粒度、无身份），
    // followUp 由前端在用户动作后补记。
    // 注意 QueryLayer 内部也会记一条（subjectId 已解析），两条并存：
    // 一条回答「系统缺什么卡」，一条回答「用户在找什么」。
    if (reply.kind === 'NO_RECORD') {
      this.analytics.record({
        kind: 'NO_RECORD',
        subjectId: match.subject.id,
        reason: 'QUERY_NO_RECORD',
        followUp: null,
      });
      await this.recordMiss(rawText, opts);
    }

    return reply;
  }

  /** 未命中原文只进 MissLog：日粒度字符串、无身份 —— 需求信号保留，轨迹不保留。 */
  private async recordMiss(rawText: string, opts: AskOptions): Promise<void> {
    if (!this.missLog) return;
    await this.missLog.record(rawText, dayBucketOf(opts.now ?? new Date()));
  }

  private recordQuery(
    subjectId: SubjectId | null,
    hit: boolean,
    strongIntent: 'BUS' | null,
  ): void {
    this.analytics.record({
      kind: 'QUERY',
      subjectId,
      hit,
      channel: 'ASSISTANT',
      strongIntent,
    });
  }
}
