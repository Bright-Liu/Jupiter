/**
 * seat-ledger 服务统一出口。
 *
 * 启动入口：startLedgerServer（src/server.ts）——迁移、连接池、HTTP 应用、
 * LedgerClient 写入与 HungScanner 悬挂扫描都从这里起步。
 */
export { startLedgerServer, type RunningLedgerServer } from './server.js';
