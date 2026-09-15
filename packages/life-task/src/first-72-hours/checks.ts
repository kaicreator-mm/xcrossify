/**
 * First72 每步的主张与约束（P3-01，HIGH）—— 只用 P1-05 的既有原语组装。
 *
 * 「主张（claim）」= 该步骤要向用户说出的一句话 + 它需要的证据要求 + 它必须满足的约束。
 * 拆到主张粒度而不是「整步一个校验」，是为了避免 L3 点名的失败模式：
 * 缺一个可选证据就把整步（甚至整包）判死。判定入口是纯函数，
 * 呈现方规则只有一条：某条主张的判定不通过，就不得呈现这条主张。
 *
 * 事实（facts）由实现方（P3-02..06）从其输入 schema 产出后传入；
 * 本层只做确定性判定，不吃 provider/LLM 自报的「已核实/最新」。
 */

import { PAYMENT_METHOD_KINDS, type PaymentMethodKind, type ReadinessState } from '../context/user-context.js';
import { SUPPORTED_LANGUAGE_SCHEMA } from '../context/language.js';
import type { LocationRef } from '../context/location-ref.js';
import { CONSTRAINT_PASS, constraintFailure, predicateConstraint, type Constraint } from '../constraints/constraint.js';
import type { EvidenceRequirement } from '../evidence/requirement.js';
import { prohibitedFieldIssues, scanProhibitedFields } from '../validators/sensitive.js';
import {
  defineValidator,
  type ValidationFailure,
  type ValidationReport,
  type ValidatorInput,
} from '../validators/validator.js';
import {
  FIRST72_DESTINATION_RESOLUTIONS,
  isSameLocationRef,
  type First72CommunicateScenario,
  type First72DestinationResolution,
  type First72StepId,
} from './ids.js';
import {
  FIRST72_CONNECT_GUIDE_REQUIREMENT,
  FIRST72_CONNECT_REGISTRATION_REQUIREMENT,
  FIRST72_DESTINATION_PLACE_REQUIREMENT,
  FIRST72_DESTINATION_ROUTE_REQUIREMENT,
  FIRST72_MONEY_PAYMENT_REQUIREMENT,
  FIRST72_MONEY_RATE_REQUIREMENT,
  FIRST72_SITUATION_AREA_REQUIREMENT,
  FIRST72_SITUATION_EVENT_REQUIREMENT,
} from './evidence.js';

// ---------------------------------------------------------------------------
// 主张契约
// ---------------------------------------------------------------------------

export interface First72Claim<TFacts> {
  readonly id: string;
  readonly description: string;
  readonly evidenceRequirements: readonly EvidenceRequirement[];
  readonly constraints: readonly Constraint<TFacts>[];
  /** 运行时判定入口（内部由 defineValidator 组装，规则只有一处）。 */
  readonly validate: (input: ValidatorInput<TFacts>, now: Date) => ValidationReport;
}

export interface First72ClaimSpec<TFacts> {
  readonly id: string;
  readonly description: string;
  readonly evidenceRequirements?: readonly EvidenceRequirement[];
  readonly constraints?: readonly Constraint<TFacts>[];
}

export function defineFirst72Claim<TFacts>(spec: First72ClaimSpec<TFacts>): First72Claim<TFacts> {
  const evidenceRequirements = spec.evidenceRequirements ?? [];
  const constraints = spec.constraints ?? [];
  const validator = defineValidator<TFacts>({
    id: spec.id,
    description: spec.description,
    constraints,
    evidenceRequirements,
  });
  return {
    id: spec.id,
    description: spec.description,
    evidenceRequirements,
    constraints,
    validate: (input, now) => validator.validate(input, now),
  };
}

/** 主张的静态视图（定义巡检 / 测试用；不含 facts 泛型）。 */
export interface First72ClaimView {
  readonly id: string;
  readonly evidenceRequirementIds: readonly string[];
  readonly constraintIds: readonly string[];
}

