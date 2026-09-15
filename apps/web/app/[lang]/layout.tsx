import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getDictionary, isLocale, LOCALES, localePath, type Locale } from '../i18n';

/**
 * P4-03 Bilingual Web Shell — 根布局（app/[lang]，官方 i18n 路由模式）。
 *
 * zh-CN 与 en 共用同一组件树与路由（app/[lang]/...），仅字典不同，
 * 不按语言复制页面。未支持 locale 确定性 404（铁律 6）。
 * `<html lang>` 由本布局注入，保证 SEO/无障碍语义。
 */

export function generateStaticParams(): Array<{ lang: Locale }> {
  return LOCALES.map((lang) => ({ lang }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ lang: string }>;
}): Promise<Metadata> {
  const { lang } = await params;
  if (!isLocale(lang)) return {};
  const dict = getDictionary(lang);
  return { title: dict.meta.title, description: dict.meta.description };
}

export default async function LocaleLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ lang: string }>;
}) {
  const { lang } = await params;
  if (!isLocale(lang)) notFound();
  const locale: Locale = lang;
  const dict = getDictionary(locale);

  const otherLocales = LOCALES.filter((candidate) => candidate !== locale);

  return (
    <html lang={locale}>
      <body style={{ fontFamily: 'system-ui, sans-serif', margin: 0, padding: 24 }}>
        <header style={{ borderBottom: '1px solid #ddd', marginBottom: 24, paddingBottom: 12 }}>
          <a href={localePath(locale)} style={{ color: 'inherit', textDecoration: 'none' }}>
            <strong>{dict.meta.title}</strong>
          </a>
          <nav style={{ display: 'inline-flex', gap: 16, marginLeft: 24 }}>
            <a href={localePath(locale)}>{dict.nav.home}</a>
            {otherLocales.map((other) => (
              <a key={other} href={localePath(other)} hrefLang={other}>
                {dict.nav.switchToOtherLocale}
              </a>
            ))}
          </nav>
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
