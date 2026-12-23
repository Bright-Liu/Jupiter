import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { API_KEY_RANDOM_LENGTH, API_KEY_TEMPLATE_PREFIX, hashApiKeySecret, secureEqual } from '@jupiter/admission';

/**
 * API Key 哈希与恒定时间比较（自 seat-router test/unit/api-keys.test.ts 的
 * hashApiKeySecret / secureEqual 用例迁入，import 改共享包路径；
 * createApiKeyMaterial 留在 seat-router，由其自身单测覆盖）。
 */

describe('hashApiKeySecret', () => {
  it('is deterministic for the same plaintext（同一明文哈希稳定）', () => {
    const secret = 'sk-seat-0123456789abcdef0123456789abcdef.abcdefghijklmnopqrstuvwxyzABCDEFG';
    expect(hashApiKeySecret(secret)).toBe(hashApiKeySecret(secret));
    expect(hashApiKeySecret(secret)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('differs for different plaintexts', () => {
    expect(hashApiKeySecret('sk-seat-a.1')).not.toBe(hashApiKeySecret('sk-seat-a.2'));
  });

  it('matches a direct node:crypto SHA-256 computation', () => {
    const secret = `${API_KEY_TEMPLATE_PREFIX}probe.${'x'.repeat(API_KEY_RANDOM_LENGTH)}`;
    expect(hashApiKeySecret(secret)).toBe(createHash('sha256').update(secret, 'utf8').digest('hex'));
  });
});

describe('secureEqual（timingSafeEqual 恒定时间比较）', () => {
  const hash = hashApiKeySecret('sk-seat-some-secret');

  it('returns true for identical hashes', () => {
    expect(secureEqual(hash, hash)).toBe(true);
  });

  it('returns false for a wrong plaintext of equal length', () => {
    const other = hashApiKeySecret('sk-seat-other-secret');
    expect(other).toHaveLength(hash.length);
    expect(secureEqual(hash, other)).toBe(false);
  });

  it('returns false (instead of throwing) when lengths differ', () => {
    expect(secureEqual(hash, hash.slice(0, 32))).toBe(false);
    expect(secureEqual('', hash)).toBe(false);
  });
});
