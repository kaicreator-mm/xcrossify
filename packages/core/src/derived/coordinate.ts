/**
 * T-108 Subject 代表坐标 —— 派生态（T-100）的第一个实例。
 *
 * 一个 Subject 可能有多张卡片，每张的 `location.gps` 略有不同。
 * 锚点验证、地址卡、地图展示都需要一个确定的「这家店在哪」。
 *
 * 铁律 1 的落地形态：**几何计算用确定性算法，LLM 只处理分歧的解释。**
 * 坐标聚合是纯几何问题；让 LLM 判断「哪个坐标更可信」是假闸门 ——
 * 它没有额外信息，只是在猜。但「两簇坐标是搬迁、失误还是分店」
 * 这类解释性判断确定性代码做不了 —— 那才是 LLM 的位置（Propose 层）。
 *
 * 依赖方向：锚点仅作为 LLM 的上下文输入，**不参与几何计算**。
 * 否则 T-102 与 T-108 循环依赖。
 */

// todo 坐标的聚类使用成熟的geo hash是否更合理，比如 uber 的 h3

// ---------------------------------------------------------------------------
// 基本类型
// ---------------------------------------------------------------------------

export interface Coord {
  readonly lat: number;
  readonly lng: number;
}

/** 参与聚类的一个观测点：卡片 + 坐标 + 观测时间。 */
export interface CoordPoint {
  readonly cardId: string;
  readonly coord: Coord;
  readonly observedAt: Date;
}

export interface CoordCluster {
  readonly centroid: Coord;
  readonly cardIds: readonly string[];
  readonly earliestObservedAt: Date;
  readonly latestObservedAt: Date;
  readonly radiusMeters: number;
}

export interface RepresentativeCoord {
  /** 聚类算出的质心。自动更新。 */
  readonly derived: Coord | null;
  /** 人工确认。存在时永远覆盖 derived。 */
  readonly confirmed: Coord | null;
  /** 实际生效的坐标 = confirmed ?? derived。 */
  readonly effective: Coord | null;
  readonly clusters: readonly CoordCluster[];
  readonly divergence: DivergenceReport | null;
}

// ---------------------------------------------------------------------------
// 几何
// ---------------------------------------------------------------------------

const EARTH_RADIUS_METERS = 6_371_000;

/** 球面大圆距离。城市尺度（< 100km）误差可忽略。 */
export function haversineMeters(a: Coord, b: Coord): number {
  const toRad = (deg: number): number => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * sinLng * sinLng;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(h)));
}

// ---------------------------------------------------------------------------
// 聚类（DBSCAN）
// ---------------------------------------------------------------------------

/** DBSCAN。eps 与 minPoints 可配置 —— 真实数据到位前参数是猜的，必须外置。 */
export interface ClusterConfig {
  /** 邻域半径（米）。默认 50。TODO(decide)：真实采集数据到位后重新标定。 */
  readonly epsMeters: number;
  /** 核心点最小邻居数。默认 1。 */
  readonly minPoints: number;
}

const DEFAULT_CLUSTER_CONFIG: ClusterConfig = { epsMeters: 50, minPoints: 1 };

/**
 * DBSCAN 聚类。
 *
 * 与教科书 DBSCAN 的一处刻意差异：噪声点（仅当 minPoints > 1 时可能出现）
 * 不归入「丢弃」，而是各自成为单点簇 —— 派生态不得让任何卡片悄然消失
 * （铁律 10 的派生层对应：每张卡都要有去处）。
 *
 * 每个输入点恰好出现在一个输出簇中。
 */
