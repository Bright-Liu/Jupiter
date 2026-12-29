import type { FastifyInstance, FastifyReply } from 'fastify';

/**
 * 健康检查路由（specs/platform-operations「健康检查与就绪状态」、brief Task 8 Step 1/2）。
 *
 * 本文件是运行时正本（自 services/seat-router/src/health/routes.ts 全文逐字迁入）；
 * seat-router 侧改为纯 re-export，行为零变化。
 *
 * - GET /health/live：只表示进程可响应，不检查任何依赖，恒 200。
 * - GET /health/ready：执行 PostgreSQL `SELECT 1` 与 Redis `PING`（由部署方注入探针），
 *   两者都成功才 200；任一不可用（抛错或超时）即 503。
 * - 每项检查 1 秒超时：依赖悬挂时按不可用处理，探针本身不能被依赖拖死。
 * - 响应体只含状态枚举，绝不含连接串、密码、错误消息或堆栈。
 * - 依赖恢复后同一进程内 ready 自动回到 200，无需重启（探针每请求实时执行）。
 * - 未注入探针时 ready 恒 503（fail closed）：没有验证过依赖就谎报就绪比不可用更危险。
 */

/** 单项依赖检查超时（毫秒）。brief Task 8 Step 2：SELECT 1 与 PING 各设 1 秒超时。 */
export const HEALTH_CHECK_TIMEOUT_MS = 1_000;

/** 依赖探针：成功即正常返回，任何抛错视为该依赖不可用。 */
export type HealthChecker = () => Promise<void>;

export interface HealthCheckers {
  /** PostgreSQL 连通性探针（生产实现为 `SELECT 1`）。缺省视为不可用。 */
  checkPostgres?: HealthChecker;
  /** Redis 连通性探针（生产实现为 `PING`）。缺省视为不可用。 */
  checkRedis?: HealthChecker;
  /**
   * 非密凭据状态快照（add-ge-credential-refresh tasks 2.6）：assistant-adapter
   * 注入 OAuth 凭据选择器的状态输出（mode/state/expiresInSeconds）。缺省不输出
   * credential 字段（seat-router 等消费方响应体保持原形状）。
   * 刷新失败不改变 ready 判定（liveness/readiness 不因刷新失败重启 Pod）。
   */
  credentialStatus?: () => CredentialHealth | null;
}

/** 凭据健康快照：只含模式、状态机枚举与剩余秒数，绝不含令牌值。 */
export interface CredentialHealth {
  mode: 'static' | 'oauth';
  state:
    | 'unconfigured'
    | 'cold'
    | 'active'
    | 'refreshing'
    | 'refresh_failing'
    | 'invalid_grant'
    | 'revoked_local';
  expiresInSeconds: number | null;
}

/** 单个依赖的检查结果：只允许这两种枚举值，杜绝把错误细节带进响应体。 */
type DependencyStatus = 'ok' | 'unavailable';

/** 给探针加超时上限：超时或抛错统一按不可用处理，并清理定时器避免悬挂。 */
async function checkWithTimeout(check: HealthChecker, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      check(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('health check timeout')), timeoutMs);
        // 探针不能阻止进程退出：超时定时器是防御性的，不持有事件循环。
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** 就绪响应体：状态加依赖枚举；注入 credentialStatus 时附加 credential 字段。 */
interface ReadinessBody {
  status: 'ok' | 'unavailable';
  dependencies: { postgres: DependencyStatus; redis: DependencyStatus };
  credential?: CredentialHealth;
}

/** 注册健康检查路由。探针由 server.ts 注入真实依赖；测试注入可控探针。 */
export function registerHealthRoutes(app: FastifyInstance, checkers: HealthCheckers = {}): void {
  app.get('/health/live', async () => ({ status: 'ok' }));

  app.get('/health/ready', async (_request, reply: FastifyReply) => {
    const body: ReadinessBody = { status: 'ok', dependencies: { postgres: 'ok', redis: 'ok' } };
    // 两项检查并行执行：总耗时为最慢一项，最坏 1 秒。
    const [postgres, redis] = await Promise.allSettled([
      checkers.checkPostgres
        ? checkWithTimeout(checkers.checkPostgres, HEALTH_CHECK_TIMEOUT_MS)
        : Promise.reject(new Error('postgres check not configured')),
      checkers.checkRedis
        ? checkWithTimeout(checkers.checkRedis, HEALTH_CHECK_TIMEOUT_MS)
        : Promise.reject(new Error('redis check not configured')),
    ]);
    if (postgres.status === 'rejected') body.dependencies.postgres = 'unavailable';
    if (redis.status === 'rejected') body.dependencies.redis = 'unavailable';
    if (body.dependencies.postgres === 'unavailable' || body.dependencies.redis === 'unavailable') {
      body.status = 'unavailable';
    }
    // 凭据状态是附加信息：快照抛错只降级为不输出该字段，不影响 ready 判定。
    if (checkers.credentialStatus !== undefined) {
      try {
        const credential = checkers.credentialStatus();
        if (credential !== null) {
          body.credential = credential;
        }
      } catch (error) {
        app.log.warn({ err: error }, 'credential status snapshot failed');
      }
    }
    // 拒绝理由（含未配置探针的装配错误）只留在服务端日志侧，绝不进响应体。
    for (const result of [postgres, redis]) {
      if (result.status === 'rejected') {
        app.log.warn({ err: result.reason }, 'health dependency check failed');
      }
    }
    return reply.status(body.status === 'ok' ? 200 : 503).send(body);
  });
}
