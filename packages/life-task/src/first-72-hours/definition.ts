/**
 * First72 定义聚合与巡检（P3-01，HIGH）。
 *
 * 把五步的定义收敛成一张**同构**的只读视图（步骤 → 顺序/key/前提/证据要求/主张/卡片/路由表），
 * 供任务包装配、计划推导、P4 API 与 P3-02..06 的接线共同消费；每一栏都直接引用
 * 各自模块里的同一批常量对象，不复制第二份定义（复制即漂移）。
 *
 * inspectFirst72Definition 是「结构即契约」的确定性巡检，专治 L3 点名的失败模式：
 *   - 语言字符串混入语义（labelKey / 静态载荷必须是语言中性 ASCII）；
 *   - 定义里塞进真实 URL 或真实内容（占位必须用保留域 .invalid）；
 *   - 卡片引用不存在的证据要求、空主张、步骤顺序错乱。
 * 它不抛异常：返回问题列表，由测试与启动期断言决定怎么用。
 */

import { parseActionPayload } from '../action-card/schema.js';
import type { EvidenceRequirement } from '../evidence/requirement.js';
import { FIRST72_STEP_IDS, first72StepOrder, first72StepTitleKey, type First72PrerequisiteId, type First72StepId } from './ids.js';
import {
  allFirst72CardTemplates,
  FIRST72_STEP_CARD_TEMPLATES,
  type First72ActionCardTemplate,
} from './action-cards.js';
import { FIRST72_STEP_CLAIM_VIEWS } from './checks.js';
import {
  FIRST72_PLACEHOLDER_HOST,
  FIRST72_STEP_EVIDENCE_REQUIREMENTS,
  allFirst72EvidenceRequirements,
  first72EvidenceRequirement,
} from './evidence.js';
import { FIRST72_STEP_PREREQUISITES } from './prerequisites.js';
import {
  FIRST72_COMMUNICATE_ROUTING_TABLE,
  FIRST72_CONNECT_ROUTING_TABLE,
  FIRST72_DESTINATION_ROUTING_TABLE,
  FIRST72_MONEY_ROUTING_TABLE,
  FIRST72_SITUATION_ROUTING_TABLE,
} from './routing.js';

/** 每步的路由表 ID（表本身在 routing.ts，按步骤直接引用，避免泛型异构）。 */
export const FIRST72_STEP_ROUTING_TABLE_IDS: Readonly<Record<First72StepId, string>> = {
  GET_CONNECTED: FIRST72_CONNECT_ROUTING_TABLE.id,
  GET_TO_DESTINATION: FIRST72_DESTINATION_ROUTING_TABLE.id,
  MONEY: FIRST72_MONEY_ROUTING_TABLE.id,
  COMMUNICATE: FIRST72_COMMUNICATE_ROUTING_TABLE.id,
  CURRENT_SITUATION: FIRST72_SITUATION_ROUTING_TABLE.id,
};

export interface First72StepDefinitionView {
  readonly stepId: First72StepId;
  readonly order: number;
  readonly titleKey: string;
  readonly prerequisites: readonly First72PrerequisiteId[];
  readonly evidenceRequirements: readonly EvidenceRequirement[];
  readonly claimIds: readonly string[];
  readonly cardTemplates: readonly First72ActionCardTemplate[];
  readonly routingTableId: string;
}

