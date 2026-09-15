/**
 * ActionCard — 任务步骤向用户交付的动作（P1-04）。
 *
 * 卡片 = 语言中性载荷 + 证据引用 + 派生警告。
 *   - 证据新鲜度不落库：新鲜度是 now 的函数，存下来的新鲜度必然会说谎，
 *     因此只在评估时刻用 assessActionCardFreshness 计算（派生，不是字段）；
 *   - warnings 在创建时派生（陈旧/时间不明/缺必需证据/不安全 URL/需外部执行），
 *     每条只有 code + severity + 语言中性 messageKey，没有面向用户的文案。
 */

import { summarizeEvidenceFreshness, type FreshnessSummary } from '../evidence/freshness.js';
import { type ParseResult, parseFail } from '../validators/schema.js';
import { prohibitedFieldIssues, scanProhibitedFields } from '../validators/sensitive.js';
import {
  ACTION_CARD_DRAFT_SCHEMA,
  type ActionCardDraft,
  type ActionKind,
  hasInsecureUrl,
  requiresExternalExecution,
} from './schema.js';

export const ACTION_WARNING_CODES = [
  'EVIDENCE_MISSING',
  'EVIDENCE_STALE',
  'EVIDENCE_UNKNOWN_FRESHNESS',
  'INSECURE_URL',
  'EXTERNAL_EXECUTION_REQUIRED',
] as const;

export type ActionWarningCode = (typeof ACTION_WARNING_CODES)[number];

export type ActionWarningSeverity = 'INFO' | 'CAUTION' | 'CRITICAL';

/** 警告码 → 语言中性 message key（P4-03 的 zh-CN / en 词典负责出文案）。 */
export const ACTION_WARNING_MESSAGE_KEYS: Readonly<Record<ActionWarningCode, string>> = {
  EVIDENCE_MISSING: 'action.warning.evidence_missing',
  EVIDENCE_STALE: 'action.warning.evidence_stale',
  EVIDENCE_UNKNOWN_FRESHNESS: 'action.warning.evidence_unknown_freshness',
  INSECURE_URL: 'action.warning.insecure_url',
  EXTERNAL_EXECUTION_REQUIRED: 'action.warning.external_execution_required',
};

export const ACTION_WARNING_SEVERITIES: Readonly<Record<ActionWarningCode, ActionWarningSeverity>> = {
  EVIDENCE_MISSING: 'CRITICAL',
  EVIDENCE_STALE: 'CAUTION',
  EVIDENCE_UNKNOWN_FRESHNESS: 'CAUTION',
  INSECURE_URL: 'CAUTION',
  EXTERNAL_EXECUTION_REQUIRED: 'INFO',
};

export interface ActionCardWarning {
  readonly code: ActionWarningCode;
  readonly severity: ActionWarningSeverity;
  readonly messageKey: string;
  /** 机器可读补充（证据 ID / 协议名等），不是面向用户的文案。 */
  readonly detail?: string;
}

export interface ActionCard extends ActionCardDraft {
  readonly warnings: readonly ActionCardWarning[];
}

function warning(code: ActionWarningCode, detail?: string): ActionCardWarning {
  return {
    code,
    severity: ACTION_WARNING_SEVERITIES[code],
    messageKey: ACTION_WARNING_MESSAGE_KEYS[code],
    ...(detail === undefined ? {} : { detail }),
  };
}

/** 解析卡片输入（持久化 / HTTP 边界）：隐私红线拒绝 → 结构校验。 */
export function parseActionCardDraft(input: unknown): ParseResult<ActionCardDraft> {
  const issues = prohibitedFieldIssues(scanProhibitedFields(input));
  if (issues.length > 0) return parseFail(...issues);
  return ACTION_CARD_DRAFT_SCHEMA.parse(input);
}

/**
 * 卡片在给定时刻的证据新鲜度（含每一条的判定明细）。
 * 卡片没有证据要求时按「未声明过期时间视为长期有效」处理。
 */
export function assessActionCardFreshness(card: ActionCardDraft, now: Date): FreshnessSummary {
  return summarizeEvidenceFreshness(card.evidence, now, null);
}

/** 派生警告：完全由载荷 + 证据 + now 决定，调用方无法注入或抑制。 */
export function deriveActionCardWarnings(card: ActionCardDraft, now: Date): readonly ActionCardWarning[] {
  const warnings: ActionCardWarning[] = [];
  const freshness = assessActionCardFreshness(card, now);

  if (card.requiresEvidence && card.evidence.length === 0) {
    warnings.push(warning('EVIDENCE_MISSING'));
  }
  for (const evidenceId of freshness.staleEvidenceIds) {
    warnings.push(warning('EVIDENCE_STALE', evidenceId));
  }
  for (const evidenceId of freshness.unknownEvidenceIds) {
    warnings.push(warning('EVIDENCE_UNKNOWN_FRESHNESS', evidenceId));
  }
  if (hasInsecureUrl(card.action)) {
    warnings.push(warning('INSECURE_URL', 'http:'));
  }
  if (requiresExternalExecution(card.action.kind)) {
    warnings.push(warning('EXTERNAL_EXECUTION_REQUIRED', card.action.kind));
  }
  return warnings;
}

/**
 * 创建卡片（唯一入口）：校验 → 派生警告。
 * 同一输入 + 同一 now 永远得到同一结果（确定性）。
 */
export function createActionCard(input: unknown, now: Date): ParseResult<ActionCard> {
  const draft = parseActionCardDraft(input);
  if (!draft.ok) return draft;
  return { ok: true, value: { ...draft.value, warnings: deriveActionCardWarnings(draft.value, now) } };
}

/** 卡片是否可当作「当前建议」呈现（无 CRITICAL 警告且新鲜度可当前用）。 */
export function isActionCardUsableAsCurrent(card: ActionCard, now: Date): boolean {
  if (card.warnings.some((item) => item.severity === 'CRITICAL')) return false;
  const freshness = assessActionCardFreshness(card, now);
  return freshness.status === 'FRESH' || freshness.status === 'EVERGREEN';
}

/** 该卡片属于哪个动作原语（便于 UI 分组；不做行为分支）。 */
export function actionCardKind(card: ActionCard): ActionKind {
  return card.action.kind;
}
