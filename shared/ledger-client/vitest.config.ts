import { defineConfig } from 'vitest/config';

/**
 * 单元测试配置：只跑 test/unit，全部用 fake（fake pool、fake timers），
 * 不触真实数据库。集成测试走 vitest.integration.config.ts（test:integration）。
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/unit/**/*.test.ts'],
  },
});
