/**
 * 人工容量管控运行时表迁移：在 seat_control 下创建 capacity_config 与 capacity_drains。
 *
 * 设计依据：openspec/changes/add-capacity-control（人工容量管控，Task 1 存储层：
 * 全局容量配置单行 + 排空任务留痕）。所有对象以显式 `schema: 'seat_control'` 限定，
 * 与 20261222000000_init_platform_schema 一致，无论连接的 search_path 是什么，
 * 表只会落在 seat_control，绝不触碰 New API 在 public 中的表。
 * 仅提供 up：本 change 不提供 down migration（回滚保留数据与元数据）。
 *
 * capacity_config（全局容量配置，config_key 固定 'global' 的单行表）：
 * - mode 取 'off' / 'manual' / 'auto'：auto 的步长/冷却/评估间隔各列是初始阈值，
 *   待 E4/E7 校准，当前仅 manual 建议展示消费（表注释同样注明）。
 * - 各上限列 CHECK >= 0，max_identity_turnover_percent 限定 0-100（占 active_target 百分比/小时）。
 * - daily_pool 用 jsonb 且默认 'null'::jsonb：E8 校准前无日池需求值，以 JSON null 表达
 *   「未设置」，库层不做形状预设，结构校验归应用层 zod。
 * - version 由仓库层 upsert 在冲突时自增（库层默认 1），不做应用层读-改-写。
 *
 * capacity_drains（排空任务，审计留痕）：
 * - drain_id 用 bigserial：任务行只创建与终结，量级远超 int 预算时不再改类型。
 * - status 取 'draining' / 'completed' / 'timeout'，默认 'draining'；终结由仓库层
 *   带 status='draining' 条件的 UPDATE 写入，并发下仅一方生效。
 * - deadline_at / finished_at 可空：未设截止时间的排空与尚未终结的任务各为 NULL。
 * - 不建外键：排空目标（身份/pod）不引用任何表，行必须能在目标消失后继续存在
 *   （审计留痕），与 scheduling 侧三表同口径。
 */

const SCHEMA = 'seat_control';

/**
 * @param {import('node-pg-migrate').MigrationBuilder} pgm
 */
export async function up(pgm) {
  pgm.createTable(
    { schema: SCHEMA, name: 'capacity_config' },
    {
      config_key: { type: 'text', notNull: true, primaryKey: true, check: "config_key = 'global'" },
      mode: {
        type: 'text',
        notNull: true,
        default: 'off',
        check: "mode IN ('off', 'manual', 'auto')",
      },
      active_target: { type: 'integer', notNull: true, default: 0, check: 'active_target >= 0' },
      max_total_slots: { type: 'integer', notNull: true, default: 0, check: 'max_total_slots >= 0' },
      max_active_identities: {
        type: 'integer',
        notNull: true,
        default: 0,
        check: 'max_active_identities >= 0',
      },
      max_new_logins_per_hour: {
        type: 'integer',
        notNull: true,
        default: 0,
        check: 'max_new_logins_per_hour >= 0',
      },
      max_identity_turnover_percent: {
        type: 'integer',
        notNull: true,
        default: 0,
        check: 'max_identity_turnover_percent BETWEEN 0 AND 100',
      },
      scale_up_step_max: { type: 'integer', notNull: true, default: 4 },
      scale_down_step_max: { type: 'integer', notNull: true, default: 2 },
      scale_up_cooldown_ms: { type: 'bigint', notNull: true, default: 300000 },
      scale_down_cooldown_ms: { type: 'bigint', notNull: true, default: 1800000 },
      evaluation_interval_ms: { type: 'bigint', notNull: true, default: 60000 },
      daily_pool: { type: 'jsonb', notNull: true, default: pgm.func("'null'::jsonb") },
      version: { type: 'integer', notNull: true, default: 1 },
      updated_by: { type: 'text', notNull: true },
      updated_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
    },
    {
      comments: {
        table:
          '全局容量配置（config_key 固定 global 的单行表，version 冲突自增）。' +
          '步长/冷却/评估间隔为 auto 初始阈值，待 E4/E7 校准，当前仅 manual 建议展示消费；' +
          'daily_pool 的形状校验归应用层 zod。',
      },
    }
  );

  pgm.createTable(
    { schema: SCHEMA, name: 'capacity_drains' },
    {
      drain_id: { type: 'bigserial', primaryKey: true },
      scope: { type: 'text', notNull: true, check: "scope IN ('identity', 'pod')" },
      target_id: { type: 'text', notNull: true },
      reason: { type: 'text', notNull: true },
      requested_by: { type: 'text', notNull: true },
      requested_at: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
      deadline_at: { type: 'timestamptz' },
      finished_at: { type: 'timestamptz' },
      status: {
        type: 'text',
        notNull: true,
        default: 'draining',
        check: "status IN ('draining', 'completed', 'timeout')",
      },
    },
    {
      comments: {
        table:
          '排空任务留痕（审计口径，不建外键）。status 终结走 status=draining 条件 UPDATE，并发下仅一方生效。',
      },
    }
  );
}
