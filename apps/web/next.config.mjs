/** @type {import('next').NextConfig} */
const nextConfig = {
  // 工作区包以源码直发（exports 指 .ts），让 Next 转译它们
  transpilePackages: ['@xcrossify/core', '@xcrossify/translate', '@xcrossify/assistant', '@xcrossify/publish'],
  async redirects() {
    return [
      // P4-03：无 locale 前缀的根路径确定性重定向到默认 locale。
      // 默认值与 app/i18n/config.ts 的 DEFAULT_LOCALE（'zh-CN'）一致，
      // 由 apps/web/tests/i18n.test.ts 锚定。
      { source: '/', destination: '/zh-CN', permanent: false },
    ];
  },
};

export default nextConfig;
