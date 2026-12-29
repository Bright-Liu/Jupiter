import { Counter, Gauge, Registry } from 'prom-client';

import { findMetricDefinition, metricNameSchema } from '@jupiter/contracts';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { resolveSourceIp } from '../admission/source-ip.js';

/**
 * 指标注册表与请求可观测钩子（specs/platform-operations「可观测与敏感信息保护」、brief Task 8 Step 2）。
 *
 * 命名纪律：指标名全部取自 shared/contracts 的 METRIC_CATALOG 注册表（jupiter_ 前缀），
 * 服务内不私造指标名；构造时逐名过 metricNameSchema fail-fast，契约漂移在启动即暴露。
 * brief 里的 camelCase 工作名按语义映射到注册名：
 * - httpRequestsTotal            → jupiter_model_requests_total（准入通过的模型请求计数）
 *                                  + jupiter_request_rejections_total（被拒请求计数）
 * - admissionConcurrency         → jupiter_caller_concurrent_rounds
 * - admissionRpmRejectedTotal    → jupiter_request_rejections_total{reason='429'}
 * brief 要求的 route / status_code / error_code 维度：注册表指标无这些标签（增补需走
 * OpenSpec 变更评审），按 caller_id、路由、状态码的明细由结构化请求日志承担（见
 * attachRequestObservability，规格「至少包含 caller_id、关联 ID、路由、状态码…」）。
 *
 * 指标标签值安全边界：caller_id 来自数据库记录（或匿名占位），model 取命中的授权
 * pattern（基数有界，评审 I1），绝不含 APIKey、密钥哈希、提示词正文或连接串。
 */

/** 三个注册指标的常量名；构造时对照契约注册表校验。 */
export const METRIC_NAMES = {
  /** 被拒请求计数（reason=401/403/429/503），覆盖 brief 的 admissionRpmRejectedTotal（429 切片）。 */
  requestRejections: 'jupiter_request_rejections_total',
  /** 接入方在途回合数（并发占用），即 brief 的 admissionConcurrency。 */
  callerConcurrentRounds: 'jupiter_caller_concurrent_rounds',
  /** 准入通过的模型请求计数，即 brief 的 httpRequestsTotal 在注册表内的对应条目。 */
  modelRequests: 'jupiter_model_requests_total',
} as const;

/**
 * 未鉴权/鉴权前请求在指标里的 caller_id 占位。
 * 含大写下划线，不可能命中真实 caller_id 形态（^[a-z][a-z0-9-]{2,63}$），杜绝标签串号。
 */
export const ANONYMOUS_CALLER_ID = '__anonymous__';

/**
 * 通道标签占位：模型请求的通道（channel）维度真实取值尚未落地——add-seat-dispatch 合并后
 * 派发链（DispatchService→seat-agent）已接入，但本指标的 channel 标签仍固定写
 * UNROUTED_CHANNEL='unrouted'（observeResponse 内），上游通道/渠道的归因维度待后续 change
 * 契约扩展后填充；标签占位值保证序列稳定，后续接入时按同序列语义迁移。
 */
export const UNROUTED_CHANNEL = 'unrouted';

/** 一次响应结束时的可观测事实；由请求可观测钩子从请求上下文收集。 */
export interface ResponseObservation {
  /** 路由模板（如 /v1/chat/completions）；未匹配路由记 unmatched。 */
  route: string;
  /** 最终 HTTP 状态码。 */
  statusCode: number;
  /** 接入方 ID；缺省（未鉴权）按匿名占位计数。 */
  callerId?: string;
  /**
   * 通过完整准入的授权 pattern（如 `agy-gemini-*` 或精确名）；缺省表示请求未过准入。
   * 值由 pipeline 的 modelAuthGuard 从 assertModelAllowed 取得，绝不使用客户端原始
   * 模型串——model 标签基数上界 = 每 caller 授权 pattern 数 × caller 数（评审 I1）。
   */
  admittedModel?: string;
}

/**
 * 服务指标注册表。三个指标全部来自契约注册表；实例由 server.ts 创建并贯穿装配，
 * 测试自行实例化，不引入模块级单例。
 */
export class ServiceMetrics {
  readonly registry = new Registry();

  private readonly rejections: Counter<string>;
  private readonly modelRequests: Counter<string>;
  private readonly concurrency: Gauge<string>;

  constructor() {
    // 契约守护：注册表里查不到的名字直接抛错（fail-fast，防止私造名悄悄上线）。
    for (const name of Object.values(METRIC_NAMES)) {
      if (!metricNameSchema.safeParse(name).success || findMetricDefinition(name) === undefined) {
        throw new Error(`metric ${name} is not registered in @jupiter/contracts METRIC_CATALOG`);
      }
    }
    this.rejections = new Counter({
      name: METRIC_NAMES.requestRejections,
      help: '按 caller_id 与拒绝原因（401/403/429/503）分类的拒绝计数',
      labelNames: ['caller_id', 'reason'],
      registers: [this.registry],
    });
    this.modelRequests = new Counter({
      name: METRIC_NAMES.modelRequests,
      help: '准入通过后的模型请求计数，status 为 HTTP 状态码字符串',
      labelNames: ['caller_id', 'model', 'channel', 'status'],
      registers: [this.registry],
    });
    this.concurrency = new Gauge({
      name: METRIC_NAMES.callerConcurrentRounds,
      help: '接入方在途回合数（并发占用）',
      labelNames: ['caller_id'],
      registers: [this.registry],
    });
  }

