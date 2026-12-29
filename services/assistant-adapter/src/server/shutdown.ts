/**
 * 优雅关闭序列（spec 3.3、brief Task 8）。
 *
 * 顺序是 brief 钉死的验收口径，逐步执行、单步失败不阻断后续步骤：
 *
 *   1. server.close   —— 停止接受新连接（Node 19+ 同时关闭空闲 keep-alive 连接，
 *      在飞请求由下一步的 app.close 继续等待收尾）；
 *   2. app.close      —— Fastify 排空在飞请求并执行 onClose 钩子（其内部再次
 *      close 已关闭的 server 时，Fastify 自身忽略 ERR_SERVER_NOT_RUNNING）；
 *   3. ledger.close   —— 台账 HTTP writer 有界排空（tasks 2.4，可选目标：
 *      未注入台账生产端时本步跳过、不产生结果项）；排在 app.close 之后是因为
 *      在飞请求的台账事件要先落完，排空在 redis/pool 关闭前完成；
 *   4. oauth.close    —— GE OAuth 刷新运行时停机（add-ge-credential-refresh
 *      tasks 2.1/2.6，可选目标）：撤销主动刷新与回写重试定时器（在途刷新等待
 *      自然结束，请求有超时上限）；未注入 OAuth provider 时跳过；
 *   5. redis.close    —— closeAdmissionRedis：优先 quit 排空缓冲命令，失败改 disconnect；
 *   6. pool.end       —— 归还并关闭全部 PG 连接。
 *
 * 可测性：序列收敛为纯函数，逐步返回结果（步骤名 + 成败 + 脱敏错误摘要），
 * 单元测试用假 server/app/redis/pool 记录调用顺序并注入单步故障；
 * 进程入口（src/index.ts）只把本函数接到 SIGTERM/SIGINT 上并输出结果日志。
 *
 * server.close 的包装说明：@types/node 的 Server.close 只有回调重载
 * （`close(callback?): this`），这里包成 Promise 统一 await；运行时若返回
 * promise 的行为与回调并存时，以回调结算为准（回调必然触发）。
 */

import { closeAdmissionRedis } from '@jupiter/admission';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';

import { redactText } from '../redact.js';

/** 关闭步骤名，枚举顺序即执行顺序（ledger.close/oauth.close 可选，无目标时不在结果里）。 */
export type ShutdownStepName =
  | 'server.close'
  | 'app.close'
  | 'ledger.close'
  | 'oauth.close'
  | 'redis.close'
  | 'pool.end';

/** 单步执行结果：失败时 error 为经 redactText 脱敏的错误摘要。 */
export interface ShutdownStepResult {
  step: ShutdownStepName;
  ok: boolean;
  error?: string;
}

/** 优雅关闭的目标集合；形态取各资源实际被消费的最小面，测试用假件实现同形。 */
export interface ShutdownTargets {
  /** node http server（app.server）；停止接受新连接。 */
  server: { close(callback?: (err?: Error) => void): unknown };
  /** Fastify 实例；排空在飞请求并执行生命周期钩子。 */
  app: { close(): Promise<void> };
  /** 台账 HTTP writer（tasks 2.4）；缺省时 ledger.close 步骤整体跳过。 */
  ledgerWriter?: { close(): Promise<void> };
  /** GE OAuth 刷新运行时（tasks 2.6）；缺省时 oauth.close 步骤整体跳过。 */
  oauth?: { close(): Promise<void> };
  /** 准入 Redis 客户端（closeAdmissionRedis 消费）。 */
  redis: Redis;
  /** PG 连接池。 */
  pool: Pool;
}

/**
 * 按固定顺序执行关闭（4 或 5 步，取决于是否注入 ledgerWriter）。任何一步抛错
 * 都记为该步失败并继续下一步，返回全部步骤结果；调用方据此输出日志，
 * 本函数不写日志、不退出进程。
 */
export async function shutdownAdapter(targets: ShutdownTargets): Promise<ShutdownStepResult[]> {
  const steps: ReadonlyArray<readonly [ShutdownStepName, () => Promise<void>]> = [
    [
      'server.close',
      () =>
        new Promise<void>((resolve, reject) => {
          targets.server.close((err?: Error) => (err === undefined ? resolve() : reject(err)));
        }),
    ],
    ['app.close', () => targets.app.close()],
    ...(targets.ledgerWriter !== undefined
      ? [['ledger.close', () => targets.ledgerWriter!.close()] as const]
      : []),
    ...(targets.oauth !== undefined
      ? [['oauth.close', () => targets.oauth!.close()] as const]
      : []),
    ['redis.close', () => closeAdmissionRedis(targets.redis)],
    ['pool.end', () => targets.pool.end()],
  ];

  const results: ShutdownStepResult[] = [];
  for (const [step, run] of steps) {
    try {
      await run();
      results.push({ step, ok: true });
    } catch (err) {
      // 错误摘要先脱敏再进结果：关闭期错误可能回显连接串或令牌形态的片段。
      const message = err instanceof Error ? err.message : String(err);
      results.push({ step, ok: false, error: redactText(message) });
    }
  }
  return results;
}
