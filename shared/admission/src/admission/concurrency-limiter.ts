import { randomUUID } from 'node:crypto';

import type { AdmissionRedis } from './redis.js';

/**
 * 并发租约限制器（specs/caller-access「并发回合限制」、design.md §4 第 7 步 / §6）。
 *
 * - 租约存放在共享 Redis（键 `seat:conc:{callerId}`，HASH，field 为服务端内部生成的 leaseId，
 *   value 为过期毫秒时间），跨服务副本共享，不能只保存在单个进程内存中（spec）。
 * - 准入脚本原子执行「清理过期 field → HLEN → 超限返回最早过期租约剩余秒数 →
 *   允许时 HSET 与 PEXPIRE」（脚本正本：./scripts.ts 的 CONCURRENCY_SCRIPT）。
 * - 超过并发上限返回 429 `caller_concurrency_limit_exceeded` 与秒级 `Retry-After`。
 * - TTL 15 分钟，请求期间每 60 秒续期（脚本正本：./scripts.ts 的 CONCURRENCY_RENEW_SCRIPT，
 *   原子校验 field 存在，已释放的租约绝不复活）；结束时幂等 HDEL。进程崩溃未释放的租约最迟在 TTL 后被下一次
 *   准入脚本清理，不会永久占用配额。
 * - Redis 超时 200ms，acquire 失败最多快速重试一次（同一 leaseId 重写同一 field，幂等）；
 *   错误向上抛出，由准入钩子转 503 `admission_store_unavailable`，不默默放行。
 * - release 的失败不向调用方抛错：响应生命周期钩子里的释放不能反向引爆已完成的请求，
 *   漏释放的租约由 TTL 兜底回收（方向保守：宁可短暂少放行，不可多占配额）。
 */

/** 租约 TTL（毫秒）。design §6：初始 TTL 15 分钟。 */
export const CONCURRENCY_LEASE_TTL_MS = 900_000;

/** 心跳续期间隔（毫秒）。design §6：请求期间每 60 秒续期。 */
export const CONCURRENCY_RENEW_INTERVAL_MS = 60_000;

/** acquire 的结果：允许（携带租约 ID）或以秒为单位告知何时重试。 */
export type AcquireResult = { allowed: true; leaseId: string } | { allowed: false; retryAfter: number };

/** 并发限制器的最小使用面；准入钩子只依赖该接口，测试可注入桩实现。 */
export interface ConcurrencyLimiterLike {
  acquire(callerId: string, limit: number, nowMs?: number): Promise<AcquireResult>;
  release(callerId: string, leaseId: string): Promise<void>;
  startHeartbeat(callerId: string, leaseId: string): () => void;
}

/**
 * 限制器事件日志的最小面：只声明用到的 warn（结构化对象 + 事件名）。
 * pino Logger 满足该结构；测试注入捕获桩。缺省时吞错路径退回静默（仅 TTL 兜底），
 * 生产装配（server.ts）必须传入，满足 Task 7 评审 M3「release/renew 吞错补 warn」交接项。
 */
export interface LimiterEventLogger {
  warn(obj: object, msg: string): void;
}

/**
 * 基于 Redis hash 租约的并发限制器。
 *
 * leaseId 由本类内部生成（不可预测的随机 UUID），绝不接受调用方传入：
 * correlationId 等客户端可控 ID 可被重放，若当 field，同一 ID 反复准入只会重写同一 field，
 * HLEN 恒小，接入方即可整窗绕过并发上限（Task 6 评审 C1 的同型漏洞）。
 * TTL 与心跳间隔可注入，仅为测试验证崩溃回收与续期；生产使用默认值。
 * logger 可注入（Task 8）：release 与续期的失败路径补 warn 级结构化日志
 * （含 caller_id 与 lease_id，均为非秘密标识），消除「静默吞错只能靠 429 症状反推」。
 */
export class ConcurrencyLimiter implements ConcurrencyLimiterLike {
  private readonly redis: Pick<AdmissionRedis, 'concurrencyAcquire' | 'concurrencyRenew' | 'hdel'>;
  private readonly leaseTtlMs: number;
  private readonly renewIntervalMs: number;
  private readonly logger?: LimiterEventLogger;

  constructor(deps: {
    redis: Pick<AdmissionRedis, 'concurrencyAcquire' | 'concurrencyRenew' | 'hdel'>;
    /** 租约 TTL（毫秒），默认 15 分钟。 */
    leaseTtlMs?: number;
    /** 心跳续期间隔（毫秒），默认 60 秒。 */
    renewIntervalMs?: number;
    /** 结构化事件日志（脱敏管道由 redact.ts 统一负责）。 */
    logger?: LimiterEventLogger;
  }) {
    this.redis = deps.redis;
    this.leaseTtlMs = deps.leaseTtlMs ?? CONCURRENCY_LEASE_TTL_MS;
    this.renewIntervalMs = deps.renewIntervalMs ?? CONCURRENCY_RENEW_INTERVAL_MS;
    this.logger = deps.logger;
  }

