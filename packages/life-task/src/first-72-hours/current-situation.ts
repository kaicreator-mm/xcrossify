/**
 * CURRENT_SITUATION 步骤实现（P3-06，HIGH）—— 把 P3-01 冻结的 CURRENT_SITUATION 定义接线成
 * 「CrawlKit 证据 → 外国人相关性判定 → 受影响任务/地点关联 → 严重度/可行动性分级 →
 * 任务警告动作卡」的纯函数管道，无引擎、无抓取执行、无本地翻译（AGENTS.md §5 / L3 P3-06）。
 *
 * 职责与分工（L3 P3-06）：
 *   - CrawlKit 证据：抓取执行归 CrawlKit（EXT-CRAWLKIT）；本步消费「获取到的条目 + 元数据」——
 *     CK-02 CrawlItem 的数据形态投影在输入边界重新过运行时 schema（不用类型断言代替校验，
 *     也不在 life-task 内横向 import @xcrossify/crawler-client，与 P3-03 同一打法）；组合层用
 *     crawler-client 契约取得条目后按此契约传入，零真实网络可测。
 *   - 外国人相关性判定：确定性规则 —— 条目的话题/标签 key 与「外国人生活域词表」
 *     （FIRST72_SITUATION_TOPIC_RULES，语言中性常量：签证/宵禁/停电/水质/交通管制/网络中断等）
 *     做成员判定。不是通用新闻流：无相关性判定的条目绝不进结果 —— 没有话题键的条目在输入
 *     边界即拒绝（无法判定宁拒不猜），词表外话题判定为不相关后在结果里零内容泄漏（只剩计数）。
 *   - 受影响任务/地点关联：条目声明的影响范围（组合层从源站覆盖元数据映射成平台 LocationRef）
 *     与用户任务位置（LocationRef）做 (provider, id) 同一性对照（isSameLocationRef）；
 *     话题规则同时声明其影响的 First72 步骤（affectedSteps），随警告透出供浮现在对应步骤。
 *   - 严重度/可行动性分级：确定性决策表（P3-06 冻结词汇 INFO/WARN/ACT_NOW）。可行动性独立于
 *     严重度：条目必须能映射到具体建议动作（adviceMessageKey ≠ null）才算可行动；
 *     相关但不可行动的条目只归档，绝不产生任务警告。
 *   - 任务警告动作卡：按 P3-01 冻结的 CURRENT_SITUATION 模板 payloadSlotId 填充 ——
 *     OPEN_URL ← 被选条目出处（first72.situation/source-url）、
 *     TRANSLATE ← 条目原文 + 用户语言（first72.situation/update-text，只表达意图，执行归 YISHU）；
 *     警告走 messageKey + severity，无任何面向用户的文案（P4-03 词典负责）。
 *
 * 新鲜度 fail-closed（P3-01 证据要求 FIRST72_SITUATION_EVENT_REQUIREMENT.maxAgeDays=1）：
 *   - 条目无观测时刻（原文未标注日期或日期无法解析）→ UNKNOWN_FRESHNESS —— 禁止以抓取时刻
 *     充数（比 desk-monitor 的显式声明充数更严一档：当前局势警告直接驱动任务动作）；
 *   - 超过 1 天 → STALE（条目证据按 evidence/ref.ts 的时敏纪律显式声明
 *     expiresAt = observedAt + 1 天，把边界收敛到整 1 天，而不是共享判定 floor 取整的 <2 天）；
 *   - 陈旧/时间不明条目最多归档参考：进 archived（带原因 messageKey），绝不进警告与卡片载荷，
 *     卡片不得以陈旧证据当当前建议；
 *   - 无证据（无相关条目且无 SITUATION 证据引用）→ UNGROUNDED。
 *
 * 失败处理（L3 P3-06 Failure handling）：无条目/条目全不可用不是错误 —— 警告为空、两张实现卡
 * 保持 PLACEHOLDER 并显式列出槽位、路由 RECORD_ONLY_NO_ACTION，步骤仍可续做；
 * 隐私红线字段（先于 schema 剥除扫描）、不安全 URL（非 http/https、内嵌凭据）确定性拒绝。
 */

import { sSafeUrl } from '../action-card/schema.js';
import { SUPPORTED_LANGUAGE_SCHEMA } from '../context/language.js';
import { LOCATION_REF_SCHEMA, type LocationRef } from '../context/location-ref.js';
import { checkEvidenceRequirements, type EvidenceIssueCode, type EvidenceRequirement } from '../evidence/requirement.js';
import { EVIDENCE_REF_SCHEMA, type EvidenceKind, type EvidenceRef } from '../evidence/ref.js';
import {
  type Infer,
  type ParseResult,
  parseFail,
  parseOk,
  sArray,
  sDateLike,
  sNullable,
  sObject,
  sPattern,
  sString,
  type Schema,
} from '../validators/schema.js';
import { prohibitedFieldIssues, scanProhibitedFields } from '../validators/sensitive.js';
import {
  buildFirst72ActionCard,
  FIRST72_STEP_CARD_TEMPLATES,
  type First72BoundActionCard,
} from './action-cards.js';
import {
  FIRST72_SITUATION_CLAIMS,
  evaluateFirst72Claims,
  type First72ClaimReportSet,
} from './checks.js';
import {
  FIRST72_SITUATION_AREA_REQUIREMENT,
  FIRST72_SITUATION_EVENT_REQUIREMENT,
} from './evidence.js';
import { FIRST72_PACK_ID, isSameLocationRef, type First72StepId } from './ids.js';
import {
  FIRST72_SITUATION_ROUTING_TABLE,
  first72SituationRoutingFacts,
  type First72SituationAction,
} from './routing.js';

