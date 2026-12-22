import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/unit/**/*.test.ts'],
    // 离线协议测试会拉起 fake-agy 子进程并做多轮回合，5s 默认超时不够。
    testTimeout: 30_000,
  },
});
