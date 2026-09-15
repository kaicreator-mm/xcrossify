/**
 * Get Connected 步骤实现（P3-02，LOW）—— 把 P3-01 冻结的 GET_CONNECTED 定义接线成
 * 「输入 schema → 确定性装配 → 结果 schema」的纯函数，无引擎、无本地翻译、无运营商自动化。
 *
 * 职责与分工（L3 P3-02）：
 *   - Contract：GetConnectedInput / GetConnectedResult 两个 schema（Pattern A：schema 即类型）；
 *   - 指南（guide）：结构化条目（entryKey 是语言中性 labelKey，value 是运行时数据如
 *     当地语地址/营业时间，不是代码内嵌译文）；事实性条目的呈现资格由证据新鲜度
 *     确定性判定（占位/缺失/过期一律不得作为当前指引，fail-closed）；
 *   - provider handoff：只存「指向外部运营商信息的引用」（operatorKey + 官方页面 URL），
 *     平台不代理运营商账号开通/登录、不存凭据（AGENTS.md §6 / P3-02 Do not）；
 *   - 动作卡：用 buildFirst72ActionCard 的槽位机制填充 P3-01 冻结的四张模板 ——
 *     COPY ← SCRIPT 条目（办卡话术）、OPEN_URL ← handoff.pageUrl、
 *     TRANSLATE ← OPERATOR_UI_TEXT 条目 + 用户语言（只表达意图，执行归 YISHU）；
 *   - 完成判定：SIM 就绪度从 UserContext 原样透传，UNKNOWN 绝不当 READY；
 *     置 DONE 必须走 task/state.ts 的既有转移表，且无用户显式确认不产生转移请求。
 *
 * 失败处理（L3 P3-02 Failure handling）：provider 不可用（handoff=null / 条目缺失）→
 * 对应卡保持 PLACEHOLDER 并显式列出槽位，步骤仍可续做；不支持的语言 / 陈旧指南 /
 * 账号自动化请求 / 隐私红线字段 → 确定性拒绝，绝不静默降级或剥除。
 */

import { sSafeUrl } from '../action-card/schema.js';
import { SUPPORTED_LANGUAGE_SCHEMA } from '../context/language.js';
import { SIM_READINESS_SCHEMA, type ReadinessState } from '../context/user-context.js';
import { checkEvidenceRequirements } from '../evidence/requirement.js';
import { EVIDENCE_REF_SCHEMA } from '../evidence/ref.js';
import { transitionStepState, type StepTransitionResult, type TaskStepState } from '../task/state.js';
import {
  type Infer,
  type ParseResult,
  parseFail,
  sArray,
  sBoolean,
  sEnum,
  sNullable,
  sObject,
  sOptional,
  sPattern,
  sString,
} from '../validators/schema.js';
import { prohibitedFieldIssues, scanProhibitedFields } from '../validators/sensitive.js';
import {
  buildFirst72ActionCard,
  FIRST72_STEP_CARD_TEMPLATES,
  type First72BoundActionCard,
} from './action-cards.js';
import {
  FIRST72_CONNECT_CLAIMS,
  evaluateFirst72Claims,
  type First72ClaimReportSet,
} from './checks.js';
import {
  FIRST72_CONNECT_GUIDE_REQUIREMENT,
  FIRST72_CONNECT_REGISTRATION_REQUIREMENT,
} from './evidence.js';
import { FIRST72_PACK_ID, type First72StepId } from './ids.js';
import {
  FIRST72_CONNECT_ROUTING_TABLE,
  first72ConnectRoutingFacts,
  type First72ConnectAction,
} from './routing.js';

// ---------------------------------------------------------------------------
// 输入契约（GetConnected input schema）
// ---------------------------------------------------------------------------

/** 指南条目的语义角色（对应 PRD §7.2 的 What you need / 话术 / UI 提示 / 地址 / 营业时间）。 */
export const GET_CONNECTED_GUIDE_ENTRY_KINDS = [
  'WHAT_TO_BRING',
  'STEPS',
  'SCRIPT',
  'OPERATOR_UI_TEXT',
  'SHOP_ADDRESS',
  'BUSINESS_HOURS',
] as const;

