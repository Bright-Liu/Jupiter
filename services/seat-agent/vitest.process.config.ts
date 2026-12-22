import { defineConfig } from 'vitest/config';

/**
 * 进程测试单独配置：只跑 test/process。测试会拉起真实 agy-shell 子进程并做多轮
 * HTTP 往返，默认 5s 超时不够，放宽到 60s；单线程序列执行避免两个 agy-shell
 * 实例并行启动时的资源竞争干扰断言。
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/process/**/*.test.ts'],
    testTimeout: 60_000,
    fileParallelism: false,
    pool: 'forks',
    poolOptions: {
      forks: {
        singleFork: true,
      },
    },
  },
});
