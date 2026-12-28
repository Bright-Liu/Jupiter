/**
 * 排空取消与活跃去重迁移（openspec/changes/complete-capacity-runtime tasks 2.1，design D3.1）。
 *
 * 三步（顺序不可换）：
 * 1. 扩 capacity_drains.status 的 CHECK：允许值从 draining/completed/timeout 扩为
 *    再加 cancelled（管理员取消等待中的排空，落可审计终态）。列内联 CHECK 的约束名
 *    按 node-pg-migrate/PG 惯例为 capacity_drains_status_check，但为对真机 \d 核对出的
 *    实际名不敏感，这里动态 DROP status 列上的全部 CHECK 后按确定名重建（DO 块内查
 *    pg_constraint）。
 * 2. 建唯一索引前确定性清理存量重复 active 行：partial unique index 只允许每
 *    (scope, target_id) 一条 draining，历史重复会让建索引直接失败；保留 drain_id 最小者，
 *    其余更新为 cancelled 并补 finished_at = now()（先扩 CHECK 再做此更新，否则
 *    cancelled 会被旧 CHECK 拒绝）。清理只触碰 draining 行，已终结行原样保留。
 * 3. 建 partial unique index capacity_drains_active_target_uidx ON (scope, target_id)
 *    WHERE status = 'draining'：并发双提交的服务预检之外的数据库兜底。
 *
 * 仅提供 up：本仓约定不写 down migration（回滚靠代码回退；cancelled 行对旧代码无害——
 * 旧 finish 的 status='draining' 守卫不会误终结 cancelled，旧 DTO/枚举在 TS 层之外无强制）。
 */

const SCHEMA = 'seat_control';

/**
 * @param {import('node-pg-migrate').MigrationBuilder} pgm
 */
export async function up(pgm) {
  // 1. 扩 status CHECK：动态删掉 status 列上的既有 CHECK（约束名按实际名核对，不猜名），
  //    再按惯例名重建四值 CHECK。
  pgm.sql(`
    DO $$
    DECLARE existing_check text;
    BEGIN
      FOR existing_check IN
        SELECT c.conname
        FROM pg_constraint c
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
        WHERE c.conrelid = '${SCHEMA}.capacity_drains'::regclass
          AND c.contype = 'c'
          AND a.attname = 'status'
      LOOP
        EXECUTE format('ALTER TABLE ${SCHEMA}.capacity_drains DROP CONSTRAINT %I', existing_check);
      END LOOP;
    END $$;
  `);
  pgm.addConstraint(
    { schema: SCHEMA, name: 'capacity_drains' },
    'capacity_drains_status_check',
    { check: "status IN ('draining', 'completed', 'timeout', 'cancelled')" }
  );

  // 2. 存量重复 active 去重：同 (scope, target_id) 多条 draining 时保留最小 drain_id，
  //    其余转 cancelled 并补 finished_at（审计留痕不物理删除）。
  pgm.sql(`
    UPDATE ${SCHEMA}.capacity_drains AS drain
    SET status = 'cancelled',
        finished_at = now()
    WHERE drain.status = 'draining'
      AND drain.drain_id <> (
        SELECT MIN(duplicate.drain_id)
        FROM ${SCHEMA}.capacity_drains AS duplicate
        WHERE duplicate.scope = drain.scope
          AND duplicate.target_id = drain.target_id
          AND duplicate.status = 'draining'
      );
  `);

  // 3. 活跃排空唯一索引：服务预检（findActiveByTarget）之外的强保证。
  pgm.createIndex(
    { schema: SCHEMA, name: 'capacity_drains' },
    ['scope', 'target_id'],
    {
      name: 'capacity_drains_active_target_uidx',
      unique: true,
      where: "status = 'draining'",
    }
  );
}
