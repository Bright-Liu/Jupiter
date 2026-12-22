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

/** 每个测试前清空业务表，保证用例互不干扰。admin_audit 用 TRUNCATE：行触发器拦 DELETE，但 TRUNCATE 不触发行级触发器。 */
export async function truncateBusinessTables(client: Client): Promise<void> {
  await client.query(
    'TRUNCATE seat_control.callers, seat_control.caller_models, seat_control.api_keys RESTART IDENTITY CASCADE'
  );
  await client.query('TRUNCATE seat_control.admin_audit');
}
