/**
 * 模块 2 — 桌面监测
 *
 * 职责：源站管理、抓取任务编排、去重聚类、LLM 抽卡、原文存档
 * 产出：REGULATION / RISK / LOGISTICS / RATE 卡片
 *
 * 处理链路（顺序不可调换，P0-01 起进度由 ProcessingLedger 记账）：
 *   CrawlResult
 *     -> 持久化「已收到」意图（receive，此后失败都有可重试的落点）
 *     -> 终态短路（结论已持久化则按既有结论应答，不再消耗抽卡额度）
 *     -> 原文存档（Archive.put，铁律 11，不可跳过）
 *     -> 认领处理权并回填快照（begin，崩溃遗留的 PROCESSING 在此恢复重跑）
 *     -> 聚类去重（同一事件多来源归并）
 *     -> LLM 抽卡（Propose，输出必须附原文片段）
 *     -> 确定性校验（日期/数字/实体必须能定位到原文片段，否则该字段置 null）
 *     -> 分层判定（assertPublishable）
 *     -> Store.putCard
 *     -> 持久化结论（completeStored / completeSkipped / failRetryable / failTerminal）
 *
 * 桌面监测是二手信息：所有产出卡片的 provenance 一律
 * deriveProvenance('REPORTED', 'REPORTED')，永不 OBSERVED（铁律 2）。
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  CardConflictError,
  deriveProvenance,
  FutureObservationError,
  isTerminalProcessingState,
  MissingEvidenceError,
  MissingSourceError,
  processingKeyOf,
  SelfSupersedeError,
  UnknownSubjectError,
  type Archive,
  type CardPayload,
  type FactCard,
  type ObserverId,
  type ProcessingFailure,
  type ProcessingLedger,
  type ProcessingRecord,
  type RawSnapshot,
  type Store,
  type SubjectAttrs,
  type SubjectId,
  type SubjectKind,
  type OperationalAudit,
  type ProductAnalytics,
} from '@xcrossify/core';
import {
  assertPublishable,
  documentTextOf,
  unwrap,
  type CrawlItem,
  type CrawlerService,
  type CrawlResult,
  type CrawlSubmitResponse,
  type Source,
  type SourceHealthSnapshot,
} from '@xcrossify/crawler-client';

// T-201 渠道健康检查（派生态，不产生卡片）
export * from './channel-health.js';

// ---------------------------------------------------------------------------
// 抽卡结果（Propose 层输出）与确定性校验
// ---------------------------------------------------------------------------

export interface ExtractedField<T> {
  readonly value: T | null;
  /** 无法在原文中定位则 value 必须为 null（铁律 8）。 */
  readonly sourceExcerpt: string | null;
}

export interface ExtractionResult {
  readonly cardType: 'REGULATION' | 'RISK' | 'LOGISTICS' | 'RATE';
  readonly fields: Readonly<Record<string, ExtractedField<string | number>>>;
  readonly independentSourceCount: number;
}

/**
 * 校验：所有非空字段必须携带可定位的原文片段。
 * 子串匹配（rawText.includes）—— 编码归一已在公共服务侧完成，
 * 本模块拿到的 rawText 与喂给 LLM 的是同一份文本，不做二次变换。
 */
export function validateExcerpts(
  result: ExtractionResult,
  rawText: string,
): { ok: boolean; offending: string[] } {
  const offending: string[] = [];
  for (const [key, field] of Object.entries(result.fields)) {
    if (field.value === null) continue;
    if (!field.sourceExcerpt || !rawText.includes(field.sourceExcerpt)) {
      offending.push(key);
    }
  }
  return { ok: offending.length === 0, offending };
}

/**
 * 确定性校验的执行形态：不通过校验的字段不是「报错丢弃」，
 * 而是把 value 置 null —— 无法定位原文片段的内容一律视为「无记录」（铁律 8），
 * 保留其余可信字段继续走分层判定。
 */
export function sanitizeExtraction(result: ExtractionResult, rawText: string): ExtractionResult {
  const { ok, offending } = validateExcerpts(result, rawText);
  if (ok) return result;
  const bad = new Set(offending);
  const fields: Record<string, ExtractedField<string | number>> = {};
  for (const [key, field] of Object.entries(result.fields)) {
    fields[key] = bad.has(key) ? { value: null, sourceExcerpt: null } : field;
  }
  return { ...result, fields };
}

// ---------------------------------------------------------------------------
// LLM 抽卡接口 —— Propose 层（铁律 1）
// ---------------------------------------------------------------------------

/**
 * LLM 抽卡器。本模块只定义接口，实现由调用方注入：
 * 生产环境是真实 LLM 调用，测试是确定性桩 —— 判定、校验、分层全部是
 * 本模块内的确定性代码，LLM 只在 Propose 层，且随时可替换。
 *
 * 输出契约：每个字段附带原文片段（LLM 只提案，字段校验在本模块内完成）；
 * 无法定位原文片段的字段一律输出 null。
 */
export interface LlmExtractor {
  extract(input: {
    readonly rawText: string;
    readonly url: string;
    readonly title: string | null;
    readonly publishedAt: string | null;
    readonly lang: Source['lang'];
    readonly independentSourceCount: number;
  }): Promise<ExtractionResult | null>;
}

// ---------------------------------------------------------------------------
// 分层 —— 产出卡片类型的来源层级最低要求
// ---------------------------------------------------------------------------

/**
 * 哪些层级允许产出哪类卡片。桌产四类的共同点是「影响经营决策」，
 * 因此永不接受 D 类（社交媒体）单源信息 —— D 类只能触发核实。
 *
 * 注意：assertPublishable 只校验「数量 ≥ 层级要求」，不阻止 D 类 + 充足来源
 * 产出 RATE；本映射补足这个缺口，规则变更只改这一处。
 */
