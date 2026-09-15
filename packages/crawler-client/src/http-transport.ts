/**
 * 真实 HTTP 传输实现（P2-03 / P2-05）。
 *
 * 职责边界刻意收窄：只做「一次往返」，不做重试、不做错误语义判断、
 * 不把 provider 的响应体解析成业务类型。上面这些全部在 CrawlKitClient 里，
 * 于是同一个客户端的重试/归一化/校验代码路径可以被 fixtures 传输层完整测到。
 *
 * 超时用 AbortController + AbortSignal 实现（P2-05 指定形态），
 * 超时信号与「调用方取消」不做区分 —— 本适配器不提供外部取消语义，
 * 避免把取消伪装成 TIMEOUT 或反之。
 */

import {
  CORRELATION_ID_HEADER,
  CONTRACT_VERSION_HEADER,
  RETRY_AFTER_HEADER,
} from './contract.js';
import {
  joinUrl,
  type CrawlKitTransport,
  type CrawlKitTransportRequest,
  type TransportOutcome,
} from './transport.js';

export interface HttpCrawlKitTransportOptions {
  /** CrawlKit 服务基址，例如 https://crawlkit.internal。 */
  readonly baseUrl: string;
  /** 附加请求头（凭证等）。关联 id / 契约版本头由适配器自己维护。 */
  readonly headers?: Readonly<Record<string, string>>;
  /** 测试注入用；缺省 globalThis.fetch。 */
  readonly fetchImpl?: typeof fetch;
}

export class HttpCrawlKitTransport implements CrawlKitTransport {
  private readonly baseUrl: string;
  private readonly headers: Readonly<Record<string, string>>;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HttpCrawlKitTransportOptions) {
    if (options.baseUrl.trim() === '') {
      throw new Error('HttpCrawlKitTransport 需要 baseUrl —— 生产禁止静默回退 Mock（P0-06）。');
    }
    this.baseUrl = options.baseUrl;
    this.headers = options.headers ?? {};
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async send(request: CrawlKitTransportRequest): Promise<TransportOutcome> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), request.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(joinUrl(this.baseUrl, request.path, request.query), {
        method: request.method,
        headers: {
          accept: 'application/json',
          ...(request.body === undefined ? {} : { 'content-type': 'application/json' }),
          [CORRELATION_ID_HEADER]: request.correlationId,
          ...this.headers,
        },
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
        signal: controller.signal,
      });
    } catch (err) {
      // 超时与网络失败是本层唯一要区分的两件事：前者可重试且语义明确，
      // 后者在 P2-05 归一到 UNAVAILABLE。异常原文只进 message，不冒充语义。
      const message = err instanceof Error ? err.message : String(err);
      if (controller.signal.aborted) {
        return {
          ok: false,
          kind: 'TIMEOUT',
          message: `请求在 ${request.timeoutMs}ms 内未完成：${message}`,
        };
      }
      return { ok: false, kind: 'NETWORK', message };
    } finally {
      clearTimeout(timer);
    }

    const bodyText = await response.text().catch(() => '');
    const headers: Record<string, string> = {};
    // 只透传适配器语义需要的两个头：契约版本（每次调用做版本检查）与限流回退时间。
    for (const name of [CONTRACT_VERSION_HEADER, RETRY_AFTER_HEADER]) {
      const value = response.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    return { ok: true, response: { status: response.status, headers, bodyText } };
  }
}
