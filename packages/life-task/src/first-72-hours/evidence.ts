/**
 * First72 证据要求 —— 每一步「最少需要什么证据」（P3-01，HIGH，组装 P1-05 原语）。
 *
 * 只声明要求，不抓取证据：真实 EvidenceRef 由 P3-02..06 从各自外部系统取得
 * （City Location / YISHU / CrawlKit / 汇率来源），本文件负责的是判定的输入契约。
 * 判定本身走 evidence/requirement.ts 的 checkEvidenceRequirements（拒绝 fail-closed）。
 *
 * 新鲜度上限是有意为之的语义决策（不是随手填的数）：
 *   - 汇率 2 天：过期汇率绝不能被当作 current（P3-04 明确禁止）；
 *   - 当前状况 1 天：路况/中断类事实隔天即不可作为「现在」；
 *   - 可寻址地点 30 天：地址极少变，但必须有观测时间；
 *   - 运营商可用性 180 天：覆盖/资费类指引变化慢，仍需出处与观测时间。
 *
 * 占位引用（placeholder）：
 *   定义阶段没有真实证据，`placeholderEvidenceRef` 造出的引用 observedAt = null，
 *   因此新鲜度判定恒为 UNKNOWN（fail-closed）—— 占位证据永远不会被当成已验证事实，
 *   也不会让「待接线」的动作卡取得「可当作当前建议」的资格。
 */

import type { LocationRef } from '../context/location-ref.js';
import type { EvidenceRef } from '../evidence/ref.js';
import type { EvidenceRequirement } from '../evidence/requirement.js';
import { FIRST72_STEP_IDS, type First72StepId } from './ids.js';

// ---------------------------------------------------------------------------
// 每步的证据要求（具名常量：卡片与主张都引用同一批对象，避免两份定义漂移）
// ---------------------------------------------------------------------------

/** GET_CONNECTED：运营商/移动网络可用性（P3-02 的静态指引必须带出处与观测时间）。 */
export const FIRST72_CONNECT_GUIDE_REQUIREMENT: EvidenceRequirement = {
  id: 'first72.connect.guide-evidence',
  kind: 'CONNECTIVITY',
  required: true,
  maxAgeDays: 180,
  description: '运营商与移动网络可用性；SIM/eSIM 指引必须有出处与观测时间，过期不得当当前指引',
};

/** GET_CONNECTED：实名登记/证件要求的官方说明（存在才提示，缺失不阻断）。 */
export const FIRST72_CONNECT_REGISTRATION_REQUIREMENT: EvidenceRequirement = {
  id: 'first72.connect.registration-evidence',
  kind: 'REGULATION',
  required: false,
  maxAgeDays: 365,
  description: '登记/证件要求的官方说明（可选；缺失时只提示，不阻断）',
};

/** GET_TO_DESTINATION：目的地必须是可寻址地点（P3-03 消费 City Location 的 LocationRef）。 */
export const FIRST72_DESTINATION_PLACE_REQUIREMENT: EvidenceRequirement = {
  id: 'first72.destination.place-evidence',
  kind: 'LOCATION',
  required: true,
  maxAgeDays: 30,
  description: '目的地的可寻址地点证据（权威地址/POI）；平台不自行 canonicalize 地点',
};

/** GET_TO_DESTINATION：影响该路线的当前状况（P3-06 叠加；过期不得呈现为当前）。 */
export const FIRST72_DESTINATION_ROUTE_REQUIREMENT: EvidenceRequirement = {
  id: 'first72.destination.route-evidence',
  kind: 'SITUATION',
  required: false,
  maxAgeDays: 2,
  description: '影响该路线的当前状况（可选叠加；时间不明或过期一律不得呈现为当前）',
};

/** MONEY：汇率必须新鲜 —— 「过期汇率当作 current」是本步的明确禁止项。 */
export const FIRST72_MONEY_RATE_REQUIREMENT: EvidenceRequirement = {
  id: 'first72.money.rate-evidence',
  kind: 'RATE',
  required: true,
  maxAgeDays: 2,
  description: '汇率；超过 2 天即不得作为当前值展示（P3-04 禁止把过期汇率说成 current）',
};

/** MONEY：支付方式可用性（是「有没有这种支付方式」，不是任何凭据）。 */
export const FIRST72_MONEY_PAYMENT_REQUIREMENT: EvidenceRequirement = {
  id: 'first72.money.payment-evidence',
  kind: 'PAYMENT',
  required: true,
  maxAgeDays: 30,
  description: '支付方式可用性（枚举层面的可用性，不含任何凭据或账号信息）',
};

/** MONEY：换汇/ATM 等地点（可选；缺失时只提示，不阻断现金类指引）。 */
export const FIRST72_MONEY_EXCHANGE_LOCATION_REQUIREMENT: EvidenceRequirement = {
  id: 'first72.money.exchange-location-evidence',
  kind: 'LOCATION',
  required: false,
  maxAgeDays: 90,
  description: '换汇点/ATM 的可寻址地点证据（可选）',
};

/** COMMUNICATE：地址类场景引用的地点证据（可选；无地点场景不需要）。 */
export const FIRST72_COMMUNICATE_REFERENCE_REQUIREMENT: EvidenceRequirement = {
  id: 'first72.communicate.reference-evidence',
  kind: 'LOCATION',
  required: false,
  maxAgeDays: 30,
  description: '地址/地点类场景引用到的地方（可选；翻译本身不产生地点主张）',
};

