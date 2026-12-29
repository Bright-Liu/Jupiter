import { pathToFileURL } from 'node:url';

import type { FastifyInstance } from 'fastify';
import { type Redis } from 'ioredis';
import type { Registry } from 'prom-client';
import type { Pool } from 'pg';

import { createAdmissionRedis } from './admission/redis.js';
import { ConcurrencyLimiter } from './admission/concurrency-limiter.js';
import { attachLeaseReleaseHooks, createAdmissionHook } from './admission/pipeline.js';
import { RpmLimiter } from './admission/rpm-limiter.js';
import { registerAdminRoutes } from './admin/routes.js';
import { registerPaygAdminRoutes } from './admin/payg-routes.js';
import { registerSchedulingAdminRoutes } from './admin/scheduling-routes.js';
import { AuditRepository } from './audit/audit-repository.js';
import { registerInferenceRoutes, buildApp, type InferenceRouteDeps } from './app.js';
import { SchedulingUnavailableError } from './scheduling/scheduling-errors.js';
import { createSeatAgentDirectory } from './scheduling/seat-agent-directory.js';
import { createCallerAuthHook } from './auth/caller-auth.js';
import { CapacityDrainRepository } from './capacity/capacity-drain-repository.js';
import { CapacityMetrics } from './capacity/capacity-metrics.js';
import { DrainExclusionSelector } from './capacity/drain-gate.js';
import { createDrainingIdentityProvider } from './capacity/draining-targets.js';
import { registerCapacityAdminRoutes } from './capacity/capacity-routes.js';
import { CallerRepository } from './callers/caller-repository.js';
import { ApiKeyRepository } from './callers/key-repository.js';
import { CallerService } from './callers/service.js';
import { ConfigError, loadConfig } from './config.js';
import { closeDb, createDb } from './db/client.js';
import type { HealthCheckers } from './health/routes.js';
import { ServiceMetrics } from './observability/metrics.js';
import { createPinoLogger } from './observability/redact.js';
import {
  createChatCompletionsHandler,
  createUpstreamFaultDisposition,
} from './routes/chat-dispatch.js';
import { createAnthropicMessagesHandler } from './routes/anthropic-messages.js';
import { createResponsesDispatchHandler } from './routes/responses-dispatch.js';
import { registerModelsRoutes } from './routes/models.js';
import { CandidateSelector } from './scheduling/candidate-selector.js';
import { type DispatchSelector, DispatchService } from './scheduling/dispatch-service.js';
import { SchedulingMetrics } from './scheduling/scheduling-metrics.js';
import { SchedulingEventPruner } from './scheduling/event-pruner.js';
import { IdentityFaultRepository, SchedulingBreakerStore } from './scheduling/breaker-store.js';
import { FaultHandler } from './scheduling/fault-handler.js';
import { IdentityRepository } from './scheduling/identity-repository.js';
import { IdentityStateStore } from './scheduling/identity-state-store.js';
import { ModelBlockStore } from './scheduling/model-block-store.js';
import {
  bindHealthyPodsProbe,
  PodHeartbeatProbe,
  PodHeartbeatWriter,
} from './scheduling/pod-heartbeat.js';
import { PolicyRepository } from './scheduling/policy-repository.js';
import { DispatchReliabilityMetrics } from './scheduling/reliability-metrics.js';
import { SchedulingEventRepository } from './scheduling/scheduling-event-repository.js';
import { StateReconciler } from './scheduling/state-reconciler.js';
import { HttpSeatAgent } from './scheduling/seat-agent-http.js';
import { StickyManager } from './scheduling/sticky-manager.js';
import { assemblePaygFallback, type PaygFallbackComponents } from './payg/payg-assembly.js';
import type { FallbackOrchestrator } from './payg/fallback-orchestrator.js';

/**
 * 服务入口：启动即校验配置，缺配置直接拒绝启动（配置错误消息不含任何变量值）。
 * 数据库迁移是部署步骤（`npm run migrate`），启动时不自动执行。
 *
 * 可观测装配（Task 8）：pino 结构化日志（redact.ts 脱敏管道）、/health/live、/health/ready
 * （SELECT 1 与 PING 各 1 秒超时）、/metrics（注册表内三个 jupiter_ 指标 + 请求日志）。
 * /metrics 不要求接入方 APIKey，但只允许内网管理面访问，由部署侧网络策略限制（Task 10 文档复述）。
 *
 * 优雅停机：SIGTERM/SIGINT 挂同一关停序列，顺序 app.close()（停收新请求、等在途完成）
 * → 两条 Redis 逐个 quit → closeDb(pool)，与 seat-ledger 的 server.ts 范式一致。
 * 序列由 createShutdownRunner 生成并内置幂等保护，信号挂载由 registerShutdownSignals
 * 负责（触发后自摘监听防重入）；两者独立导出，单测用注入桩覆盖（graceful-shutdown.test.ts）。
 */

