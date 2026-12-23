/**
 * seat-ledger 容器启动垫片（add-k8s-deployment）。
 *
 * src/index.ts 只是 re-export，服务没有可执行 CLI 入口；本文件把
 * loadConfig 与 startLedgerServer 接起来，不改动服务源码、不新增依赖。
 * ESM import 按 module 自身 URL 解析：docker/start.mjs 的 ../dist
 * 即包根 dist/，运行时由 Dockerfile 保证 dist 已就位。
 */
import { loadConfig } from '../dist/config.js';
import { startLedgerServer } from '../dist/server.js';

const config = loadConfig(process.env);
await startLedgerServer(config);
