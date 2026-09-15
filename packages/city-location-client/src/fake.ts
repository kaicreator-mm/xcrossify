/**
 * City Location 测试 fake（TASK_PACK P2-01「test fake」/ P2-06）。
 *
 * 用途：上层（apps/api 集成测试、P3 垂直切片）与契约测试用它替代真实 provider，
 * 不联网、不起 HTTP 服务。
 *
 * 与真实客户端共享同一条语义规则（src/contract.ts 的 resolveOutcome /
 * assessCandidatePolicy / checkCapabilities / firstDuplicateLocationId），所以
 * 「fake 通过」等价于「真实客户端在同一 provider 行为下通过」。fake 不模拟的
 * 只有传输层细节：
 *   - 不重试（重试属客户端传输层；用客户端 + fixture transport 测）；
 *   - 不计算几何：radiusMeters 只记录不参与筛选（几何属 CLP 职责，本地不推算）；
 *   - 不模拟网络延迟/超时（要测超时请用客户端 + 会 abort 的 transport）。
 *
 * 绝不编造：未知 locationId ⇒ NOT_FOUND；无种子命中 ⇒ NO_MATCH / 空结果集。
 * 只有显式 failNext/setFailure 注入的失败才会出现失败。
 */

import {
  DEFAULT_FRESHNESS_POLICY,
  SUPPORTED_CLP_CONTRACT_MAJOR,
  assessCandidatePolicy,
  checkCapabilities,
  firstDuplicateLocationId,
  resolveOutcome,
  type CapabilityOperation,
  type CapabilityReport,
  type CapabilityStatus,
  type CityLocationService,
  type FreshnessPolicy,
  type LocationAdminRef,
  type LocationCandidate,
  type LocationFreshness,
  type LocationProvenance,
  type ResolveOutcome,
} from './contract.js';
import {
  defaultRetryableFor,
  providerFailure,
  type ProviderFailure,
  type ProviderFailureCode,
  type ProviderResult,
} from './errors.js';
import {
  parseLocationDetailRequest,
  parseNearbyRequest,
  parseResolveRequest,
  type Coordinates,
  type LocationDetailRequest,
  type NearbyRequest,
  type ResolveLocationRequest,
} from './requests.js';

/** fake 的操作键 = 四个服务方法（注入失败与调用轨迹共用同一套名字）。 */
export const FAKE_OPERATIONS = ['capabilities', 'resolve', 'detail', 'nearby'] as const;
export type FakeOperation = (typeof FAKE_OPERATIONS)[number];

export interface FakeCityLocationConfig {
  readonly capabilities?: Partial<CapabilityReport>;
  readonly freshnessPolicy?: FreshnessPolicy;
  readonly contractMajor?: number;
  readonly correlationIdFactory?: () => string;
}

export interface FakeLocationSeed {
  readonly locationId: string;
  readonly kind?: string;
  readonly displayName?: string;
  readonly localName?: string | null;
  /** 额外检索词（别名）。CLP 拥有别名主数据；这里只是让上层测试能命中。 */
  readonly aliases?: readonly string[];
  readonly adminPath?: readonly LocationAdminRef[];
  readonly coordinates?: Coordinates | null;
  readonly confidence?: number | null;
  /** 显式给 [] 可测「来源不足」；缺省给一条 fake-seed 来源。 */
  readonly provenance?: readonly LocationProvenance[];
  /** 缺省为 CURRENT + 当前时刻；要测陈旧/未知必须显式给。 */
  readonly freshness?: LocationFreshness;
  /** nearby 用。没给类目的种子不会出现在 nearby 结果里。 */
  readonly categories?: readonly string[];
}

export interface FakeCall {
  readonly operation: FakeOperation;
  readonly correlationId: string;
  /** 该次调用的失败类别；成功为 null。 */
  readonly failureCode: ProviderFailureCode | null;
}

interface SeededLocation {
  readonly candidate: LocationCandidate;
  readonly searchKeys: readonly string[];
  readonly categories: readonly string[];
}

const DEFAULT_CAPABILITIES: CapabilityReport = {
  contractVersion: '1.0.0',
  supportedLocales: ['zh-CN', 'en', 'my'],
  operations: ['RESOLVE', 'DETAIL', 'NEARBY'],
  status: 'OK',
  categoryVocabularyVersion: '1',
};

function normalizeTerm(value: string): string {
  return value.trim().toLowerCase();
}