export function clusterCoords(
  points: readonly CoordPoint[],
  config?: ClusterConfig,
): readonly CoordCluster[] {
  const eps = config?.epsMeters ?? DEFAULT_CLUSTER_CONFIG.epsMeters;
  const minPoints = config?.minPoints ?? DEFAULT_CLUSTER_CONFIG.minPoints;
  const n = points.length;
  if (n === 0) return [];

  const neighborsOf = (i: number): number[] => {
    const out: number[] = [];
    for (let j = 0; j < n; j++) {
      if (haversineMeters(points[i]!.coord, points[j]!.coord) <= eps) out.push(j);
    }
    return out;
  };

  const UNVISITED = -1;
  const NOISE = -2;
  const labels = new Array<number>(n).fill(UNVISITED);
  let clusterIdx = 0;

  for (let i = 0; i < n; i++) {
    if (labels[i] !== UNVISITED) continue;
    const seeds = neighborsOf(i);
    if (seeds.length < minPoints) {
      labels[i] = NOISE; // 之后兜底为单点簇
      continue;
    }
    labels[i] = clusterIdx;
    const queue = seeds.filter((j) => j !== i);
    while (queue.length > 0) {
      const j = queue.shift()!;
      if (labels[j] === NOISE) labels[j] = clusterIdx; // 边界点可被收编
      if (labels[j] !== UNVISITED) continue;
      labels[j] = clusterIdx;
      const nj = neighborsOf(j);
      if (nj.length >= minPoints) {
        for (const k of nj) {
          if (labels[k] === UNVISITED || labels[k] === NOISE) queue.push(k);
        }
      }
    }
    clusterIdx += 1;
  }

  // 噪声点兜底为单点簇（见函数注释）
  for (let i = 0; i < n; i++) {
    if (labels[i] === NOISE) {
      labels[i] = clusterIdx;
      clusterIdx += 1;
    }
  }

  const clusters: CoordCluster[] = [];
  for (let c = 0; c < clusterIdx; c++) {
    const members = points.filter((_, idx) => labels[idx] === c);
    if (members.length === 0) continue;
    const centroid: Coord = {
      lat: members.reduce((s, m) => s + m.coord.lat, 0) / members.length,
      lng: members.reduce((s, m) => s + m.coord.lng, 0) / members.length,
    };
    const times = members.map((m) => m.observedAt.getTime());
    clusters.push({
      centroid,
      cardIds: members.map((m) => m.cardId),
      earliestObservedAt: new Date(Math.min(...times)),
      latestObservedAt: new Date(Math.max(...times)),
      radiusMeters: Math.max(...members.map((m) => haversineMeters(centroid, m.coord))),
    });
  }
  return clusters;
}

// ---------------------------------------------------------------------------
// 分歧报告与 LLM 假设
// ---------------------------------------------------------------------------

export type DivergenceHypothesis =
  | 'RELOCATED' // 商户搬迁：簇在时间上有明确分界
  | 'COLLECTION_ERROR' // 采集失误：某簇仅单张卡且时间无规律
  | 'MULTI_BRANCH' // 实为多家分店：应拆分 Subject
  | 'ANCHOR_CONFLICT' // 锚点关系与坐标矛盾
  | 'INSUFFICIENT'; // 信息不足，不做判断

export interface HypothesisEvidence {
  /** 必须能在输入数据中定位，否则整条结果被拒绝。 */
  readonly cardIds: readonly string[];
  readonly observation: string;
}

export interface DivergenceReport {
  readonly clusterCount: number;
  readonly maxInterClusterMeters: number;
  /** 未经 LLM 分析时为 null。 */
  readonly hypothesis: DivergenceHypothesis | null;
  readonly evidence: readonly HypothesisEvidence[];
  /** 人工确认者。 */
  readonly resolvedBy: string | null;
}

/** 供 LLM 分析用的锚点上下文 —— 仅上下文，不参与几何计算。 */
export interface DivergenceAnchorContext {
  readonly refSubjectId: string;
  readonly relation: string;
  readonly refCoord: Coord | null;
}

/** 供 LLM 分析用的卡片摘要。 */
export interface DivergenceCardSummary {
  readonly cardId: string;
  readonly observedAt: Date;
  readonly note: string | null;
}

/** LLM 只输出假设类型 + 证据引用，绝不输出坐标（铁律 1 + 4：坐标不属于 Propose 层产物）。 */
export interface DivergenceAnalyzer {
  analyze(input: {
    clusters: readonly CoordCluster[];
    anchors: readonly DivergenceAnchorContext[];
    cardSummaries: readonly DivergenceCardSummary[];
  }): Promise<{ hypothesis: DivergenceHypothesis; evidence: readonly HypothesisEvidence[] }>;
}

