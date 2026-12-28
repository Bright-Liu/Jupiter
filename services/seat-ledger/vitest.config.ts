import { defineConfig } from 'vitest/config';

// test/unit 的纯单测是合并闸门（complete-ledger-pipeline 4.5/4.6）：
// 不再配置 passWithNoTests——用例目录缺失或无匹配文件时 npm test 非零退出，
// 杜绝「空跑报绿」。集成测试走 vitest.integration.config.ts（test:integration）。
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/unit/**/*.test.ts'],
  },
});
