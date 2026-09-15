/**
 * 契约测试 fake（P2-03 / P2-06）。
 *
 * MockCrawlerService 不是「另一份抓取实现」，而是 fixtures 传输层 + 真实客户端：
 * 它的响应体是 wire 形状的 JSON 字符串，因此每个用例都在跑真实客户端的
 * 解析、校验、错误归一化代码路径 —— 契约漂移会立刻在测试里暴露。
 *
 * 与生产客户端的两点差别（刻意的）：
 *   - 不重试、不退避、不做失败限流：假服务必须确定性（重试语义由 client 测试
 *     用假 fetch 覆盖，那里才是重试的归属地）；
 *   - 有 fixture 注册/挂起窗口等测试钩子。
 *
 * 生产禁止使用本 fake：组合根的 fail-fast 由 apps/api 负责（P0-06）。
 */

import { createHash } from 'node:crypto';
import { CrawlKitClient, CRAWLKIT_PATHS } from './client.js';
import {
  CRAWLKIT_CONTRACT_VERSION,
  type CrawlEncoding,
  type CrawlItem,
  type CrawlStatus,
  type CrawlKitErrorCode,
  type SourceHealthStatus,
} from './contract.js';
import type {
  CrawlKitTransport,
  CrawlKitTransportRequest,
  TransportOutcome,
} from './transport.js';

export interface MockCrawlFixture {
  readonly url: string;
  /** 抽取正文（CK-02 document.text）。rawHash = SHA-256(text)：与真实内容哈希同前提。 */
  readonly text?: string;
  readonly title?: string;
  /** document.publishedAt；缺省 null = 原文未标注（禁止推断）。 */
  readonly publishedAt?: string | null;
  readonly canonicalUrl?: string;
  readonly items?: readonly CrawlItem[];
  readonly encoding?: CrawlEncoding;
  readonly contentType?: string;
  /** 原始证据引用（CK-02 rawRef）；缺省按内容哈希生成稳定引用。 */
  readonly rawRef?: string;
  /**
   * 结果状态。缺省 SUCCESS —— 本 fake 不做「同内容第二次抓取即 UNCHANGED」
   * 的自动判定：那是 CrawlKit 的语义，用例需要时显式声明。
   */
  readonly status?: CrawlStatus;
  /** status=FAILED 时的 CK-06 错误码；缺省 UNAVAILABLE。 */
  readonly failureCode?: CrawlKitErrorCode;
  readonly failureMessage?: string;
}

interface MockJob {
  readonly jobId: string;
  readonly fixture: MockCrawlFixture | null;
  readonly sourceId: string | null;
  readonly clientRef: string;
  readonly url: string;
  readonly submittedAtMs: number;
}

export interface MockCrawlerOptions {
  readonly pendingWindowMs?: number;
}

/** fixtures 传输层：把注册的 fixture 变成 wire 形状的 JSON 响应。 */
export class MockCrawlKitTransport implements CrawlKitTransport {
  private readonly fixtures = new Map<string, MockCrawlFixture>();
  private readonly jobs = new Map<string, MockJob>();
  private readonly jobIdByClientRef = new Map<string, string>();
  /** 近 7 天滚动窗口的成败记录，供 successRate 计算。 */
  private readonly healthLog = new Map<string, { ok: boolean; at: Date; lastError: string | null }[]>();
  private seq = 0;

  /**
   * 异步窗口期：submit 后前 pendingWindowMs 毫秒内 result 返回 202（QUEUED/RUNNING），
   * 客户端归一为 null —— 下游必须处理「暂无结果」，不得假设提交后立即可取。
   */
  public pendingWindowMs: number;

  constructor(options: MockCrawlerOptions = {}) {
    this.pendingWindowMs = options.pendingWindowMs ?? 0;
  }

  addFixture(fixture: MockCrawlFixture): void {
    this.fixtures.set(fixture.url, fixture);
  }

