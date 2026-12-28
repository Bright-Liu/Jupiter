/**
 * 调度事件索引迁移（harden-dispatch-state-machine D6 / tasks.md 9.1）：为
 * seat_control.scheduling_events 补两个复合索引，支撑管理面事件列表的过滤分页查询。
 *
 * - idx_scheduling_events_identity_event ON (identity_id, event_id)：
 *   按身份过滤 + 按事件序分页（SchedulingEventRepository.list 的 identity_id 过滤 +
 *   ORDER BY event_id）。
 * - idx_scheduling_events_kind_event ON (kind, event_id)：按类型过滤 + 按事件序分页。
 *
 * 仅新增索引：不改列、不回填、不删数据，事件表只追加语义不变。
 * 两个索引都 ifNotExists: true，重复 apply 幂等；沿用仓内迁移只提供 up 的惯例，
 * 不写 down（回滚保留索引与元数据）。
 *
 * 当前表未上生产、数据量小，用普通 CREATE INDEX（迁移事务内）即可；若 apply 时现场
 * 已有可观数据，改用 node-pg-migrate 的 noTransaction 模式 + CREATE INDEX CONCURRENTLY
 * （该判断与执行记录留在实施任务里，见 tasks.md 9.1）。
 */

const SCHEMA = 'seat_control';

/**
 * @param {import('node-pg-migrate').MigrationBuilder} pgm
 */
export async function up(pgm) {
  pgm.createIndex(
    { schema: SCHEMA, name: 'scheduling_events' },
    ['identity_id', 'event_id'],
    { ifNotExists: true, name: 'idx_scheduling_events_identity_event' }
  );
  pgm.createIndex(
    { schema: SCHEMA, name: 'scheduling_events' },
    ['kind', 'event_id'],
    { ifNotExists: true, name: 'idx_scheduling_events_kind_event' }
  );
}
