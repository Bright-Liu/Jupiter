import type { Redis } from 'ioredis';
import { type Client, Client as PgClient } from 'pg';

/**
 * 本地开发默认连接串，与 services/seat-router/compose.yaml 中的凭据一致。
 * 集成测试强制要求显式提供 DATABASE_URL，不静默回退到该默认值。
 */
export const DEFAULT_DATABASE_URL = 'postgres://postgres:postgres@localhost:5432/seat_router';

/**
 * 集成测试需要真实 PostgreSQL。未设置 DATABASE_URL 时直接失败，
 * 提示开发者先 `docker compose up -d` 再以默认连接串运行。
 */
export function integrationDatabaseUrl(): string {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) {
    throw new Error(
      'DATABASE_URL is not set. seat-router integration tests need a local PostgreSQL: ' +
        'run `docker compose up -d` in services/seat-router, then re-run with ' +
        `DATABASE_URL=${DEFAULT_DATABASE_URL}.`
    );
  }
  return url;
}

/** 管理连接：不带平台 search_path，测试中用于建删 schema、清表等管理操作。 */
export async function createAdminClient(databaseUrl: string): Promise<Client> {
  const client = new PgClient({ connectionString: databaseUrl });
  await client.connect();
  return client;
}

/** 回到空平台数据库：整个 schema 级联删除（含 pgmigrations 记账表）。 */
export async function dropSeatControlSchema(client: Client): Promise<void> {
  await client.query('DROP SCHEMA IF EXISTS seat_control CASCADE');
}

/**
 * 每个测试前清空业务表，保证用例互不干扰。admin_audit 用 TRUNCATE：行触发器拦 DELETE，但 TRUNCATE 不触发行级触发器。
 * pool_identities 与 scheduling_policy 无外键依赖（identity_id 不引用 callers），直接并入同一条语句。
 */
export async function truncateBusinessTables(client: Client): Promise<void> {
  await client.query(
    'TRUNCATE seat_control.callers, seat_control.caller_models, seat_control.api_keys, seat_control.pool_identities, seat_control.scheduling_policy RESTART IDENTITY CASCADE'
  );
  await client.query('TRUNCATE seat_control.admin_audit');
}

/**
 * 只清调度侧表（两张身份/策略表 + 20261224000001 引入的四张运行时表）：
 * 调度侧用例需要保留 callers 等基础平台数据时使用。
 * 六张表相互间无外键（事件/熔断行独立于身份行存在，审计留痕要求如此），并入同一条语句；
 * RESTART IDENTITY 让 scheduling_events 的 bigserial 从头计数。
 */
export async function truncateSchedulingTables(client: Client): Promise<void> {
  await client.query(
    'TRUNCATE seat_control.pool_identities, seat_control.scheduling_policy, ' +
      'seat_control.scheduling_events, seat_control.scheduling_breakers, ' +
      'seat_control.scheduling_identity_faults, seat_control.scheduling_model_blocks ' +
      'RESTART IDENTITY CASCADE'
  );
}

/** 本地开发默认 Redis 连接串，与 services/seat-router/compose.yaml 中的凭据一致。 */
export const DEFAULT_REDIS_URL = 'redis://localhost:6379/0';

/**
 * 集成测试需要真实 Redis。未设置 REDIS_URL 时直接失败，
 * 提示开发者先 `docker compose up -d` 再以默认连接串运行（口径与 integrationDatabaseUrl 一致）。
 */
export function integrationRedisUrl(): string {
  const url = process.env.REDIS_URL?.trim();
  if (!url) {
    throw new Error(
      'REDIS_URL is not set. seat-router integration tests need a local Redis: ' +
        'run `docker compose up -d` in services/seat-router, then re-run with ' +
        `REDIS_URL=${DEFAULT_REDIS_URL}.`
    );
  }
  return url;
}

/** RPM 相关测试共用的键前缀（src/admission/rpm-limiter.ts 的键约定：seat:rpm:{callerId}）。 */
const RPM_KEY_PATTERN = 'seat:rpm:*';

/** 删除全部 RPM 计数键，让限流用例从空窗口开始，不受上一轮测试影响。 */
export async function deleteRpmKeys(redis: Pick<Redis, 'scan' | 'del'>): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', RPM_KEY_PATTERN, 'COUNT', 100);
    cursor = next;
    if (keys.length > 0) await redis.del(...keys);
  } while (cursor !== '0');
}

/** 并发租约测试共用的键前缀（src/admission/concurrency-limiter.ts 的键约定：seat:conc:{callerId}）。 */
const CONCURRENCY_KEY_PATTERN = 'seat:conc:*';

/** 删除全部并发租约键，让并发用例从零租约开始，不受上一轮测试影响。 */
export async function deleteConcurrencyKeys(redis: Pick<Redis, 'scan' | 'del'>): Promise<void> {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', CONCURRENCY_KEY_PATTERN, 'COUNT', 100);
    cursor = next;
    if (keys.length > 0) await redis.del(...keys);
  } while (cursor !== '0');
}
