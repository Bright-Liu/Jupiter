/**
 * 初始平台迁移：在独立 schema seat_control 下创建 callers、caller_models、api_keys、admin_audit。
 *
 * 设计依据：openspec/changes/add-platform-foundation/design.md §2（数据模型与 schema 隔离）。
 * 所有对象都以显式 `schema` 限定，无论连接的 search_path 是什么，表只会落在 seat_control，
 * 保证绝不触碰 New API 在 public 中的表。
 *
 * 仅提供 up：本 change 不提供 down migration（design.md 回滚策略，保留审计与元数据）。
 */

const SCHEMA = 'seat_control';

/**
 * @param {import('node-pg-migrate').MigrationBuilder} pgm
 */
export async function up(pgm) {
  pgm.createSchema(SCHEMA, { ifNotExists: true });

  pgm.createTable(
    { schema: SCHEMA, name: 'callers' },
    {
      caller_id: {
        type: 'text',
        notNull: true,
        primaryKey: true,
        check: "caller_id ~ '^[a-z][a-z0-9-]{2,63}$'",
      },
      display_name: { type: 'text', notNull: true },
      owner: { type: 'text', notNull: true },
      status: {
        type: 'text',
        notNull: true,
        check: "status IN ('enabled', 'disabled')",
      },
      rpm_limit: {
        type: 'integer',
        notNull: true,
        check: 'rpm_limit > 0',
      },
      max_concurrency: {
        type: 'integer',
        notNull: true,
        check: 'max_concurrency > 0',
      },
      allowed_cidrs: { type: 'text[]', notNull: true, default: pgm.func("'{}'::text[]") },
      created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
      updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    }
  );

  pgm.createTable(
    { schema: SCHEMA, name: 'caller_models' },
    {
      caller_id: {
        type: 'text',
        notNull: true,
        references: { schema: SCHEMA, name: 'callers' },
        onDelete: 'CASCADE',
      },
      pattern: { type: 'text', notNull: true },
      created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    },
    {
      constraints: { primaryKey: ['caller_id', 'pattern'] },
    }
  );

  pgm.createTable(
    { schema: SCHEMA, name: 'api_keys' },
    {
      key_id: { type: 'uuid', notNull: true, primaryKey: true, default: pgm.func('gen_random_uuid()') },
      caller_id: {
        type: 'text',
        notNull: true,
        references: { schema: SCHEMA, name: 'callers' },
      },
      key_prefix: { type: 'text', notNull: true },
      key_hash: { type: 'char(64)', notNull: true },
      status: {
        type: 'text',
        notNull: true,
        default: 'active',
        check: "status IN ('active', 'revoked')",
      },
      expires_at: { type: 'timestamptz' },
      last_used_at: { type: 'timestamptz' },
      created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
      revoked_at: { type: 'timestamptz' },
    }
  );
  pgm.addConstraint(
    { schema: SCHEMA, name: 'api_keys' },
    'api_keys_key_hash_unique',
    { unique: ['key_hash'] }
  );
  pgm.createIndex(
    { schema: SCHEMA, name: 'api_keys' },
    ['caller_id', 'status'],
    { name: 'api_keys_caller_id_status_idx' }
  );

  pgm.createTable(
    { schema: SCHEMA, name: 'admin_audit' },
    {
      audit_id: { type: 'bigserial', notNull: true, primaryKey: true },
      actor: { type: 'text', notNull: true },
      actor_role: { type: 'text', notNull: true },
      action: { type: 'text', notNull: true },
      caller_id: { type: 'text' },
      key_id: { type: 'uuid' },
      correlation_id: { type: 'text' },
      source_ip: { type: 'text' },
      before_data: { type: 'jsonb' },
      after_data: { type: 'jsonb' },
      created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    }
  );

  // admin_audit 只追加：触发器拦截 UPDATE/DELETE，任何角色、任何连接都改不动审计行。
  pgm.createFunction(
    { schema: SCHEMA, name: 'forbid_admin_audit_mutation' },
    [],
    {
      returns: 'trigger',
      language: 'plpgsql',
      replace: true,
    },
    `BEGIN
       RAISE EXCEPTION 'admin_audit is append-only: % is forbidden', TG_OP;
     END;`
  );
  pgm.createTrigger(
    { schema: SCHEMA, name: 'admin_audit' },
    'admin_audit_no_update',
    {
      when: 'BEFORE',
      operation: ['UPDATE'],
      level: 'ROW',
      function: { schema: SCHEMA, name: 'forbid_admin_audit_mutation' },
    }
  );
  pgm.createTrigger(
    { schema: SCHEMA, name: 'admin_audit' },
    'admin_audit_no_delete',
    {
      when: 'BEFORE',
      operation: ['DELETE'],
      level: 'ROW',
      function: { schema: SCHEMA, name: 'forbid_admin_audit_mutation' },
    }
  );
}
