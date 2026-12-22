/**
 * 初始台账迁移：在独立 schema seat_ledger 下创建 attempts、identity_usage_daily、
 * identity_usage_weekly、usage_snapshots、reconciliation_reports 五张表。
 *
 * 设计依据：openspec/changes/add-seat-ledger/design.md D1（存储与迁移）。
 * 所有对象都以显式 `schema` 限定，无论连接的 search_path 是什么，表只会落在 seat_ledger，
 * 绝不触碰 seat_control（seat-router 平台表）与 New API 在 public 中的表。
 * 列清单与 add-seat-ledger 变更简报 Interfaces 节逐列对齐，不增删列。
 *
 * 仅提供 up：本 change 不提供 down migration（沿用 foundation 的回滚策略，保留台账数据）。
 */

const SCHEMA = 'seat_ledger';

/**
 * identity_usage_daily 与 identity_usage_weekly 共享同一组列，仅 ledger_kind 的
 * CHECK 不同（daily 表允许 daily/functional 两种账种，weekly 表只允许 weekly）。
 *
 * @param {import('node-pg-migrate').MigrationBuilder} pgm
 * @param {string} table 表名
 * @param {string} kindCheck ledger_kind 的 CHECK 条件
 */
function createUsageTable(pgm, table, kindCheck) {
  pgm.createTable(
    { schema: SCHEMA, name: table },
    {
      identity_id: { type: 'text', notNull: true },
      ledger_kind: { type: 'text', notNull: true, check: kindCheck },
      window_start: { type: 'timestamptz', notNull: true },
      model: { type: 'text', notNull: true },
      // 计数列：调用次数、成功、失败、查询次数（通道一按次计量）与 429/403 次数
      attempts_count: { type: 'integer', notNull: true, default: 0 },
      success_count: { type: 'integer', notNull: true, default: 0 },
      failed_count: { type: 'integer', notNull: true, default: 0 },
      query_count: { type: 'integer', notNull: true, default: 0 },
      status_429_count: { type: 'integer', notNull: true, default: 0 },
      status_403_count: { type: 'integer', notNull: true, default: 0 },
      // token 列：通道二专用；通道一聚合保持 0
      prompt_tokens: { type: 'bigint', notNull: true, default: 0 },
      candidates_tokens: { type: 'bigint', notNull: true, default: 0 },
      thoughts_tokens: { type: 'bigint', notNull: true, default: 0 },
      cached_tokens: { type: 'bigint', notNull: true, default: 0 },
      total_tokens: { type: 'bigint', notNull: true, default: 0 },
      last_used_at: { type: 'timestamptz' },
      updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    },
    {
      constraints: {
        primaryKey: ['identity_id', 'ledger_kind', 'window_start', 'model'],
      },
    }
  );
}

/**
 * @param {import('node-pg-migrate').MigrationBuilder} pgm
 */
