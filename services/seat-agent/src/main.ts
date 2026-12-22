/**
 * seat-agent 入口（tasks.md 3.3/3.4 装配）：loadConfig → 空注册表 + reaper → fastify
 * server 按 resolveListenHost 规则监听 → SIGTERM/SIGINT 先停 reaper 再关 server。
 * 完整路由面（启动/停止/回合转发/取消/排空）在 server.ts；start 路由经 instanceFactory
 * 拉新身份：create IdentityInstance → await start()（收据/摘要守卫、目录分配、spawn、
 * 就绪等待都在实例层）。工厂失败即该次 start 请求 500，实例不进注册表（启动失败观测
 * 走 jupiter_agy_process_start_failures_total 指标与日志）。
 * drain 路由注入 drain.ts 的真实排空（tasks.md 4.1）：等待在途回合、超时返回未完成
 * 清单（不强杀，实例停 draining）、完成后停实例；在途回合 roundId 视图由 server.ts
 * 经 DrainContext 交给执行器。SIGTERM 的排空编排不在本任务面（见 server.ts 关停语义）。
 */
import { loadConfig } from './config.js';
import { drain as drainRegistry } from './drain.js';
import { createLogger } from './logger.js';
import { IdentityInstance, InstanceRegistry } from './instance.js';
import { createReaper } from './reaper.js';
import { createServer, resolveListenHost } from './server.js';

const log = createLogger();
const config = loadConfig();
const registry = new InstanceRegistry();
const reaper = createReaper(registry, { idleTimeoutMs: config.idleTimeoutMs, intervalMs: config.reapIntervalMs });
const app = createServer(registry, {
  authToken: config.serviceToken,
  listenHost: config.listenHost,
  instanceFactory: async (identityId) => {
    const inst = new IdentityInstance({ identityId, config });
    await inst.start();
    return inst;
  },
  drain: (drainOpts, drainCtx) => drainRegistry(registry, drainOpts, drainCtx),
});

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
