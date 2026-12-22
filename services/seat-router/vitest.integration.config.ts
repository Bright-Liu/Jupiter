import { defineConfig } from 'vitest/config';

/**
 * 集成测试单独配置：只跑 test/integration，且不并行（共享一个真实 PostgreSQL）。
 * 运行前需要 `docker compose up -d`，并通过 DATABASE_URL 提供连接串。
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/integration/**/*.test.ts'],
    fileParallelism: false,
  },
});