export const ALLOWED_TIERS_BY_CARD_TYPE: Readonly<
  Record<ExtractionResult['cardType'], readonly Source['tier'][]>
> = {
  REGULATION: ['A'],
  RISK: ['A', 'B'],
  LOGISTICS: ['A', 'B', 'C'],
  RATE: ['A'],
};

/** 分层判定（确定性代码）：先查「该层级可否产出此类卡片」，再查交叉印证源数。 */
export function assertTierAllowsCardType(
  tier: Source['tier'],
  cardType: ExtractionResult['cardType'],
  independentSourceCount: number,
): void {
  if (!ALLOWED_TIERS_BY_CARD_TYPE[cardType].includes(tier)) {
    throw new TierNotAllowedError(tier, cardType);
  }
  assertPublishable(tier, independentSourceCount);
}

export class TierNotAllowedError extends Error {
  constructor(
    readonly tier: Source['tier'],
    readonly cardType: ExtractionResult['cardType'],
  ) {
    super(
      `分层规则违反：${tier} 类来源不得产出 ${cardType} 卡片。` +
        `允许的层级：${ALLOWED_TIERS_BY_CARD_TYPE[cardType].join('/')}。`,
    );
    this.name = 'TierNotAllowedError';
  }
}

// ---------------------------------------------------------------------------
// 源站登记册
// ---------------------------------------------------------------------------

export type SourceUpsert = Omit<Source, 'health'> & {
  readonly health?: Partial<SourceHealthSnapshot>;
};

const DEFAULT_HEALTH: SourceHealthSnapshot = {
  successRate: 1,
  consecutiveFail: 0,
  lastSuccessAt: null,
  status: 'UNKNOWN',
};

/**
 * 源站白名单管理（本项目侧领域策略：分层/语种/类别，见 @xcrossify/crawler-client policy）。
 * 内存实现：单进程内生效；持久化与跨进程共享是组合根的职责，接口保持稳定。
 */
export class SourceRegistry {
  private readonly sources = new Map<string, Source>();

  constructor(private readonly crawler: CrawlerService) {}

  /** 注册源站。robots/限速等执行策略由 CrawlKit 承担，本项目只声明分层与采集选项。 */
  register(input: SourceUpsert): Source {
    const source: Source = {
      ...input,
      health: { ...DEFAULT_HEALTH, ...(input.health ?? {}) },
    };
    this.sources.set(source.id, source);
    return source;
  }

  get(id: string): Source | null {
    return this.sources.get(id) ?? null;
  }

  list(): readonly Source[] {
    return [...this.sources.values()];
  }

  listEnabled(): readonly Source[] {
    return this.list().filter((s) => s.enabled);
  }

  setEnabled(id: string, enabled: boolean): Source {
    const current = this.sources.get(id);
    if (!current) throw new UnknownSourceError(id);
    const next: Source = { ...current, enabled };
    this.sources.set(id, next);
    return next;
  }

  /**
   * 拉取 CrawlKit 的源站技术健康回写本地快照（CK-04）。
   * 归一化失败一律上抛（unwrap）：不从失败里编造一份健康数据。
   */
  async refreshHealth(): Promise<readonly Source[]> {
    const remote = unwrap(await this.crawler.health());
    const bySource = new Map(remote.map((h) => [h.sourceId, h]));
    const out: Source[] = [];
    for (const [id, source] of this.sources) {
      const h = bySource.get(id);
      const next: Source = h
        ? {
            ...source,
            health: {
              successRate: h.successRate,
              consecutiveFail: h.consecutiveFail,
              lastSuccessAt: h.lastSuccessAt,
              status: h.status,
              ...(h.lastError !== undefined ? { lastError: h.lastError } : {}),
            },
          }
        : source;
      this.sources.set(id, next);
      out.push(next);
    }
    return out;
  }

  /** 连续失败达到阈值的源站 —— 由调度方据此告警；健康数据来自 CrawlKit（CK-04）。 */
  unhealthy(maxConsecutiveFail = 3): readonly Source[] {
    return this.list().filter((s) => s.health.consecutiveFail >= maxConsecutiveFail);
  }
}

export class UnknownSourceError extends Error {
  constructor(readonly sourceId: string) {
    super(`未注册的源站：${sourceId}。抓取前必须先经 SourceRegistry.register 登记。`);
    this.name = 'UnknownSourceError';
  }
}

/**
 * 抓取结果没有 sourceId（CK-02 中该字段可选）。
 * 本管线的分层判定与白名单查询必须知道来源，缺失即确定性失败 —— 不猜来源、不默认放行。
 */
export class MissingSourceIdError extends Error {
  constructor(readonly jobId: string) {
    super(
      `抓取结果（job ${jobId}）缺少 sourceId：无法判定来源分层与白名单，拒绝入库。` +
        `提交时携带 sourceId 的 CrawlKit 结果必须回带该字段（EXT-CRAWLKIT CK-02）。`,
    );
    this.name = 'MissingSourceIdError';
  }
}

// ---------------------------------------------------------------------------
// 聚类去重
// ---------------------------------------------------------------------------

export interface DedupEntry {
  readonly sourceId: string;
  readonly rawHash: string;
  readonly title: string | null;
  /** 用于指纹的语料：标题 + 正文（原文形态，不做跨编码归一）。 */
  readonly rawText: string;
}

export interface DedupEntryWithDate extends DedupEntry {
  /** 原文标注日期（无则 null）。跨源归并事件时要求日期一致，防空标题互相吞并。 */
  readonly publishedAt: string | null;
}

