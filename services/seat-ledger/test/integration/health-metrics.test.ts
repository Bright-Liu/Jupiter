import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Pool } from 'pg';
import { LedgerClient, type StartAttemptInput } from '@jupiter/ledger-client';

import { buildApp } from '../../src/app.js';
import { type LedgerConfig } from '../../src/config.js';
import { closeDb, createDb } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { createLedgerMetrics, LEDGER_METRIC_NAMES } from '../../src/metrics.js';
import {
  createAdminClient,
  dropLedgerSchema,
  integrationDatabaseUrl,
  type Client,
} from './support.js';

/**
 * 健康端点与指标暴露集成测试（task 10）：
 * live 恒 200；ready 在 SELECT 1 失败或迁移 pending 非空时 503、恢复后回 200；
 * /metrics 走 admin+ops 守卫、Prometheus 文本格式含六个指标名，且绝不回显 token。
 * 全部经 buildApp + fastify.inject 覆盖，不监听端口。
 */

const run = promisify(execFile);

const CONTAINER = 'jupiter-ledger-postgres';
const ADMIN_TOKEN = 'admin-health-test-token-0123456789abcdef';
const OPS_TOKEN = 'ops-health-test-token-0123456789abcdef';
const AUTH = { authorization: `Bearer ${ADMIN_TOKEN}` };

/** 合法 start 入参（与 shared/ledger-client 单测同风格），溢出注入用。 */
const START_INPUT: StartAttemptInput = {
  channel: 'channel2',
  caller_id: 'newapi-jiujiang',
  correlation_id: 'req_healthcase01',
  new_api_request_id: 'req_healthcase01',
  model: 'agy-gemini-4-carbon',
  identity_id: 'agy-pool-001',
  scope: 'sample-ge-project',
  pod: 'pod-1',
  slot: 0,
  internal_session_id: 'acp-sess-0001',
  switched_identity: false,
  attempt_no: 1,
  started_at: '2026-12-22T08:00:00Z',
  window_reset_at: null,
};

/** 等待容器内 PostgreSQL 恢复接受连接（docker start 返回不等于库已就绪）。 */
async function waitForPostgresReady(timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      await run('docker', ['exec', CONTAINER, 'pg_isready', '-U', 'postgres', '-d', 'seat_ledger'], {
        timeout: 5_000,
      });
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw new Error(`jupiter-ledger-postgres 未在 ${timeoutMs}ms 内恢复就绪: ${String(lastError)}`);
}

