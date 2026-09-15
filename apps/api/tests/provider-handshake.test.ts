/**
 * P2-02 / P2-03 — 组合根能力握手（boot 阶段）测试。
 *
 * 正向路径用本地 node:http fake 提供方驱动真实 HTTP 适配器
 * （HttpCrawlKitTransport / YishuClient 的真实 fetch 代码路径，不打外部网络），
 * 同时验证认证头（TRANSLATION_AUTH_HEADER / CRAWLER_AUTH_HEADER）随请求下发；
 * 失败路径用不可达端点与不兼容契约验证：握手失败 → CompositionError，
 * 信息含 EXT-* 提示与跳过开关；dev 可显式跳过握手。全程不依赖外部系统。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { YISHU_CONTRACT_VERSION } from '@xcrossify/translation-client';
import { CompositionError, compose } from '../src/index.js';

/** CrawlKit CK-05 能力发现响应（契约 major 1，与消费方兼容）。 */
const CRAWLKIT_CAPS = {
  contractVersion: '1.0.0',
  acquisitionModes: ['web', 'browser'],
  status: 'OK',
} as const;

/** YISHU YS-04/YS-05 能力发现响应（消费方白名单契约版本）。 */
const YISHU_CAPS = {
  contractVersion: YISHU_CONTRACT_VERSION,
  supportedPairs: [{ sourceLang: 'zh-CN', targetLang: 'my' }],
  tones: ['DIRECT', 'FORMAL', 'POLITE'],
} as const;

/** City Location CLP-06 能力发现响应（P4-02 注入位随生产握手一并检查）。 */
const CLP_CAPS = {
  contractVersion: '1.0.0',
  supportedLocales: ['zh-CN', 'en', 'my'],
  operations: ['RESOLVE', 'DETAIL', 'NEARBY'],
  status: 'OK',
  categoryVocabularyVersion: '1',
} as const;

/** discard 端口 —— 本机必然拒绝连接，用于「提供方不可达」失败路径。 */
const DEAD_ENDPOINT = 'http://127.0.0.1:9';

function jsonServer(payload: unknown, onRecord?: (req: IncomingMessage) => void): Server {
  return createServer((req, res) => {
    onRecord?.(req);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address !== null && typeof address === 'object') {
        resolve(`http://127.0.0.1:${address.port}`);
      } else {
        reject(new Error('无法获取测试服务器端口'));
      }
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

describe('能力握手成功路径（本地 fake 提供方，真实 HTTP 适配器）', () => {
  let crawlServer: Server;
  let yishuServer: Server;
  let clpServer: Server;
  let crawlEndpoint = '';
  let yishuEndpoint = '';
  let clpEndpoint = '';
  let crawlAuthSeen: string | undefined;
  let yishuAuthSeen: string | undefined;

  beforeAll(async () => {
    crawlServer = jsonServer(CRAWLKIT_CAPS, (req) => {
      crawlAuthSeen = req.headers['x-ck-key'];
    });
    yishuServer = jsonServer(YISHU_CAPS, (req) => {
      yishuAuthSeen = req.headers['authorization'];
    });
    clpServer = jsonServer(CLP_CAPS);
    [crawlEndpoint, yishuEndpoint, clpEndpoint] = await Promise.all([
      listen(crawlServer),
      listen(yishuServer),
      listen(clpServer),
    ]);
  });

  afterAll(async () => {
    await Promise.all([close(crawlServer), close(yishuServer), close(clpServer)]);
  });

  it('生产组合 + 兼容提供方 → 握手通过，认证头随请求下发', async () => {
    const comp = compose({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/mm',
      CRAWLER_SERVICE_URL: crawlEndpoint,
      TRANSLATION_SERVICE_URL: yishuEndpoint,
      CITY_LOCATION_SERVICE_URL: clpEndpoint,
      CRAWLER_AUTH_HEADER: 'X-Ck-Key: ck-secret',
      TRANSLATION_AUTH_HEADER: 'Bearer yishu-token',
    });
    await expect(comp.verifyProviderCapabilities()).resolves.toBeUndefined();
    expect(crawlAuthSeen).toBe('ck-secret');
    expect(yishuAuthSeen).toBe('Bearer yishu-token');
    await comp.close();
  });
});

describe('能力握手失败路径（fail-fast + 可操作错误）', () => {
  it('提供方不可达 → CompositionError 点名 EXT-CRAWLKIT / EXT-YISHU 与跳过开关', async () => {
    const comp = compose({
      NODE_ENV: 'development',
      CRAWLER_SERVICE_URL: DEAD_ENDPOINT,
      TRANSLATION_SERVICE_URL: DEAD_ENDPOINT,
    });
    try {
      await comp.verifyProviderCapabilities();
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(CompositionError);
      const message = (err as Error).message;
      expect(message).toContain('EXT-CRAWLKIT');
      expect(message).toContain('EXT-YISHU');
      expect(message).toContain('SKIP_PROVIDER_CAPABILITY_CHECK');
    }
    await comp.close();
  }, 20_000);

  it('CrawlKit 契约版本不兼容 → 握手失败 CONTRACT_MISMATCH（不降级启动）', async () => {
    const badServer = jsonServer({ ...CRAWLKIT_CAPS, contractVersion: '2.0.0' });
    const endpoint = await listen(badServer);
    const comp = compose({ NODE_ENV: 'development', CRAWLER_SERVICE_URL: endpoint });
    try {
      await comp.verifyProviderCapabilities();
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(CompositionError);
      const message = (err as Error).message;
      expect(message).toContain('CONTRACT_MISMATCH');
      expect(message).toContain('EXT-CRAWLKIT');
    } finally {
      await close(badServer);
      await comp.close();
    }
  });

  it('dev 设置 SKIP_PROVIDER_CAPABILITY_CHECK=1 → 握手 no-op（不可达也不失败）', async () => {
    const comp = compose({
      NODE_ENV: 'development',
      CRAWLER_SERVICE_URL: DEAD_ENDPOINT,
      TRANSLATION_SERVICE_URL: DEAD_ENDPOINT,
      SKIP_PROVIDER_CAPABILITY_CHECK: '1',
    });
    await expect(comp.verifyProviderCapabilities()).resolves.toBeUndefined();
    await comp.close();
  }, 20_000);
});
