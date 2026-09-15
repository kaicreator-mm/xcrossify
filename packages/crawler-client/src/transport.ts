/**
 * 传输层端口。
 *
 * 分成传输层与客户端两层的目的（P2-06 消费方契约测试）：
 *   client（重试/关联 id/版本检查/归一化/校验）只依赖本端口的「状态码 + 原始响应体」，
 *   因此契约测试可以直接用 fixtures 传输层跑真实的解析与归一化代码路径，
 *   也可以注入假的 fetch 验证超时与网络失败的映射 —— 全程不打真实网络。
 *
 * 传输层不做重试、不做语义判断：它只负责「把一次 HTTP 往返的结果如实带回来」，
 * 超时通过 AbortSignal 实现并报为 TIMEOUT，网络错误报为 NETWORK，其余不解释。
 */

export interface CrawlKitTransportRequest {
  readonly method: 'GET' | 'POST';
  /** 以 '/' 开头的路径（不含 baseUrl）。 */
  readonly path: string;
  readonly query?: Readonly<Record<string, string>> | undefined;
  /** 请求体对象；由传输层序列化。 */
  readonly body?: unknown;
  readonly correlationId: string;
  readonly timeoutMs: number;
}

export interface CrawlKitTransportResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  /** 原始响应体文本。空串表示无响应体。 */
  readonly bodyText: string;
}

export type TransportOutcome =
  | { readonly ok: true; readonly response: CrawlKitTransportResponse }
  | {
      readonly ok: false;
      /** TIMEOUT = 本次请求超出 timeoutMs 被中止；NETWORK = 连接层失败。 */
      readonly kind: 'TIMEOUT' | 'NETWORK';
      readonly message: string;
    };

export interface CrawlKitTransport {
  send(request: CrawlKitTransportRequest): Promise<TransportOutcome>;
}

export function joinUrl(baseUrl: string, path: string, query?: Readonly<Record<string, string>>): string {
  const base = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
  const url = new URL(`${base}${path}`);
  for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v);
  return url.toString();
}