/** 关停所需的日志最小结构面（pino Logger 结构性满足，测试可注入桩）。 */
export interface ShutdownLogger {
  warn: (fields: Record<string, unknown>, message: string) => void;
}

/** 关停所需的 Redis 最小结构面（AdmissionRedis 结构性满足，测试可注入桩）。 */
export interface ShutdownRedis {
  quit(): Promise<unknown>;
  disconnect(): void;
}

/**
 * 派发栈后台运行时（harden-dispatch-state-machine D2/D6）：对账循环、副本心跳与
 * 事件清理的定时器集合与其专用 Redis 连接。关停序列先 stop 全部定时器再 quit 连接。
 */
export interface SchedulingBackgroundComponents {
  /** 停掉派发栈全部后台定时器（对账/心跳/事件清理）；幂等。 */
  stop(): void;
  /** 对账循环与心跳写入/探针共用的调度侧 Redis 连接；未启用任何后台循环时缺省。 */
  redis?: ShutdownRedis;
}

/** 优雅关停所需组件：HTTP 应用、准入与 capacity 两条 Redis 连接、数据库连接池。 */
export interface ShutdownComponents {
  app: Pick<FastifyInstance, 'close'>;
  /** 准入 Redis（调度 store、RPM 限制器与并发限制器共用的那条连接）。 */
  admissionRedis: ShutdownRedis;
  /** 容量管理面专用 Redis（一 store 一连接装配约定的第二条连接）。 */
  capacityRedis: ShutdownRedis;
  /** 通道二派发栈专属 Redis（IdentityStateStore 独占，add-seat-dispatch）；未装配派发时缺省。 */
  schedulingRedis?: ShutdownRedis;
  /** 派发栈后台循环（对账/心跳/事件清理）与其专用连接；未装配派发时缺省。 */
  schedulingBackground?: SchedulingBackgroundComponents;
  /**
   * 容量指标周期采集停止句柄（complete-capacity-runtime D5）：app.close 后、closeDb 前
   * clearInterval，避免关停中 tick 撞到已关闭连接池；未装配指标时缺省。
   */
  stopCapacityMetrics?: () => void;
  /**
   * PAYG 兜底运行时（add-payg-fallback-guard payg-assembly）：gauge 定时器 + 台账
   * 客户端/池的 stop() 与两条专用 Redis 连接；未启用 PAYG（默认）时缺省（零装配）。
   */
  payg?: PaygFallbackComponents;
  pool: Pool;
  logger: ShutdownLogger;
}

/**
 * 创建幂等的关停序列（runShutdown）。
 *
 * 顺序：app.close() → 派发栈后台定时器 clearInterval（对账/心跳/事件清理）→
 * 容量指标周期采集 stop（complete-capacity-runtime D5）→
 * 准入 Redis quit → capacity Redis quit → 派发栈 Redis quit → 后台循环 Redis quit →
 * PAYG 兜底组件（gauge 定时器/台账客户端停 + 两条 payg Redis quit；置于 capacity
 * 之后、pool 之前）→ closeDb(pool)（db/client.ts 现成的池关闭函数：等在途查询结束、
 * 关闭全部空闲连接）。app.close() 停收新请求并等在途请求自然完成（在途回合的续期
 * 定时器挂在回合终态，不受后台定时器清理影响）；后台定时器在在途排空后停表，再逐条
 * 关 Redis——clearInterval 先于 Redis quit（harden-dispatch-state-machine D2 停机范式）。
 * 这里不设在途等待上限，兜底交给容器运行时：k8s 默认
 * terminationGracePeriodSeconds=30s，宽限期到点 SIGKILL 强杀。需要更长排空窗口时
 * 在部署清单调大宽限期，不在本服务代码内实现。
 *
 * 单条 Redis quit 失败（连接已坏时 ioredis 会拒绝 quit）只记 warn 并立即
 * disconnect，不阻断后续组件关停。幂等：stopped 标志保证重复调用（双信号、
 * 信号与外部调用并发）只走一次，避免 app.close() 二次执行 reject 成 unhandled。
 */
