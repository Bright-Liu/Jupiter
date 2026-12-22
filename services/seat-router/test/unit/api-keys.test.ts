import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createApiKeyMaterial,
  hashApiKeySecret,
  secureEqual,
} from '../../src/callers/api-keys.js';
import { apiKeyAuditData } from '../../src/callers/service.js';
import type { ApiKeyRecord } from '../../src/callers/key-repository.js';

describe('createApiKeyMaterial', () => {
  it('generates a UUID key_id when none is supplied', () => {
    const material = createApiKeyMaterial();
    expect(material.keyId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  });

  it('uses the supplied key_id', () => {
    const keyId = randomUUID();
    expect(createApiKeyMaterial(keyId).keyId).toBe(keyId);
  });

  it('formats the secret as sk-seat-<key_id 去连字符>.<43 个 URL-safe 随机字符>（design §3）', () => {
    const keyId = '01234567-89ab-cdef-0123-456789abcdef';
    const { secret } = createApiKeyMaterial(keyId);
    const randomPart = secret.slice('sk-seat-0123456789abcdef0123456789abcdef.'.length);
    expect(secret.startsWith(`sk-seat-0123456789abcdef0123456789abcdef.`)).toBe(true);
    expect(randomPart).toHaveLength(43);
    expect(randomPart).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // 整条明文只含 URL-safe 字符：字母、数字、连字符、下划线、以及 key_id 段的分隔点。
    expect(secret).toMatch(/^sk-seat-[0-9a-f]{32}\.[A-Za-z0-9_-]{43}$/);
    expect(secret).toHaveLength(8 + 32 + 1 + 43);
  });

  it('derives the display prefix as sk-seat-<随机部分前 8 位> and never embeds more material', () => {
    const { keyId, secret, prefix } = createApiKeyMaterial();
    const randomPart = secret.slice('sk-seat-'.length + keyId.replaceAll('-', '').length + 1);
    expect(prefix).toBe(`sk-seat-${randomPart.slice(0, 8)}`);
    expect(prefix).toHaveLength('sk-seat-'.length + 8);
    // 前缀复刻「模板 + 随机段前 8 位」的展示形态；随机段本身是明文的真实子串，
    // 前缀只暴露 43 位随机串中的 8 位，不足以还原完整密钥。
    expect(secret).toContain(randomPart.slice(0, 8));
    expect(prefix.startsWith('sk-seat-')).toBe(true);
  });

  it('hashes the full secret with SHA-256 into 64 hex chars', () => {
    const { secret, hash } = createApiKeyMaterial();
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toBe(createHash('sha256').update(secret, 'utf8').digest('hex'));
  });

  it('produces fresh material on every call（双 key 并存的前提）', () => {
    const materials = Array.from({ length: 32 }, () => createApiKeyMaterial());
    const keyIds = new Set(materials.map((m) => m.keyId));
    const hashes = new Set(materials.map((m) => m.hash));
    expect(keyIds.size).toBe(32);
    expect(hashes.size).toBe(32);
  });
});

describe('hashApiKeySecret', () => {
  it('is deterministic for the same plaintext（同一明文哈希稳定）', () => {
    const secret = 'sk-seat-0123456789abcdef0123456789abcdef.abcdefghijklmnopqrstuvwxyzABCDEFG';
    expect(hashApiKeySecret(secret)).toBe(hashApiKeySecret(secret));
    expect(hashApiKeySecret(secret)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('differs for different plaintexts', () => {
    expect(hashApiKeySecret('sk-seat-a.1')).not.toBe(hashApiKeySecret('sk-seat-a.2'));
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

describe('apiKeyAuditData（审计字段白名单）', () => {
  const record = {
    keyId: randomUUID(),
    callerId: 'audit-caller',
    keyPrefix: 'sk-seat-Ab3dEf9x',
    keyHash: 'c'.repeat(64),
    status: 'active',
    expiresAt: null,
    lastUsedAt: null,
    createdAt: new Date('2026-12-22T00:00:00Z'),
    revokedAt: null,
  } as unknown as ApiKeyRecord;

  it('keeps exactly the whitelisted key metadata fields', () => {
    const data = apiKeyAuditData(record);
    expect(Object.keys(data).sort()).toEqual(
      ['callerId', 'expiresAt', 'keyId', 'keyPrefix', 'revokedAt', 'status'].sort()
    );
    expect(data.keyPrefix).toBe('sk-seat-Ab3dEf9x');
    expect(data.status).toBe('active');
  });

  it('never leaks the key hash, plaintext or prototype keys even when the record was poisoned', () => {
    const poisoned = JSON.parse(
      '{"keyId":"k1","callerId":"c1","keyPrefix":"sk-seat-Ab3dEf9x","keyHash":"dddddddd","secret":"sk-seat-PLAINTEXT","authorization":"Bearer x","__proto__":{"polluted":true}}'
    ) as unknown as ApiKeyRecord;

    const data = apiKeyAuditData(poisoned);
    const serialized = JSON.stringify(data).toLowerCase();
    for (const forbidden of ['sk-seat-plaintext', 'dddddddd', 'authorization', '__proto__', 'secret']) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(Object.keys(data).sort()).toEqual(['callerId', 'keyId', 'keyPrefix'].sort());
  });
});