export interface EventCluster {
  /** 聚类指纹。同指纹的抓取视为同一事件的重复报道。 */
  readonly key: string;
  /** 报过同一事件的独立源站数（按 sourceId 去重，同一源的重复抓取只算一个）。 */
  readonly independentSourceCount: number;
  readonly sourceIds: readonly string[];
}

const STOP_TOKENS: ReadonlySet<string> = new Set([
  // 英文高频虚词
  'the',
  'a',
  'an',
  'of',
  'to',
  'in',
  'on',
  'for',
  'and',
  'or',
  'at',
  'by',
  'with',
  'from',
  'as',
  'is',
  'are',
  'was',
  'were',
  'will',
  'be',
  'has',
  'have',
  'had',
  'it',
  'its',
  'this',
  'that',
  'said',
  'says',
  'according',
  'news',
  'report',
  'read',
  'more',
  // 缅文句子/分句标记（多音节虚词放后面由长词优先匹配兜底，单字 ။/၊ 不进集合）
  'သည်',
  'ကို',
  'တွင်',
  'မှာ',
  'သို့',
  'မှ',
  'ဖြင့်',
  'နှင့်',
  '၏',
  'သည်။',
  // 中文功能字（按字过滤）
  '的',
  '了',
  '在',
  '与',
  '和',
  '或',
  '为',
  '于',
  '对',
  '将',
  '被',
  '其',
  '及',
]);

/** 不参与指纹的噪声行：时间戳、媒体署名、导航样板文本。 */
const NOISE_LINE =
  /^\s*(published|updated|posted|last\s+updated|来源|来源：|source|photo|credit|图片|记者|byline|သတင်း|ရက်စွဲ)/i;

const LATIN_TOKEN = /[a-z0-9][a-z0-9.'-]*/g;
const MYANMAR_RUN = /[က-႟]+/g;
const CJK_RUN = /[一-鿿]+/g;
/** 缅文韵尾/句读符号：音节右界信号。 */
const MYANMAR_SYLLABLE_END = /[ါ-ှဲ-်။၊]/;

/** 指纹语汇下限：剔除虚词与噪声后不足该数，视为「弱指纹」（空标题页/样板页）。 */
export const MIN_FINGERPRINT_TOKENS = 3;

/**
 * 提取指纹语汇：
 *   - 拉丁词：小写化整词；
 *   - 缅文连续段：按音节界（ာ/ီ/ု/ေ/ံ 等韵尾前）粗切，再按已知虚词长词优先剥尾；
 *   - 中文连续段：按 2-gram 切分。
 * 数字保留（事件数字是强区分信号），虚词与噪声行剔除。
 */
export function fingerprintTokens(text: string): string[] {
  const tokens: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || NOISE_LINE.test(line)) continue;

    for (const m of line.toLowerCase().matchAll(LATIN_TOKEN)) {
      const w = m[0];
      if (!STOP_TOKENS.has(w)) tokens.push(w);
    }

    for (const m of line.matchAll(MYANMAR_RUN)) {
      tokens.push(...splitMyanmarRun(m[0]));
    }

    for (const m of line.matchAll(CJK_RUN)) {
      const run = m[0];
      for (let i = 0; i + 1 < run.length; i += 1) {
        const gram = run.slice(i, i + 2);
        if (![...gram].some((ch) => STOP_TOKENS.has(ch))) tokens.push(gram);
      }
    }
  }
  return tokens;
}

/**
 * 缅文段切分：以韵尾/句读为音节右界累积切分，再剥掉已知虚词后缀。
 * 则教能把「မြန်မားနိုင်မျောင်း」这类长串拆到可比对的粒度；
 * 整段无韵尾时整串作为一个语汇（保留区分度，不做更深的拆字猜测）。
 */
function splitMyanmarRun(run: string): string[] {
  const syllables: string[] = [];
  let current = '';
  for (const ch of run) {
    current += ch;
    if (MYANMAR_SYLLABLE_END.test(ch)) {
      syllables.push(current);
      current = '';
    }
  }
  if (current) syllables.push(current);

  // 已知缅文虚词，长词优先用于剥后缀（သတင်း 这类词根保留，虚词剥掉）。
  const stops = [...STOP_TOKENS]
    .filter((t) => /[က-႟]/.test(t))
    .sort((a, b) => b.length - a.length);

  const out: string[] = [];
  for (const syl of syllables) {
    let s = syl;
    for (const stop of stops) {
      if (s !== stop && s.endsWith(stop) && s.length - stop.length >= 2) {
        s = s.slice(0, s.length - stop.length);
        break;
      }
    }
    if (s.length > 0 && !STOP_TOKENS.has(s) && s !== '။' && s !== '၊') out.push(s);
  }
  return out;
}

/** 同事件判定的重合度阈值（Jaccard）。标定值，收紧/放宽只改这一处。 */
export const CLUSTER_THRESHOLD = 0.3;

interface ClusterState {
  tokens: Set<string>;
  sourceIds: Set<string>;
  /** 聚类内已见的「源站 × 日期」对 —— 同源同日期的重复报道不重复计独立来源。 */
  seenPairs: Set<string>;
  /** 聚类内已见的日期集合：跨源归并要求日期一致（弱指纹防线）。 */
  dates: Set<string>;
}

export class Deduplicator {
  private readonly clusters = new Map<string, ClusterState>();
  /** rawHash -> cluster key：同一内容重复到达（含跨源转载全文）直接归位。 */
  private readonly byHash = new Map<string, string>();