  /**
   * 记录一次响应结束：拒绝类状态按 reason 计数；通过准入的请求按最终状态计入模型请求。
   * 非拒绝状态（404/500/501/200 等）不产生拒绝计数。
   */
  observeResponse(observation: ResponseObservation): void {
    const callerId = observation.callerId ?? ANONYMOUS_CALLER_ID;
    const reason = String(observation.statusCode) as '401' | '403' | '429' | '503';
    if (reason === '401' || reason === '403' || reason === '429' || reason === '503') {
      this.rejections.inc({ caller_id: callerId, reason });
    }
    if (observation.admittedModel !== undefined) {
      this.modelRequests.inc({
        caller_id: callerId,
        model: observation.admittedModel,
        channel: UNROUTED_CHANNEL,
        status: String(observation.statusCode),
      });
    }
  }

  /** 并发租约建立：该 caller 在途回合数加一（在准入链 acquire 成功后调用）。 */
  concurrencyUp(callerId: string): void {
    this.concurrency.inc({ caller_id: callerId });
  }

  /** 并发租约释放：该 caller 在途回合数减一（在幂等释放器确认租约存在后调用）。 */
  concurrencyDown(callerId: string): void {
    this.concurrency.dec({ caller_id: callerId });
  }

  /** 清空全部指标序列（测试隔离用；生产进程不调用）。保留注册关系，只重置序列值。 */
  reset(): void {
    this.rejections.reset();
    this.modelRequests.reset();
    this.concurrency.reset();
  }

  /** 渲染 Prometheus 文本格式（/metrics 响应体）。 */
  render(): Promise<string> {
    return this.registry.metrics();
  }

  /** Prometheus 文本格式的 Content-Type。 */
  get contentType(): string {
    return this.registry.contentType;
  }
}

/**
 * 注册 /metrics 路由：不要求接入方 APIKey（brief Step 2），但【部署约束】只允许
 * 内网管理面访问——一期在应用监听上暴露，由部署侧网络策略（安全组/NetworkPolicy）
 * 限制来源；独立管理监听端口不在本任务范围。该约束在 Task 10 文档中必须复述。
 */
export function registerMetricsRoute(app: FastifyInstance, metrics: ServiceMetrics): void {
  app.get('/metrics', async (_request, reply: FastifyReply) => {
    const body = await metrics.render();
    return reply.header('content-type', metrics.contentType).send(body);
  });
}

/**
 * 请求可观测实例钩子（onResponse）：一行结构化请求日志（路由、状态码、延迟、caller_id、
 * 关联 ID、来源 IP、拒绝时的错误码）加一次指标观测。日志经 redact 管道（logger 的
 * mixin/序列化器），指标标签值只含上述安全字段。规格要求的「延迟」维度在此日志承载
 * （直方图未注册，不私造）；来源 IP 与失败原因对应 specs/platform-operations
 * 「鉴权失败日志」场景（关联 ID、来源 IP、失败原因与时间，不记录 Authorization 头或 key）。
 */
export function attachRequestObservability(
  app: FastifyInstance,
  deps: {
    metrics: ServiceMetrics;
    logger?: { info(obj: object, msg: string): void };
    /**
     * 可信代理网段（TRUSTED_PROXY_CIDRS）；提供时 source_ip 经 resolveSourceIp 解析，
     * 与鉴权/管理审计口径一致（评审修复：旧 request.ip 在代理后恒记 LB 地址，
     * 「鉴权失败日志」归因失真）；缺省保持旧行为（直连对端）。
     */
    trustedProxyCidrs?: readonly string[];
  }
): void {
  app.addHook('onResponse', async (request: FastifyRequest, reply: FastifyReply) => {
    // 路由标签用模板（routeOptions.url），未匹配路由固定记 unmatched，防止 404 路径打爆标签基数。
    const route = request.routeOptions?.url ?? 'unmatched';
    const durationMs = Math.round(reply.elapsedTime * 100) / 100;
    const callerId = request.caller?.callerId;
    // 来源 IP 与鉴权同口径：可信代理网段内才采信 X-Forwarded-For（resolveSourceIp）。
    const sourceIp =
      deps.trustedProxyCidrs !== undefined
        ? resolveSourceIp(request.ip, request.headers['x-forwarded-for'], deps.trustedProxyCidrs)
        : request.ip;
    const observation: ResponseObservation = {
      route,
      statusCode: reply.statusCode,
      ...(callerId !== undefined ? { callerId } : {}),
      ...(request.admittedModel !== undefined ? { admittedModel: request.admittedModel } : {}),
    };
    deps.metrics.observeResponse(observation);
    deps.logger?.info(
      {
        route,
        status_code: reply.statusCode,
        duration_ms: durationMs,
        caller_id: callerId ?? ANONYMOUS_CALLER_ID,
        correlation_id: request.correlationId,
        source_ip: sourceIp,
        ...(request.rejectionCode !== undefined ? { error_code: request.rejectionCode } : {}),
        ...(request.admittedModel !== undefined ? { model: request.admittedModel } : {}),
      },
      'request completed'
    );
  });
}
