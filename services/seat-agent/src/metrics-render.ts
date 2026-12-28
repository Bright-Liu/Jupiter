/**
 * /metrics 端点的 Prometheus 文本渲染（harden-agy-runtime tasks 2.1，#25）。
 *
 * 输入是聚合快照条目：seat-agent 自身 metrics.ts 的 counter/gauge 快照与 agy-shell
 * /internal/metrics 的 JSON 快照（counter/gauge/histogram，histogram 带 count/sum/min/max）
 * 共用同一形状（AggregatedMetricSnapshot）。渲染规则：
 * - 每个指标名一组 `# HELP <name> <description>` + `# TYPE <name> <type>`；HELP 文本取
 *   @jupiter/contracts 的 findMetricDefinition(name)?.description，未登记名回退为指标名
 *   本身（渲染器对未登记名宽松处理，不做 METRIC_CATALOG 强校验）。
 * - histogram 声明为 `# TYPE <name> summary`，样本行 `<name>_count{labels} <count>` 与
 *   `<name>_sum{labels} <sum>`。定案：不输出分桶——agy-shell 快照只聚合 count/sum/min/max
 *   无桶边界，min/max 也不输出（summary 语义只承诺 count/sum；缺桶是上游快照形态限制，
 *   上游需要分桶时先扩 agy-shell 快照再补这里），本决策已记录进 change 台账。
 * - counter/gauge 样本行 `<name>{label_k="escaped_v",...} <value>`；无标签省略 `{}`。
 * - label 值转义 Prometheus 文本格式要求的三个字符：`\` `"` `\n`。
 * - 同名同标签组的重复序列取第一条、不累加：多实例聚合时由聚合层
 *   （renderAgentMetrics）给 agy-shell 样本追加 identity_id 标签保证序列唯一；seat-agent
 *   自身快照天然唯一（metrics.ts 的 seriesKey 去重）。不累加是因为同名序列可能是 gauge
 *   （覆盖语义）或 histogram（sum/count 语义不同），盲加会产出错误数字。
 */
import { findMetricDefinition } from '@jupiter/contracts';
import type { InstanceRegistry } from './instance.js';
import { metrics } from './metrics.js';

/** 聚合快照条目：兼容 seat-agent metrics.ts（counter/gauge）与 agy-shell JSON（含 histogram）。 */
export interface AggregatedMetricSnapshot {
  name: string;
  type: 'counter' | 'gauge' | 'histogram';
  labels: Record<string, string>;
  value?: number;
  count?: number;
  sum?: number;
  min?: number;
  max?: number;
}

/** 拉取单实例 /internal/metrics 的超时上限（毫秒）：观测面失败要快失败、快降级。 */
const METRICS_FETCH_TIMEOUT_MS = 1_000;

/** label 值转义（Prometheus 文本格式：反斜杠、双引号、换行）。 */
function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

/** labels → `{k="v",...}`；无标签返回空串（样本行省略 `{}`）。 */
function formatLabels(labels: Record<string, string> | undefined): string {
  const flat = Object.entries(labels ?? {});
  if (flat.length === 0) return '';
  return `{${flat.map(([k, v]) => `${k}="${escapeLabelValue(String(v))}"`).join(',')}}`;
}

/** 数值样本格式化：有限数原样输出，非法/缺失回退 0（渲染器不因脏快照抛错）。 */
function formatValue(n: number | undefined): string {
  return Number.isFinite(n) ? String(n) : '0';
}

/** 同名同标签组判重键：标签按名排序后拼接（顺序不敏感）。 */
function seriesKey(entry: AggregatedMetricSnapshot): string {
  return Object.entries(entry.labels ?? {})
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${String(v)}`)
    .join(',');
}

/** 快照数组 → Prometheus 文本格式（末尾换行收尾，空快照输出空串）。 */
export function renderPrometheusText(snapshots: AggregatedMetricSnapshot[]): string {
  // 按指标名分组，保持首次出现的顺序；组内按输入顺序渲染。
  const grouped = new Map<string, AggregatedMetricSnapshot[]>();
  for (const entry of snapshots) {
    if (entry === null || typeof entry !== 'object') continue;
    if (typeof entry.name !== 'string' || entry.name === '') continue;
    const list = grouped.get(entry.name);
    if (list !== undefined) list.push(entry);
    else grouped.set(entry.name, [entry]);
  }

  const lines: string[] = [];
  for (const [name, entries] of grouped) {
    const head = entries[0] as AggregatedMetricSnapshot;
    const help = findMetricDefinition(name)?.description ?? name;
    const promType = head.type === 'histogram' ? 'summary' : head.type === 'counter' ? 'counter' : 'gauge';
    lines.push(`# HELP ${name} ${help}`);
    lines.push(`# TYPE ${name} ${promType}`);
    const seen = new Set<string>();
    for (const entry of entries) {
      const key = seriesKey(entry);
      if (seen.has(key)) continue; // 完全相同的 name+labels 序列取第一条（见模块头注释）
      seen.add(key);
      const labels = formatLabels(entry.labels);
      if (entry.type === 'histogram') {
        lines.push(`${name}_count${labels} ${formatValue(entry.count)}`);
        lines.push(`${name}_sum${labels} ${formatValue(entry.sum)}`);
      } else {
        lines.push(`${name}${labels} ${formatValue(entry.value)}`);
      }
    }
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

/**
 * 聚合 seat-agent 自身指标与各存活实例 agy-shell 回环 /internal/metrics 快照并渲染。
 * 单实例源不可达（超时/非 200/JSON 非法）降级跳过该实例，不影响整体 200；agy-shell
 * 条目聚合时 labels 追加 identity_id（覆盖写），保证多实例同名序列唯一。
 */
export async function renderAgentMetrics(registry: InstanceRegistry): Promise<string> {
  const snapshots: AggregatedMetricSnapshot[] = metrics.snapshot();
  await Promise.all(
    registry.list().map(async (inst) => {
      const port = inst.shell?.port;
      if (port === undefined) return;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/internal/metrics`, { signal: AbortSignal.timeout(METRICS_FETCH_TIMEOUT_MS) });
        if (!res.ok) return;
        const body: unknown = await res.json();
        if (!Array.isArray(body)) return;
        for (const entry of body as unknown[]) {
          if (entry === null || typeof entry !== 'object') continue;
          const candidate = entry as Partial<AggregatedMetricSnapshot>;
          if (typeof candidate.name !== 'string' || candidate.name === '') continue;
          if (candidate.type !== 'counter' && candidate.type !== 'gauge' && candidate.type !== 'histogram') continue;
          snapshots.push({
            name: candidate.name,
            type: candidate.type,
            labels: { ...(candidate.labels ?? {}), identity_id: inst.identityId },
            ...(candidate.value !== undefined ? { value: candidate.value } : {}),
            ...(candidate.count !== undefined ? { count: candidate.count } : {}),
            ...(candidate.sum !== undefined ? { sum: candidate.sum } : {}),
            ...(candidate.min !== undefined ? { min: candidate.min } : {}),
            ...(candidate.max !== undefined ? { max: candidate.max } : {}),
          });
        }
      } catch {
        // 降级：该实例的指标源本轮缺失，其余来源照常渲染。
      }
    }),
  );
  return renderPrometheusText(snapshots);
}