export function createShutdownRunner(components: ShutdownComponents): () => Promise<void> {
  let stopped = false;
  const runShutdown = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await components.app.close();
    components.schedulingBackground?.stop();
    components.stopCapacityMetrics?.();
    await closeRedisGracefully(components.admissionRedis, components.logger);
    await closeRedisGracefully(components.capacityRedis, components.logger);
    if (components.schedulingRedis !== undefined) {
      await closeRedisGracefully(components.schedulingRedis, components.logger);
    }
    if (components.schedulingBackground?.redis !== undefined) {
      await closeRedisGracefully(components.schedulingBackground.redis, components.logger);
    }
    if (components.payg !== undefined) {
      // stop()：清 gauge 定时器 + LedgerClient.close()（尽力 flush 台账队列）+ 台账池 end。
      await components.payg.stop();
      await closeRedisGracefully(components.payg.redis, components.logger);
      await closeRedisGracefully(components.payg.subscriberRedis, components.logger);
    }
    await closeDb(components.pool);
  };
  return runShutdown;
}

/** 单条 Redis 的尽力关闭：quit 失败记 warn 并立即断开，不向调用方抛错。 */
async function closeRedisGracefully(redis: ShutdownRedis, logger: ShutdownLogger): Promise<void> {
  try {
    await redis.quit();
  } catch (error) {
    logger.warn({ err: error }, 'redis graceful quit failed, disconnecting');
    redis.disconnect();
  }
}

/**
 * SIGTERM/SIGINT 挂同一关停序列；触发后自摘监听防重入（与 seat-ledger 一致）。
 * 返回解挂函数，测试用例结束后清理监听，避免污染同进程的其他用例。
 */
export function registerShutdownSignals(runShutdown: () => Promise<void>): () => void {
  const onSignal = (): void => {
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    void runShutdown();
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);
  return () => {
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
  };
}

