import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// 测试默认 mock 模式，保证 fixtures 可复现；live 相关测试单独设置环境变量。
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      // @jupiter/contracts 统一出口含 session-keys（服务端模块，用 node:crypto 做哈希）。
      // 控制台只消费台账事件、身份状态与错误码，从不调用 session-keys；
      // 浏览器构建时把 node:crypto 指向显式抛错的占位，避免整包被 node 内建阻断。
      'node:crypto': fileURLToPath(new URL('./src/shims/node-crypto.ts', import.meta.url)),
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test-setup.ts'],
    css: false,
  },
});
