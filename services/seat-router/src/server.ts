import { registerAdminRoutes } from './admin/routes.js';
import { AuditRepository } from './audit/audit-repository.js';
import { buildApp } from './app.js';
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
  // 模型接口：鉴权 preHandler 共享同一批仓库；RPM 限制器由 Task 6 接入（见 routes/models.ts 的 TODO）。
  registerModelsRoutes(app, {
    callerAuth: createCallerAuthHook({
      keys: new ApiKeyRepository(pool),
      callers: new CallerRepository(pool),
      trustedProxyCidrs: config.trustedProxyCidrs,
    }),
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
