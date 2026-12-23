/**
 * @jupiter/admission —— Jupiter 准入共享包根出口。
 *
 * 纯逻辑层的运行时正本（自 seat-router 逐字迁入）：
 * 错误类型与注册表、关联 ID、IP/CIDR 校验与来源匹配、模型授权匹配、API Key 哈希。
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
