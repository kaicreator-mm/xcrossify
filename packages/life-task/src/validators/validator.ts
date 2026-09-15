/**
 * Validator — Constraint + EvidenceRequirement 的组合校验（P1-05）。
 *
 * 契约：永远返回报告（布尔 + 理由），永远不抛异常。
 *   - 约束失败        → CONSTRAINT_FAILED
 *   - 必需证据缺失    → EVIDENCE_MISSING
 *   - 必需证据陈旧    → EVIDENCE_STALE
 *   - 必需证据时间不明 → EVIDENCE_UNKNOWN_FRESHNESS
 *   - 输入本身不合法  → INVALID_INPUT（evidence 逐条按运行时 schema 校验）
 *
 * 本地判定不可被绕过：provider/LLM 自报的「已核实/最新」不进入本层输入，
 * 判定只吃本地 facts 与本地证据引用（P2/P4 的 proposal 也必须先变成这两样）。
 */

import { evaluateConstraints, type Constraint, type ConstraintFailure } from '../constraints/constraint.js';
import { EVIDENCE_REF_SCHEMA, type EvidenceRef } from '../evidence/ref.js';
import {
  checkEvidenceRequirements,
  evidenceIssueReason,
  type EvidenceRequirement,
} from '../evidence/requirement.js';

export const VALIDATION_FAILURE_CODES = [
  'CONSTRAINT_FAILED',
  'EVIDENCE_MISSING',
  'EVIDENCE_STALE',
  'EVIDENCE_UNKNOWN_FRESHNESS',
  'INVALID_INPUT',
] as const;

export type ValidationFailureCode = (typeof VALIDATION_FAILURE_CODES)[number];

export interface ValidationFailure {
  readonly code: ValidationFailureCode;
  /** 出问题的约束 ID / 证据要求 ID（INVALID_INPUT 时为字段路径）。 */
  readonly refId: string;
  /** 确定性理由（由代码生成，不是模型文本）。 */
  readonly reason: string;
}

export interface ValidationReport {
  readonly ok: boolean;
  readonly failures: readonly ValidationFailure[];
}

export interface ValidatorInput<TFacts> {
  readonly facts: TFacts;
  readonly evidence: readonly EvidenceRef[];
}

export interface Validator<TFacts> {
  readonly id: string;
  readonly description: string;
  readonly constraints: readonly Constraint<TFacts>[];
  readonly evidenceRequirements: readonly EvidenceRequirement[];
  validate(input: ValidatorInput<TFacts>, now: Date): ValidationReport;
}

export interface ValidatorSpec<TFacts> {
  readonly id: string;
  readonly description: string;
  readonly constraints?: readonly Constraint<TFacts>[];
  readonly evidenceRequirements?: readonly EvidenceRequirement[];
}

function constraintFailures(failures: readonly ConstraintFailure[]): readonly ValidationFailure[] {
  return failures.map((failure) => ({
    code: 'CONSTRAINT_FAILED' as const,
    refId: failure.constraintId,
    reason: failure.reason,
  }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 证据逐条运行时校验：边界外的脏数据不能被当作已验证证据使用。 */
function parseEvidenceInput(input: unknown): { ok: true; value: EvidenceRef[] } | { ok: false; reason: string } {
  if (!Array.isArray(input)) return { ok: false, reason: 'evidence: 必须是数组' };
  const out: EvidenceRef[] = [];
  for (const [index, element] of input.entries()) {
    const parsed = EVIDENCE_REF_SCHEMA.parse(element);
    if (!parsed.ok) return { ok: false, reason: `evidence[${index}]: ${parsed.issues.join('；')}` };
    out.push(parsed.value);
  }
  return { ok: true, value: out };
}

export function defineValidator<TFacts>(spec: ValidatorSpec<TFacts>): Validator<TFacts> {
  const constraints = spec.constraints ?? [];
  const evidenceRequirements = spec.evidenceRequirements ?? [];
  return {
    id: spec.id,
    description: spec.description,
    constraints,
    evidenceRequirements,
    validate(input, now) {
      if (!isRecord(input) || !('facts' in input)) {
        return { ok: false, failures: [{ code: 'INVALID_INPUT', refId: 'input', reason: '输入必须是 { facts, evidence } 对象' }] };
      }
      const evidence = parseEvidenceInput(input.evidence);
      if (!evidence.ok) {
        return { ok: false, failures: [{ code: 'INVALID_INPUT', refId: 'evidence', reason: evidence.reason }] };
      }
      const failures: ValidationFailure[] = [...constraintFailures(evaluateConstraints(constraints, input.facts))];
      const evidenceReport = checkEvidenceRequirements(evidenceRequirements, evidence.value, now);
      for (const item of evidenceReport.items) {
        if (!item.required || item.code === 'SATISFIED') continue;
        failures.push({
          code:
            item.code === 'MISSING'
              ? 'EVIDENCE_MISSING'
              : item.code === 'STALE'
                ? 'EVIDENCE_STALE'
                : 'EVIDENCE_UNKNOWN_FRESHNESS',
          refId: item.requirementId,
          reason: evidenceIssueReason(item),
        });
      }
      return { ok: failures.length === 0, failures };
    },
  };
}
