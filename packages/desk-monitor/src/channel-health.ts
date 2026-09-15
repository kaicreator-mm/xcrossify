/**
 * T-201 渠道健康检查 —— 健康是派生态，不是事实观察。
 *
 * v0.3 让健康检查产生新卡片，有两个问题：
 *   500 商户 × 3 渠道 × 每周 = 每年 78 万张卡；
 *   且机器检查的 provenance 无法归类 —— 既非 OBSERVED（无人看见）也非 REPORTED（无人转述）。
 *
 * 本实现用 T-100 的 DerivedState，按 (subjectId, channelType, handle) 覆盖写，
 * **不产生任何 FactCard**。降权不删除 —— 前台显示「该渠道近 X 个月无更新」，
 * 而非让记录消失。
 *
 * 铁律 1：判定是确定性函数，LLM 不参与。
 * 抓取经公共爬虫服务，本模块只做判定。
 * 前台展示时必须标注 derived: true（经 QueryLayer.derived 返回，见 core/query）。
 */

import {
  fingerprintOf,
  type ChannelType,
  type DerivedState,
  type DerivedStore,
  type SubjectId,
} from '@xcrossify/core';

/** 超过该天数无更新判为 STALE。初始值，真实运营数据到位后重新标定。TODO(decide) */
export const STALE_THRESHOLD_DAYS = 90;

export type HealthVerdict = 'OK' | 'STALE' | 'UNREACHABLE' | 'UNCHECKED';

export interface ChannelHealthEntry {
  readonly type: ChannelType;
  readonly handle: string;
  readonly verdict: HealthVerdict;
  readonly lastActiveAt: Date | null;
  readonly checkedAt: Date;
}

export interface ChannelHealthValue {
  readonly byChannel: readonly ChannelHealthEntry[];
}

/** 计算器版本。判定规则变更时递增，配合 DerivedStore.invalidate 触发全量重算。 */
export const CHANNEL_HEALTH_COMPUTER_VERSION = 1;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 健康判定 —— 确定性函数，LLM 不参与（铁律 1）。
 *
 * 判定规则（顺序即优先级）：
 * 1. httpStatus 非 200 或 null → UNREACHABLE；
 * 2. lastPostAt 距今 > 90 天 → STALE；
 * 3. lastPostAt 为 null 且可达 → OK（电话类无发帖概念）；
 * 4. 其余 → OK。
 */
export function judgeHealth(input: {
  httpStatus: number | null;
  lastPostAt: Date | null;
  now: Date;
}): HealthVerdict {
  if (input.httpStatus === null || input.httpStatus !== 200) return 'UNREACHABLE';
  if (input.lastPostAt !== null) {
    const ageDays = (input.now.getTime() - input.lastPostAt.getTime()) / DAY_MS;
    if (ageDays > STALE_THRESHOLD_DAYS) return 'STALE';
  }
  return 'OK';
}

/** 单个渠道的一次探测结果（抓取由公共爬虫服务执行，本模块只消费）。 */
export interface ChannelProbe {
  readonly type: ChannelType;
  readonly handle: string;
  readonly httpStatus: number | null;
  readonly lastPostAt: Date | null;
}

/**
 * 渠道健康计算器 —— 只持有 DerivedStore，结构上不可能产生 FactCard。
 *
 * 电话渠道不做自动检查，verdict = 'UNCHECKED'，标记为季度人工抽样。
 */
export class ChannelHealthComputer {
  constructor(private readonly derived: DerivedStore) {}

  /**
   * 评估一个 Subject 的全部渠道并覆盖写入派生态。
   *
   * - channels：商户当前渠道全集（来自最新 SUPPLIER 卡片的 payload.channels，由调用方传入）；
   * - probes：本轮探测结果，按 (type, handle) 对应；无探测的非电话渠道记 UNCHECKED；
   * - 合并规则：新结果按 (type, handle) 覆盖旧条目，未重新探测的渠道保留上一轮结论
   *   （降权不删除 —— 不因本轮没查就让历史记录消失）。
   */
  async evaluate(input: {
    subjectId: SubjectId;
    channels: readonly { type: ChannelType; handle: string }[];
    probes: readonly ChannelProbe[];
    now: Date;
  }): Promise<DerivedState<'CHANNEL_HEALTH', ChannelHealthValue>> {
    const { subjectId, channels, probes, now } = input;

    const probeByKey = new Map(probes.map((p) => [`${p.type}|${p.handle}`, p]));
    const previous = await this.derived.get<'CHANNEL_HEALTH', ChannelHealthValue>(
      'CHANNEL_HEALTH',
      subjectId,
    );
    const previousByKey = new Map(
      (previous?.value.byChannel ?? []).map((e) => [`${e.type}|${e.handle}`, e]),
    );

    const byChannel: ChannelHealthEntry[] = [];
    for (const channel of channels) {
      const key = `${channel.type}|${channel.handle}`;
      if (channel.type === 'PHONE') {
        // 电话类不做自动检查：季度人工抽样（UNCHECKED 不是异常，是策略）。
        byChannel.push({
          type: channel.type,
          handle: channel.handle,
          verdict: 'UNCHECKED',
          lastActiveAt: previousByKey.get(key)?.lastActiveAt ?? null,
          checkedAt: now,
        });
        continue;
      }
      const probe = probeByKey.get(key);
      if (!probe) {
        // 本轮未探测：沿用上一轮结论（若有），否则 UNCHECKED。
        const kept = previousByKey.get(key);
        byChannel.push(
          kept ?? {
            type: channel.type,
            handle: channel.handle,
            verdict: 'UNCHECKED',
            lastActiveAt: null,
            checkedAt: now,
          },
        );
        continue;
      }
      byChannel.push({
        type: channel.type,
        handle: channel.handle,
        verdict: judgeHealth({ httpStatus: probe.httpStatus, lastPostAt: probe.lastPostAt, now }),
        lastActiveAt: probe.lastPostAt,
        checkedAt: now,
      });
    }

    const value: ChannelHealthValue = { byChannel };
    const state: DerivedState<'CHANNEL_HEALTH', ChannelHealthValue> = {
      kind: 'CHANNEL_HEALTH',
      subjectId,
      value,
      // 输入指纹以渠道键与探测值构造：同一输入可复算出同一结果。
      inputFingerprint: fingerprintOf(
        byChannel.map((e) => `${e.type}|${e.handle}|${e.verdict}|${e.lastActiveAt?.toISOString() ?? ''}`),
      ),
      computedAt: now,
      computerVersion: CHANNEL_HEALTH_COMPUTER_VERSION,
    };
    await this.derived.put(state);
    return state;
  }
}
