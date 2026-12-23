/**
 * 调度身份与策略表迁移：在 seat_control 下创建 pool_identities 与 scheduling_policy。
 *
 * 设计依据：openspec/changes/add-seat-pool-scheduling（坐席池化与调度，tasks.md 1.1 存储层）。
 * 所有对象以显式 `schema: 'seat_control'` 限定，与 20261222000000_init_platform_schema 一致，
 * 无论连接的 search_path 是什么，表只会落在 seat_control，绝不触碰 New API 在 public 中的表。
 * 仅提供 up：本 change 不提供 down migration（回滚保留数据与元数据）。
 *
 * pool_identities（池化坐席身份）：
 * - identity_id 的库内模式 `^[a-z0-9][a-z0-9._-]{2,63}$` 是 shared/contracts
 *   KEY_COMPONENT_PATTERN（/^[A-Za-z0-9._-]{1,64}$/）的子集：字符集相同、进一步收紧为
 *   小写首字符且总长 3-64，保证任何库内 identity_id 都能安全拼接进 Redis 会话键段。
 * - credential_ref 只存部署系统（K8s Secret / 卷挂载）可解析的引用，绝不存凭据明文。
 *   这是平台凭据红线：表注释写明，测试以「列集合封闭」断言锁定（多一列即失败）。
 * - enabled 是管理启停开关，独立于七态状态机；tos_frozen / cooldown_until /
 *   quota_exhausted 是持久标记，供应用层按 contracts identityStateSchema 推导七态。
 *
 * scheduling_policy（单行全局调度策略）：
 * - policy_key CHECK 固定为 'global'，一期只有一个全局策略行。
 * - policy_data 用 jsonb 且不做库层形状预设：策略字段的结构校验归应用层 zod
 *   （策略字段语义 blocked-on-E3/E8），库层过早预设会锁死应用层演进。
 */

const SCHEMA = 'seat_control';

/**
 * @param {import('node-pg-migrate').MigrationBuilder} pgm
 */
export async function up(pgm) {
  pgm.createTable(
    { schema: SCHEMA, name: 'pool_identities' },
    {
      identity_id: {
        type: 'text',
        notNull: true,
        primaryKey: true,
        check: "identity_id ~ '^[a-z0-9][a-z0-9._-]{2,63}$'",
      },
      channel: {
        type: 'text',
        notNull: true,
        check: "channel IN ('channel1', 'channel2')",
      },
      project_ref: { type: 'text', notNull: true },
      credential_ref: {
        type: 'text',
        notNull: true,
        check: 'char_length(credential_ref) <= 256',
      },
      allowed_models: {
        type: 'text[]',
        notNull: true,
        // 用 cardinality 而非 array_length：array_length('{}'::text[], 1) 返回 NULL，
        // 而 CHECK 对 NULL（UNKNOWN）放行，空数组会漏过约束（已在库 16 上验证）。
        // cardinality('{}'::text[]) = 0，才能做到「空模型范围在库层即拒绝」的设计意图。
        check: 'cardinality(allowed_models) >= 1',
      },
      max_concurrency: {
        type: 'integer',
        notNull: true,
        check: 'max_concurrency > 0',
      },
      enabled: { type: 'boolean', notNull: true, default: true },
      tos_frozen: { type: 'boolean', notNull: true, default: false },
      cooldown_until: { type: 'timestamptz' },
      quota_exhausted: { type: 'boolean', notNull: true, default: false },
      notes: { type: 'text' },
      created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
      updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    },
    {
      comments: {
        table:
          '池化坐席身份。credential_ref 只存部署系统可解析的卷/密钥引用，绝不存凭据明文。',
      },
    }
  );

  pgm.createTable(
    { schema: SCHEMA, name: 'scheduling_policy' },
    {
      policy_key: {
        type: 'text',
        notNull: true,
        primaryKey: true,
        check: "policy_key = 'global'",
      },
      policy_data: { type: 'jsonb', notNull: true },
      version: { type: 'integer', notNull: true, default: 1 },
      updated_by: { type: 'text', notNull: true },
      updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    },
    {
      comments: {
        table:
          "单行全局调度策略（policy_key 固定为 'global'）。policy_data 结构校验归应用层 zod，库层不做形状预设。",
      },
    }
  );
}
