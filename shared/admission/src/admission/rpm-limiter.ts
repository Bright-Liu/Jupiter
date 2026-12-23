import { randomUUID } from 'node:crypto';

import type { FastifyReply, FastifyRequest } from 'fastify';

import { AppError } from '../errors.js';
import type { AdmissionRedis } from './redis.js';

/**
 * RPM 滑动窗口限制器与准入钩子（specs/caller-access「速率限制」、design.md §4 第 6 步 / §6）。
 *
 * - 计数存放在共享 Redis（键 `seat:rpm:{callerId}`，ZSET，member 为服务端内部生成的唯一 ID，
 *   score 为毫秒时间），跨服务副本共享，不能只保存在单个进程内存中（spec）。
 * - 窗口为 60 秒滑动窗口：原子执行「清理窗口外成员 → ZCARD → 超限返回最早成员剩余秒数 →
 *   允许时 ZADD 与 PEXPIRE」（脚本正本：./scripts.ts 的 RPM_SCRIPT）。
 * - 超过 RPM 返回 429 `caller_rpm_limit_exceeded` 与秒级 `Retry-After`；被拒绝的请求不计入窗口。
 * - Redis 超时 200ms，脚本失败最多快速重试一次；错误向上抛出，由准入钩子转
 *   503 `admission_store_unavailable`（AppError 默认携带 Retry-After: 5），不默默放行。
 */

/** 滑动窗口宽度（毫秒）。design §6：RPM 使用 60 秒滑动窗口。 */
const WINDOW_MS = 60_000;

/** consume 的结果：允许，或以秒为单位告知何时重试。 */
export type ConsumeResult = { allowed: true } | { allowed: false; retryAfter: number };

/** RPM 限制器的最小使用面；准入钩子只依赖该接口，测试可注入桩实现。 */
export interface RpmConsumer {
  consume(callerId: string, limit: number, nowMs?: number): Promise<ConsumeResult>;
}

/**
 * 基于 Redis 滑动窗口的 RPM 限制器。
 * consume 的失败语义：脚本失败快速重试一次，仍失败则把原始错误向上抛出
 * （不吞错、不降级放行），由调用方钩子转换为 503。
 */
export class RpmLimiter implements RpmConsumer {
  private readonly redis: Pick<AdmissionRedis, 'rpmConsume'>;

  constructor(deps: { redis: Pick<AdmissionRedis, 'rpmConsume'> }) {
    this.redis = deps.redis;
  }

  /**
   * 记录一次请求并判定是否放行。
   *
   * @param callerId 接入方 ID，作为键的一部分实现 caller 间隔离。
   * @param limit    该接入方的 RPM 上限（正整数，来自 callers.rpm_limit）。
   * @param nowMs    当前毫秒时间，默认 Date.now()；测试注入固定时间推演窗口。
   *
   * ZSET member 由服务端内部生成（不可预测的随机 UUID），不接受调用方传入：
   * correlationId 等客户端可控 ID 可被重放（correlation.ts 接受调用方的 X-Request-Id），
   * 同 ID 重放只更新自身 score，ZCARD 恒小，接入方即可整窗绕过 429（评审 C1 实证）。
   * 幂等只靠单次 consume 内部的快速重试复用同一个 member，永不依赖客户端输入。
   */
  async consume(callerId: string, limit: number, nowMs: number = Date.now()): Promise<ConsumeResult> {
    const key = `seat:rpm:${callerId}`;
    const member = randomUUID();
    try {
      const [allowed, retryAfter] = await this.redis.rpmConsume(key, nowMs, WINDOW_MS, limit, member);
      return allowed === 1 ? { allowed: true } : { allowed: false, retryAfter };
    } catch {
      // 快速重试一次（不等待退避）：脚本偶发超时时给第二次机会，仍是失败就向上抛。
      // 复用同一个 member：两次尝试语义上是同一次消费，不重复占用窗口名额。
      const [allowed, retryAfter] = await this.redis.rpmConsume(key, nowMs, WINDOW_MS, limit, member);
      return allowed === 1 ? { allowed: true } : { allowed: false, retryAfter };
    }
  }
}

/** 准入 preHandler 的形态；由 registerModelsRoutes 与 Task 7 的完整准入链组合。 */
export type RpmGuardHook = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

/**
 * 创建 RPM 准入钩子：读取 callerAuth 写入的 caller 身份，按其 rpmLimit 消费限额。
 *
 * - 必须排在 callerAuth 之后；caller 身份缺失属于装配错误，按 500 internal_error fail closed。
 * - 超限抛 429 `caller_rpm_limit_exceeded`，Retry-After 使用脚本返回的秒数（errors.ts 注册表映射状态码）。
 * - Redis 故障抛 503 `admission_store_unavailable`（默认 Retry-After: 5），
 *   下游 handler 不会被调用（spec「准入基础设施故障」：不能默默放行）。
 */
export function createRpmGuardHook(deps: { consumer: RpmConsumer }): RpmGuardHook {
  const { consumer } = deps;

  return async function rpmGuardHook(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    const caller = request.caller;
    if (!caller) {
      throw new AppError('caller identity missing before rpm check', { code: 'internal_error' });
    }
    try {
      // member 由 consume 内部生成；不传 correlationId：它来自调用方可控的 X-Request-Id，
      // 当 member 会被同 ID 重放绕过限速（评审 C1），追溯性由日志与响应头承担。
      const result = await consumer.consume(caller.callerId, caller.rpmLimit, Date.now());
      if (!result.allowed) {
        throw new AppError('caller rpm limit exceeded', {
          code: 'caller_rpm_limit_exceeded',
          retryAfter: result.retryAfter,
        });
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      // Redis 不可达/超时等基础设施故障：拒绝新请求（503），绝不降级放行（spec「准入基础设施故障」）。
      throw new AppError('admission store is unavailable', { code: 'admission_store_unavailable', cause: error });
    }
  };
}
