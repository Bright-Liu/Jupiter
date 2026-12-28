import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Pool } from 'pg';
import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { AuditRepository } from '../../src/audit/audit-repository.js';
import { CallerRepository, type CallerRecord } from '../../src/callers/caller-repository.js';
import { ApiKeyRepository } from '../../src/callers/key-repository.js';
import {
  createAdminClient,
  dropSeatControlSchema,
  integrationDatabaseUrl,
  truncateBusinessTables,
  type Client,
} from './support.js';

const VALID_CALLER_BASE = {
  displayName: '测试接入方',
  owner: 'platform-team',
  status: 'enabled',
  rpmLimit: 600,
  maxConcurrency: 30,
  allowedCidrs: ['10.0.0.0/8'],
  // 兜底授权三字段为 CallerCreateInput 必填（校验层填默认值的契约，add-payg-fallback-guard）。
  fallbackEnabled: false,
  allowedFallbackFamilies: [],
  fallbackPolicyId: null,
} as const;

/** SHA-256 hex 哈希在库里是 char(64)，测试用固定 64 位十六进制串即可，不构造真实密钥（生成逻辑属于 Task 3）。 */
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);

describe('repositories (seat_control)', () => {
  let admin: Client;
  let pool: Pool;
  let callers: CallerRepository;
  let keys: ApiKeyRepository;
  let audit: AuditRepository;

  beforeAll(async () => {
    const databaseUrl = integrationDatabaseUrl();
    admin = await createAdminClient(databaseUrl);
    await dropSeatControlSchema(admin);
    await runMigrations({ databaseUrl });
    pool = await createDb({ databaseUrl });
    callers = new CallerRepository(pool);
    keys = new ApiKeyRepository(pool);
    audit = new AuditRepository(pool);
  });

  beforeEach(async () => {
    await truncateBusinessTables(admin);
  });

  afterAll(async () => {
    await closeDb(pool);
    await admin.end();
  });

  async function createCaller(callerId: string, overrides: Partial<typeof VALID_CALLER_BASE> = {}): Promise<CallerRecord> {
    return callers.create({ callerId, ...VALID_CALLER_BASE, ...overrides });
  }

  function createKey(callerId: string, keyHash: string, overrides: { keyId?: string; expiresAt?: Date } = {}) {
    return keys.create({
      callerId,
      keyPrefix: `sk-seat-${keyHash.slice(0, 6)}`,
      keyHash,
      ...overrides,
    });
  }

  describe('CallerRepository', () => {
    it('creates a caller and reads it back with all fields', async () => {
      const created = await createCaller('roundtrip-caller', { allowedCidrs: ['10.0.0.0/8', '192.168.1.0/24'] });
      expect(created.callerId).toBe('roundtrip-caller');
      expect(created.displayName).toBe('测试接入方');
      expect(created.owner).toBe('platform-team');
      expect(created.status).toBe('enabled');
      expect(created.rpmLimit).toBe(600);
      expect(created.maxConcurrency).toBe(30);
      expect(created.allowedCidrs).toEqual(['10.0.0.0/8', '192.168.1.0/24']);
      expect(created.createdAt).toBeInstanceOf(Date);
      expect(created.updatedAt).toBeInstanceOf(Date);

      const loaded = await callers.findById('roundtrip-caller');
      expect(loaded).toEqual(created);
    });

    it('rejects a duplicate caller_id with the unique constraint violation', async () => {
      await createCaller('dup-caller');
      await expect(createCaller('dup-caller')).rejects.toMatchObject({ code: '23505' });
    });

    it('updates only whitelisted fields and returns the complete caller', async () => {
      const created = await createCaller('patch-caller', { status: 'enabled', rpmLimit: 600 });
      const updated = await callers.update('patch-caller', { displayName: '改名后', status: 'disabled', rpmLimit: 300 });

      expect(updated).not.toBeNull();
      expect(updated?.displayName).toBe('改名后');
      expect(updated?.status).toBe('disabled');
      expect(updated?.rpmLimit).toBe(300);
      expect(updated?.maxConcurrency).toBe(created.maxConcurrency);
      expect(updated?.owner).toBe(created.owner);
      expect(updated?.allowedCidrs).toEqual(created.allowedCidrs);
      // INSERT 与 UPDATE 两个事务的 now() 可能落在同一毫秒，pg 驱动会把微秒截断到毫秒，
      // 因此用 >= 断言 refreshed；字段确实变化由上面的 displayName/rpmLimit 断言保证。
      expect(updated?.updatedAt.getTime()).toBeGreaterThanOrEqual(created.updatedAt.getTime());
      expect(updated?.createdAt.getTime()).toBe(created.createdAt.getTime());

      const reloaded = await callers.findById('patch-caller');
      expect(reloaded).toEqual(updated);
    });

    it('rejects update patches that are empty or contain non-whitelisted fields', async () => {
      await createCaller('guard-caller');
      await expect(callers.update('guard-caller', {} as Record<string, never>)).rejects.toThrow(/whitelisted/i);
      await expect(
        callers.update('guard-caller', { callerId: 'hijack' } as unknown as Record<string, never>)
      ).rejects.toThrow(/whitelisted/i);
      await expect(
        callers.update('guard-caller', { keyHash: 'x'.repeat(64) } as unknown as Record<string, never>)
      ).rejects.toThrow(/whitelisted/i);
    });

    it('returns null when updating or reading a missing caller', async () => {
      expect(await callers.findById('missing-caller')).toBeNull();
      expect(await callers.update('missing-caller', { displayName: 'x' })).toBeNull();
    });

    it('lists callers ordered by caller_id', async () => {
      await createCaller('zzz-last');
      await createCaller('aaa-first');
      await createCaller('mmm-middle');
      const listed = await callers.list();
      expect(listed.map((caller) => caller.callerId)).toEqual(['aaa-first', 'mmm-middle', 'zzz-last']);
    });

    it('lists and replaces model patterns atomically', async () => {
      await createCaller('patterns-caller');
      expect(await callers.listModelPatterns('patterns-caller')).toEqual([]);

      await callers.replaceModelPatterns('patterns-caller', ['glm-5*', 'gpt-4o']);
      const first = await callers.listModelPatterns('patterns-caller');
      expect(first.map((row) => row.pattern)).toEqual(['glm-5*', 'gpt-4o']);
      expect(first[0]).toMatchObject({ callerId: 'patterns-caller', pattern: 'glm-5*' });
      expect(first[0]?.createdAt).toBeInstanceOf(Date);

      await callers.replaceModelPatterns('patterns-caller', ['gpt-4o']);
      const replaced = await callers.listModelPatterns('patterns-caller');
      expect(replaced.map((row) => row.pattern)).toEqual(['gpt-4o']);

      await callers.replaceModelPatterns('patterns-caller', []);
      expect(await callers.listModelPatterns('patterns-caller')).toEqual([]);

      expect(await callers.listModelPatterns('no-such-caller')).toEqual([]);
    });
  });

  describe('ApiKeyRepository', () => {
    it('creates a key and finds it by hash', async () => {
      const caller = await createCaller('key-auth-caller');
      const keyId = randomUUID();
      const created = await createKey(caller.callerId, HASH_A, { keyId });

      expect(created.keyId).toBe(keyId);
      expect(created.callerId).toBe('key-auth-caller');
      expect(created.keyPrefix).toBe(`sk-seat-${HASH_A.slice(0, 6)}`);
      expect(created.keyHash).toBe(HASH_A);
      expect(created.status).toBe('active');
      expect(created.lastUsedAt).toBeNull();
      expect(created.revokedAt).toBeNull();
      expect(created.expiresAt).toBeNull();
      expect(created.createdAt).toBeInstanceOf(Date);

      const loaded = await keys.findByHash(HASH_A);
      expect(loaded).toEqual(created);
      expect(await keys.findByHash(HASH_B)).toBeNull();
    });

    it('generates key_id via the database when the caller does not supply one', async () => {
      const caller = await createCaller('key-gen-caller');
      const created = await createKey(caller.callerId, HASH_B);
      expect(created.keyId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    });

    it('rejects a duplicate key_hash', async () => {
      const caller = await createCaller('key-dup-caller');
      await createKey(caller.callerId, HASH_C);
      await expect(createKey(caller.callerId, HASH_C)).rejects.toMatchObject({ code: '23505' });
    });

    it('lists keys scoped to one caller with newest first', async () => {
      const caller = await createCaller('key-list-caller');
      const other = await createCaller('key-other-caller');
      const first = await createKey(caller.callerId, HASH_A);
      const second = await createKey(caller.callerId, HASH_B);
      await createKey(other.callerId, HASH_C);

      const listed = await keys.listByCaller(caller.callerId);
      expect(listed).toHaveLength(2);
      expect(listed.map((key) => key.keyHash)).toEqual([second.keyHash, first.keyHash]);
      expect((await keys.listByCaller(other.callerId)).map((key) => key.keyHash)).toEqual([HASH_C]);
      expect(await keys.listByCaller('no-such-caller')).toEqual([]);
    });

    it('revokes an active key once and only within its own caller scope', async () => {
      const caller = await createCaller('revoke-caller');
      const other = await createCaller('revoke-other-caller');
      const key = await createKey(caller.callerId, HASH_A);

      const revoked = await keys.revoke(key.keyId, caller.callerId);
      expect(revoked).not.toBeNull();
      expect(revoked?.status).toBe('revoked');
      expect(revoked?.revokedAt).toBeInstanceOf(Date);
      expect(revoked?.revokedAt?.getTime()).toBeGreaterThan(0);

      // 已吊销的 key 再次吊销：无 active 行匹配，返回 null。
      expect(await keys.revoke(key.keyId, caller.callerId)).toBeNull();
      // caller 不匹配时不允许跨接入方吊销。
      expect(await keys.revoke(key.keyId, other.callerId)).toBeNull();
      expect(await keys.revoke(randomUUID(), caller.callerId)).toBeNull();

      const stored = await keys.findByHash(HASH_A);
      expect(stored?.status).toBe('revoked');
      expect(stored?.revokedAt?.getTime()).toBe(revoked?.revokedAt?.getTime());
    });

    it('throttles touchLastUsed to once per minute per key', async () => {
      const caller = await createCaller('touch-caller');
      const key = await createKey(caller.callerId, HASH_A);

      const t0 = new Date('2026-12-22T10:00:00.000Z');
      const first = await keys.touchLastUsed(key.keyId, t0);
      expect(first?.lastUsedAt?.getTime()).toBe(t0.getTime());

      // 1 分钟内（含恰好 60 秒）不更新。
      expect(await keys.touchLastUsed(key.keyId, new Date(t0.getTime() + 1_000))).toBeNull();
      expect(await keys.touchLastUsed(key.keyId, new Date(t0.getTime() + 59_000))).toBeNull();
      expect(await keys.touchLastUsed(key.keyId, new Date(t0.getTime() + 60_000))).toBeNull();
      const stillOld = await keys.findByHash(HASH_A);
      expect(stillOld?.lastUsedAt?.getTime()).toBe(t0.getTime());

      // 超过 1 分钟窗口才允许再次更新。
      const refreshed = await keys.touchLastUsed(key.keyId, new Date(t0.getTime() + 61_000));
      expect(refreshed?.lastUsedAt?.getTime()).toBe(t0.getTime() + 61_000);

      expect(await keys.touchLastUsed(randomUUID(), new Date(t0.getTime() + 120_000))).toBeNull();
    });
  });

  describe('AuditRepository', () => {
    it('appends audit records with jsonb payloads and generated ids', async () => {
      const caller = await createCaller('audit-caller');
      const key = await createKey(caller.callerId, HASH_A);

      const first = await audit.append({
        actor: 'admin-token-1',
        actorRole: 'admin',
        action: 'caller.update_limits',
        callerId: caller.callerId,
        correlationId: 'req_test-audit-1',
        sourceIp: '10.1.2.3',
        beforeData: { rpmLimit: 600, maxConcurrency: 30 },
        afterData: { rpmLimit: 300, maxConcurrency: 30 },
      });
      expect(first.auditId).toMatch(/^\d+$/);
      expect(first.actor).toBe('admin-token-1');
      expect(first.actorRole).toBe('admin');
      expect(first.action).toBe('caller.update_limits');
      expect(first.callerId).toBe(caller.callerId);
      expect(first.keyId).toBeNull();
      expect(first.correlationId).toBe('req_test-audit-1');
      expect(first.sourceIp).toBe('10.1.2.3');
      expect(first.beforeData).toEqual({ rpmLimit: 600, maxConcurrency: 30 });
      expect(first.afterData).toEqual({ rpmLimit: 300, maxConcurrency: 30 });
      expect(first.createdAt).toBeInstanceOf(Date);

      const second = await audit.append({
        actor: 'ops-token-1',
        actorRole: 'ops',
        action: 'key.revoke',
        callerId: caller.callerId,
        keyId: key.keyId,
      });
      expect(second.keyId).toBe(key.keyId);
      expect(second.beforeData).toBeNull();
      expect(second.afterData).toBeNull();
      expect(Number(second.auditId)).toBeGreaterThan(Number(first.auditId));
    });

    it('rejects UPDATE on admin_audit and leaves the row untouched', async () => {
      const caller = await createCaller('audit-immutable-caller');
      const stored = await audit.append({
        actor: 'admin-token-1',
        actorRole: 'admin',
        action: 'caller.create',
        callerId: caller.callerId,
      });

      await expect(
        admin.query(`UPDATE seat_control.admin_audit SET actor = 'tampered' WHERE audit_id = $1`, [stored.auditId])
      ).rejects.toThrow(/append-only/i);

      const rows = await admin.query<{ actor: string }>(
        `SELECT actor FROM seat_control.admin_audit WHERE audit_id = $1`,
        [stored.auditId]
      );
      expect(rows.rows[0]?.actor).toBe('admin-token-1');
    });

    it('rejects DELETE on admin_audit', async () => {
      const caller = await createCaller('audit-nodelete-caller');
      const stored = await audit.append({
        actor: 'admin-token-1',
        actorRole: 'admin',
        action: 'caller.create',
        callerId: caller.callerId,
      });

      await expect(
        admin.query(`DELETE FROM seat_control.admin_audit WHERE audit_id = $1`, [stored.auditId])
      ).rejects.toThrow(/append-only/i);

      const rows = await admin.query<{ count: string }>(`SELECT count(*)::text AS count FROM seat_control.admin_audit`);
      expect(Number(rows.rows[0]?.count)).toBe(1);
    });
  });
});
