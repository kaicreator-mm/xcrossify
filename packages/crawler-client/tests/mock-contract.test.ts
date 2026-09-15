import { describe, expect, it } from 'vitest';
import {
  CRAWLKIT_CONTRACT_VERSION,
  MockCrawlerService,
  documentTextOf,
  unwrap,
} from '../src/index.js';

/**
 * 契约测试 fake（P2-06）。
 *
 * MockCrawlerService 的响应体是 wire 形状的 JSON，经真实 CrawlKitClient 解析 ——
 * 因此这些用例同时在验证两件事：
 *   1. 本项目消费的交互语义（成功/失败/未变更、无日期不推断、健康、幂等）；
 *   2. fake 本身与消费方契约一致（fake 漂移会让用例直接失败）。
 */

describe('MockCrawlerService —— 消费方契约语义', () => {
  it('SUCCESS：给出正文、内容哈希与可寻址原始证据', async () => {
    const crawler = new MockCrawlerService();
    crawler.addFixture({ url: 'https://example.mm/news', text: '<html>ok</html>' });
    const { jobId } = unwrap(await crawler.submit({ sourceId: 's1', url: 'https://example.mm/news' }));
    const r = unwrap(await crawler.result(jobId));

    expect(r?.status).toBe('SUCCESS');
    expect(documentTextOf(r!)).toBe('<html>ok</html>');
    expect(r?.rawHash).toHaveLength(64);
    expect(r?.rawRef).toBeTruthy();
    expect(r?.contentType).toBe('text/html');
  });

  it('publishedAt 无法确定时为 null，不推断', async () => {
    const crawler = new MockCrawlerService();
    crawler.addFixture({
      url: 'https://example.mm/undated',
      text: '<html/>',
      items: [{ title: '近日某通知', url: 'https://x', publishedAt: null, excerpt: null }],
    });
    const { jobId } = unwrap(await crawler.submit({ sourceId: 's2', url: 'https://example.mm/undated' }));
    const r = unwrap(await crawler.result(jobId));
    expect(r?.items[0]?.publishedAt).toBeNull();
  });

  it('未注册 fixture：结构化失败（UNAVAILABLE），不编造内容', async () => {
    const crawler = new MockCrawlerService();
    const { jobId } = unwrap(await crawler.submit({ sourceId: 's', url: 'https://gone.mm' }));
    const r = unwrap(await crawler.result(jobId));
    expect(r?.status).toBe('FAILED');
    expect(r?.error?.code).toBe('UNAVAILABLE');
    // 失败结果不承诺内容哈希：空串，而不是凭空造一个哈希
    expect(r?.rawHash).toBe('');
  });

  it('fixture 声明 CAPTCHA 失败：归一化到语义拒绝，provider 原始码保留', async () => {
    const crawler = new MockCrawlerService();
    crawler.addFixture({
      url: 'https://captcha.mm',
      text: '',
      status: 'FAILED',
      failureCode: 'CAPTCHA_OR_HUMAN_REQUIRED',
      failureMessage: '需要人工验证',
    });
    const { jobId } = unwrap(await crawler.submit({ sourceId: 's', url: 'https://captcha.mm' }));
    const r = unwrap(await crawler.result(jobId));
    expect(r?.error?.code).toBe('INVALID_REQUEST');
    expect(r?.error?.providerCode).toBe('CAPTCHA_OR_HUMAN_REQUIRED');
  });

  it('pendingWindowMs 内暂无结果（value 为 null），窗口过后可取', async () => {
    const crawler = new MockCrawlerService();
    crawler.pendingWindowMs = 50;
    crawler.addFixture({ url: 'https://example.mm/a', text: '<html/>' });
    const { jobId } = unwrap(await crawler.submit({ sourceId: 's1', url: 'https://example.mm/a' }));
    expect(unwrap(await crawler.result(jobId))).toBeNull();
    await new Promise((r) => setTimeout(r, 60));
    expect(unwrap(await crawler.result(jobId))?.status).toBe('SUCCESS');
  });

  it('同一 clientRef 重复提交返回同一个 job（CK-01 幂等前提）', async () => {
    const crawler = new MockCrawlerService();
    crawler.addFixture({ url: 'https://example.mm/a', text: 'x' });
    const first = unwrap(await crawler.submit({ sourceId: 's', url: 'https://example.mm/a', clientRef: 'ref-1' }));
    const second = unwrap(await crawler.submit({ sourceId: 's', url: 'https://example.mm/a', clientRef: 'ref-1' }));
    expect(second.jobId).toBe(first.jobId);
  });

  it('zawgyi 编码 fixture 让下游开发期即撞到非 unicode 路径', async () => {
    const crawler = new MockCrawlerService();
    crawler.addFixture({
      url: 'https://old.mm',
      text: 'zawgyi-bytes',
      encoding: { detected: 'zawgyi', confidence: 0.9 },
    });
    const { jobId } = unwrap(await crawler.submit({ sourceId: 's', url: 'https://old.mm' }));
    const r = unwrap(await crawler.result(jobId));
    expect(r?.encoding.detected).toBe('zawgyi');
  });

  it('能力声明与消费方契约版本一致', async () => {
    const crawler = new MockCrawlerService();
    const caps = unwrap(await crawler.capabilities());
    expect(caps.contractVersion).toBe(CRAWLKIT_CONTRACT_VERSION);
    expect(caps.acquisitionModes.length).toBeGreaterThan(0);
  });
});

describe('MockCrawlerService —— 源站技术健康（CK-04）', () => {
  it('successRate 是滚动窗口，不是最后一次成败', async () => {
    const crawler = new MockCrawlerService();
    crawler.addFixture({ url: 'https://ok.mm', text: 'x' });
    await crawler.submit({ sourceId: 's', url: 'https://ok.mm' });
    await crawler.submit({ sourceId: 's', url: 'https://ok.mm' });
    await crawler.submit({ sourceId: 's', url: 'https://gone.mm' });

    const h = unwrap(await crawler.health()).find((x) => x.sourceId === 's');
    expect(h?.successRate).toBeCloseTo(2 / 3, 5);
    expect(h?.consecutiveFail).toBe(1);
    expect(h?.status).toBe('DEGRADED');
  });

  it('连续失败在成功后清零', async () => {
    const crawler = new MockCrawlerService();
    crawler.addFixture({ url: 'https://ok.mm', text: 'x' });
    await crawler.submit({ sourceId: 's', url: 'https://gone.mm' });
    await crawler.submit({ sourceId: 's', url: 'https://gone.mm' });
    let h = unwrap(await crawler.health()).find((x) => x.sourceId === 's');
    expect(h?.consecutiveFail).toBe(2);

    await crawler.submit({ sourceId: 's', url: 'https://ok.mm' });
    h = unwrap(await crawler.health()).find((x) => x.sourceId === 's');
    expect(h?.consecutiveFail).toBe(0);
  });
});
