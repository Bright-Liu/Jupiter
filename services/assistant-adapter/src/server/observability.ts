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
 * 丢弃模式下被丢弃的不支持参数所写入的响应头（逗号分隔）。
 * 调用方据此知道请求被改写过；访问日志从同一个头读取，不另存请求级状态。
 */
export const DROPPED_PARAMS_HEADER = 'x-jupiter-dropped-params';

/**
 * 工具调用模式响应头（add-adapter-tool-simulation design D9）：
 * 每个聊天响应标注本请求对 caller 的模拟结论 simulated|disabled，
 * 让调用方与探针结论可发现。与丢弃头同机制下发。
 */
export const TOOL_CALLING_HEADER = 'x-jupiter-tool-calling';

/** 逐请求访问日志端口：一行结构化日志。obj 只含下面列出的安全字段，不含凭证与提示词。 */
export interface RequestLog {
  info: (obj: object, msg: string) => void;
}

/**
 * 注册逐请求访问日志（实例级 onResponse 钩子）。
 *
 * 字段口径对齐 seat-router 的 attachRequestObservability：路由、状态码、耗时、
 * caller_id、关联 ID、来源 IP，被准入链拒绝时附稳定错误码（rejectionCode）。
 *
 * 为什么需要这一行：台账行只覆盖走到上游的尝试；鉴权、限流被拒的请求没有台账行，
 * 调用方拿着错误体里的 request_id 时，只能靠这一行在日志里找到对应请求。
 *
 * - 路由记模板（routeOptions.url），未匹配路由固定记 unmatched，防止 404 路径
 *   的随机 URL 打爆日志；
 * - /health/ 探针不记：kubelet 每 10 秒一次，记下来全是噪声；
 * - 鉴权前被拒的请求没有身份，caller_id 记匿名占位（与拒绝指标同口径）；
 * - 丢弃模式下附 droppedParams（读自 DROPPED_PARAMS_HEADER）。
 */
export function registerRequestLog(app: FastifyInstance, log: RequestLog): void {
  app.addHook('onResponse', async (request: FastifyRequest, reply: FastifyReply) => {
    const route = request.routeOptions?.url ?? 'unmatched';
    if (route.startsWith('/health/')) return;
    const callerId = request.caller?.callerId;
    const droppedParams = reply.getHeader(DROPPED_PARAMS_HEADER);
    log.info(
      {
        route,
        statusCode: reply.statusCode,
        durationMs: Math.round(reply.elapsedTime * 100) / 100,
        callerId: callerId ?? ANONYMOUS_CALLER_ID,
        correlationId: request.correlationId,
        sourceIp: request.ip,
        ...(request.rejectionCode !== undefined ? { errorCode: request.rejectionCode } : {}),
        // 丢弃模式下才有：本次请求被丢弃的不支持参数。
        ...(typeof droppedParams === 'string' ? { droppedParams } : {}),
      },
      'request completed'
    );
  });
}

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
 *   释放钩子对它们是空检查，两个钩子互不依赖、顺序无关；
 * - syncMetrics（tasks 2.6）：台账 writer 计数是进程内累计值，渲染前差值同步
 *   进注册表（与 seat-ledger 的 syncMetrics 回调同构）；缺省不同步。
 */
export function registerMetricsEndpoint(
  app: FastifyInstance,
  registry: Registry,
  syncMetrics?: () => void,
): void {
  const rejections = createRejectionsCounter(registry);

  app.addHook('onResponse', async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.rejectionCode === undefined) return;
    const reason = String(reply.statusCode);
    if (!REJECTION_REASONS.has(reason)) return;
    rejections.inc({ caller_id: request.caller?.callerId ?? ANONYMOUS_CALLER_ID, reason });
  });

  app.get('/metrics', async (_request: FastifyRequest, reply: FastifyReply) => {
    syncMetrics?.();
    const body = await registry.metrics();
    return reply.header('content-type', registry.contentType).send(body);
  });
}
