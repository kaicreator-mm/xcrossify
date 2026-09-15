/**
 * First72 初始动作卡（P3-01，HIGH）—— 用 P1-04 的动作原语组装，无 DSL。
 *
 * 定义阶段只冻结「每步一开始要给用户看哪些动作，以及每张卡依赖什么证据」，
 * 不冻结载荷内容：URL / 电话号码 / 指引文本 / 地名等都由 P3-02..06 从各自外部
 * 系统取得后填充（payloadSource = 'IMPLEMENTATION'）。
 *
 * 占位载荷与占位证据的结构必须合法（任务要求）：
 *   - 占位 URL 用 RFC 2606 保留域 .invalid，永不可解析；
 *   - 占位证据 observedAt = null → 新鲜度恒为 UNKNOWN，占位卡永远拿不到
 *     「可当作当前建议」的资格（fail-closed，绝非静默 mock 回落）；
 *   - 未填充的槽位在 First72BoundActionCard.unfilledSlots 里显式列出。
 *
 * 唯一不需要填充的是「标记完成」卡（payloadSource = 'TEMPLATE'）：它的载荷只依赖
 * 步骤 ID，属于定义本身，因此创建出来就是 BOUND。
 */

import {
  parseActionPayload,
  type ActionKind,
  type ActionPayload,
} from '../action-card/schema.js';
import { createActionCard, isActionCardUsableAsCurrent, type ActionCard } from '../action-card/card.js';
import type { EvidenceRef } from '../evidence/ref.js';
import type { EvidenceRequirement } from '../evidence/requirement.js';
import { type ParseResult, parseFail } from '../validators/schema.js';
import { prohibitedFieldIssues, scanProhibitedFields } from '../validators/sensitive.js';
import { FIRST72_STEP_IDS, first72Key, type First72PrerequisiteId, type First72StepId } from './ids.js';
import {
  FIRST72_CONNECT_GUIDE_REQUIREMENT,
  FIRST72_DESTINATION_PLACE_REQUIREMENT,
  FIRST72_DESTINATION_ROUTE_REQUIREMENT,
  FIRST72_MONEY_EXCHANGE_LOCATION_REQUIREMENT,
  FIRST72_MONEY_RATE_REQUIREMENT,
  FIRST72_COMMUNICATE_REFERENCE_REQUIREMENT,
  FIRST72_SITUATION_AREA_REQUIREMENT,
  FIRST72_SITUATION_EVENT_REQUIREMENT,
  first72EvidenceRequirement,
  first72PlaceholderLocationRef,
  first72PlaceholderText,
  first72PlaceholderUrl,
  placeholderEvidenceRef,
} from './evidence.js';

/** 载荷来源：TEMPLATE = 定义即最终值；IMPLEMENTATION = 由 P3-02..06 填充。 */
export type First72PayloadSource = 'TEMPLATE' | 'IMPLEMENTATION';

export interface First72ActionCardTemplate {
  readonly id: string;
  readonly stepId: First72StepId;
  /** 语言中性 UI key（P4-03 词典负责翻译）。 */
  readonly labelKey: string;
  /** 该卡使用的动作原语（填充载荷时必须与之一致，否则确定性拒绝）。 */
  readonly actionKind: ActionKind;
  readonly payloadSource: First72PayloadSource;
  /** 填充槽位 ID（payloadSource = 'TEMPLATE' 时为 null）。 */
  readonly payloadSlotId: string | null;
  /** 占位载荷：结构必须合法，且不得包含任何真实内容。 */
  readonly placeholderPayload: ActionPayload;
  /** 依赖的证据要求 ID（必须存在于本步的 evidenceRequirements 中）。 */
  readonly evidenceRequirementIds: readonly string[];
  /** 该前提已满足时，这张卡不再需要用户动作（只标记，不改变步骤状态）。 */
  readonly satisfiedWhen: First72PrerequisiteId | null;
}

function defineCard(template: First72ActionCardTemplate): First72ActionCardTemplate {
  return template;
}

/** 每步的「标记完成」卡：载荷只依赖步骤 ID，创建即绑定。 */
function markCompleteCard(stepId: First72StepId): First72ActionCardTemplate {
  return defineCard({
    id: first72Key(stepId, 'card.mark-complete'),
    stepId,
    labelKey: first72Key(stepId, 'action.mark_complete'),
    actionKind: 'MARK_COMPLETE',
    payloadSource: 'TEMPLATE',
    payloadSlotId: null,
    placeholderPayload: { kind: 'MARK_COMPLETE', stepId },
    evidenceRequirementIds: [],
    satisfiedWhen: null,
  });
}