export type GetConnectedGuideEntryKind = (typeof GET_CONNECTED_GUIDE_ENTRY_KINDS)[number];

const GUIDE_ENTRY_KIND_SCHEMA = sEnum(GET_CONNECTED_GUIDE_ENTRY_KINDS);

/** 指南条目 key 的唯一形态：first72.connect.guide.<slug>（语言中性，P4-03 词典出文案）。 */
const GUIDE_ENTRY_KEY_RE = /^first72\.connect\.guide\.[a-z0-9_-]+$/;

/** 运营商 key 的唯一形态：first72.connect.provider.<slug>（语言中性引用名，不是译文）。 */
const PROVIDER_KEY_RE = /^first72\.connect\.provider\.[a-z0-9_-]+$/;

const GUIDE_ENTRY_KEY_SCHEMA = sPattern(GUIDE_ENTRY_KEY_RE, '必须是 first72.connect.guide.<slug> 形式的语言中性 key', {
  maxLength: 128,
});

const PROVIDER_KEY_SCHEMA = sPattern(PROVIDER_KEY_RE, '必须是 first72.connect.provider.<slug> 形式的语言中性 key', {
  maxLength: 128,
});

export const GET_CONNECTED_GUIDE_ENTRY_SCHEMA = sObject({
  entryKey: GUIDE_ENTRY_KEY_SCHEMA,
  kind: GUIDE_ENTRY_KIND_SCHEMA,
  /** 条目数据值（如当地语文本/地址/营业时间）。是给用户复制/出示的数据，不是 UI 文案。 */
  value: sString({ maxLength: 4000 }),
});

export type GetConnectedGuideEntry = Infer<typeof GET_CONNECTED_GUIDE_ENTRY_SCHEMA>;

/**
 * provider handoff —— 指向外部运营商信息的引用结构。
 * 只有「名字引用 + 官方页面 URL」，没有任何账号、凭据或代操作语义；
 * 打开页面是用户自己的动作（OPEN_URL 交接），平台不代理登录/表单/OTP。
 */
export const GET_CONNECTED_PROVIDER_HANDOFF_SCHEMA = sObject({
  operatorKey: PROVIDER_KEY_SCHEMA,
  /** 运营商官方页面/资费页 URL（GET_CONNECTED OPEN_URL 卡的填充来源）。 */
  pageUrl: sOptional(sSafeUrl()),
});

export type GetConnectedProviderHandoff = Infer<typeof GET_CONNECTED_PROVIDER_HANDOFF_SCHEMA>;

export const GET_CONNECTED_INPUT_SCHEMA = sObject({
  /** SIM 就绪度：从 UserContext 原样透传（本层不重新推断）。 */
  sim: SIM_READINESS_SCHEMA,
  /** 用户语言：TRANSLATE 卡的 targetLanguage（不支持的语言在输入边界即拒绝）。 */
  preferredLanguage: SUPPORTED_LANGUAGE_SCHEMA,
  guideEntries: sArray(GET_CONNECTED_GUIDE_ENTRY_SCHEMA, { maxItems: 32 }),
  /** provider 不可用时为 null（不是错误：对应卡保持占位，任务仍可续做）。 */
  providerHandoff: sNullable(GET_CONNECTED_PROVIDER_HANDOFF_SCHEMA),
  /** 本地已有的证据引用（CONNECTIVITY 指引证据等）；可为空数组，但不许缺席。 */
  evidence: sArray(EVIDENCE_REF_SCHEMA, { maxItems: 24 }),
  /** 上游是否请求平台代开/代登运营商账号：true 在解析层即确定性拒绝。 */
  requestedAccountAutomation: sOptional(sBoolean()),
});

export type GetConnectedInput = Infer<typeof GET_CONNECTED_INPUT_SCHEMA>;

