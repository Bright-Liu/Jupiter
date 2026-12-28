import { pathToFileURL } from 'node:url';

import type { FastifyInstance } from 'fastify';
import { type Redis } from 'ioredis';
import type { Pool } from 'pg';

import { createAdmissionRedis } from './admission/redis.js';
import { ConcurrencyLimiter } from './admission/concurrency-limiter.js';
import { attachLeaseReleaseHooks, createAdmissionHook } from './admission/pipeline.js';
import { RpmLimiter } from './admission/rpm-limiter.js';
import { registerAdminRoutes } from './admin/routes.js';
import { registerSchedulingAdminRoutes } from './admin/scheduling-routes.js';
import { AuditRepository } from './audit/audit-repository.js';
import { registerInferenceRoutes, buildApp, type InferenceRouteDeps } from './app.js';
import { createCallerAuthHook } from './auth/caller-auth.js';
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
import { registerModelsRoutes } from './routes/models.js';
import { CandidateSelector } from './scheduling/candidate-selector.js';
import { DispatchService } from './scheduling/dispatch-service.js';
import { IdentityFaultRepository, SchedulingBreakerStore } from './scheduling/breaker-store.js';
import { FaultHandler } from './scheduling/fault-handler.js';
import { IdentityRepository } from './scheduling/identity-repository.js';
import { IdentityStateStore } from './scheduling/identity-state-store.js';
import { ModelBlockStore } from './scheduling/model-block-store.js';
import { PolicyRepository } from './scheduling/policy-repository.js';
import { SchedulingEventRepository } from './scheduling/scheduling-event-repository.js';
import { HttpSeatAgent } from './scheduling/seat-agent-http.js';
import { StickyManager } from './scheduling/sticky-manager.js';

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

/** 优雅关停所需组件：HTTP 应用、准入与 capacity 两条 Redis 连接、数据库连接池。 */
export interface ShutdownComponents {
  app: Pick<FastifyInstance, 'close'>;
  /** 准入 Redis（调度 store、RPM 限制器与并发限制器共用的那条连接）。 */
  admissionRedis: ShutdownRedis;
  /** 容量管理面专用 Redis（一 store 一连接装配约定的第二条连接）。 */
  capacityRedis: ShutdownRedis;
  /** 通道二派发栈专属 Redis（IdentityStateStore 独占，add-seat-dispatch）；未装配派发时缺省。 */
  schedulingRedis?: ShutdownRedis;
  pool: Pool;
  logger: ShutdownLogger;
}

/**
 * 创建幂等的关停序列（runShutdown）。
 *
 * 顺序：app.close() → 准入 Redis quit → capacity Redis quit → closeDb(pool)
 * （db/client.ts 现成的池关闭函数：等在途查询结束、关闭全部空闲连接）。
 * app.close() 停收新请求并等在途请求自然完成；这里不设在途等待上限，兜底交给
 * 容器运行时：k8s 默认 terminationGracePeriodSeconds=30s，宽限期到点 SIGKILL 强杀。
 * 需要更长排空窗口时在部署清单调大宽限期，不在本服务代码内实现。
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
    await closeRedisGracefully(components.admissionRedis, components.logger);
    await closeRedisGracefully(components.capacityRedis, components.logger);
    if (components.schedulingRedis !== undefined) {
      await closeRedisGracefully(components.schedulingRedis, components.logger);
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
  const app = buildApp({ logger, metrics, health: healthCheckers });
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
  registerCapacityAdminRoutes(app, {
    adminTokens: config.adminTokens,
    opsTokens: config.opsTokens,
    pool,
    redis: capacityRedis,
    trustedProxyCidrs: config.trustedProxyCidrs,
    slotCapacityPods: config.slotCapacityPods,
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
  let dispatchHandler: ReturnType<typeof assembleDispatchStack> | undefined;
  let schedulingRedis: ShutdownRedis | undefined;
  if (config.seatAgentUrl !== undefined && config.seatAgentToken !== undefined && config.podId !== undefined) {
    const dispatchRedis = createAdmissionRedis(config.redisUrl, logger);
    schedulingRedis = dispatchRedis;
    dispatchHandler = assembleDispatchStack({
      pool,
      redis: dispatchRedis,
      seatAgentUrl: config.seatAgentUrl,
      seatAgentToken: config.seatAgentToken,
      podId: config.podId,
      roundTimeoutMs: config.dispatchRoundTimeoutMs,
    });
  }
  // 推理路由：完整准入链（caller auth → model auth → RPM → 并发租约），准入后按装配走真实分发或 501 占位。
  registerInferenceRoutes(app, {
    admission: createAdmissionHook({ callerAuth, rpmLimiter, concurrency, metrics }),
    dispatch: dispatchHandler?.chat,
    anthropicDispatch: dispatchHandler?.messages,
  });
  await app.listen({ port: config.port, host: '0.0.0.0' });

  const runShutdown = createShutdownRunner({
    app,
    admissionRedis: redis,
    capacityRedis,
    schedulingRedis,
    pool,
    logger,
  });
  registerShutdownSignals(runShutdown);
}

/**
 * 通道二派发栈装配（add-seat-dispatch）：调度侧 DispatchService 全依赖 + FaultHandler
 * 故障处置 + HTTP 真实客户端，产出 chat completions 处理器。
 *
 * 连接纪律：IdentityStateStore 独占本栈专属 Redis 连接（一 store 一连接装配约定，与
 * capacity 的第三条连接同款）；PG 仓库共享连接池。健康 Pod 集合 v1 由身份状态扫描派生
 * （warm_idle/busy 上的 distinct pod）：单池节点试点下冷池自然可用（无状态即规则 9 不触发）；
 * 死节点残留 busy 的误判窗口由上游失败处置兜住，权威健康判定归 E4/E7 容量波扩展。
 */