  /**
   * 录入一次抓取，返回所属聚类。
   * 幂等：同一 (sourceId, rawHash) 重复录入不改变聚类计数。
   *
   * 跨源归并的三道闸门（任一不过则另立聚类）：
   *   1. 指纹强度：语汇数 ≥ MIN_FINGERPRINT_TOKENS（弱指纹 = 空标题页/样板页，宁可分裂不可吞并）；
   *   2. 日期一致：聚类内已有日期集合非空时，新条目日期必须相同（null 与具体日期不互归）；
   *   3. Jaccard ≥ CLUSTER_THRESHOLD。
   * 同源同日期再次到达：计数不增（同一家的转载/重发不是新的独立来源）。
   */
  add(entry: DedupEntryWithDate): EventCluster {
    const pair = `${entry.sourceId}|${entry.publishedAt ?? ''}`;

    const byHashKey = this.byHash.get(entry.rawHash);
    if (byHashKey) {
      const c = this.clusters.get(byHashKey);
      if (!c) throw new Error(`聚类索引不一致：${byHashKey}`);
      if (!c.seenPairs.has(pair)) {
        c.seenPairs.add(pair);
        c.sourceIds.add(entry.sourceId);
        if (entry.publishedAt) c.dates.add(entry.publishedAt);
      }
      return this.view(byHashKey, c);
    }

    const tokens = new Set(fingerprintTokens(`${entry.title ?? ''}\n${entry.rawText}`));
    const strong = tokens.size >= MIN_FINGERPRINT_TOKENS;

    let bestKey: string | null = null;
    let best = 0;
    if (strong) {
      for (const [key, c] of this.clusters) {
        if (entry.publishedAt !== null && c.dates.size > 0 && !c.dates.has(entry.publishedAt)) {
          continue; // 日期防线：同事件应在同一日期被报道
        }
        const sim = jaccard(tokens, c.tokens);
        if (sim > best) {
          best = sim;
          bestKey = key;
        }
      }
    }

    let key: string;
    if (bestKey !== null && best >= CLUSTER_THRESHOLD) {
      key = bestKey;
      const c = this.clusters.get(key);
      if (!c) throw new Error(`聚类索引不一致：${key}`);
      for (const t of tokens) c.tokens.add(t);
      if (!c.seenPairs.has(pair)) {
        c.seenPairs.add(pair);
        c.sourceIds.add(entry.sourceId);
        if (entry.publishedAt) c.dates.add(entry.publishedAt);
      }
    } else {
      key = `evt-${createHash('sha256').update(entry.rawHash).digest('hex').slice(0, 16)}`;
      const state: ClusterState = {
        tokens,
        sourceIds: new Set([entry.sourceId]),
        seenPairs: new Set([pair]),
        dates: new Set(entry.publishedAt ? [entry.publishedAt] : []),
      };
      this.clusters.set(key, state);
    }
    this.byHash.set(entry.rawHash, key);
    const c = this.clusters.get(key);
    if (!c) throw new Error(`聚类索引不一致：${key}`);
    return this.view(key, c);
  }

  private view(key: string, c: ClusterState): EventCluster {
    return {
      key,
      independentSourceCount: c.sourceIds.size,
      sourceIds: [...c.sourceIds].sort(),
    };
  }

  /** 聚类随运行期单调增长；归零仅用于测试与重放。 */
  reset(): void {
    this.clusters.clear();
    this.byHash.clear();
  }
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter += 1;
  return inter / (a.size + b.size - inter);
}

// ---------------------------------------------------------------------------
// 卡片装配 —— ExtractionResult -> FactCardDraft（确定性代码，铁律 1）
// ---------------------------------------------------------------------------

export interface SubjectTarget {
  readonly kind: SubjectKind;
  readonly canonical: string;
  readonly attrs: SubjectAttrs;
}

export class MissingFieldError extends Error {
  constructor(
    readonly cardType: string,
    readonly field: string,
  ) {
    super(
      `${cardType} 抽卡缺少必填字段「${field}」。` +
        `该字段无法定位原文片段时应在 Propose 层输出 null，由本层按铁律 8 拒绝入库。`,
    );
    this.name = 'MissingFieldError';
  }
}

function requiredString(
  cardType: string,
  fields: ExtractionResult['fields'],
  key: string,
): { value: string; excerpt: string } {
  const f = fields[key];
  if (!f || f.value === null || typeof f.value !== 'string' || f.value.trim() === '') {
    throw new MissingFieldError(cardType, key);
  }
  // sanitizeExtraction 已保证非空字段必有可定位片段；此处是类型收窄的再确认。
  if (!f.sourceExcerpt) throw new MissingFieldError(cardType, `${key}.sourceExcerpt`);
  return { value: f.value, excerpt: f.sourceExcerpt };
}

function optionalString(
  fields: ExtractionResult['fields'],
  key: string,
): { value: string; excerpt: string } | null {
  const f = fields[key];
  if (!f || f.value === null || typeof f.value !== 'string' || f.value.trim() === '') return null;
  if (!f.sourceExcerpt) return null;
  return { value: f.value, excerpt: f.sourceExcerpt };
}

function optionalNumber(fields: ExtractionResult['fields'], key: string): number | null {
  const f = fields[key];
  if (!f || f.value === null) return null;
  const n = typeof f.value === 'number' ? f.value : Number(f.value);
  return Number.isFinite(n) ? n : null;
}

/** 原文日期原样透传；非法格式降级为 null（禁止推断补全）。 */
function optionalDateString(
  fields: ExtractionResult['fields'],
  key: string,
): string | null {
  const f = fields[key];
  if (!f || f.value === null || typeof f.value !== 'string') return null;
  const s = f.value.trim();
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s : null;
}