// ---------------------------------------------------------------------------
// GET_CONNECTED
// ---------------------------------------------------------------------------

const CONNECT_CARDS: readonly First72ActionCardTemplate[] = [
  defineCard({
    id: first72Key('GET_CONNECTED', 'card.read-sim-guide'),
    stepId: 'GET_CONNECTED',
    labelKey: first72Key('GET_CONNECTED', 'action.read_sim_guide'),
    actionKind: 'COPY',
    payloadSource: 'IMPLEMENTATION',
    payloadSlotId: 'first72.connect/sim-guide-text',
    placeholderPayload: { kind: 'COPY', text: first72PlaceholderText('first72.connect/sim-guide-text') },
    evidenceRequirementIds: [FIRST72_CONNECT_GUIDE_REQUIREMENT.id],
    satisfiedWhen: null,
  }),
  defineCard({
    id: first72Key('GET_CONNECTED', 'card.open-operator-page'),
    stepId: 'GET_CONNECTED',
    labelKey: first72Key('GET_CONNECTED', 'action.open_operator_page'),
    actionKind: 'OPEN_URL',
    payloadSource: 'IMPLEMENTATION',
    payloadSlotId: 'first72.connect/operator-page',
    placeholderPayload: { kind: 'OPEN_URL', url: first72PlaceholderUrl('first72.connect/operator-page') },
    evidenceRequirementIds: [FIRST72_CONNECT_GUIDE_REQUIREMENT.id],
    // 已经具备可用的 SIM 时，「去办卡」不再需要用户动作。
    satisfiedWhen: 'SIM_READY',
  }),
  defineCard({
    id: first72Key('GET_CONNECTED', 'card.translate-ui-text'),
    stepId: 'GET_CONNECTED',
    labelKey: first72Key('GET_CONNECTED', 'action.translate_ui_text'),
    actionKind: 'TRANSLATE',
    payloadSource: 'IMPLEMENTATION',
    payloadSlotId: 'first72.connect/ui-text',
    placeholderPayload: {
      kind: 'TRANSLATE',
      sourceText: first72PlaceholderText('first72.connect/ui-text'),
      targetLanguage: 'en',
    },
    // 翻译本身是交接（YISHU 执行），不是本地事实主张，故不挂证据要求。
    evidenceRequirementIds: [],
    satisfiedWhen: null,
  }),
  markCompleteCard('GET_CONNECTED'),
];

// ---------------------------------------------------------------------------
// GET_TO_DESTINATION
// ---------------------------------------------------------------------------

const DESTINATION_CARDS: readonly First72ActionCardTemplate[] = [
  defineCard({
    id: first72Key('GET_TO_DESTINATION', 'card.open-map'),
    stepId: 'GET_TO_DESTINATION',
    labelKey: first72Key('GET_TO_DESTINATION', 'action.open_map'),
    actionKind: 'OPEN_MAP',
    payloadSource: 'IMPLEMENTATION',
    payloadSlotId: 'first72.destination/place',
    placeholderPayload: {
      kind: 'OPEN_MAP',
      location: first72PlaceholderLocationRef('first72.destination/place'),
    },
    evidenceRequirementIds: [FIRST72_DESTINATION_PLACE_REQUIREMENT.id, FIRST72_DESTINATION_ROUTE_REQUIREMENT.id],
    satisfiedWhen: null,
  }),
  defineCard({
    id: first72Key('GET_TO_DESTINATION', 'card.copy-local-address'),
    stepId: 'GET_TO_DESTINATION',
    labelKey: first72Key('GET_TO_DESTINATION', 'action.copy_local_address'),
    actionKind: 'COPY',
    payloadSource: 'IMPLEMENTATION',
    payloadSlotId: 'first72.destination/local-address-text',
    placeholderPayload: {
      kind: 'COPY',
      text: first72PlaceholderText('first72.destination/local-address-text'),
    },
    evidenceRequirementIds: [FIRST72_DESTINATION_PLACE_REQUIREMENT.id],
    satisfiedWhen: null,
  }),
  defineCard({
    id: first72Key('GET_TO_DESTINATION', 'card.translate-address'),
    stepId: 'GET_TO_DESTINATION',
    labelKey: first72Key('GET_TO_DESTINATION', 'action.translate_address'),
    actionKind: 'TRANSLATE',
    payloadSource: 'IMPLEMENTATION',
    payloadSlotId: 'first72.destination/address-text',
    placeholderPayload: {
      kind: 'TRANSLATE',
      sourceText: first72PlaceholderText('first72.destination/address-text'),
      targetLanguage: 'en',
    },
    evidenceRequirementIds: [FIRST72_DESTINATION_PLACE_REQUIREMENT.id],
    satisfiedWhen: null,
  }),
  markCompleteCard('GET_TO_DESTINATION'),
];

