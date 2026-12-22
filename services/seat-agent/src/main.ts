/**
 * seat-agent 入口（tasks.md 3.3 最小装配，完整装配随 Task 10 路由面扩展）：
 * loadConfig → 空注册表 + reaper → fastify server 按 resolveListenHost 规则监听 →
 * SIGTERM/SIGINT 先停 reaper 再关 server（不主动停止实例：Pod 退场由排空流程负责，
 * 空注册表下无实例可停；Task 10 接上实例创建后在此补排空语义）。
 */
import { loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { InstanceRegistry } from './instance.js';
import { createReaper } from './reaper.js';
import { createServer, resolveListenHost } from './server.js';

const log = createLogger();
const config = loadConfig();
const registry = new InstanceRegistry();
const reaper = createReaper(registry, { idleTimeoutMs: config.idleTimeoutMs, intervalMs: config.reapIntervalMs });
const app = createServer(registry, { authToken: config.serviceToken, listenHost: config.listenHost });

const listenHost = resolveListenHost({ authToken: config.serviceToken, listenHost: config.listenHost });
if (config.listenHost !== listenHost) {
  log.warn('agent_listen_host_forced_loopback', {
    requested: config.listenHost,
    effective: listenHost,
    reason: 'AGENT_SERVICE_TOKEN 未配置，非回环监听被拒绝',
  });
}

reaper.start();
await app.listen({ port: config.port, host: listenHost });
log.info('seat_agent_started', {
  host: listenHost,
  port: config.port,
  identity_root: config.identityRoot,
  auth: config.serviceToken !== undefined ? 'on' : 'off',
  idle_timeout_ms: config.idleTimeoutMs,
});

let closing = false;
const shutdown = (signal: string): void => {
  if (closing) return;
  closing = true;
  log.info('seat_agent_shutdown', { signal });
  void (async () => {
    await reaper.stop();
    await app.close();
    process.exit(0);
  })();
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