export function first72ClaimView<TFacts>(claim: First72Claim<TFacts>): First72ClaimView {
  return {
    id: claim.id,
    evidenceRequirementIds: claim.evidenceRequirements.map((requirement) => requirement.id),
    constraintIds: claim.constraints.map((constraint) => constraint.id),
  };
}

export interface First72ClaimReport {
  readonly claimId: string;
  readonly ok: boolean;
  readonly failures: readonly ValidationFailure[];
}

export interface First72ClaimReportSet {
  /** 全部主张都通过才为 true（单条主张的判定见 claims）。 */
  readonly ok: boolean;
  readonly claims: readonly First72ClaimReport[];
  readonly failingClaimIds: readonly string[];
}

/** 逐主张判定（不短路：一次把问题说完，UI 才能一次列全）。 */
export function evaluateFirst72Claims<TFacts>(
  claims: readonly First72Claim<TFacts>[],
  input: ValidatorInput<TFacts>,
  now: Date,
): First72ClaimReportSet {
  const reports = claims.map((claim) => {
    const report = claim.validate(input, now);
    return { claimId: claim.id, ok: report.ok, failures: report.failures };
  });
  return {
    ok: reports.every((report) => report.ok),
    claims: reports,
    failingClaimIds: reports.filter((report) => !report.ok).map((report) => report.claimId),
  };
}

// ---------------------------------------------------------------------------
// 可复用的约束工厂（两处以上真实使用才抽出，AGENTS.md §4）
// ---------------------------------------------------------------------------

/**
 * 隐私红线字段约束：事实里将要呈现/落库的部分一旦命中敏感键名即失败。
 * 与 validators/sensitive.ts 同一条判定路径（拒绝而非剥除）。
 */
export function noProhibitedFieldsConstraint<TFacts>(spec: {
  readonly id: string;
  readonly description: string;
  readonly select: (facts: TFacts) => unknown;
}): Constraint<TFacts> {
  return {
    id: spec.id,
    description: spec.description,
    check: (facts) => {
      const issues = prohibitedFieldIssues(scanProhibitedFields(spec.select(facts)));
      return issues.length === 0 ? CONSTRAINT_PASS : constraintFailure(issues.join('；'));
    },
  };
}

/** 「上游请求平台代执行外部动作」时必须失败的约束（支付提交、账号代开等）。 */
export function noExternalExecutionConstraint<TFacts>(spec: {
  readonly id: string;
  readonly description: string;
  readonly select: (facts: TFacts) => boolean;
  readonly reason: string;
}): Constraint<TFacts> {
  return predicateConstraint<TFacts>({
    id: spec.id,
    description: spec.description,
    predicate: (facts) => !spec.select(facts),
    reason: spec.reason,
  });
}

// ---------------------------------------------------------------------------
// GET_CONNECTED
// ---------------------------------------------------------------------------

export interface First72ConnectFacts {
  /** 运营商就绪度，由实现方从 UserContext 原样透传（本层不重新推断）。 */
  readonly simState: ReadinessState;
  /** 上游是否要求平台代开/代登运营商账号（P3-02 明确不做）。 */
  readonly requestedAccountAutomation: boolean;
  /** 将要呈现/落库的字段（约束自行扫描敏感键名）。 */
  readonly submitted: unknown;
}