// ---------------------------------------------------------------------------
// MONEY
// ---------------------------------------------------------------------------

const MONEY_CARDS: readonly First72ActionCardTemplate[] = [
  defineCard({
    id: first72Key('MONEY', 'card.cash-guidance'),
    stepId: 'MONEY',
    labelKey: first72Key('MONEY', 'action.cash_guidance'),
    actionKind: 'COPY',
    payloadSource: 'IMPLEMENTATION',
    payloadSlotId: 'first72.money/cash-guidance-text',
    placeholderPayload: { kind: 'COPY', text: first72PlaceholderText('first72.money/cash-guidance-text') },
    evidenceRequirementIds: [],
    // 已经有可用现金时，「先准备现金」不再需要用户动作。
    satisfiedWhen: 'CASH_AVAILABLE',
  }),
  defineCard({
    id: first72Key('MONEY', 'card.exchange-location'),
    stepId: 'MONEY',
    labelKey: first72Key('MONEY', 'action.open_exchange_location'),
    actionKind: 'OPEN_MAP',
    payloadSource: 'IMPLEMENTATION',
    payloadSlotId: 'first72.money/exchange-location',
    placeholderPayload: {
      kind: 'OPEN_MAP',
      location: first72PlaceholderLocationRef('first72.money/exchange-location'),
    },
    evidenceRequirementIds: [FIRST72_MONEY_EXCHANGE_LOCATION_REQUIREMENT.id],
    satisfiedWhen: null,
  }),
  defineCard({
    id: first72Key('MONEY', 'card.current-rate'),
    stepId: 'MONEY',
    labelKey: first72Key('MONEY', 'action.show_current_rate'),
    actionKind: 'COPY',
    payloadSource: 'IMPLEMENTATION',
    payloadSlotId: 'first72.money/rate-text',
    placeholderPayload: { kind: 'COPY', text: first72PlaceholderText('first72.money/rate-text') },
    // 汇率必须新鲜：这条链接让缺证据/过期证据直接阻断该卡。
    evidenceRequirementIds: [FIRST72_MONEY_RATE_REQUIREMENT.id],
    satisfiedWhen: null,
  }),
  markCompleteCard('MONEY'),
];

// ---------------------------------------------------------------------------
// COMMUNICATE
// ---------------------------------------------------------------------------

const COMMUNICATE_CARDS: readonly First72ActionCardTemplate[] = [
  defineCard({
    id: first72Key('COMMUNICATE', 'card.translate-counterpart'),
    stepId: 'COMMUNICATE',
    labelKey: first72Key('COMMUNICATE', 'action.translate_counterpart'),
    actionKind: 'TRANSLATE',
    payloadSource: 'IMPLEMENTATION',
    payloadSlotId: 'first72.communicate/counterpart-text',
    placeholderPayload: {
      kind: 'TRANSLATE',
      sourceText: first72PlaceholderText('first72.communicate/counterpart-text'),
      targetLanguage: 'en',
    },
    evidenceRequirementIds: [],
    satisfiedWhen: null,
  }),
  defineCard({
    id: first72Key('COMMUNICATE', 'card.copy-protected-values'),
    stepId: 'COMMUNICATE',
    labelKey: first72Key('COMMUNICATE', 'action.copy_protected_values'),
    actionKind: 'COPY',
    payloadSource: 'IMPLEMENTATION',
    payloadSlotId: 'first72.communicate/protected-values-text',
    placeholderPayload: {
      kind: 'COPY',
      text: first72PlaceholderText('first72.communicate/protected-values-text'),
    },
    evidenceRequirementIds: [FIRST72_COMMUNICATE_REFERENCE_REQUIREMENT.id],
    satisfiedWhen: null,
  }),
  defineCard({
    id: first72Key('COMMUNICATE', 'card.ask-help'),
    stepId: 'COMMUNICATE',
    labelKey: first72Key('COMMUNICATE', 'action.ask_help'),
    actionKind: 'NEED_HELP',
    payloadSource: 'IMPLEMENTATION',
    payloadSlotId: 'first72.communicate/help-summary',
    placeholderPayload: {
      kind: 'NEED_HELP',
      summary: first72PlaceholderText('first72.communicate/help-summary'),
    },
    // 语言对不受支持或完整性核对失败时的人工出口（P3-05 Failure handling）。
    evidenceRequirementIds: [],
    satisfiedWhen: null,
  }),
  markCompleteCard('COMMUNICATE'),
];