  reset(): void {
    this.fixtures.clear();
    this.jobs.clear();
    this.jobIdByClientRef.clear();
    this.healthLog.clear();
    this.seq = 0;
  }

  private static envelope(status: number, body: unknown): TransportOutcome {
    return { ok: true, response: { status, headers: {}, bodyText: JSON.stringify(body) } };
  }

  async send(request: CrawlKitTransportRequest): Promise<TransportOutcome> {
    if (request.method === 'POST' && request.path === CRAWLKIT_PATHS.submissions) {
      return this.submit(request);
    }
    if (request.method === 'GET' && request.path.startsWith(`${CRAWLKIT_PATHS.submissions}/`)) {
      return this.result(request.path.slice(CRAWLKIT_PATHS.submissions.length + 1));
    }
    if (request.method === 'GET' && request.path === CRAWLKIT_PATHS.sourceHealth) {
      return MockCrawlKitTransport.envelope(200, this.healthRows());
    }
    if (request.method === 'GET' && request.path === CRAWLKIT_PATHS.capabilities) {
      return MockCrawlKitTransport.envelope(200, {
        contractVersion: CRAWLKIT_CONTRACT_VERSION,
        acquisitionModes: ['HTTP'],
        status: 'OK',
      });
    }
    return MockCrawlKitTransport.envelope(404, {
      code: 'INVALID_REQUEST',
      message: `mock 未实现的路由：${request.method} ${request.path}`,
    });
  }

  private submit(request: CrawlKitTransportRequest): TransportOutcome {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const url = typeof body['url'] === 'string' ? body['url'] : '';
    const sourceId = typeof body['sourceId'] === 'string' ? body['sourceId'] : null;
    const clientRef = typeof body['clientRef'] === 'string' ? body['clientRef'] : '';

    // clientRef 幂等：同一 clientRef 重复提交返回同一个 job（EXT-CRAWLKIT CK-01 要求）。
    const existing = this.jobIdByClientRef.get(clientRef);
    if (existing !== undefined) {
      return MockCrawlKitTransport.envelope(200, { jobId: existing, status: 'QUEUED' });
    }

    this.seq += 1;
    const jobId = `job-${this.seq}`;
    const fixture = this.fixtures.get(url) ?? null;
    const job: MockJob = {
      jobId,
      fixture,
      sourceId,
      clientRef,
      url,
      submittedAtMs: Date.now(),
    };
    this.jobs.set(jobId, job);
    this.jobIdByClientRef.set(clientRef, jobId);
    if (sourceId !== null) {
      // 技术健康记录：FAILED（含未注册 fixture 的不可达）记为失败，SUCCESS/UNCHANGED 记为成功
      // （CK-04 是技术健康，不是编辑可信度）。
      const ok = fixture !== null && (fixture.status ?? 'SUCCESS') !== 'FAILED';
      this.recordHealth(sourceId, ok, ok ? null : (fixture?.failureCode ?? 'UNAVAILABLE'));
    }
    return MockCrawlKitTransport.envelope(200, { jobId, status: 'QUEUED' });
  }

  private result(jobId: string): TransportOutcome {
    const job = this.jobs.get(jobId);
    if (!job) {
      return MockCrawlKitTransport.envelope(404, {
        code: 'INVALID_REQUEST',
        message: `mock 未登记的 jobId：${jobId}`,
      });
    }
    if (this.pendingWindowMs > 0 && Date.now() - job.submittedAtMs < this.pendingWindowMs) {
      return MockCrawlKitTransport.envelope(202, { jobId, status: 'RUNNING' });
    }
    return MockCrawlKitTransport.envelope(200, this.wireResult(job));
  }