/** 启动 seat-router：装配依赖、监听端口并挂优雅停机信号。配置错误向上抛给入口 catch。 */
export async function startServer(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const config = loadConfig(env);
  const logger = createPinoLogger();
  const metrics = new ServiceMetrics();
  const pool = await createDb({ databaseUrl: config.databaseUrl }, logger);
  const audit = new AuditRepository(pool);
  const callerService = new CallerService({
    pool,
    callers: new CallerRepository(pool),
    keys: new ApiKeyRepository(pool),
    audit,
  });
  // 连接断开时命令层 fail closed（503），Redis 恢复后自动重连，无需重启进程。
  const redis = createAdmissionRedis(config.redisUrl, logger);
  // 健康检查探针：SELECT 1 与 PING；1 秒超时在 registerHealthRoutes 内统一施加。
  const healthCheckers: HealthCheckers = {
    checkPostgres: async () => {
      await pool.query('SELECT 1');
    },
    checkRedis: async () => {
      await redis.ping();
    },
  };
  const app = buildApp({
    logger,
    metrics,
    health: healthCheckers,
    // 请求体上限（评审 P1）：Fastify 默认 1 MiB 卡死长上下文直连面，缺省 32 MiB。
    bodyLimit: config.requestBodyLimitBytes,
    // 请求日志来源 IP 与鉴权/审计同口径（评审修复）：可信代理网段内才采信 XFF。
    trustedProxyCidrs: config.trustedProxyCidrs,
  });
  registerAdminRoutes(app, {
    adminTokens: config.adminTokens,
    opsTokens: config.opsTokens,
    callerService,
    audit,
    trustedProxyCidrs: config.trustedProxyCidrs,
  });
  // 调度管理面（4.1）：身份/策略/熔断恢复 API；IdentityStateStore 在注册内独占 redis 连接。
  // 审计行由 IdentityService 在自身事务内落库，不走共享 audit 实例。
  registerSchedulingAdminRoutes(app, {
    adminTokens: config.adminTokens,
    opsTokens: config.opsTokens,
    pool,
    redis,
    trustedProxyCidrs: config.trustedProxyCidrs,
  });
  // 容量管理面（add-capacity-control tasks.md 2.1/3.1）：快照/建议/配置/排空/事件 API。
  // capacity 的 IdentityStateStore 独占下面这条专用连接（一 store 一连接装配约定），
  // 与调度/准入的 redis 实例隔离；粘滞扫描在同一连接上只用只读 SCAN/GET 单命令，
  // 不产生 MULTI/EXEC、剥不掉任何 WATCH（capacity-routes.ts 头注释），不违反独占约定。
  const capacityRedis = createAdmissionRedis(config.redisUrl, logger);
  // 容量指标（complete-capacity-runtime 组3，design D5）：与 /metrics、请求指标共用
  // ServiceMetrics.registry（prom-client 同名重复注册会抛错，全进程只构造一次）；
  // 注入 capacity 路由启动周期采集，并同时作派发链排空排除计数 sink（D4.5）。
  const capacityMetrics = new CapacityMetrics({ registry: metrics.registry });
  const capacityRoutesHandle = registerCapacityAdminRoutes(app, {
    adminTokens: config.adminTokens,
    opsTokens: config.opsTokens,
    pool,
    redis: capacityRedis,
    trustedProxyCidrs: config.trustedProxyCidrs,
    slotCapacityPods: config.slotCapacityPods,
    metrics: capacityMetrics,
    capacityMetricsIntervalMs: config.capacityMetricsIntervalMs,
    logger,
  });
  // 模型接口：鉴权 preHandler 与 RPM 限制器共享同一批仓库与 Redis 连接。
  const keys = new ApiKeyRepository(pool);
  const callers = new CallerRepository(pool);
  const callerAuth = createCallerAuthHook({ keys, callers, trustedProxyCidrs: config.trustedProxyCidrs });
  const rpmLimiter = new RpmLimiter({ redis });
  // 并发限制器注入事件日志：release/续期失败路径补 warn（Task 7 评审 M3 交接项）。
  const concurrency = new ConcurrencyLimiter({ redis, logger });
  // 并发租约释放挂实例级生命周期钩子（onResponse/onError/onRequestAbort，幂等），
  // 并在同一释放路径维护 caller 并发仪表（jupiter_caller_concurrent_rounds）。
  attachLeaseReleaseHooks(app, concurrency, metrics);
  registerModelsRoutes(app, { callerAuth, rpmLimiter });
  // 通道二派发栈（add-seat-dispatch）：SEAT_AGENT_URL / SEAT_AGENT_SERVICE_TOKEN / POD_ID
  // 三者齐备才装配；任一缺省 `/v1/chat/completions` 维持 501 占位（部署顺序与回滚开关落在装配层）。
  // PAYG 兜底栈（add-payg-fallback-guard tasks 2.7/3.5）：PAYG_FALLBACK_ENABLED=false
  //（默认）时零装配；true 时先于派发栈装配，编排器注入 chat handler 的 deps.fallback。
  let paygFallback: ReturnType<typeof assemblePaygFallback> | undefined;
  if (config.paygFallbackEnabled) {
    paygFallback = assemblePaygFallback({ config, pool, logger, registry: metrics.registry });
    // PAYG 管理面接线（评审 P2：此前只装配编排器，registerPaygAdminRoutes 无调用点，
    // settings/policies/budget/kill-switch 四组管理 API 线上不可达，二次确认门与
    // 急停端点全部失效）。PAYG 启用即注册，鉴权口径与其余 admin 面同源。
    if (paygFallback !== undefined) {
      const bridge = paygFallback.adminBridge;
      registerPaygAdminRoutes(app, {
        adminTokens: config.adminTokens,
        opsTokens: config.opsTokens,
        trustedProxyCidrs: config.trustedProxyCidrs,
        settings: bridge.settings,
        policies: bridge.policies,
        budget: bridge.budget,
        audit,
        logger,
        notifyConfigChange: bridge.notifyConfigChange,
      });
    }
  }
  let dispatchHandler: ReturnType<typeof assembleDispatchStack> | undefined;
  let schedulingRedis: ShutdownRedis | undefined;
  let schedulingBackground: SchedulingBackgroundComponents | undefined;
  if (config.seatAgentUrl !== undefined && config.seatAgentToken !== undefined && config.podId !== undefined) {
    const dispatchRedis = createAdmissionRedis(config.redisUrl, logger);
    schedulingRedis = dispatchRedis;
    // 可靠性指标（harden-dispatch-state-machine D7）：与既有指标同口输出（ServiceMetrics.registry）。
    const reliabilityMetrics = new DispatchReliabilityMetrics({ registry: metrics.registry });
    // 对账循环与心跳写入/探针的调度侧第 4 条 Redis 连接（一 store 一连接约定不受影响：
    // 本连接只做 SET/SCAN/DEL 单命令，不产生 MULTI/EXEC）。
    const reconcileRedis = createAdmissionRedis(config.redisUrl, logger);
    const stack = assembleDispatchStack({
      pool,
      redis: dispatchRedis,
      reconcileRedis,
      seatAgentUrl: config.seatAgentUrl,
      seatAgentToken: config.seatAgentToken,
      podId: config.podId,
      roundTimeoutMs: config.dispatchRoundTimeoutMs,
      logger,
      metrics: reliabilityMetrics,
      registry: metrics.registry,
      stateMetricsIntervalMs: config.schedulingStateMetricsIntervalMs,
      paygFallback: paygFallback?.orchestrator,
      reconcile: {
        enabled: config.schedulingReconcileEnabled,
        intervalMs: config.schedulingReconcileIntervalMs,
      },
      podHeartbeat: {
        enabled: config.schedulingPodHeartbeatEnabled,
        intervalMs: config.schedulingPodHeartbeatIntervalMs,
        ttlMs: config.schedulingPodHeartbeatTtlMs,
      },
      lease: {
        ttlMs: config.dispatchLeaseTtlMs,
        renewEnabled: config.dispatchLeaseRenewEnabled,
        renewIntervalMs: config.dispatchLeaseRenewIntervalMs,
      },
      stickyRenewEnabled: config.schedulingStickyRenewEnabled,
      eventRetention: {
        enabled: config.schedulingEventRetentionEnabled,
        days: config.schedulingEventRetentionDays,
        intervalMs: config.schedulingEventPruneIntervalMs,
        batchSize: config.schedulingEventPruneBatchSize,
      },
      responsesCompatDropUnsupported: config.responsesCompatDropUnsupported,
      capacityDrainGateEnabled: config.capacityDrainGateEnabled,
      seatAgentOwnerMap: config.seatAgentOwnerMap,
      ...(config.seatAgentPodUrlTemplate !== undefined
        ? { seatAgentPodUrlTemplate: config.seatAgentPodUrlTemplate }
        : {}),
      capacityMetrics,
    });
    dispatchHandler = stack;
    schedulingBackground = stack.background;
  }
  // 推理路由：完整准入链（caller auth → model auth → RPM → 并发租约），准入后按装配走真实分发或 501 占位。
  registerInferenceRoutes(app, {
    admission: createAdmissionHook({ callerAuth, rpmLimiter, concurrency, metrics }),
    dispatch: dispatchHandler?.chat,
    anthropicDispatch: dispatchHandler?.messages,
    responses: dispatchHandler?.responses,
  });
  await app.listen({ port: config.port, host: '0.0.0.0' });

  const runShutdown = createShutdownRunner({
    app,
    admissionRedis: redis,
    capacityRedis,
    schedulingRedis,
    schedulingBackground,

    stopCapacityMetrics: capacityRoutesHandle.stopCapacityMetrics,
    ...(paygFallback !== undefined
      ? {
          payg: {
            stop: paygFallback.stop,
            redis: paygFallback.redis,
            subscriberRedis: paygFallback.subscriberRedis,
          },
        }
      : {}),
    pool,
    logger,
  });
  registerShutdownSignals(runShutdown);
}

