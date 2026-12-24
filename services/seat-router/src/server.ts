import { createAdmissionRedis } from './admission/redis.js';
import { ConcurrencyLimiter } from './admission/concurrency-limiter.js';
import { attachLeaseReleaseHooks, createAdmissionHook } from './admission/pipeline.js';
import { RpmLimiter } from './admission/rpm-limiter.js';
import { registerAdminRoutes } from './admin/routes.js';
import { registerSchedulingAdminRoutes } from './admin/scheduling-routes.js';
import { AuditRepository } from './audit/audit-repository.js';
import { registerInferenceRoutes, buildApp } from './app.js';
import { createCallerAuthHook } from './auth/caller-auth.js';
import { registerCapacityAdminRoutes } from './capacity/capacity-routes.js';
import { CallerRepository } from './callers/caller-repository.js';
import { ApiKeyRepository } from './callers/key-repository.js';
import { CallerService } from './callers/service.js';
import { ConfigError, loadConfig } from './config.js';
import { createDb } from './db/client.js';
import type { HealthCheckers } from './health/routes.js';
import { ServiceMetrics } from './observability/metrics.js';
import { createPinoLogger } from './observability/redact.js';
import { registerModelsRoutes } from './routes/models.js';

/**
 * 服务入口：启动即校验配置，缺配置直接拒绝启动（配置错误消息不含任何变量值）。
 * 数据库迁移是部署步骤（`npm run migrate`），启动时不自动执行。
 *
 * 可观测装配（Task 8）：pino 结构化日志（redact.ts 脱敏管道）、/health/live、/health/ready
 * （SELECT 1 与 PING 各 1 秒超时）、/metrics（注册表内三个 jupiter_ 指标 + 请求日志）。
 * /metrics 不要求接入方 APIKey，但只允许内网管理面访问，由部署侧网络策略限制（Task 10 文档复述）。
 */
try {
  const config = loadConfig(process.env);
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
  // 推理路由：完整准入链（caller auth → model auth → RPM → 并发租约），准入后 501 占位。
  registerInferenceRoutes(app, {
    admission: createAdmissionHook({ callerAuth, rpmLimiter, concurrency, metrics }),
  });
  await app.listen({ port: config.port, host: '0.0.0.0' });
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(`seat-router 启动失败: ${error.message}`);
  } else {
    console.error('seat-router 启动失败', error);
  }
  process.exit(1);
}
