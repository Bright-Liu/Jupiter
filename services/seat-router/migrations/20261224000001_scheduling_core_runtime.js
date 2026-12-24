/**
 * 调度运行时核心表迁移：在 seat_control 下创建 scheduling_events、scheduling_breakers、
 * scheduling_identity_faults 与 scheduling_model_blocks。
 *
 * 设计依据：openspec/changes/add-seat-pool-scheduling（坐席池化与调度，tasks.md 2.1/3.3
 * 的公共底座：事件流与熔断持久化）。所有对象以显式 `schema: 'seat_control'` 限定，
 * 与 20261222000000_init_platform_schema 一致，无论连接的 search_path 是什么，
 * 表只会落在 seat_control，绝不触碰 New API 在 public 中的表。
 * 仅提供 up：本 change 不提供 down migration（回滚保留数据与元数据）。
 *
 * scheduling_events（调度事件流，tasks.md 3.3 审计与 2.1/2.2 的过程留痕）：
 * - event_id 用 bigserial：事件只追加不更新，量级远超 int 预算时不再改类型。
 * - ts 默认 now()，由库层统一时钟；identity_id / caller_id 可空，集群级事件没有归属方。
 * - before_state / after_state 存七态状态机的状态名（文本），前后状态对是熔断审计断言的依据。
 * - details 用 jsonb 且不做库层形状预设：各 kind 的结构校验归应用层 zod，库层过早预设会
 *   锁死事件形状演进。事件与审计字段只放引用与状态名，绝不放凭据正文（平台凭据红线）。
 *
 * scheduling_breakers（熔断器状态，tasks.md 3.3）：
 * - scope 是熔断范围键（如 caller:{id} / channel:{name} / pool），一期一个文本键，
 *   形状归应用层，库层不做预设。
 * - active 非空无默认：熔断与恢复都是显式动作，不允许「默认状态」落库，防止隐式开闸。
 *
 * scheduling_identity_faults（身份故障计数，tasks.md 3.3 熔断的计数来源）：
 * - 主键 (identity_id, fault_class)：同一身份的同类故障累计一行，confirm_count 递增。
 * - first_at / last_at 分别记首末故障时间；until 是该故障类的熔断到期时间，可空
 *   （未熔断时无到期）。
 *
 * scheduling_model_blocks（身份-模型封锁，tasks.md 2.2 候选过滤的持久依据）：
 * - 主键 (identity_id, model)：同一身份对同一模型至多一条封锁行，until 到期即解除。
 * - 三张熔断侧表都不建外键：身份下线走 enabled=false 不物理删除，且事件/熔断行
 *   必须能在身份行之后继续存在（审计留痕），外键反而会把删除顺序变成约束。
 */

const SCHEMA = 'seat_control';

/**
 * @param {import('node-pg-migrate').MigrationBuilder} pgm
 */
export async function up(pgm) {
  pgm.createTable(
    { schema: SCHEMA, name: 'scheduling_events' },
    {
      event_id: { type: 'bigserial', primaryKey: true },
      ts: { type: 'timestamptz', notNull: true, default: pgm.func('now()') },
      identity_id: { type: 'text' },
      caller_id: { type: 'text' },
      kind: { type: 'text', notNull: true },
      reason: { type: 'text' },
      correlation_id: { type: 'text' },
      actor: { type: 'text' },
      source_ip: { type: 'text' },
      before_state: { type: 'text' },
      after_state: { type: 'text' },
      details: { type: 'jsonb', notNull: true, default: pgm.func("'{}'::jsonb") },
    },
    {
      comments: {
        table:
          '调度事件流（只追加）。事件与审计字段只放状态名与引用，绝不放凭据正文；details 形状校验归应用层 zod。',
      },
    }
  );

  pgm.createTable(
    { schema: SCHEMA, name: 'scheduling_breakers' },
    {
      scope: { type: 'text', notNull: true, primaryKey: true },
      active: { type: 'boolean', notNull: true },
      reason_class: { type: 'text' },
      frozen_at: { type: 'timestamptz' },
      restored_at: { type: 'timestamptz' },
      restored_by: { type: 'text' },
    },
    {
      comments: {
        table: '熔断器状态（scope 一行）。active 非空无默认：熔断与恢复都是显式动作，不允许隐式开闸。',
      },
    }
  );

  pgm.createTable(
    { schema: SCHEMA, name: 'scheduling_identity_faults' },
    {
      identity_id: { type: 'text', notNull: true },
      fault_class: { type: 'text', notNull: true },
      first_at: { type: 'timestamptz', notNull: true },
      confirm_count: { type: 'integer', notNull: true },
      last_at: { type: 'timestamptz', notNull: true },
      until: { type: 'timestamptz' },
    },
    {
      constraints: { primaryKey: ['identity_id', 'fault_class'] },
      comments: {
        table: '身份故障计数，同身份同类故障累计一行（confirm_count 递增），until 为该故障类的熔断到期时间。',
      },
    }
  );

  pgm.createTable(
    { schema: SCHEMA, name: 'scheduling_model_blocks' },
    {
      identity_id: { type: 'text', notNull: true },
      model: { type: 'text', notNull: true },
      until: { type: 'timestamptz' },
    },
    {
      constraints: { primaryKey: ['identity_id', 'model'] },
      comments: {
        table: '身份-模型封锁（until 到期即解除），是候选过滤排除被封锁身份-模型组合的持久依据。',
      },
    }
  );
}