/**
 * 通道二派发栈装配（add-seat-dispatch + harden-dispatch-state-machine）：调度侧
 * DispatchService 全依赖 + FaultHandler 故障处置 + HTTP 真实客户端 + 后台可靠性循环
 * （周期对账 / 副本心跳 / 事件保留期清理），产出 chat completions 处理器与后台运行时句柄。
 *
 * 连接纪律：IdentityStateStore 独占本栈专属 Redis 连接（一 store 一连接装配约定，与
 * capacity 的第三条连接同款）；PG 仓库共享连接池。健康 Pod 集合 v1：心跳开关开启时由
 * 副本心跳键 SCAN 得到（design D2，滚动更新免配置、死副本 TTL 后自动消失）；开关关闭
 * 回退身份状态扫描派生（warm_idle/busy 上的 distinct pod，旧行为）。对账循环为
 * reconciler 复用其自身 Redis 句柄做 SCAN/DEL 与心跳 SET/SCAN（全部单命令，不产生
 * MULTI/EXEC），不动 store 专属连接。
 *
 * 对账循环（design D2）：装配后立即调度首轮（不 await、不阻塞 app.listen），其后
 * setInterval 按 SCHEDULING_RECONCILE_INTERVAL_MS 运行；单飞标志保证上一轮未完成时
 * 跳过本轮并 warn；每完成一轮 reliability rounds +1；异常 catch 记结构化 warn 与
 * 失败计数（rounds 不增长即失败面），绝不让后台异常变成 unhandled rejection。
 * 开关 SCHEDULING_RECONCILE_ENABLED=false 时不创建任何定时器与首轮。
 */