/** 五步定义的只读视图（唯一装配入口）。 */
export const FIRST72_STEP_DEFINITIONS: Readonly<Record<First72StepId, First72StepDefinitionView>> = {
  GET_CONNECTED: {
    stepId: 'GET_CONNECTED',
    order: first72StepOrder('GET_CONNECTED'),
    titleKey: first72StepTitleKey('GET_CONNECTED'),
    prerequisites: FIRST72_STEP_PREREQUISITES.GET_CONNECTED,
    evidenceRequirements: FIRST72_STEP_EVIDENCE_REQUIREMENTS.GET_CONNECTED,
    claimIds: FIRST72_STEP_CLAIM_VIEWS.GET_CONNECTED.map((claim) => claim.id),
    cardTemplates: FIRST72_STEP_CARD_TEMPLATES.GET_CONNECTED,
    routingTableId: FIRST72_STEP_ROUTING_TABLE_IDS.GET_CONNECTED,
  },
  GET_TO_DESTINATION: {
    stepId: 'GET_TO_DESTINATION',
    order: first72StepOrder('GET_TO_DESTINATION'),
    titleKey: first72StepTitleKey('GET_TO_DESTINATION'),
    prerequisites: FIRST72_STEP_PREREQUISITES.GET_TO_DESTINATION,
    evidenceRequirements: FIRST72_STEP_EVIDENCE_REQUIREMENTS.GET_TO_DESTINATION,
    claimIds: FIRST72_STEP_CLAIM_VIEWS.GET_TO_DESTINATION.map((claim) => claim.id),
    cardTemplates: FIRST72_STEP_CARD_TEMPLATES.GET_TO_DESTINATION,
    routingTableId: FIRST72_STEP_ROUTING_TABLE_IDS.GET_TO_DESTINATION,
  },
  MONEY: {
    stepId: 'MONEY',
    order: first72StepOrder('MONEY'),
    titleKey: first72StepTitleKey('MONEY'),
    prerequisites: FIRST72_STEP_PREREQUISITES.MONEY,
    evidenceRequirements: FIRST72_STEP_EVIDENCE_REQUIREMENTS.MONEY,
    claimIds: FIRST72_STEP_CLAIM_VIEWS.MONEY.map((claim) => claim.id),
    cardTemplates: FIRST72_STEP_CARD_TEMPLATES.MONEY,
    routingTableId: FIRST72_STEP_ROUTING_TABLE_IDS.MONEY,
  },
  COMMUNICATE: {
    stepId: 'COMMUNICATE',
    order: first72StepOrder('COMMUNICATE'),
    titleKey: first72StepTitleKey('COMMUNICATE'),
    prerequisites: FIRST72_STEP_PREREQUISITES.COMMUNICATE,
    evidenceRequirements: FIRST72_STEP_EVIDENCE_REQUIREMENTS.COMMUNICATE,
    claimIds: FIRST72_STEP_CLAIM_VIEWS.COMMUNICATE.map((claim) => claim.id),
    cardTemplates: FIRST72_STEP_CARD_TEMPLATES.COMMUNICATE,
    routingTableId: FIRST72_STEP_ROUTING_TABLE_IDS.COMMUNICATE,
  },
  CURRENT_SITUATION: {
    stepId: 'CURRENT_SITUATION',
    order: first72StepOrder('CURRENT_SITUATION'),
    titleKey: first72StepTitleKey('CURRENT_SITUATION'),
    prerequisites: FIRST72_STEP_PREREQUISITES.CURRENT_SITUATION,
    evidenceRequirements: FIRST72_STEP_EVIDENCE_REQUIREMENTS.CURRENT_SITUATION,
    claimIds: FIRST72_STEP_CLAIM_VIEWS.CURRENT_SITUATION.map((claim) => claim.id),
    cardTemplates: FIRST72_STEP_CARD_TEMPLATES.CURRENT_SITUATION,
    routingTableId: FIRST72_STEP_ROUTING_TABLE_IDS.CURRENT_SITUATION,
  },
};

/** 按定义顺序排列的五步视图（顺序即 FIRST72_STEP_IDS）。 */
export function first72StepDefinitions(): readonly First72StepDefinitionView[] {
  return FIRST72_STEP_IDS.map((stepId) => FIRST72_STEP_DEFINITIONS[stepId]);
}

export function first72StepDefinition(stepId: First72StepId): First72StepDefinitionView {
  return FIRST72_STEP_DEFINITIONS[stepId];
}

// ---------------------------------------------------------------------------
// 定义巡检
// ---------------------------------------------------------------------------

