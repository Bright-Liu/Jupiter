/**
 * 进程内运行指标（tasks.md 2.3 / Task 6）：无依赖的 counter/gauge/histogram 快照实现。
 * /internal/metrics 输出 snapshot JSON；seat-agent 聚合层（tasks.md 3.3）后续抓取，
 * 台账库（add-seat-ledger）就绪前不落盘。
 *
 * 待注册指标名清单（六个）。design.md：指标遵循 contracts，「至少包含进程启动失败、
 * 健康失败、回合耗时、取消、MCP 超时与用量缺失」。以下名字尚未登记进
 * @jupiter/contracts 的 METRIC_CATALOG，当前仅为本地命名，遵循 jupiter_ 前缀与
 * snake_case 形态（METRIC_NAME_PATTERN），待注册进 contracts METRIC_CATALOG
 * （OpenSpec 变更评审后增补），注册前不走 metricNameSchema 校验：
 * - jupiter_agy_process_start_failures_total：agy 进程启动失败计数（tasks.md 3.2/3.3 消费）
 * - jupiter_agy_health_failures_total：实例健康检查失败计数（tasks.md 3.3 消费）
 * - jupiter_agy_round_cancels_total：本服务 /internal/rounds/:id/cancel 生效计数
 * - jupiter_agy_mcp_timeouts_total：MCP 工具调用超时计数（vendor 暴露超时事件后接线）
 * - jupiter_agy_usage_missing_total：成功回合缺可解析用量计数（本服务 finishRound 计）
 * - jupiter_agy_process_rss_bytes：实例进程 RSS 采集 gauge（tasks.md 3.3/3.4 消费）
 *
 * 形态约定：counter/histogram 名以 _total/_ms 结尾；histogram 暂以 count/sum/min/max
 * 汇总快照输出（无分桶，聚合层需要分桶时再增补）；标签名不做校验（contracts 只约束
 * 已注册指标的定义），指标名在写入时按 METRIC_NAME_PATTERN 校验，非法名立即抛错。
 */
import { METRIC_NAME_PATTERN } from '@jupiter/contracts';

export type MetricType = 'counter' | 'gauge' | 'histogram';

/** 单条指标快照：counter/gauge 带 value，histogram 带 count/sum/min/max。 */
export interface MetricSnapshot {
  name: string;
  type: MetricType;
  labels: Record<string, string>;
  value?: number;
  count?: number;
  sum?: number;
  min?: number;
  max?: number;
}

export interface Metrics {
  /** 计数器 +1（同名字同标签组累加）。 */
  counter(name: string, labels?: Record<string, string>): void;
  /** 仪表置值（同名字同标签组覆盖）；labels 传 undefined 表示无标签序列。 */
  gauge(name: string, labels: Record<string, string> | undefined, value: number): void;
  /** 直方图观测一次（毫秒量纲，_ms 结尾）；labels 传 undefined 表示无标签序列。 */
  observe(name: string, labels: Record<string, string> | undefined, ms: number): void;
  /** 全量快照：counter → gauge → histogram 三段，各段按首次写入顺序。 */
  snapshot(): MetricSnapshot[];
}

interface CounterEntry { name: string; labels: Record<string, string>; value: number }
interface GaugeEntry { name: string; labels: Record<string, string>; value: number }
interface HistogramEntry { name: string; labels: Record<string, string>; count: number; sum: number; min: number; max: number }

/** 指标名写入时校验：不匹配 contracts 形态立即抛错，防脏名进快照。 */
function assertName(name: string): void {
  if (!METRIC_NAME_PATTERN.test(name)) {
    throw new Error(`指标名不合法（需 jupiter_ 前缀全小写 snake_case）：${name}`);
  }
}

/** 同名同标签组归一为一个时间序列键（标签按名排序，顺序不敏感）。 */
function seriesKey(name: string, labels?: Record<string, string>): string {
  const flat = Object.entries(labels ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `${name}|${flat.map(([k, v]) => `${k}=${v}`).join(',')}`;
}

export function createMetrics(): Metrics {
  const counters = new Map<string, CounterEntry>();
  const gauges = new Map<string, GaugeEntry>();
  const histograms = new Map<string, HistogramEntry>();

  return {
    counter(name, labels) {
      assertName(name);
      const key = seriesKey(name, labels);
      const current = counters.get(key);
      if (current !== undefined) {
        current.value += 1;
        return;
      }
      counters.set(key, { name, labels: { ...(labels ?? {}) }, value: 1 });
    },
    gauge(name, labels, value) {
      assertName(name);
      if (!Number.isFinite(value)) {
        throw new Error(`gauge ${name} 需要有限数值`);
      }
      gauges.set(seriesKey(name, labels), { name, labels: { ...(labels ?? {}) }, value });
    },
    observe(name, labels, ms) {
      assertName(name);
      if (!Number.isFinite(ms) || ms < 0) {
        throw new Error(`observe ${name} 需要非负有限毫秒值`);
      }
      const key = seriesKey(name, labels);
      const current = histograms.get(key);
      if (current !== undefined) {
        current.count += 1;
        current.sum += ms;
        current.min = Math.min(current.min, ms);
        current.max = Math.max(current.max, ms);
        return;
      }
      histograms.set(key, { name, labels: { ...(labels ?? {}) }, count: 1, sum: ms, min: ms, max: ms });
    },
    snapshot() {
      return [
        ...[...counters.values()].map((e) => ({ name: e.name, type: 'counter' as const, labels: e.labels, value: e.value })),
        ...[...gauges.values()].map((e) => ({ name: e.name, type: 'gauge' as const, labels: e.labels, value: e.value })),
        ...[...histograms.values()].map((e) => ({
          name: e.name,
          type: 'histogram' as const,
          labels: e.labels,
          count: e.count,
          sum: e.sum,
          min: e.min,
          max: e.max,
        })),
      ];
    },
  };
}
