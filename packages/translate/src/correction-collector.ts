/**
 * CorrectionCollector — 用户修正采集。
 *
 * k-of-n 原则（SPEC §6）：用户修正不可直接入库。
 * 同一 frequencyKey 的修正需被 ≥ 3 个不同用户独立提出，
 * 才标记 eligibleForLexicon=true，交由 lexicon 模块审批。
 *
 * 修正按 frequencyKey 聚合，且同一用户只保留其最新一次修正 ——
 * 防止单个用户反复提交同一对映射刷高计数。
 *
 * 本模块只做聚合，不做入库决策：eligible 的修正仍需经 lexicon 的
 * 审批工作流与推送审计。这里也不是术语存储，不落库。
 */

/** 入库门槛：同一修正至少被这么多不同用户独立提出。 */
export const CORRECTION_USER_THRESHOLD = 3;

export interface CorrectionInput {
  /** 与 missStats 对齐的聚合键，由调用方给出（通常为归一化的原文片段）。 */
  readonly frequencyKey: string;
  readonly sourceText: string;
  readonly correctedTarget: string;
  readonly userId: string;
  readonly sceneId: string;
  readonly at?: Date;
}

export interface UserCorrection {
  readonly frequencyKey: string;
  readonly sourceText: string;
  readonly correctedTarget: string;
  readonly sceneId: string;
  readonly distinctUsers: number;
  /** 同一用户重复修正时只算一次 —— 这里存的是去重后的用户集合。 */
  readonly userIds: readonly string[];
  /** 达到 k-of-n 门槛后为 true，供 lexicon 消费；未达门槛不得消费。 */
  readonly eligibleForLexicon: boolean;
  readonly firstSeenAt: Date;
  readonly lastSeenAt: Date;
}

interface MutableCorrection {
  frequencyKey: string;
  sourceText: string;
  correctedTarget: string;
  sceneId: string;
  users: Map<string, Date>; // userId -> 最近一次提交时间
  firstSeenAt: Date;
  lastSeenAt: Date;
}

export class CorrectionCollector {
  private readonly corrections = new Map<string, MutableCorrection>();

  /**
   * 采集一条用户修正，返回聚合后的快照。
   * 同一用户同一 frequencyKey 再次提交时只更新内容，不增加 distinctUsers。
   */
  collect(input: CorrectionInput): UserCorrection {
    const at = input.at ?? new Date();
    const existing = this.corrections.get(input.frequencyKey);
    if (existing) {
      existing.sourceText = input.sourceText;
      existing.correctedTarget = input.correctedTarget;
      existing.sceneId = input.sceneId;
      existing.users.set(input.userId, at);
      existing.lastSeenAt = at;
      return toSnapshot(existing);
    }
    const created: MutableCorrection = {
      frequencyKey: input.frequencyKey,
      sourceText: input.sourceText,
      correctedTarget: input.correctedTarget,
      sceneId: input.sceneId,
      users: new Map([[input.userId, at]]),
      firstSeenAt: at,
      lastSeenAt: at,
    };
    this.corrections.set(input.frequencyKey, created);
    return toSnapshot(created);
  }

  /** 查看单个 frequencyKey 的聚合状态，未采集过返回 null。 */
  get(frequencyKey: string): UserCorrection | null {
    const c = this.corrections.get(frequencyKey);
    return c ? toSnapshot(c) : null;
  }

  /** 全部待确认修正（含未达门槛的），供运营界面查看。 */
  pendingCorrections(): readonly UserCorrection[] {
    return [...this.corrections.values()].map(toSnapshot);
  }

  /** 已达 k-of-n 门槛、可交给 lexicon 走审批的修正清单。 */
  eligibleForLexicon(): readonly UserCorrection[] {
    return this.pendingCorrections().filter((c) => c.eligibleForLexicon);
  }

  /** lexicon 审批流程消费后的确认位：从待确认队列移除，返回是否存在。 */
  confirm(frequencyKey: string): boolean {
    return this.corrections.delete(frequencyKey);
  }
}

function toSnapshot(c: MutableCorrection): UserCorrection {
  return {
    frequencyKey: c.frequencyKey,
    sourceText: c.sourceText,
    correctedTarget: c.correctedTarget,
    sceneId: c.sceneId,
    distinctUsers: c.users.size,
    userIds: [...c.users.keys()],
    eligibleForLexicon: c.users.size >= CORRECTION_USER_THRESHOLD,
    firstSeenAt: c.firstSeenAt,
    lastSeenAt: c.lastSeenAt,
  };
}