/**
 * 把校验后的 ExtractionResult 装配为 CardPayload。
 * 装配规则全部是确定性代码：枚举/数字的合法域在这里收口，
 * 缺必填字段抛 MissingFieldError —— 该文档跳过入库（铁律 8，宁缺毋滥）。
 */
export function assemblePayload(result: ExtractionResult): CardPayload {
  const { cardType, fields } = result;
  switch (cardType) {
    case 'REGULATION': {
      const title = requiredString(cardType, fields, 'title');
      const summaryZh = requiredString(cardType, fields, 'summaryZh');
      const figures: { label: string; value: string; sourceExcerpt: string }[] = [];
      for (const [key, f] of Object.entries(fields)) {
        if (!key.startsWith('figure.')) continue;
        // 数字槽位进 figures 必须逐个绑定原文片段（铁律 4）；
        // 无片段的槽位直接丢弃 —— 已在 sanitize 阶段置 null 的不会走到这里。
        if (f.value === null || !f.sourceExcerpt) continue;
        const label = key.slice('figure.'.length);
        figures.push({ label, value: String(f.value), sourceExcerpt: f.sourceExcerpt });
      }
      return {
        type: 'REGULATION',
        data: {
          title: title.value,
          summaryZh: summaryZh.value,
          issuedAt: optionalDateString(fields, 'issuedAt'),
          effectiveAt: optionalDateString(fields, 'effectiveAt'),
          figures,
        },
      };
    }
    case 'RISK': {
      const headline = requiredString(cardType, fields, 'headline');
      const summaryZh = requiredString(cardType, fields, 'summaryZh');
      const officialSource = optionalString(fields, 'officialSource');
      return {
        type: 'RISK',
        data: {
          headline: headline.value,
          summaryZh: summaryZh.value,
          // 只转述官方来源，不做自主判断；未标注官方来源时如实记录来源名缺失。
          officialSource: officialSource?.value ?? '（原文未标注官方来源）',
          issuedAt: optionalDateString(fields, 'issuedAt'),
        },
      };
    }
    case 'LOGISTICS': {
      const summaryZh = requiredString(cardType, fields, 'summaryZh');
      const rawStatus = optionalString(fields, 'gateStatus');
      const gateStatus =
        rawStatus && ['OPEN', 'CONGESTED', 'CLOSED', 'UNKNOWN'].includes(rawStatus.value)
          ? (rawStatus.value as 'OPEN' | 'CONGESTED' | 'CLOSED' | 'UNKNOWN')
          : 'UNKNOWN';
      const waitHours = optionalNumber(fields, 'waitHours');
      return {
        type: 'LOGISTICS',
        data: {
          gateStatus,
          summaryZh: summaryZh.value,
          ...(waitHours !== null ? { waitHours } : {}),
        },
      };
    }
    case 'RATE': {
      const rateField = fields['rate'];
      if (!rateField || rateField.value === null) {
        throw new MissingFieldError(cardType, 'rate');
      }
      const rate = optionalNumber(fields, 'rate');
      if (rate === null) throw new MissingFieldError(cardType, 'rate');
      const rawChannel = optionalString(fields, 'channel');
      const channel =
        rawChannel && ['OFFICIAL', 'MARKET'].includes(rawChannel.value)
          ? (rawChannel.value as 'OFFICIAL' | 'MARKET')
          : 'OFFICIAL';
      const note = optionalString(fields, 'note');
      return {
        type: 'RATE',
        data: { rate, channel, ...(note ? { note: note.value } : {}) },
      };
    }
  }
}

// ---------------------------------------------------------------------------
// 管线 —— 串联整条处理链路
// ---------------------------------------------------------------------------

export const DESK_MONITOR_OBSERVER_ID = 'desk-monitor';

/** 监测跳过审计的保留天数 —— 占位值，待隐私评审（human gate）确认。 */
export const MONITOR_SKIP_AUDIT_RETENTION_DAYS = 30;

/**
 * 确定性违例错误类型：错误类型本身就说明「同样的输入重试必然同样失败」。
 * 命中 → FAILED_TERMINAL（不再消耗抽卡额度）；其余错误一律按瞬时失败可重试。
 */
const DETERMINISTIC_ERROR_TYPES: readonly (new (...args: never[]) => Error)[] = [
  FutureObservationError,
  CardConflictError,
  MissingEvidenceError,
  MissingSourceError,
  SelfSupersedeError,
  UnknownSubjectError,
];

export interface MonitorPipelineDeps {
  readonly store: Store;
  readonly archive: Archive;
  /**
   * 处理台账（P0-01）：处理进度必须穿透持久化边界。
   * 生产注入 PrismaProcessingLedger，测试/本地用 MemoryProcessingLedger ——
   * 管线只认端口，进程内内存 Set 已彻底移除（那正是「可重试失败变成 UNCHANGED」的成因）。
   */
  readonly ledger: ProcessingLedger;
  readonly crawler: CrawlerService;
  readonly registry: SourceRegistry;
  readonly dedup: Deduplicator;
  readonly extractor: LlmExtractor;
  readonly analytics: ProductAnalytics;
  readonly audit: OperationalAudit;
}

export interface IngestInput {
  /** 卡片锚定的 Subject（铁律 10）。同 canonical 幂等归并，未核验标记由业务侧复核。 */
  readonly subject: SubjectTarget;
  /**
   * 无日期内容的观察时间充数声明。
   * CrawlItem.publishedAt 为 null 时 observedAt 只能取抓取时间充数 ——
   * 此时本字段必须为 true，且在卡片 location.market 中标注「日期由抓取时间充数」；
   * 缺省视为 false，无日期内容将被跳过而非静默当作真实观察时间。
   */
  readonly allowObservedAtFallback?: boolean;
}

