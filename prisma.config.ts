import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  datasource: {
    // 生产经环境变量注入；开发期未配置时 prisma db push 会提示，不影响 typecheck/tests。
    url: process.env.DATABASE_URL ?? 'postgresql://mm:mm@localhost:5432/xcrossify',
  },
});