function assembleDispatchStack(deps: {
  pool: Pool;
  /** 本栈专属 ioredis 连接（IdentityStateStore 独占）；关停由调用方纳入序列。 */
  redis: Redis;
  /** 对账循环与心跳写入/探针共用的调度侧第 4 条 Redis 连接（只做单命令）。 */
  reconcileRedis: Redis;
  seatAgentUrl: string;
  seatAgentToken: string;
  podId: string;
  roundTimeoutMs: number;
  /** Prometheus 注册表：调度指标与既有指标同口输出（ServiceMetrics.registry）。 */
  registry: Registry;
  /** 身份状态 gauge 观测间隔（毫秒）；0=关闭观测循环。 */
  stateMetricsIntervalMs: number;
  /** 结构化日志（对账/心跳/清理轮次与失败告警）。 */
  logger: { warn(obj: Record<string, unknown>, message: string): void; info(obj: Record<string, unknown>, message: string): void };
  /** 可靠性指标（对账轮次/动作计数；租约与粘滞续期计数）。 */
  metrics: DispatchReliabilityMetrics;
  reconcile: { enabled: boolean; intervalMs: number };
  podHeartbeat: { enabled: boolean; intervalMs: number; ttlMs: number };
  lease: { ttlMs: number; renewEnabled: boolean; renewIntervalMs: number };
  stickyRenewEnabled: boolean;
  eventRetention: { enabled: boolean; days: number; intervalMs: number; batchSize: number };
  /** Responses 兼容丢弃开关（add-openai-responses-api，默认 false 严格）。 */
  responsesCompatDropUnsupported: boolean;

  /** 排空候选过滤开关（CAPACITY_DRAIN_GATE_ENABLED）：false 时装配裸 CandidateSelector（D4.5）。 */
  capacityDrainGateEnabled: boolean;
  /** 属主映射（SEAT_AGENT_OWNER_MAP 解析产物，add-pool-multinode 2.3）；空=单节点回退。 */
  seatAgentOwnerMap: Record<string, string>;
  /** 每 Pod 基址模板（SEAT_AGENT_POD_URL_TEMPLATE）；属主映射非空时 MUST 提供。 */
  seatAgentPodUrlTemplate?: string;
  /**
   * 排空排除计数 sink 的最小结构面（CapacityMetrics 满足）；缺省不注入、选择器不计数。
   * 用结构类型而非具体类：装配层只依赖 recordExcluded 一个方法。
   */
  capacityMetrics?: { recordExcluded(count: number): void };
  /**
   * PAYG 兜底编排器（add-payg-fallback-guard tasks 3.6）；PAYG 未启用时缺省，
   * chat handler 的兜底分支整体不进（默认零付费流量红线）。
   */
  paygFallback?: FallbackOrchestrator;
}): {
  chat: InferenceRouteDeps['dispatch'];
  messages: InferenceRouteDeps['anthropicDispatch'];
  responses: InferenceRouteDeps['responses'];
  background: SchedulingBackgroundComponents;
} {
  // 属主映射是否已配置（多节点语义总开关）：排空排除名单与属主目录两处共用。
  const ownerMapConfigured = Object.keys(deps.seatAgentOwnerMap ?? {}).length > 0;
  const identityRepository = new IdentityRepository(deps.pool);
  const dispatchStore = new IdentityStateStore({ redis: deps.redis, metrics: deps.metrics });
  const schedulingEvents = new SchedulingEventRepository(deps.pool);
  // 调度指标（tasks 6.2）：与既有指标同口输出（deps.registry）。本实例同时是四个
  // 埋点端口（FaultHandler 拒绝/冷却、StickyManager 重绑定、BreakerStore 迁移）与
  // 身份状态 gauge 观测器；名册与标签漂移在构造即对照契约校验。
  const schedulingMetrics = new SchedulingMetrics({
    registry: deps.registry,
    identities: identityRepository,
    store: dispatchStore,
    events: schedulingEvents,
  });
  const breakerStore = new SchedulingBreakerStore(deps.pool, schedulingMetrics);
  const faultRepository = new IdentityFaultRepository(deps.pool);
  const modelBlockStore = new ModelBlockStore(deps.pool);
  const policyRepository = new PolicyRepository(deps.pool);

  const faultHandler = new FaultHandler({
    identities: identityRepository,
    store: dispatchStore,
    events: schedulingEvents,
    metrics: schedulingMetrics,
    cooldownMetrics: schedulingMetrics,
    faults: faultRepository,
    breakers: breakerStore,
    modelBlocks: modelBlockStore,
  });

  /** 旧健康集合来源（心跳关闭时的回滚路径）：身份状态扫描派生（保持旧行为）。 */
  const deriveHealthyPodsFromStates = async (): Promise<ReadonlySet<string>> => {
    const records = await identityRepository.list();
    const pods = new Set<string>();
    for (const record of records) {
      const entry = await dispatchStore.getState(record.identityId);
      if (
        entry !== null &&
        (entry.state === 'warm_idle' || entry.state === 'busy') &&
        entry.pod !== null
      ) {
        pods.add(entry.pod);
      }
    }
    return pods;
  };

  // 副本心跳（design D2）：开启则启动写入器并用心跳键探针；关闭则回退状态扫描探针。
  const heartbeatWriter = deps.podHeartbeat.enabled
    ? new PodHeartbeatWriter({
        redis: deps.reconcileRedis,
        podId: deps.podId,
        intervalMs: deps.podHeartbeat.intervalMs,
        ttlMs: deps.podHeartbeat.ttlMs,
        logger: deps.logger,
      })
    : undefined;
  heartbeatWriter?.start();
  const heartbeatProbe =
    heartbeatWriter !== undefined ? new PodHeartbeatProbe({ redis: deps.reconcileRedis, logger: deps.logger }) : undefined;
  const healthyPodsProbe = bindHealthyPodsProbe(heartbeatProbe, deriveHealthyPodsFromStates);

  const selector: DispatchSelector = new CandidateSelector({
    identities: identityRepository,
    store: dispatchStore,
    breakers: breakerStore,
    modelBlocks: modelBlockStore,
    healthyPods: healthyPodsProbe,
  });
  // 排空候选过滤（complete-capacity-runtime D4，tasks 2.7）：开关开启时在外层包
  // DrainExclusionSelector，名单 = 活跃身份排空目标 ∪ 活跃 Pod 排空目标上的身份
  // （provider 每次 select 读库派生，fail-closed 不静默跳过）；关闭时装配与旧行为
  // 完全一致，不构造 provider、不增加额外读。'draining' 不在重绑定白名单：绑定到
  // 被排除身份的粘滞会话保留绑定、不迁移、不调用 seat-agent（D4.4）。
  const dispatchSelector: DispatchSelector = deps.capacityDrainGateEnabled
    ? new DrainExclusionSelector({
        inner: selector,
        drainingIdentityIds: createDrainingIdentityProvider({
          drains: new CapacityDrainRepository(deps.pool),
          identities: identityRepository,
          store: dispatchStore,
          ...(ownerMapConfigured ? { ownerMap: deps.seatAgentOwnerMap } : {}),
        }),
        ...(deps.capacityMetrics !== undefined ? { metrics: deps.capacityMetrics } : {}),
      })
    : selector;
  const sticky = new StickyManager({ store: dispatchStore, events: schedulingEvents, metrics: schedulingMetrics });
  const agent = new HttpSeatAgent({
    baseUrl: deps.seatAgentUrl,
    token: deps.seatAgentToken,
  });
  // 属主目录（add-pool-multinode tasks 2.3/design D4）：多节点查表定向派发；
  // fail-closed（映射缺条目/模板缺失）抛 SchedulingUnavailableError 503 不发起 agent 调用。
  const seatAgentDirectory = createSeatAgentDirectory({
    ownerMap: deps.seatAgentOwnerMap ?? {},
    ...(deps.seatAgentPodUrlTemplate !== undefined
      ? { podUrlTemplate: deps.seatAgentPodUrlTemplate }
      : {}),
  });
  // 属主映射整体未配置（directory 的 single-node-fallback 态）不注入 resolver：
  // DispatchService 的 resolveOwner===undefined 才是单节点旧语义（busy 写 router
  // podId、targetBaseUrl 缺省走 SEAT_AGENT_URL）。此前恒注入让 resolver 在单节点
  // 分支恒返 null，每个已占租约的回合都 503（评审 P0），与 owner-directed-dispatch.test
  // 的装配契约（单节点=不注入）冲突。map 已配置才进入多节点语义，缺条目 fail-closed
  // 由 resolver 抛错承担（DispatchService 侧已保证抛错前释放租约并记事件）。
  const resolveOwner = ownerMapConfigured
    ? (identityId: string): { podName: string; baseUrl: string } | null => {
        const resolved = seatAgentDirectory.resolve(identityId);
        if (resolved.mode === 'single-node-fallback') return null; // 防御：map 非空时不可达
        if (resolved.mode === 'fail-closed') {
          throw new SchedulingUnavailableError(`dispatch owner unresolved (${resolved.reason})`, 30);
        }
        return { podName: resolved.podName, baseUrl: resolved.baseUrl };
      }
    : undefined;
  const dispatchService = new DispatchService({
    sticky,
    selector: dispatchSelector,
    store: dispatchStore,
    identities: identityRepository,
    events: schedulingEvents,
    agent,
    podId: deps.podId,
    resolveOwner,
    leaseTtlMs: deps.lease.ttlMs,
    leaseRenewEnabled: deps.lease.renewEnabled,
    leaseRenewIntervalMs: deps.lease.renewIntervalMs,
    stickyRenewEnabled: deps.stickyRenewEnabled,
    metrics: deps.metrics,
    logger: deps.logger,
    onUpstreamError: createUpstreamFaultDisposition({ handler: faultHandler, policy: policyRepository }),
  });

  // ---- 后台可靠性循环（对账 + 事件保留期清理） ----

  const reconciler = new StateReconciler({
    identities: identityRepository,
    policy: policyRepository,
    store: dispatchStore,
    redis: deps.reconcileRedis,
    metrics: deps.metrics,
    cooldownMetrics: schedulingMetrics,
  });

  let reconcileInFlight = false;
  const runReconcileOnce = async (trigger: 'startup' | 'interval'): Promise<void> => {
    if (reconcileInFlight) {
      deps.logger.warn({ trigger }, 'scheduling reconcile round skipped; previous round still running');
      return;
    }
    reconcileInFlight = true;
    try {
      const healthyPods = await healthyPodsProbe();
      await reconciler.reconcile(Date.now(), { healthyPods });
      deps.metrics.incReconcileRound();
    } catch (error) {
      // 失败计数面：rounds 不增长 + 结构化 warn（不含令牌/连接串），绝不拖垮进程。
      deps.logger.warn({ err: error, trigger }, 'scheduling reconcile round failed');
    } finally {
      reconcileInFlight = false;
    }
  };

  let reconcileTimer: NodeJS.Timeout | undefined;
  if (deps.reconcile.enabled) {
    // 立即调度首轮：不 await、不阻塞 app.listen；异常已在 runReconcileOnce 内收敛。
    void runReconcileOnce('startup');
    reconcileTimer = setInterval(() => {
      void runReconcileOnce('interval');
    }, deps.reconcile.intervalMs);
    reconcileTimer.unref();
  }

  const eventPruner = deps.eventRetention.enabled
    ? new SchedulingEventPruner({
        events: schedulingEvents,
        retentionDays: deps.eventRetention.days,
        batchSize: deps.eventRetention.batchSize,
        intervalMs: deps.eventRetention.intervalMs,
        metrics: deps.metrics,
        logger: deps.logger,
      })
    : undefined;
  eventPruner?.start();

  // 身份状态 gauge 观测循环（tasks 6.2）：observeIdentityStates 逐身份读七态后全量
  // 覆盖 jupiter_identity_state_count 的七个 state 序列。首轮立即执行（不 await、
  // 不阻塞 listen）；异常 catch 记结构化 warn，绝不变成 unhandled rejection。
  // SCHEDULING_STATE_METRICS_INTERVAL_MS=0 时不创建任何定时器与首轮。
  let stateMetricsTimer: NodeJS.Timeout | undefined;
  if (deps.stateMetricsIntervalMs > 0) {
    const observeStatesOnce = async (): Promise<void> => {
      try {
        await schedulingMetrics.observeIdentityStates();
      } catch (error) {
        deps.logger.warn({ err: error }, 'scheduling identity state metrics observe failed');
      }
    };
    void observeStatesOnce();
    stateMetricsTimer = setInterval(() => {
      void observeStatesOnce();
    }, deps.stateMetricsIntervalMs);
    stateMetricsTimer.unref();
  }

  const background: SchedulingBackgroundComponents = {
    stop: () => {
      heartbeatWriter?.stop();
      if (reconcileTimer !== undefined) {
        clearInterval(reconcileTimer);
        reconcileTimer = undefined;
      }
      eventPruner?.stop();
      if (stateMetricsTimer !== undefined) {
        clearInterval(stateMetricsTimer);
        stateMetricsTimer = undefined;
      }
    },
    redis: deps.reconcileRedis,
  };

  // 同一 DispatchService 三个协议面（add-anthropic-messages-api / add-openai-responses-api D1）：
  // chat 字节直通、messages 转换翻译、responses 无状态子集翻译；准入、租约、粘滞与取消链完全共享。
  // chat 面额外接 PAYG 兜底编排器（add-payg-fallback-guard）：未装配时 deps.fallback
  // 缺省，兜底分支整体不进。
  return {
    chat: createChatCompletionsHandler({
      dispatch: dispatchService,
      roundTimeoutMs: deps.roundTimeoutMs,
      ...(deps.paygFallback !== undefined ? { fallback: deps.paygFallback } : {}),
    }),
    messages: createAnthropicMessagesHandler({
      dispatch: dispatchService,
      roundTimeoutMs: deps.roundTimeoutMs,
    }),
    responses: createResponsesDispatchHandler({
      dispatch: dispatchService,
      roundTimeoutMs: deps.roundTimeoutMs,
      dropUnsupported: deps.responsesCompatDropUnsupported,
    }),
    background,
  };
}

// 入口守卫：只有 node dist/server.js 直接运行本文件时才启动服务；被单测 import 时
// 跳过，使关停序列能用注入桩单测（vitest import 本文件不会加载配置、不监听真实端口）。
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer().catch((error: unknown) => {
    if (error instanceof ConfigError) {
      console.error(`seat-router 启动失败: ${error.message}`);
    } else {
      console.error('seat-router 启动失败', error);
    }
    process.exit(1);
  });
}