// ---------------------------------------------------------------------------
// CURRENT_SITUATION
// ---------------------------------------------------------------------------

const SITUATION_CARDS: readonly First72ActionCardTemplate[] = [
  defineCard({
    id: first72Key('CURRENT_SITUATION', 'card.open-source'),
    stepId: 'CURRENT_SITUATION',
    labelKey: first72Key('CURRENT_SITUATION', 'action.open_source'),
    actionKind: 'OPEN_URL',
    payloadSource: 'IMPLEMENTATION',
    payloadSlotId: 'first72.situation/source-url',
    placeholderPayload: { kind: 'OPEN_URL', url: first72PlaceholderUrl('first72.situation/source-url') },
    evidenceRequirementIds: [
      FIRST72_SITUATION_EVENT_REQUIREMENT.id,
      FIRST72_SITUATION_AREA_REQUIREMENT.id,
    ],
    satisfiedWhen: null,
  }),
  defineCard({
    id: first72Key('CURRENT_SITUATION', 'card.translate-update'),
    stepId: 'CURRENT_SITUATION',
    labelKey: first72Key('CURRENT_SITUATION', 'action.translate_update'),
    actionKind: 'TRANSLATE',
    payloadSource: 'IMPLEMENTATION',
    payloadSlotId: 'first72.situation/update-text',
    placeholderPayload: {
      kind: 'TRANSLATE',
      sourceText: first72PlaceholderText('first72.situation/update-text'),
      targetLanguage: 'en',
    },
    evidenceRequirementIds: [FIRST72_SITUATION_EVENT_REQUIREMENT.id],
    satisfiedWhen: null,
  }),
  markCompleteCard('CURRENT_SITUATION'),
];

/** 每步的初始动作卡模板（顺序即展示优先级）。 */
export const FIRST72_STEP_CARD_TEMPLATES: Readonly<Record<First72StepId, readonly First72ActionCardTemplate[]>> = {
  GET_CONNECTED: CONNECT_CARDS,
  GET_TO_DESTINATION: DESTINATION_CARDS,
  MONEY: MONEY_CARDS,
  COMMUNICATE: COMMUNICATE_CARDS,
  CURRENT_SITUATION: SITUATION_CARDS,
};

export function first72StepCardTemplates(stepId: First72StepId): readonly First72ActionCardTemplate[] {
  return FIRST72_STEP_CARD_TEMPLATES[stepId];
}

export function allFirst72CardTemplates(): readonly First72ActionCardTemplate[] {
  return FIRST72_STEP_IDS.flatMap((stepId) => FIRST72_STEP_CARD_TEMPLATES[stepId]);
}

// ---------------------------------------------------------------------------
// 卡片装配
// ---------------------------------------------------------------------------

export interface First72BoundActionCard {
  readonly templateId: string;
  readonly stepId: First72StepId;
  readonly card: ActionCard;
  /** BOUND = 载荷与证据都已填充；PLACEHOLDER = 仍是定义阶段的占位。 */
  readonly status: 'BOUND' | 'PLACEHOLDER';
  /** 未填充的槽位（payload / evidence:<requirementId>），PLACEHOLDER 时非空。 */
  readonly unfilledSlots: readonly string[];
}

export interface First72ActionCardInput {
  readonly taskPackId: string;
  readonly now: Date;
  /** 实现方填充的载荷（省略 = 使用模板占位载荷）。 */
  readonly payload?: unknown;
  /** 实现方取得的证据引用（省略 = 为该卡每条证据要求生成占位引用）。 */
  readonly evidence?: readonly EvidenceRef[];
}

/**
 * 装配一张卡片：载荷与证据都走运行时校验，占位与否显式记录。
 * 填充载荷的原语类型必须与模板声明一致（不一致是接线错误，确定性拒绝）。
 */
