import { buildPodHeartbeatKey, parsePodHeartbeatKey } from '@jupiter/contracts';
import type { Redis } from 'ioredis';

import { SCHEDULING_KEY_PREFIX } from './identity-state-store.js';

/**
 * 派发副本心跳与健康 Pod 集合探针（harden-dispatch-state-machine tasks.md 4.1-4.3，design D2）。
 *
 * 心跳写入器（PodHeartbeatWriter）：按配置间隔对契约键 `pod:{podId}:heartbeat`
 * （外拼部署前缀 SCHEDULING_KEY_PREFIX）执行 `SET key <podId> PX <TTL>` 覆盖写。
 * 死副本的心跳键在 TTL 后自动消失，滚动更新无需改配置；完整键由本模块外拼前缀，
 * 使健康探针的 SCAN 与状态对账的 SCAN 统一遍历同一键空间。
 *
 * 健康探针（PodHeartbeatProbe）：SCAN `seat:sched:pod:*:heartbeat`，经 contracts
 * parsePodHeartbeatKey 归因得到存活 Pod 集合。返回类型 `ReadonlySet<string> | null`：
 * Redis 异常时返回 null（不可判定），消费方（CandidateSelector 规则 9 / 对账死节点
 * 重置）对 null 与空集合都按 fail-open 处理，绝不按空集合批量排除或重置。
 *
 * 失败观测（tasks.md 4.3）：心跳写入与探针 SCAN 异常都 catch 记结构化 warn（err 对象
 * 不含令牌/连接串），不向调用方抛错；探针失败经返回 null 让对账轮次失败面可观测
 * （轮次失败不计数 rounds），不新增未登记指标名。
 *
 * 连接纪律：Redis 句柄由调用方注入（生产装配在对账循环的调度侧第 4 条连接上，只做
 * SET/SCAN 单命令，不产生 MULTI/EXEC，不影响 store 连接的 WATCH 保护）；
 * 本模块不建连接、不关闭连接。
 */

/** 结构化事件日志最小面（pino Logger 结构性满足，测试注入捕获桩）。 */
export interface SchedulingBackgroundLogger {
  warn(obj: Record<string, unknown>, message: string): void;
}

/** 副本心跳写入器：start 后按 intervalMs 周期写带 TTL 的心跳键，stop 后不再写入。 */
export class PodHeartbeatWriter {
  private readonly redis: Pick<Redis, 'set'>;
  private readonly podId: string;
  private readonly intervalMs: number;
  private readonly ttlMs: number;
  private readonly logger?: SchedulingBackgroundLogger;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(deps: {
    /** 调用方注入的 ioredis 句柄（最小面只需 SET）。 */
    redis: Pick<Redis, 'set'>;
    /** 本副本标识（装配层 POD_ID 三要素闸门保证存在）。 */
    podId: string;
    /** 心跳写入间隔（毫秒），来自 SCHEDULING_POD_HEARTBEAT_INTERVAL_MS。 */
    intervalMs: number;
    /** 心跳键 TTL（毫秒），来自 SCHEDULING_POD_HEARTBEAT_TTL_MS。 */
    ttlMs: number;
    logger?: SchedulingBackgroundLogger;
  }) {
    this.redis = deps.redis;
    this.podId = deps.podId;
    this.intervalMs = deps.intervalMs;
    this.ttlMs = deps.ttlMs;
    this.logger = deps.logger;
  }

  /** 立即写一次心跳（不等待首个周期）并启动周期定时器；定时器 unref 不阻止进程退出。 */
  start(): void {
    this.stopped = false;
    void this.beat();
    this.timer = setInterval(() => {
      void this.beat();
    }, this.intervalMs);
    this.timer.unref();
  }

  /** 停止心跳（关停序列调用）；幂等，stop 后推进时钟不再产生写入。 */
  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** 单次心跳：SET key podId PX ttl；异常 catch 记 warn，绝不让后台心跳炸掉进程。 */
  private async beat(): Promise<void> {
    if (this.stopped) return;
    try {
      const key = SCHEDULING_KEY_PREFIX + buildPodHeartbeatKey(this.podId);
      await this.redis.set(key, this.podId, 'PX', this.ttlMs);
    } catch (error) {
      this.logger?.warn({ err: error }, 'pod heartbeat write failed');
    }
  }
}

/** 健康 Pod 集合探针（心跳模式）：SCAN 存活心跳键归因出 Pod 集合，失败返回 null。 */
export class PodHeartbeatProbe {
  private readonly redis: Pick<Redis, 'scan'>;
  private readonly logger?: SchedulingBackgroundLogger;

  constructor(deps: { redis: Pick<Redis, 'scan'>; logger?: SchedulingBackgroundLogger }) {
    this.redis = deps.redis;
    this.logger = deps.logger;
  }

  /**
   * 存活 Pod 集合；Redis 异常（SCAN 失败等）返回 null 表示不可判定。
   * 空集合原样返回（心跳尚未建立），由消费方按 fail-open 跳过排除/重置。
   */
  async listAlivePods(): Promise<ReadonlySet<string> | null> {
    try {
      const pods = new Set<string>();
      let cursor = '0';
      do {
        const [next, keys] = await this.redis.scan(
          cursor,
          'MATCH',
          `${SCHEDULING_KEY_PREFIX}pod:*:heartbeat`,
          'COUNT',
          100
        );
        cursor = next;
        for (const key of keys) {
          if (!key.startsWith(SCHEDULING_KEY_PREFIX)) continue;
          // 归因走 contracts 正本：解析不出来的键一律跳过，绝不产生错误归属。
          const parsed = parsePodHeartbeatKey(key.slice(SCHEDULING_KEY_PREFIX.length));
          if (parsed === undefined) continue;
          pods.add(parsed.podId);
        }
      } while (cursor !== '0');
      return pods;
    } catch (error) {
      this.logger?.warn({ err: error }, 'pod heartbeat probe failed; healthy pod set unavailable');
      return null;
    }
  }
}

/** 健康集合探针装配：心跳开启用探针（返回 Set|null），关闭回退状态扫描（保持旧行为）。 */
export function bindHealthyPodsProbe(
  probe: PodHeartbeatProbe | undefined,
  fallback: () => Promise<ReadonlySet<string>>
): () => Promise<ReadonlySet<string> | null> {
  if (probe === undefined) return fallback;
  return () => probe.listAlivePods();
}