export type IngestOutcome =
  | { readonly kind: 'STORED'; readonly card: FactCard; readonly cluster: EventCluster }
  | { readonly kind: 'UNCHANGED' }
  | {
      readonly kind: 'SKIPPED';
      readonly reason:
        | 'TIER_NOT_ALLOWED'
        | 'NO_EXTRACTION'
        | 'MISSING_FIELD'
        | 'NO_DATE';
      readonly detail: string;
    }
  /**
   * 台账终态失败重放：结论（FAILED_TERMINAL）已持久化，重复到达直接回报既有失败，
   * 不再消耗抽卡额度 —— 同样的输入重试必然同样失败，重跑只是浪费资源。
   */
  | { readonly kind: 'FAILED'; readonly failure: ProcessingFailure };;

export interface RunOutcome {
  readonly sourceId: string;
  readonly jobId: string | null;
  readonly results: readonly IngestOutcome[];
  readonly error: string | null;
}

// 桌面监测是「观测系统外的外部观测」：链路本身不产生终端查询，不记 QUERY 事件。
// 这里只留一类漏斗事件 —— 内容到达但无法产出卡片（无记录类信号，供运营与线索复盘）。
export type MonitorSkipReason = Extract<IngestOutcome, { kind: 'SKIPPED' }>['reason'];

/**
 * P0-07 分流：漏斗计数走去标识产品分析（编码化 reason，无 URL/细节）；
 * 源站/URL/排障细节走受限操作审计（显式保留期）。
 */
function recordSkip(
  analytics: ProductAnalytics,
  audit: OperationalAudit,
  source: Source,
  result: CrawlResult,
  reason: MonitorSkipReason,
  detail: string,
): void {
  analytics.record({
    kind: 'NO_RECORD',
    subjectId: null,
    reason: `MONITOR_${reason}`,
    followUp: null,
  });
  audit.record({
    kind: 'MONITOR_SKIP',
    sourceId: source.id,
    url: result.url,
    reason: `MONITOR_${reason}`,
    detail: detail.slice(0, 1000),
    retentionDays: MONITOR_SKIP_AUDIT_RETENTION_DAYS,
  });
}

export class MonitorPipeline {
  constructor(private readonly deps: MonitorPipelineDeps) {}

  /**
   * 提交一个已登记源站的抓取任务（CK-01）。
   * clientRef 每次提交新生成：CrawlKit 按 clientRef 幂等去重，适配器重试期间
   * 复用同一个 clientRef，因此网络抖动不会变成两个 job。
   * 提交失败按归一化失败上抛（unwrap），不返回「假 jobId」。
   */
  async submit(sourceId: string): Promise<CrawlSubmitResponse> {
    const source = this.deps.registry.get(sourceId);
    if (!source) throw new UnknownSourceError(sourceId);
    return unwrap(
      await this.deps.crawler.submit({
        sourceId: source.id,
        url: source.url,
        clientRef: randomUUID(),
        options: source.acquisition,
      }),
    );
  }

  /** 登记全部启用源站的抓取任务 —— 编排入口；再采集节奏由调度方（CrawlKit/运营）决定。 */
  async submitAll(): Promise<readonly { sourceId: string; jobId: string }[]> {
    const out: { sourceId: string; jobId: string }[] = [];
    for (const source of this.deps.registry.listEnabled()) {
      const { jobId } = await this.submit(source.id);
      out.push({ sourceId: source.id, jobId });
    }
    return out;
  }