/**
 * 校验 LLM 输出：evidence 引用的 cardId 必须全部存在于输入中。
 * 与 desk-monitor 的 validateExcerpts 同机制 —— LLM 不得引用不存在的事实。
 */
export function validateHypothesis(
  result: { hypothesis: DivergenceHypothesis; evidence: readonly HypothesisEvidence[] },
  inputCardIds: readonly string[],
): { ok: boolean; offending: readonly string[] } {
  const known = new Set(inputCardIds);
  const offending: string[] = [];
  for (const e of result.evidence) {
    for (const id of e.cardIds) {
      if (!known.has(id)) offending.push(id);
    }
  }
  return { ok: offending.length === 0, offending };
}

// ---------------------------------------------------------------------------
// 主计算（同步、纯确定性，绝不调用 LLM）
// ---------------------------------------------------------------------------

/** 簇间最大质心距离。单簇时为 0。 */
function maxInterClusterMeters(clusters: readonly CoordCluster[]): number {
  let max = 0;
  for (let i = 0; i < clusters.length; i++) {
    for (let j = i + 1; j < clusters.length; j++) {
      max = Math.max(max, haversineMeters(clusters[i]!.centroid, clusters[j]!.centroid));
    }
  }
  return max;
}

/**
 * 多簇时 derived 取哪个簇：成员最多的簇；并列取 latestObservedAt 更新的；
 * 再并列（时间也相同）则不猜，derived 为 null（铁律 8）。
 */
function derivedCentroid(clusters: readonly CoordCluster[]): Coord | null {
  if (clusters.length === 0) return null;
  const maxCount = Math.max(...clusters.map((c) => c.cardIds.length));
  const largest = clusters.filter((c) => c.cardIds.length === maxCount);
  if (largest.length === 1) return largest[0]!.centroid;
  const maxTime = Math.max(...largest.map((c) => c.latestObservedAt.getTime()));
  const newest = largest.filter((c) => c.latestObservedAt.getTime() === maxTime);
  return newest.length === 1 ? newest[0]!.centroid : null;
}

/**
 * 计算 Subject 代表坐标 —— 同步、纯确定性。
 *
 * 关键约束：
 * - 单簇（含零簇）时 `divergence` 为 null，**不得调用 LLM** ——
 *   绝大多数情况是同一家店采集三次坐标差十几米，质心就是答案；
 * - 多簇时只产出分歧报告骨架（hypothesis: null），
 *   LLM 分析由 {@link analyzeDivergence} 异步编排；
 * - `confirmed` 存在时永远覆盖 derived 作为 effective，
 *   新卡片只改变 clusters / divergence，不改 effective。
 */
export function computeRepresentativeCoord(input: {
  points: readonly CoordPoint[];
  confirmed: Coord | null;
  config?: ClusterConfig;
}): RepresentativeCoord {
  const clusters = clusterCoords(input.points, input.config);
  const derived = derivedCentroid(clusters);
  const divergence: DivergenceReport | null =
    clusters.length > 1
      ? {
          clusterCount: clusters.length,
          maxInterClusterMeters: maxInterClusterMeters(clusters),
          hypothesis: null,
          evidence: [],
          resolvedBy: null,
        }
      : null;
  return {
    derived,
    confirmed: input.confirmed,
    effective: input.confirmed ?? derived,
    clusters,
    divergence,
  };
}

// ---------------------------------------------------------------------------
// LLM 编排（仅多簇时调用分析器）
// ---------------------------------------------------------------------------

/**
 * 多簇分歧的 LLM 分析编排：
 * - 单簇（divergence 为 null）时**绝不调用** analyzer，原样返回；
 * - analyzer 输出经 {@link validateHypothesis} 校验，
 *   evidence 引用了不存在的 cardId 时整条结果被拒绝（hypothesis 保持 null）。
 */
