import type { SchedulingEventRepository } from './scheduling-event-repository.js';
import type { DispatchReliabilityMetrics } from './reliability-metrics.js';
import type { SchedulingBackgroundLogger } from './pod-heartbeat.js';

/**
 * 调度事件保留期清理器（harden-dispatch-state-machine D6 / tasks.md 9.3）：
 * 随派发栈装配的独立 setInterval 循环（不复用对账单飞锁，但同风格：unref、catch、
 * 关停 clear）。每轮 cutoff = now - retentionDays 天、batch = batchSize，调用
 * SchedulingEventRepository.pruneExpiredEvents 分批删除超期事件。
 *
 * 开关在装配层决定：SCHEDULING_EVENT_RETENTION_ENABLED=false（默认）时不创建本组件，
 * 不存在任何 DELETE 路径（审计留存天数需用户/九江现场确认，开放问题 Q1）。
 *
 * 可观测：每轮删除行数累加 jupiter_dispatch_event_prune_total 并输出含 cutoff/
 * 批次数/行数的结构化日志；单轮失败 catch 记 error 面 warn 后下轮重试，绝不杀掉
 * 定时器、绝不影响事件追加与正常查询。
 *
 * 连接纪律：事件仓库由调用方注入，本组件不建连接、不关闭连接、不持有轮间状态。
 */

/** 保留期清理的仓库最小面（SchedulingEventRepository 结构性满足，测试注入桩）。 */
export interface EventPrunePort {
  pruneExpiredEvents(input: { cutoff: Date; batchSize: number }): Promise<{ deleted: number; batches: number }>;
}

/** 结构化日志面：清理轮次用 info，失败用 warn（生产传 pino Logger，测试注入桩）。 */
export interface EventPrunerLogger {
  info(obj: Record<string, unknown>, message: string): void;
  warn(obj: Record<string, unknown>, message: string): void;
}

export class SchedulingEventPruner {
  private readonly events: EventPrunePort;
  private readonly retentionDays: number;
  private readonly batchSize: number;
  private readonly intervalMs: number;
  private readonly metrics?: DispatchReliabilityMetrics;
  private readonly logger?: EventPrunerLogger;
  private timer: NodeJS.Timeout | undefined;

  constructor(deps: {
    events: EventPrunePort;
    /** 保留天数（SCHEDULING_EVENT_RETENTION_DAYS，配置层已限 1-3650）。 */
    retentionDays: number;
    /** 单批删除上限（SCHEDULING_EVENT_PRUNE_BATCH_SIZE，配置层已限 1-10000）。 */
    batchSize: number;
    /** 清理周期（毫秒）（SCHEDULING_EVENT_PRUNE_INTERVAL_MS）。 */
    intervalMs: number;
    metrics?: DispatchReliabilityMetrics;
    logger?: EventPrunerLogger;
  }) {
    this.events = deps.events;
    this.retentionDays = deps.retentionDays;
    this.batchSize = deps.batchSize;
    this.intervalMs = deps.intervalMs;
    this.metrics = deps.metrics;
    this.logger = deps.logger;
  }

  /** 启动周期清理；定时器 unref 不阻止进程退出。不立即执行首轮（与对账循环不同：清理不抢启动窗口）。 */
  start(): void {
    this.timer = setInterval(() => {
      void this.pruneOnce();
    }, this.intervalMs);
    this.timer.unref();
  }

  /** 停止清理（关停序列调用）；幂等。 */
  stop(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  /** 单轮清理：分批删除超期事件、计数与结构化日志；失败 catch 后下轮重试。 */
  private async pruneOnce(): Promise<void> {
    const cutoff = new Date(Date.now() - this.retentionDays * 86_400_000);
    try {
      const result = await this.events.pruneExpiredEvents({ cutoff, batchSize: this.batchSize });
      this.metrics?.incEventPrune(result.deleted);
      this.logger?.info(
        {
          cutoffMs: cutoff.getTime(),
          retentionDays: this.retentionDays,
          batchSize: this.batchSize,
          deleted: result.deleted,
          batches: result.batches,
        },
        'scheduling event retention prune finished'
      );
    } catch (error) {
      this.logger?.warn(
        { err: error, cutoffMs: cutoff.getTime(), retentionDays: this.retentionDays },
        'scheduling event retention prune failed; will retry next tick'
      );
    }
  }
}