export async function up(pgm) {
  pgm.createSchema(SCHEMA, { ifNotExists: true });

  // attempts：一次上游尝试一行。attempt_id 全局唯一，(correlation_id, attempt_no) 标识
  // 同一请求内的第 N 次尝试；不含提示词、令牌与员工计费金额（design.md D5）。
  pgm.createTable(
    { schema: SCHEMA, name: 'attempts' },
    {
      attempt_id: { type: 'text', notNull: true, primaryKey: true },
      correlation_id: { type: 'text', notNull: true },
      new_api_request_id: { type: 'text' },
      caller_id: { type: 'text', notNull: true },
      model: { type: 'text', notNull: true },
      channel: {
        type: 'text',
        notNull: true,
        check: "channel IN ('channel1', 'channel2')",
      },
      identity_id: { type: 'text', notNull: true },
      scope: { type: 'text', notNull: true },
      pod: { type: 'text' },
      slot: { type: 'integer' },
      internal_session_id: { type: 'text', notNull: true },
      status: {
        type: 'text',
        notNull: true,
        default: 'started',
        check: "status IN ('started', 'success', 'failed')",
      },
      error_class: { type: 'text' },
      switched_identity: { type: 'boolean', notNull: true, default: false },
      attempt_no: { type: 'integer', notNull: true, check: 'attempt_no > 0' },
      first_chunk_ms: { type: 'integer' },
      total_ms: { type: 'integer' },
      // 通道一一次尝试恰好一次工具查询；NULL 表示通道二或尚未发生
      query_count: { type: 'integer', check: 'query_count = 1' },
      prompt_tokens: { type: 'bigint' },
      candidates_tokens: { type: 'bigint' },
      thoughts_tokens: { type: 'bigint' },
      cached_tokens: { type: 'bigint' },
      total_tokens: { type: 'bigint' },
      quotatype: { type: 'text' },
      received_at: { type: 'timestamptz', notNull: true },
      started_at: { type: 'timestamptz' },
      finished_at: { type: 'timestamptz' },
      window_reset_at: { type: 'timestamptz' },
      created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    },
    {
      constraints: {
        unique: ['correlation_id', 'attempt_no'],
      },
    }
  );
  pgm.createIndex(
    { schema: SCHEMA, name: 'attempts' },
    ['caller_id', 'finished_at'],
    { name: 'attempts_caller_id_finished_at_idx' }
  );
  pgm.createIndex(
    { schema: SCHEMA, name: 'attempts' },
    ['identity_id', 'finished_at'],
    { name: 'attempts_identity_id_finished_at_idx' }
  );
  pgm.createIndex(
    { schema: SCHEMA, name: 'attempts' },
    ['model', 'finished_at'],
    { name: 'attempts_model_finished_at_idx' }
  );
  // 悬挂尝试扫描：只扫尚未结束的行（spec「有开始无结束」场景）
  pgm.createIndex(
    { schema: SCHEMA, name: 'attempts' },
    ['status'],
    { name: 'attempts_started_idx', where: "status = 'started'" }
  );

  createUsageTable(pgm, 'identity_usage_daily', "ledger_kind IN ('daily', 'functional')");
  createUsageTable(pgm, 'identity_usage_weekly', "ledger_kind = 'weekly'");

  // usage_snapshots：官方 /usage 原始快照。payload 保存官方原始结构，
  // reset_time 官方给不出时为 NULL（CD 兜底情形），不做任何推算改写。
  pgm.createTable(
    { schema: SCHEMA, name: 'usage_snapshots' },
    {
      snapshot_id: {
        type: 'uuid',
        notNull: true,
        primaryKey: true,
        default: pgm.func('gen_random_uuid()'),
      },
      identity_id: { type: 'text', notNull: true },
      scope: { type: 'text', notNull: true },
      ledger_kind: {
        type: 'text',
        notNull: true,
        check: "ledger_kind IN ('daily', 'weekly', 'functional')",
      },
      // 官方返回的原始桶类型，不做归一化
      bucket_type: { type: 'text', notNull: true },
      window_start: { type: 'timestamptz' },
      reset_time: { type: 'timestamptz' },
      used_queries: { type: 'bigint' },
      used_tokens: { type: 'bigint' },
      payload: { type: 'jsonb', notNull: true },
      collected_at: { type: 'timestamptz', notNull: true },
      created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    }
  );
  pgm.addConstraint(
    { schema: SCHEMA, name: 'usage_snapshots' },
    'usage_snapshots_identity_kind_collected_unique',
    { unique: ['identity_id', 'ledger_kind', 'collected_at'] }
  );

  // reconciliation_reports：对账报告。quota_diff 对比坐席额度，aggregate_check
  // 在拿不到共同请求标识时只按时间窗/通道/模型比较总量（design.md D4）。
  pgm.createTable(
    { schema: SCHEMA, name: 'reconciliation_reports' },
    {
      report_id: {
        type: 'uuid',
        notNull: true,
        primaryKey: true,
        default: pgm.func('gen_random_uuid()'),
      },
      report_type: {
        type: 'text',
        notNull: true,
        check: "report_type IN ('quota_diff', 'aggregate_check')",
      },
      identity_id: { type: 'text' },
      ledger_kind: { type: 'text' },
      channel: { type: 'text' },
      model: { type: 'text' },
      window_start: { type: 'timestamptz', notNull: true },
      window_end: { type: 'timestamptz', notNull: true },
      platform_value: { type: 'bigint' },
      official_value: { type: 'bigint' },
      diff_value: { type: 'bigint' },
      threshold_pct: { type: 'numeric', notNull: true, default: 5 },
      platform_requests: { type: 'bigint' },
      official_requests: { type: 'bigint' },
      platform_successes: { type: 'bigint' },
      official_successes: { type: 'bigint' },
      status: {
        type: 'text',
        notNull: true,
        check: "status IN ('flagged', 'ok', 'aggregate_only')",
      },
      note: { type: 'text' },
      created_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    }
  );
  pgm.createIndex(
    { schema: SCHEMA, name: 'reconciliation_reports' },
    ['window_start', 'channel', 'model'],
    { name: 'reconciliation_reports_window_idx' }
  );
}
