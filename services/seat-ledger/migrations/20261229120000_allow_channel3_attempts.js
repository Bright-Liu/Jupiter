/**
 * attempts.channel 放行 channel3（评审 2；PAYG 兜底链路 add-payg-fallback-guard）。
 *
 * 初始迁移（20261222120000）的列级 CHECK 只允许 channel1/channel2；contracts
 * ledger 事件 schema 已含 channel3 判别分支，seat-router 生产端已产出 channel3
 * 终态事件，落库会触发 23514 把整批 ingest 500。初始迁移的列级 check 不带显式
 * 约束名，PostgreSQL 按默认规则命名为 {table}_{column}_check，即
 * attempts_channel_check：先 DROP 旧 CHECK（IF EXISTS 幂等，与 hardening 迁移
 * 同风格），再以同名重建三通道 CHECK，后续迁移可按确定名引用。
 *
 * 时间戳晚于 20261228120000（ledger_hardening），apply 顺序在两者之后。
 * 仅提供 up：CHECK 放宽向后兼容（旧行不受影响），沿用 init_ledger_schema 的
 * 回滚策略（不回滚迁移）。
 * 本机无 Docker 不跑真库：真机 `npm run migrate` 后用
 * `\d seat_ledger.attempts` 核对约束定义 DEFERRED-九江。
 */

const SCHEMA = 'seat_ledger';

/** 放宽后的通道白名单：channel3（官方 API PAYG 兜底）与既有两通道并列。 */
const CHANNEL_CHECK = "channel IN ('channel1', 'channel2', 'channel3')";

/**
 * @param {import('node-pg-migrate').MigrationBuilder} pgm
 */
export async function up(pgm) {
  // 初始迁移列级 check 生成的默认名；IF EXISTS 兜底已手工放宽过的库
  pgm.dropConstraint(
    { schema: SCHEMA, name: 'attempts' },
    'attempts_channel_check',
    { ifExists: true }
  );
  // 显式沿用默认名：约束名确定化，真库核对与后续迁移都有稳定引用
  pgm.addConstraint(
    { schema: SCHEMA, name: 'attempts' },
    'attempts_channel_check',
    { check: CHANNEL_CHECK }
  );
}
