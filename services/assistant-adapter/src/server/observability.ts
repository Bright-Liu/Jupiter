/**
 * 拒绝指标与 /metrics 端点（spec 3.3「健康与运行指标」、brief Task 8）。
 *
 * - 指标名与标签集取自 shared/contracts METRIC_CATALOG 的登记条目：
 *   `jupiter_request_rejections_total{caller_id,reason}`，reason 取值限
 *   401/403/429/503（登记口径，构造时逐名校验，漂移即启动失败）；
 * - 拒绝归因读法（共享包暴露面）：共享包 errorHandler 在接管错误时把稳定错误码
 *   写入 `request.rejectionCode`（shared/admission/src/error-handler.ts），准入链的
 *   401/403/429/503 全部经它接管；上游段错误由路由处理器直写响应、不经 errorHandler，
 *   因此 `rejectionCode` 存在性就是「准入拒绝」的判别信号，本模块不复制共享包逻辑；
 * - reason 标签值按登记取值域取 HTTP 状态码字符串（与 seat-router 的拒绝指标同口径），
 *   rejectionCode（caller_api_key_invalid 等稳定码）不在登记值域内，不作标签值；
 * - caller_id 标签取准入链挂载的接入方身份；鉴权前的拒绝（如缺凭证 401）无身份，
 *   用匿名占位计数，占位含大写下划线，不可能命中真实 caller_id 形态（^[a-z][a-z0-9-]{2,63}$）；
 * - /metrics 不要求接入方 APIKey（与 seat-router 同约定），部署侧用网络策略限制来源。
 *
 * 标签值安全边界：caller_id 来自数据库记录或匿名占位，reason 是状态码枚举，
 * 绝不含 APIKey、密钥哈希、提示词正文或连接串。
 */

import { findMetricDefinition, metricNameSchema } from '@jupiter/contracts';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Counter, type Registry } from 'prom-client';

/** 登记指标名（shared/contracts METRIC_CATALOG）。 */
const REJECTIONS_METRIC_NAME = 'jupiter_request_rejections_total';

/** 拒绝 reason 标签的登记取值域（shared/contracts REJECTION_REASONS 同集合）。 */
const REJECTION_REASONS: ReadonlySet<string> = new Set(['401', '403', '429', '503']);

/** 未鉴权请求在拒绝指标 caller_id 标签里的占位（语义同 seat-router ANONYMOUS_CALLER_ID）。 */
export const ANONYMOUS_CALLER_ID = '__anonymous__';

/**
 * 在注册表上创建拒绝计数器。名称未登记时启动即失败（与 src/server/metrics.ts
 * 的 registeredHelp 同纪律，防止私造名悄悄上线）。
 */
export function createRejectionsCounter(registry: Registry): Counter<string> {
  metricNameSchema.parse(REJECTIONS_METRIC_NAME);
  const definition = findMetricDefinition(REJECTIONS_METRIC_NAME);
  if (definition === undefined) {
    throw new Error(`指标 ${REJECTIONS_METRIC_NAME} 未登记在 METRIC_CATALOG，拒绝创建`);
  }
  return new Counter({
    name: REJECTIONS_METRIC_NAME,
    help: definition.description,
    labelNames: ['caller_id', 'reason'],
    registers: [registry],
  });
}

/**
 * 注册 /metrics 端点与拒绝计数 onResponse 钩子。
 *
 * - 计数条件：`request.rejectionCode` 存在（共享包 errorHandler 接管过本次请求）
 *   且最终状态落在登记取值域内。上游段的 503（upstream_unavailable / identity_unavailable）
 *   由处理器直写响应、rejectionCode 不存在，不混入准入拒绝计数；
 * - 钩子挂实例级 onResponse：被拒请求没有并发租约，attachLeaseReleaseHooks 的
 *   释放钩子对它们是空检查，两个钩子互不依赖、顺序无关。
 */
export function registerMetricsEndpoint(app: FastifyInstance, registry: Registry): void {
  const rejections = createRejectionsCounter(registry);

  app.addHook('onResponse', async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.rejectionCode === undefined) return;
    const reason = String(reply.statusCode);
    if (!REJECTION_REASONS.has(reason)) return;
    rejections.inc({ caller_id: request.caller?.callerId ?? ANONYMOUS_CALLER_ID, reason });
  });

  app.get('/metrics', async (_request: FastifyRequest, reply: FastifyReply) => {
    const body = await registry.metrics();
    return reply.header('content-type', registry.contentType).send(body);
  });
}