// ---------------------------------------------------------------------------
// 输入契约（First72 situation input schema）
// ---------------------------------------------------------------------------

/**
 * CrawlKit 条目（CK-02 CrawlItem）的消费投影：本步真正消费的最小字段集。
 *   - publishedAt 是原文明确标注的日期（CK-02 关键语义：无法确定必须为 null，禁止推断），
 *     它是条目观测时刻的唯一来源；无法解析的日期同样按「时间不明」处理；
 *   - url 走与其它交接 URL 同一安全门禁（sSafeUrl），并收敛到 EvidenceRef.sourceRef 的
 *     1024 上限，保证条目出处可以直接作为证据引用落卡。
 */
const SITUATION_SOURCE_URL_SCHEMA: Schema<string> = {
  parse(input) {
    const parsed = sSafeUrl().parse(input);
    if (!parsed.ok) return parsed;
    if (parsed.value.length > 1024) return parseFail('长度最多 1024 字符');
    return parsed;
  },
};

const FIRST72_SITUATION_CRAWL_ITEM_SCHEMA = sObject({
  title: sString({ maxLength: 500 }),
  url: SITUATION_SOURCE_URL_SCHEMA,
  publishedAt: sNullable(sString({ maxLength: 64 })),
  excerpt: sNullable(sString({ maxLength: 3000 })),
});

export type First72SituationCrawlItem = Infer<typeof FIRST72_SITUATION_CRAWL_ITEM_SCHEMA>;

/** 条目来源元数据：rawHash（CK-03 内容同一性）是证据 ID 的稳定键；fetchedAt 仅审计，绝不充当观测时刻。 */
const FIRST72_SITUATION_ENTRY_META_SCHEMA = sObject({
  sourceId: sString({ maxLength: 64 }),
  rawHash: sString({ maxLength: 128 }),
  fetchedAt: sDateLike(),
});

/** 话题/标签 key 的唯一形态：first72.situation.topic.<slug>（语言中性，词表见 TOPIC_RULES）。 */
const TOPIC_KEY_RE = /^first72\.situation\.topic\.[a-z0-9_-]+$/;

const TOPIC_KEY_SCHEMA = sPattern(TOPIC_KEY_RE, '必须是 first72.situation.topic.<slug> 形式的语言中性 key', {
  maxLength: 128,
});

/**
 * 情况条目 = CrawlKit 条目 + 元数据。topics 与 areaRefs 必须非空：
 * 没有话题就无法做相关性判定、没有影响范围就无法做范围对照 ——
 * 「无相关性判定的条目绝不进结果」，因此无法判定的条目在输入边界即确定性拒绝（不猜）。
 */
export const FIRST72_SITUATION_ENTRY_SCHEMA = sObject({
  item: FIRST72_SITUATION_CRAWL_ITEM_SCHEMA,
  meta: FIRST72_SITUATION_ENTRY_META_SCHEMA,
  topics: sArray(TOPIC_KEY_SCHEMA, { minItems: 1, maxItems: 6 }),
  areaRefs: sArray(LOCATION_REF_SCHEMA, { minItems: 1, maxItems: 4 }),
});

export type First72SituationEntry = Infer<typeof FIRST72_SITUATION_ENTRY_SCHEMA>;

export const FIRST72_SITUATION_INPUT_SCHEMA = sObject({
  /** 用户语言：TRANSLATE 卡的 targetLanguage（不支持的语言在输入边界即拒绝）。 */
  preferredLanguage: SUPPORTED_LANGUAGE_SCHEMA,
  /** CrawlKit 获取到的条目 + 元数据（可为空数组：无证据不是输入错误）。 */
  entries: sArray(FIRST72_SITUATION_ENTRY_SCHEMA, { maxItems: 32 }),
  /** 用户当前任务相关位置（当前位置/目的地），来自任务上下文。 */
  taskLocationRefs: sArray(LOCATION_REF_SCHEMA, { maxItems: 8 }),
  /** 本地已有的证据引用（SITUATION 事件证据 + LOCATION 范围证据）；可为空数组，但不许缺席。 */
  evidence: sArray(EVIDENCE_REF_SCHEMA, { maxItems: 24 }),
});

export type First72SituationInput = Infer<typeof FIRST72_SITUATION_INPUT_SCHEMA>;

/**
 * 输入边界（组装前唯一入口）：隐私红线拒绝 → 结构校验。
 * 顺序不能反：sObject 会剥除未声明键，红线扫描必须先于剥除
 * （CrawlKit 条目/元数据同样不得夹带证件/凭据字段）。
 */
export function parseFirst72SituationInput(input: unknown): ParseResult<First72SituationInput> {
  const hits = scanProhibitedFields(input);
  const issues = prohibitedFieldIssues(hits);
  if (issues.length > 0) return parseFail(...issues);
  return FIRST72_SITUATION_INPUT_SCHEMA.parse(input);
}

