import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

/**
 * APIKey 明文材料的生成与比较（design.md §3）。
 *
 * 明文格式：`sk-seat-<key_id 去掉连字符>.<43 个 URL-safe 随机字符>`。
 * - key_id 是 UUID，只用于定位记录，不是秘密。
 * - 随机部分来自 crypto.randomBytes(32) 的 base64url 编码（32 字节恰好编码为 43 个字符）。
 * - 数据库只保存 SHA-256 十六进制哈希与展示用前缀；明文只在创建响应中出现一次。
 * - 随机密钥熵足够（256 bit），不需要 bcrypt/argon2 的慢哈希。
 */

/** 明文与前缀共用的模板前缀。 */
export const API_KEY_TEMPLATE_PREFIX = 'sk-seat-';
/** 随机部分的固定长度：32 字节的 base64url 恰好 43 字符。 */
export const API_KEY_RANDOM_LENGTH = 43;
/** 展示前缀取随机部分的前 8 位。 */
export const API_KEY_PREFIX_DISPLAY_LENGTH = 8;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 一次密钥创建的完整材料：secret 只进创建响应，prefix/hash 进数据库与审计。 */
export interface ApiKeyMaterial {
  keyId: string;
  secret: string;
  prefix: string;
  hash: string;
}

/**
 * 生成一整套密钥材料。
 * 展示前缀取随机部分的前 8 位，形如 `sk-seat-Ab3dEf9x`：与明文的前缀段一致、可稳定复现，
 * 只包含 43 位随机串中的 8 位，不足以还原密钥。
 */
export function createApiKeyMaterial(keyId?: string): ApiKeyMaterial {
  const id = keyId ?? randomUUID();
  if (!UUID_PATTERN.test(id)) {
    throw new Error(`api key material rejected: key_id '${id}' is not a UUID`);
  }
  const randomPart = randomBytes(32).toString('base64url').slice(0, API_KEY_RANDOM_LENGTH);
  const secret = `${API_KEY_TEMPLATE_PREFIX}${id.replaceAll('-', '')}.${randomPart}`;
  const prefix = `${API_KEY_TEMPLATE_PREFIX}${randomPart.slice(0, API_KEY_PREFIX_DISPLAY_LENGTH)}`;
  return { keyId: id, secret, prefix, hash: hashApiKeySecret(secret) };
}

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
