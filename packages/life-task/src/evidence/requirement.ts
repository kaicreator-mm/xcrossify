/**
 * 证据要求（EvidenceRequirement）— 步骤/主张声明「我需要什么样的证据」（P1-05）。
 *
 * 这是声明，不是规则引擎：没有表达式语言、没有 DSL、没有插件。
 * 校验只要「布尔 + 理由」，判定全部是确定性纯函数。
 *
 * 判定语义（fail-closed）：
 *   每个要求在该类型的证据里挑第一条可当当前值（FRESH/EVERGREEN）的满足；
 *   没有候选 → MISSING；有候选但全陈旧 → STALE；观测时刻不明 → UNKNOWN_FRESHNESS。
 *   required=false 的缺失不阻断，但会在报告里显式标出，由 UI 提示而非静默。
 */

import type { EvidenceRef, EvidenceKind } from './ref.js';
import { EVIDENCE_KIND_SCHEMA } from './ref.js';
import { assessEvidenceFreshness, type FreshnessStatus } from './freshness.js';
import { type Infer, sBoolean, sInt, sNullable, sObject, sString } from '../validators/schema.js';

export const EVIDENCE_REQUIREMENT_SCHEMA = sObject({
  id: sString({ maxLength: 128 }),
  kind: EVIDENCE_KIND_SCHEMA,
  /** true = 缺失即阻断该步骤；false = 仅提示。 */
  required: sBoolean(),
  /** 允许的最大观测龄（天）。null = 长期有效，只能靠 expiresAt 判定过期。 */
  maxAgeDays: sNullable(sInt({ min: 0, max: 3650 })),
  /** 人类可读的说明（运维/评审用，不是给用户看的文案 —— 用户文案走 labelKey）。 */
  description: sString({ maxLength: 500 }),
});

export type EvidenceRequirement = Infer<typeof EVIDENCE_REQUIREMENT_SCHEMA>;

export const EVIDENCE_ISSUE_CODES = [
  'SATISFIED',
  'MISSING',
  'STALE',
  'UNKNOWN_FRESHNESS',
] as const;

export type EvidenceIssueCode = (typeof EVIDENCE_ISSUE_CODES)[number];

export interface EvidenceCheckItem {
  readonly requirementId: string;
  readonly kind: EvidenceKind;
  readonly required: boolean;
  readonly code: EvidenceIssueCode;
  /** 命中的证据 ID（MISSING 时为 null）。 */
  readonly evidenceId: string | null;
  /** 命中证据的新鲜度（MISSING 时为 null）。 */
  readonly status: FreshnessStatus | null;
}

export interface EvidenceCheckReport {
  /** 所有 required 的要求都 SATISFIED 才为 true。 */
  readonly ok: boolean;
  readonly items: readonly EvidenceCheckItem[];
  /** 未满足的 required 要求 ID（按声明顺序）。 */
  readonly blockingRequirementIds: readonly string[];
  /** 缺失/陈旧/时间不明的要求 ID（含非必需项，供提示用）。 */
  readonly unsatisfiedRequirementIds: readonly string[];
}

function checkOne(
  requirement: EvidenceRequirement,
  refs: readonly EvidenceRef[],
  now: Date,
): EvidenceCheckItem {
  const candidates = refs.filter((ref) => ref.kind === requirement.kind);
  let best: { evidenceId: string; status: FreshnessStatus } | null = null;
  for (const candidate of candidates) {
    const assessment = assessEvidenceFreshness(candidate, now, requirement.maxAgeDays);
    if (assessment.status === 'FRESH' || assessment.status === 'EVERGREEN') {
      return {
        requirementId: requirement.id,
        kind: requirement.kind,
        required: requirement.required,
        code: 'SATISFIED',
        evidenceId: assessment.evidenceId,
        status: assessment.status,
      };
    }
    // 候选存在但不合格：记录最差状态用于理由（STALE 优先于 UNKNOWN）。
    if (best === null || assessment.status === 'STALE') {
      best = { evidenceId: assessment.evidenceId, status: assessment.status };
    }
  }
  if (best === null) {
    return {
      requirementId: requirement.id,
      kind: requirement.kind,
      required: requirement.required,
      code: 'MISSING',
      evidenceId: null,
      status: null,
    };
  }
  return {
    requirementId: requirement.id,
    kind: requirement.kind,
    required: requirement.required,
    code: best.status === 'STALE' ? 'STALE' : 'UNKNOWN_FRESHNESS',
    evidenceId: best.evidenceId,
    status: best.status,
  };
}

/** 逐条判定证据要求。纯函数，不抛异常。 */
export function checkEvidenceRequirements(
  requirements: readonly EvidenceRequirement[],
  refs: readonly EvidenceRef[],
  now: Date,
): EvidenceCheckReport {
  const items = requirements.map((requirement) => checkOne(requirement, refs, now));
  const blocking = items.filter((item) => item.required && item.code !== 'SATISFIED');
  return {
    ok: blocking.length === 0,
    items,
    blockingRequirementIds: blocking.map((item) => item.requirementId),
    unsatisfiedRequirementIds: items.filter((i) => i.code !== 'SATISFIED').map((i) => i.requirementId),
  };
}

/** 判定项 → 稳定的人类可读理由（写入 ValidationFailure.reason，禁止抛异常路径）。 */
export function evidenceIssueReason(item: EvidenceCheckItem): string {
  switch (item.code) {
    case 'SATISFIED':
      return `证据要求 ${item.requirementId} 已满足（${item.evidenceId ?? ''}/${item.status ?? ''}）`;
    case 'MISSING':
      return `缺少 ${item.kind} 证据（要求 ${item.requirementId}）`;
    case 'STALE':
      return `${item.kind} 证据 ${item.evidenceId ?? ''} 已超期，不得作为当前值（要求 ${item.requirementId}）`;
    case 'UNKNOWN_FRESHNESS':
      return `${item.kind} 证据 ${item.evidenceId ?? ''} 观测时刻不明，不得作为当前值（要求 ${item.requirementId}）`;
  }
}