function assembleDispatchStack(deps: {
  pool: Pool;
  /** 本栈专属 ioredis 连接（IdentityStateStore 独占）；关停由调用方纳入序列。 */
  redis: Redis;
  seatAgentUrl: string;
  seatAgentToken: string;
  podId: string;
  roundTimeoutMs: number;
}): { chat: InferenceRouteDeps['dispatch']; messages: InferenceRouteDeps['anthropicDispatch'] } {
  const identityRepository = new IdentityRepository(deps.pool);
  const dispatchStore = new IdentityStateStore({ redis: deps.redis });
  const schedulingEvents = new SchedulingEventRepository(deps.pool);
  const breakerStore = new SchedulingBreakerStore(deps.pool);
  const faultRepository = new IdentityFaultRepository(deps.pool);
  const modelBlockStore = new ModelBlockStore(deps.pool);
  const policyRepository = new PolicyRepository(deps.pool);

  const faultHandler = new FaultHandler({
    identities: identityRepository,
    store: dispatchStore,
    events: schedulingEvents,
    faults: faultRepository,
    breakers: breakerStore,
    modelBlocks: modelBlockStore,
  });

  const deriveHealthyPods = async (): Promise<ReadonlySet<string>> => {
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

  const selector = new CandidateSelector({
    identities: identityRepository,
    store: dispatchStore,
    breakers: breakerStore,
    modelBlocks: modelBlockStore,
    healthyPods: deriveHealthyPods,
  });
  const sticky = new StickyManager({ store: dispatchStore, events: schedulingEvents });
  const agent = new HttpSeatAgent({
    baseUrl: deps.seatAgentUrl,
    token: deps.seatAgentToken,
  });
  const dispatchService = new DispatchService({
    sticky,
    selector,
    store: dispatchStore,
    identities: identityRepository,
    events: schedulingEvents,
    agent,
    podId: deps.podId,
    onUpstreamError: createUpstreamFaultDisposition({ handler: faultHandler, policy: policyRepository }),
  });
  // 同一 DispatchService 两个协议面（add-anthropic-messages-api D1）：chat 字节直通、
  // messages 转换翻译；准入、租约、粘滞与取消链完全共享。
  return {
    chat: createChatCompletionsHandler({
      dispatch: dispatchService,
      roundTimeoutMs: deps.roundTimeoutMs,
    }),
    messages: createAnthropicMessagesHandler({
      dispatch: dispatchService,
      roundTimeoutMs: deps.roundTimeoutMs,
    }),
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