  /**
   * 消费一条抓取结果。处理顺序固定（链头注释）。
   * 文档级失败（分层不足、缺必填字段、无日期且未声明充数）降级为 SKIPPED 并落台账终态；
   * B/C 类交叉印证不足走 assertPublishable 抛错路径，不入库（TierViolationError 上抛）；
   * 存储类失败一律上抛 —— 存档/入库失败不得静默吞掉。
   *
   * P0-01：处理进度唯一由注入的 ProcessingLedger 记账（不再有进程内内存 Set）。
   * 顺序是「持久化意图 → 干活 → 持久化结论」：任何一步失败，台账都停在非终态，
   * 重复到达会被重新认领重跑，绝不会被误判成 UNCHANGED 而永远丢失。
   */
  async ingest(result: CrawlResult, input: IngestInput): Promise<IngestOutcome> {
    // CK-02 的 sourceId 可选；本管线的分层判定/白名单必须知道来源，缺 sourceId 即无法判定。
    const sourceId = result.sourceId;
    if (sourceId === null) throw new MissingSourceIdError(result.jobId);
    const source = this.deps.registry.get(sourceId);
    if (!source) throw new UnknownSourceError(sourceId);

    // UNCHANGED / FAILED 状态没有新内容：服务侧已判定，直接终止（不存档空内容）。
    if (result.status === 'UNCHANGED') return { kind: 'UNCHANGED' };
    if (result.status === 'FAILED') {
      const detail = `抓取失败：${result.error?.code ?? 'UNKNOWN'} ${result.error?.message ?? ''}`.trim();
      recordSkip(this.deps.analytics, this.deps.audit, source, result, 'NO_EXTRACTION', detail);
      return { kind: 'SKIPPED', reason: 'NO_EXTRACTION', detail };
    }

    // 消费方可用的正文（CK-02 document.text）。抽取不到正文时为空串，
    // 绝不用标题/摘要拼凑 —— 片段校验与抽卡喂进来的必须是同一份内容。
    const rawText = documentTextOf(result);

    const key = processingKeyOf(sourceId, result.rawHash);

    // 第 1 步：持久化「已收到」意图（幂等）。此后的任何失败都有可重试的落点。
    await this.deps.ledger.receive({
      key,
      sourceId,
      rawHash: result.rawHash,
    });

    // 第 2 步：终态短路（SPEC R4）。结论已持久化 —— 同一 rawHash 再次到达即未变更，
    // 终止于 LLM 调用之前，不重复消耗抽卡额度、不重复入库。
    const settled = this.settledOutcome(await this.deps.ledger.get(key));
    if (settled) return settled;

    // 第 3 步：本项目侧任务相关快照存档（铁律 11，不可跳过；内容寻址，重复内容幂等）。
    // 通用抓取的原始字节留在 CrawlKit：这里存的是本项目实际消费的正文，
    // 并留下 rawRef/rawHash 以指回原始证据（P2-03 / EXT-CRAWLKIT CK-02/CK-03）。
    const bytes = new TextEncoder().encode(rawText);
    let snapshot: RawSnapshot;
    try {
      snapshot = await this.deps.archive.put({
        contentType: result.contentType,
        bytes,
        origin: result.url,
        capturedAt: result.fetchedAt,
        meta: {
          sourceId,
          jobId: result.jobId,
          rawHash: result.rawHash,
          rawRef: result.rawRef ?? '',
          encoding: result.encoding.detected,
          encodingConfidence:
            result.encoding.confidence === null ? 'unknown' : String(result.encoding.confidence),
        },
      });
    } catch (err) {
      await this.recordFailure(key, err, 'ARCHIVE_ERROR');
      throw err;
    }

    // 第 4 步：认领处理权并回填快照 —— 崩溃遗留的 PROCESSING 记录在这里被恢复重跑。
    const claimed = await this.deps.ledger.begin(key, { snapshotId: snapshot.id });
    if (!claimed) {
      // 竞态：认领之前已被别的尝试完成。按既有结论应答，不重复处理。
      const raced = this.settledOutcome(await this.deps.ledger.get(key));
      if (raced) return raced;
      throw new Error(
        `处理台账 ${key} 既不可认领又不是终态 —— 数据可能被绕过 core 改写。`,
      );
    }

    // 第 5 步：聚类去重 —— 同事件多来源归并，输出独立来源数。
    const item = this.pickItem(result);
    const publishedAt = item?.publishedAt ?? null;
    const cluster = this.deps.dedup.add({
      sourceId,
      rawHash: result.rawHash,
      title: item?.title ?? null,
      rawText,
      publishedAt,
    });

    // 第 6 步：LLM 抽卡（Propose，实现由调用方注入，本模块不含真实 LLM 调用）。
    let extraction: ExtractionResult | null;
    try {
      extraction = await this.deps.extractor.extract({
        rawText,
        url: result.url,
        title: item?.title ?? null,
        publishedAt,
        lang: source.lang,
        independentSourceCount: cluster.independentSourceCount,
      });
    } catch (err) {
      // 抽卡是远程调用：失败即可重试，绝不能因为「已经跑过一次」而被当成未变更。
      await this.recordFailure(key, err, 'EXTRACTION_ERROR');
      throw err;
    }
    if (!extraction) {
      const detail = 'LLM 判定无可抽卡片内容';
      await this.deps.ledger.completeSkipped(key, 'NO_EXTRACTION');
      recordSkip(this.deps.analytics, this.deps.audit, source, result, 'NO_EXTRACTION', detail);
      return { kind: 'SKIPPED', reason: 'NO_EXTRACTION', detail };
    }

    // 第 7 步：确定性校验 —— 非空字段必须能在原文定位 sourceExcerpt，否则置 null（铁律 8）。
    const clean = sanitizeExtraction(extraction, rawText);

    // 第 8 步：分层判定（确定性代码）。D 类永不发布；桌产四类对层级另有最低要求。
    try {
      assertTierAllowsCardType(source.tier, clean.cardType, clean.independentSourceCount);
    } catch (err) {
      if (err instanceof TierNotAllowedError) {
        await this.deps.ledger.completeSkipped(key, 'TIER_NOT_ALLOWED');
        recordSkip(this.deps.analytics, this.deps.audit, source, result, 'TIER_NOT_ALLOWED', err.message);
        return { kind: 'SKIPPED', reason: 'TIER_NOT_ALLOWED', detail: err.message };
      }
      // 交叉印证不足（TierViolationError）：第二家独立来源到达后重跑即可放行 ——
      // 因此是可重试失败，不是终态。
      await this.recordFailure(key, err, 'TIER_VIOLATION');
      throw err;
    }

    // 无日期内容降级处理：observedAt 以抓取时间充数必须显式声明，并在卡片上留痕标注。
    let observedAt: Date;
    let dateFallbackNote: string | null = null;
    if (publishedAt) {
      const parsed = new Date(publishedAt);
      if (Number.isNaN(parsed.getTime())) {
        // 原文日期无法解析：按无日期处理（禁止推断）。
        if (!input.allowObservedAtFallback) {
          const detail = `原文日期无法解析（${publishedAt}），且未声明允许以抓取时间充数`;
          await this.deps.ledger.completeSkipped(key, 'NO_DATE');
          recordSkip(this.deps.analytics, this.deps.audit, source, result, 'NO_DATE', detail);
          return { kind: 'SKIPPED', reason: 'NO_DATE', detail };
        }
        observedAt = result.fetchedAt;
        dateFallbackNote = `日期由抓取时间充数：原文日期无法解析（${publishedAt}）`;
      } else {
        observedAt = parsed;
      }
    } else {
      if (!input.allowObservedAtFallback) {
        const detail = '原文未标注日期，且未声明允许以抓取时间充数';
        await this.deps.ledger.completeSkipped(key, 'NO_DATE');
        recordSkip(this.deps.analytics, this.deps.audit, source, result, 'NO_DATE', detail);
        return { kind: 'SKIPPED', reason: 'NO_DATE', detail };
      }
      observedAt = result.fetchedAt;
      dateFallbackNote = '日期由抓取时间充数：原文未标注发布日期';
    }

    // 第 9 步：装配 payload + 入库。缺必填字段 = 该文档无可信内容，跳过（铁律 8）。
    let payload: CardPayload;
    try {
      payload = assemblePayload(clean);
    } catch (err) {
      if (err instanceof MissingFieldError) {
        await this.deps.ledger.completeSkipped(key, 'MISSING_FIELD');
        recordSkip(this.deps.analytics, this.deps.audit, source, result, 'MISSING_FIELD', err.message);
        return { kind: 'SKIPPED', reason: 'MISSING_FIELD', detail: err.message };
      }
      throw err;
    }

    // 铁律 10：卡片必须绑定 Subject。自动归并的 Subject 标 unverified，待人工转正。
    const subject = await this.deps.store.ensureSubject({
      kind: input.subject.kind,
      canonical: input.subject.canonical,
      attrs: input.subject.attrs,
    });

    let card: FactCard;
    try {
      card = await this.deps.store.putCard({
        subjectId: subject.id,
        payload,
        // 桌面监测是二手信息：provenance 一律 REPORTED，永不 OBSERVED（铁律 2）。
        provenance: deriveProvenance('REPORTED', 'REPORTED'),
        observedAt,
        observerId: this.observerId(),
        sourceRef: snapshot.id,
        location: dateFallbackNote ? { market: dateFallbackNote } : null,
      });
    } catch (err) {
      await this.recordFailure(key, err, 'STORE_ERROR');
      throw err;
    }

    // 第 10 步：durable 结果已写入 —— 只有这一步之后工作才算完成。
    // 完成标记持久化失败时保持 PROCESSING 上抛：下一次认领会恢复现场重跑，
    // 内容寻址的 putCard 保证重跑不会产生第二张卡。
    await this.deps.ledger.completeStored(key, card.id);

    return { kind: 'STORED', card, cluster };
  }