/** 单条目解析（与整包输入同一 schema；供逐条评估与测试直接使用）。 */
export function parseFirst72SituationEntry(entry: unknown): ParseResult<First72SituationEntry> {
  const hits = scanProhibitedFields(entry);
  const issues = prohibitedFieldIssues(hits);
  if (issues.length > 0) return parseFail(...issues);
  return FIRST72_SITUATION_ENTRY_SCHEMA.parse(entry);
}

// ---------------------------------------------------------------------------
// 外国人相关性词表（语言中性常量；P3-06 冻结严重度/可行动性词汇）
// ---------------------------------------------------------------------------

/** 严重度词汇（P3-06 冻结；路由表只认「是否浮现」，本表决定浮现的分量）。 */
export const FIRST72_SITUATION_SEVERITIES = ['INFO', 'WARN', 'ACT_NOW'] as const;

export type First72SituationSeverity = (typeof FIRST72_SITUATION_SEVERITIES)[number];

/** 严重度全序（多话题取最严重档的排序依据）。 */
const SEVERITY_RANK: Readonly<Record<First72SituationSeverity, number>> = {
  INFO: 0,
  WARN: 1,
  ACT_NOW: 2,
};

/**
 * 外国人生活域话题词表（声明顺序即同档并列的确定性次序）。
 * 键是语言中性话题 key（上游分类元数据产出的就是这些 key），P4-03 词典负责文案。
 */
export const FIRST72_SITUATION_RELEVANT_TOPICS = [
  'first72.situation.topic.visa',
  'first72.situation.topic.curfew',
  'first72.situation.topic.power_outage',
  'first72.situation.topic.water_quality',
  'first72.situation.topic.traffic_control',
  'first72.situation.topic.mobile_network',
  'first72.situation.topic.public_holiday',
  'first72.situation.topic.air_quality',
] as const;

export type First72SituationTopic = (typeof FIRST72_SITUATION_RELEVANT_TOPICS)[number];

export interface First72SituationTopicRule {
  readonly severity: First72SituationSeverity;
  /** 语言中性警告 messageKey（first72.situation.warning.<slug>，P4-03 词典负责文案）。 */
  readonly messageKey: string;
  /**
   * 具体建议动作的语言中性 key（first72.situation.advice.<slug>）；
   * null = 该话题映射不到具体建议动作 → 相关条目不可行动（只归档，不产生任务警告）。
   * 可行动性由此字段决定，与严重度正交：INFO+建议可行动，WARN/ACT_NOW 无建议同样不可行动。
   */
  readonly adviceMessageKey: string | null;
  /** 该话题典型影响的 First72 步骤（受影响任务关联；随警告透出供浮现在对应步骤）。 */
  readonly affectedSteps: readonly First72StepId[];
}

/**
 * 严重度/可行动性决策表（确定性，语义决策集中在这一张表）：
 *   - ACT_NOW：安全攸关、须立即行动（宵禁）；
 *   - WARN：影响计划的中断，行动前先核实（停电/水质/交通管制/网络中断）；
 *   - INFO：知情即可；有可映射建议动作的（假日期核实办公时间）可行动，没有的（签证通知、
 *     空气质量通报）只归档 —— 「必须可映射到具体建议动作才算可行动」。
 */
export const FIRST72_SITUATION_TOPIC_RULES: Readonly<Record<First72SituationTopic, First72SituationTopicRule>> = {
  'first72.situation.topic.visa': {
    severity: 'INFO',
    messageKey: 'first72.situation.warning.visa',
    adviceMessageKey: null,
    affectedSteps: [],
  },
  'first72.situation.topic.curfew': {
    severity: 'ACT_NOW',
    messageKey: 'first72.situation.warning.curfew',
    adviceMessageKey: 'first72.situation.advice.curfew',
    affectedSteps: ['GET_TO_DESTINATION'],
  },
  'first72.situation.topic.power_outage': {
    severity: 'WARN',
    messageKey: 'first72.situation.warning.power_outage',
    adviceMessageKey: 'first72.situation.advice.power_outage',
    affectedSteps: ['GET_CONNECTED', 'MONEY'],
  },
  'first72.situation.topic.water_quality': {
    severity: 'WARN',
    messageKey: 'first72.situation.warning.water_quality',
    adviceMessageKey: 'first72.situation.advice.water_quality',
    affectedSteps: [],
  },
  'first72.situation.topic.traffic_control': {
    severity: 'WARN',
    messageKey: 'first72.situation.warning.traffic_control',
    adviceMessageKey: 'first72.situation.advice.traffic_control',
    affectedSteps: ['GET_TO_DESTINATION'],
  },
  'first72.situation.topic.mobile_network': {
    severity: 'WARN',
    messageKey: 'first72.situation.warning.mobile_network',
    adviceMessageKey: 'first72.situation.advice.mobile_network',
    affectedSteps: ['GET_CONNECTED', 'COMMUNICATE'],
  },
  'first72.situation.topic.public_holiday': {
    severity: 'INFO',
    messageKey: 'first72.situation.warning.public_holiday',
    adviceMessageKey: 'first72.situation.advice.public_holiday',
    affectedSteps: ['MONEY'],
  },
  'first72.situation.topic.air_quality': {
    severity: 'INFO',
    messageKey: 'first72.situation.warning.air_quality',
    adviceMessageKey: null,
    affectedSteps: [],
  },
};