export const FIRST72_CONNECT_CLAIMS: readonly First72Claim<First72ConnectFacts>[] = [
  defineFirst72Claim<First72ConnectFacts>({
    id: 'first72.connect.guide-grounded',
    description: 'SIM/eSIM 指引必须由当前可用的运营商证据支撑，且带出处',
    evidenceRequirements: [FIRST72_CONNECT_GUIDE_REQUIREMENT, FIRST72_CONNECT_REGISTRATION_REQUIREMENT],
  }),
  defineFirst72Claim<First72ConnectFacts>({
    id: 'first72.connect.sim-state-known',
    description: '运营商就绪度未知时不得断言用户已具备通信条件',
    constraints: [
      predicateConstraint<First72ConnectFacts>({
        id: 'first72.connect.sim-state-known.require-known',
        description: 'SIM 就绪度必须已知',
        predicate: (facts) => facts.simState !== 'UNKNOWN',
        reason: '运营商就绪度未知（sim state = UNKNOWN）：只能提示去确认，不得断言已具备通信条件',
      }),
    ],
  }),
  defineFirst72Claim<First72ConnectFacts>({
    id: 'first72.connect.no-account-automation',
    description: '平台不代开/代登运营商账号，也不存任何账号凭据',
    constraints: [
      noExternalExecutionConstraint<First72ConnectFacts>({
        id: 'first72.connect.no-account-automation.no-execution',
        description: '不做账号代开或代登',
        select: (facts) => facts.requestedAccountAutomation,
        reason: '平台不代理运营商账号开通/登录（P3-02 Do not）；只做指引、翻译与交接',
      }),
      noProhibitedFieldsConstraint<First72ConnectFacts>({
        id: 'first72.connect.no-account-automation.no-prohibited-fields',
        description: '不接受账号凭据类字段',
        select: (facts) => facts.submitted,
      }),
    ],
  }),
];

// ---------------------------------------------------------------------------
// GET_TO_DESTINATION
// ---------------------------------------------------------------------------

export interface First72DestinationFacts {
  /** City Location 适配器归一化后的解析结果（P3-03 映射；本层只做门禁与路由）。 */
  readonly resolution: First72DestinationResolution;
  /** 将要呈现/落库的字段（地址详情里不得夹带证件/凭据字段）。 */
  readonly submitted: unknown;
}

export const FIRST72_DESTINATION_CLAIMS: readonly First72Claim<First72DestinationFacts>[] = [
  defineFirst72Claim<First72DestinationFacts>({
    id: 'first72.destination.addressable',
    description: '目的地必须是可寻址地点（权威地址/POI），且路线状况证据若呈现必须新鲜',
    evidenceRequirements: [FIRST72_DESTINATION_PLACE_REQUIREMENT, FIRST72_DESTINATION_ROUTE_REQUIREMENT],
  }),
  defineFirst72Claim<First72DestinationFacts>({
    id: 'first72.destination.single-candidate',
    description: '候选不唯一时不得自动选中一个（消歧交给用户）',
    constraints: [
      predicateConstraint<First72DestinationFacts>({
        id: 'first72.destination.single-candidate.require-exact-one',
        description: '解析结果必须唯一命中',
        predicate: (facts) => facts.resolution === 'EXACT_ONE',
        reason: (facts) =>
          `目的地解析结果为 ${facts.resolution}（合法取值：${FIRST72_DESTINATION_RESOLUTIONS.join(' | ')}）：` +
          '不得自动选中一个候选，必须先让用户确认或补全信息',
      }),
    ],
  }),
  defineFirst72Claim<First72DestinationFacts>({
    id: 'first72.destination.no-prohibited-fields',
    description: '目的地详情不得夹带证件/支付类字段（如酒店入住材料）',
    constraints: [
      noProhibitedFieldsConstraint<First72DestinationFacts>({
        id: 'first72.destination.no-prohibited-fields.scan',
        description: '拒绝证件/凭据类字段',
        select: (facts) => facts.submitted,
      }),
    ],
  }),
];

// ---------------------------------------------------------------------------
// MONEY
// ---------------------------------------------------------------------------

export interface First72MoneyFacts {
  /** 将要呈现/落库的字段（禁止出现支付凭据类字段）。 */
  readonly submitted: unknown;
  /** 上游是否请求平台执行支付提交（P3-04 明确禁止）。 */
  readonly requestedPaymentExecution: boolean;
  /** 支付就绪度，由实现方从 UserContext 原样透传。 */
  readonly paymentState: ReadinessState;
  readonly availableMethods: readonly PaymentMethodKind[];
}

