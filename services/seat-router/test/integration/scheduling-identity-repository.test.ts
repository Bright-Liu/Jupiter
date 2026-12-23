import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Pool } from 'pg';
import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import {
  IdentityRepository,
  type PoolIdentityCreateInput,
} from '../../src/scheduling/identity-repository.js';
import { PolicyRepository } from '../../src/scheduling/policy-repository.js';
import {
  createAdminClient,
  dropSeatControlSchema,
  integrationDatabaseUrl,
  truncateBusinessTables,
  type Client,
} from './support.js';

/**
 * pool_identities 的设计列集合（迁移 20261223000001）。
 * 测试断言库内列集合与它精确相等：未来多出一列（例如 credential_secret）即失败，
 * 这是「不存凭据明文」红线的结构性防线。
 */
const POOL_IDENTITY_COLUMNS = [
  'identity_id',
  'channel',
  'project_ref',
  'credential_ref',
  'allowed_models',
  'max_concurrency',
  'enabled',
  'tos_frozen',
  'cooldown_until',
  'quota_exhausted',
  'notes',
  'created_at',
  'updated_at',
] as const;

describe('scheduling-identity-repository (seat_control)', () => {
  let admin: Client;
  let pool: Pool;

  beforeAll(async () => {
    const databaseUrl = integrationDatabaseUrl();
    admin = await createAdminClient(databaseUrl);
    await dropSeatControlSchema(admin);
    await runMigrations({ databaseUrl });
    pool = await createDb({ databaseUrl });
  });

  beforeEach(async () => {
    await truncateBusinessTables(admin);
  });

  afterAll(async () => {
    await closeDb(pool);
    await admin.end();
  });

  describe('迁移与约束', () => {
    /** pool_identities 的最小合法插入，各非法用例在其上覆盖单个字段。 */
    async function insertIdentity(
      adminClient: Client,
      overrides: Partial<{
        identity_id: string;
        channel: string;
        project_ref: string;
        credential_ref: string;
        allowed_models: string[];
        max_concurrency: number;
      }> = {}
    ): Promise<void> {
      const values = {
        identity_id: 'agy-001',
        channel: 'channel2',
        project_ref: 'sample-ge-project',
        credential_ref: 'k8s:secret/jupiter/ge-credentials/agy-001',
        allowed_models: ['gemini-*'],
        max_concurrency: 3,
        ...overrides,
      };
      await adminClient.query(
        `INSERT INTO seat_control.pool_identities
           (identity_id, channel, project_ref, credential_ref, allowed_models, max_concurrency)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          values.identity_id,
          values.channel,
          values.project_ref,
          values.credential_ref,
          values.allowed_models,
          values.max_concurrency,
        ]
      );
    }

    it('creates pool_identities and scheduling_policy inside seat_control only', async () => {
      const seatTables = await admin.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'seat_control'`
      );
      const names = seatTables.rows.map((row) => row.table_name);
      expect(names).toContain('pool_identities');
      expect(names).toContain('scheduling_policy');

      // schema 隔离：两张新表绝不落进 public（New API 所在 schema）。
      const publicTables = await admin.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`
      );
      for (const row of publicTables.rows) {
        expect(row.table_name).not.toBe('pool_identities');
        expect(row.table_name).not.toBe('scheduling_policy');
      }
    });

    it('accepts a fully specified identity and applies the designed column defaults', async () => {
      await insertIdentity(admin);

      const rows = await admin.query<{
        identity_id: string;
        channel: string;
        project_ref: string;
        credential_ref: string;
        allowed_models: string[];
        max_concurrency: number;
        enabled: boolean;
        tos_frozen: boolean;
        cooldown_until: Date | null;
        quota_exhausted: boolean;
        notes: string | null;
      }>('SELECT * FROM seat_control.pool_identities');
      expect(rows.rows).toHaveLength(1);
      const row = rows.rows[0];
      expect(row?.identity_id).toBe('agy-001');
      expect(row?.channel).toBe('channel2');
      expect(row?.project_ref).toBe('sample-ge-project');
      expect(row?.credential_ref).toBe('k8s:secret/jupiter/ge-credentials/agy-001');
      expect(row?.allowed_models).toEqual(['gemini-*']);
      expect(row?.max_concurrency).toBe(3);
      // 默认值：管理启停打开，三个持久标记归零，notes 为空。
      expect(row?.enabled).toBe(true);
      expect(row?.tos_frozen).toBe(false);
      expect(row?.cooldown_until).toBeNull();
      expect(row?.quota_exhausted).toBe(false);
      expect(row?.notes).toBeNull();
    });

    it('rejects invalid identities with the CHECK constraint violation', async () => {
      // channel 白名单之外。
      await expect(insertIdentity(admin, { channel: 'channel3' })).rejects.toMatchObject({ code: '23514' });
      // 并发上限必须为正。
      await expect(insertIdentity(admin, { identity_id: 'agy-zero', max_concurrency: 0 })).rejects.toMatchObject({
        code: '23514',
      });
      // 空模型范围在库层即拒绝（cardinality 拦截；array_length 对空数组返回 NULL，CHECK 会放行）。
      await expect(insertIdentity(admin, { identity_id: 'agy-empty-models', allowed_models: [] })).rejects.toMatchObject(
        { code: '23514' }
      );
      // identity_id 必须匹配 KEY_COMPONENT_PATTERN 的库内子集模式。
      await expect(insertIdentity(admin, { identity_id: 'Bad_Id' })).rejects.toMatchObject({ code: '23514' });
      // credential_ref 超长（>256）拒绝：引用必须短小可枚举。
      await expect(
        insertIdentity(admin, { identity_id: 'agy-long-ref', credential_ref: 'x'.repeat(257) })
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('rejects a duplicate identity_id with the unique constraint violation', async () => {
      await insertIdentity(admin);
      await expect(insertIdentity(admin)).rejects.toMatchObject({ code: '23505' });
    });

    it('keeps the pool_identities column set closed with no credential plaintext columns', async () => {
      const columns = await admin.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'seat_control' AND table_name = 'pool_identities'`
      );
      const names = columns.rows.map((row) => row.column_name).sort();
      expect(names).toEqual([...POOL_IDENTITY_COLUMNS].sort());

      // 凭据红线：任何名字带 token/secret/password 的列都不允许出现，明文只能待在部署系统里。
      const plaintextLike = names.filter((name) => /token|secret|password/i.test(name));
      expect(plaintextLike).toEqual([]);
    });
  });

  describe('IdentityRepository', () => {
    let identities: IdentityRepository;

    beforeAll(() => {
      identities = new IdentityRepository(pool);
    });

    /** 最小合法 create 输入：可选字段全部省略，单字段用例在返回值上覆盖。 */
    function minimalInput(identityId: string): PoolIdentityCreateInput {
      return {
        identityId,
        channel: 'channel2',
        projectRef: 'sample-ge-project',
        credentialRef: `k8s:secret/jupiter/ge-credentials/${identityId}`,
        allowedModels: ['gemini-*'],
        maxConcurrency: 3,
      };
    }

    /** 全字段 create 输入：覆盖每个白名单字段与两个可空字段的非空形态。 */
    const FULL_INPUT: PoolIdentityCreateInput = {
      identityId: 'agy-full',
      channel: 'channel1',
      projectRef: 'sample-ge-project',
      credentialRef: 'k8s:secret/jupiter/ge-credentials/agy-full',
      allowedModels: ['gemini-2.5-pro', 'gemini-2.5-flash'],
      maxConcurrency: 5,
      enabled: false,
      tosFrozen: true,
      cooldownUntil: new Date('2026-12-25T08:00:00.000Z'),
      quotaExhausted: true,
      notes: 'primary seat',
    };

    it('creates an identity and reads it back with all fields', async () => {
      const created = await identities.create(FULL_INPUT);
      expect(created.identityId).toBe('agy-full');
      expect(created.channel).toBe('channel1');
      expect(created.projectRef).toBe('sample-ge-project');
      expect(created.credentialRef).toBe('k8s:secret/jupiter/ge-credentials/agy-full');
      expect(created.allowedModels).toEqual(['gemini-2.5-pro', 'gemini-2.5-flash']);
      expect(created.maxConcurrency).toBe(5);
      expect(created.enabled).toBe(false);
      expect(created.tosFrozen).toBe(true);
      expect(created.cooldownUntil).toEqual(FULL_INPUT.cooldownUntil);
      expect(created.quotaExhausted).toBe(true);
      expect(created.notes).toBe('primary seat');
      expect(created.createdAt).toBeInstanceOf(Date);
      expect(created.updatedAt).toBeInstanceOf(Date);

      const loaded = await identities.findById('agy-full');
      expect(loaded).toEqual(created);
    });

    it('applies the designed defaults when optional create fields are omitted', async () => {
      const created = await identities.create(minimalInput('agy-minimal'));
      // 默认值与库层一致：管理启停打开，三个持久标记归零，notes 为空。
      expect(created.enabled).toBe(true);
      expect(created.tosFrozen).toBe(false);
      expect(created.cooldownUntil).toBeNull();
      expect(created.quotaExhausted).toBe(false);
      expect(created.notes).toBeNull();
    });

    it('ignores unknown create input fields instead of persisting them', async () => {
      // create 的未知字段防线分两层：对象字面量多传键由 TS excess property check 在编译期拦截；
      // 运行期 INSERT 列清单固定，未知键到不了库，读取形态的字段集合保持封闭。
      const created = await identities.create({
        ...minimalInput('agy-unknown'),
        bogus: 'x',
      } as PoolIdentityCreateInput);
      expect(created.identityId).toBe('agy-unknown');
      const loaded = await identities.findById('agy-unknown');
      expect(Object.keys(loaded ?? {}).sort()).toEqual([
        'allowedModels',
        'channel',
        'cooldownUntil',
        'createdAt',
        'credentialRef',
        'enabled',
        'identityId',
        'maxConcurrency',
        'notes',
        'projectRef',
        'quotaExhausted',
        'tosFrozen',
        'updatedAt',
      ]);
    });

    it('rejects a duplicate identity_id with the unique constraint violation', async () => {
      await identities.create(minimalInput('agy-dup'));
      await expect(identities.create(minimalInput('agy-dup'))).rejects.toMatchObject({ code: '23505' });
    });

    it('lists identities ordered by identity_id', async () => {
      await identities.create(minimalInput('agy-zulu'));
      await identities.create(minimalInput('agy-alpha'));
      await identities.create(minimalInput('agy-mike'));
      const listed = await identities.list();
      expect(listed.map((row) => row.identityId)).toEqual(['agy-alpha', 'agy-mike', 'agy-zulu']);
    });

    it('updates only whitelisted fields and keeps identity_id, channel and created_at immutable', async () => {
      const created = await identities.create(FULL_INPUT);
      const updated = await identities.update('agy-full', {
        projectRef: 'sample-ge-project-2',
        maxConcurrency: 8,
        enabled: true,
        cooldownUntil: null,
        notes: 'rotated',
      });

      expect(updated).not.toBeNull();
      // 白名单字段已按 patch 改写（cooldownUntil 从非空改回 null 一并覆盖）。
      expect(updated?.projectRef).toBe('sample-ge-project-2');
      expect(updated?.maxConcurrency).toBe(8);
      expect(updated?.enabled).toBe(true);
      expect(updated?.cooldownUntil).toBeNull();
      expect(updated?.notes).toBe('rotated');
      // 白名单之外的键不可变：identity_id 与 channel 不在映射里，SQL 根本生成不了它们的赋值。
      expect(updated?.identityId).toBe(created.identityId);
      expect(updated?.channel).toBe(created.channel);
      // 未出现在 patch 里的白名单字段保持原值。
      expect(updated?.credentialRef).toBe(created.credentialRef);
      expect(updated?.allowedModels).toEqual(created.allowedModels);
      expect(updated?.tosFrozen).toBe(created.tosFrozen);
      expect(updated?.quotaExhausted).toBe(created.quotaExhausted);
      // INSERT 与 UPDATE 两个事务的 now() 可能落在同一毫秒（pg 把微秒截断到毫秒），用 >= 断言刷新；
      // created_at 必须逐毫秒相等。
      expect(updated?.updatedAt.getTime()).toBeGreaterThanOrEqual(created.updatedAt.getTime());
      expect(updated?.createdAt.getTime()).toBe(created.createdAt.getTime());

      const reloaded = await identities.findById('agy-full');
      expect(reloaded).toEqual(updated);
    });

    it('rejects update patches that are empty or contain non-whitelisted fields', async () => {
      await identities.create(minimalInput('agy-guard'));
      await expect(identities.update('agy-guard', {} as Record<string, never>)).rejects.toThrow(/whitelisted/i);
      await expect(
        identities.update('agy-guard', { identityId: 'hijack' } as unknown as Record<string, never>)
      ).rejects.toThrow(/whitelisted/i);
      await expect(
        identities.update('agy-guard', { channel: 'channel1' } as unknown as Record<string, never>)
      ).rejects.toThrow(/whitelisted/i);
      // JSON.parse 产出的对象把 '__proto__' 落成自有属性：靠 Object.hasOwn 判自有键才能拦下，
      // 普通索引访问会命中 Object.prototype 的访问器而漏判。
      const protoPatch = JSON.parse('{"__proto__": {"bogus": true}}') as Record<string, never>;
      await expect(identities.update('agy-guard', protoPatch)).rejects.toThrow(/whitelisted/i);
    });

    it('returns null when updating or reading a missing identity', async () => {
      expect(await identities.findById('agy-missing')).toBeNull();
      expect(await identities.update('agy-missing', { notes: 'x' })).toBeNull();
    });
  });

  describe('PolicyRepository', () => {
    let policies: PolicyRepository;

    beforeAll(() => {
      policies = new PolicyRepository(pool);
    });

    /** 非敏感样例策略数据（简报指定）：纯限流参数，不含任何凭据字段。 */
    const SAMPLE_POLICY = { rateLimitWindowMs: 600_000, rateLimitThreshold: 2 };

    it('returns null when the global policy has never been written', async () => {
      expect(await policies.get()).toBeNull();
    });

    it('round-trips a put policy through get', async () => {
      const put = await policies.put(SAMPLE_POLICY, 'admin-1');
      // 首次 put 走库层 version 默认值 1。
      expect(put.version).toBe(1);
      expect(put.policyData).toEqual(SAMPLE_POLICY);
      expect(put.updatedBy).toBe('admin-1');
      expect(put.updatedAt).toBeInstanceOf(Date);

      const loaded = await policies.get();
      expect(loaded).toEqual(put);
    });

    it('bumps version to 2 and overwrites data on the second put', async () => {
      await policies.put(SAMPLE_POLICY, 'admin-1');
      const overwritten = { rateLimitWindowMs: 300_000, rateLimitThreshold: 5 };
      const second = await policies.put(overwritten, 'admin-2');
      expect(second.version).toBe(2);
      expect(second.policyData).toEqual(overwritten);
      expect(second.updatedBy).toBe('admin-2');

      const loaded = await policies.get();
      expect(loaded).toEqual(second);
    });

    it('records updatedBy of the latest writer', async () => {
      await policies.put(SAMPLE_POLICY, 'ops-a');
      await policies.put(SAMPLE_POLICY, 'ops-b');
      expect((await policies.get())?.updatedBy).toBe('ops-b');
    });
  });
});