/** 轮询 /health/ready 直到出现期望状态码（恢复与建连都是异步的，单发不可靠）。 */
async function waitForReadyStatus(
  app: ReturnType<typeof buildApp>,
  expected: number,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = -1;
  while (Date.now() < deadline) {
    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    lastStatus = res.statusCode;
    if (res.statusCode === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`/health/ready 未在 ${timeoutMs}ms 内变为 ${expected}，最后状态 ${lastStatus}`);
}

/** 停库注入杀掉的裸 Client 物理连接不可自愈；探活失败就换新连接。 */
async function ensureAdminConnected(): Promise<void> {
  try {
    await admin.query('SELECT 1');
  } catch {
    await admin.end().catch(() => {});
    admin = await createAdminClient(databaseUrl);
    admin.on('error', () => {});
  }
}

/** 从 Prometheus 文本中取单个指标的值（匹配 `名称 数值` 行，取首个样本）。 */
function parseMetricValue(exposition: string, name: string): number {
  const line = exposition.split('\n').find((candidate) => candidate.startsWith(`${name} `));
  if (line === undefined) {
    throw new Error(`metric ${name} not found in exposition`);
  }
  return Number(line.slice(name.length + 1).trim());
}

let admin: Client;
let databaseUrl: string;
let pool: Pool;
let app: ReturnType<typeof buildApp>;

const config: LedgerConfig = {
  databaseUrl: '',
  adminTokens: [ADMIN_TOKEN],
  opsTokens: [OPS_TOKEN],
  port: 0,
  hungTimeoutMs: 300_000,
  hungScanIntervalMs: 30_000,
  reconciliationDiffThresholdPct: 5,
};

beforeAll(async () => {
  databaseUrl = integrationDatabaseUrl();
  config.databaseUrl = databaseUrl;
  admin = await createAdminClient(databaseUrl);
  // 故障注入期间 postgres 强杀空闲连接会以 'error' 事件异步冒出；
  // 裸 Client 无监听会变成 uncaught exception 打崩 worker。
  admin.on('error', () => {});
  await dropLedgerSchema(admin);
  await runMigrations(databaseUrl);
  pool = await createDb({ databaseUrl });
  // 停库注入时池内空闲连接报错会向 Pool 冒发 'error'，同样不能没有监听。
  pool.on('error', () => {});
  app = buildApp({ config, pool });
});

afterAll(async () => {
  await app.close();
  await closeDb(pool).catch(() => {});
  await admin.end();
  // 保险：无论如何结束时容器必须处于启动状态，避免拖垮后续测试文件
  try {
    const state = await run('docker', ['inspect', '-f', '{{.State.Running}}', CONTAINER], {
      timeout: 5_000,
    });
    if (state.stdout.trim() !== 'true') {
      await run('docker', ['start', CONTAINER], { timeout: 30_000 });
      await waitForPostgresReady();
    }
  } catch {
    // 容器不存在等环境问题交由其他用例的失败暴露
  }
});

describe('health endpoints and metrics exposure', () => {
  it('case 1: healthy database gives live 200, ready 200 and all six metric names', async () => {
    const live = await app.inject({ method: 'GET', url: '/health/live' });
    expect(live.statusCode).toBe(200);
    expect(live.json()).toEqual({ status: 'ok' });

    const ready = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(ready.statusCode).toBe(200);

    const metrics = await app.inject({ method: 'GET', url: '/metrics', headers: AUTH });
    expect(metrics.statusCode).toBe(200);
    for (const name of Object.values(LEDGER_METRIC_NAMES)) {
      expect(metrics.body).toContain(name);
    }
  });

  it('case 2: ready flips to 503 while postgres is down and recovers to 200', { timeout: 120_000 }, async () => {
    // 单独用 -t 过滤运行时前置自洽：迁移幂等，重复执行无副作用
    await runMigrations(databaseUrl);
    expect((await app.inject({ method: 'GET', url: '/health/ready' })).statusCode).toBe(200);

    await run('docker', ['stop', CONTAINER], { timeout: 30_000 });
    const readyDown = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(readyDown.statusCode).toBe(503);
    expect(readyDown.json()).toEqual({ status: 'unavailable' });
    const liveDown = await app.inject({ method: 'GET', url: '/health/live' });
    expect(liveDown.statusCode).toBe(200);

    await run('docker', ['start', CONTAINER], { timeout: 30_000 });
    await waitForPostgresReady();
    await waitForReadyStatus(app, 200);
  });

  it('case 3: empty database with pending migrations gives ready 503', async () => {
    await ensureAdminConnected();
    await dropLedgerSchema(admin);
    const emptyPool = await createDb({ databaseUrl });
    emptyPool.on('error', () => {});
    const emptyApp = buildApp({ config, pool: emptyPool });
    try {
      const res = await emptyApp.inject({ method: 'GET', url: '/health/ready' });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ status: 'unavailable' });
    } finally {
      await emptyApp.close();
      await closeDb(emptyPool).catch(() => {});
    }
    // 恢复迁移完成的库，保证后续用例（单独运行也一样）前置成立
    await runMigrations(databaseUrl);
  });

  it('case 4: metrics output and 401 body never contain admin/ops token values', async () => {
    const ok = await app.inject({ method: 'GET', url: '/metrics', headers: AUTH });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).not.toContain(ADMIN_TOKEN);
    expect(ok.body).not.toContain(OPS_TOKEN);

    // ops 与 admin 同级可读（与读端点同守卫）
    const ops = await app.inject({
      method: 'GET',
      url: '/metrics',
      headers: { authorization: `Bearer ${OPS_TOKEN}` },
    });
    expect(ops.statusCode).toBe(200);

    const unauth = await app.inject({ method: 'GET', url: '/metrics' });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.body).not.toContain(ADMIN_TOKEN);

    const bogus = 'not-a-real-token-either';
    const wrong = await app.inject({
      method: 'GET',
      url: '/metrics',
      headers: { authorization: `Bearer ${bogus}` },
    });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.body).not.toContain(bogus);
  });

  it('case 5: LedgerClient overflow drops map onto the /metrics counter row with the same value', async () => {
    await runMigrations(databaseUrl);
    const metrics = createLedgerMetrics();
    const client = new LedgerClient(pool, { capacity: 2, flushIntervalMs: 0 });
    const overflowApp = buildApp({
      config,
      pool,
      metrics,
      syncMetrics: () => metrics.syncFromClient(client),
    });
    try {
      for (let i = 0; i < 5; i += 1) {
        client.startAttempt({ ...START_INPUT, correlation_id: `req_overflow_${i}` });
      }
      // 容量 2 入队 5 条：溢出驱逐 3 条（计数在入队侧发生，无需 flush）
      expect(client.getCounters().writeDropped).toBe(3);

      const res = await overflowApp.inject({ method: 'GET', url: '/metrics', headers: AUTH });
      expect(res.statusCode).toBe(200);
      const dropped = parseMetricValue(res.body, LEDGER_METRIC_NAMES.writeDroppedTotal);
      expect(dropped).toBe(3);
      expect(dropped).toBe(client.getCounters().writeDropped);
    } finally {
      await overflowApp.close();
    }
  });
});
