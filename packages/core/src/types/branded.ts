/**
 * 品牌类型 — 在类型层强制不变量，而非依赖文档约定。
 *
 * 铁律 2  provenance 不可提升
 * 铁律 10 所有卡片必须绑定 Subject
 */

declare const __brand: unique symbol;

export type Brand<T, B extends string> = T & { readonly [__brand]: B };

// ---------------------------------------------------------------------------
// 标识符
// ---------------------------------------------------------------------------

/** 已确认存在于 Subject 表中的 ID。构造只能经由 store.resolveSubject。 */
export type SubjectId = Brand<string, 'SubjectId'>;

/** 事实卡 ID = SHA-256(canonical payload)。 */
export type CardId = Brand<string, 'CardId'>;

/** 采集人 / 观察者 ID。 */
export type ObserverId = Brand<string, 'ObserverId'>;

/**
 * 原始内容哈希 = SHA-256(raw content) —— 内容身份（RawBlob.hash）。
 * 同一份字节无论何时、由哪个来源采集，都是同一个 SnapshotId。
 */
export type SnapshotId = Brand<string, 'SnapshotId'>;

/**
 * 采集 ID —— 观测身份（RawCapture.id）。
 * 一次采集动作一个 ID：相同字节的两次采集是两条 capture（origin/capturedAt 不同）。
 */
export type CaptureId = Brand<string, 'CaptureId'>;

/** 场景 ID（翻译）。 */
export type SceneId = Brand<string, 'SceneId'>;

// ---------------------------------------------------------------------------
// Provenance — 单向降级
// ---------------------------------------------------------------------------

export const PROVENANCE = ['OBSERVED', 'REPORTED', 'INFERRED'] as const;
export type Provenance = (typeof PROVENANCE)[number];

/**
 * 可信 provenance —— 只能由 deriveProvenance / weakestProvenance / observeFresh
 * 产生。FactCardDraft.provenance 只接受这个类型，从类型层封死
 * 「LLM 在 Propose 层直接写死字符串 'OBSERVED'」这条铁律 2 绕过路径。
 */
export type TrustedProvenance = Brand<Provenance, 'TrustedProvenance'>;

/** 数值越大越弱。派生只能保持或变弱，永不可变强。 */
const PROVENANCE_RANK: Record<Provenance, number> = {
  OBSERVED: 0,
  REPORTED: 1,
  INFERRED: 2,
};

export class ProvenanceUpgradeError extends Error {
  constructor(
    readonly from: Provenance,
    readonly to: Provenance,
  ) {
    super(
      `铁律 2 违反：provenance 不可提升（${from} -> ${to}）。` +
        `更强的 provenance 只能由新的实地观察产生一张新卡。`,
    );
    this.name = 'ProvenanceUpgradeError';
  }
}

/**
 * 从来源卡片派生 provenance。
 * 唯一合法的 provenance 传播路径 —— 业务代码不得手工拼装。
 */
export function deriveProvenance(
  source: Provenance,
  requested: Provenance,
): TrustedProvenance {
  if (PROVENANCE_RANK[requested] < PROVENANCE_RANK[source]) {
    throw new ProvenanceUpgradeError(source, requested);
  }
  return requested as TrustedProvenance;
}

/** 多来源合并时取最弱的一个。 */
export function weakestProvenance(
  values: readonly Provenance[],
): TrustedProvenance {
  if (values.length === 0) return 'INFERRED' as TrustedProvenance;
  return values.reduce((acc, cur) =>
    PROVENANCE_RANK[cur] > PROVENANCE_RANK[acc] ? cur : acc,
  ) as TrustedProvenance;
}

/**
 * 一张全新实地观察卡的 provenance（无来源卡、观察者亲眼所见）。
 * 仅用于 field-collect 的员工实地录入等「观察者即来源」场景；
 * 任何从已有信息派生的卡片必须走 deriveProvenance / weakestProvenance。
 */
export function observeFresh(): TrustedProvenance {
  return 'OBSERVED' as TrustedProvenance;
}

/** 只有 OBSERVED 可以对外发布为事实（铁律 1 的推论）。 */
export function isPublishableAsFact(p: Provenance): boolean {
  return p === 'OBSERVED';
}