export const FIRST72_MONEY_CLAIMS: readonly First72Claim<First72MoneyFacts>[] = [
  defineFirst72Claim<First72MoneyFacts>({
    id: 'first72.money.no-payment-or-credentials',
    description: '平台不提交支付、不代持支付凭据（卡号/CVV/网银/OTP 一律拒绝）',
    constraints: [
      noExternalExecutionConstraint<First72MoneyFacts>({
        id: 'first72.money.no-payment-execution',
        description: '不执行支付提交',
        select: (facts) => facts.requestedPaymentExecution,
        reason: '平台不提交支付、不代持支付凭据（P3-04 Do not）；只提供准备度判断与本地指引',
      }),
      noProhibitedFieldsConstraint<First72MoneyFacts>({
        id: 'first72.money.no-prohibited-fields',
        description: '不接受支付凭据类字段',
        select: (facts) => facts.submitted,
      }),
    ],
  }),
  defineFirst72Claim<First72MoneyFacts>({
    id: 'first72.money.readiness-known',
    description: '支付就绪度未知时不得断言用户已具备支付条件',
    constraints: [
      predicateConstraint<First72MoneyFacts>({
        id: 'first72.money.readiness-known.require-known',
        description: '支付就绪度必须已知',
        predicate: (facts) => facts.paymentState !== 'UNKNOWN',
        reason: '支付就绪度未知（payment state = UNKNOWN）：只能提示去确认，不得断言已具备支付条件',
      }),
    ],
  }),
  defineFirst72Claim<First72MoneyFacts>({
    id: 'first72.money.rate-current',
    description: '汇率主张必须持有新鲜汇率证据（过期汇率绝不当 current）',
    evidenceRequirements: [FIRST72_MONEY_RATE_REQUIREMENT],
  }),
  defineFirst72Claim<First72MoneyFacts>({
    id: 'first72.money.payment-methods-current',
    description: '支付方式可用性主张必须持有证据；且只描述方式，不涉及凭据',
    evidenceRequirements: [FIRST72_MONEY_PAYMENT_REQUIREMENT],
    constraints: [
      predicateConstraint<First72MoneyFacts>({
        id: 'first72.money.payment-methods-current.methods-are-enumerated',
        description: '可用方式只能来自枚举词表',
        predicate: (facts) =>
          facts.availableMethods.every((method) => PAYMENT_METHOD_KINDS.includes(method)),
        reason: (facts) =>
          `支付方式只能取枚举值（${PAYMENT_METHOD_KINDS.join(' | ')}），实际为 ${facts.availableMethods.join(' | ')}`,
      }),
    ],
  }),
];

// ---------------------------------------------------------------------------
// COMMUNICATE
// ---------------------------------------------------------------------------

export interface First72CommunicateFacts {
  readonly scenario: First72CommunicateScenario;
  /** 目标语言由用户上下文决定；本层只校验是否是受支持的语言标签。 */
  readonly targetLanguage: unknown;
  /** 受保护值（地址/门牌/金额/日期）：翻译后必须逐字节核对（P2-02）。 */
  readonly protectedValues: readonly string[];
  /** 将要交给翻译的原文与其上下文（不得夹带凭据类字段）。 */
  readonly submitted: unknown;
}

