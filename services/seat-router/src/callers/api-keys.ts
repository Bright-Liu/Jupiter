import { randomBytes, randomUUID } from 'node:crypto';

import { API_KEY_RANDOM_LENGTH, API_KEY_TEMPLATE_PREFIX, hashApiKeySecret } from '@jupiter/admission';

/**
 * APIKey 明文材料的生成与比较（design.md §3）。
 *
 * 明文格式：`sk-seat-<key_id 去掉连字符>.<43 个 URL-safe 随机字符>`。
 * - key_id 是 UUID，只用于定位记录，不是秘密。
 * - 随机部分来自 crypto.randomBytes(32) 的 base64url 编码（32 字节恰好编码为 43 个字符）。
 * - 数据库只保存 SHA-256 十六进制哈希与展示用前缀；明文只在创建响应中出现一次。
 * - 随机密钥熵足够（256 bit），不需要 bcrypt/argon2 的慢哈希。
 *
 * 哈希与恒定时间比较（hashApiKeySecret / secureEqual）及两个模板常量的运行时正本
 * 已迁至 @jupiter/admission；本文件保留 createApiKeyMaterial 与展示前缀长度常量，
 * 并在文件尾部 re-export 共享包名字，保持既有导入路径与 13 个单测零改动。
 */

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

export { API_KEY_RANDOM_LENGTH, API_KEY_TEMPLATE_PREFIX, hashApiKeySecret, secureEqual } from '@jupiter/admission';
