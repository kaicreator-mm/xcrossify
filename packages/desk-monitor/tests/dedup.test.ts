import { describe, expect, it } from 'vitest';
import { MockCrawlerService, unwrap } from '@xcrossify/crawler-client';
import {
  Deduplicator,
  MIN_FINGERPRINT_TOKENS,
  fingerprintTokens,
} from '../src/index.js';

/**
 * Deduplicator —— 同事件多来源归并，输出「独立来源数」。
 * 分层判定的交叉印证数全部来自这里，因此它自身的防线（弱指纹/日期/同源）
 * 必须用测试锁死：这里放水，B/C 类两源交叉就是纸面约束。
 */

function hashOf(s: string): string {
  // 测试里只需唯一键，不做真哈希（避免每个用例引入 crypto 噪音）。
  return `h-${s.length}-${s.codePointAt(0) ?? 0}-${s.codePointAt(s.length - 1) ?? 0}`;
}

const EVENT_A_SRC1 = {
  sourceId: 'media-1',
  title: 'Muse border gate closed after incident',
  rawText:
    'Published: 2026-08-05\n' +
    'The Muse border gate was closed on Tuesday after a security incident near the checkpoint. ' +
    'Trucks carrying agricultural exports were stopped at the gate since early morning. ' +
    'Local traders said hundreds of vehicles are waiting on both sides.',
  publishedAt: '2026-08-05',
};

// 同一事件的另一家报道：措辞不同、关键实体与数字重合。
const EVENT_A_SRC2 = {
  sourceId: 'media-2',
  title: 'Security incident shuts Muse border gate',
  rawText:
    'Muse: The border gate at Muse was shut on Tuesday following a security incident. ' +
    'Hundreds of trucks with agricultural exports are waiting near the checkpoint, traders said. ' +
    'Vehicles have been stopped since early morning.',
  publishedAt: '2026-08-05',
};

const EVENT_B = {
  sourceId: 'media-3',
  title: 'Central bank raises interest rate',
  rawText:
    'The central bank announced on Monday that the policy interest rate will rise by 50 basis points. ' +
    'Commercial banks must adjust their lending rates within two weeks.',
  publishedAt: '2026-08-04',
};

describe('Deduplicator — 同事件归并', () => {
  it('同一事件的不同来源报道归并为一个聚类，独立来源数 = 2', () => {
    const d = new Deduplicator();
    const c1 = d.add({ ...EVENT_A_SRC1, rawHash: hashOf(EVENT_A_SRC1.rawText) });
    const c2 = d.add({ ...EVENT_A_SRC2, rawHash: hashOf(EVENT_A_SRC2.rawText) });
    expect(c2.key).toBe(c1.key);
    expect(c2.independentSourceCount).toBe(2);
    expect(c2.sourceIds).toEqual(['media-1', 'media-2']);
  });

  it('不同事件不互归并', () => {
    const d = new Deduplicator();
    const c1 = d.add({ ...EVENT_A_SRC1, rawHash: hashOf(EVENT_A_SRC1.rawText) });
    const c3 = d.add({ ...EVENT_B, rawHash: hashOf(EVENT_B.rawText) });
    expect(c3.key).not.toBe(c1.key);
    expect(c3.independentSourceCount).toBe(1);
  });

  it('同一来源同一事件重复抓取：独立来源数不膨胀', () => {
    const d = new Deduplicator();
    d.add({ ...EVENT_A_SRC1, rawHash: hashOf(EVENT_A_SRC1.rawText) });
    const again = d.add({ ...EVENT_A_SRC1, rawHash: hashOf(EVENT_A_SRC1.rawText) });
    expect(again.independentSourceCount).toBe(1);
  });

  it('同一来源同日期换措辞重发同一事件：不计为新的独立来源', () => {
    const d = new Deduplicator();
    d.add({ ...EVENT_A_SRC1, rawHash: hashOf(EVENT_A_SRC1.rawText) });
    // 同源同日期、内容略改（编辑更新）—— 不是交叉印证。
    const edited = d.add({
      sourceId: 'media-1',
      rawHash: 'h-edited-1',
      title: 'Muse border gate closed after security incident (updated)',
      rawText:
        'The Muse border gate remained closed on Tuesday after a security incident near the checkpoint. ' +
        'Hundreds of trucks carrying agricultural exports are waiting. Traders said vehicles stopped since morning.',
      publishedAt: '2026-08-05',
    });
    expect(edited.independentSourceCount).toBe(1);
  });

  it('弱指纹内容（不足语汇下限）拒绝跨源归并，各自成类', () => {
    const d = new Deduplicator();
    const weak1 = d.add({
      sourceId: 'media-1',
      rawHash: 'w1',
      title: null,
      rawText: 'news update',
      publishedAt: '2026-08-05',
    });
    const weak2 = d.add({
      sourceId: 'media-2',
      rawHash: 'w2',
      title: null,
      rawText: 'news update',
      publishedAt: '2026-08-05',
    });
    expect(fingerprintTokens('news update').length).toBeLessThan(MIN_FINGERPRINT_TOKENS);
    expect(weak2.key).not.toBe(weak1.key);
  });

  it('日期防线：指纹相近但原文日期不同的报道不归并', () => {
    const d = new Deduplicator();
    const first = d.add({ ...EVENT_A_SRC1, rawHash: hashOf(EVENT_A_SRC1.rawText) });
    // 内容几乎相同，但原文标注的是另一个日期 —— 视为另一次事件，不互吞。
    const otherDay = d.add({
      ...EVENT_A_SRC2,
      rawHash: 'h-other-day',
      publishedAt: '2026-07-20',
    });
    expect(otherDay.key).not.toBe(first.key);
  });

  it('空标题 + 空正文不参与跨源归并（防空标题互相吞并）', () => {
    const d = new Deduplicator();
    const a = d.add({ sourceId: 's1', rawHash: 'e1', title: null, rawText: '', publishedAt: null });
    const b = d.add({ sourceId: 's2', rawHash: 'e2', title: null, rawText: '', publishedAt: null });
    expect(b.key).not.toBe(a.key);
  });

  it('指纹提取：噪声行与虚词被剔除，数字保留', () => {
    const tokens = fingerprintTokens(
      'Published: 2026-08-05\nThe official rate is 2100 kyat per dollar',
    );
    expect(tokens).not.toContain('the');
    expect(tokens).toContain('2100');
    expect(tokens).toContain('kyat');
    // 噪声行整行剔除
    expect(tokens.join(' ')).not.toContain('published');
  });
});

describe('MockCrawlerService 消费形态确认', () => {
  it('UNCHANGED 语义由内容哈希承载：同一内容再次抓取得到相同 rawHash', async () => {
    const crawler = new MockCrawlerService();
    crawler.addFixture({ url: 'https://example.com/a', text: '<p>same</p>' });
    const j1 = unwrap(await crawler.submit({ sourceId: 's', url: 'https://example.com/a' }));
    const j2 = unwrap(await crawler.submit({ sourceId: 's', url: 'https://example.com/a' }));
    const r1 = unwrap(await crawler.result(j1.jobId));
    const r2 = unwrap(await crawler.result(j2.jobId));
    expect(r1?.rawHash).toBeTruthy();
    expect(r1?.rawHash).toBe(r2?.rawHash);
  });
});
