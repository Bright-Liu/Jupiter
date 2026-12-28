/**
 * seat-agent 入口（tasks.md 3.3/3.4 装配）：loadConfig → 空注册表 + reaper → fastify
 * server 按 resolveListenHost 规则监听 → SIGTERM/SIGINT 关停编排（#29，harden-agy-runtime
 * 2.7）：幂等关停 → beginShutdown 置 draining 拒新回合 → drain.ts 有界等在途回合
 * （AGENT_SHUTDOWN_DRAIN_TIMEOUT_MS 缺省 300s）→ 并行停全部实例（杀 agy 子进程）→
 * 停 reaper → 关 HTTP → 按排空是否按时完成 exit(0|1)；AGENT_SHUTDOWN_DRAIN_ENABLED=false
 * 回退旧行为（不排空不杀子进程，紧急回退面）。
 * 完整路由面（启动/停止/回合转发/取消/排空）在 server.ts；start 路由经 instanceFactory
 * 拉新身份：create IdentityInstance → await start()（收据/摘要守卫、目录分配、spawn、
 * 就绪等待都在实例层）。工厂失败即该次 start 请求 500，实例不进注册表（启动失败观测
 * 走 jupiter_agy_process_start_failures_total 指标与日志）。
 * drain 路由注入 drain.ts 的真实排空（tasks.md 4.1）：等待在途回合、超时返回未完成
 * 清单（不强杀，实例停 draining）、完成后停实例并注销注册表；在途回合 roundId 视图由
 * server.ts 经 DrainContext 交给执行器（与 SIGTERM 编排共用）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { drain as drainRegistry } from './drain.js';
import { createLogger } from './logger.js';
import { IdentityInstance, InstanceRegistry } from './instance.js';
import { createReaper } from './reaper.js';
import { createServer, resolveListenHost } from './server.js';

const log = createLogger();
const config = loadConfig();

/**
 * 裸名 agy 二进制的 PATH 解析（#28，harden-agy-runtime 2.5）：手动搜 process.env.PATH
 * 各目录下同名文件且 X_OK（同步 fs 实现，不引依赖、不依赖 which 命令）。找到返回
 * 首个命中目录下的绝对路径，没找到返回 undefined。
 */
function resolveAgyBinOnPath(name: string): string | undefined {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter((dir) => dir !== '');
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

// 裸名 agy 二进制的 PATH 解析观测（#28）：显式路径在 config 加载期已 fail-fast 校验，
// 裸名是否真在 PATH 上只在这里可观测——找到记 info，没找到记 warn（身份启动时的
// 收据/摘要校验与 spawn 仍会给出最终裁决）。
if (!config.agyBin.includes('/') && !config.agyBin.includes('\\') && !config.agyBin.includes(path.sep)) {
  const resolved = resolveAgyBinOnPath(config.agyBin);
  if (resolved !== undefined) log.info('agy_bin_path_resolved', { resolved });
  else log.warn('agy_bin_path_unresolved', { name: config.agyBin });
}

const registry = new InstanceRegistry();
const reaper = createReaper(registry, { idleTimeoutMs: config.idleTimeoutMs, intervalMs: config.reapIntervalMs });
const app = createServer(registry, {
  authToken: config.serviceToken,
  listenHost: config.listenHost,
  maxInstances: config.maxInstances,
  healthGateEnabled: config.healthGateEnabled,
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
  if (closing) return; // 重复信号幂等：关停编排只走一轮（#29）
  closing = true;
  log.info('seat_agent_shutdown', { signal });
  void (async () => {
    if (config.shutdownDrainEnabled) {
      // #29 排空编排：置 draining 拒新回合 → 有界等在途回合清空 → 并行停全部实例
      // （杀 agy-shell/agy 子进程，stop 成功即注销注册表）→ 停 reaper、关 HTTP。
      // 超时未完成也已完成子进程清理（drain 完成阶段必然执行），只是以非零码退出，
      // 让 k8s 日志与 Pod 退场事件可区分（design D4）。
      app.shutdownHooks.beginShutdown();
      // stopOnTimeout=true（design D4）：超时未完成也先并行杀全部 agy 子进程再退场，
      // 不留孤儿；非零退出码由下方按 result.completed 判定。
      const result = await drainRegistry(
        registry,
        { timeoutMs: config.shutdownDrainTimeoutMs, stopOnTimeout: true },
        app.shutdownHooks.drainContext,
      );
      await reaper.stop();
      await app.close();
      if (!result.completed) {
        log.error('seat_agent_shutdown_drain_timeout', { unfinished: result.unfinished });
        process.exit(1);
      }
      process.exit(0);
    } else {
      // 紧急回退（AGENT_SHUTDOWN_DRAIN_ENABLED=false）：旧行为——停 reaper + 关 HTTP
      // + 退出，不排空不杀子进程（子进程随容器退场被收，或由 tini 收尸）。
      await reaper.stop();
      await app.close();
      process.exit(0);
    }
  })();
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
