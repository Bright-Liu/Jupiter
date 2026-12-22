import { readFileSync } from 'node:fs';

import { Redis } from 'ioredis';

/**
 * 准入用 Redis 客户端工厂（specs/caller-access「准入基础设施故障」、design.md §6）。
 *
 * - 命令级超时 200ms：准入检查不允许长时间挂起，超时即失败（brief Task 6 Step 2）。
 * - enableOfflineQueue=false：连接未就绪时命令立即失败而不是排队等待，
 *   保证存储故障时 fail closed 快速返回 503，而不是把请求压在队列里。
 * - 断线按退避自动重连：存储恢复后同一进程无需重启即可继续处理请求（spec 场景）。
 * - 连接层 error 事件由工厂兜底：连接错误经由命令拒绝向上传递（由准入层转 503），
 *   不允许无人监听的 error 事件击穿进程；结构化日志经可选 logger 接入（Task 8）。
 */

/** RPM 滑动窗口脚本内容；脚本本体是 src/admission/scripts/rpm.lua（评审与运维查看的唯一来源）。
 *  注意：tsc build 只编译 src/**.ts，不会把 rpm.lua 复制进 dist/；构建镜像时必须同步拷贝
 *  src/admission/scripts → dist/admission/scripts（Dockerfile 任务接管，漏拷会导致运行时 readFileSync 抛错）。 */
const RPM_LUA = readFileSync(new URL('./scripts/rpm.lua', import.meta.url), 'utf8');

/** 并发租约准入脚本内容；脚本本体是 src/admission/scripts/concurrency.lua（同上：dist 需构建时拷贝整个 scripts 目录）。 */
const CONCURRENCY_LUA = readFileSync(new URL('./scripts/concurrency.lua', import.meta.url), 'utf8');

/** 并发租约续期脚本内容；脚本本体是 src/admission/scripts/concurrency-renew.lua（同上）。 */
const CONCURRENCY_RENEW_LUA = readFileSync(new URL('./scripts/concurrency-renew.lua', import.meta.url), 'utf8');

/** 注册了准入 Lua 脚本命令的 Redis 客户端形态。 */
export interface AdmissionRedis extends Redis {
  /**
   * RPM 滑动窗口（scripts/rpm.lua）。
   * 返回 [allowed(1/0), retry_after_seconds]；Redis 端把 Lua 数字按整数返回。
   */
  rpmConsume(key: string, ...args: (string | number)[]): Promise<[number, number]>;
  /**
   * 并发租约准入（scripts/concurrency.lua）。
   * 返回 [allowed(1/0), retry_after_seconds]。
   */
  concurrencyAcquire(key: string, ...args: (string | number)[]): Promise<[number, number]>;
  /**
   * 并发租约续期（scripts/concurrency-renew.lua）。
   * 返回 1 = 续期成功；0 = 租约已不存在（不得复活）。
   */
  concurrencyRenew(key: string, ...args: (string | number)[]): Promise<number>;
}

/**
 * 创建准入 Redis 客户端并注册 Lua 脚本命令。
 *
 * logger（Task 8 交接项）：连接层 error 事件以 warn 级结构化日志登记（事件对象经
 * redact 管道脱敏），消除 Task 6 的 no-op 吞错监听。未传 logger 时保留 no-op 监听——
 * ioredis 约定 error 事件必须有监听者，否则击穿进程；测试环境多为故意断连注入，
 * 静默即可，生产装配（server.ts）必须传入 logger。
 */
export function createAdmissionRedis(url: string, logger?: { warn(obj: object, msg: string): void }): AdmissionRedis {
  const redis = new Redis(url, {
    commandTimeout: 200,
    enableOfflineQueue: false,
    // 断线重连：从 100ms 起步、封顶 2s 的退避；重连只为恢复服务，不改变命令层的 fail closed 行为。
    retryStrategy: (times: number) => Math.min(times * 100, 2_000),
  });
  redis.defineCommand('rpmConsume', { numberOfKeys: 1, lua: RPM_LUA });
  redis.defineCommand('concurrencyAcquire', { numberOfKeys: 1, lua: CONCURRENCY_LUA });
  redis.defineCommand('concurrencyRenew', { numberOfKeys: 1, lua: CONCURRENCY_RENEW_LUA });
  // error 事件必须有监听者（ioredis 契约）；有 logger 时结构化登记，无 logger 时保持静默。
  redis.on('error', (error: Error) => {
    logger?.warn({ err: error }, 'redis connection error');
  });
  return redis as AdmissionRedis;
}

/**
 * 等待客户端连接就绪。enableOfflineQueue=false 下，就绪前发出的命令会立即失败，
 * 因此发命令前必须先等待（集成测试与启动探活使用；超时未就绪即抛错，不无限挂起）。
 */
export async function waitForAdmissionReady(redis: Redis, timeoutMs = 10_000): Promise<void> {
  if (redis.status === 'ready') return;
  await new Promise<void>((resolve, reject) => {
    const cleanup = (): void => {
      clearTimeout(timer);
      redis.off('ready', onReady);
      redis.off('error', onError);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`admission redis not ready within ${timeoutMs}ms (status: ${redis.status})`));
    }, timeoutMs);
    function onReady(): void {
      cleanup();
      resolve();
    }
    function onError(error: Error): void {
      cleanup();
      reject(error);
    }
    redis.on('ready', onReady);
    redis.on('error', onError);
  });
}

/**
 * 关闭准入 Redis 客户端。
 * 优先优雅退出（把缓冲中的命令发完）；连接已损坏时退出会失败，改为立即断开，不向调用方抛错。
 */
export async function closeAdmissionRedis(redis: Redis): Promise<void> {
  await redis.quit().catch(() => redis.disconnect());
}
