import type { CapacityMetrics } from './capacity-metrics.js';
import type { CapacitySnapshot } from './capacity-snapshot-service.js';

/**
 * 容量指标周期采集 reporter（complete-capacity-runtime tasks 3.3，design D5）：
 * 按可配间隔采集容量快照并全量 observeCapacity，使四个容量 gauge 与排除计数 counter
 * 从 /metrics 同口输出。
 *
 * 生命周期：
 * - tick()：snapshot 后 observeCapacity；采集失败由 start() 的包装吞掉并 logger.warn，
 *   绝不让周期采集的异常变成 unhandled rejection 或阻断 HTTP 服务（spec：MUST NOT 崩溃进程）。
 * - start()：立即异步触发一次 tick（不 await、不阻塞调用方/listen），随后 setInterval；
 *   timer .unref()，避免测试与关停时句柄悬挂进程退出。
 * - stop()：clearInterval（幂等）；startServer 把返回的 stop 纳入优雅关停序列
 *   （app.close 后、closeDb 前，避免关停中 tick 撞到已关闭连接池）。
 *
 * 可测性：依赖注入快照源与 metrics，单测用假定时器与抛错快照源验证周期触发、stop 后
 * 不再调用、tick reject 被吞且调用 warn，不使用真实 60s 等待。
 */

/** 周期采集所需的最小依赖面（测试可注入假件）。 */
export interface CapacityMetricsReporterDeps {
  /** 容量快照源（与七端点共用同一 CapacitySnapshotService 实例/数据源）。 */
  snapshot: () => Promise<CapacitySnapshot>;
  /** 容量指标写入面（observeCapacity + recordExcluded 的宿主）。 */
  metrics: CapacityMetrics;
  /** 采集间隔毫秒（CAPACITY_METRICS_INTERVAL_MS 解析值，正整数）。 */
  intervalMs: number;
  /** tick 失败告警（结构化最小面）；未注入时失败静默吞掉。 */
  logger?: { warn(obj: Record<string, unknown>, message: string): void };
}

export class CapacityMetricsReporter {
  private readonly deps: CapacityMetricsReporterDeps;
  private timer: NodeJS.Timeout | undefined;

  constructor(deps: CapacityMetricsReporterDeps) {
    this.deps = deps;
  }

  /** 采集一次快照并全量观测；调用方决定错误处理（start 的包装吞错，测试直接驱动）。 */
  async tick(): Promise<void> {
    const snapshot = await this.deps.snapshot();
    this.deps.metrics.observeCapacity(snapshot);
  }

  /** 立即异步触发一次采集，随后按间隔周期运行；重复 start 是装配错误（服务只装配一次）。 */
  start(): void {
    if (this.timer !== undefined) return;
    void this.tick().catch((error: unknown) => {
      this.deps.logger?.warn({ err: error }, 'capacity metrics tick failed');
    });
    this.timer = setInterval(() => {
      void this.tick().catch((error: unknown) => {
        this.deps.logger?.warn({ err: error }, 'capacity metrics tick failed');
      });
    }, this.deps.intervalMs);
    this.timer.unref();
  }

  /** 停止周期采集（幂等）：关停序列调用后不再产生新的采集或数据库读取。 */
  stop(): void {
    if (this.timer === undefined) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