/**
 * 条目话题 → 命中的词表话题（确定性排序：严重度降序，同档按词表声明顺序）。
 * 词表外话题一律不命中 —— 相关性只认这份常量词表。
 */
export function first72SituationMatchedTopics(topics: readonly string[]): readonly First72SituationTopic[] {
  return FIRST72_SITUATION_RELEVANT_TOPICS.filter((topic) => topics.includes(topic)).sort(
    (left, right) =>
      SEVERITY_RANK[FIRST72_SITUATION_TOPIC_RULES[right].severity] -
      SEVERITY_RANK[FIRST72_SITUATION_TOPIC_RULES[left].severity],
  );
}

// ---------------------------------------------------------------------------
// 新鲜度四态（判定入口只有既有证据判定一处；与判定码一一对应，不发明新词汇）
// ---------------------------------------------------------------------------

export const FIRST72_SITUATION_FRESHNESS_STATES = ['CURRENT', 'STALE', 'UNKNOWN_FRESHNESS', 'UNGROUNDED'] as const;

export type First72SituationFreshnessState = (typeof FIRST72_SITUATION_FRESHNESS_STATES)[number];

/** 判定码 → 四态：SATISFIED = CURRENT，MISSING = 无出处 (UNGROUNDED)。 */
export function first72SituationStateFromIssueCode(code: EvidenceIssueCode): First72SituationFreshnessState {
  switch (code) {
    case 'SATISFIED':
      return 'CURRENT';
    case 'STALE':
      return 'STALE';
    case 'UNKNOWN_FRESHNESS':
      return 'UNKNOWN_FRESHNESS';
    case 'MISSING':
      return 'UNGROUNDED';
  }
}

/** 状态 → 语言中性 messageKey 的域（event / area，P4-03 词典负责文案）。 */
export type First72SituationFreshnessScope = 'event' | 'area';

const STATE_SLUGS: Readonly<Record<First72SituationFreshnessState, string>> = {
  CURRENT: 'current',
  STALE: 'stale',
  UNKNOWN_FRESHNESS: 'unknown_freshness',
  UNGROUNDED: 'ungrounded',
};

export function first72SituationStateMessageKey(
  scope: First72SituationFreshnessScope,
  state: First72SituationFreshnessState,
): string {
  return `first72.situation.${scope}.state.${STATE_SLUGS[state]}`;
}

// ---------------------------------------------------------------------------
// 条目证据引用与逐条评估（相关性 → 新鲜度 → 范围 → 可行动性）
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;

/** 条目原文 → 观测时刻：原文未标注或无法解析一律 null（时间不明，禁止以抓取时刻充数）。 */
function observedAtOf(publishedAt: string | null): Date | null {
  if (publishedAt === null) return null;
  const parsed = sDateLike().parse(publishedAt);
  return parsed.ok ? parsed.value : null;
}

/**
 * 条目 → SITUATION 证据引用。evidenceId 由 (sourceId, rawHash) 构成（CK-03 内容同一性，
 * 同一内容跨抓取同 ID）；时敏证据按 evidence/ref.ts 的纪律显式声明过期时刻
 * （observedAt + 事件要求 maxAgeDays），新鲜度边界因此收敛到整 1 天。
 */
export function first72SituationEntryEvidence(entry: First72SituationEntry): EvidenceRef {
  const observedAt = observedAtOf(entry.item.publishedAt);
  const maxAgeDays = FIRST72_SITUATION_EVENT_REQUIREMENT.maxAgeDays ?? 0;
  return {
    evidenceId: `${entry.meta.sourceId}/${entry.meta.rawHash}`,
    kind: 'SITUATION',
    sourceRef: entry.item.url,
    observedAt,
    expiresAt: observedAt === null ? null : new Date(observedAt.getTime() + maxAgeDays * DAY_MS),
    labelKey: 'first72.situation.evidence',
  };
}

/** 单条目新鲜度（判定入口只有 checkEvidenceRequirements 一处；条目引用恒存在，MISSING 不会出现）。 */
function entryFreshnessCode(entry: First72SituationEntry, now: Date): EvidenceIssueCode {
  const report = checkEvidenceRequirements([FIRST72_SITUATION_EVENT_REQUIREMENT], [first72SituationEntryEvidence(entry)], now);
  return report.items[0]?.code ?? 'MISSING';
}

/** 条目影响范围是否与用户任务位置有交集（只认 (provider, id)，label 不参与）。 */
function entryScopeMatches(entry: First72SituationEntry, taskLocationRefs: readonly LocationRef[]): boolean {
  return entry.areaRefs.some((area) => taskLocationRefs.some((task) => isSameLocationRef(area, task)));
}

