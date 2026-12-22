import { defineConfig } from 'vitest/config';

/**
 * 集成测试单独配置：只跑 test/integration，且不并行（共享一个真实 PostgreSQL）。
 * 运行前需要 seat_ledger 库可达（services/seat-ledger/compose.yaml 起的
 * jupiter-ledger-postgres，端口 5433），并通过 DATABASE_URL 提供连接串。
 * 表结构由 services/seat-ledger 的迁移负责，本包集成测试不再执行迁移。
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/integration/**/*.test.ts'],
    fileParallelism: false,
  },
});
