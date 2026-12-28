import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Client, type Pool } from 'pg';
import { AppError } from '../../src/errors.js';
import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { AuditRepository } from '../../src/audit/audit-repository.js';
import { CallerRepository, type CallerRecord } from '../../src/callers/caller-repository.js';
import { ApiKeyRepository, type ApiKeyRecord } from '../../src/callers/key-repository.js';
import { hashApiKeySecret } from '../../src/callers/api-keys.js';
import { CallerService, type AdminActor } from '../../src/callers/service.js';
import {
  createAdminClient,
  dropSeatControlSchema,
  integrationDatabaseUrl,
  truncateBusinessTables,
} from './support.js';

const ADMIN: AdminActor = { actor: 'admin-token-1', actorRole: 'admin' };
const OPS: AdminActor = { actor: 'ops-token-1', actorRole: 'ops' };

const CREATE_BASE = {
  callerId: 'new-api-1',
  displayName: 'New API 生产实例',
  owner: 'platform-team',
  rpmLimit: 600,
  maxConcurrency: 30,
} as const;

/** 审计 jsonb 里永远不允许出现的字段名（大小写不敏感比对）。 */
const FORBIDDEN_AUDIT_KEYS = ['secret', 'hash', 'keyhash', 'key_hash', 'authorization', '__proto__'];

interface AuditRowView {
  actor: string;
  actorRole: string;
  action: string;
  callerId: string | null;
  keyId: string | null;
  sourceIp: string | null;
  correlationId: string | null;
  beforeData: Record<string, unknown> | null;
  afterData: Record<string, unknown> | null;
}

/** 递归收集对象全部键名（含嵌套 jsonb），供审计泄漏断言使用。 */
function collectKeys(value: unknown, into: Set<string>): void {
  if (value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    into.add(key.toLowerCase());
    collectKeys(child, into);
  }
}

