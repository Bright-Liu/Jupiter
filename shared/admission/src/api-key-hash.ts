import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * APIKey 明文的哈希与比较（design.md §3）。
 *
 * 本文件是运行时正本（自 services/seat-router/src/callers/api-keys.ts 逐字迁入）；
 * seat-router 侧改为 re-export，行为零变化。明文材料生成（createApiKeyMaterial）
 * 依赖 key_id 仓储语境，留在 seat-router，从本包导入哈希函数与前缀常量。
 *
 * 数据库只保存 SHA-256 十六进制哈希与展示用前缀；明文只在创建响应中出现一次。
 * - 随机密钥熵足够（256 bit），不需要 bcrypt/argon2 的慢哈希。
 */

/** 明文与前缀共用的模板前缀。 */
export const API_KEY_TEMPLATE_PREFIX = 'sk-seat-';
/** 随机部分的固定长度：32 字节的 base64url 恰好 43 字符。 */
export const API_KEY_RANDOM_LENGTH = 43;

/** 完整明文的 SHA-256 十六进制哈希（64 位小写 hex），与 api_keys.key_hash char(64) 对应。 */
export function hashApiKeySecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

/**
 * 恒定时间比较（design.md §3：查询到 key 后用 timingSafeEqual 比较哈希）。
 * 长度不同直接返回 false——timingSafeEqual 对不同长度会抛错，先挡住长度差异。
 */
export function secureEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, 'utf8');
  const rightBytes = Buffer.from(right, 'utf8');
  if (leftBytes.length !== rightBytes.length) return false;
  return timingSafeEqual(leftBytes, rightBytes);
}