export class FakeCityLocationService implements CityLocationService {
  private readonly seeded = new Map<string, SeededLocation>();
  private capabilityReport: CapabilityReport;
  private readonly freshnessPolicy: FreshnessPolicy;
  private readonly contractMajor: number;
  private readonly correlationIdFactory: () => string;
  /** 常驻失败注入（每次调用都失败），按操作名。 */
  private readonly failures = new Map<FakeOperation, ProviderFailureCode>();
  /** 一次性失败注入（消费一次即消失）。 */
  private readonly nextFailures = new Map<FakeOperation, ProviderFailureCode>();
  private readonly log: FakeCall[] = [];
  private seq = 0;
  private handshakeState: Promise<ProviderResult<CapabilityReport>> | null = null;

  constructor(config: FakeCityLocationConfig = {}) {
    this.capabilityReport = { ...DEFAULT_CAPABILITIES, ...(config.capabilities ?? {}) };
    this.freshnessPolicy = config.freshnessPolicy ?? DEFAULT_FRESHNESS_POLICY;
    this.contractMajor = config.contractMajor ?? SUPPORTED_CLP_CONTRACT_MAJOR;
    this.correlationIdFactory = config.correlationIdFactory ?? (() => `fake-corr-${(this.seq += 1)}`);
  }

  // -------------------------------------------------------------------------
  // 种子与控制面
  // -------------------------------------------------------------------------

  /** 注册一个位置。重复 locationId 直接抛错 —— 种子写错要立刻知道，不能静默覆盖。 */
  addLocation(seed: FakeLocationSeed): void {
    if (seed.locationId.trim().length === 0) {
      throw new TypeError('FakeCityLocationService: locationId 不得为空。');
    }
    if (this.seeded.has(seed.locationId)) {
      throw new TypeError(`FakeCityLocationService: locationId 重复：${seed.locationId}`);
    }
    const candidate: LocationCandidate = {
      locationId: seed.locationId,
      kind: seed.kind ?? 'PLACE',
      displayName: seed.displayName ?? seed.locationId,
      localName: seed.localName ?? null,
      adminPath: seed.adminPath ?? [],
      coordinates: seed.coordinates ?? null,
      confidence: seed.confidence ?? null,
      provenance: seed.provenance ?? [
        { sourceId: 'fake-seed', sourceType: 'TEST_FIXTURE', observedAt: null, fetchedAt: null },
      ],
      freshness: seed.freshness ?? { status: 'CURRENT', evaluatedAt: new Date() },
    };
    const searchKeys = [
      seed.locationId,
      candidate.displayName,
      ...(candidate.localName === null ? [] : [candidate.localName]),
      ...(seed.aliases ?? []),
    ].map(normalizeTerm);
    this.seeded.set(seed.locationId, {
      candidate,
      searchKeys,
      categories: (seed.categories ?? []).map(normalizeTerm),
    });
  }

  setCapabilities(patch: Partial<CapabilityReport>): void {
    this.capabilityReport = { ...this.capabilityReport, ...patch };
    this.handshakeState = null; // 能力变了，重握手
  }

  setStatus(status: CapabilityStatus): void {
    this.setCapabilities({ status });
  }

  /** 注入常驻失败（传 null 清除）。 */
  setFailure(operation: FakeOperation, code: ProviderFailureCode | null): void {
    if (code === null) {
      this.failures.delete(operation);
      return;
    }
    this.failures.set(operation, code);
  }

  /** 注入一次性失败：下一次该操作返回该失败，之后恢复。 */
  failNext(operation: FakeOperation, code: ProviderFailureCode): void {
    this.nextFailures.set(operation, code);
  }

  clearFailures(): void {
    this.failures.clear();
    this.nextFailures.clear();
  }

  /**
   * 调用轨迹（副本）：记录每次服务方法调用及其归一化结论，含被本地校验拒收的调用。
   * 用于断言「没有做能力探测」/「只调用了一次」这类行为，而不是 provider 交互次数。
   */
  get callLog(): readonly FakeCall[] {
    return [...this.log];
  }

  // -------------------------------------------------------------------------
  // CityLocationService
  // -------------------------------------------------------------------------

  async capabilities(): Promise<ProviderResult<CapabilityReport>> {
    return this.record('capabilities', async () => {
      const injected = this.consumeInjected('capabilities');
      if (injected !== null) return { ok: false, error: injected };
      return {
        ok: true as const,
        value: this.capabilityReport,
        correlationId: this.correlationIdFactory(),
      };
    });
  }

