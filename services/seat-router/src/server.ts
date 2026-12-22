import { registerAdminRoutes } from './admin/routes.js';
import { createAdmissionRedis } from './admission/redis.js';
import { ConcurrencyLimiter } from './admission/concurrency-limiter.js';
import { attachLeaseReleaseHooks, createAdmissionHook } from './admission/pipeline.js';
import { RpmLimiter } from './admission/rpm-limiter.js';
import { AuditRepository } from './audit/audit-repository.js';
import { registerInferenceRoutes, buildApp } from './app.js';
import { createCallerAuthHook } from './auth/caller-auth.js';
import { CallerRepository } from './callers/caller-repository.js';
import { ApiKeyRepository } from './callers/key-repository.js';
import { CallerService } from './callers/service.js';
import { ConfigError, loadConfig } from './config.js';
import { createDb } from './db/client.js';
import { registerModelsRoutes } from './routes/models.js';

/**
 * 服务入口：启动即校验配置，缺配置直接拒绝启动（配置错误消息不含任何变量值）。
 * 数据库迁移是部署步骤（`npm run migrate`），启动时不自动执行。
 */
try {
  const config = loadConfig(process.env);
  const pool = await createDb({ databaseUrl: config.databaseUrl });
  const audit = new AuditRepository(pool);
  const callerService = new CallerService({
    pool,
    callers: new CallerRepository(pool),
    keys: new ApiKeyRepository(pool),
    audit,
  });
  const app = buildApp();
  registerAdminRoutes(app, {
    adminTokens: config.adminTokens,
    opsTokens: config.opsTokens,
    callerService,
    audit,
    trustedProxyCidrs: config.trustedProxyCidrs,
  });
  // 模型接口：鉴权 preHandler 与 RPM 限制器共享同一批仓库与 Redis 连接。
  // 连接断开时命令层 fail closed（503），Redis 恢复后自动重连，无需重启进程。
  const redis = createAdmissionRedis(config.redisUrl);
  const keys = new ApiKeyRepository(pool);
  const callers = new CallerRepository(pool);
  const callerAuth = createCallerAuthHook({ keys, callers, trustedProxyCidrs: config.trustedProxyCidrs });
  const rpmLimiter = new RpmLimiter({ redis });
  const concurrency = new ConcurrencyLimiter({ redis });
  // 并发租约释放挂实例级生命周期钩子（onResponse/onError/onRequestAbort，幂等）。
  attachLeaseReleaseHooks(app, concurrency);
  registerModelsRoutes(app, { callerAuth, rpmLimiter });
  // 推理路由：完整准入链（caller auth → model auth → RPM → 并发租约），准入后 501 占位。
  registerInferenceRoutes(app, {
    admission: createAdmissionHook({ callerAuth, rpmLimiter, concurrency }),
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
