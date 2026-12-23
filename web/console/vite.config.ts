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
  server: {
    proxy: {
      // live 模式本地冒烟：管理 API 与 OpenAI 兼容接口同在 seat-router 进程（缺省 3000 端口）。
      // dev server 把 /admin/v1 转发过去，浏览器侧按同源相对路径请求即可，避免跨域。
      '/admin/v1': {
        target: process.env.SEAT_ROUTER_URL ?? 'http://127.0.0.1:3000',
        changeOrigin: true,
      },
      // 台账 API 是独立进程 seat-ledger（缺省 3100 端口，可用 SEAT_LEDGER_URL 改指），
      // 不提供 CORS 头；dev server 把 /ledger/v1 转发过去，浏览器侧按同源相对路径请求。
      '/ledger/v1': {
        target: process.env.SEAT_LEDGER_URL ?? 'http://127.0.0.1:3100',
        changeOrigin: true,
      },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test-setup.ts'],
    css: false,
  },
});
