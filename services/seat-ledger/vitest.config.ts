import { defineConfig } from 'vitest/config';

// 骨架阶段还没有单元测试，passWithNoTests 让 npm test 先行可执行；
// 后续任务补测试后该选项不影响正常匹配。
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/unit/**/*.test.ts'],
    passWithNoTests: true,
  },
});