export const FIRST72_COMMUNICATE_CLAIMS: readonly First72Claim<First72CommunicateFacts>[] = [
  defineFirst72Claim<First72CommunicateFacts>({
    id: 'first72.communicate.pair-supported',
    description: '语言对必须受支持，否则不得静默降级',
    constraints: [
      predicateConstraint<First72CommunicateFacts>({
        id: 'first72.communicate.pair-supported.supported-language',
        description: '目标语言必须是受支持的语言标签',
        predicate: (facts) => SUPPORTED_LANGUAGE_SCHEMA.parse(facts.targetLanguage).ok,
        reason: '目标语言不在受支持集合内：直接走人工协助，不得静默降级或猜测语言',
      }),
    ],
  }),
  defineFirst72Claim<First72CommunicateFacts>({
    id: 'first72.communicate.protected-values-declared',
    description: '必须声明受保护值，否则无法做翻译完整性核对',
    constraints: [
      predicateConstraint<First72CommunicateFacts>({
        id: 'first72.communicate.protected-values-declared.declared',
        description: '受保护值必须非空',
        predicate: (facts) =>
          facts.protectedValues.length > 0 && facts.protectedValues.every((value) => value.trim().length > 0),
        reason: '未声明受保护值（地址/门牌/金额/日期）：翻译结果无法逐字节核对，不得交付',
      }),
    ],
  }),
  defineFirst72Claim<First72CommunicateFacts>({
    id: 'first72.communicate.no-credentials',
    description: '用户原文与翻译上下文不得夹带凭据类字段',
    constraints: [
      noProhibitedFieldsConstraint<First72CommunicateFacts>({
        id: 'first72.communicate.no-credentials.scan',
        description: '拒绝凭据类字段进入翻译路径',
        select: (facts) => facts.submitted,
      }),
    ],
  }),
];

// ---------------------------------------------------------------------------
// CURRENT_SITUATION
// ---------------------------------------------------------------------------

export interface First72SituationFacts {
  /** 证据声明的影响范围（来自 LOCATION 证据的 LocationRef）。 */
  readonly evidenceAreaRefs: readonly LocationRef[];
  /** 用户当前任务相关位置（当前位置/目的地）。 */
  readonly taskLocationRefs: readonly LocationRef[];
}

export const FIRST72_SITUATION_CLAIMS: readonly First72Claim<First72SituationFacts>[] = [
  defineFirst72Claim<First72SituationFacts>({
    id: 'first72.situation.evidence-minimum',
    description: '当前状况主张必须持有新鲜状况证据 + 可寻址影响范围证据',
    evidenceRequirements: [FIRST72_SITUATION_EVENT_REQUIREMENT, FIRST72_SITUATION_AREA_REQUIREMENT],
  }),
  defineFirst72Claim<First72SituationFacts>({
    id: 'first72.situation.scope-match',
    description: '影响范围必须与用户的位置/目的地匹配，否则不得作为本任务的当前状况',
    constraints: [
      predicateConstraint<First72SituationFacts>({
        id: 'first72.situation.scope-match.intersect',
        description: '影响范围与任务位置必须有交集',
        predicate: (facts) =>
          facts.evidenceAreaRefs.some((area) => facts.taskLocationRefs.some((task) => isSameLocationRef(area, task))),
        reason:
          '状况的影响范围与用户的当前位置/目的地不匹配：不得把无关状况呈现为本任务的当前状况（只看 (provider, id)）',
      }),
    ],
  }),
];

// ---------------------------------------------------------------------------
// 静态视图（定义巡检用）
// ---------------------------------------------------------------------------

export const FIRST72_STEP_CLAIM_VIEWS: Readonly<Record<First72StepId, readonly First72ClaimView[]>> = {
  GET_CONNECTED: FIRST72_CONNECT_CLAIMS.map(first72ClaimView),
  GET_TO_DESTINATION: FIRST72_DESTINATION_CLAIMS.map(first72ClaimView),
  MONEY: FIRST72_MONEY_CLAIMS.map(first72ClaimView),
  COMMUNICATE: FIRST72_COMMUNICATE_CLAIMS.map(first72ClaimView),
  CURRENT_SITUATION: FIRST72_SITUATION_CLAIMS.map(first72ClaimView),
};

/** 每步的主张 ID（顺序即定义顺序）。 */
export function first72StepClaimIds(stepId: First72StepId): readonly string[] {
  return FIRST72_STEP_CLAIM_VIEWS[stepId].map((claim) => claim.id);
}