export interface First72SituationWarning {
  /** 命中的最严重话题（多话题取最严重档，同档按词表声明顺序）。 */
  readonly topicKey: First72SituationTopic;
  readonly severity: First72SituationSeverity;
  /** 警告文案 key（P4-03 词典负责文案）。 */
  readonly messageKey: string;
  /** 具体建议动作 key（可行动条目必有）。 */
  readonly adviceMessageKey: string;
  /** 该话题影响的 First72 步骤（受影响任务关联，按命中的最严重档声明）。 */
  readonly affectedSteps: readonly First72StepId[];
  /** 条目证据引用 ID（sourceId/rawHash，指回 CrawlKit 证据）。 */
  readonly evidenceId: string;
  /** 条目出处 URL（已过 sSafeUrl 门禁；OPEN_URL 卡的数据源）。 */
  readonly sourceUrl: string;
  readonly observedAt: Date;
}

export type First72SituationArchiveReason = 'STALE' | 'UNKNOWN_FRESHNESS' | 'NOT_ACTIONABLE';

/** 归档原因 → 语言中性 messageKey（P4-03 词典负责文案）。 */
export const FIRST72_SITUATION_ARCHIVE_REASON_MESSAGE_KEYS: Readonly<
  Record<First72SituationArchiveReason, string>
> = {
  STALE: 'first72.situation.archive.reason.stale',
  UNKNOWN_FRESHNESS: 'first72.situation.archive.reason.unknown_freshness',
  NOT_ACTIONABLE: 'first72.situation.archive.reason.not_actionable',
};

/** 归档/参考条目：相关但不可作为当前建议（陈旧/时间不明/无建议动作），最多归档参考。 */
export interface First72SituationArchiveItem {
  readonly evidenceId: string;
  readonly title: string;
  readonly sourceUrl: string;
  readonly observedAt: Date | null;
  readonly reason: First72SituationArchiveReason;
  readonly messageKey: string;
}

/**
 * 逐条评估结果（确定性的四分桶）：
 *   - WARNING：相关 + 新鲜 + 范围匹配 + 可行动 → 进任务警告与卡片数据源；
 *   - ARCHIVED：相关但不可作为当前建议（STALE / UNKNOWN_FRESHNESS / NOT_ACTIONABLE）→ 最多归档参考；
 *   - EXCLUDED：无相关性判定通过（NOT_RELEVANT）或范围不符（SCOPE_MISMATCH）→ 零内容泄漏，只计数。
 */
export type First72SituationEntryOutcome =
  | {
      readonly kind: 'WARNING';
      readonly warning: First72SituationWarning;
      /** 条目证据引用（卡片证据的数据源）。 */
      readonly evidence: EvidenceRef;
      /** 条目原文（标题 + 可选摘要；TRANSLATE 卡 sourceText 的数据源）。 */
      readonly updateText: string;
    }
  | {
      readonly kind: 'ARCHIVED';
      readonly reason: First72SituationArchiveReason;
      readonly messageKey: string;
      readonly item: First72SituationArchiveItem;
      readonly evidence: EvidenceRef;
    }
  | {
      readonly kind: 'EXCLUDED';
      readonly reason: 'NOT_RELEVANT' | 'SCOPE_MISMATCH';
    };

/** 条目原文（TRANSLATE 卡数据源）：标题 + 可选摘要，投影 schema 的上限保证 ≤ 4000 字符。 */
export function first72SituationUpdateText(item: First72SituationCrawlItem): string {
  return item.excerpt === null ? item.title : `${item.title}\n${item.excerpt}`;
}

/**
 * 逐条评估（纯函数，顺序即管道）：
 *   1. 相关性：话题 ∩ 词表 = ∅ → EXCLUDED/NOT_RELEVANT（不相关条目绝不进结果）；
 *   2. 新鲜度（fail-closed）：无观测时刻 → ARCHIVED/UNKNOWN_FRESHNESS；超 1 天 → ARCHIVED/STALE
 *      （陈旧条目最多归档参考，绝不作为当前局势警告）；
 *   3. 范围对照：影响范围与任务位置无交集 → EXCLUDED/SCOPE_MISMATCH（无关状况不得呈现为本任务的当前状况）；
 *   4. 可行动性：命中话题无法映射到具体建议动作 → ARCHIVED/NOT_ACTIONABLE；
 *   5. 其余 → WARNING（severity / messageKey / adviceMessageKey / affectedSteps 来自决策表）。
 */
