/**
 * seat-ledger HTTP 启动入口（task 10，补 T1 骨架预留的启动位）。
 *
 * 启动顺序：先跑迁移（空库自举）→ 建连接池 → 组装 app → 建 LedgerClient 与
 * HungScanner 并接线指标 → 监听端口。
 *
 * 指标接线（writer 不改，全部服务侧）：
 * - LedgerClient 计数 → 三个 counter：/metrics 渲染前经 syncMetrics 调
 *   metrics.syncFromClient(client)，差值累加，永远反映最新计数。
 * - HungScanner onScan → hung_attempts gauge：直接写当次扫描的悬挂数
 *   （快照语义），同时经 recordHungAttempts 回填 client 计数保持两边一致。
 *
 * SIGTERM/SIGINT 优雅关停顺序：scanner.stop() → client.close()（尽力 flush
 * 最后一批）→ app.close()（停收新请求）→ closeDb(pool)。
 */

import { HungScanner, LedgerClient } from '@jupiter/ledger-client';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';

import { buildApp } from './app.js';
import type { LedgerConfig } from './config.js';
import { closeDb, createDb } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { createLedgerMetrics } from './metrics.js';
import { RetentionScanner } from './retention.js';

export interface RunningLedgerServer {
  app: FastifyInstance;
  client: LedgerClient;
  scanner: HungScanner;
  retention: RetentionScanner;
  pool: Pool;
  /** 优雅关停：与 SIGTERM 相同的顺序，测试与信号处理共用。 */
  stop: () => Promise<void>;
}

/** 启动台账服务：迁移、连接池、HTTP 应用与后台写入/扫描组件。 */
export async function startLedgerServer(config: LedgerConfig): Promise<RunningLedgerServer> {
  await runMigrations(config.databaseUrl);
  const pool = await createDb({ databaseUrl: config.databaseUrl });
  // 空闲连接被对端杀掉时 pg 会向 Pool 冒发 'error'：接住即可，
  // 在途查询已以异常收场，各自路径（flush/HTTP）按失败处理。
  pool.on('error', () => {});

  const metrics = createLedgerMetrics();
  const app = buildApp({
    config,
    pool,
    metrics,
    syncMetrics: () => metrics.syncFromClient(client),
  });

  const client = new LedgerClient(pool);
  const scanner = new HungScanner(pool, {
    hungTimeoutMs: config.hungTimeoutMs,
    intervalMs: config.hungScanIntervalMs,
    onScan: (hung) => {
      metrics.setHungAttempts(hung.length);
      client.recordHungAttempts(hung.length);
    },
    // 扫描失败不能静默：否则 hung gauge 停留旧值，监控侧会把故障误读为「无悬挂」。
    onError: (error) => {
      console.error('[seat-ledger] hung scan failed:', error);
    },
  });
  // LedgerClient 构造即启动定时 flush，无需显式 start；扫描器要显式启动。
  scanner.start();

  // 保留期清理（tasks 3.6）：启动顺序在迁移与 HungScanner 之后；dry-run 只统计
  // 不删除。摘要逐表进指标与脱敏日志（只有表名/批数/行数，无行内容）。
  const retention = new RetentionScanner(pool, {
    retentionDays: config.retentionDays,
    aggregateRetentionDays: config.aggregateRetentionDays,
    dryRun: config.retentionDryRun,
    onScan: (summaries) => {
      for (const summary of summaries) {
        if (!summary.dryRun) metrics.incRetentionDeleted(summary.table, summary.deleted);
        console.log(
          JSON.stringify({
            msg: summary.dryRun ? 'retention dry-run counted' : 'retention sweep',
            table: summary.table,
            deleted: summary.deleted,
            batches: summary.batches,
          })
        );
      }
    },
    onError: (error) => {
      console.error('[seat-ledger] retention sweep failed:', error);
    },
  });
  retention.start();

  await app.listen({ port: config.port, host: '0.0.0.0' });

  // stop 幂等：信号与外部调用（或重复信号）并发时只走一次，
  // 二次调用直接返回，避免 app.close() 重复执行 reject 成 unhandled。
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    scanner.stop();
    retention.stop();
    await client.close();
    await app.close();
    await closeDb(pool);
  };

  // 信号只挂一次：SIGTERM/SIGINT 都走同一关停顺序，触发后自摘监听防重入。
  const onSignal = (): void => {
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
    void stop();
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  return { app, client, scanner, retention, pool, stop };
}
