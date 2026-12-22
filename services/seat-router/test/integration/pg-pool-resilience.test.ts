import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import net from 'node:net';
import { Pool, type Client } from 'pg';

import { buildApp } from '../../src/app.js';
import { createCallerAuthHook } from '../../src/auth/caller-auth.js';
import { AuditRepository } from '../../src/audit/audit-repository.js';
import { CallerRepository } from '../../src/callers/caller-repository.js';
import { ApiKeyRepository } from '../../src/callers/key-repository.js';
import { CallerService } from '../../src/callers/service.js';
import { closeDb, createDb, type PoolEventLogger } from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { createAdminClient, dropSeatControlSchema, integrationDatabaseUrl } from './support.js';

/**
 * C1 回归：已建立的 PG 连接被服务端/网络终止时，pg Pool 的空闲客户端错误以 'error'
 * 事件冒泡；无监听者时 Node 按未处理 'error' 事件崩溃退出（Task 10 演练第 5 项实测）。
 *
 * 复现手段（不影响共享 compose 依赖，全部测试内可控）：
 * - TCP 代理：pool 经代理连真实 PG；kill 代理即制造已建立连接被切断 + 后续连接被拒；
 * - pg_terminate_backend：对 pool 空闲 backend 发 FATAL 57P01，复现演练崩溃的精确协议路径。
 *
 * 断言（fix 后应全绿；fix 前测试进程直接被未处理 'error' 事件炸掉，即 RED）：
 * ① 进程存活（测试能继续执行本身就是证据）；② 下一请求 503 admission_store_unavailable
 * + Retry-After（fail closed，不崩溃不放行）；③ 依赖恢复后同进程内新请求成功（自愈，无需重启）。
 */

/** 捕获 createDb 事件日志的桩：记录 (fields, message)，供断言 warn 已落。 */
function captureLogger(): PoolEventLogger & { warns: Array<{ fields: Record<string, unknown>; message: string }> } {
  const warns: Array<{ fields: Record<string, unknown>; message: string }> = [];
  return {
    warns,
    warn: (fields, message) => warns.push({ fields, message }),
  };
}

/**
 * 指向真实 PG 的最小 TCP 代理。kill() 切断全部已建立连接并停止接受新连接
 * （模拟 docker stop / 网络故障：在途连接被销毁、新连接 ECONNREFUSED），
 * restart() 在同一端口重新接受连接（模拟依赖恢复）。
 */
class PgTcpProxy {
  private server: net.Server | null = null;
  private readonly sockets = new Set<net.Socket>();
  port = 0;

  constructor(
    private readonly targetHost: string,
    private readonly targetPort: number
  ) {}

  async start(): Promise<number> {
    await this.listen(this.port === 0 ? 0 : this.port);
    return this.port;
  }

  async kill(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
    this.server = null;
  }

  private listen(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => {
        const upstream = net.connect(this.targetPort, this.targetHost);
        this.sockets.add(socket);
        this.sockets.add(upstream);
        socket.pipe(upstream).pipe(socket);
        const drop = (from: net.Socket) => () => {
          socket.destroy();
          upstream.destroy();
          this.sockets.delete(from);
        };
        socket.on('error', drop(socket));
        upstream.on('error', drop(upstream));
        socket.on('close', () => this.sockets.delete(socket));
        upstream.on('close', () => this.sockets.delete(upstream));
      });
      server.on('error', reject);
      server.listen(port, '127.0.0.1', () => {
        this.server = server;
        this.port = (server.address() as net.AddressInfo).port;
        resolve();
      });
    });
  }
}

