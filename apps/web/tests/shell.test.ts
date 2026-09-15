/**
 * P4-03 Bilingual Web Shell — 外壳渲染冒烟测试（对齐 L3 P4-03「Tests first」：
 * route/render tests for zh-CN/en and unsupported locale）。
 *
 * 直接调用 server component 函数取得 JSX 元素后用 react-dom/server 渲染，
 * 无需启动 Next 运行时；未支持 locale 走 notFound()，以 digest 断言 404 语义。
 */
import { createElement, type ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import LocaleLayout from '../app/[lang]/layout';
import HomePage from '../app/[lang]/page';
import { en, zhCN } from '../app/i18n';

const params = (lang: string): Promise<{ lang: string }> => Promise.resolve({ lang });

async function renderHome(lang: string, searchParams: Record<string, string> = {}): Promise<string> {
  const element = await HomePage({ params: params(lang), searchParams: Promise.resolve(searchParams) });
  return renderToString(element);
}

async function renderShell(lang: string, children: ReactNode = null): Promise<string> {
  const element = await LocaleLayout({ children, params: params(lang) });
  return renderToString(element);
}

/** 任务优先外壳的三个占位区块（P4-04 接线）。 */
const SHELL_SLOTS = ['quick-actions', 'task-progress', 'resume'] as const;

function assertNotFound(err: unknown): void {
  const digest = (err as { digest?: unknown } | null)?.digest;
  expect(typeof digest === 'string' && /404|NEXT_NOT_FOUND/.test(digest), `digest=${String(digest)}`).toBe(true);
}

describe('P4-03 双语外壳渲染：zh-CN / en', () => {
  it('zh-CN 首页渲染任务优先区块：Quick Actions / 任务进度 / Resume 占位齐全', async () => {
    const html = await renderHome('zh-CN');
    expect(html).toContain(zhCN.home.heading);
    expect(html).toContain(zhCN.home.tagline);
    for (const slot of SHELL_SLOTS) {
      expect(html, `缺少占位区块 ${slot}`).toContain(`data-shell-slot="${slot}"`);
    }
  });

  it('en 首页同构（同一组件树），文案随字典切换', async () => {
    const html = await renderHome('en');
    expect(html).toContain(en.home.heading);
    expect(html).toContain(en.home.tagline);
    expect(html).not.toContain(zhCN.home.heading);
    for (const slot of SHELL_SLOTS) {
      expect(html, `缺少占位区块 ${slot}`).toContain(`data-shell-slot="${slot}"`);
    }
  });

  it('html lang 随 locale 变化，语言切换链接指向另一 locale', async () => {
    const zhHtml = await renderShell('zh-CN', createElement('p', null, 'child'));
    expect(zhHtml).toContain('<html lang="zh-CN"');
    expect(zhHtml).toContain(zhCN.meta.title);
    expect(zhHtml).toContain(zhCN.nav.home);
    expect(zhHtml).toContain(zhCN.nav.switchToOtherLocale);
    expect(zhHtml).toContain('href="/en"');
    expect(zhHtml).toContain('<p>child</p>');

    const enHtml = await renderShell('en', createElement('p', null, 'child'));
    expect(enHtml).toContain('<html lang="en"');
    expect(enHtml).toContain(en.nav.home);
    expect(enHtml).toContain('href="/zh-CN"');
  });

  it('未支持 locale：page 与 layout 确定性 404（notFound），不渲染内容', async () => {
    for (const bad of ['fr', 'zh', 'en-US', '']) {
      try {
        await HomePage({ params: params(bad), searchParams: Promise.resolve({}) });
        expect.unreachable(`page 应对非法 locale 404: ${bad}`);
      } catch (err) {
        assertNotFound(err);
      }
      try {
        await LocaleLayout({ children: null, params: params(bad) });
        expect.unreachable(`layout 应对非法 locale 404: ${bad}`);
      } catch (err) {
        assertNotFound(err);
      }
    }
  });
});