/**
 * 输入边界（组装前唯一入口）：隐私红线拒绝 → 结构校验 → 账号自动化拒绝。
 * 顺序不能反：sObject 会剥除未声明键，红线扫描必须先于剥除。
 */
export function parseGetConnectedInput(input: unknown): ParseResult<GetConnectedInput> {
  const hits = scanProhibitedFields(input);
  const issues = prohibitedFieldIssues(hits);
  if (issues.length > 0) return parseFail(...issues);
  const parsed = GET_CONNECTED_INPUT_SCHEMA.parse(input);
  if (!parsed.ok) return parsed;
  if (parsed.value.requestedAccountAutomation === true) {
    return parseFail(
      'requestedAccountAutomation=true：平台不代理运营商账号开通/登录，也不处理 OTP（AGENTS.md §6；P3-02 Do not）',
    );
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// 指南组装（结构化、语言中性、新鲜度 fail-closed）
// ---------------------------------------------------------------------------

/** 指南整体状态：与证据要求的判定码一一对应（不发明新词汇）。 */
export const GET_CONNECTED_GUIDE_STATES = ['CURRENT', 'STALE', 'UNKNOWN_FRESHNESS', 'UNGROUNDED'] as const;

export type GetConnectedGuideState = (typeof GET_CONNECTED_GUIDE_STATES)[number];

/** 状态 → 语言中性 messageKey（P4-03 词典负责文案）。 */
export const GET_CONNECTED_GUIDE_STATE_MESSAGE_KEYS: Readonly<Record<GetConnectedGuideState, string>> = {
  CURRENT: 'first72.connect.guide.state.current',
  STALE: 'first72.connect.guide.state.stale',
  UNKNOWN_FRESHNESS: 'first72.connect.guide.state.unknown_freshness',
  UNGROUNDED: 'first72.connect.guide.state.ungrounded',
};

/** 条目角色 → 证据要求：登记/证件类挂可选的登记要求，其余挂必需的指引要求。 */
function guideEntryRequirement(kind: GetConnectedGuideEntryKind): 'GUIDE' | 'REGISTRATION' {
  return kind === 'WHAT_TO_BRING' ? 'REGISTRATION' : 'GUIDE';
}

export interface GetConnectedGuideEntryView {
  readonly entryKey: string;
  readonly kind: GetConnectedGuideEntryKind;
  readonly value: string;
  /** 该条目对应的证据要求当前是否满足；不满足不得作为当前指引呈现。 */
  readonly current: boolean;
  readonly requirementId: string;
}

export interface GetConnectedGuideView {
  readonly state: GetConnectedGuideState;
  readonly messageKey: string;
  /** state === CURRENT 才允许把指南作为当前指引呈现（陈旧/时间不明/无出处一律不行）。 */
  readonly presentable: boolean;
  readonly entries: readonly GetConnectedGuideEntryView[];
  /** 未满足的必需证据要求（供 UI 提示“缺什么”）。 */
  readonly blockingRequirementIds: readonly string[];
}

/**
 * 组装指南视图：一次证据判定同时驱动整体状态与逐条 current
 * （条目与证据要求同源，不复制第二份定义）。
 */
export function assembleGetConnectedGuide(input: {
  readonly guideEntries: readonly GetConnectedGuideEntry[];
  readonly evidence: GetConnectedInput['evidence'];
  readonly now: Date;
}): GetConnectedGuideView {
  const report = checkEvidenceRequirements(
    [FIRST72_CONNECT_GUIDE_REQUIREMENT, FIRST72_CONNECT_REGISTRATION_REQUIREMENT],
    input.evidence,
    input.now,
  );
  const itemByRequirement = new Map(report.items.map((item) => [item.requirementId, item]));
  const guideItem = itemByRequirement.get(FIRST72_CONNECT_GUIDE_REQUIREMENT.id);
  const state: GetConnectedGuideState =
    guideItem === undefined || guideItem.code === 'SATISFIED'
      ? 'CURRENT'
      : guideItem.code === 'STALE'
        ? 'STALE'
        : guideItem.code === 'UNKNOWN_FRESHNESS'
          ? 'UNKNOWN_FRESHNESS'
          : 'UNGROUNDED';
  const entries: GetConnectedGuideEntryView[] = input.guideEntries.map((entry) => {
    const requirement =
      guideEntryRequirement(entry.kind) === 'REGISTRATION'
        ? FIRST72_CONNECT_REGISTRATION_REQUIREMENT
        : FIRST72_CONNECT_GUIDE_REQUIREMENT;
    const item = itemByRequirement.get(requirement.id);
    return {
      entryKey: entry.entryKey,
      kind: entry.kind,
      value: entry.value,
      current: item?.code === 'SATISFIED',
      requirementId: requirement.id,
    };
  });
  return {
    state,
    messageKey: GET_CONNECTED_GUIDE_STATE_MESSAGE_KEYS[state],
    presentable: state === 'CURRENT',
    entries,
    blockingRequirementIds: report.blockingRequirementIds,
  };
}

// ---------------------------------------------------------------------------
// 动作卡槽位填充（buildFirst72ActionCard 机制）
// ---------------------------------------------------------------------------

/**
 * 填充 P3-01 冻结的四张 GET_CONNECTED 模板。每张卡只有一个指定数据源，无组合、无回落：
 *   - first72.connect/sim-guide-text ← SCRIPT 条目（办卡话术 → COPY）；
 *   - first72.connect/operator-page ← providerHandoff.pageUrl（→ OPEN_URL 交接）；
 *   - first72.connect/ui-text ← OPERATOR_UI_TEXT 条目 + 用户语言（→ TRANSLATE 意图）；
 *   - MARK_COMPLETE 是 TEMPLATE 卡，创建即绑定。
 * 数据源缺失 → 该卡保持 PLACEHOLDER（显式列出槽位）；证据总是随卡携带（可为空数组），
 * 是否可当当前建议由证据新鲜度判定，不由本层假装。
 */
export function assembleGetConnectedCards(
  input: GetConnectedInput,
  now: Date,
): ParseResult<readonly First72BoundActionCard[]> {
  const script = input.guideEntries.find((entry) => entry.kind === 'SCRIPT');
  const uiText = input.guideEntries.find((entry) => entry.kind === 'OPERATOR_UI_TEXT');
  const pageUrl = input.providerHandoff?.pageUrl;

  const cards: First72BoundActionCard[] = [];
  for (const template of FIRST72_STEP_CARD_TEMPLATES.GET_CONNECTED) {
    let payload: unknown;
    if (template.payloadSource === 'IMPLEMENTATION') {
      switch (template.payloadSlotId) {
        case 'first72.connect/sim-guide-text':
          payload = script === undefined ? undefined : { kind: 'COPY', text: script.value };
          break;
        case 'first72.connect/operator-page':
          payload = pageUrl === undefined ? undefined : { kind: 'OPEN_URL', url: pageUrl };
          break;
        case 'first72.connect/ui-text':
          payload =
            uiText === undefined
              ? undefined
              : { kind: 'TRANSLATE', sourceText: uiText.value, targetLanguage: input.preferredLanguage };
          break;
        default:
          return parseFail(`${template.id}: 未知的 GET_CONNECTED 槽位 ${template.payloadSlotId ?? '<null>'}`);
      }
    }
    const built = buildFirst72ActionCard(template, {
      taskPackId: FIRST72_PACK_ID,
      now,
      ...(payload === undefined ? {} : { payload }),
      evidence: input.evidence,
    });
    if (!built.ok) return built;
    cards.push(built.value);
  }
  return { ok: true, value: cards };
}

// ---------------------------------------------------------------------------
// 完成判定（既有状态转移表 + SIM 就绪度门禁）
// ---------------------------------------------------------------------------

export const GET_CONNECTED_COMPLETION_BLOCK_CODES = [
  'SIM_STATE_UNKNOWN',
  'SIM_NOT_READY',
  'SIM_IN_PROGRESS',
  'SIM_BLOCKED',
  'MISSING_USER_CONFIRMATION',
  'ILLEGAL_TRANSITION',
] as const;

export type GetConnectedCompletionBlockCode = (typeof GET_CONNECTED_COMPLETION_BLOCK_CODES)[number];

/** 阻塞码 → 语言中性 messageKey（P4-03 词典负责文案）。 */
export const GET_CONNECTED_COMPLETION_BLOCK_MESSAGE_KEYS: Readonly<
  Record<GetConnectedCompletionBlockCode, string>
> = {
  SIM_STATE_UNKNOWN: 'first72.connect.completion.block.sim_state_unknown',
  SIM_NOT_READY: 'first72.connect.completion.block.sim_not_ready',
  SIM_IN_PROGRESS: 'first72.connect.completion.block.sim_in_progress',
  SIM_BLOCKED: 'first72.connect.completion.block.sim_blocked',
  MISSING_USER_CONFIRMATION: 'first72.connect.completion.block.missing_user_confirmation',
  ILLEGAL_TRANSITION: 'first72.connect.completion.block.illegal_transition',
};

export interface GetConnectedCompletion {
  readonly simState: ReadinessState;
  readonly userConfirmedComplete: boolean;
  /** 只有 SIM READY + 用户显式确认 + 转移表放行才为 true。 */
  readonly canComplete: boolean;
  readonly blockCode: GetConnectedCompletionBlockCode | null;
  readonly blockMessageKey: string | null;
  /** 置 DONE 的转移请求结果（走 task/state.ts 既有转移表）；未尝试时为 null。 */
  readonly transition: StepTransitionResult | null;
}

function blockedCompletion(
  simState: ReadinessState,
  userConfirmedComplete: boolean,
  blockCode: GetConnectedCompletionBlockCode,
): GetConnectedCompletion {
  return {
    simState,
    userConfirmedComplete,
    canComplete: false,
    blockCode,
    blockMessageKey: GET_CONNECTED_COMPLETION_BLOCK_MESSAGE_KEYS[blockCode],
    transition: null,
  };
}

/**
 * 完成判定（纯函数）：
 *   - SIM 就绪度 UNKNOWN → SIM_STATE_UNKNOWN（UNKNOWN 绝不当 READY，fail-closed）；
 *   - IN_PROGRESS / NOT_READY / BLOCKED → 各自的阻塞码（办理中先续办，未办先办，被阻先找人）；
 *   - READY 但无用户显式确认 → MISSING_USER_CONFIRMATION（上下文只能标记，不伪造 DONE）；
 *   - READY + 确认 → 交给既有转移表：放行即 DONE（幂等自转移 changed=false），
 *     表拒绝（如 BLOCKED → DONE）则 ILLEGAL_TRANSITION，本层不另立规则。
 */
export function resolveGetConnectedCompletion(input: {
  readonly stepState: TaskStepState;
  readonly simState: ReadinessState;
  readonly userConfirmedComplete: boolean;
}): GetConnectedCompletion {
  const { simState, userConfirmedComplete } = input;
  if (simState === 'UNKNOWN') return blockedCompletion(simState, userConfirmedComplete, 'SIM_STATE_UNKNOWN');
  if (simState === 'IN_PROGRESS') return blockedCompletion(simState, userConfirmedComplete, 'SIM_IN_PROGRESS');
  if (simState === 'NOT_READY') return blockedCompletion(simState, userConfirmedComplete, 'SIM_NOT_READY');
  if (simState === 'BLOCKED') return blockedCompletion(simState, userConfirmedComplete, 'SIM_BLOCKED');
  if (!userConfirmedComplete) {
    return blockedCompletion(simState, userConfirmedComplete, 'MISSING_USER_CONFIRMATION');
  }
  const transition = transitionStepState({ from: input.stepState, to: 'DONE' });
  if (transition.ok) {
    return {
      simState,
      userConfirmedComplete,
      canComplete: true,
      blockCode: null,
      blockMessageKey: null,
      transition,
    };
  }
  return {
    simState,
    userConfirmedComplete,
    canComplete: false,
    blockCode: 'ILLEGAL_TRANSITION',
    blockMessageKey: GET_CONNECTED_COMPLETION_BLOCK_MESSAGE_KEYS.ILLEGAL_TRANSITION,
    transition,
  };
}

/** 装配结果里的完成上下文：只回答「上下文是否具备完成条件」，不代替用户做转移。 */
export interface GetConnectedCompletionContext {
  readonly simState: ReadinessState;
  readonly readyToComplete: boolean;
  readonly blockCode: GetConnectedCompletionBlockCode | null;
  readonly blockMessageKey: string | null;
}

function completionContext(simState: ReadinessState): GetConnectedCompletionContext {
  const blockCode: GetConnectedCompletionBlockCode | null =
    simState === 'READY'
      ? null
      : simState === 'UNKNOWN'
        ? 'SIM_STATE_UNKNOWN'
        : simState === 'IN_PROGRESS'
          ? 'SIM_IN_PROGRESS'
          : simState === 'NOT_READY'
            ? 'SIM_NOT_READY'
            : 'SIM_BLOCKED';
  return {
    simState,
    readyToComplete: blockCode === null,
    blockCode,
    blockMessageKey: blockCode === null ? null : GET_CONNECTED_COMPLETION_BLOCK_MESSAGE_KEYS[blockCode],
  };
}

// ---------------------------------------------------------------------------
// 结果契约与步骤总装
// ---------------------------------------------------------------------------

export interface GetConnectedResult {
  readonly packId: string;
  readonly stepId: First72StepId;
  /** 既有 GET_CONNECTED 路由表的当前动作（guide grounding 由本地证据判定）。 */
  readonly routing: First72ConnectAction;
  readonly guide: GetConnectedGuideView;
  readonly cards: readonly First72BoundActionCard[];
  readonly providerHandoff: GetConnectedProviderHandoff | null;
  /** 复用 P3-01 的 GET_CONNECTED 主张判定（未知就绪度/账号自动化/凭据字段逐条拦截）。 */
  readonly claims: First72ClaimReportSet;
  readonly completion: GetConnectedCompletionContext;
}

/**
 * Get Connected 步骤总装（纯函数）：输入边界 → 路由 → 指南 → 卡片 → 主张 → 完成上下文。
 * 同一输入 + 同一 now 结果稳定；任何拒绝都带稳定 issue，不抛异常。
 */
export function assembleGetConnectedStep(
  input: unknown,
  options: { readonly now: Date },
): ParseResult<GetConnectedResult> {
  const parsed = parseGetConnectedInput(input);
  if (!parsed.ok) return parsed;
  const value = parsed.value;

  const routingFacts = first72ConnectRoutingFacts({
    simState: value.sim.state,
    guideEvidence: value.evidence,
    now: options.now,
  });
  const routingOutcome = FIRST72_CONNECT_ROUTING_TABLE.evaluate(routingFacts);
  // 表带兜底行，正常恒 matched；matched=false 属于定义错误，显式拒绝而不是猜一个动作。
  if (!routingOutcome.matched) {
    return parseFail(`GET_CONNECTED 路由表未命中（含兜底）：${routingOutcome.reason}`);
  }

  const cards = assembleGetConnectedCards(value, options.now);
  if (!cards.ok) return cards;

  const claims = evaluateFirst72Claims(
    FIRST72_CONNECT_CLAIMS,
    {
      facts: {
        simState: value.sim.state,
        requestedAccountAutomation: false,
        submitted: { guideEntries: value.guideEntries, providerHandoff: value.providerHandoff },
      },
      evidence: value.evidence,
    },
    options.now,
  );

  return {
    ok: true,
    value: {
      packId: FIRST72_PACK_ID,
      stepId: 'GET_CONNECTED',
      routing: routingOutcome.action,
      guide: assembleGetConnectedGuide({
        guideEntries: value.guideEntries,
        evidence: value.evidence,
        now: options.now,
      }),
      cards: cards.value,
      providerHandoff: value.providerHandoff,
      claims,
      completion: completionContext(value.sim.state),
    },
  };
}
