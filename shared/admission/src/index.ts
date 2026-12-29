/**
 * @jupiter/admission —— Jupiter 准入共享包根出口。
 *
 * 纯逻辑层的运行时正本（自 seat-router 逐字迁入）：
 * 错误类型与注册表、关联 ID、IP/CIDR 校验与来源匹配、模型授权匹配、API Key 哈希、
 * 限流器与 Redis 工厂（Lua 内联）、接入方鉴权、完整准入管线、错误处理器、健康检查路由。
 * seat-router 侧同名字段保留字面量供 shared/contracts 文本测试钉住，函数与类改为本包 re-export。
 *
 * 导入纪律（R2）：消费方一律从包根导入（`from '@jupiter/admission'`），不做子路径导入。
 */

export {
  AppError,
  DEFAULT_RETRY_AFTER_SECONDS,
  RETRYABLE_CODES,
  STATUS_BY_CODE,
} from './errors.js';
export type { AppErrorCode, AppErrorInit } from './errors.js';

export {
  CORRELATION_ID_PATTERN,
  ONEAPI_REQUEST_ID_HEADER,
  REQUEST_ID_HEADER,
  correlationHook,
  generateCorrelationId,
} from './correlation.js';

export {
  assertSourceAllowed,
  isStrictIp,
  isValidCidrEntry,
  resolveSourceIp,
} from './ip.js';

export { findMatchedModelPattern, matchModelPattern } from './model-match.js';

export {
  API_KEY_RANDOM_LENGTH,
  API_KEY_TEMPLATE_PREFIX,
  hashApiKeySecret,
  secureEqual,
} from './api-key-hash.js';

export {
  RPM_SCRIPT,
  CONCURRENCY_SCRIPT,
  CONCURRENCY_RENEW_SCRIPT,
} from './admission/scripts.js';

export {
  closeAdmissionRedis,
  createAdmissionRedis,
  waitForAdmissionReady,
} from './admission/redis.js';
export type { AdmissionRedis } from './admission/redis.js';

export {
  createRpmGuardHook,
  RpmLimiter,
} from './admission/rpm-limiter.js';
export type { ConsumeResult, RpmConsumer, RpmGuardHook } from './admission/rpm-limiter.js';

export {
  CONCURRENCY_LEASE_TTL_MS,
  CONCURRENCY_RENEW_INTERVAL_MS,
  ConcurrencyLimiter,
} from './admission/concurrency-limiter.js';
export type {
  AcquireResult,
  ConcurrencyLimiterLike,
  LimiterEventLogger,
} from './admission/concurrency-limiter.js';

export { assertModelAllowed } from './admission/model-access.js';

export {
  attachLeaseReleaseHooks,
  createAdmissionHook,
} from './admission/pipeline.js';
export type {
  AdmissionDeps,
  AdmissionHook,
  PipelineMetrics,
} from './admission/pipeline.js';

export {
  createCallerAuthHook,
} from './auth/caller-auth.js';
export type {
  ApiKeyRecord,
  ApiKeyStatus,
  ApiKeyStore,
  CallerAuthDeps,
  CallerAuthHook,
  CallerModelPattern,
  CallerRecord,
  CallerStatus,
  CallerStore,
} from './auth/caller-auth.js';

export { errorHandler } from './error-handler.js';

export {
  HEALTH_CHECK_TIMEOUT_MS,
  registerHealthRoutes,
} from './health/routes.js';
export type { CredentialHealth, HealthChecker, HealthCheckers } from './health/routes.js';
