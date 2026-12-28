/**
 * 台账硬化迁移（complete-ledger-pipeline tasks 3.5 / design.md D11，#42）。
 *
 * 只动索引，不动表结构与数据：
 * 1. attempts(received_at DESC, attempt_id ASC) 复合索引：attempts 列表路由按
 *    `ORDER BY received_at DESC, attempt_id ASC LIMIT/OFFSET` 分页（tasks 3.4
 *    之后所有列表查询恒带时间窗），此前没有以 received_at 打头的索引，深分页
 *    会退化成全表排序；
 * 2. 遗留 attempts_started_idx（单列 status 的部分索引）扩展为 received_at 上的
 *    部分索引：悬挂扫描（scanHungAttempts）固定 `WHERE status='started' AND
 *    received_at < ... ORDER BY received_at ASC`，部分索引内 status 全部同值，
 *    改以 received_at 打头后过滤与排序都走索引。同迁移内 DROP+CREATE，
 *    不扩其他 scope。
 *
 * 时间戳晚于 20261222120000（init_ledger_schema），apply 顺序在初始迁移之后。
 * 全部 IF NOT EXISTS / IF EXISTS：迁移记账 + 幂等片段双保险，重复执行不报错。
 * 真机 `npm run migrate` 与 `\d seat_ledger.attempts` 核对 DEFERRED-九江
 * （tasks 3.5 / 5.6）。
 *
 * 仅提供 up：沿用 init_ledger_schema 的回滚策略（索引向后兼容，不回滚迁移）。
 */

const SCHEMA = 'seat_ledger';

/**
 * @param {import('node-pg-migrate').MigrationBuilder} pgm
 */
export async function up(pgm) {
  // attempts 列表分页排序索引（received_at DESC 打头，attempt_id ASC 破平局）
  pgm.createIndex(
    { schema: SCHEMA, name: 'attempts' },
    [{ name: 'received_at', sort: 'DESC' }, { name: 'attempt_id', sort: 'ASC' }],
    { name: 'attempts_received_at_idx', ifNotExists: true }
  );

  // 悬挂扫描部分索引扩展：删旧单列 status 索引，换成 received_at 打头的同谓词部分索引
  pgm.dropIndex(
    { schema: SCHEMA, name: 'attempts' },
    ['status'],
    { name: 'attempts_started_idx', ifExists: true }
  );
  pgm.createIndex(
    { schema: SCHEMA, name: 'attempts' },
    ['received_at'],
    { name: 'attempts_started_received_at_idx', where: "status = 'started'", ifNotExists: true }
  );
}
