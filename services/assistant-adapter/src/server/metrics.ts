/**
 * 尝试指标（assistant-adapter Task 9）。
 *
 * 来源（task-9-brief.md）：contracts METRIC_CATALOG 中通道一相关三项：
 * - jupiter_model_requests_total{caller_id,model,channel,status}（counter）；
 * - jupiter_request_duration_ms{caller_id,channel}（histogram）；
 * - jupiter_request_first_chunk_ms{caller_id,channel}（histogram）。
 * channel 标签固定 'channel1'（本服务只接通道一）。
 *
 * status 标签推导（任务裁决，取 HTTP 状态字符串）：
 * - success → '200'；
 * - cancelled → '499'（客户端关闭连接，nginx 惯例）；
 * - failed 且 errorClass 形如 upstream_status_N → N（上游原始状态）；
 * - 其余 failed → '502'（上游故障的对外归一状态，见 src/errors.ts）。
 *
 * 纪律：
 * - 指标名必须登记在 contracts METRIC_CATALOG，创建时即过 metricNameSchema
 *   校验，漂移时进程启动即失败（与 src/errors.ts 对外码校验同纪律）；
 * - help 文案取自 METRIC_CATALOG 的 description，避免两处维护漂移；
 * - 直方图分桶用毫秒刻度，覆盖首分片（百毫秒级）到整请求（数十秒级）。
 */

import { findMetricDefinition, metricNameSchema } from '@jupiter/contracts';
import { Counter, Histogram, Registry } from 'prom-client';

import type { AttemptLedgerDraft, AttemptMetrics } from '../executor/assist-executor.js';

/** 本服务固定通道归属。 */
const CHANNEL1 = 'channel1';

/** 直方图分桶（毫秒），两个直方图共用同一刻度便于对比。 */
const MS_BUCKETS = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000];

/**
 * 从尝试草稿推导 status 标签，规则见模块头注释。
 * errorClass 的 upstream_status_N 形态由 src/errors.ts errorClassFor 产出；
 * model_not_allowed（tasks 4.2）对外是 403 受控拒绝，不落 502 兜底。
 */
function statusLabelFor(draft: AttemptLedgerDraft): string {
  if (draft.status === 'success') return '200';
  if (draft.status === 'cancelled') return '499';
  if (draft.errorClass === 'model_not_allowed') return '403';
  const match = /^upstream_status_(\d{3})$/.exec(draft.errorClass ?? '');
  return match?.[1] ?? '502';
}

/**
 * 取登记指标的 help 文案；名称未登记时启动即失败。
 * metricNameSchema 先拦未登记名，findMetricDefinition 兜底取 description。
 */
function registeredHelp(name: string): string {
  metricNameSchema.parse(name);
  const definition = findMetricDefinition(name);
  if (definition === undefined) {
    throw new Error(`指标 ${name} 未登记在 METRIC_CATALOG，拒绝创建`);
  }
  return definition.description;
}

/**
 * 创建尝试指标实现。registry 缺省时内部新建一个 Registry，
 * 各实例互不串扰（便于测试隔离）；生产侧传入共享 registry 统一暴露。
 */
export function createAttemptMetrics(registry?: Registry): AttemptMetrics {
  const reg = registry ?? new Registry();

  const requestsTotal = new Counter({
    name: 'jupiter_model_requests_total',
    help: registeredHelp('jupiter_model_requests_total'),
    labelNames: ['caller_id', 'model', 'channel', 'status'],
    registers: [reg],
  });

  const durationMs = new Histogram({
    name: 'jupiter_request_duration_ms',
    help: registeredHelp('jupiter_request_duration_ms'),
    labelNames: ['caller_id', 'channel'],
    buckets: MS_BUCKETS,
    registers: [reg],
  });

  const firstChunkMs = new Histogram({
    name: 'jupiter_request_first_chunk_ms',
    help: registeredHelp('jupiter_request_first_chunk_ms'),
    labelNames: ['caller_id', 'channel'],
    buckets: MS_BUCKETS,
    registers: [reg],
  });

  // 多模态输入逐张计数（add-multimodal-image-input tasks 3.5/design D7）：labels 全部
  // 有界枚举；通道一探针批准前无 accepted 序列，被拒图片由图像拒绝路径计入
  // （result=rejected，format/size_bucket 取请求侧可得的保守值，reason=channel1_unsupported）。
  const multimodalImages = new Counter({
    name: 'jupiter_multimodal_images_total',
    help: registeredHelp('jupiter_multimodal_images_total'),
    labelNames: ['channel', 'format', 'size_bucket', 'result', 'reason'],
    registers: [reg],
  });

  return {
    observeAttempt(draft: AttemptLedgerDraft & { callerId: string; model: string }): void {
      const labels = { caller_id: draft.callerId, channel: CHANNEL1 };
      requestsTotal.inc({ ...labels, model: draft.model, status: statusLabelFor(draft) }, 1);
      durationMs.observe(labels, draft.totalMs);
      // 未收到首分片（如输出开始前失败）没有延迟可观测，跳过而不是记 0。
      if (draft.firstChunkMs !== null) {
        firstChunkMs.observe(labels, draft.firstChunkMs);
      }
    },
    countImage(input: { format: string; sizeBucket: string; result: 'accepted' | 'rejected'; reason: string }): void {
      multimodalImages.inc({ channel: CHANNEL1, ...input }, 1);
    },
  };
}
