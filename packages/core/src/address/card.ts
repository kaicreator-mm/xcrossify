/**
 * T-105 地址卡 —— 本项目 ROI 最高的单个功能。
 *
 * 用户 100% 看不懂缅文，而「把手机递给出租车司机」是每天发生数次的动作。
 * 不需要新数据（复用已有商户地址），不需要网络 ——
 * 生成过程无任何异步调用，函数签名为同步，这是类型层的离线保证。
 *
 * 它同时是服务转出口：正在看地址卡的人就是正在去某处的人。
 *
 * 铁律 8：缺 street 或 township 返回 null，不得用占位符或推断填充。
 */

import { ageLabelOf } from '../freshness/label.js';
import type { FactCard } from '../types/fact-card.js';
import type { Subject } from '../types/subject.js';

export interface AddressCard {
  /** 四段分行大字，缅文 Unicode。 */
  readonly buildingNo: string | null;
  readonly street: string;
  readonly ward: string;
  readonly township: string;
  /** 地标来自 T-102 中 anchorQuality 分数最高的锚点。 */
  readonly landmarkMy: string | null;
  readonly landmarkZh: string | null;
  /** 对照用，司机不看。 */
  readonly nameZh: string;
  readonly verifiedAtLabel: string;
  /**
   * 缅文协助短语。仅当 ASSIST_PHRASE_MY 经母语者确认后输出；
   * 未确认时字段整体不存在，前台不渲染（见 ASSIST_PHRASE_MY 注释）。
   */
  readonly assistPhrase?: string;
}

/**
 * TODO(confirm-native): 以下缅文短语需母语者确认自然度与礼貌层级后方可启用。
 * 未确认前 buildAddressCard 返回的 assistPhrase 为 null（字段缺省），前台不渲染该行。
 * 候选："ရောက်ရင် ပြပေးပါ။"（到了请让我看一下）
 * —— 不得在确认前自行启用：错误的敬语层级比没有短语更糟（铁律 8 的语义延伸：不造内容）。
 */
export const ASSIST_PHRASE_MY: string | null = null;

/**
 * 生成地址卡 —— 同步、纯函数、零网络。
 *
 * 返回 null 的情况（铁律 8，宁可无卡不给错卡）：
 * - 卡片不是 SUPPLIER（地址卡只对商户有意义）；
 * - 结构化地址缺失，或缺 street / township 任一段。
 *
 * ward 缺失时为空串（四段中仅 street/township 是硬性门槛 ——
 * 仰光许多地址没有规范的 ward 表述，空行优于编造）。
 */
export function buildAddressCard(input: {
  card: FactCard;
  subject: Subject;
  anchorLandmark: { my: string; zh: string } | null;
  now: Date;
}): AddressCard | null {
  const { card, subject, anchorLandmark, now } = input;
  if (card.payload.type !== 'SUPPLIER') return null;
  const addr = card.payload.data.structuredAddress;
  if (!addr || !addr.street || !addr.township) return null;

  const out: AddressCard = {
    buildingNo: addr.buildingNo ?? null,
    street: addr.street,
    ward: addr.ward ?? '',
    township: addr.township,
    landmarkMy: anchorLandmark?.my ?? null,
    landmarkZh: anchorLandmark?.zh ?? null,
    // 对照名取 canonical：确定性来源，不做翻译生成（铁律 4/8 同精神）。
    nameZh: subject.canonical,
    verifiedAtLabel: ageLabelOf(card.observedAt, now),
  };
  if (ASSIST_PHRASE_MY !== null) {
    return { ...out, assistPhrase: ASSIST_PHRASE_MY };
  }
  return out;
}