  /** 显式握手（记忆化，与客户端同语义）。 */
  async handshake(): Promise<ProviderResult<CapabilityReport>> {
    return this.handshakeReport();
  }

  async resolve(input: ResolveLocationRequest): Promise<ProviderResult<ResolveOutcome>> {
    return this.record('resolve', () => this.resolveImpl(input));
  }

  async detail(input: LocationDetailRequest): Promise<ProviderResult<LocationCandidate>> {
    return this.record('detail', () => this.detailImpl(input));
  }

  async nearby(input: NearbyRequest): Promise<ProviderResult<readonly LocationCandidate[]>> {
    return this.record('nearby', () => this.nearbyImpl(input));
  }

  // -------------------------------------------------------------------------
  // 实现
  // -------------------------------------------------------------------------

  private handshakeReport(): Promise<ProviderResult<CapabilityReport>> {
    if (this.handshakeState === null) {
      this.handshakeState = this.performHandshake();
    }
    return this.handshakeState;
  }

  private async performHandshake(): Promise<ProviderResult<CapabilityReport>> {
    const raw = await this.capabilities();
    if (!raw.ok) return raw;
    const failure = checkCapabilities(
      raw.value,
      { contractMajor: this.contractMajor },
      { correlationId: raw.correlationId },
    );
    if (failure !== null) return { ok: false, error: failure };
    return { ok: true, value: raw.value, correlationId: raw.correlationId };
  }

  private async resolveImpl(input: ResolveLocationRequest): Promise<ProviderResult<ResolveOutcome>> {
    const parsed = parseResolveRequest(input);
    if (!parsed.ok) return this.invalidRequest('resolve', parsed.issues);
    const request = parsed.value;

    const gate = await this.gate('RESOLVE', request.locale);
    if (gate !== null) return { ok: false, error: gate };

    const injected = this.consumeInjected('resolve');
    if (injected !== null) return { ok: false, error: injected };

    const candidates = [...this.seeded.values()]
      .filter((entry) => this.matches(entry, request.query))
      .map((entry) => this.candidateOf(entry));
    const duplicate = firstDuplicateLocationId(candidates);
    if (duplicate !== null) {
      return { ok: false, error: this.seedIntegrityFailure(duplicate) };
    }
    // 歧义只来自种子重叠（provider 的 ambiguous 提示由客户端契约测试覆盖）。
    const outcome = resolveOutcome(candidates, false);
    if (outcome.status === 'MATCH') {
      const verdict = assessCandidatePolicy(outcome.candidate, this.freshnessPolicy);
      if (!verdict.ok) {
        return {
          ok: false,
          error: this.staleFailure('resolve', verdict.reason, outcome.candidate.locationId),
        };
      }
    }
    return { ok: true, value: outcome, correlationId: this.correlationIdFactory() };
  }

  private async detailImpl(input: LocationDetailRequest): Promise<ProviderResult<LocationCandidate>> {
    const parsed = parseLocationDetailRequest(input);
    if (!parsed.ok) return this.invalidRequest('detail', parsed.issues);
    const request = parsed.value;

    const gate = await this.gate('DETAIL', request.locale);
    if (gate !== null) return { ok: false, error: gate };

    const injected = this.consumeInjected('detail');
    if (injected !== null) return { ok: false, error: injected };

    const entry = this.seeded.get(request.locationId);
    if (entry === undefined) {
      return { ok: false, error: this.notFound('detail', request.locationId) };
    }
    const candidate = this.candidateOf(entry);
    const verdict = assessCandidatePolicy(candidate, this.freshnessPolicy);
    if (!verdict.ok) {
      return { ok: false, error: this.staleFailure('detail', verdict.reason, candidate.locationId) };
    }
    return { ok: true, value: candidate, correlationId: this.correlationIdFactory() };
  }

