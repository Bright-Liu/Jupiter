/**
 * 空闲回收器（tasks.md 3.3 / spec「空闲回收」/ design D5）：周期巡检注册表，对
 * 超过空闲阈值、无在途回合、agy-shell /healthz last_activity_at 早于阈值（或 null）
 * 的实例执行回收。
 *
 * 两阶段语义（简报 reaper 接口：对 state==='idle' 的实例执行 stop → stopped）：
 * - 降级阶段：ready 实例满足空闲判据 → ready→idle（回收候选，podHealth 可观测）；
 * - 停止阶段：idle 实例复判同一判据 → stop() → stopped（进程资源释放并上报）。
 *   候选标记与实际停止间隔至少一个 tick，运维面能看到「即将被回收」的 idle 态。
 *
 * 空闲判据（三条件同时成立）：
 * 1. 实例 activeRounds === 0（seat-agent 侧在途回合计数，Task 10 接线的读数口）；
 * 2. agy-shell /healthz active_rounds === 0（子进程侧在途回合，双保险）；
 * 3. 空闲时长 >= idleTimeoutMs：锚点取 /healthz last_activity_at（回合完成即刷新），
 *    为 null（从未有回合完成）时回退实例 startedAt——保证「或 null」语义且新启动的
 *    实例不会在阈值内被误回收。
 *
 * 健康轮询失败（子进程无响应但进程未退出）按「不可观测」处理：跳过回收，不凭猜测
 * 杀进程；进程真死由退出监听转 unhealthy（spec「进程异常退出」路径）。
 *
 * 附带观测（简报测试 d）：每 tick 对有子进程的活实例采样 RSS
 * （ps -o rss= -p <pid>，KB×1024，macOS/Linux 通用）→ jupiter_agy_process_rss_bytes
 * （labels identity_id，值 >0）。
 */
import { createLogger, type Logger } from './logger.js';
import { metrics } from './metrics.js';
import { InstanceRegistry, type InstanceLike, type ShellHealth } from './instance.js';

export interface ReaperOptions {
  /** 空闲阈值（毫秒）：超过即成为回收候选。 */
  idleTimeoutMs: number;
  /** 巡检间隔（毫秒）。 */
  intervalMs: number;
  now?: () => number;
  log?: Logger;
}

export interface Reaper {
  /** 启动周期巡检（定时器 unref，不阻进程退出）。 */
  start(): void;
  /** 停止巡检并等待在途 tick 结束。 */
  stop(): Promise<void>;
  /** 手动执行一次巡检（测试与运维触发用）。 */
  tick(): Promise<void>;
}

/** 解析 ISO 时间戳；非法/缺失返回 undefined。 */
function parseIsoMs(value: string | null | undefined): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}

/** 实例是否处于可采样/可回收的存活态（stopped 是终态，unhealthy 进程已死）。 */
function isAliveState(state: InstanceLike['state']): boolean {
  return state === 'starting' || state === 'ready' || state === 'busy' || state === 'idle' || state === 'draining';
}

export function createReaper(registry: InstanceRegistry, opts: ReaperOptions): Reaper {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? createLogger();
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<void> = Promise.resolve();
  let stopped = false;

  async function tick(): Promise<void> {
    const nowMs = now();

    // 观测面：活实例 RSS 采样（gauge 覆盖写，同序列只保留最新值）。
    for (const inst of registry.list()) {
      if (!isAliveState(inst.state)) continue;
      const rss = await inst.sampleRssBytes?.().catch(() => null);
      if (rss !== undefined && rss !== null && rss > 0) {
        metrics.gauge('jupiter_agy_process_rss_bytes', { identity_id: inst.identityId }, rss);
      }
    }

    // 回收两阶段：先降级 ready→idle，再对 idle 执行 stop。
    for (const inst of registry.list()) {
      if (stopped) return;
      try {
        if (inst.state === 'ready') {
          const health = (await inst.pollHealth?.()) ?? null;
          if (inst.state !== 'ready') continue; // 轮询期间状态可能已被事件推进
          if (!idleEligible(inst, health, nowMs)) continue;
          inst.markIdleCandidate?.();
          log.info('agy_instance_idle_marked', { identity_id: inst.identityId });
        } else if (inst.state === 'idle') {
          const health = (await inst.pollHealth?.()) ?? null;
          if (inst.state !== 'idle') continue;
          if (!idleEligible(inst, health, nowMs)) continue;
          log.info('agy_instance_reaped', { identity_id: inst.identityId });
          await inst.stop?.();
        }
      } catch (err) {
        // 单实例异常不拖垮整个 tick（如 busy 直停被状态机拒绝：回合恰在此刻到来）。
        log.warn('agy_reaper_instance_error', {
          identity_id: inst.identityId,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /** 空闲判据（见模块注释三条件）；health 为 null（轮询失败）时不判合格。 */
  function idleEligible(inst: InstanceLike, health: ShellHealth | null, nowMs: number): boolean {
    if (health === null) return false;
    if (inst.health().activeRounds > 0) return false;
    if ((health.active_rounds ?? 0) > 0) return false;
    const anchor = parseIsoMs(health.last_activity_at) ?? inst.startedAt;
    if (anchor === undefined) return false;
    return nowMs - anchor >= opts.idleTimeoutMs;
  }

  return {
    start() {
      if (timer !== undefined) return;
      stopped = false;
      timer = setInterval(() => {
        inFlight = inFlight.then(() => tick()).catch(() => {});
      }, opts.intervalMs);
      timer.unref?.();
    },
    async stop() {
      stopped = true;
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      await inFlight;
    },
    tick,
  };
}