describe('PG Pool 连接错误韧性（C1 回归）', () => {
  let admin: Client;
  let databaseUrl: string;
  let proxyTargetHost = '127.0.0.1';
  let proxyTargetPort = 5432;

  beforeAll(async () => {
    databaseUrl = integrationDatabaseUrl();
    admin = await createAdminClient(databaseUrl);
    await dropSeatControlSchema(admin);
    await runMigrations({ databaseUrl });
    const parsed = new URL(databaseUrl);
    proxyTargetHost = parsed.hostname === 'localhost' ? '127.0.0.1' : parsed.hostname;
    proxyTargetPort = Number(parsed.port || 5432);
  });

  afterAll(async () => {
    await admin.end();
  });

  /** 建最小鉴权面：caller + key + 带鉴权探针路由的应用（真实仓库、真实准入鉴权路径）。 */
  async function buildHarness(pool: Pool): Promise<{ app: FastifyInstance; secret: string }> {
    const keys = new ApiKeyRepository(pool);
    const callers = new CallerRepository(pool);
    const audit = new AuditRepository(pool);
    const service = new CallerService({ pool, callers, keys, audit });
    await service.createCaller(
      { actor: 'c1-test', actorRole: 'admin' },
      {
        callerId: 'c1-resilience',
        displayName: 'C1 回归',
        owner: 'platform-team',
        rpmLimit: 600,
        maxConcurrency: 30,
      }
    );
    const created = await service.createKey({ actor: 'c1-test', actorRole: 'admin' }, 'c1-resilience');
    const app = buildApp();
    const callerAuth = createCallerAuthHook({ keys, callers, trustedProxyCidrs: [] });
    app.get('/v1/_c1-probe', { preHandler: callerAuth }, async () => ({ ok: true }));
    await app.ready();
    return { app, secret: created.secret };
  }

  it('已建立连接被切断：进程存活，下一请求 503 fail closed，依赖恢复后同进程自愈', async () => {
    const proxy = new PgTcpProxy(proxyTargetHost, proxyTargetPort);
    const port = await proxy.start();
    const capture = captureLogger();
    const pool = await createDb(
      { databaseUrl: `postgres://postgres:postgres@127.0.0.1:${port}/seat_router` },
      capture
    );
    const { app, secret } = await buildHarness(pool);
    const requestProbe = () =>
      app.inject({ method: 'GET', url: '/v1/_c1-probe', headers: { authorization: `Bearer ${secret}` } });

    // 建立连接并确认基线可用（此时 pool 已有一条经代理的连接）
    const first = await requestProbe();
    expect(first.statusCode).toBe(200);

    // 切断代理：已建立连接被销毁，空闲客户端报错 → pool 'error' 事件
    await proxy.kill();
    // 给错误事件到达 pool 的异步路径留时间；无监听者时进程在此窗口崩溃（RED 形态）
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(capture.warns.length).toBeGreaterThan(0);

    // ② 下一请求 fail closed：503 + Retry-After，不是崩溃也不是放行
    const rejected = await requestProbe();
    expect(rejected.statusCode).toBe(503);
    expect(rejected.headers['retry-after']).toBe('5');
    expect(JSON.parse(rejected.body).error.code).toBe('admission_store_unavailable');

    // ③ 依赖恢复：代理在同一端口重新接受连接，同进程内自愈，无需重启
    await proxy.start();
    const recovered = await requestProbe();
    expect(recovered.statusCode).toBe(200);

    await app.close();
    await closeDb(pool);
  });

  it('pg_terminate_backend（FATAL 57P01，演练崩溃的精确路径）：进程存活且立即恢复服务', async () => {
    const capture = captureLogger();
    const pool = await createDb({ databaseUrl }, capture);

    // 让 pool 建立一条连接并取其 backend PID，随后从管理连接终结该 backend
    const pidRow = await pool.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    const pid = pidRow.rows[0]?.pid;
    expect(pid).toBeGreaterThan(0);
    const killer = await createAdminClient(databaseUrl);
    try {
      await killer.query('SELECT pg_terminate_backend($1)', [pid]);
    } finally {
      await killer.end();
    }
    // FATAL 57P01 到达空闲客户端 → pool 'error' 事件；无监听者时进程在此崩溃（RED 形态）
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(capture.warns.length).toBeGreaterThan(0);

    // 同进程内新连接继续服务（PG 未下线，pool 直接新建连接即可）
    const again = await pool.query<{ ok: number }>('SELECT 1 AS ok');
    expect(again.rows[0]?.ok).toBe(1);

    await closeDb(pool);
  });
});