export function buildFirst72ActionCard(
  template: First72ActionCardTemplate,
  input: First72ActionCardInput,
): ParseResult<First72BoundActionCard> {
  const payloadProvided = input.payload !== undefined;
  // 实现方（P3-02..06）填充的载荷/证据是边界输入：隐私红线字段必须拒绝而非
  // 剥除 —— schema 解析会静默剥掉未声明键，所以扫描必须先于 parseActionPayload。
  if (payloadProvided) {
    const payloadIssues = prohibitedFieldIssues(scanProhibitedFields(input.payload));
    if (payloadIssues.length > 0) {
      return parseFail(...payloadIssues.map((issue) => `${template.id}: ${issue}`));
    }
  }
  if (input.evidence !== undefined) {
    const evidenceIssues = prohibitedFieldIssues(scanProhibitedFields(input.evidence));
    if (evidenceIssues.length > 0) {
      return parseFail(...evidenceIssues.map((issue) => `${template.id}: ${issue}`));
    }
  }
  const parsedPayload = parseActionPayload(payloadProvided ? input.payload : template.placeholderPayload);
  if (!parsedPayload.ok) {
    return parseFail(...parsedPayload.issues.map((issue) => `${template.id}: 动作载荷不合法：${issue}`));
  }
  if (parsedPayload.value.kind !== template.actionKind) {
    return parseFail(
      `${template.id}: 动作载荷类型必须是 ${template.actionKind}，实际为 ${parsedPayload.value.kind}`,
    );
  }
  if (parsedPayload.value.kind === 'MARK_COMPLETE' && parsedPayload.value.stepId !== template.stepId) {
    return parseFail(
      `${template.id}: MARK_COMPLETE 载荷的 stepId=${parsedPayload.value.stepId} 与卡片所属步骤 ${template.stepId} 不一致`,
    );
  }

  const requirements: EvidenceRequirement[] = [];
  for (const requirementId of template.evidenceRequirementIds) {
    const requirement = first72EvidenceRequirement(template.stepId, requirementId);
    if (requirement === undefined) {
      return parseFail(`${template.id}: 引用了本步不存在的证据要求 ${requirementId}`);
    }
    requirements.push(requirement);
  }

  const unfilledSlots: string[] = [];
  if (template.payloadSource === 'IMPLEMENTATION' && !payloadProvided) {
    unfilledSlots.push(template.payloadSlotId ?? 'payload');
  }
  const evidenceProvided = input.evidence !== undefined;
  if (!evidenceProvided) {
    for (const requirement of requirements) unfilledSlots.push(`evidence:${requirement.id}`);
  }
  const evidence = evidenceProvided ? input.evidence : requirements.map(placeholderEvidenceRef);

  const created = createActionCard(
    {
      id: template.id,
      taskPackId: input.taskPackId,
      stepId: template.stepId,
      labelKey: template.labelKey,
      action: parsedPayload.value,
      evidence,
      requiresEvidence: requirements.some((requirement) => requirement.required),
      createdAt: input.now,
    },
    input.now,
  );
  if (!created.ok) {
    return parseFail(...created.issues.map((issue) => `${template.id}: ${issue}`));
  }

  return {
    ok: true,
    value: {
      templateId: template.id,
      stepId: template.stepId,
      card: created.value,
      status: unfilledSlots.length === 0 ? 'BOUND' : 'PLACEHOLDER',
      unfilledSlots,
    },
  };
}

/** 某步的全部初始卡（不填充任何槽位 → 除「标记完成」外都是 PLACEHOLDER）。 */
export function first72StepInitialCards(
  stepId: First72StepId,
  input: { readonly taskPackId: string; readonly now: Date },
): ParseResult<readonly First72BoundActionCard[]> {
  const cards: First72BoundActionCard[] = [];
  for (const template of FIRST72_STEP_CARD_TEMPLATES[stepId]) {
    const built = buildFirst72ActionCard(template, input);
    if (!built.ok) return built;
    cards.push(built.value);
  }
  return { ok: true, value: cards };
}

/**
 * 卡片能否作为「当前建议」呈现：既要已填充，也要证据新鲜度允许
 * （占位卡永远不能；缺证据/陈旧/时间不明同样不能）。
 */
export function first72CardIsPresentableAsCurrent(bound: First72BoundActionCard, now: Date): boolean {
  return bound.status === 'BOUND' && isActionCardUsableAsCurrent(bound.card, now);
}