  /** 提交并等待消费一个源站：编排便捷入口（测试与单次运行用）。 */
  async runSource(sourceId: string, input: IngestInput): Promise<RunOutcome> {
    const { jobId } = await this.submit(sourceId);
    const result = await this.waitResult(jobId);
    if (!result) {
      return { sourceId, jobId, results: [], error: '抓取结果在重试窗口内未就绪' };
    }
    const outcome = await this.ingest(result, input);
    return { sourceId, jobId, results: [outcome], error: null };
  }

  /** 轮询抓取结果。窗口期内 result 归一为 null 是契约行为（job 仍在 QUEUED/RUNNING）。 */
  private async waitResult(
    jobId: string,
    opts: { retries?: number; intervalMs?: number } = {},
  ): Promise<CrawlResult | null> {
    const { retries = 20, intervalMs = 25 } = opts;
    for (let i = 0; i < retries; i += 1) {
      const r = unwrap(await this.deps.crawler.result(jobId));
      if (r) return r;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    return null;
  }

  private pickItem(result: CrawlResult): CrawlItem | null {
    return result.items[0] ?? null;
  }

  /**
   * 桌面监测的写入责任主体：固定采集端标识。
   * TODO(decide)：observerId 的品牌构造通道（observer 注册表）尚未在 core 提供，
   * 目前只能以常量断言满足 FactCardDraft 的品牌要求 —— core 补齐后必须替换。
   */
  private observerId(): ObserverId {
    return DESK_MONITOR_OBSERVER_ID as ObserverId;
  }

  /**
   * 终态记录的应答形态：
   *   STORED / SKIPPED（终态成功）→ UNCHANGED：结论已持久化，重复到达不重做；
   *   FAILED_TERMINAL → FAILED：回报既有失败详情，不重抽；
   *   非终态 / 无记录 → null：交给调用方继续处理。
   */
  private settledOutcome(record: ProcessingRecord | null): IngestOutcome | null {
    if (!record || !isTerminalProcessingState(record.state)) return null;
    if (record.state !== 'FAILED_TERMINAL') return { kind: 'UNCHANGED' };
    if (!record.failure) {
      throw new Error(
        `处理台账 ${record.key} 处于 FAILED_TERMINAL 却没有失败详情 —— 数据可能被绕过 core 改写。`,
      );
    }
    return { kind: 'FAILED', failure: record.failure };
  }

  /**
   * 失败登记（瞬时 vs 确定性），错误仍由调用方上抛：
   *   确定性违例（同样的输入重试必然同样失败）→ FAILED_TERMINAL，用错误类型名作 code；
   *   其余（存档/抽卡/存储调用失败）→ FAILED_RETRYABLE，用调用点给的代码化 code。
   * 「可重试失败」永远不得变成 UNCHANGED —— 这是 P0-01 的核心不变量。
   */
  private async recordFailure(key: string, err: unknown, fallbackCode: string): Promise<void> {
    const deterministic = DETERMINISTIC_ERROR_TYPES.some((t) => err instanceof t);
    const failure: ProcessingFailure = {
      code: deterministic && err instanceof Error ? err.name : fallbackCode,
      message: err instanceof Error ? err.message : String(err),
    };
    if (deterministic) {
      await this.deps.ledger.failTerminal(key, failure);
      return;
    }
    await this.deps.ledger.failRetryable(key, failure);
  }
}

export type { SubjectId, RawSnapshot };
