import { defineConfig } from 'vitest/config';

/**
 * 集成测试单独配置（镜像 seat-router/vitest.integration.config.ts）：
 * 只跑 test/integration，且不并行——全部用例共享同一套真实 PostgreSQL 与 Redis，
 * 并行会互相污染计数窗口与租约。运行前需要 services/seat-router 的依赖容器已拉起，
 * 并通过 ADAPTER_DATABASE_URL / ADAPTER_REDIS_URL 提供连接串（缺失直接红，见 support.ts）。
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/integration/**/*.test.ts'],
    fileParallelism: false,
  },
});