/** CURRENT_SITUATION：当前状况证据必须新鲜且观测时刻可知。 */
export const FIRST72_SITUATION_EVENT_REQUIREMENT: EvidenceRequirement = {
  id: 'first72.situation.event-evidence',
  kind: 'SITUATION',
  required: true,
  maxAgeDays: 1,
  description: '当前状况证据（CrawlKit）；观测时刻不明或超过 1 天即不得产生产品动作',
};

/** CURRENT_SITUATION：状况的影响范围必须可寻址，才能与用户位置比对。 */
export const FIRST72_SITUATION_AREA_REQUIREMENT: EvidenceRequirement = {
  id: 'first72.situation.area-evidence',
  kind: 'LOCATION',
  required: true,
  maxAgeDays: 30,
  description: '状况影响范围的可寻址地点证据（用于与用户当前位置/目的地比对）',
};

/** 每步声明的证据要求（顺序即展示优先级）。 */
export const FIRST72_STEP_EVIDENCE_REQUIREMENTS: Readonly<
  Record<First72StepId, readonly EvidenceRequirement[]>
> = {
  GET_CONNECTED: [FIRST72_CONNECT_GUIDE_REQUIREMENT, FIRST72_CONNECT_REGISTRATION_REQUIREMENT],
  GET_TO_DESTINATION: [FIRST72_DESTINATION_PLACE_REQUIREMENT, FIRST72_DESTINATION_ROUTE_REQUIREMENT],
  MONEY: [
    FIRST72_MONEY_RATE_REQUIREMENT,
    FIRST72_MONEY_PAYMENT_REQUIREMENT,
    FIRST72_MONEY_EXCHANGE_LOCATION_REQUIREMENT,
  ],
  COMMUNICATE: [FIRST72_COMMUNICATE_REFERENCE_REQUIREMENT],
  CURRENT_SITUATION: [FIRST72_SITUATION_EVENT_REQUIREMENT, FIRST72_SITUATION_AREA_REQUIREMENT],
};

export function first72StepEvidenceRequirements(stepId: First72StepId): readonly EvidenceRequirement[] {
  return FIRST72_STEP_EVIDENCE_REQUIREMENTS[stepId];
}

export function first72EvidenceRequirement(
  stepId: First72StepId,
  requirementId: string,
): EvidenceRequirement | undefined {
  return FIRST72_STEP_EVIDENCE_REQUIREMENTS[stepId].find((requirement) => requirement.id === requirementId);
}

/** 全部步骤的证据要求（用于定义巡检：ID 必须全局唯一）。 */
export function allFirst72EvidenceRequirements(): readonly EvidenceRequirement[] {
  return FIRST72_STEP_IDS.flatMap((stepId) => FIRST72_STEP_EVIDENCE_REQUIREMENTS[stepId]);
}

// ---------------------------------------------------------------------------
// 占位值（定义阶段的安全兜底；绝不能被当作真实数据）
// ---------------------------------------------------------------------------

/** 占位标识前缀：出现它即表示「该值尚未由 P3-02..06 接线填充」。 */
export const FIRST72_PLACEHOLDER_PREFIX = 'placeholder://';

/** 占位域名使用 RFC 2606 保留的 .invalid —— 结构合法且永不可解析。 */
export const FIRST72_PLACEHOLDER_HOST = 'placeholder.invalid';

/** 占位电话号码：数字位数合法（结构可校验），但不是任何真实号码。 */
export const FIRST72_PLACEHOLDER_PHONE = '+0000000000';

export const FIRST72_PLACEHOLDER_EVIDENCE_LABEL_KEY = 'first72.evidence.placeholder';

export function first72PlaceholderText(slotId: string): string {
  return `${FIRST72_PLACEHOLDER_PREFIX}${slotId}`;
}

export function first72PlaceholderUrl(slotId: string): string {
  return `https://${FIRST72_PLACEHOLDER_HOST}/${slotId}`;
}

export function first72PlaceholderLocationRef(slotId: string): LocationRef {
  return { provider: 'city-location', id: `${FIRST72_PLACEHOLDER_PREFIX}${slotId}` };
}

/**
 * 由证据要求生成占位引用：observedAt = null → 新鲜度恒为 UNKNOWN。
 * 这不是「假装有证据」，而是把「证据槽位存在但尚未接线」显式表达出来：
 * 任一必需证据要求下，占位引用都会让判定以 UNKNOWN_FRESHNESS 阻断。
 */
export function placeholderEvidenceRef(requirement: EvidenceRequirement): EvidenceRef {
  return {
    evidenceId: `${FIRST72_PLACEHOLDER_PREFIX}${requirement.id}`,
    kind: requirement.kind,
    sourceRef: `${FIRST72_PLACEHOLDER_PREFIX}${requirement.id}`,
    observedAt: null,
    expiresAt: null,
    labelKey: FIRST72_PLACEHOLDER_EVIDENCE_LABEL_KEY,
  };
}

export function isFirst72PlaceholderEvidence(ref: EvidenceRef): boolean {
  return ref.evidenceId.startsWith(FIRST72_PLACEHOLDER_PREFIX) || ref.sourceRef.startsWith(FIRST72_PLACEHOLDER_PREFIX);
}