export function evaluateFirst72SituationEntry(
  entry: First72SituationEntry,
  context: { readonly taskLocationRefs: readonly LocationRef[]; readonly now: Date },
): First72SituationEntryOutcome {
  const matched = first72SituationMatchedTopics(entry.topics);
  const primary = matched[0];
  if (primary === undefined) {
    return { kind: 'EXCLUDED', reason: 'NOT_RELEVANT' };
  }
  const evidence = first72SituationEntryEvidence(entry);
  const freshness = entryFreshnessCode(entry, context.now);
  if (freshness === 'UNKNOWN_FRESHNESS' || freshness === 'MISSING') {
    return {
      kind: 'ARCHIVED',
      reason: 'UNKNOWN_FRESHNESS',
      messageKey: FIRST72_SITUATION_ARCHIVE_REASON_MESSAGE_KEYS.UNKNOWN_FRESHNESS,
      item: {
        evidenceId: evidence.evidenceId,
        title: entry.item.title,
        sourceUrl: entry.item.url,
        observedAt: evidence.observedAt,
        reason: 'UNKNOWN_FRESHNESS',
        messageKey: FIRST72_SITUATION_ARCHIVE_REASON_MESSAGE_KEYS.UNKNOWN_FRESHNESS,
      },
      evidence,
    };
  }
  if (freshness === 'STALE') {
    return {
      kind: 'ARCHIVED',
      reason: 'STALE',
      messageKey: FIRST72_SITUATION_ARCHIVE_REASON_MESSAGE_KEYS.STALE,
      item: {
        evidenceId: evidence.evidenceId,
        title: entry.item.title,
        sourceUrl: entry.item.url,
        observedAt: evidence.observedAt,
        reason: 'STALE',
        messageKey: FIRST72_SITUATION_ARCHIVE_REASON_MESSAGE_KEYS.STALE,
      },
      evidence,
    };
  }
  if (!entryScopeMatches(entry, context.taskLocationRefs)) {
    return { kind: 'EXCLUDED', reason: 'SCOPE_MISMATCH' };
  }
  const rule = FIRST72_SITUATION_TOPIC_RULES[primary];
  if (rule.adviceMessageKey === null) {
    return {
      kind: 'ARCHIVED',
      reason: 'NOT_ACTIONABLE',
      messageKey: FIRST72_SITUATION_ARCHIVE_REASON_MESSAGE_KEYS.NOT_ACTIONABLE,
      item: {
        evidenceId: evidence.evidenceId,
        title: entry.item.title,
        sourceUrl: entry.item.url,
        observedAt: evidence.observedAt,
        reason: 'NOT_ACTIONABLE',
        messageKey: FIRST72_SITUATION_ARCHIVE_REASON_MESSAGE_KEYS.NOT_ACTIONABLE,
      },
      evidence,
    };
  }
  const observedAt = evidence.observedAt;
  if (observedAt === null) {
    // 防御性分支：CURRENT 蕴含观测时刻可知（判定已 fail-closed），此处只为类型完备。
    return {
      kind: 'ARCHIVED',
      reason: 'UNKNOWN_FRESHNESS',
      messageKey: FIRST72_SITUATION_ARCHIVE_REASON_MESSAGE_KEYS.UNKNOWN_FRESHNESS,
      item: {
        evidenceId: evidence.evidenceId,
        title: entry.item.title,
        sourceUrl: entry.item.url,
        observedAt: null,
        reason: 'UNKNOWN_FRESHNESS',
        messageKey: FIRST72_SITUATION_ARCHIVE_REASON_MESSAGE_KEYS.UNKNOWN_FRESHNESS,
      },
      evidence,
    };
  }
  // 受影响任务关联：取全部命中话题的 affectedSteps 并集（按命中排序去重，顺序确定）。
  const affectedSteps: First72StepId[] = [];
  for (const topic of matched) {
    for (const step of FIRST72_SITUATION_TOPIC_RULES[topic].affectedSteps) {
      if (!affectedSteps.includes(step)) affectedSteps.push(step);
    }
  }
  return {
    kind: 'WARNING',
    warning: {
      topicKey: primary,
      severity: rule.severity,
      messageKey: rule.messageKey,
      adviceMessageKey: rule.adviceMessageKey,
      affectedSteps,
      evidenceId: evidence.evidenceId,
      sourceUrl: entry.item.url,
      observedAt,
    },
    evidence,
    updateText: first72SituationUpdateText(entry.item),
  };
}

// ---------------------------------------------------------------------------
// 动作卡槽位填充（buildFirst72ActionCard 机制）
// ---------------------------------------------------------------------------

/** CURRENT_SITUATION 两张待填充卡片的槽位 ID（必须与 P3-01 模板一致；不一致在装配时确定性拒绝）。 */
export const FIRST72_SITUATION_PAYLOAD_SLOTS = {
  sourceUrl: 'first72.situation/source-url',
  updateText: 'first72.situation/update-text',
} as const;

/** 槽位 → 该卡挂载的证据：sourceUrl ← 条目证据 + 范围证据；updateText ← 条目证据；其余不挂。 */
function slotEvidence(
  selected: { readonly evidence: EvidenceRef } | null,
  slotId: string | null,
  areaEvidenceRefs: readonly EvidenceRef[],
): readonly EvidenceRef[] {
  switch (slotId) {
    case FIRST72_SITUATION_PAYLOAD_SLOTS.sourceUrl:
      return [
        ...(selected === null ? [] : cardEvidence([selected.evidence], FIRST72_SITUATION_EVENT_REQUIREMENT)),
        ...cardEvidence(areaEvidenceRefs, FIRST72_SITUATION_AREA_REQUIREMENT),
      ];
    case FIRST72_SITUATION_PAYLOAD_SLOTS.updateText:
      return selected === null ? [] : cardEvidence([selected.evidence], FIRST72_SITUATION_EVENT_REQUIREMENT);
    default:
      return [];
  }
}

function evidenceOfKind(evidence: readonly EvidenceRef[], kind: EvidenceKind): readonly EvidenceRef[] {
  return evidence.filter((ref) => ref.kind === kind);
}

/**
 * 卡片证据的有效期收敛到本地证据要求（money.ts 同款：时敏数据必须显式声明过期时刻）。
 * 不延长（声明更早的保留）、不缩短（声明更晚的按本地策略截断）——
 * 卡片警告因此与条目新鲜度同口径（陈旧就是陈旧，不会因未声明 expiresAt 被当成 EVERGREEN）。
 */