function expectNoLeak(row: AuditRowView, secrets: string[]): void {
  const keys = new Set<string>();
  collectKeys(row.beforeData, keys);
  collectKeys(row.afterData, keys);
  for (const key of keys) {
    expect(FORBIDDEN_AUDIT_KEYS, `audit key '${key}' must never appear`).not.toContain(key);
  }
  const serialized = JSON.stringify([row.beforeData, row.afterData]);
  for (const secret of secrets) {
    expect(serialized).not.toContain(secret);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('CallerService', () => {
  let admin: Client;
  let pool: Pool;
  let callers: CallerRepository;
  let keys: ApiKeyRepository;
  let audit: AuditRepository;
  let service: CallerService;

  beforeAll(async () => {
    const databaseUrl = integrationDatabaseUrl();
    admin = await createAdminClient(databaseUrl);
    await dropSeatControlSchema(admin);
    await runMigrations({ databaseUrl });
    pool = await createDb({ databaseUrl });
    callers = new CallerRepository(pool);
    keys = new ApiKeyRepository(pool);
    audit = new AuditRepository(pool);
    service = new CallerService({ pool, callers, keys, audit });
  });

  beforeEach(async () => {
    await truncateBusinessTables(admin);
  });

  afterAll(async () => {
    await closeDb(pool);
    await admin.end();
  });

  async function auditRows(): Promise<AuditRowView[]> {
    const result = await admin.query<{
      actor: string;
      actor_role: string;
      action: string;
      caller_id: string | null;
      key_id: string | null;
      source_ip: string | null;
      correlation_id: string | null;
      before_data: Record<string, unknown> | null;
      after_data: Record<string, unknown> | null;
    }>(
      `SELECT actor, actor_role, action, caller_id, key_id, source_ip, correlation_id, before_data, after_data
       FROM seat_control.admin_audit ORDER BY audit_id`
    );
    return result.rows.map((row) => ({
      actor: row.actor,
      actorRole: row.actor_role,
      action: row.action,
      callerId: row.caller_id,
      keyId: row.key_id,
      sourceIp: row.source_ip,
      correlationId: row.correlation_id,
      beforeData: row.before_data,
      afterData: row.after_data,
    }));
  }

  describe('createCaller', () => {
    it('creates an enabled caller with initial model patterns and audits caller.create', async () => {
      const created: CallerRecord = await service.createCaller(ADMIN, {
        ...CREATE_BASE,
        allowedCidrs: ['10.0.0.0/8'],
        modelPatterns: ['agy-gemini-*', 'gpt-4o'],
      });

      expect(created.callerId).toBe('new-api-1');
      expect(created.displayName).toBe('New API 生产实例');
      expect(created.status).toBe('enabled');
      expect(created.rpmLimit).toBe(600);
      expect(created.maxConcurrency).toBe(30);
      expect(created.allowedCidrs).toEqual(['10.0.0.0/8']);
      expect(created.createdAt).toBeInstanceOf(Date);

      const patterns = await callers.listModelPatterns('new-api-1');
      expect(patterns.map((row) => row.pattern)).toEqual(['agy-gemini-*', 'gpt-4o']);

      const rows = await auditRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actor: 'admin-token-1',
        actorRole: 'admin',
        action: 'caller.create',
        callerId: 'new-api-1',
        keyId: null,
        beforeData: null,
      });
      expect(rows[0]?.afterData).toMatchObject({
        callerId: 'new-api-1',
        displayName: 'New API 生产实例',
        status: 'enabled',
        rpmLimit: 600,
        maxConcurrency: 30,
        allowedCidrs: ['10.0.0.0/8'],
        modelPatterns: ['agy-gemini-*', 'gpt-4o'],
      });
    });

    it('defaults a create without patterns to an empty grant list', async () => {
      await service.createCaller(ADMIN, { ...CREATE_BASE, callerId: 'no-grants' });
      expect(await callers.listModelPatterns('no-grants')).toEqual([]);
      const rows = await auditRows();
      expect(rows[0]?.afterData).toMatchObject({ modelPatterns: [] });
    });

    it('records ops as the actor when an ops actor performs the mutation', async () => {
      await service.createCaller(OPS, { ...CREATE_BASE, callerId: 'ops-made' });
      expect((await auditRows())[0]).toMatchObject({ actor: 'ops-token-1', actorRole: 'ops' });
    });

    it('rejects a duplicate caller_id with 409 caller_conflict and leaves the original untouched', async () => {
      const original = await service.createCaller(ADMIN, { ...CREATE_BASE, displayName: '原始记录' });

      let caught: unknown;
      try {
        await service.createCaller(ADMIN, { ...CREATE_BASE, displayName: '重复记录' });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AppError);
      const error = caught as AppError;
      expect(error.code).toBe('caller_conflict');
      expect(error.statusCode).toBe(409);

      const reloaded = await callers.findById('new-api-1');
      expect(reloaded?.displayName).toBe('原始记录');
      expect(reloaded?.updatedAt.getTime()).toBe(original.updatedAt.getTime());

      const rows = await auditRows();
      expect(rows.filter((row) => row.action === 'caller.create')).toHaveLength(1);
    });

    it('rejects invalid input with 400 before touching the database or audit', async () => {
      let caught: unknown;
      try {
        await service.createCaller(ADMIN, { ...CREATE_BASE, callerId: 'BAD_ID' });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AppError);
      expect((caught as AppError).code).toBe('invalid_caller_input');
      expect((caught as AppError).statusCode).toBe(400);
      expect(await callers.findById('BAD_ID')).toBeNull();
      expect(await auditRows()).toEqual([]);
    });
  });

  describe('updateCaller', () => {
    it('audits RPM and concurrency changes with both old and new values', async () => {
      await service.createCaller(ADMIN, CREATE_BASE);
      const updated = await service.updateCaller(ADMIN, 'new-api-1', { rpmLimit: 300, maxConcurrency: 50 });

      expect(updated.rpmLimit).toBe(300);
      expect(updated.maxConcurrency).toBe(50);
      expect(updated.displayName).toBe(CREATE_BASE.displayName);

      const rows = await auditRows();
      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatchObject({ action: 'caller.update', callerId: 'new-api-1' });
      expect(rows[1]?.beforeData).toMatchObject({ rpmLimit: 600, maxConcurrency: 30 });
      expect(rows[1]?.afterData).toMatchObject({ rpmLimit: 300, maxConcurrency: 50 });
    });

    it('audits the enabled → disabled status transition（停用接入方）', async () => {
      await service.createCaller(ADMIN, CREATE_BASE);
      const updated = await service.updateCaller(ADMIN, 'new-api-1', { status: 'disabled' });

      expect(updated.status).toBe('disabled');
      const rows = await auditRows();
      expect(rows[1]?.beforeData).toMatchObject({ status: 'enabled' });
      expect(rows[1]?.afterData).toMatchObject({ status: 'disabled' });
    });

    it('replaces model patterns and audits the before and after lists', async () => {
      await service.createCaller(ADMIN, { ...CREATE_BASE, modelPatterns: ['a-*'] });
      const updated = await service.updateCaller(ADMIN, 'new-api-1', { modelPatterns: ['b-*', 'c'] });

      expect((await callers.listModelPatterns('new-api-1')).map((row) => row.pattern)).toEqual(['b-*', 'c']);
      const rows = await auditRows();
      expect(rows[1]?.beforeData).toMatchObject({ modelPatterns: ['a-*'] });
      expect(rows[1]?.afterData).toMatchObject({ modelPatterns: ['b-*', 'c'] });

      // 清空授权同样走审计：空列表 = 全部拒绝。
      await service.updateCaller(ADMIN, 'new-api-1', { modelPatterns: [] });
      expect(await callers.listModelPatterns('new-api-1')).toEqual([]);
      const cleared = await auditRows();
      expect(cleared[2]?.beforeData).toMatchObject({ modelPatterns: ['b-*', 'c'] });
      expect(cleared[2]?.afterData).toMatchObject({ modelPatterns: [] });
    });

    it('rejects patches for a missing caller with 404 caller_not_found and writes no audit', async () => {
      let caught: unknown;
      try {
        await service.updateCaller(ADMIN, 'missing-caller', { displayName: 'x' });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AppError);
      const error = caught as AppError;
      expect(error.code).toBe('caller_not_found');
      expect(error.statusCode).toBe(404);
      expect(await auditRows()).toEqual([]);
    });

    it('rejects an empty patch and caller_id changes at validation', async () => {
      await service.createCaller(ADMIN, CREATE_BASE);
      await expect(service.updateCaller(ADMIN, 'new-api-1', {})).rejects.toMatchObject({
        code: 'invalid_caller_input',
        statusCode: 400,
      });
      await expect(
        service.updateCaller(ADMIN, 'new-api-1', { callerId: 'renamed' } as Record<string, unknown>)
      ).rejects.toMatchObject({ code: 'invalid_caller_input', statusCode: 400 });
    });
  });

  describe('createKey', () => {
    it('returns the one-time plaintext while storing only hash and prefix', async () => {
      await service.createCaller(ADMIN, CREATE_BASE);
      const created = await service.createKey(ADMIN, 'new-api-1');

      // 一次性明文按 design §3 的格式返回。
      expect(created.keyId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
      expect(created.secret).toMatch(/^sk-seat-[0-9a-f]{32}\.[A-Za-z0-9_-]{43}$/);
      expect(created.callerId).toBe('new-api-1');
      expect(created.status).toBe('active');
      expect(created.expiresAt).toBeNull();
      expect(created.createdAt).toBeInstanceOf(Date);

      // 库里只有哈希与前缀：哈希可由明文推出，明文本身查不到。
      const expectedHash = hashApiKeySecret(created.secret);
      const stored: ApiKeyRecord | null = await keys.findByHash(expectedHash);
      expect(stored).not.toBeNull();
      expect(stored?.keyId).toBe(created.keyId);
      expect(stored?.keyHash).toBe(expectedHash);
      expect(stored?.keyPrefix).toBe(created.keyPrefix);
      expect(created.keyPrefix).toBe(`sk-seat-${created.secret.slice(41, 49)}`);
      expect(JSON.stringify(stored)).not.toContain(created.secret);

      // 审计也不含明文与哈希。
      const rows = await auditRows();
      const keyCreate = rows.find((row) => row.action === 'key.create');
      expect(keyCreate).toMatchObject({ callerId: 'new-api-1', keyId: created.keyId, beforeData: null });
      expect(keyCreate?.afterData).toMatchObject({ keyId: created.keyId, keyPrefix: created.keyPrefix, status: 'active' });
      expectNoLeak(keyCreate as AuditRowView, [created.secret, expectedHash]);
    });

    it('keeps two active keys concurrently valid for one caller（双 key 轮换窗口）', async () => {
      await service.createCaller(ADMIN, CREATE_BASE);
      const oldKey = await service.createKey(ADMIN, 'new-api-1');
      const newKey = await service.createKey(ADMIN, 'new-api-1');

      expect(oldKey.keyId).not.toBe(newKey.keyId);
      expect(oldKey.secret).not.toBe(newKey.secret);

      const listed = await keys.listByCaller('new-api-1');
      expect(listed).toHaveLength(2);
      expect(listed.map((key) => key.status)).toEqual(['active', 'active']);

      // 数据层面两把 key 都能按各自哈希命中且均为 active，鉴权期轮换窗口成立。
      const oldByHash = await keys.findByHash(hashApiKeySecret(oldKey.secret));
      const newByHash = await keys.findByHash(hashApiKeySecret(newKey.secret));
      expect(oldByHash?.keyId).toBe(oldKey.keyId);
      expect(oldByHash?.status).toBe('active');
      expect(newByHash?.keyId).toBe(newKey.keyId);
      expect(newByHash?.status).toBe('active');
    });

    it('stores an optional expiry and exposes it via listKeys（过期行保留，由鉴权层过滤）', async () => {
      await service.createCaller(ADMIN, CREATE_BASE);
      const expiresAt = new Date(Date.now() + 40);
      await service.createKey(ADMIN, 'new-api-1', expiresAt);
      const plain = await service.createKey(ADMIN, 'new-api-1');

      await sleep(100);

      const listed = await service.listKeys('new-api-1');
      expect(listed).toHaveLength(2);
      const expiring = listed.find((key) => key.keyId !== plain.keyId);
      expect(expiring?.status).toBe('active'); // 行保留，过期判断属于鉴权路径（Task 5）
      expect(expiring?.expiresAt).toBeInstanceOf(Date);
      expect(expiring?.expiresAt?.getTime()).toBeLessThan(Date.now());
      expect(plain.expiresAt).toBeNull();
    });

    it('rejects a past or malformed expiresAt with 400', async () => {
      await service.createCaller(ADMIN, CREATE_BASE);
      await expect(service.createKey(ADMIN, 'new-api-1', new Date(Date.now() - 1000))).rejects.toMatchObject({
        code: 'invalid_key_input',
        statusCode: 400,
      });
      await expect(service.createKey(ADMIN, 'new-api-1', 'soon' as unknown as Date)).rejects.toMatchObject({
        code: 'invalid_key_input',
        statusCode: 400,
      });
      expect(await keys.listByCaller('new-api-1')).toEqual([]);
    });

    it('rejects keys for a missing caller with 404 caller_not_found', async () => {
      await expect(service.createKey(ADMIN, 'missing-caller')).rejects.toMatchObject({
        code: 'caller_not_found',
        statusCode: 404,
      });
      expect(await auditRows()).toEqual([]);
    });
  });

  describe('revokeKey', () => {
    it('revokes the targeted key immediately and audits the transition without touching the sibling key', async () => {
      await service.createCaller(ADMIN, CREATE_BASE);
      const oldKey = await service.createKey(ADMIN, 'new-api-1');
      const newKey = await service.createKey(ADMIN, 'new-api-1');

      const revoked = await service.revokeKey(ADMIN, 'new-api-1', oldKey.keyId);
      expect(revoked.status).toBe('revoked');
      expect(revoked.revokedAt).toBeInstanceOf(Date);

      const oldByHash = await keys.findByHash(hashApiKeySecret(oldKey.secret));
      const newByHash = await keys.findByHash(hashApiKeySecret(newKey.secret));
      expect(oldByHash?.status).toBe('revoked');
      expect(newByHash?.status).toBe('active');

      const revokeRows = (await auditRows()).filter((row) => row.action === 'key.revoke');
      expect(revokeRows).toHaveLength(1);
      expect(revokeRows[0]).toMatchObject({ callerId: 'new-api-1', keyId: oldKey.keyId });
      expect(revokeRows[0]?.beforeData).toMatchObject({ keyId: oldKey.keyId, status: 'active' });
      expect(revokeRows[0]?.afterData).toMatchObject({ keyId: oldKey.keyId, status: 'revoked' });
    });

    it('rejects cross-caller revocation with 404 key_not_found', async () => {
      await service.createCaller(ADMIN, { ...CREATE_BASE, callerId: 'caller-a' });
      await service.createCaller(ADMIN, { ...CREATE_BASE, callerId: 'caller-b' });
      const key = await service.createKey(ADMIN, 'caller-a');

      await expect(service.revokeKey(ADMIN, 'caller-b', key.keyId)).rejects.toMatchObject({
        code: 'key_not_found',
        statusCode: 404,
      });
      // 未被跨接入方误吊销。
      expect((await keys.findByHash(hashApiKeySecret(key.secret)))?.status).toBe('active');
      expect((await auditRows()).filter((row) => row.action === 'key.revoke')).toHaveLength(0);
    });

    it('rejects repeated and unknown revocations with 404 key_not_found', async () => {
      await service.createCaller(ADMIN, CREATE_BASE);
      const key = await service.createKey(ADMIN, 'new-api-1');

      const first = await service.revokeKey(ADMIN, 'new-api-1', key.keyId);
      expect(first.revokedAt).toBeInstanceOf(Date);
      const revokedAt = first.revokedAt?.getTime();

      await expect(service.revokeKey(ADMIN, 'new-api-1', key.keyId)).rejects.toMatchObject({
        code: 'key_not_found',
        statusCode: 404,
      });
      await expect(service.revokeKey(ADMIN, 'new-api-1', randomUUID())).rejects.toMatchObject({
        code: 'key_not_found',
        statusCode: 404,
      });

      // 重复吊销不改变首次吊销时间。
      const stored = await keys.findByHash(hashApiKeySecret(key.secret));
      expect(stored?.revokedAt?.getTime()).toBe(revokedAt);
      expect((await auditRows()).filter((row) => row.action === 'key.revoke')).toHaveLength(1);
    });
  });

  describe('listKeys', () => {
    it('passes key metadata through scoped to one caller without any plaintext material', async () => {
      await service.createCaller(ADMIN, { ...CREATE_BASE, callerId: 'list-a' });
      await service.createCaller(ADMIN, { ...CREATE_BASE, callerId: 'list-b' });
      const first = await service.createKey(ADMIN, 'list-a');
      await service.createKey(ADMIN, 'list-a');
      await service.createKey(ADMIN, 'list-b');

      const listed = await service.listKeys('list-a');
      expect(listed).toHaveLength(2);
      const serialized = JSON.stringify(listed);
      expect(serialized).not.toContain(first.secret);
      expect((await service.listKeys('list-b')).length).toBe(1);
      expect(await service.listKeys('missing-caller')).toEqual([]);
    });
  });

  it('carries source_ip and correlation_id into audit rows when provided and leaves them NULL otherwise', async () => {
    // 四个变更方法都透传 AuditContext：platform-operations spec 要求每条审计行含来源 IP 与关联 ID。
    await service.createCaller(ADMIN, { ...CREATE_BASE, callerId: 'ctx-caller' }, {
      sourceIp: '10.1.2.3',
      correlationId: 'req_ctx-create',
    });
    const key = await service.createKey(ADMIN, 'ctx-caller', undefined, {
      sourceIp: '10.1.2.4',
      correlationId: 'req_ctx-key',
    });
    await service.updateCaller(ADMIN, 'ctx-caller', { status: 'disabled' });
    await service.revokeKey(ADMIN, 'ctx-caller', key.keyId, { correlationId: 'req_ctx-revoke' });

    const rows = await auditRows();
    expect(rows.map((row) => row.action)).toEqual(['caller.create', 'key.create', 'caller.update', 'key.revoke']);
    expect(rows[0]).toMatchObject({ sourceIp: '10.1.2.3', correlationId: 'req_ctx-create' });
    expect(rows[1]).toMatchObject({ sourceIp: '10.1.2.4', correlationId: 'req_ctx-key' });
    // 不传 context 时两列保持 NULL，现有调用不受影响。
    expect(rows[2]).toMatchObject({ sourceIp: null, correlationId: null });
    expect(rows[3]).toMatchObject({ sourceIp: null, correlationId: 'req_ctx-revoke' });
  });

  it('keeps every audit payload free of key material across all mutations', async () => {
    await service.createCaller(ADMIN, { ...CREATE_BASE, modelPatterns: ['glm-5*'] });
    await service.updateCaller(ADMIN, 'new-api-1', { rpmLimit: 120, maxConcurrency: 8, status: 'disabled' });
    const key = await service.createKey(ADMIN, 'new-api-1');
    await service.revokeKey(ADMIN, 'new-api-1', key.keyId);

    const expectedHash = hashApiKeySecret(key.secret);
    const rows = await auditRows();
    expect(rows.map((row) => row.action)).toEqual(['caller.create', 'caller.update', 'key.create', 'key.revoke']);
    for (const row of rows) {
      expectNoLeak(row, [key.secret, expectedHash]);
    }
  });

  describe('PAYG 兜底三字段贯穿（add-payg-fallback-guard tasks 3.1）', () => {
    it('creates with library defaults, persists false/[]/null and audits them in after', async () => {
      const created: CallerRecord = await service.createCaller(ADMIN, {
        ...CREATE_BASE,
        callerId: 'payg-default',
      });

      expect(created.fallbackEnabled).toBe(false);
      expect(created.allowedFallbackFamilies).toEqual([]);
      expect(created.fallbackPolicyId).toBeNull();

      const reloaded = await callers.findById('payg-default');
      expect(reloaded).toMatchObject({
        fallbackEnabled: false,
        allowedFallbackFamilies: [],
        fallbackPolicyId: null,
      });

      const rows = await auditRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.afterData).toMatchObject({
        fallbackEnabled: false,
        allowedFallbackFamilies: [],
        fallbackPolicyId: null,
      });
    });

    it('creates with an explicit grant triple and persists all three fields', async () => {
      const created = await service.createCaller(ADMIN, {
        ...CREATE_BASE,
        callerId: 'payg-grant',
        fallbackEnabled: true,
        allowedFallbackFamilies: ['official-api'],
        fallbackPolicyId: 'pol-team-1',
      });

      expect(created.fallbackEnabled).toBe(true);
      expect(created.allowedFallbackFamilies).toEqual(['official-api']);
      expect(created.fallbackPolicyId).toBe('pol-team-1');
      expect((await callers.findById('payg-grant'))).toMatchObject({
        fallbackEnabled: true,
        allowedFallbackFamilies: ['official-api'],
        fallbackPolicyId: 'pol-team-1',
      });

      const rows = await auditRows();
      expect(rows[0]?.afterData).toMatchObject({
        fallbackEnabled: true,
        allowedFallbackFamilies: ['official-api'],
        fallbackPolicyId: 'pol-team-1',
      });
    });

    it('audits the grant flip with old and new values in before/after', async () => {
      await service.createCaller(ADMIN, { ...CREATE_BASE, callerId: 'payg-toggle' });
      const updated = await service.updateCaller(ADMIN, 'payg-toggle', {
        fallbackEnabled: true,
        allowedFallbackFamilies: ['official-api'],
        fallbackPolicyId: 'pol-team-1',
      });

      expect(updated.fallbackEnabled).toBe(true);
      const rows = await auditRows();
      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatchObject({ action: 'caller.update', callerId: 'payg-toggle' });
      expect(rows[1]?.beforeData).toMatchObject({
        fallbackEnabled: false,
        allowedFallbackFamilies: [],
        fallbackPolicyId: null,
      });
      expect(rows[1]?.afterData).toMatchObject({
        fallbackEnabled: true,
        allowedFallbackFamilies: ['official-api'],
        fallbackPolicyId: 'pol-team-1',
      });
    });

    it('clears the policy binding with explicit null and audits the transition（停用兜底清空）', async () => {
      await service.createCaller(ADMIN, {
        ...CREATE_BASE,
        callerId: 'payg-clear',
        fallbackEnabled: true,
        allowedFallbackFamilies: ['official-api'],
        fallbackPolicyId: 'pol-team-1',
      });
      const updated = await service.updateCaller(ADMIN, 'payg-clear', {
        fallbackEnabled: false,
        allowedFallbackFamilies: [],
        fallbackPolicyId: null,
      });

      expect(updated.fallbackPolicyId).toBeNull();
      expect(updated.allowedFallbackFamilies).toEqual([]);
      expect((await callers.findById('payg-clear'))).toMatchObject({
        fallbackEnabled: false,
        allowedFallbackFamilies: [],
        fallbackPolicyId: null,
      });

      const rows = await auditRows();
      expect(rows[1]?.beforeData).toMatchObject({
        fallbackEnabled: true,
        allowedFallbackFamilies: ['official-api'],
        fallbackPolicyId: 'pol-team-1',
      });
      expect(rows[1]?.afterData).toMatchObject({
        fallbackEnabled: false,
        allowedFallbackFamilies: [],
        fallbackPolicyId: null,
      });
    });
  });
});