  private wireResult(job: MockJob): Record<string, unknown> {
    const fixture = job.fixture;
    if (fixture === null) {
      // 未注册 fixture：假服务当作「目标不可达」，如实给出结构化失败（不编造内容）。
      return {
        jobId: job.jobId,
        clientRef: job.clientRef,
        sourceId: job.sourceId,
        url: job.url,
        status: 'FAILED',
        fetchedAt: new Date().toISOString(),
        contentType: '',
        rawRef: null,
        rawHash: '',
        error: {
          code: 'UNAVAILABLE',
          message: `mock 未注册 fixture：${job.url}`,
        },
      };
    }

    const text = fixture.text ?? '';
    const rawHash = createHash('sha256').update(text).digest('hex');
    const status = fixture.status ?? 'SUCCESS';
    return {
      jobId: job.jobId,
      clientRef: job.clientRef,
      ...(job.sourceId === null ? {} : { sourceId: job.sourceId }),
      url: job.url,
      status,
      fetchedAt: new Date().toISOString(),
      contentType: fixture.contentType ?? 'text/html',
      rawRef: fixture.rawRef ?? `mock://blob/${rawHash.slice(0, 16)}`,
      rawHash,
      encoding: fixture.encoding ?? { detected: 'unicode', confidence: 1 },
      document: {
        title: fixture.title ?? null,
        text,
        publishedAt: fixture.publishedAt ?? null,
        canonicalUrl: fixture.canonicalUrl ?? null,
      },
      items: fixture.items ?? [],
      ...(status === 'FAILED'
        ? {
            error: {
              code: fixture.failureCode ?? 'UNAVAILABLE',
              message: fixture.failureMessage ?? `mock fixture 声明抓取失败：${job.url}`,
            },
          }
        : {}),
    };
  }

  private recordHealth(sourceId: string, ok: boolean, lastError: string | null): void {
    const log = this.healthLog.get(sourceId) ?? [];
    log.push({ ok, at: new Date(), lastError });
    // 保留近 7 天
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    this.healthLog.set(
      sourceId,
      log.filter((e) => e.at.getTime() >= cutoff),
    );
  }

  private healthRows(): readonly Record<string, unknown>[] {
    return [...this.healthLog.entries()].map(([sourceId, log]) => {
      const successes = log.filter((e) => e.ok);
      const successRate = log.length === 0 ? 0 : successes.length / log.length;
      // 连续失败：从最新记录往前数，直到遇到一次成功
      let consecutiveFail = 0;
      for (let i = log.length - 1; i >= 0; i -= 1) {
        if (log[i]?.ok) break;
        consecutiveFail += 1;
      }
      const lastSuccess = successes[successes.length - 1]?.at ?? null;
      const lastError = log[log.length - 1]?.lastError ?? null;
      const status: SourceHealthStatus =
        log.length === 0 ? 'UNKNOWN' : consecutiveFail === 0 ? 'OK' : 'DEGRADED';
      return {
        sourceId,
        status,
        successRate,
        consecutiveFail,
        lastSuccessAt: lastSuccess === null ? null : lastSuccess.toISOString(),
        ...(lastError === null ? {} : { lastError }),
      };
    });
  }
}

/**
 * 测试/开发用抓取服务 fake。
 *
 * 走真实的 CrawlKitClient（解析/校验/归一化），只是传输层换成 fixtures。
 */
export class MockCrawlerService extends CrawlKitClient {
  private readonly mockTransport: MockCrawlKitTransport;

  constructor(options: MockCrawlerOptions = {}) {
    const transport = new MockCrawlKitTransport(options);
    // 关联 id 走确定性序列：用例断言失败关联 id 时可预期。
    const correlationSeq = { n: 0 };
    super({
      transport,
      // 假服务确定性优先：不重试、不退避（重试由 client 的专项测试覆盖）。
      retry: { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
      newCorrelationId: () => `mock-corr-${(correlationSeq.n += 1)}`,
    });
    this.mockTransport = transport;
  }

  addFixture(fixture: MockCrawlFixture): void {
    this.mockTransport.addFixture(fixture);
  }

  reset(): void {
    this.mockTransport.reset();
  }

  get pendingWindowMs(): number {
    return this.mockTransport.pendingWindowMs;
  }

  set pendingWindowMs(ms: number) {
    this.mockTransport.pendingWindowMs = ms;
  }
}
