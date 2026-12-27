import { Pool } from 'pg';

import { redactText } from '../redact.js';

/**
 * 通道一 adapter 的准入存储连接池（control-plane PostgreSQL）。
 *
 * 口径与 services/seat-router 的 src/db/client.ts 一致，两点都在这里做：
 *
 * - search_path 在每个物理连接进入连接池之前固定到 seat_control。pg Pool 的
 *   onConnect 钩子跑完，pg-pool 才把连接交给查询，没有竞态。业务 SQL 因此不写
 *   schema 前缀，连接串也不必再带 options 参数。2026-12-27 九江实测：连接池不在
 *   代码里设 search_path 时，不带 options 的连接串查准入表报 42P01。
 * - pool 的 'error' 事件必须有监听。空闲连接的错误由 pg-pool 冒泡到 Pool，
 *   无监听者时 Node 按未处理事件直接退出进程，PG 重启、故障转移、网络闪断都会
 *   触发。这里降级为脱敏后的结构化 warn：死连接由 pg-pool 移出，后续查询按需
 *   新建连接；查询进行中的错误沿该查询的 Promise 拒绝，由准入层转 503 fail closed。
 */

/** 固定 search_path 的语句（与 seat-router 同字面量）。 */
const SEARCH_PATH_SQL = 'SET search_path TO seat_control';

/** pool 事件日志的最小结构面。只需要 warn：连接错误是环境故障信号，不升级为 error。 */
export interface PoolEventLogger {
  warn: (obj: object, msg: string) => void;
}

/** 缺省日志出口：一行一个 JSON 对象，msg 在前，与本服务其余日志同形。 */
const defaultLogger: PoolEventLogger = {
  warn: (obj, msg) => {
    console.warn(JSON.stringify({ msg, ...obj }));
  },
};

/**
 * 创建准入存储连接池。不建立连接、不等待数据库就绪：
 * 启动期依赖故障时请求按 503 fail closed，依赖恢复后同一进程自愈。
 */
export function createAdmissionPool(connectionString: string, logger: PoolEventLogger = defaultLogger): Pool {
  const pool = new Pool({
    connectionString,
    onConnect: (client) => client.query(SEARCH_PATH_SQL),
  });
  pool.on('error', (error) => {
    logger.warn(
      { error: redactText(error instanceof Error ? error.message : String(error)) },
      'postgres pool client error'
    );
  });
  return pool;
}
