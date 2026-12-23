import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type Pool } from 'pg';
import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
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
      // 空模型范围在库层即拒绝（array_length('{}', 1) 为 NULL，CHECK 不通过）。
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
});
