/**
 * seat-agent 进程内运行指标（tasks.md 3.3）：agy-shell src/metrics.ts 的精简版——
 * 只保留 counter 与 gauge（本服务无毫秒直方图需求），快照面 JSON 输出。
 *
 * 待注册指标名清单（三个，命名遵循 jupiter_ 前缀与 snake_case 形态，尚未登记进
 * @jupiter/contracts 的 METRIC_CATALOG，注册前不走 metricNameSchema 校验）：
 * - jupiter_agy_process_start_failures_total：agy 进程启动失败计数（reason 标签：
 *   sha_mismatch=发布物摘要校验未通过；config_missing=收据与期望摘要均未配置），
 *   由 shell-process.ts 与 instance.ts 写入（Task 8 临时 Map 已迁移至本模块）；
 * - jupiter_agy_health_failures_total：实例健康失败计数（identity_id 标签），
 *   进程意外退出或启动失败时 +1（spec「进程异常退出」的“报告失败”）；
 * - jupiter_agy_process_rss_bytes：实例进程 RSS 采集 gauge（identity_id 标签），
 *   reaper 每 tick 用 `ps -o rss= -p <pid>` 采样（KB ×1024，macOS/Linux 通用）。
 *
 * 模块级默认注册表 metrics：shell-process 的启动失败计数与本服务各写入口共用
 * 同一快照面；需要隔离的测试用 createMetrics() 自建实例。
 */
import { METRIC_NAME_PATTERN } from '@jupiter/contracts';

export type MetricType = 'counter' | 'gauge';

/** 单条指标快照：counter/gauge 均带 value。 */
export interface MetricSnapshot {
  name: string;
  type: MetricType;
  labels: Record<string, string>;
  value: number;
}

export interface Metrics {
  /** 计数器 +1（同名字同标签组累加）。 */
  counter(name: string, labels?: Record<string, string>): void;
  /** 仪表置值（同名字同标签组覆盖）；labels 传 undefined 表示无标签序列。 */
  gauge(name: string, labels: Record<string, string> | undefined, value: number): void;
  /** 全量快照：counter 段在前、gauge 段在后，各按首次写入顺序。 */
  snapshot(): MetricSnapshot[];
}

interface Entry {
  name: string;
  type: MetricType;
  labels: Record<string, string>;
  value: number;
}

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
  const entries = new Map<string, Entry>();
  const order: string[] = [];

  const upsert = (name: string, type: MetricType, labels: Record<string, string> | undefined, apply: (current: Entry) => void): void => {
    assertName(name);
    const key = seriesKey(name, labels);
    const existing = entries.get(key);
    if (existing !== undefined) {
      apply(existing);
      return;
    }
    const entry: Entry = { name, type, labels: { ...(labels ?? {}) }, value: 0 };
    apply(entry);
    entries.set(key, entry);
    order.push(key);
  };

  return {
    counter(name, labels) {
      upsert(name, 'counter', labels, (current) => {
        current.value += 1;
      });
    },
    gauge(name, labels, value) {
      if (!Number.isFinite(value)) {
        throw new Error(`gauge ${name} 需要有限数值`);
      }
      upsert(name, 'gauge', labels, (current) => {
        current.value = value;
      });
    },
    snapshot() {
      return order.map((key) => {
        const entry = entries.get(key) as Entry;
        return { name: entry.name, type: entry.type, labels: { ...entry.labels }, value: entry.value };
      });
    },
  };
}

/** 模块级默认注册表：shell-process 启动失败计数与实例/reaper 写入口共用。 */
export const metrics: Metrics = createMetrics();