export const FIRST72_DEFINITION_ISSUE_CODES = [
  'ORDER_MISMATCH',
  'EMPTY_STEP_DEFINITION',
  'DUPLICATE_CARD_ID',
  'CARD_STEP_MISMATCH',
  'PAYLOAD_NOT_PARSABLE',
  'PAYLOAD_KIND_MISMATCH',
  'MARK_COMPLETE_STEP_MISMATCH',
  'NON_NEUTRAL_LABEL_KEY',
  'NON_NEUTRAL_STATIC_TEXT',
  'NON_PLACEHOLDER_URL',
  'TEMPLATE_CARD_WITH_EVIDENCE_REQUIREMENT',
  'IMPLEMENTATION_CARD_WITHOUT_SLOT',
  'UNKNOWN_EVIDENCE_REQUIREMENT',
  'CLAIM_REQUIREMENT_NOT_DECLARED',
  'DUPLICATE_EVIDENCE_REQUIREMENT_ID',
  'VACUOUS_CLAIM',
] as const;

export type First72DefinitionIssueCode = (typeof FIRST72_DEFINITION_ISSUE_CODES)[number];

export interface First72DefinitionIssue {
  readonly code: First72DefinitionIssueCode;
  /** 相关步骤 / 卡片 / 证据要求 ID。 */
  readonly refId: string;
  readonly reason: string;
}

/** 语言中性 key 的形态：first72.<slug>.<path>，只允许小写 ASCII 与 _ - . */
const NEUTRAL_KEY_RE = /^first72\.[a-z0-9_]+(\.[a-z0-9_-]+)+$/;

/** CJK 与全角标点：出现在 key 或静态载荷里即「语言字符串混入语义」。 */
const NON_NEUTRAL_TEXT_RE = /[\u2e80-\u9fff\u3000-\u303f\uff00-\uffef]/;

const ABSOLUTE_URL_RE = /^https?:\/\//i;

function collectStrings(value: unknown, out: string[] = []): readonly string[] {
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const element of value) collectStrings(element, out);
    return out;
  }
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) collectStrings(child, out);
  }
  return out;
}

function inspectCard(
  template: First72ActionCardTemplate,
  stepId: First72StepId,
  issues: First72DefinitionIssue[],
): void {
  if (template.stepId !== stepId) {
    issues.push({
      code: 'CARD_STEP_MISMATCH',
      refId: template.id,
      reason: `卡片 ${template.id} 的 stepId=${template.stepId} 与所在步骤 ${stepId} 不一致`,
    });
  }
  if (!NEUTRAL_KEY_RE.test(template.labelKey) || NON_NEUTRAL_TEXT_RE.test(template.labelKey)) {
    issues.push({
      code: 'NON_NEUTRAL_LABEL_KEY',
      refId: template.id,
      reason: `labelKey 必须是语言中性 key（first72.<slug>.<path>），实际为 ${JSON.stringify(template.labelKey)}`,
    });
  }

  const parsed = parseActionPayload(template.placeholderPayload);
  if (!parsed.ok) {
    issues.push({
      code: 'PAYLOAD_NOT_PARSABLE',
      refId: template.id,
      reason: `占位载荷结构不合法：${parsed.issues.join('；')}`,
    });
  } else if (parsed.value.kind !== template.actionKind) {
    issues.push({
      code: 'PAYLOAD_KIND_MISMATCH',
      refId: template.id,
      reason: `占位载荷类型 ${parsed.value.kind} 与声明的 actionKind=${template.actionKind} 不一致`,
    });
  }

  if (template.placeholderPayload.kind === 'MARK_COMPLETE' && template.placeholderPayload.stepId !== stepId) {
    issues.push({
      code: 'MARK_COMPLETE_STEP_MISMATCH',
      refId: template.id,
      reason: `MARK_COMPLETE 载荷的 stepId=${template.placeholderPayload.stepId} 与所在步骤 ${stepId} 不一致`,
    });
  }

  if (template.payloadSource === 'TEMPLATE' && template.evidenceRequirementIds.length > 0) {
    issues.push({
      code: 'TEMPLATE_CARD_WITH_EVIDENCE_REQUIREMENT',
      refId: template.id,
      reason: '定义即最终值的卡片不依赖证据要求（它不做任何事实主张）',
    });
  }
  if (template.payloadSource === 'IMPLEMENTATION' && template.payloadSlotId === null) {
    issues.push({
      code: 'IMPLEMENTATION_CARD_WITHOUT_SLOT',
      refId: template.id,
      reason: '待填充的卡片必须声明 payloadSlotId，否则实现方不知道该填哪个槽位',
    });
  }

  for (const requirementId of template.evidenceRequirementIds) {
    if (first72EvidenceRequirement(stepId, requirementId) === undefined) {
      issues.push({
        code: 'UNKNOWN_EVIDENCE_REQUIREMENT',
        refId: template.id,
        reason: `卡片引用了步骤 ${stepId} 未声明的证据要求：${requirementId}`,
      });
    }
  }

  for (const text of collectStrings(template.placeholderPayload)) {
    if (NON_NEUTRAL_TEXT_RE.test(text)) {
      issues.push({
        code: 'NON_NEUTRAL_STATIC_TEXT',
        refId: template.id,
        reason: `定义内的载荷不得包含自然语言文案（应留给实现方或 P4-03 词典）：${JSON.stringify(text)}`,
      });
    }
    if (ABSOLUTE_URL_RE.test(text) && !text.includes(FIRST72_PLACEHOLDER_HOST)) {
      issues.push({
        code: 'NON_PLACEHOLDER_URL',
        refId: template.id,
        reason: `定义内不得出现真实 URL（占位必须使用保留域 ${FIRST72_PLACEHOLDER_HOST}）：${JSON.stringify(text)}`,
      });
    }
  }
}

