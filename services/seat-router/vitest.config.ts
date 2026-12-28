import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    // 默认只跑 unit；test/integration 其余文件需真实 PG/Redis，仍按既有方式显式运行。
    // responses-dispatch 为自包含 stub 集成（add-openai-responses-api tasks 3.5），显式登记。
    include: ['test/unit/**/*.test.ts', 'test/integration/responses-dispatch.test.ts'],
  },
});