  private async nearbyImpl(input: NearbyRequest): Promise<ProviderResult<readonly LocationCandidate[]>> {
    const parsed = parseNearbyRequest(input);
    if (!parsed.ok) return this.invalidRequest('nearby', parsed.issues);
    const request = parsed.value;

    const gate = await this.gate('NEARBY', request.locale);
    if (gate !== null) return { ok: false, error: gate };

    const injected = this.consumeInjected('nearby');
    if (injected !== null) return { ok: false, error: injected };

    // 中心必须可定位：给了 locationId 就必须是已注册位置（不编造周边）。
    const centerId = request.center.locationId;
    if (centerId !== undefined && !this.seeded.has(centerId)) {
      return { ok: false, error: this.notFound('nearby', centerId) };
    }

    const wanted = request.categories.map(normalizeTerm);
    const candidates = [...this.seeded.values()]
      .filter((entry) => entry.categories.some((c) => wanted.includes(c)))
      .map((entry) => this.candidateOf(entry));
    const duplicate = firstDuplicateLocationId(candidates);
    if (duplicate !== null) {
      return { ok: false, error: this.seedIntegrityFailure(duplicate) };
    }
    for (const candidate of candidates) {
      const verdict = assessCandidatePolicy(candidate, this.freshnessPolicy);
      if (!verdict.ok) {
        return { ok: false, error: this.staleFailure('nearby', verdict.reason, candidate.locationId) };
      }
    }
    // 空结果集是显式事实，不是错误。
    return { ok: true, value: candidates, correlationId: this.correlationIdFactory() };
  }

  // -------------------------------------------------------------------------
  // 内部
  // -------------------------------------------------------------------------

  /** 检索规则：任一检索词与 query 互为子串（大小写不敏感）。CLP 的检索排序不在本地模拟。 */
  private matches(entry: SeededLocation, query: string): boolean {
    const needle = normalizeTerm(query);
    if (needle.length === 0) return false;
    return entry.searchKeys.some((key) => key.includes(needle) || needle.includes(key));
  }

  /** 每次返回新对象：调用方拿到的是快照，fake 内部状态不受影响。 */
  private candidateOf(entry: SeededLocation): LocationCandidate {
    return {
      ...entry.candidate,
      adminPath: entry.candidate.adminPath.map((a) => ({ ...a })),
      coordinates: entry.candidate.coordinates === null ? null : { ...entry.candidate.coordinates },
      provenance: entry.candidate.provenance.map((p) => ({ ...p })),
      freshness: { ...entry.candidate.freshness },
    };
  }

  private async gate(operation: CapabilityOperation, locale: string): Promise<ProviderFailure | null> {
    const report = await this.handshakeReport();
    if (!report.ok) return report.error;
    return checkCapabilities(
      report.value,
      { contractMajor: this.contractMajor, operation, locale },
      { correlationId: report.correlationId },
    );
  }

  private consumeInjected(operation: FakeOperation): ProviderFailure | null {
    const code = this.nextFailures.get(operation) ?? this.failures.get(operation);
    if (code === undefined) return null;
    if (this.nextFailures.has(operation)) this.nextFailures.delete(operation);
    return providerFailure({
      code,
      message: `fake 注入失败：${operation} → ${code}`,
      correlationId: this.correlationIdFactory(),
      retryable: defaultRetryableFor(code),
      details: { operation, injected: true },
    });
  }

  private staleFailure(operation: FakeOperation, reason: string, locationId: string): ProviderFailure {
    return providerFailure({
      code: 'STALE_OR_INSUFFICIENT',
      message: 'City Location 结果不能作为「当前」事实使用（新鲜度或来源不足）。',
      correlationId: this.correlationIdFactory(),
      details: { operation, reason, locationId },
    });
  }

  private seedIntegrityFailure(locationId: string): ProviderFailure {
    return providerFailure({
      code: 'INTEGRITY_FAILURE',
      message: `fake 种子里出现重复 locationId：${locationId}`,
      correlationId: this.correlationIdFactory(),
      details: { locationId },
    });
  }

  private notFound(operation: FakeOperation, locationId: string): ProviderFailure {
    return providerFailure({
      code: 'NOT_FOUND',
      message: `City Location 无此位置：${locationId}`,
      correlationId: this.correlationIdFactory(),
      details: { operation, locationId },
    });
  }

  private invalidRequest(operation: FakeOperation, issues: readonly string[]): ProviderResult<never> {
    return {
      ok: false,
      error: providerFailure({
        code: 'INVALID_REQUEST',
        message: `city-location ${operation} 请求未通过运行时校验。`,
        correlationId: this.correlationIdFactory(),
        details: { operation, issues },
      }),
    };
  }

  /** 记录一次调用轨迹（成功与失败都记），并把结果原样返回。 */
  private async record<T>(
    operation: FakeOperation,
    produce: () => Promise<ProviderResult<T>>,
  ): Promise<ProviderResult<T>> {
    const result = await produce();
    this.log.push({
      operation,
      correlationId: result.ok ? result.correlationId : result.error.correlationId,
      failureCode: result.ok ? null : result.error.code,
    });
    return result;
  }
}