/** 确定性巡检整个 First72 定义，返回全部问题（不短路、不抛异常）。 */
export function inspectFirst72Definition(): readonly First72DefinitionIssue[] {
  const issues: First72DefinitionIssue[] = [];

  FIRST72_STEP_IDS.forEach((stepId, index) => {
    const definition = FIRST72_STEP_DEFINITIONS[stepId];
    if (definition.order !== index + 1 || definition.stepId !== stepId) {
      issues.push({
        code: 'ORDER_MISMATCH',
        refId: stepId,
        reason: `步骤 ${stepId} 的 order=${definition.order} 与词表第 ${index + 1} 位不一致`,
      });
    }
    if (definition.cardTemplates.length === 0 || definition.claimIds.length === 0) {
      issues.push({
        code: 'EMPTY_STEP_DEFINITION',
        refId: stepId,
        reason: `步骤 ${stepId} 必须至少有一张初始动作卡与一条主张`,
      });
    }
    for (const template of definition.cardTemplates) inspectCard(template, stepId, issues);

    for (const claim of FIRST72_STEP_CLAIM_VIEWS[stepId]) {
      if (claim.constraintIds.length === 0 && claim.evidenceRequirementIds.length === 0) {
        issues.push({
          code: 'VACUOUS_CLAIM',
          refId: claim.id,
          reason: `主张 ${claim.id} 既无约束也无证据要求：它永远不会失败，也就没有意义`,
        });
      }
      for (const requirementId of claim.evidenceRequirementIds) {
        if (first72EvidenceRequirement(stepId, requirementId) === undefined) {
          issues.push({
            code: 'CLAIM_REQUIREMENT_NOT_DECLARED',
            refId: claim.id,
            reason: `主张引用了步骤 ${stepId} 未声明的证据要求：${requirementId}`,
          });
        }
      }
    }
  });

  const seenCardIds = new Set<string>();
  for (const template of allFirst72CardTemplates()) {
    if (seenCardIds.has(template.id)) {
      issues.push({ code: 'DUPLICATE_CARD_ID', refId: template.id, reason: `卡片 ID 重复：${template.id}` });
    }
    seenCardIds.add(template.id);
  }

  const seenRequirementIds = new Set<string>();
  for (const requirement of allFirst72EvidenceRequirements()) {
    if (seenRequirementIds.has(requirement.id)) {
      issues.push({
        code: 'DUPLICATE_EVIDENCE_REQUIREMENT_ID',
        refId: requirement.id,
        reason: `证据要求 ID 重复：${requirement.id}`,
      });
    }
    seenRequirementIds.add(requirement.id);
  }

  return issues;
}