  private key(callerId: string): string {
    return `seat:conc:${callerId}`;
  }

  /**
   * 尝试占用一个并发名额。
   *
   * @param callerId 接入方 ID，作为键的一部分实现 caller 间隔离。
   * @param limit    该接入方的并发上限（正整数，来自 callers.max_concurrency）。
   * @param nowMs    当前毫秒时间，默认 Date.now()；测试注入固定时间推演过期清理。
   *
   * 失败语义：脚本失败快速重试一次（复用同一 leaseId，语义上是同一次准入），仍失败则
   * 把原始错误向上抛出（不吞错、不降级放行），由调用方钩子转换为 503。
   */
  async acquire(callerId: string, limit: number, nowMs: number = Date.now()): Promise<AcquireResult> {
    const key = this.key(callerId);
    const leaseId = randomUUID();
    try {
      const [allowed, retryAfter] = await this.redis.concurrencyAcquire(
        key,
        nowMs,
        this.leaseTtlMs,
        limit,
        leaseId
      );
      return allowed === 1 ? { allowed: true, leaseId } : { allowed: false, retryAfter };
    } catch {
      // 快速重试一次（不等待退避）：脚本偶发超时时给第二次机会，仍是失败就向上抛。
      // 复用同一 leaseId：两次尝试重写同一 field，不重复占名额。
      const [allowed, retryAfter] = await this.redis.concurrencyAcquire(
        key,
        nowMs,
        this.leaseTtlMs,
        limit,
        leaseId
      );
      return allowed === 1 ? { allowed: true, leaseId } : { allowed: false, retryAfter };
    }
  }

  /**
   * 释放租约（幂等：HDEL 不存在的 field 返回 0，不报错）。
   * 失败不向调用方抛错——快速重试一次后放弃并记录 warn（Task 7 评审 M3 交接项），
   * 漏释放的租约由 TTL 兜底回收；日志只含 caller_id/lease_id 等非秘密标识。
   */
  async release(callerId: string, leaseId: string): Promise<void> {
    const key = this.key(callerId);
    try {
      await this.redis.hdel(key, leaseId);
    } catch (firstError) {
      try {
        await this.redis.hdel(key, leaseId);
      } catch (retryError) {
        // 重试后仍失败：登记 warn 后放弃（漏释放由 TTL 兜底），不反向引爆已结束的响应。
        this.logger?.warn(
          {
            caller_id: callerId,
            lease_id: leaseId,
            err: retryError,
            first_error: firstError instanceof Error ? firstError.message : String(firstError),
          },
          'concurrency lease release failed after retry; lease will be reclaimed by TTL'
        );
      }
    }
  }

  /**
   * 启动心跳：每 renewIntervalMs 续期一次（value 重写为 now + TTL，键级 PEXPIRE 同步刷新）。
   * 返回停止函数（幂等，可重复调用）。两种情况心跳自行终止：
   * - 续期返回 0：租约已不存在（已释放），绝不复活；
   * - 续期命令失败（存储故障）：design §6 已裁定「续期失败让请求尽快终止」，心跳停止后
   *   租约最迟在 TTL 内过期，不会留下无主租约被复用（结构化错误日志随 Task 8 接入）。
   */
  startHeartbeat(callerId: string, leaseId: string): () => void {
    const key = this.key(callerId);
    let stopped = false;
    const timer = setInterval(() => {
      if (stopped) return;
      this.redis
        .concurrencyRenew(key, leaseId, Date.now() + this.leaseTtlMs, this.leaseTtlMs)
        .then((renewed) => {
          if (renewed !== 1) stop();
        })
        .catch((error: unknown) => {
          // 续期命令失败：design §6「续期失败让请求尽快终止」——停心跳，租约最迟在 TTL 内
          // 过期，不会留下无主租约被复用；warn 结构化登记（Task 7 评审 M3 交接项）。
          stop();
          this.logger?.warn(
            { caller_id: callerId, lease_id: leaseId, err: error },
            'concurrency lease renew failed; heartbeat stopped, lease expires via TTL'
          );
        });
    }, this.renewIntervalMs);
    // 心跳不能阻止进程退出（测试与优雅关停都不该被残留定时器拖住）。
    timer.unref();
    function stop(): void {
      stopped = true;
      clearInterval(timer);
    }
    return stop;
  }
}
