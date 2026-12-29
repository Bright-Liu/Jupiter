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
 * 总时限（2026-12-29 评审修复）：整个序列共享 SHUTDOWN_TOTAL_DEADLINE_MS 的
 * deadline。此前 app.close 原样等待全部在飞请求，单请求上限 300s（上游超时
 * 缺省值），最坏整个关闭序列拖 300s——k8s terminationGracePeriodSeconds 短于
 * 该值时，后续 redis.close/pool.end/台账排空会被 SIGKILL 截断。到点仍挂在
 * app.close 的在飞请求用 server.closeAllConnections 强制断连（socket 销毁后
 * 在飞请求立即失败落地），再给短宽限等 Fastify 收尾；其余步骤到点即按
 * 「超时失败」记结果并继续下一步，deadline 兜底整个序列在 grace 内走完。
 *
 * 可测性：序列收敛为纯函数，逐步返回结果（步骤名 + 成败 + 脱敏错误摘要），
 * 单元测试用假 server/app/redis/pool 记录调用顺序并注入单步故障；总时限可经
 * ShutdownOptions.totalDeadlineMs 注入小值。进程入口（src/index.ts）只把本函数
 * 接到 SIGTERM/SIGINT 上并输出结果日志。
 *
 * server.close 的包装说明：@types/node 的 Server.close 只有回调重载
 * （`close(callback?): this`），这里包成 Promise 统一 await；运行时若返回
 * promise 的行为与回调并存时，以回调结算为准（回调必然触发）。
 */

import { closeAdmissionRedis } from '@jupiter/admission';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';

import { redactText } from '../redact.js';

/** 关闭序列总时限毫秒：到点强制断开在飞连接，保后续步骤在 k8s grace 内走完。 */
export const SHUTDOWN_TOTAL_DEADLINE_MS = 20_000;

/** 强制断连后给 app.close 的收尾宽限毫秒：socket 销毁后在飞请求应立即失败落地。 */
const FORCE_CLOSE_GRACE_MS = 2_000;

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
  /**
   * node http server（app.server）；停止接受新连接。
   * closeAllConnections：Node 18.2+ 的强制断连手段，缺省可选——测试假件与
   * 旧运行时缺省时跳过强制断连，退化为「到点记超时失败」的旧兜底。
   */
  server: {
    close(callback?: (err?: Error) => void): unknown;
    closeAllConnections?: () => void;
  };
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

/** shutdownAdapter 可选参数：测试注入小值时限，生产用缺省常量。 */
export interface ShutdownOptions {
  /** 关闭序列总时限毫秒；缺省 SHUTDOWN_TOTAL_DEADLINE_MS。 */
  totalDeadlineMs?: number;
}

/** 步骤超时标记错误：与步骤自身抛错区分，驱动 app.close 的强制断连分支。 */
class ShutdownStepTimeout extends Error {
  constructor(step: ShutdownStepName, budgetMs: number) {
    super(`shutdown deadline exceeded: ${step} 未在剩余 ${Math.max(0, Math.round(budgetMs))} ms 预算内完成`);
    this.name = 'ShutdownStepTimeout';
  }
}

/**
 * 按固定顺序执行关闭（4 或 5 步，取决于是否注入 ledgerWriter）。任何一步抛错
 * 都记为该步失败并继续下一步，返回全部步骤结果；调用方据此输出日志，
 * 本函数不写日志、不退出进程。每步与剩余总时限竞速，app.close 超时先经
 * closeAllConnections 强制断连再给短宽限（见模块头「总时限」）。
 */
export async function shutdownAdapter(
  targets: ShutdownTargets,
  options?: ShutdownOptions,
): Promise<ShutdownStepResult[]> {
  const deadlineAt = Date.now() + (options?.totalDeadlineMs ?? SHUTDOWN_TOTAL_DEADLINE_MS);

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

  /** 与时限竞速：超时抛 ShutdownStepTimeout（计时器 unref，不阻止进程退出）。 */
  const raceTimeout = (step: ShutdownStepName, budgetMs: number): Promise<never> =>
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new ShutdownStepTimeout(step, budgetMs)), Math.max(0, budgetMs));
      timer.unref?.();
    });

  /**
   * 单步执行：与剩余总时限竞速；app.close 超时走强制断连 + 短宽限重赛。
   * 步骤 promise 只启动一次；竞速落败后若它迟到拒绝，已提前挂 catch 兜住，
   * 不以 unhandledRejection 的形式炸掉正在退出的进程。
   */
  const runStep = async (step: ShutdownStepName, run: () => Promise<void>): Promise<void> => {
    const running = run();
    running.catch(() => {
      // 竞速获胜方已决定该步结果；这里的迟到拒绝只为防未处理拒绝。
    });
    const budget = deadlineAt - Date.now();
    if (step !== 'app.close') {
      await Promise.race([running, raceTimeout(step, budget)]);
      return;
    }
    try {
      await Promise.race([running, raceTimeout(step, budget)]);
    } catch (err) {
      // 步骤自身抛错原样上抛（由调用方记失败）；只有到点超时才强制断连。
      if (!(err instanceof ShutdownStepTimeout)) throw err;
      // 强制断连手段缺失（测试假件/旧运行时）：退化为直接记超时失败。
      if (targets.server.closeAllConnections === undefined) throw err;
      targets.server.closeAllConnections();
      // socket 销毁后在飞请求立即失败落地，Fastify 收尾通常在毫秒级完成；
      // 宽限内落地按成功记（排空目标已达成），仍不结束则放弃等待记超时。
      await Promise.race([running, raceTimeout(step, FORCE_CLOSE_GRACE_MS)]);
    }
  };

  const results: ShutdownStepResult[] = [];
  for (const [step, run] of steps) {
    try {
      await runStep(step, run);
      results.push({ step, ok: true });
    } catch (err) {
      // 错误摘要先脱敏再进结果：关闭期错误可能回显连接串或令牌形态的片段。
      const message = err instanceof Error ? err.message : String(err);
      results.push({ step, ok: false, error: redactText(message) });
    }
  }
  return results;
}