export async function analyzeDivergence(input: {
  computed: RepresentativeCoord;
  analyzer: DivergenceAnalyzer;
  anchors?: readonly DivergenceAnchorContext[];
  cardSummaries?: readonly DivergenceCardSummary[];
}): Promise<RepresentativeCoord> {
  const { computed, analyzer } = input;
  if (computed.divergence === null) return computed; // 单簇：无 LLM 调用

  const result = await analyzer.analyze({
    clusters: computed.clusters,
    anchors: input.anchors ?? [],
    cardSummaries: input.cardSummaries ?? [],
  });

  const inputCardIds = computed.clusters.flatMap((c) => c.cardIds);
  const check = validateHypothesis(result, inputCardIds);
  if (!check.ok) return computed; // 拒绝整条结果，hypothesis 保持 null

  return {
    ...computed,
    divergence: { ...computed.divergence, hypothesis: result.hypothesis, evidence: result.evidence },
  };
}

// ---------------------------------------------------------------------------
// 假设 → 动作（确定性映射；执行需人工确认）
// ---------------------------------------------------------------------------

export type DivergenceAction =
  | 'ADOPT_LATEST_CLUSTER' // RELOCATED：取最新簇质心
  | 'RECOMPUTE_WITHOUT_OUTLIERS' // COLLECTION_ERROR：剔除离群后重算
  | 'MARK_MULTI_BRANCH' // MULTI_BRANCH：本期仅标记，不实现拆分
  | 'NONE'; // ANCHOR_CONFLICT / INSUFFICIENT / 未分析：不做任何自动处理

/** 假设映射到动作由确定性代码执行（铁律 1）；动作本身需人工确认后才生效。 */
export function actionForHypothesis(hypothesis: DivergenceHypothesis | null): DivergenceAction {
  switch (hypothesis) {
    case 'RELOCATED':
      return 'ADOPT_LATEST_CLUSTER';
    case 'COLLECTION_ERROR':
      return 'RECOMPUTE_WITHOUT_OUTLIERS';
    case 'MULTI_BRANCH':
      return 'MARK_MULTI_BRANCH';
    default:
      // ANCHOR_CONFLICT 需人工核对锚点；INSUFFICIENT 与未分析不做任何处理
      return 'NONE';
  }
}

/**
 * 按假设给出建议坐标 —— 只是建议（proposed），写入必须经人工确认接口。
 *
 * 歧义时返回 null 而不是猜（铁律 8）：
 * - ADOPT_LATEST_CLUSTER：最新簇并列时不建议；
 * - RECOMPUTE_WITHOUT_OUTLIERS：最小簇不唯一时不建议；剔除后无剩余点时不建议。
 */
export function proposeDivergenceResolution(input: {
  points: readonly CoordPoint[];
  computed: RepresentativeCoord;
  config?: ClusterConfig;
}): { action: DivergenceAction; proposedEffective: Coord | null } {
  const { computed } = input;
  const action = actionForHypothesis(computed.divergence?.hypothesis ?? null);

  if (action === 'ADOPT_LATEST_CLUSTER') {
    const clusters = computed.clusters;
    const maxTime = Math.max(...clusters.map((c) => c.latestObservedAt.getTime()));
    const latest = clusters.filter((c) => c.latestObservedAt.getTime() === maxTime);
    return { action, proposedEffective: latest.length === 1 ? latest[0]!.centroid : null };
  }

  if (action === 'RECOMPUTE_WITHOUT_OUTLIERS') {
    const clusters = computed.clusters;
    if (clusters.length < 2) return { action, proposedEffective: null };
    const minCount = Math.min(...clusters.map((c) => c.cardIds.length));
    const smallest = clusters.filter((c) => c.cardIds.length === minCount);
    if (smallest.length !== 1) return { action, proposedEffective: null }; // 离群不唯一，不猜
    const outlierIds = new Set(smallest[0]!.cardIds);
    const remaining = input.points.filter((p) => !outlierIds.has(p.cardId));
    if (remaining.length === 0) return { action, proposedEffective: null };
    const recomputed = computeRepresentativeCoord({
      points: remaining,
      confirmed: null,
      config: input.config,
    });
    return { action, proposedEffective: recomputed.derived };
  }

  // NONE / MARK_MULTI_BRANCH：不建议任何坐标变更
  return { action, proposedEffective: null };
}