function cardEvidence(
  refs: readonly EvidenceRef[],
  requirement: EvidenceRequirement,
): readonly EvidenceRef[] {
  const maxAgeDays = requirement.maxAgeDays;
  if (maxAgeDays === null) return refs;
  return refs.map((ref) => {
    if (ref.observedAt === null) return ref;
    const policyExpiry = new Date(ref.observedAt.getTime() + maxAgeDays * DAY_MS);
    if (ref.expiresAt !== null && ref.expiresAt.getTime() <= policyExpiry.getTime()) return ref;
    return { ...ref, expiresAt: policyExpiry };
  });
}

/**
 * 填充 P3-01 冻结的三张 CURRENT_SITUATION 模板。每张卡只有一个指定数据源，无组合、无回落：
 *   - first72.situation/source-url ← 被选警告条目的出处（→ OPEN_URL 交接）；
 *   - first72.situation/update-text ← 被选警告条目的原文 + 用户语言（→ TRANSLATE 意图）；
 *   - MARK_COMPLETE 是 TEMPLATE 卡，创建即绑定。
 * 无可行动警告 → 两张实现卡保持 PLACEHOLDER 并显式列出槽位，步骤仍可续做；
 * 证据按槽位随卡携带，能否当「当前建议」由证据新鲜度判定，不由本层假装。
 */
export function assembleFirst72SituationCards(
  input: First72SituationInput,
  selected: { readonly evidence: EvidenceRef; readonly updateText: string; readonly sourceUrl: string } | null,
  now: Date,
): ParseResult<readonly First72BoundActionCard[]> {
  const areaEvidenceRefs = evidenceOfKind(input.evidence, 'LOCATION');
  const cards: First72BoundActionCard[] = [];
  for (const template of FIRST72_STEP_CARD_TEMPLATES.CURRENT_SITUATION) {
    let payload: unknown;
    if (template.payloadSource === 'IMPLEMENTATION') {
      switch (template.payloadSlotId) {
        case FIRST72_SITUATION_PAYLOAD_SLOTS.sourceUrl:
          payload = selected === null ? undefined : { kind: 'OPEN_URL', url: selected.sourceUrl };
          break;
        case FIRST72_SITUATION_PAYLOAD_SLOTS.updateText:
          payload =
            selected === null
              ? undefined
              : { kind: 'TRANSLATE', sourceText: selected.updateText, targetLanguage: input.preferredLanguage };
          break;
        default:
          return parseFail(`${template.id}: 未知的 CURRENT_SITUATION 槽位 ${template.payloadSlotId ?? '<null>'}`);
      }
    }
    const built = buildFirst72ActionCard(template, {
      taskPackId: FIRST72_PACK_ID,
      now,
      ...(payload === undefined ? {} : { payload }),
      evidence: slotEvidence(selected, template.payloadSlotId, areaEvidenceRefs),
    });
    if (!built.ok) return built;
    cards.push(built.value);
  }
  return { ok: true, value: cards };
}

// ---------------------------------------------------------------------------
// 结果契约与步骤总装
// ---------------------------------------------------------------------------

export interface First72SituationEvidenceView {
  readonly state: First72SituationFreshnessState;
  readonly messageKey: string;
}

/** 单个证据要求 → 视图状态（判定入口只有 checkEvidenceRequirements 一处）。 */
function evidenceView(
  requirement: EvidenceRequirement,
  refs: readonly EvidenceRef[],
  scope: First72SituationFreshnessScope,
  now: Date,
): First72SituationEvidenceView {
  const report = checkEvidenceRequirements([requirement], refs, now);
  const state = first72SituationStateFromIssueCode(report.items[0]?.code ?? 'MISSING');
  return { state, messageKey: first72SituationStateMessageKey(scope, state) };
}

export interface First72SituationExcludedCounts {
  /** 词表外/无命中的不相关条目数（内容零泄漏，只剩确定性计数）。 */
  readonly notRelevantCount: number;
  /** 影响范围与任务位置不符的相关条目数。 */
  readonly scopeMismatchCount: number;
}

export interface First72SituationResult {
  readonly packId: string;
  readonly stepId: First72StepId;
  /** 既有 CURRENT_SITUATION 路由表的当前动作（浮现到受影响步骤 / 只记录不动作）。 */
  readonly routing: First72SituationAction;
  /** 事件证据四态（无证据 → UNGROUNDED、超 1 天 → STALE、时间不明 → UNKNOWN_FRESHNESS）。 */
  readonly event: First72SituationEvidenceView;
  /** 范围证据四态（FIRST72_SITUATION_AREA_REQUIREMENT：LOCATION、required、maxAgeDays=30）。 */
  readonly area: First72SituationEvidenceView;
  /** event CURRENT 且 area CURRENT 才允许把本步结果当当前建议呈现（fail-closed）。 */
  readonly presentable: boolean;
  /** 任务警告（messageKey + severity，语言中性；按严重度降序、同档按条目顺序）。 */
  readonly warnings: readonly First72SituationWarning[];
  /** 相关但不可作为当前建议的条目（陈旧/时间不明/不可行动），最多归档参考。 */
  readonly archived: readonly First72SituationArchiveItem[];
  /** 被排除条目的确定性计数（内容零泄漏）。 */
  readonly excluded: First72SituationExcludedCounts;
  /** 本步评估的条目总数（含被排除者）。 */
  readonly evaluatedCount: number;
  readonly cards: readonly First72BoundActionCard[];
  /** 复用 P3-01 的 CURRENT_SITUATION 主张判定（证据下限/范围匹配逐条拦截）。 */
  readonly claims: First72ClaimReportSet;
}

