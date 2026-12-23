/**
 * 并发租约限制器（ConcurrencyLimiter/ConcurrencyLimiterLike 与 TTL/续期间隔常量）。
 *
 * 运行时正本已迁至 @jupiter/admission（shared/admission/src/admission/concurrency-limiter.ts）；
 * 本文件改为纯 re-export，保持既有导入路径（./concurrency-limiter.js）与消费方零改动。
 */

export {
  CONCURRENCY_LEASE_TTL_MS,
  CONCURRENCY_RENEW_INTERVAL_MS,
  ConcurrencyLimiter,
} from '@jupiter/admission';
export type { AcquireResult, ConcurrencyLimiterLike, LimiterEventLogger } from '@jupiter/admission';