/**
 * CURRENT_SITUATION 步骤总装（纯函数）：
 * 输入边界 → 逐条评估（相关性/新鲜度/范围/可行动性）→ 事件与范围证据四态 → 路由 →
 * 卡片（按严重度选数据源）→ 主张。
 * 同一输入 + 同一 now 结果稳定；任何拒绝都带稳定 issue，不抛异常。
 */
export function assembleFirst72SituationStep(
  input: unknown,
  options: { readonly now: Date },
): ParseResult<First72SituationResult> {
  const parsed = parseFirst72SituationInput(input);
  if (!parsed.ok) return parsed;
  const value = parsed.value;

  // 逐条评估（输入顺序即确定性次序；与 entries 一一对应）。
  const outcomes = value.entries.map((entry) =>
    evaluateFirst72SituationEntry(entry, { taskLocationRefs: value.taskLocationRefs, now: options.now }),
  );

  const warnings: { readonly warning: First72SituationWarning; readonly evidence: EvidenceRef; readonly updateText: string }[] =
    [];
  const archived: First72SituationArchiveItem[] = [];
  const relevantRefs: EvidenceRef[] = [];
  const relevantAreaRefs: LocationRef[] = [];
  let notRelevantCount = 0;
  let scopeMismatchCount = 0;

  value.entries.forEach((entry, index) => {
    const outcome = outcomes[index];
    if (outcome === undefined) return;
    if (outcome.kind === 'EXCLUDED') {
      if (outcome.reason === 'NOT_RELEVANT') notRelevantCount += 1;
      else scopeMismatchCount += 1;
      return;
    }
    // 相关条目（无论是否可当当前建议）才贡献事件证据与影响范围——不相关条目零泄漏。
    relevantRefs.push(outcome.evidence);
    for (const area of entry.areaRefs) {
      if (!relevantAreaRefs.some((existing) => isSameLocationRef(existing, area))) relevantAreaRefs.push(area);
    }
    if (outcome.kind === 'ARCHIVED') {
      archived.push(outcome.item);
      return;
    }
    warnings.push({ warning: outcome.warning, evidence: outcome.evidence, updateText: outcome.updateText });
  });

  // 多条警告按严重度降序（稳定排序：同档保持条目顺序）；卡片数据源取最严重的一条。
  const orderedWarnings = [...warnings].sort(
    (left, right) => SEVERITY_RANK[right.warning.severity] - SEVERITY_RANK[left.warning.severity],
  );
  const selected = orderedWarnings[0] ?? null;
  const selectedForCards =
    selected === null
      ? null
      : {
          evidence: selected.evidence,
          updateText: selected.updateText,
          sourceUrl: selected.warning.sourceUrl,
        };

  // 事件证据 = 本地 SITUATION 证据 + 相关条目证据；范围证据 = 本地 LOCATION 证据。
  const eventRefs = [...evidenceOfKind(value.evidence, 'SITUATION'), ...relevantRefs];
  const event = evidenceView(FIRST72_SITUATION_EVENT_REQUIREMENT, eventRefs, 'event', options.now);
  const area = evidenceView(FIRST72_SITUATION_AREA_REQUIREMENT, value.evidence, 'area', options.now);
  const presentable = event.state === 'CURRENT' && area.state === 'CURRENT';

  const routingOutcome = FIRST72_SITUATION_ROUTING_TABLE.evaluate(
    first72SituationRoutingFacts({
      eventEvidence: eventRefs,
      evidenceAreaRefs: relevantAreaRefs,
      taskLocationRefs: value.taskLocationRefs,
      // 「是否影响用户计划中的任务」由本步的确定性映射给出：存在可行动警告即影响计划。
      affectsPlannedTask: warnings.length > 0,
      now: options.now,
    }),
  );
  // 表带兜底行，正常恒 matched；matched=false 属于定义错误，显式拒绝而不是猜一个动作。
  if (!routingOutcome.matched) {
    return parseFail(`CURRENT_SITUATION 路由表未命中（含兜底）：${routingOutcome.reason}`);
  }

  const cards = assembleFirst72SituationCards(value, selectedForCards, options.now);
  if (!cards.ok) return cards;

  const claims = evaluateFirst72Claims(
    FIRST72_SITUATION_CLAIMS,
    {
      facts: {
        evidenceAreaRefs: relevantAreaRefs,
        taskLocationRefs: value.taskLocationRefs,
      },
      evidence: [...value.evidence, ...relevantRefs],
    },
    options.now,
  );

  return parseOk({
    packId: FIRST72_PACK_ID,
    stepId: 'CURRENT_SITUATION',
    routing: routingOutcome.action,
    event,
    area,
    presentable,
    warnings: orderedWarnings.map((item) => item.warning),
    archived,
    excluded: { notRelevantCount, scopeMismatchCount },
    evaluatedCount: value.entries.length,
    cards: cards.value,
    claims,
  });
}
